//! Cardsdotgg duels on Solana, played on a MagicBlock Ephemeral Rollup. See solana/ARCHITECTURE.md.
//!
//! Solana: `create_duel` + `delegate_duel` (one host signature), `settle` (runs by itself after the match).
//! Rollup: everything in between. Moves are signed by a session key, cost nothing and need no wallet pop-up.
use anchor_lang::{prelude::*, solana_program::program::invoke_signed, solana_program::system_instruction, system_program};
use ephemeral_rollups_sdk::{
    anchor::{commit, delegate, ephemeral, vrf, vrf_callback},
    cpi::DelegateConfig,
    ephem::{CallHandler, MagicIntentBundleBuilder},
    vrf::{
        consts::{self, program_identity_pubkey},
        instructions::{create_request_high_priority_scoped_randomness_ix_const, RequestRandomnessParams},
        types::SerializableAccountMeta,
    },
    ActionArgs, ShortAccountMeta,
};

pub mod cards;
pub mod elo;
pub mod engine;
pub mod state;

use engine::{Game, Refusal, DECKS, DRAW, NONE};
use state::*;

declare_id!("GUJmyKc6RBEq9MKg4qh4QTxyJWXCAaVmEYJkqFcvoJvs");

pub const DUEL_SEED: &[u8] = b"duel";
pub const PROFILE_SEED: &[u8] = b"profile";
pub const TREASURY_SEED: &[u8] = b"treasury";

/// The mover loses after this much silence. Moves take well under a second, so this is thinking time.
pub const TURN_SECS: i64 = 60;
/// A lobby can be joined only while its host is still pinging it.
pub const LOBBY_SECS: i64 = 30;
/// A random number normally arrives in well under a second. After this, either player may ask again.
pub const RETRY_SECS: i64 = 15;
/// If the oracle never answers, the duel is a draw.
pub const ORACLE_SECS: i64 = 180;

#[cfg(not(feature = "localnet"))]
const VRF_QUEUE: Pubkey = consts::DEFAULT_EPHEMERAL_QUEUE;
#[cfg(feature = "localnet")]
const VRF_QUEUE: Pubkey = consts::DEFAULT_EPHEMERAL_TEST_QUEUE;
const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

#[ephemeral]
#[program]
pub mod duel {
    use super::*;

    /// Solana. Open a lobby. Sent in one transaction with `delegate_duel`.
    pub fn create_duel(ctx: Context<CreateDuel>, session: Pubkey, deck: u8) -> Result<()> {
        require!(deck < DECKS, DuelError::BadDeck);
        let host = ctx.accounts.host.key();
        let profile = &mut ctx.accounts.host_profile;
        if profile.player == Pubkey::default() {
            profile.player = host;
            profile.rating = elo::START;
        }
        let deposit = Rent::get()?.minimum_balance(8 + Profile::INIT_SPACE);
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                system_program::Transfer { from: ctx.accounts.host.to_account_info(), to: ctx.accounts.treasury.to_account_info() },
            ),
            deposit,
        )?;
        ctx.accounts.duel.set_inner(Duel {
            status: OPEN,
            pending: 0,
            nonce: 0,
            pending_since: 0,
            last_move_at: Clock::get()?.unix_timestamp,
            host,
            host_session: session,
            guest: Pubkey::default(),
            guest_session: Pubkey::default(),
            deposit,
            // The guest's side is a placeholder until they join.
            game: Game::new(deck, deck),
        });
        Ok(())
    }

    /// Solana. Hand the lobby to the rollup the host picked (the one with the lowest ping).
    pub fn delegate_duel(ctx: Context<DelegateDuel>, session: Pubkey) -> Result<()> {
        ctx.accounts.delegate_duel(
            &ctx.accounts.host,
            &[DUEL_SEED, ctx.accounts.host.key.as_ref(), session.as_ref()],
            DelegateConfig { validator: Some(ctx.accounts.validator.key()), ..Default::default() },
        )?;
        Ok(())
    }

    /// Rollup. The host's browser is still here. Free, so abandoned lobbies stop being joinable within seconds.
    pub fn ping(ctx: Context<Play>) -> Result<()> {
        let duel = &mut ctx.accounts.duel;
        require!(duel.status == OPEN, DuelError::WrongStatus);
        duel.side_of(ctx.accounts.player.key)?;
        duel.last_move_at = Clock::get()?.unix_timestamp;
        Ok(())
    }

    /// Rollup. Take the open seat and start. The guest's wallet signs once and pays nothing.
    pub fn join_duel(ctx: Context<Play>, session: Pubkey, deck: u8) -> Result<()> {
        require!(deck < DECKS, DuelError::BadDeck);
        let guest = ctx.accounts.player.key();
        let duel = &mut ctx.accounts.duel;
        require!(duel.status == OPEN, DuelError::WrongStatus);
        require!(guest != duel.host, DuelError::OwnDuel);
        let now = Clock::get()?.unix_timestamp;
        require!(now - duel.last_move_at <= LOBBY_SECS, DuelError::HostLeft);
        duel.status = PLAYING;
        duel.guest = guest;
        duel.guest_session = session;
        duel.last_move_at = now;
        duel.game = Game::new(duel.game.sides[0].deck, deck);
        Ok(())
    }

    /// Rollup. Play a whole turn: optional attach and retreat, then an attack. The attack is locked in here and lands
    /// in `resolve_turn`, so the player cannot see the roll before choosing.
    pub fn play_turn(ctx: Context<PlayTurn>, moves: Vec<[u8; 2]>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let duel = &mut ctx.accounts.duel;
        require!(duel.status == PLAYING, DuelError::WrongStatus);
        require!(duel.pending == 0, DuelError::RollPending);
        require!(duel.side_of(ctx.accounts.player.key)? == duel.game.mover, DuelError::NotYourTurn);
        let strong = duel.game.begin_turn(&moves).map_err(DuelError::from)?;
        duel.pending = 1 + strong as u8;
        duel.last_move_at = now;
        ctx.accounts.request_roll(now)
    }

    /// Rollup. Ask again if the random number is overdue. The locked-in attack does not change.
    pub fn retry_roll(ctx: Context<PlayTurn>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let duel = &ctx.accounts.duel;
        require!(duel.status == PLAYING && duel.pending != 0, DuelError::WrongStatus);
        duel.side_of(ctx.accounts.player.key)?;
        require!(now - duel.pending_since >= RETRY_SECS, DuelError::TooEarly);
        ctx.accounts.request_roll(now)
    }

    /// Rollup. Called only by the VRF program with the random number for the attack that is waiting.
    pub fn resolve_turn(ctx: Context<ResolveTurn>, randomness: [u8; 32], nonce: u32) -> Result<()> {
        let duel = &mut ctx.accounts.duel;
        require!(duel.status == PLAYING && duel.pending != 0 && duel.nonce == nonce, DuelError::StaleRoll);
        let strong = duel.pending == 2;
        duel.pending = 0;
        duel.last_move_at = Clock::get()?.unix_timestamp;
        duel.game.resolve_attack(strong, &randomness);
        if duel.game.winner != NONE {
            let winner = duel.game.winner;
            duel.finish(winner);
        }
        Ok(())
    }

    /// Rollup. Give up: the other player wins.
    pub fn forfeit(ctx: Context<Play>) -> Result<()> {
        let duel = &mut ctx.accounts.duel;
        require!(duel.status == PLAYING, DuelError::WrongStatus);
        let side = duel.side_of(ctx.accounts.player.key)?;
        duel.finish(1 - side);
        Ok(())
    }

    /// Rollup. End a stuck duel: the mover ran out of time (they lose), or the oracle never answered (a draw).
    pub fn claim_timeout(ctx: Context<Play>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let duel = &mut ctx.accounts.duel;
        require!(duel.status == PLAYING, DuelError::WrongStatus);
        duel.side_of(ctx.accounts.player.key)?;
        if duel.pending != 0 {
            // `last_move_at` is when the attack was locked in; retries do not reset it.
            require!(now - duel.last_move_at > ORACLE_SECS, DuelError::TooEarly);
            duel.finish(DRAW);
        } else {
            require!(now - duel.last_move_at > TURN_SECS, DuelError::TooEarly);
            let winner = 1 - duel.game.mover;
            duel.finish(winner);
        }
        Ok(())
    }

    /// Rollup (or Solana, if the lobby was never delegated). Close a lobby nobody joined.
    pub fn cancel_duel(ctx: Context<Play>) -> Result<()> {
        let duel = &mut ctx.accounts.duel;
        require!(duel.status == OPEN, DuelError::WrongStatus);
        duel.side_of(ctx.accounts.player.key)?;
        duel.status = CANCELLED;
        Ok(())
    }

    /// Rollup. Send the finished duel back to Solana and have `settle` run there in the same step.
    /// Anyone may call this: it only works on a duel that is over, and only once.
    pub fn finish_duel(ctx: Context<FinishDuel>) -> Result<()> {
        let duel = &ctx.accounts.duel;
        require!(duel.status == FINISHED || duel.status == CANCELLED, DuelError::WrongStatus);
        let meta = |key: Pubkey, is_writable| ShortAccountMeta { pubkey: key, is_writable };
        let settle = CallHandler {
            destination_program: crate::ID,
            // Same order as `Settle`.
            accounts: vec![
                meta(duel.key(), true),
                meta(duel.host, true),
                meta(profile_address(&duel.host), true),
                meta(profile_address(&duel.guest), true),
                meta(Pubkey::find_program_address(&[TREASURY_SEED], &crate::ID).0, true),
                meta(system_program::ID, false),
            ],
            args: ActionArgs::new(anchor_lang::InstructionData::data(&crate::instruction::Settle {})),
            escrow_authority: ctx.accounts.payer.to_account_info(),
            compute_units: 100_000,
        };
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.duel.to_account_info()])
        .add_post_undelegate_actions([settle])
        .build_and_invoke()?;
        Ok(())
    }

    /// Solana. Update both ratings, return the host's rent and close the duel.
    ///
    /// Open to anyone on purpose. Every effect comes from the duel account, which only this program can write, and the
    /// duel closes, so it works exactly once. If the automatic run is dropped, any wallet can send it instead.
    pub fn settle(ctx: Context<Settle>) -> Result<()> {
        let duel = &ctx.accounts.duel;
        require!(duel.status == FINISHED || duel.status == CANCELLED, DuelError::WrongStatus);
        let bump = [ctx.bumps.treasury];
        let treasury_seeds: &[&[u8]] = &[TREASURY_SEED, &bump];
        let guest_info = ctx.accounts.guest_profile.to_account_info();
        let is_new = guest_info.owner == &system_program::ID;

        if duel.status == FINISHED {
            let mut guest = if is_new {
                let seeds: &[&[u8]] = &[PROFILE_SEED, duel.guest.as_ref(), &[ctx.bumps.guest_profile]];
                open_guest_profile(&ctx.accounts.treasury, &guest_info, duel.deposit, &[treasury_seeds, seeds])?;
                Profile { player: duel.guest, rating: elo::START, wins: 0, losses: 0, draws: 0 }
            } else {
                Profile::try_deserialize(&mut &guest_info.try_borrow_data()?[..])?
            };
            let host = &mut ctx.accounts.host_profile;
            let (host_rating, guest_rating) = (host.rating, guest.rating);
            let (host_score, guest_score) = match duel.game.winner {
                0 => (elo::WIN, elo::LOSS),
                1 => (elo::LOSS, elo::WIN),
                _ => (elo::DRAW, elo::DRAW),
            };
            host.record(guest_rating, host_score);
            guest.record(host_rating, guest_score);
            guest.try_serialize(&mut &mut guest_info.try_borrow_mut_data()?[..])?;
        }
        if duel.status == CANCELLED || !is_new {
            invoke_signed(
                &system_instruction::transfer(ctx.accounts.treasury.key, ctx.accounts.host.key, duel.deposit),
                &[ctx.accounts.treasury.to_account_info(), ctx.accounts.host.to_account_info()],
                &[treasury_seeds],
            )?;
        }
        Ok(())
    }
}

impl Profile {
    fn record(&mut self, opponent: u32, score: i64) {
        self.rating = elo::next(self.rating, opponent, score);
        match score {
            elo::WIN => self.wins += 1,
            elo::LOSS => self.losses += 1,
            _ => self.draws += 1,
        }
    }
}

fn profile_address(player: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[PROFILE_SEED, player.as_ref()], &crate::ID).0
}

/// Create the guest's profile with the host's deposit. Works even if someone already sent lamports to the address,
/// which would make a plain `create_account` fail.
fn open_guest_profile<'info>(treasury: &UncheckedAccount<'info>, profile: &AccountInfo<'info>, deposit: u64, seeds: &[&[&[u8]]]) -> Result<()> {
    let infos = [treasury.to_account_info(), profile.clone()];
    invoke_signed(&system_instruction::transfer(treasury.key, profile.key, deposit), &infos, seeds)?;
    invoke_signed(&system_instruction::allocate(profile.key, 8 + Profile::INIT_SPACE as u64), &infos, seeds)?;
    invoke_signed(&system_instruction::assign(profile.key, &crate::ID), &infos, seeds)?;
    Ok(())
}

impl<'info> PlayTurn<'info> {
    fn request_roll(&mut self, now: i64) -> Result<()> {
        self.duel.nonce += 1;
        self.duel.pending_since = now;
        let nonce = self.duel.nonce.to_le_bytes();
        let mut caller_seed = self.duel.key().to_bytes();
        caller_seed[..4].copy_from_slice(&nonce);
        let ix = create_request_high_priority_scoped_randomness_ix_const(
            RequestRandomnessParams {
                payer: self.player.key(),
                oracle_queue: self.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: crate::instruction::ResolveTurn::DISCRIMINATOR.to_vec(),
                accounts_metas: Some(vec![SerializableAccountMeta { pubkey: self.duel.key(), is_signer: false, is_writable: true }]),
                caller_seed,
                callback_args: Some(nonce.to_vec()),
            },
            PROGRAM_IDENTITY,
        );
        self.invoke_signed_vrf(&self.player.to_account_info(), &ix)?;
        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(session: Pubkey)]
pub struct CreateDuel<'info> {
    #[account(mut)]
    pub host: Signer<'info>,
    #[account(init, payer = host, space = 8 + Duel::INIT_SPACE, seeds = [DUEL_SEED, host.key().as_ref(), session.as_ref()], bump)]
    pub duel: Box<Account<'info, Duel>>,
    #[account(init_if_needed, payer = host, space = 8 + Profile::INIT_SPACE, seeds = [PROFILE_SEED, host.key().as_ref()], bump)]
    pub host_profile: Account<'info, Profile>,
    /// CHECK: a system-owned address that only holds guest profile deposits.
    #[account(mut, seeds = [TREASURY_SEED], bump)]
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(session: Pubkey)]
pub struct DelegateDuel<'info> {
    #[account(mut)]
    pub host: Signer<'info>,
    /// CHECK: the seeds tie it to the host, who signs.
    #[account(mut, del, seeds = [DUEL_SEED, host.key().as_ref(), session.as_ref()], bump)]
    pub duel: UncheckedAccount<'info>,
    /// CHECK: the rollup the host chose. A wrong value only affects the host's own lobby.
    pub validator: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Play<'info> {
    pub player: Signer<'info>,
    #[account(mut)]
    pub duel: Box<Account<'info, Duel>>,
}

#[vrf]
#[derive(Accounts)]
pub struct PlayTurn<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut)]
    pub duel: Box<Account<'info, Duel>>,
    /// CHECK: pinned to the production rollup queue. Test queues can be forged.
    #[account(mut, address = VRF_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct ResolveTurn<'info> {
    #[account(mut)]
    pub duel: Box<Account<'info, Duel>>,
}

#[commit]
#[derive(Accounts)]
pub struct FinishDuel<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub duel: Box<Account<'info, Duel>>,
    /// CHECK: this program, which the scheduled `settle` calls.
    #[account(address = crate::ID)]
    pub duel_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(mut, close = host)]
    pub duel: Box<Account<'info, Duel>>,
    /// CHECK: receives its own rent back.
    #[account(mut, address = duel.host)]
    pub host: UncheckedAccount<'info>,
    #[account(mut, seeds = [PROFILE_SEED, duel.host.as_ref()], bump)]
    pub host_profile: Account<'info, Profile>,
    /// CHECK: pinned by seeds; created here on the guest's first match.
    #[account(mut, seeds = [PROFILE_SEED, duel.guest.as_ref()], bump)]
    pub guest_profile: UncheckedAccount<'info>,
    /// CHECK: a system-owned address that only holds guest profile deposits.
    #[account(mut, seeds = [TREASURY_SEED], bump)]
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[error_code]
pub enum DuelError {
    #[msg("You are not a player in this duel")]
    NotAPlayer,
    #[msg("It is not your turn")]
    NotYourTurn,
    #[msg("The duel is not in the right state for that")]
    WrongStatus,
    #[msg("The last attack is still being resolved")]
    RollPending,
    #[msg("That random number is for an older request")]
    StaleRoll,
    #[msg("Too early for that")]
    TooEarly,
    #[msg("Unknown deck")]
    BadDeck,
    #[msg("You cannot join your own duel")]
    OwnDuel,
    #[msg("The host has left this lobby")]
    HostLeft,
    #[msg("A turn is an optional attach and retreat, then an attack")]
    BadMove,
    #[msg("Energy is already attached this turn")]
    AlreadyAttached,
    #[msg("You already retreated this turn")]
    AlreadyRetreated,
    #[msg("There is no card in that bench slot")]
    BadBench,
    #[msg("Not enough Energy to attack")]
    NotEnoughEnergy,
    #[msg("Retreat costs 1 Energy")]
    NoRetreatEnergy,
}

impl From<Refusal> for DuelError {
    fn from(r: Refusal) -> Self {
        match r {
            Refusal::BadMove => DuelError::BadMove,
            Refusal::AlreadyAttached => DuelError::AlreadyAttached,
            Refusal::AlreadyRetreated => DuelError::AlreadyRetreated,
            Refusal::BadBench => DuelError::BadBench,
            Refusal::NotEnoughEnergy => DuelError::NotEnoughEnergy,
            Refusal::NoRetreatEnergy => DuelError::NoRetreatEnergy,
        }
    }
}
