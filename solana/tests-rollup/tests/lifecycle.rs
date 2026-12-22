//! The whole match on both ledgers in one process: create and delegate on Solana, play on the rollup with VRF
//! callbacks, then settle back on Solana. Loads the compiled program, so run `anchor build --ignore-keys` first.
use anchor_lang::{prelude::Pubkey, AccountDeserialize, InstructionData, ToAccountMetas};
use duel::{accounts as acc, collection::Player, engine::*, instruction as ix, state::*, DuelError, BET_SEED, DUEL_SEED, PLAYER_SEED, LOBBY_SECS, ORACLE_SECS, PROFILE_SEED, RETRY_SECS, TREASURY_SEED, TURN_SECS, VAULT_SEED};
use ephemeral_rollups_sdk::{consts::*, pda::*, vrf::consts::*};
use magicsvm::{MagicSVM, TransactionTarget, TransactionTarget::*};
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const SOL: u64 = 1_000_000_000;
const SYSTEM: Pubkey = anchor_lang::system_program::ID;
const SLOT_HASHES: Pubkey = Pubkey::from_str_const("SysvarS1otHashes111111111111111111111111111");

fn addr(p: Pubkey) -> Address {
    Address::new_from_array(p.to_bytes())
}
fn key(k: &Keypair) -> Pubkey {
    Pubkey::new_from_array(k.pubkey().to_bytes())
}
fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &duel::ID).0
}
fn profile_of(p: Pubkey) -> Pubkey {
    pda(&[PROFILE_SEED, p.as_ref()])
}
fn player_of(p: Pubkey) -> Pubkey {
    pda(&[PLAYER_SEED, p.as_ref()])
}
fn bet_of(p: Pubkey) -> Pubkey {
    pda(&[BET_SEED, p.as_ref(), &[0]])
}
fn call(data: impl InstructionData, accounts: impl ToAccountMetas) -> Instruction {
    let accounts = accounts.to_account_metas(None).into_iter();
    Instruction {
        program_id: addr(duel::ID),
        accounts: accounts.map(|m| AccountMeta { pubkey: addr(m.pubkey), is_signer: m.is_signer, is_writable: m.is_writable }).collect(),
        data: data.data(),
    }
}

struct World {
    svm: MagicSVM,
    host: Keypair,
    host_session: Keypair,
    guest: Keypair,
    guest_session: Keypair,
    duel: Pubkey,
}

impl World {
    fn new() -> World {
        let mut svm = MagicSVM::new();
        svm.add_program_from_file(addr(duel::ID), concat!(env!("CARGO_MANIFEST_DIR"), "/../target/deploy/duel.so")).expect("run `anchor build --ignore-keys` first");
        let (host, host_session) = (Keypair::new(), Keypair::new());
        svm.airdrop(&host.pubkey(), SOL).unwrap();
        let duel = pda(&[DUEL_SEED, key(&host).as_ref(), key(&host_session).as_ref()]);
        // The guest and both session keys never get any SOL.
        World { svm, host, host_session, guest: Keypair::new(), guest_session: Keypair::new(), duel }
    }

    /// Send and return the program's custom error code on failure.
    fn send(&mut self, on: TransactionTarget, signers: &[&Keypair], ixs: &[Instruction]) -> Result<u64, String> {
        self.svm.expire_blockhash_for(on);
        let tx = Transaction::new(signers, Message::new(ixs, Some(&signers[0].pubkey())), self.svm.latest_blockhash_for(on));
        self.svm.send_transaction_to(on, tx).map(|m| m.compute_units_consumed).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))
    }

    fn open(&mut self, deck: u8) {
        self.open_for(deck, Pubkey::default(), false);
    }

    fn open_for(&mut self, deck: u8, rival: Pubkey, custom: bool) {
        let host = key(&self.host);
        let session = key(&self.host_session);
        let create = call(
            ix::CreateDuel { session, deck, rival },
            acc::CreateDuel { host, duel: self.duel, host_profile: profile_of(host), treasury: pda(&[TREASURY_SEED]), host_player: custom.then(|| player_of(host)), system_program: SYSTEM },
        );
        let validator = Pubkey::new_from_array(self.svm.validator_identity().to_bytes());
        let delegate = call(
            ix::DelegateDuel { session },
            acc::DelegateDuel {
                host,
                duel: self.duel,
                validator,
                buffer_duel: delegate_buffer_pda_from_delegated_account_and_owner_program(&self.duel, &duel::ID),
                delegation_record_duel: delegation_record_pda_from_delegated_account(&self.duel),
                delegation_metadata_duel: delegation_metadata_pda_from_delegated_account(&self.duel),
                owner_program: duel::ID,
                delegation_program: DELEGATION_PROGRAM_ID,
                system_program: SYSTEM,
            },
        );
        let host = self.host.insecure_clone();
        let cu = self.send(Base, &[&host], &[create, delegate]).unwrap();
        println!("create + delegate: {cu} CU");
    }

    fn play_ix(&self, player: &Keypair, data: impl InstructionData) -> Instruction {
        call(data, acc::Play { player: key(player), duel: self.duel })
    }

    fn join_ix(&self, guest: &Keypair, deck: u8, custom: bool) -> Instruction {
        let accounts = acc::JoinDuel { player: key(guest), duel: self.duel, guest_player: custom.then(|| player_of(key(guest))), guest_bet: None };
        call(ix::JoinDuel { session: key(&self.guest_session), deck }, accounts)
    }

    fn cards(&self, p: &Keypair) -> Player {
        Player::try_deserialize(&mut &self.svm.get_account_for(Base, &addr(player_of(key(p)))).unwrap().data[..]).unwrap()
    }

    fn cards_call(&mut self, p: &Keypair, data: impl InstructionData) -> Result<u64, String> {
        let i = call(data, acc::Cards { player: key(p), cards: player_of(key(p)), system_program: SYSTEM });
        self.send(Base, &[p], &[i])
    }

    fn pack_call(&mut self, p: &Keypair, data: impl InstructionData) -> Result<u64, String> {
        let accounts = acc::OpenPack {
            player: key(p),
            cards: player_of(key(p)),
            oracle_queue: DEFAULT_QUEUE,
            program_identity: pda(&[b"identity"]),
            vrf_program: VRF_PROGRAM_ID,
            slot_hashes: SLOT_HASHES,
            system_program: SYSTEM,
        };
        self.send(Base, &[p], &[call(data, accounts)])
    }

    fn join(&mut self, deck: u8) -> Result<u64, String> {
        let guest = self.guest.insecure_clone();
        let i = self.join_ix(&guest, deck, false);
        self.send(Ephemeral, &[&guest], &[i])
    }

    fn turn_accounts(&self, player: &Keypair) -> acc::PlayTurn {
        acc::PlayTurn {
            player: key(player),
            duel: self.duel,
            oracle_queue: DEFAULT_EPHEMERAL_QUEUE,
            program_identity: pda(&[b"identity"]),
            vrf_program: VRF_PROGRAM_ID,
            slot_hashes: SLOT_HASHES,
            system_program: SYSTEM,
        }
    }

    fn turn(&mut self, player: &Keypair, moves: Vec<[u8; 2]>) -> Result<u64, String> {
        let i = call(ix::PlayTurn { moves }, self.turn_accounts(player));
        self.send(Ephemeral, &[player], &[i])
    }

    fn simple(&mut self, player: &Keypair, data: impl InstructionData) -> Result<u64, String> {
        let i = self.play_ix(player, data);
        self.send(Ephemeral, &[player], &[i])
    }

    /// Deliver the random numbers due in the next slot. Returns the callback's compute units.
    fn roll(&mut self) -> Vec<Result<u64, String>> {
        let slot = self.svm.get_sysvar::<Clock>().slot;
        self.svm.warp_to_slot(slot + 1).into_iter().map(|r| r.map(|m| m.compute_units_consumed).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))).collect()
    }

    fn later(&mut self, secs: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.unix_timestamp += secs;
        self.svm.set_sysvar(&c);
    }

    fn state(&self) -> Duel {
        Duel::try_deserialize(&mut &self.svm.get_account_for(Ephemeral, &addr(self.duel)).unwrap().data[..]).unwrap()
    }
    fn profile(&self, p: Pubkey) -> Profile {
        Profile::try_deserialize(&mut &self.svm.get_account_for(Base, &addr(profile_of(p))).expect("profile").data[..]).unwrap()
    }
    fn lamports(&self, p: Pubkey) -> u64 {
        self.svm.get_account_for(Base, &addr(p)).map_or(0, |a| a.lamports)
    }
    fn mover(&self) -> Keypair {
        if self.state().game.mover == 0 { self.host_session.insecure_clone() } else { self.guest_session.insecure_clone() }
    }
    fn waiter(&self) -> Keypair {
        if self.state().game.mover == 1 { self.host_session.insecure_clone() } else { self.guest_session.insecure_clone() }
    }

    fn finish(&mut self, payer: &Keypair) -> Result<u64, String> {
        let i = call(
            ix::FinishDuel {},
            acc::FinishDuel { payer: key(payer), duel: self.duel, duel_program: duel::ID, magic_program: MAGIC_PROGRAM_ID, magic_context: MAGIC_CONTEXT_ID },
        );
        self.send(Ephemeral, &[payer], &[i])
    }

    fn settle_ix(&self, host: Pubkey, guest: Pubkey) -> Instruction {
        call(
            ix::Settle {},
            acc::Settle { duel: self.duel, host, host_profile: profile_of(host), guest_profile: profile_of(guest), treasury: pda(&[TREASURY_SEED]), system_program: SYSTEM, host_bet: bet_of(host), guest_bet: bet_of(guest), vault: pda(&[VAULT_SEED]) },
        )
    }

    fn assert_settled(&self) {
        assert_eq!(self.lamports(self.duel), 0, "the duel account is closed");
        assert_eq!(self.lamports(pda(&[TREASURY_SEED])), 0, "the treasury keeps nothing");
    }
}

/// The error is an Anchor custom code starting at 6000, in the order of `DuelError`.
fn is(r: Result<u64, String>, e: DuelError) {
    let want = format!("Custom({})", 6000 + e as u32);
    let got = r.expect_err("should have been refused");
    assert!(got.contains(&want), "wanted {want}, got {got}");
}

#[test]
fn a_full_match_settles_itself() {
    let mut w = World::new();
    let before = w.lamports(key(&w.host));
    w.open(0);
    println!("join: {} CU", w.join(2).unwrap());
    let (mut turns, mut max_turn, mut max_roll) = (0, 0, 0);
    while w.state().status == PLAYING {
        let me = w.mover();
        let energy = w.state().game.sides[w.state().game.mover as usize].active.energy;
        let attack = if energy >= 2 { POWER } else { ATTACK };
        max_turn = max_turn.max(w.turn(&me, vec![[ATTACH, 0], [attack, 0]]).unwrap());
        assert_ne!(w.state().pending, 0, "the attack waits for its random number");
        let rolls = w.roll();
        assert_eq!(rolls.len(), 1);
        max_roll = max_roll.max(rolls[0].clone().unwrap());
        turns += 1;
    }
    println!("{turns} turns, play_turn max {max_turn} CU, resolve_turn max {max_roll} CU");
    let end = w.state();
    assert_eq!(end.status, FINISHED);
    let session = w.guest_session.insecure_clone();
    println!("finish: {} CU", w.finish(&session).unwrap());

    w.assert_settled();
    let (h, g) = (w.profile(key(&w.host)), w.profile(key(&w.guest)));
    let (winner, loser) = if end.game.winner == 0 { (&h, &g) } else { (&g, &h) };
    assert_eq!((winner.rating, winner.wins, winner.losses), (516, 1, 0));
    assert_eq!((loser.rating, loser.wins, loser.losses), (484, 0, 1));
    assert_eq!(g.player, key(&w.guest));
    let cost = before - w.lamports(key(&w.host));
    println!("host paid {cost} lamports, of which {} is their profile", w.lamports(profile_of(key(&w.host))));
    assert!(cost < SOL / 100);
}

#[test]
fn a_known_guest_gets_no_second_deposit() {
    let mut w = World::new();
    for n in 1..=2 {
        w.open(1);
        w.join(1).unwrap();
        let g = w.guest_session.insecure_clone();
        w.simple(&g, ix::Forfeit {}).unwrap();
        w.finish(&g).unwrap();
        w.assert_settled();
        assert_eq!(w.profile(key(&w.guest)).losses, n);
        assert_eq!(w.profile(key(&w.host)).wins, n);
        w.host_session = Keypair::new();
        w.duel = pda(&[DUEL_SEED, key(&w.host).as_ref(), key(&w.host_session).as_ref()]);
    }
}

#[test]
fn a_cancelled_lobby_refunds_the_host() {
    let mut w = World::new();
    w.open(0);
    let s = w.host_session.insecure_clone();
    let g = w.guest.insecure_clone();
    is(w.simple(&g, ix::CancelDuel {}), DuelError::NotAPlayer);
    is(w.finish(&s), DuelError::WrongStatus);
    w.simple(&s, ix::CancelDuel {}).unwrap();
    is(w.join(0), DuelError::WrongStatus);
    w.finish(&s).unwrap();
    w.assert_settled();
    assert_eq!(w.profile(key(&w.host)).rating, 500);
}

#[test]
fn only_the_right_player_can_act() {
    let mut w = World::new();
    w.open(0);
    let (host, session, stranger) = (w.host.insecure_clone(), w.host_session.insecure_clone(), Keypair::new());
    let join_own = w.join_ix(&host, 0, false);
    is(w.send(Ephemeral, &[&host], &[join_own]), DuelError::OwnDuel);
    is(w.turn(&session, vec![[ATTACH, 0], [ATTACK, 0]]), DuelError::WrongStatus);
    is(w.join(3), DuelError::BadDeck);
    w.join(1).unwrap();
    is(w.join(1), DuelError::WrongStatus);
    is(w.turn(&stranger, vec![[ATTACH, 0], [ATTACK, 0]]), DuelError::NotAPlayer);
    is(w.simple(&stranger, ix::Forfeit {}), DuelError::NotAPlayer);
    let (mover, waiter) = (w.mover(), w.waiter());
    is(w.turn(&waiter, vec![[ATTACH, 0], [ATTACK, 0]]), DuelError::NotYourTurn);
    is(w.turn(&mover, vec![[ATTACH, 0]]), DuelError::BadMove);
    is(w.turn(&mover, vec![[ATTACH, 0], [POWER, 0]]), DuelError::NotEnoughEnergy);
    assert_eq!(w.state().game.sides[0].active.energy + w.state().game.sides[1].active.energy, 0, "a refused turn changes nothing");
    w.turn(&mover, vec![[ATTACH, 0], [ATTACK, 0]]).unwrap();
    is(w.turn(&mover, vec![[ATTACH, 0], [ATTACK, 0]]), DuelError::RollPending);
    is(w.finish(&mover), DuelError::WrongStatus);
}

#[test]
fn nobody_can_forge_a_roll() {
    let mut w = World::new();
    w.open(0);
    w.join(1).unwrap();
    let mover = w.mover();
    w.turn(&mover, vec![[ATTACH, 0], [ATTACK, 0]]).unwrap();
    // The real identity without its signature, then a stranger who can sign.
    let real = Pubkey::new_from_array(scoped_vrf_identity_const(&duel::ID).0);
    for fake in [real, key(&mover)] {
        let mut i = call(ix::ResolveTurn { randomness: [0; 32], nonce: 1 }, acc::ResolveTurn { vrf_program_identity: fake, duel: w.duel });
        i.accounts[0].is_signer = fake != real;
        assert!(w.send(Ephemeral, &[&mover], &[i]).is_err());
    }
    assert_eq!(w.state().pending, 1);
}

#[test]
fn a_late_roll_cannot_replace_a_retried_one() {
    let mut w = World::new();
    w.open(0);
    w.join(1).unwrap();
    let (mover, waiter) = (w.mover(), w.waiter());
    w.turn(&mover, vec![[ATTACH, 0], [ATTACK, 0]]).unwrap();
    let retry = call(ix::RetryRoll {}, w.turn_accounts(&waiter));
    is(w.send(Ephemeral, &[&waiter], &[retry.clone()]), DuelError::TooEarly);
    w.later(RETRY_SECS);
    w.send(Ephemeral, &[&waiter], &[retry]).unwrap();
    let rolls = w.roll();
    assert_eq!(rolls.len(), 2, "both requests are answered");
    assert_eq!(rolls.iter().filter(|r| r.is_ok()).count(), 1, "only the current one counts: {rolls:?}");
    assert_eq!(w.state().game.turn, 2);
}

#[test]
fn timeouts_end_stuck_duels() {
    let mut w = World::new();
    w.open(0);
    w.later(LOBBY_SECS + 1);
    is(w.join(1), DuelError::HostLeft);
    let s = w.host_session.insecure_clone();
    w.simple(&s, ix::Ping {}).unwrap();
    w.join(1).unwrap();
    let (mover, waiter) = (w.mover(), w.waiter());
    let mover_side = w.state().game.mover;
    is(w.simple(&waiter, ix::ClaimTimeout {}), DuelError::TooEarly);
    w.turn(&mover, vec![[ATTACH, 0], [ATTACK, 0]]).unwrap();
    w.later(TURN_SECS + 1);
    is(w.simple(&waiter, ix::ClaimTimeout {}), DuelError::TooEarly); // the oracle is late, not the player
    w.later(ORACLE_SECS);
    w.simple(&waiter, ix::ClaimTimeout {}).unwrap();
    assert_eq!(w.state().game.winner, DRAW);

    let mut w = World::new();
    w.open(0);
    w.join(1).unwrap();
    w.later(TURN_SECS + 1);
    let waiter = w.waiter();
    w.simple(&waiter, ix::ClaimTimeout {}).unwrap();
    assert_eq!(w.state().game.winner, 1 - mover_side);
}

#[test]
fn settle_cannot_be_abused() {
    let mut w = World::new();
    w.open(0);
    w.join(1).unwrap();
    let (stranger, host) = (Keypair::new(), key(&w.host));
    w.svm.airdrop(&stranger.pubkey(), SOL).unwrap();
    // While the duel is on the rollup, its Solana copy belongs to the delegation program.
    let early = w.settle_ix(host, key(&w.guest));
    assert!(w.send(Base, &[&stranger], &[early]).is_err());
    let g = w.guest_session.insecure_clone();
    w.simple(&g, ix::Forfeit {}).unwrap();
    w.finish(&g).unwrap();
    // Already settled by the automatic run: a second run has nothing to work with.
    let again = w.settle_ix(host, key(&w.guest));
    assert!(w.send(Base, &[&stranger], &[again]).is_err());
    assert_eq!(w.profile(host).wins, 1);
}

#[test]
fn a_friend_lobby_is_only_for_that_friend() {
    let mut w = World::new();
    let friend = Keypair::new();
    w.open_for(0, key(&friend), false);
    is(w.join(1), DuelError::NotInvited);
    // The invited player has no say in the lobby before joining.
    is(w.simple(&friend, ix::CancelDuel {}), DuelError::NotAPlayer);
    w.guest = friend;
    w.join(1).unwrap();
    assert_eq!((w.state().status, w.state().guest), (PLAYING, key(&w.guest)));

    let mut w = World::new();
    let friend = Keypair::new();
    w.open_for(0, key(&friend), false);
    let s = w.host_session.insecure_clone();
    w.simple(&s, ix::CancelDuel {}).unwrap();
    w.finish(&s).unwrap();
    w.assert_settled();
}

#[test]
fn tickets_open_packs() {
    let mut w = World::new();
    let p = w.host.insecure_clone();
    assert!(w.pack_call(&p, ix::OpenPack {}).is_err(), "no card account yet");
    println!("first ticket: {} CU", w.cards_call(&p, ix::EarnTicket {}).unwrap());
    w.cards_call(&p, ix::EarnTicket {}).unwrap();
    w.cards_call(&p, ix::EarnTicket {}).unwrap();
    is(w.cards_call(&p, ix::EarnTicket {}), DuelError::NoFreeTickets);
    w.later(86_400);
    w.cards_call(&p, ix::EarnTicket {}).unwrap();
    for n in 1..=4 {
        let before = w.lamports(key(&p));
        let cu = w.pack_call(&p, ix::OpenPack {}).unwrap();
        is(w.pack_call(&p, ix::OpenPack {}), DuelError::PackOpening);
        let rolls = w.roll();
        assert!(rolls.len() == 1 && rolls[0].is_ok(), "{rolls:?}");
        let c = w.cards(&p);
        assert_eq!((c.opened, c.tickets, c.opening), (n, 4 - n, false));
        assert!(c.last_pictures.iter().all(|x| c.pictures >> x & 1 == 1) && c.creatures >> c.last_creature & 1 == 1);
        println!("pack {n}: {:?} creature {}, {cu} + {} CU, {} lamports", c.last_pictures, c.last_creature, rolls[0].clone().unwrap(), before - w.lamports(key(&p)));
    }
    is(w.pack_call(&p, ix::OpenPack {}), DuelError::NoTicket);
}

#[test]
fn a_pack_can_be_retried_but_not_forged_or_filled_twice() {
    let mut w = World::new();
    let p = w.host.insecure_clone();
    w.cards_call(&p, ix::EarnTicket {}).unwrap();
    is(w.pack_call(&p, ix::RetryPack {}), DuelError::WrongStatus);
    w.pack_call(&p, ix::OpenPack {}).unwrap();
    let real = Pubkey::new_from_array(scoped_vrf_identity_const(&duel::ID).0);
    for fake in [real, key(&p)] {
        let mut i = call(ix::FillPack { randomness: [0; 32], nonce: 1 }, acc::FillPack { vrf_program_identity: fake, cards: player_of(key(&p)) });
        i.accounts[0].is_signer = fake != real;
        assert!(w.send(Base, &[&p], &[i]).is_err());
    }
    is(w.pack_call(&p, ix::RetryPack {}), DuelError::TooEarly);
    w.later(RETRY_SECS);
    w.pack_call(&p, ix::RetryPack {}).unwrap();
    let rolls = w.roll();
    assert_eq!((rolls.len(), rolls.iter().filter(|r| r.is_ok()).count()), (2, 1), "{rolls:?}");
    assert_eq!((w.cards(&p).opened, w.cards(&p).tickets), (1, 0));
}

#[test]
fn both_players_can_bring_a_custom_deck() {
    let mut w = World::new();
    let (h, g) = (w.host.insecure_clone(), w.guest.insecure_clone());
    w.svm.airdrop(&g.pubkey(), SOL).unwrap(); // saving a deck happens on Solana and costs rent
    let mine = [7, 6, 5, 4, 3, 2, 1, 0];
    is(w.cards_call(&h, ix::SaveDeck { deck: 0, cards: [23, 6, 5, 4, 3, 2, 1, 0], art: [0; 8] }), DuelError::LockedCreature);
    w.cards_call(&h, ix::SaveDeck { deck: 0, cards: mine, art: [44, 0, 0, 0, 0, 0, 0, 0] }).unwrap();
    // The guest unlocks something, then wears it for more HP.
    w.cards_call(&g, ix::EarnTicket {}).unwrap();
    w.pack_call(&g, ix::OpenPack {}).unwrap();
    assert!(w.roll()[0].is_ok());
    let c = w.cards(&g);
    let pic = c.last_pictures[2..].iter().copied().find(|p| duel::collection::perk(*p) > 0);
    let theirs = [15, 14, 13, 12, 11, 10, 9, 8];
    w.cards_call(&g, ix::SaveDeck { deck: 1, cards: theirs, art: [pic.unwrap_or(0), 0, 0, 0, 0, 0, 0, 0] }).unwrap();

    w.open_for(0, Pubkey::default(), true);
    // Somebody else's cards cannot be used.
    let mut stolen = w.join_ix(&g, 1, true);
    stolen.accounts[2].pubkey = addr(player_of(key(&h)));
    assert!(w.send(Ephemeral, &[&g], &[stolen]).is_err());
    let join = w.join_ix(&g, 1, true);
    println!("custom join: {} CU", w.send(Ephemeral, &[&g], &[join]).unwrap());
    let s = w.state().game.sides;
    assert_eq!((s[0].cards, s[0].art[0], s[0].active.id), (mine, 44, 7));
    assert_eq!((s[1].cards, s[1].deck, s[1].active.id), (theirs, 1, 15));
    let base = duel::cards::CARDS[15].hp as u32 * 50;
    assert_eq!(s[1].active.max_hp as u32, base * (100 + duel::collection::perk(pic.unwrap_or(0)) as u32) / 100);
    let mover = w.mover();
    println!("custom turn: {} CU", w.turn(&mover, vec![[ATTACH, 0], [ATTACK, 0]]).unwrap());
    assert!(w.roll()[0].is_ok());
    w.simple(&mover, ix::Forfeit {}).unwrap();
    w.finish(&mover).unwrap();
    w.assert_settled();
}
