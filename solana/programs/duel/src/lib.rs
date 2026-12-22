//! Cardsdotgg duels on Solana, played on a MagicBlock Ephemeral Rollup. See solana/ARCHITECTURE.md.
//!
//! Solana: `create_duel` + `delegate_duel` (one host signature), `settle` (runs by itself after the match).
//! Rollup: everything in between. Moves are signed by a session key, cost nothing and need no wallet pop-up.
use anchor_lang::{prelude::*, solana_program::program::invoke_signed, solana_program::system_instruction, system_program};
use anchor_spl::{
    associated_token::AssociatedToken,
    token::{self, Mint, MintTo, Token, TokenAccount, TransferChecked},
};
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
pub mod collection;
pub mod elo;
pub mod engine;
pub mod season;
pub mod state;
pub mod vault;

use collection::Player;
use engine::{Game, Lineup, Refusal, DECKS, DRAW, NONE};
use season::{Pass, Redemption, Season, NO_CARD, TOTAL};
use state::*;
use vault::{Bet, Claim, Vault, YieldDeck};

declare_id!("GUJmyKc6RBEq9MKg4qh4QTxyJWXCAaVmEYJkqFcvoJvs");

pub const DUEL_SEED: &[u8] = b"duel";
pub const PROFILE_SEED: &[u8] = b"profile";
pub const PLAYER_SEED: &[u8] = b"player";
pub const TREASURY_SEED: &[u8] = b"treasury";
pub const SEASON_SEED: &[u8] = b"season";
pub const COLLECTION_SEED: &[u8] = b"collection";
pub const CARD_SEED: &[u8] = b"card";
pub const PASS_SEED: &[u8] = b"pass";
pub const REDEEM_SEED: &[u8] = b"redeem";
pub const VAULT_SEED: &[u8] = b"vault";
pub const COIN_SEED: &[u8] = b"tusd";
pub const POT_SEED: &[u8] = b"pot";
pub const CLAIM_SEED: &[u8] = b"claim";
pub const YIELD_SEED: &[u8] = b"yield";
pub const BET_SEED: &[u8] = b"bet";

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
/// Packs are opened on Solana, which has its own queue.
#[cfg(not(feature = "localnet"))]
const PACK_QUEUE: Pubkey = consts::DEFAULT_QUEUE;
#[cfg(feature = "localnet")]
const PACK_QUEUE: Pubkey = consts::DEFAULT_TEST_QUEUE;
const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

#[ephemeral]
#[program]
pub mod duel {
    use super::*;

    /// Solana. Open a lobby, for anyone or for one `rival` (all zero = anyone). Sent in one transaction with
    /// `delegate_duel`.
    pub fn create_duel(ctx: Context<CreateDuel>, session: Pubkey, deck: u8, rival: Pubkey) -> Result<()> {
        require!(deck < DECKS, DuelError::BadDeck);
        let host = ctx.accounts.host.key();
        require!(rival != host, DuelError::OwnDuel);
        let lineup = lineup(&ctx.accounts.host_player, deck);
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
            guest: rival,
            guest_session: Pubkey::default(),
            deposit,
            bet: false,
            host_slot: 0,
            guest_slot: 0,
            host_stake: 0,
            guest_stake: 0,
            bet_at: 0,
            // The guest's side is a placeholder until they join.
            game: Game::new(lineup, lineup),
        });
        Ok(())
    }

    /// Solana. Stake one of the host's yield decks on the lobby. Goes between `create_duel` and `delegate_duel`.
    pub fn host_bet(ctx: Context<HostBet>, slot: u8) -> Result<()> {
        let (now, a) = (Clock::get()?.unix_timestamp, &mut *ctx.accounts);
        require!(a.duel.status == OPEN && a.duel.host == a.player.key(), DuelError::WrongStatus);
        require!(a.duel.host_stake == 0, DuelError::BetActive);
        a.bet.place(&mut a.vault, &mut a.deck, a.duel.key(), now)?;
        (a.duel.host_slot, a.duel.host_stake, a.duel.bet_at) = (slot, a.bet.stake, now);
        Ok(())
    }

    /// Solana. Stake one of the guest's yield decks on a lobby, just before joining it on the rollup.
    pub fn guest_bet(ctx: Context<GuestBet>, _slot: u8) -> Result<()> {
        let (now, a) = (Clock::get()?.unix_timestamp, &mut *ctx.accounts);
        require!(!a.duel.data_is_empty(), DuelError::WrongStatus);
        a.bet.place(&mut a.vault, &mut a.deck, a.duel.key(), now)
    }

    /// Solana. Take back a stake that `settle` will not: the duel is gone (this player never got the seat), or it has
    /// not come back for longer than any match can last.
    pub fn release_bet(ctx: Context<ReleaseBet>, _slot: u8) -> Result<()> {
        let bet = &mut ctx.accounts.bet;
        require!(bet.stake > 0, DuelError::WrongStatus);
        let gone = ctx.accounts.duel.data_is_empty();
        require!(gone || Clock::get()?.unix_timestamp - bet.at >= vault::BET_SECS, DuelError::BetActive);
        bet.release();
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
    pub fn join_duel(ctx: Context<JoinDuel>, session: Pubkey, deck: u8) -> Result<()> {
        require!(deck < DECKS, DuelError::BadDeck);
        let guest = ctx.accounts.player.key();
        let lineup = lineup(&ctx.accounts.guest_player, deck);
        let duel = &mut ctx.accounts.duel;
        require!(duel.status == OPEN, DuelError::WrongStatus);
        require!(guest != duel.host, DuelError::OwnDuel);
        require!(duel.guest == Pubkey::default() || duel.guest == guest, DuelError::NotInvited);
        let now = Clock::get()?.unix_timestamp;
        require!(now - duel.last_move_at <= LOBBY_SECS, DuelError::HostLeft);
        duel.status = PLAYING;
        duel.guest = guest;
        duel.guest_session = session;
        duel.last_move_at = now;
        if let Some(bet) = &ctx.accounts.guest_bet {
            // The rollup reads the bet from Solana. A copy from before it was placed is refused, and the app tries again.
            require!(bet.player == guest && bet.duel == duel.key() && bet.stake > 0 && now - bet.at <= vault::JOIN_SECS, DuelError::BetNotReady);
            (duel.guest_slot, duel.guest_stake) = (bet.slot, bet.stake);
            duel.bet = duel.host_stake > 0 && now - duel.bet_at <= vault::JOIN_SECS;
        }
        let s = &duel.game.sides[0];
        let host = Lineup { deck: s.deck, cards: s.cards, art: s.art };
        duel.game = Game::new(host, lineup);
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
                meta(bet_address(&duel.host, duel.host_slot), true),
                meta(bet_address(&duel.guest, duel.guest_slot), true),
                meta(Pubkey::find_program_address(&[VAULT_SEED], &crate::ID).0, true),
            ],
            args: ActionArgs::new(anchor_lang::InstructionData::data(&crate::instruction::Settle {})),
            escrow_authority: ctx.accounts.payer.to_account_info(),
            compute_units: 200_000,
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

    /// Solana. Update both ratings, move the stakes, return the host's rent and close the duel.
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
        ctx.accounts.settle_bets()
    }

    /// Solana. A free arcade play: one Pack Ticket, up to three a day. Opens the player's card account the first time.
    /// The app reports the play, as on NEAR; the daily limit is what protects the packs.
    pub fn earn_ticket(ctx: Context<Cards>) -> Result<()> {
        let cards = &mut ctx.accounts.cards;
        cards.player = ctx.accounts.player.key();
        cards.earn_ticket(Clock::get()?.unix_timestamp)
    }

    /// Solana. Save the 8 cards of one deck type. Every card must be a starter one or unlocked.
    pub fn save_deck(ctx: Context<Cards>, deck: u8, cards: [u8; 8], art: [u8; 8]) -> Result<()> {
        require!(deck < DECKS, DuelError::BadDeck);
        let account = &mut ctx.accounts.cards;
        account.player = ctx.accounts.player.key();
        account.save_deck(deck, cards, art)
    }

    /// Solana. Spend a Pack Ticket and ask for the random number that fills the pack.
    pub fn open_pack(ctx: Context<OpenPack>) -> Result<()> {
        let cards = &mut ctx.accounts.cards;
        require!(!cards.opening, DuelError::PackOpening);
        require!(cards.tickets > 0, DuelError::NoTicket);
        cards.tickets -= 1;
        cards.opening = true;
        ctx.accounts.request_pack()
    }

    /// Solana. Ask again if the pack's random number is overdue. The ticket is already spent.
    pub fn retry_pack(ctx: Context<OpenPack>) -> Result<()> {
        let cards = &ctx.accounts.cards;
        require!(cards.opening, DuelError::WrongStatus);
        require!(Clock::get()?.unix_timestamp - cards.opening_since >= RETRY_SECS, DuelError::TooEarly);
        ctx.accounts.request_pack()
    }

    /// Solana. Called only by the VRF program with the random number for the pack that is waiting.
    pub fn fill_pack(ctx: Context<FillPack>, randomness: [u8; 32], nonce: u32) -> Result<()> {
        let cards = &mut ctx.accounts.cards;
        require!(cards.opening && cards.nonce == nonce, DuelError::StaleRoll);
        cards.receive_pack(&randomness);
        Ok(())
    }

    /// Solana. Open the season and its NFT collection. Only the wallet that can upgrade this program.
    pub fn start_season(ctx: Context<StartSeason>, start: i64, end: i64, name: String, uri: String) -> Result<()> {
        let a = &ctx.accounts;
        season::create_collection(&a.collection, &a.season.to_account_info(), &a.authority, &a.system_program, &name, &uri, &[&[COLLECTION_SEED, &[ctx.bumps.collection]]])?;
        ctx.accounts.season.set_inner(Season { authority: ctx.accounts.authority.key(), start, end, minted: 0, pulled: 0, redeemed: 0 });
        Ok(())
    }

    /// Solana. Change when season packs can be opened.
    pub fn set_season_window(ctx: Context<SeasonAdmin>, start: i64, end: i64) -> Result<()> {
        (ctx.accounts.season.start, ctx.accounts.season.end) = (start, end);
        Ok(())
    }

    /// Solana. Turn one physical card into its NFT, held by the season. The address comes from the card's number, so it
    /// can only ever be minted once.
    pub fn mint_card(ctx: Context<MintCard>, id: u8, name: String, uri: String) -> Result<()> {
        require!(id < TOTAL, DuelError::NoSuchCard);
        ctx.accounts.season.minted |= 1 << id;
        let a = &ctx.accounts;
        let seeds: &[&[&[u8]]] = &[&[CARD_SEED, &[id], &[ctx.bumps.card]], &[SEASON_SEED, &[ctx.bumps.season]]];
        season::create_card(&a.card, &a.collection, &a.season.to_account_info(), &a.authority, &a.system_program, &name, &uri, seeds)
    }

    /// Solana. A Claw play: one Season Ticket a day. The app reports the result, as on NEAR; it only sets the odds.
    pub fn play_claw(ctx: Context<PlayClaw>, won: bool) -> Result<()> {
        let pass = &mut ctx.accounts.pass;
        if pass.player == Pubkey::default() {
            pass.player = ctx.accounts.player.key();
            pass.card = NO_CARD;
        }
        pass.play_claw(won, Clock::get()?.unix_timestamp)
    }

    /// Solana. Spend a Season Ticket and ask for the random number that picks the card.
    pub fn open_season_pack(ctx: Context<OpenSeasonPack>) -> Result<()> {
        let (season, pass) = (&ctx.accounts.season, &mut ctx.accounts.pass);
        require!(season.is_open(Clock::get()?.unix_timestamp), DuelError::SeasonClosed);
        require!(season.stock() != 0, DuelError::SoldOut);
        require!(!pass.opening, DuelError::PackOpening);
        require!(pass.card == NO_CARD, DuelError::CollectFirst);
        pass.take_ticket()?;
        pass.opening = true;
        ctx.accounts.request_card()
    }

    /// Solana. Ask again if the random number is overdue. The ticket is already spent.
    pub fn retry_season_pack(ctx: Context<OpenSeasonPack>) -> Result<()> {
        let pass = &ctx.accounts.pass;
        require!(pass.opening, DuelError::WrongStatus);
        require!(Clock::get()?.unix_timestamp - pass.opening_since >= RETRY_SECS, DuelError::TooEarly);
        ctx.accounts.request_card()
    }

    /// Solana. Called only by the VRF program. Reserves a card for the player, or returns the ticket if none is left.
    pub fn fill_season_pack(ctx: Context<FillSeasonPack>, randomness: [u8; 32], nonce: u32) -> Result<()> {
        let pass = &mut ctx.accounts.pass;
        require!(pass.opening && pass.nonce == nonce, DuelError::StaleRoll);
        pass.opening = false;
        match ctx.accounts.season.draw(pass.lucky, &randomness) {
            Some(id) => pass.card = id,
            None => {
                let lucky = pass.lucky;
                pass.give_back(lucky);
            }
        }
        Ok(())
    }

    /// Solana. Move the reserved card from the season to the player's wallet.
    pub fn collect_card(ctx: Context<CollectCard>) -> Result<()> {
        ctx.accounts.pass.card = NO_CARD;
        let a = &ctx.accounts;
        season::transfer_card(&a.card, &a.collection, &a.season.to_account_info(), &a.player, &a.system_program, &[&[SEASON_SEED, &[ctx.bumps.season]]])
    }

    /// Solana. Burn a card's NFT for the physical card, and record who it is owed to.
    pub fn redeem_card(ctx: Context<RedeemCard>, id: u8) -> Result<()> {
        ctx.accounts.season.redeemed |= 1 << id;
        ctx.accounts.redemption.set_inner(Redemption { player: ctx.accounts.player.key(), at: Clock::get()?.unix_timestamp, card: id });
        let a = &ctx.accounts;
        // Core refuses this unless the signer owns the card.
        season::burn_card(&a.card, &a.collection, &a.player, &a.system_program)
    }

    /// Solana. Create the test coin and the vault for yield decks. Only the wallet that can upgrade this program.
    pub fn open_vault(ctx: Context<OpenVault>, keeper: Pubkey, rates: [u16; 3]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &mut ctx.accounts.vault;
        vault.set_inner(Vault { authority: ctx.accounts.authority.key(), keeper, rates: [0; 3], cumulative: [0; 3], updated_at: now, reserve: 0, principal: 0 });
        vault.set_rates(rates, true, now);
        Ok(())
    }

    /// Solana. Mint test coins into the reserve that pays rewards. They can only leave it as rewards.
    pub fn fund_reserve(ctx: Context<FundReserve>, amount: u64) -> Result<()> {
        ctx.accounts.vault.reserve += amount;
        let a = &ctx.accounts;
        mint_coins(&a.token_program, &a.coin, &a.pot, &a.vault, ctx.bumps.vault, amount)
    }

    /// Solana. Choose who may update the rates.
    pub fn set_keeper(ctx: Context<VaultAdmin>, keeper: Pubkey) -> Result<()> {
        ctx.accounts.vault.keeper = keeper;
        Ok(())
    }

    /// Solana. New yearly rates, from the keeper. Each moves by at most 2 points, unless the owner uses `force`.
    pub fn set_rates(ctx: Context<SetRates>, rates: [u16; 3], force: bool) -> Result<()> {
        let (signer, vault) = (ctx.accounts.signer.key(), &mut ctx.accounts.vault);
        require!(signer == vault.authority || (signer == vault.keeper && !force), DuelError::NotTheOwner);
        vault.set_rates(rates, force, Clock::get()?.unix_timestamp);
        Ok(())
    }

    /// Solana. Free test coins, once a day.
    pub fn claim_coins(ctx: Context<ClaimCoins>) -> Result<()> {
        ctx.accounts.claim.take(Clock::get()?.unix_timestamp)?;
        let a = &ctx.accounts;
        mint_coins(&a.token_program, &a.coin, &a.wallet, &a.vault, ctx.bumps.vault, vault::CLAIM)
    }

    /// Solana. Put coins in and get a deck that earns.
    pub fn open_yield_deck(ctx: Context<OpenYieldDeck>, slot: u8, tier: u8, amount: u64) -> Result<()> {
        require!(slot < vault::MAX_DECKS && tier < DECKS, DuelError::BadDeck);
        require!(amount >= vault::MIN_DEPOSIT, DuelError::DepositTooSmall);
        let now = Clock::get()?.unix_timestamp;
        let a = &mut *ctx.accounts;
        a.deck.set_inner(YieldDeck { owner: a.player.key(), slot, tier, principal: amount, opened_at: now, last_cumulative: a.vault.cumulative_now(tier, now), collected: 0 });
        a.vault.principal += amount;
        let accounts = TransferChecked { from: a.wallet.to_account_info(), mint: a.coin.to_account_info(), to: a.pot.to_account_info(), authority: a.player.to_account_info() };
        token::transfer_checked(CpiContext::new(a.token_program.key(), accounts), amount, vault::DECIMALS)
    }

    /// Solana. Pay a deck's rewards to its owner. The deck keeps earning.
    pub fn collect_yield(ctx: Context<CollectYield>, _slot: u8) -> Result<()> {
        let a = &mut *ctx.accounts;
        let rewards = a.vault.take_rewards(&mut a.deck, Clock::get()?.unix_timestamp);
        let winnings = match read_bet(&a.bet)? {
            Some(mut bet) => {
                let balance = std::mem::take(&mut bet.balance);
                write_bet(&a.bet, &bet)?;
                balance
            }
            None => 0,
        };
        pay_coins(&a.token_program, &a.coin, &a.pot, &a.wallet, &a.vault, ctx.bumps.vault, rewards + winnings)
    }

    /// Solana. Close a deck: its coins and rewards go back to the owner.
    pub fn cash_out(ctx: Context<CashOut>, _slot: u8) -> Result<()> {
        let a = &mut *ctx.accounts;
        let rewards = a.vault.take_rewards(&mut a.deck, Clock::get()?.unix_timestamp);
        a.vault.principal -= a.deck.principal;
        let mut total = a.deck.principal + rewards;
        if let Some(bet) = read_bet(&a.bet)? {
            require!(bet.stake == 0, DuelError::BetActive);
            total += bet.balance;
            // Close the battle wallet with the deck.
            let info = a.bet.to_account_info();
            a.player.add_lamports(info.lamports())?;
            info.sub_lamports(info.lamports())?;
            info.assign(&system_program::ID);
            info.resize(0)?;
        }
        pay_coins(&a.token_program, &a.coin, &a.pot, &a.wallet, &a.vault, ctx.bumps.vault, total)
    }

    /// Solana. Move reserve coins into a deck's battle wallet, so it can bet before it has earned enough. For demos.
    pub fn seed_bet(ctx: Context<SeedBet>, slot: u8, amount: u64) -> Result<()> {
        let a = &mut *ctx.accounts;
        a.vault.reserve = a.vault.reserve.checked_sub(amount).ok_or(DuelError::NotEnoughRewards)?;
        (a.bet.player, a.bet.slot) = (a.deck.owner, slot);
        a.bet.balance += amount;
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

fn bet_address(player: &Pubkey, slot: u8) -> Pubkey {
    Pubkey::find_program_address(&[BET_SEED, player.as_ref(), &[slot]], &crate::ID).0
}
/// The battle wallet at an address that was checked by its seeds, or `None` if the deck never had one.
fn read_bet(info: &AccountInfo) -> Result<Option<Bet>> {
    if info.owner != &crate::ID {
        return Ok(None);
    }
    Ok(Some(Bet::try_deserialize(&mut &info.try_borrow_data()?[..])?))
}
fn write_bet(info: &AccountInfo, bet: &Bet) -> Result<()> {
    bet.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])
}

impl<'info> Settle<'info> {
    /// Only touches stakes that are still locked to this duel, so a missing one can never stop the match from settling.
    fn settle_bets(&mut self) -> Result<()> {
        let (duel, id) = (&self.duel, self.duel.key());
        let locked = |info: &AccountInfo, stake: u64| -> Result<Option<Bet>> {
            Ok(if stake == 0 { None } else { read_bet(info)?.filter(|b| b.duel == id && b.stake > 0) })
        };
        let (mut host, mut guest) = (locked(&self.host_bet, duel.host_stake)?, locked(&self.guest_bet, duel.guest_stake)?);
        let won = duel.bet && duel.status == FINISHED;
        let cut = match (&mut host, &mut guest) {
            (Some(h), Some(g)) if won && duel.game.winner == 0 => h.win_from(g),
            (Some(h), Some(g)) if won && duel.game.winner == 1 => g.win_from(h),
            _ => 0,
        };
        for (info, bet) in [(&self.host_bet, &mut host), (&self.guest_bet, &mut guest)] {
            if let Some(bet) = bet {
                bet.release(); // a draw, a cancelled lobby or a match for rank only. After a win nothing is left to release.
                write_bet(info, bet)?;
            }
        }
        if cut > 0 {
            let mut vault = Vault::try_deserialize(&mut &self.vault.try_borrow_data()?[..])?;
            vault.reserve += cut;
            vault.try_serialize(&mut &mut self.vault.try_borrow_mut_data()?[..])?;
        }
        Ok(())
    }
}

fn mint_coins<'info>(token: &Program<'info, Token>, coin: &Account<'info, Mint>, to: &Account<'info, TokenAccount>, vault: &Account<'info, Vault>, bump: u8, amount: u64) -> Result<()> {
    let accounts = MintTo { mint: coin.to_account_info(), to: to.to_account_info(), authority: vault.to_account_info() };
    token::mint_to(CpiContext::new_with_signer(token.key(), accounts, &[&[VAULT_SEED, &[bump]]]), amount)
}

fn pay_coins<'info>(token: &Program<'info, Token>, coin: &Account<'info, Mint>, pot: &Account<'info, TokenAccount>, to: &Account<'info, TokenAccount>, vault: &Account<'info, Vault>, bump: u8, amount: u64) -> Result<()> {
    let accounts = TransferChecked { from: pot.to_account_info(), mint: coin.to_account_info(), to: to.to_account_info(), authority: vault.to_account_info() };
    token::transfer_checked(CpiContext::new_with_signer(token.key(), accounts, &[&[VAULT_SEED, &[bump]]]), amount, vault::DECIMALS)
}

/// The player's saved deck of this type, or the starter deck.
fn lineup(player: &Option<Box<Account<Player>>>, deck: u8) -> Lineup {
    player.as_ref().map_or(Lineup::starter(deck), |p| p.lineup(deck))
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

/// Ask the VRF oracle for a number, to be delivered to `callback` with `nonce` and `accounts` (the first one is the
/// account that waits for it).
fn random_number_ix(payer: Pubkey, oracle_queue: Pubkey, callback: &[u8], accounts: &[Pubkey], nonce: u32) -> anchor_lang::solana_program::instruction::Instruction {
    let nonce = nonce.to_le_bytes();
    let mut caller_seed = accounts[0].to_bytes();
    caller_seed[..4].copy_from_slice(&nonce);
    create_request_high_priority_scoped_randomness_ix_const(
        RequestRandomnessParams {
            payer,
            oracle_queue,
            callback_program_id: crate::ID,
            callback_discriminator: callback.to_vec(),
            accounts_metas: Some(accounts.iter().map(|k| SerializableAccountMeta { pubkey: *k, is_signer: false, is_writable: true }).collect()),
            caller_seed,
            callback_args: Some(nonce.to_vec()),
        },
        PROGRAM_IDENTITY,
    )
}

impl<'info> PlayTurn<'info> {
    fn request_roll(&mut self, now: i64) -> Result<()> {
        self.duel.nonce += 1;
        self.duel.pending_since = now;
        let ix = random_number_ix(self.player.key(), self.oracle_queue.key(), crate::instruction::ResolveTurn::DISCRIMINATOR, &[self.duel.key()], self.duel.nonce);
        self.invoke_signed_vrf(&self.player.to_account_info(), &ix)?;
        Ok(())
    }
}

impl<'info> OpenPack<'info> {
    fn request_pack(&mut self) -> Result<()> {
        self.cards.nonce += 1;
        self.cards.opening_since = Clock::get()?.unix_timestamp;
        let ix = random_number_ix(self.player.key(), self.oracle_queue.key(), crate::instruction::FillPack::DISCRIMINATOR, &[self.cards.key()], self.cards.nonce);
        self.invoke_signed_vrf(&self.player.to_account_info(), &ix)?;
        Ok(())
    }
}

impl<'info> OpenSeasonPack<'info> {
    fn request_card(&mut self) -> Result<()> {
        self.pass.nonce += 1;
        self.pass.opening_since = Clock::get()?.unix_timestamp;
        let ix = random_number_ix(self.player.key(), self.oracle_queue.key(), crate::instruction::FillSeasonPack::DISCRIMINATOR, &[self.pass.key(), self.season.key()], self.pass.nonce);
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
    /// The host's cards, only needed to play a custom deck.
    #[account(seeds = [PLAYER_SEED, host.key().as_ref()], bump)]
    pub host_player: Option<Box<Account<'info, Player>>>,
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

#[derive(Accounts)]
pub struct JoinDuel<'info> {
    pub player: Signer<'info>,
    #[account(mut)]
    pub duel: Box<Account<'info, Duel>>,
    /// The guest's cards, only needed to play a custom deck. The rollup reads them from Solana.
    #[account(seeds = [PLAYER_SEED, player.key().as_ref()], bump)]
    pub guest_player: Option<Box<Account<'info, Player>>>,
    /// The guest's bet on this duel, if they placed one. Read from Solana too.
    pub guest_bet: Option<Box<Account<'info, Bet>>>,
}

#[derive(Accounts)]
pub struct Cards<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(init_if_needed, payer = player, space = 8 + Player::INIT_SPACE, seeds = [PLAYER_SEED, player.key().as_ref()], bump)]
    pub cards: Box<Account<'info, Player>>,
    pub system_program: Program<'info, System>,
}

#[vrf]
#[derive(Accounts)]
pub struct OpenPack<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, seeds = [PLAYER_SEED, player.key().as_ref()], bump)]
    pub cards: Box<Account<'info, Player>>,
    /// CHECK: pinned to the production Solana queue. Test queues can be forged.
    #[account(mut, address = PACK_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct FillPack<'info> {
    #[account(mut)]
    pub cards: Box<Account<'info, Player>>,
}

#[derive(Accounts)]
pub struct StartSeason<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + Season::INIT_SPACE, seeds = [SEASON_SEED], bump)]
    pub season: Box<Account<'info, Season>>,
    /// CHECK: created here by Metaplex Core.
    #[account(mut, seeds = [COLLECTION_SEED], bump)]
    pub collection: UncheckedAccount<'info>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, crate::program::Duel>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ DuelError::NotTheOwner)]
    pub program_data: Box<Account<'info, ProgramData>>,
    /// CHECK: Metaplex Core.
    #[account(address = season::CORE)]
    pub core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SeasonAdmin<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [SEASON_SEED], bump, has_one = authority @ DuelError::NotTheOwner)]
    pub season: Box<Account<'info, Season>>,
}

#[derive(Accounts)]
#[instruction(id: u8)]
pub struct MintCard<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(mut, seeds = [SEASON_SEED], bump, has_one = authority @ DuelError::NotTheOwner)]
    pub season: Box<Account<'info, Season>>,
    /// CHECK: pinned by seeds.
    #[account(mut, seeds = [COLLECTION_SEED], bump)]
    pub collection: UncheckedAccount<'info>,
    /// CHECK: created here by Metaplex Core, which refuses an address that was used before.
    #[account(mut, seeds = [CARD_SEED, &[id]], bump)]
    pub card: UncheckedAccount<'info>,
    /// CHECK: Metaplex Core.
    #[account(address = season::CORE)]
    pub core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PlayClaw<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(init_if_needed, payer = player, space = 8 + Pass::INIT_SPACE, seeds = [PASS_SEED, player.key().as_ref()], bump)]
    pub pass: Box<Account<'info, Pass>>,
    pub system_program: Program<'info, System>,
}

#[vrf]
#[derive(Accounts)]
pub struct OpenSeasonPack<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, seeds = [PASS_SEED, player.key().as_ref()], bump)]
    pub pass: Box<Account<'info, Pass>>,
    #[account(seeds = [SEASON_SEED], bump)]
    pub season: Box<Account<'info, Season>>,
    /// CHECK: pinned to the production Solana queue. Test queues can be forged.
    #[account(mut, address = PACK_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct FillSeasonPack<'info> {
    #[account(mut)]
    pub pass: Box<Account<'info, Pass>>,
    #[account(mut, seeds = [SEASON_SEED], bump)]
    pub season: Box<Account<'info, Season>>,
}

#[derive(Accounts)]
pub struct CollectCard<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, seeds = [PASS_SEED, player.key().as_ref()], bump, constraint = pass.card != NO_CARD @ DuelError::NoSuchCard)]
    pub pass: Box<Account<'info, Pass>>,
    #[account(seeds = [SEASON_SEED], bump)]
    pub season: Box<Account<'info, Season>>,
    /// CHECK: pinned by seeds.
    #[account(seeds = [COLLECTION_SEED], bump)]
    pub collection: UncheckedAccount<'info>,
    /// CHECK: the reserved card, pinned by seeds.
    #[account(mut, seeds = [CARD_SEED, &[pass.card]], bump)]
    pub card: UncheckedAccount<'info>,
    /// CHECK: Metaplex Core.
    #[account(address = season::CORE)]
    pub core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(id: u8)]
pub struct RedeemCard<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, seeds = [SEASON_SEED], bump)]
    pub season: Box<Account<'info, Season>>,
    #[account(init, payer = player, space = 8 + Redemption::INIT_SPACE, seeds = [REDEEM_SEED, &[id]], bump)]
    pub redemption: Box<Account<'info, Redemption>>,
    /// CHECK: pinned by seeds.
    #[account(mut, seeds = [COLLECTION_SEED], bump)]
    pub collection: UncheckedAccount<'info>,
    /// CHECK: pinned by seeds. Core checks who owns it.
    #[account(mut, seeds = [CARD_SEED, &[id]], bump)]
    pub card: UncheckedAccount<'info>,
    /// CHECK: Metaplex Core.
    #[account(address = season::CORE)]
    pub core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OpenVault<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + Vault::INIT_SPACE, seeds = [VAULT_SEED], bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(init, payer = authority, mint::decimals = vault::DECIMALS, mint::authority = vault, seeds = [COIN_SEED], bump)]
    pub coin: Box<Account<'info, Mint>>,
    #[account(init, payer = authority, token::mint = coin, token::authority = vault, seeds = [POT_SEED], bump)]
    pub pot: Box<Account<'info, TokenAccount>>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, crate::program::Duel>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ DuelError::NotTheOwner)]
    pub program_data: Box<Account<'info, ProgramData>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundReserve<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED], bump, has_one = authority @ DuelError::NotTheOwner)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [COIN_SEED], bump)]
    pub coin: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [POT_SEED], bump)]
    pub pot: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct VaultAdmin<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED], bump, has_one = authority @ DuelError::NotTheOwner)]
    pub vault: Box<Account<'info, Vault>>,
}

#[derive(Accounts)]
pub struct SetRates<'info> {
    pub signer: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED], bump)]
    pub vault: Box<Account<'info, Vault>>,
}

#[derive(Accounts)]
pub struct ClaimCoins<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(init_if_needed, payer = player, space = 8 + Claim::INIT_SPACE, seeds = [CLAIM_SEED, player.key().as_ref()], bump)]
    pub claim: Box<Account<'info, Claim>>,
    #[account(seeds = [VAULT_SEED], bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [COIN_SEED], bump)]
    pub coin: Box<Account<'info, Mint>>,
    #[account(init_if_needed, payer = player, associated_token::mint = coin, associated_token::authority = player)]
    pub wallet: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(slot: u8)]
pub struct OpenYieldDeck<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(init, payer = player, space = 8 + YieldDeck::INIT_SPACE, seeds = [YIELD_SEED, player.key().as_ref(), &[slot]], bump)]
    pub deck: Box<Account<'info, YieldDeck>>,
    #[account(mut, seeds = [VAULT_SEED], bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [COIN_SEED], bump)]
    pub coin: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [POT_SEED], bump)]
    pub pot: Box<Account<'info, TokenAccount>>,
    #[account(mut, associated_token::mint = coin, associated_token::authority = player)]
    pub wallet: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(slot: u8)]
pub struct CollectYield<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, seeds = [YIELD_SEED, player.key().as_ref(), &[slot]], bump)]
    pub deck: Box<Account<'info, YieldDeck>>,
    #[account(mut, seeds = [VAULT_SEED], bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [COIN_SEED], bump)]
    pub coin: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [POT_SEED], bump)]
    pub pot: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = player, associated_token::mint = coin, associated_token::authority = player)]
    pub wallet: Box<Account<'info, TokenAccount>>,
    /// CHECK: pinned by seeds; may not exist.
    #[account(mut, seeds = [BET_SEED, player.key().as_ref(), &[slot]], bump)]
    pub bet: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(slot: u8)]
pub struct CashOut<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, seeds = [YIELD_SEED, player.key().as_ref(), &[slot]], bump, close = player)]
    pub deck: Box<Account<'info, YieldDeck>>,
    #[account(mut, seeds = [VAULT_SEED], bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [COIN_SEED], bump)]
    pub coin: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [POT_SEED], bump)]
    pub pot: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = player, associated_token::mint = coin, associated_token::authority = player)]
    pub wallet: Box<Account<'info, TokenAccount>>,
    /// CHECK: pinned by seeds; may not exist.
    #[account(mut, seeds = [BET_SEED, player.key().as_ref(), &[slot]], bump)]
    pub bet: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(slot: u8)]
pub struct HostBet<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut)]
    pub duel: Box<Account<'info, Duel>>,
    #[account(mut, seeds = [YIELD_SEED, player.key().as_ref(), &[slot]], bump)]
    pub deck: Box<Account<'info, YieldDeck>>,
    #[account(init_if_needed, payer = player, space = 8 + Bet::INIT_SPACE, seeds = [BET_SEED, player.key().as_ref(), &[slot]], bump)]
    pub bet: Box<Account<'info, Bet>>,
    #[account(mut, seeds = [VAULT_SEED], bump)]
    pub vault: Box<Account<'info, Vault>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(slot: u8)]
pub struct GuestBet<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    /// CHECK: only its address is used. `join_duel` compares it with the duel being joined.
    pub duel: UncheckedAccount<'info>,
    #[account(mut, seeds = [YIELD_SEED, player.key().as_ref(), &[slot]], bump)]
    pub deck: Box<Account<'info, YieldDeck>>,
    #[account(init_if_needed, payer = player, space = 8 + Bet::INIT_SPACE, seeds = [BET_SEED, player.key().as_ref(), &[slot]], bump)]
    pub bet: Box<Account<'info, Bet>>,
    #[account(mut, seeds = [VAULT_SEED], bump)]
    pub vault: Box<Account<'info, Vault>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(slot: u8)]
pub struct ReleaseBet<'info> {
    pub player: Signer<'info>,
    #[account(mut, seeds = [BET_SEED, player.key().as_ref(), &[slot]], bump)]
    pub bet: Box<Account<'info, Bet>>,
    /// CHECK: only tells whether the duel still exists.
    #[account(address = bet.duel)]
    pub duel: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(slot: u8)]
pub struct SeedBet<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    /// CHECK: the deck's owner, checked by the deck's seeds.
    pub player: UncheckedAccount<'info>,
    #[account(seeds = [YIELD_SEED, player.key().as_ref(), &[slot]], bump)]
    pub deck: Box<Account<'info, YieldDeck>>,
    #[account(init_if_needed, payer = authority, space = 8 + Bet::INIT_SPACE, seeds = [BET_SEED, player.key().as_ref(), &[slot]], bump)]
    pub bet: Box<Account<'info, Bet>>,
    #[account(mut, seeds = [VAULT_SEED], bump, has_one = authority @ DuelError::NotTheOwner)]
    pub vault: Box<Account<'info, Vault>>,
    pub system_program: Program<'info, System>,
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
    /// CHECK: pinned by seeds; may not exist.
    #[account(mut, seeds = [BET_SEED, duel.host.as_ref(), &[duel.host_slot]], bump)]
    pub host_bet: UncheckedAccount<'info>,
    /// CHECK: pinned by seeds; may not exist.
    #[account(mut, seeds = [BET_SEED, duel.guest.as_ref(), &[duel.guest_slot]], bump)]
    pub guest_bet: UncheckedAccount<'info>,
    /// CHECK: pinned by seeds. Only read when a stake was won.
    #[account(mut, seeds = [VAULT_SEED], bump)]
    pub vault: UncheckedAccount<'info>,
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
    #[msg("This lobby is for another player")]
    NotInvited,
    #[msg("A deck is 8 different cards")]
    BadCards,
    #[msg("That creature is not unlocked")]
    LockedCreature,
    #[msg("That picture is not unlocked")]
    LockedPicture,
    #[msg("Each picture can be used once per deck")]
    RepeatedPicture,
    #[msg("You need a Pack Ticket")]
    NoTicket,
    #[msg("Today's free tickets are used up")]
    NoFreeTickets,
    #[msg("Your last pack is still opening")]
    PackOpening,
    #[msg("Only the owner of the program can do that")]
    NotTheOwner,
    #[msg("There is no such card")]
    NoSuchCard,
    #[msg("The season is not open")]
    SeasonClosed,
    #[msg("Every card of the season has been pulled")]
    SoldOut,
    #[msg("Collect your last card first")]
    CollectFirst,
    #[msg("You need a Season Ticket")]
    NoSeasonTicket,
    #[msg("Free coins can be claimed once a day")]
    ClaimedToday,
    #[msg("A deck needs at least 10 tUSD")]
    DepositTooSmall,
    #[msg("That deck is in a bet")]
    BetActive,
    #[msg("That deck has not earned enough to bet")]
    NotEnoughRewards,
    #[msg("The bet is not visible on the rollup yet")]
    BetNotReady,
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
