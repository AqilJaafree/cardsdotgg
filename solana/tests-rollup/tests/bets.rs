//! Match bets on both ledgers: stakes are locked on Solana, the match is played on the rollup, and settling moves
//! them. Needs the compiled program.
use anchor_lang::{prelude::Pubkey, AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::{associated_token::{self, get_associated_token_address}, token::{self, TokenAccount}};
use duel::{accounts as acc, instruction as ix, state::*, vault::*, DuelError, BET_SEED, CLAIM_SEED, COIN_SEED, DUEL_SEED, ORACLE_SECS, POT_SEED, PROFILE_SEED, TREASURY_SEED, TURN_SECS, VAULT_SEED, YIELD_SEED};
use ephemeral_rollups_sdk::{consts::*, pda::*};
use magicsvm::{MagicSVM, TransactionTarget, TransactionTarget::*};
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const SOL: u64 = 1_000_000_000;
const RESERVE: u64 = 1_000_000_000_000;
const SYSTEM: Pubkey = anchor_lang::system_program::ID;
const LOADER: Pubkey = Pubkey::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");

fn addr(p: Pubkey) -> Address {
    Address::new_from_array(p.to_bytes())
}
fn key(k: &Keypair) -> Pubkey {
    Pubkey::new_from_array(k.pubkey().to_bytes())
}
fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &duel::ID).0
}
fn vault() -> Pubkey {
    pda(&[VAULT_SEED])
}
fn deck_of(p: &Keypair) -> Pubkey {
    pda(&[YIELD_SEED, key(p).as_ref(), &[0]])
}
fn bet_of(p: &Keypair) -> Pubkey {
    pda(&[BET_SEED, key(p).as_ref(), &[0]])
}
fn wallet(p: &Keypair) -> Pubkey {
    get_associated_token_address(&key(p), &pda(&[COIN_SEED]))
}
fn call(data: impl InstructionData, accounts: impl ToAccountMetas) -> Instruction {
    let accounts = accounts.to_account_metas(None).into_iter();
    Instruction {
        program_id: addr(duel::ID),
        accounts: accounts.map(|m| AccountMeta { pubkey: addr(m.pubkey), is_signer: m.is_signer, is_writable: m.is_writable }).collect(),
        data: data.data(),
    }
}
fn is(r: Result<u64, String>, e: DuelError) {
    let want = format!("Custom({})", 6000 + e as u32);
    let got = r.expect_err("should have been refused");
    assert!(got.contains(&want), "wanted {want}, got {got}");
}

struct World {
    svm: MagicSVM,
    owner: Keypair,
    host: Keypair,
    guest: Keypair,
    host_session: Keypair,
    guest_session: Keypair,
    duel: Pubkey,
}

impl World {
    /// An open vault. The host has 100 tUSD in a deck and the guest 500, both at 50% a year, and three days have passed.
    fn new() -> World {
        let mut svm = MagicSVM::new();
        svm.add_program_from_file(addr(duel::ID), concat!(env!("CARGO_MANIFEST_DIR"), "/../target/deploy/duel.so")).unwrap();
        let program_data = Pubkey::find_program_address(&[duel::ID.as_ref()], &LOADER).0;
        let (owner, host, guest, host_session) = (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
        let mut data = svm.get_account_for(Base, &addr(program_data)).unwrap();
        data.data[12] = 1;
        data.data[13..45].copy_from_slice(key(&owner).as_ref());
        svm.set_account(addr(program_data), data).unwrap();
        for k in [&owner, &host, &guest] {
            svm.airdrop(&k.pubkey(), 10 * SOL).unwrap();
        }
        let duel = pda(&[DUEL_SEED, key(&host).as_ref(), key(&host_session).as_ref()]);
        let mut w = World { svm, owner, host, guest, host_session, guest_session: Keypair::new(), duel };
        w.later(1_790_000_000);
        let (o, coin, pot) = (w.owner.insecure_clone(), pda(&[COIN_SEED]), pda(&[POT_SEED]));
        let open = acc::OpenVault { authority: key(&o), vault: vault(), coin, pot, program: duel::ID, program_data, token_program: token::ID, system_program: SYSTEM };
        w.send(Base, &[&o], &[call(ix::OpenVault { keeper: key(&o), rates: [5_000; 3] }, open)]).unwrap();
        let fund = acc::FundReserve { authority: key(&o), vault: vault(), coin, pot, token_program: token::ID };
        w.send(Base, &[&o], &[call(ix::FundReserve { amount: RESERVE }, fund)]).unwrap();
        for (p, amount) in [(w.host.insecure_clone(), 100_000_000), (w.guest.insecure_clone(), 500_000_000)] {
            let claim = acc::ClaimCoins { player: key(&p), claim: pda(&[CLAIM_SEED, key(&p).as_ref()]), vault: vault(), coin, wallet: wallet(&p), token_program: token::ID, associated_token_program: associated_token::ID, system_program: SYSTEM };
            let deposit = acc::OpenYieldDeck { player: key(&p), deck: deck_of(&p), vault: vault(), coin, pot, wallet: wallet(&p), token_program: token::ID, system_program: SYSTEM };
            w.send(Base, &[&p], &[call(ix::ClaimCoins {}, claim), call(ix::OpenYieldDeck { slot: 0, tier: 2, amount }, deposit)]).unwrap();
        }
        w.later(3 * 86_400);
        w
    }
    fn send(&mut self, on: TransactionTarget, signers: &[&Keypair], ixs: &[Instruction]) -> Result<u64, String> {
        self.svm.expire_blockhash_for(on);
        let tx = Transaction::new(signers, Message::new(ixs, Some(&signers[0].pubkey())), self.svm.latest_blockhash_for(on));
        self.svm.send_transaction_to(on, tx).map(|m| m.compute_units_consumed).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))
    }
    fn later(&mut self, secs: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.unix_timestamp += secs;
        self.svm.set_sysvar(&c);
    }
    fn open(&mut self, bet: bool) -> Result<u64, String> {
        let (h, session) = (self.host.insecure_clone(), key(&self.host_session));
        let create = acc::CreateDuel { host: key(&h), duel: self.duel, host_profile: pda(&[PROFILE_SEED, key(&h).as_ref()]), treasury: pda(&[TREASURY_SEED]), host_player: None, system_program: SYSTEM };
        let stake = acc::HostBet { player: key(&h), duel: self.duel, deck: deck_of(&h), bet: bet_of(&h), vault: vault(), system_program: SYSTEM };
        let delegate = acc::DelegateDuel {
            host: key(&h),
            duel: self.duel,
            validator: Pubkey::new_from_array(self.svm.validator_identity().to_bytes()),
            buffer_duel: delegate_buffer_pda_from_delegated_account_and_owner_program(&self.duel, &duel::ID),
            delegation_record_duel: delegation_record_pda_from_delegated_account(&self.duel),
            delegation_metadata_duel: delegation_metadata_pda_from_delegated_account(&self.duel),
            owner_program: duel::ID,
            delegation_program: DELEGATION_PROGRAM_ID,
            system_program: SYSTEM,
        };
        let mut ixs = vec![call(ix::CreateDuel { session, deck: 0, rival: Pubkey::default() }, create)];
        if bet {
            ixs.push(call(ix::HostBet { slot: 0 }, stake));
        }
        ixs.push(call(ix::DelegateDuel { session }, delegate));
        self.send(Base, &[&h], &ixs)
    }
    fn guest_bet(&mut self) -> Result<u64, String> {
        let g = self.guest.insecure_clone();
        let a = acc::GuestBet { player: key(&g), duel: self.duel, deck: deck_of(&g), bet: bet_of(&g), vault: vault(), system_program: SYSTEM };
        self.send(Base, &[&g], &[call(ix::GuestBet { _slot: 0 }, a)])
    }
    fn join_as(&mut self, g: &Keypair, bet: Option<Pubkey>) -> Result<u64, String> {
        let a = acc::JoinDuel { player: key(g), duel: self.duel, guest_player: None, guest_bet: bet };
        let i = call(ix::JoinDuel { session: key(&self.guest_session), deck: 1 }, a);
        self.send(Ephemeral, &[g], &[i])
    }
    fn join(&mut self, bet: bool) -> Result<u64, String> {
        let g = self.guest.insecure_clone();
        self.ping();
        self.join_as(&g, bet.then(|| bet_of(&g)))
    }
    fn play(&mut self, p: &Keypair, data: impl InstructionData) {
        let i = call(data, acc::Play { player: key(p), duel: self.duel });
        self.send(Ephemeral, &[p], &[i]).unwrap();
    }
    fn ping(&mut self) {
        let s = self.host_session.insecure_clone();
        self.play(&s, ix::Ping {});
    }
    fn finish(&mut self) {
        let s = self.host_session.insecure_clone();
        let a = acc::FinishDuel { payer: key(&s), duel: self.duel, duel_program: duel::ID, magic_program: MAGIC_PROGRAM_ID, magic_context: MAGIC_CONTEXT_ID };
        self.send(Ephemeral, &[&s], &[call(ix::FinishDuel {}, a)]).unwrap();
        assert!(self.svm.get_account_for(Base, &addr(self.duel)).map_or(true, |a| a.data.is_empty()), "settled");
    }
    fn give_up(&mut self, host: bool) {
        let s = if host { &self.host_session } else { &self.guest_session }.insecure_clone();
        self.play(&s, ix::Forfeit {});
        self.finish();
    }
    fn release(&mut self, p: &Keypair) -> Result<u64, String> {
        self.send(Base, &[p], &[call(ix::ReleaseBet { _slot: 0 }, acc::ReleaseBet { player: key(p), bet: bet_of(p), duel: self.duel })])
    }
    fn pay_accounts(p: &Keypair) -> acc::CashOut {
        acc::CashOut { player: key(p), deck: deck_of(p), vault: vault(), coin: pda(&[COIN_SEED]), pot: pda(&[POT_SEED]), wallet: wallet(p), bet: bet_of(p), token_program: token::ID, associated_token_program: associated_token::ID, system_program: SYSTEM }
    }
    fn cash_out(&mut self, p: &Keypair) -> Result<u64, String> {
        self.send(Base, &[p], &[call(ix::CashOut { _slot: 0 }, Self::pay_accounts(p))])
    }
    fn read<T: AccountDeserialize>(&self, on: TransactionTarget, at: Pubkey) -> T {
        T::try_deserialize(&mut &self.svm.get_account_for(on, &addr(at)).unwrap().data[..]).unwrap()
    }
    /// (balance, stake) of a player's battle wallet.
    fn bet(&self, p: &Keypair) -> (u64, u64) {
        let b: Bet = self.read(Base, bet_of(p));
        (b.balance, b.stake)
    }
    fn coins(&self, at: Pubkey) -> u64 {
        self.read::<TokenAccount>(Base, at).amount
    }
    /// Every coin in the pot belongs to exactly one of: deposits, the reserve, a battle wallet.
    fn check(&self) {
        let v: Vault = self.read(Base, vault());
        let mut held = v.reserve + v.principal;
        for p in [&self.host, &self.guest] {
            if self.svm.get_account_for(Base, &addr(bet_of(p))).is_some_and(|a| !a.data.is_empty()) {
                let (balance, stake) = self.bet(p);
                held += balance + stake;
            }
        }
        assert_eq!(self.coins(pda(&[POT_SEED])), held);
    }
}

#[test]
fn the_winner_takes_the_stake_and_can_cash_it_out() {
    let mut w = World::new();
    println!("create + bet + delegate: {} CU", w.open(true).unwrap());
    println!("guest bet: {} CU", w.guest_bet().unwrap());
    println!("join with a bet: {} CU", w.join(true).unwrap());
    let (h, g) = (w.host.insecure_clone(), w.guest.insecure_clone());
    let d: Duel = w.read(Ephemeral, w.duel);
    assert_eq!((d.bet, d.host_stake, d.guest_stake), (true, 100_000, 500_000));
    let (a, b) = (w.bet(&h).0, w.bet(&g).0);
    is(w.cash_out(&g), DuelError::BetActive);
    w.check();
    let reserve = w.read::<Vault>(Base, vault()).reserve;
    w.give_up(false);
    assert_eq!((w.bet(&h), w.bet(&g)), ((a + 100_000 + 475_000, 0), (b, 0)));
    assert_eq!(w.read::<Vault>(Base, vault()).reserve, reserve + 25_000);
    w.check();
    println!("cash out: {} CU", w.cash_out(&h).unwrap());
    assert!(w.coins(wallet(&h)) >= CLAIM + a + 575_000);
    assert!(w.svm.get_account_for(Base, &addr(bet_of(&h))).map_or(true, |a| a.data.is_empty()), "closed with the deck");
    w.check();
}

#[test]
fn a_guest_can_win_the_hosts_stake() {
    let mut w = World::new();
    w.open(true).unwrap();
    w.guest_bet().unwrap();
    w.join(true).unwrap();
    let (h, g) = (w.host.insecure_clone(), w.guest.insecure_clone());
    let (a, b) = (w.bet(&h).0, w.bet(&g).0);
    w.give_up(true);
    assert_eq!((w.bet(&h), w.bet(&g)), ((a, 0), (b + 500_000 + 95_000, 0)));
    w.check();
}

#[test]
fn no_stake_moves_unless_both_players_bet() {
    // The guest has no bet: rank only, and the host gets the stake back even after losing.
    let mut w = World::new();
    w.open(true).unwrap();
    w.join(false).unwrap();
    let h = w.host.insecure_clone();
    let a = w.bet(&h).0;
    w.give_up(true);
    assert_eq!(w.bet(&h), (a + 100_000, 0));
    w.check();
    // The host has no bet: the same for the guest.
    let mut w = World::new();
    w.open(false).unwrap();
    w.guest_bet().unwrap();
    w.join(true).unwrap();
    let g = w.guest.insecure_clone();
    let b = w.bet(&g).0;
    w.give_up(false);
    assert_eq!(w.bet(&g), (b + 500_000, 0));
    w.check();
}

#[test]
fn a_cancelled_lobby_and_a_draw_give_the_stakes_back() {
    let mut w = World::new();
    w.open(true).unwrap();
    let (h, g, s) = (w.host.insecure_clone(), w.guest.insecure_clone(), w.host_session.insecure_clone());
    w.play(&s, ix::CancelDuel {});
    w.finish();
    assert_eq!(w.bet(&h).1, 0);
    w.check();

    w.host_session = Keypair::new();
    w.duel = pda(&[DUEL_SEED, key(&h).as_ref(), key(&w.host_session).as_ref()]);
    w.open(true).unwrap();
    w.guest_bet().unwrap();
    w.join(true).unwrap();
    let before = (w.bet(&h).0, w.bet(&g).0);
    // A random number that never comes ends the match in a draw.
    let d: Duel = w.read(Ephemeral, w.duel);
    let mover = if d.game.mover == 0 { &w.host_session } else { &w.guest_session }.insecure_clone();
    let turn = acc::PlayTurn {
        player: key(&mover),
        duel: w.duel,
        oracle_queue: ephemeral_rollups_sdk::vrf::consts::DEFAULT_EPHEMERAL_QUEUE,
        program_identity: pda(&[b"identity"]),
        vrf_program: ephemeral_rollups_sdk::vrf::consts::VRF_PROGRAM_ID,
        slot_hashes: Pubkey::from_str_const("SysvarS1otHashes111111111111111111111111111"),
        system_program: SYSTEM,
    };
    w.send(Ephemeral, &[&mover], &[call(ix::PlayTurn { moves: vec![[0, 0], [1, 0]] }, turn)]).unwrap();
    w.later(TURN_SECS + ORACLE_SECS + 1);
    w.play(&mover, ix::ClaimTimeout {});
    w.finish();
    assert_eq!((w.bet(&h), w.bet(&g)), ((before.0 + 100_000, 0), (before.1 + 500_000, 0)));
    w.check();
}

#[test]
fn a_stake_cannot_be_pulled_out_of_a_running_match() {
    let mut w = World::new();
    let (h, g) = (w.host.insecure_clone(), w.guest.insecure_clone());
    w.open(true).unwrap();
    w.guest_bet().unwrap();
    is(w.guest_bet(), DuelError::BetActive);
    w.join(true).unwrap();
    w.later(BET_SECS - 60);
    is(w.release(&h), DuelError::BetActive);
    is(w.release(&g), DuelError::BetActive);
    is(w.cash_out(&h), DuelError::BetActive);
    // Collecting pays rewards, never the stake.
    let stake = w.bet(&g).1;
    let a = World::pay_accounts(&g);
    let collect = acc::CollectYield { player: a.player, deck: a.deck, vault: a.vault, coin: a.coin, pot: a.pot, wallet: a.wallet, bet: a.bet, token_program: a.token_program, associated_token_program: a.associated_token_program, system_program: a.system_program };
    w.send(Base, &[&g], &[call(ix::CollectYield { _slot: 0 }, collect)]).unwrap();
    assert_eq!(w.bet(&g), (0, stake));
    w.check();
    // A match that never comes back does not keep the stakes for good. Settling later moves nothing.
    w.later(61);
    w.release(&h).unwrap();
    w.release(&g).unwrap();
    let before = (w.bet(&h), w.bet(&g));
    w.give_up(false);
    assert_eq!((w.bet(&h), w.bet(&g)), before);
    w.check();
}

#[test]
fn a_guest_who_missed_the_seat_gets_the_stake_back() {
    let mut w = World::new();
    let g = w.guest.insecure_clone();
    w.open(true).unwrap();
    w.guest_bet().unwrap();
    let other = Keypair::new();
    w.ping();
    w.join_as(&other, None).unwrap();
    is(w.release(&g), DuelError::BetActive);
    w.give_up(true);
    let (balance, stake) = w.bet(&g);
    assert_eq!(stake, 500_000);
    w.release(&g).unwrap();
    assert_eq!(w.bet(&g), (balance + stake, 0));
    is(w.release(&g), DuelError::WrongStatus);
    w.check();
}

#[test]
fn old_foreign_and_unearned_bets_are_refused() {
    let mut w = World::new();
    let (h, other) = (w.host.insecure_clone(), Keypair::new());
    w.open(true).unwrap();
    // Somebody else's bet.
    w.guest_bet().unwrap();
    w.ping();
    let theirs = bet_of(&w.guest);
    is(w.join_as(&other, Some(theirs)), DuelError::BetNotReady);
    // Too old to be sure that the match ends before the stakes can be taken back.
    w.later(JOIN_SECS + 1);
    is(w.join(true), DuelError::BetNotReady);
    w.join(false).unwrap();
    assert!(!w.read::<Duel>(Ephemeral, w.duel).bet);
    w.give_up(false);
    // A deck that has just been emptied has nothing to stake.
    let a = World::pay_accounts(&h);
    let collect = acc::CollectYield { player: a.player, deck: a.deck, vault: a.vault, coin: a.coin, pot: a.pot, wallet: a.wallet, bet: a.bet, token_program: a.token_program, associated_token_program: a.associated_token_program, system_program: a.system_program };
    w.send(Base, &[&h], &[call(ix::CollectYield { _slot: 0 }, collect)]).unwrap();
    w.host_session = Keypair::new();
    w.duel = pda(&[DUEL_SEED, key(&h).as_ref(), key(&w.host_session).as_ref()]);
    is(w.open(true), DuelError::NotEnoughRewards);
    w.open(false).unwrap();
}

#[test]
fn only_the_owner_seeds_a_battle_wallet() {
    let mut w = World::new();
    let (o, h) = (w.owner.insecure_clone(), w.host.insecure_clone());
    for by in [&h, &o] {
        let a = acc::SeedBet { authority: key(by), player: key(&h), deck: deck_of(&h), bet: bet_of(&h), vault: vault(), system_program: SYSTEM };
        let r = w.send(Base, &[by], &[call(ix::SeedBet { slot: 0, amount: 1_000_000 }, a)]);
        if key(by) == key(&o) { r.unwrap(); } else { is(r, DuelError::NotTheOwner); }
    }
    assert_eq!(w.bet(&h), (1_000_000, 0));
    w.check();
}
