//! The White Flare season with the real Metaplex Core program: mint, pull, collect, trade, redeem. Needs the compiled
//! duel program and a copy of Core: `solana program dump -u devnet CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d target/deploy/mpl_core.so`
use anchor_lang::{prelude::Pubkey, AccountDeserialize, InstructionData, ToAccountMetas};
use duel::{accounts as acc, instruction as ix, season::*, DuelError, CARD_SEED, COLLECTION_SEED, PASS_SEED, REDEEM_SEED, RETRY_SECS, SEASON_SEED};
use ephemeral_rollups_sdk::vrf::consts::*;
use magicsvm::{MagicSVM, TransactionTarget::Base};
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const SOL: u64 = 1_000_000_000;
const SYSTEM: Pubkey = anchor_lang::system_program::ID;
const LOADER: Pubkey = Pubkey::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");
const SLOT_HASHES: Pubkey = Pubkey::from_str_const("SysvarS1otHashes111111111111111111111111111");
const ALL: u32 = (1 << TOTAL) - 1;

fn addr(p: Pubkey) -> Address {
    Address::new_from_array(p.to_bytes())
}
fn key(k: &Keypair) -> Pubkey {
    Pubkey::new_from_array(k.pubkey().to_bytes())
}
fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &duel::ID).0
}
fn season_key() -> Pubkey {
    pda(&[SEASON_SEED])
}
fn collection() -> Pubkey {
    pda(&[COLLECTION_SEED])
}
fn card(id: u8) -> Pubkey {
    pda(&[CARD_SEED, &[id]])
}
fn pass_of(p: &Keypair) -> Pubkey {
    pda(&[PASS_SEED, key(p).as_ref()])
}
fn program_data() -> Pubkey {
    Pubkey::find_program_address(&[duel::ID.as_ref()], &LOADER).0
}
fn call(data: impl InstructionData, accounts: impl ToAccountMetas) -> Instruction {
    let accounts = accounts.to_account_metas(None).into_iter();
    Instruction {
        program_id: addr(duel::ID),
        accounts: accounts.map(|m| AccountMeta { pubkey: addr(m.pubkey), is_signer: m.is_signer, is_writable: m.is_writable }).collect(),
        data: data.data(),
    }
}
/// The error is an Anchor custom code starting at 6000, in the order of `DuelError`.
fn is(r: Result<u64, String>, e: DuelError) {
    let want = format!("Custom({})", 6000 + e as u32);
    let got = r.expect_err("should have been refused");
    assert!(got.contains(&want), "wanted {want}, got {got}");
}

struct World {
    svm: MagicSVM,
    owner: Keypair,
}

impl World {
    /// Both programs deployed, with `owner` as the wallet that can upgrade the game.
    fn new() -> World {
        let mut svm = MagicSVM::new();
        for (id, file) in [(duel::ID, "duel.so"), (CORE, "mpl_core.so")] {
            svm.add_program_from_file(addr(id), format!("{}/../target/deploy/{file}", env!("CARGO_MANIFEST_DIR"))).expect(file);
        }
        let owner = Keypair::new();
        let mut data = svm.get_account_for(Base, &addr(program_data())).expect("program data");
        data.data[12] = 1;
        data.data[13..45].copy_from_slice(key(&owner).as_ref());
        svm.set_account(addr(program_data()), data).unwrap();
        svm.airdrop(&owner.pubkey(), 10 * SOL).unwrap();
        World { svm, owner }
    }
    fn player(&mut self) -> Keypair {
        let p = Keypair::new();
        self.svm.airdrop(&p.pubkey(), SOL).unwrap();
        p
    }
    fn send(&mut self, signer: &Keypair, ixs: &[Instruction]) -> Result<u64, String> {
        self.svm.expire_blockhash_for(Base);
        let tx = Transaction::new(&[signer], Message::new(ixs, Some(&signer.pubkey())), self.svm.latest_blockhash_for(Base));
        self.svm.send_transaction_to(Base, tx).map(|m| m.compute_units_consumed).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))
    }
    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }
    fn later(&mut self, secs: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.unix_timestamp += secs;
        self.svm.set_sysvar(&c);
    }
    fn start(&mut self, by: &Keypair) -> Result<u64, String> {
        let now = self.now();
        let a = acc::StartSeason { authority: key(by), season: season_key(), collection: collection(), program: duel::ID, program_data: program_data(), core_program: CORE, system_program: SYSTEM };
        let i = call(ix::StartSeason { start: now, end: now + 90 * 86_400, name: "White Flare".into(), uri: "https://example.com/collection.json".into() }, a);
        self.send(by, &[i])
    }
    fn mint(&mut self, by: &Keypair, id: u8) -> Result<u64, String> {
        let a = acc::MintCard { authority: key(by), season: season_key(), collection: collection(), card: card(id), core_program: CORE, system_program: SYSTEM };
        self.send(by, &[call(ix::MintCard { id, name: format!("Card {id}"), uri: format!("https://example.com/{id}.json") }, a)])
    }
    /// A running season with every card minted.
    fn ready() -> World {
        let mut w = World::new();
        let owner = w.owner.insecure_clone();
        let before = w.svm.get_balance(&owner.pubkey()).unwrap();
        println!("start: {} CU", w.start(&owner).unwrap());
        for id in 0..TOTAL {
            let cu = w.mint(&owner, id).unwrap();
            if id == 0 {
                println!("mint: {cu} CU");
            }
        }
        println!("whole season costs {} lamports", before - w.svm.get_balance(&owner.pubkey()).unwrap());
        w
    }
    fn claw(&mut self, p: &Keypair, won: bool) -> Result<u64, String> {
        let a = acc::PlayClaw { player: key(p), pass: pass_of(p), system_program: SYSTEM };
        self.send(p, &[call(ix::PlayClaw { won }, a)])
    }
    fn pack(&mut self, p: &Keypair, data: impl InstructionData) -> Result<u64, String> {
        let a = acc::OpenSeasonPack {
            player: key(p),
            pass: pass_of(p),
            season: season_key(),
            oracle_queue: DEFAULT_QUEUE,
            program_identity: pda(&[b"identity"]),
            vrf_program: VRF_PROGRAM_ID,
            slot_hashes: SLOT_HASHES,
            system_program: SYSTEM,
        };
        self.send(p, &[call(data, a)])
    }
    fn roll(&mut self) -> Vec<Result<u64, String>> {
        let slot = self.svm.get_sysvar::<Clock>().slot;
        self.svm.warp_to_slot(slot + 1).into_iter().map(|r| r.map(|m| m.compute_units_consumed).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))).collect()
    }
    fn collect_from(&mut self, p: &Keypair, id: u8) -> Result<u64, String> {
        let a = acc::CollectCard { player: key(p), pass: pass_of(p), season: season_key(), collection: collection(), card: card(id), core_program: CORE, system_program: SYSTEM };
        self.send(p, &[call(ix::CollectCard {}, a)])
    }
    fn redeem(&mut self, p: &Keypair, id: u8) -> Result<u64, String> {
        let a = acc::RedeemCard { player: key(p), season: season_key(), redemption: pda(&[REDEEM_SEED, &[id]]), collection: collection(), card: card(id), core_program: CORE, system_program: SYSTEM };
        self.send(p, &[call(ix::RedeemCard { id }, a)])
    }
    /// What any wallet's Send button does: talk to Core directly.
    fn give(&mut self, from: &Keypair, id: u8, to: Pubkey) -> Result<u64, String> {
        let m = |p: Pubkey, s, w| AccountMeta { pubkey: addr(p), is_signer: s, is_writable: w };
        let accounts = vec![m(card(id), false, true), m(collection(), false, false), m(key(from), true, true), m(CORE, false, false), m(to, false, false), m(SYSTEM, false, false), m(CORE, false, false)];
        self.send(from, &[Instruction { program_id: addr(CORE), accounts, data: vec![14, 0] }])
    }
    /// Pull one card and collect it.
    fn pull(&mut self, p: &Keypair, won: bool) -> u8 {
        self.claw(p, won).unwrap();
        self.pack(p, ix::OpenSeasonPack {}).unwrap();
        let rolls = self.roll();
        assert!(rolls.len() == 1 && rolls[0].is_ok(), "{rolls:?}");
        let id = self.pass(p).card;
        self.collect_from(p, id).unwrap();
        id
    }
    fn season(&self) -> Season {
        Season::try_deserialize(&mut &self.svm.get_account_for(Base, &addr(season_key())).unwrap().data[..]).unwrap()
    }
    fn pass(&self, p: &Keypair) -> Pass {
        Pass::try_deserialize(&mut &self.svm.get_account_for(Base, &addr(pass_of(p))).unwrap().data[..]).unwrap()
    }
    /// The owner Core has on record. None once burned.
    fn owner_of(&self, id: u8) -> Option<Pubkey> {
        let a = self.svm.get_account_for(Base, &addr(card(id)))?;
        (a.data.len() > 33 && a.data[0] == 1).then(|| Pubkey::try_from(&a.data[1..33]).unwrap())
    }
}

#[test]
fn all_23_cards_are_minted_once_and_each_is_pulled_once() {
    let mut w = World::ready();
    let owner = w.owner.insecure_clone();
    assert_eq!((w.season().minted, w.season().pulled), (ALL, 0));
    assert!((0..TOTAL).all(|i| w.owner_of(i) == Some(season_key())));
    assert!(w.mint(&owner, 0).is_err(), "minted twice");
    is(w.mint(&owner, TOTAL), DuelError::NoSuchCard);

    let mut seen = 0u32;
    for n in 0..TOTAL {
        let p = w.player();
        let id = w.pull(&p, n % 2 == 0);
        assert!(seen >> id & 1 == 0, "card {id} pulled twice");
        seen |= 1 << id;
        assert_eq!(w.owner_of(id), Some(key(&p)));
    }
    assert_eq!((seen, w.season().pulled), (ALL, ALL));
    let late = w.player();
    w.claw(&late, true).unwrap();
    is(w.pack(&late, ix::OpenSeasonPack {}), DuelError::SoldOut);
}

#[test]
fn a_card_can_be_traded_and_only_its_holder_can_redeem_it_once() {
    let mut w = World::ready();
    let (a, b) = (w.player(), w.player());
    let id = w.pull(&a, true);
    assert!(w.redeem(&b, id).is_err(), "not the holder");
    assert!(w.give(&b, id, key(&b)).is_err(), "not the holder");
    println!("transfer: {} CU", w.give(&a, id, key(&b)).unwrap());
    assert_eq!(w.owner_of(id), Some(key(&b)));
    assert!(w.redeem(&a, id).is_err(), "sold it");
    println!("redeem: {} CU", w.redeem(&b, id).unwrap());
    let r = Redemption::try_deserialize(&mut &w.svm.get_account_for(Base, &addr(pda(&[REDEEM_SEED, &[id]]))).unwrap().data[..]).unwrap();
    assert_eq!((r.player, r.card, w.season().redeemed, w.owner_of(id)), (key(&b), id, 1 << id, None));
    assert!(w.redeem(&b, id).is_err(), "redeemed twice");
    assert!(w.give(&b, id, key(&a)).is_err(), "moved after redeeming");
    let owner = w.owner.insecure_clone();
    assert!(w.mint(&owner, id).is_err(), "minted again after redeeming");
}

#[test]
fn cards_in_the_vault_cannot_be_taken() {
    let mut w = World::ready();
    let (a, b) = (w.player(), w.player());
    let owner = w.owner.insecure_clone();
    for p in [&a, &owner] {
        assert!(w.redeem(p, 3).is_err() && w.give(p, 3, key(p)).is_err());
    }
    w.claw(&a, true).unwrap();
    is(w.collect_from(&a, 3), DuelError::NoSuchCard);
    w.pack(&a, ix::OpenSeasonPack {}).unwrap();
    w.roll();
    let id = w.pass(&a).card;
    assert!(w.collect_from(&a, (id + 1) % TOTAL).is_err(), "another card");
    w.claw(&b, true).unwrap();
    is(w.collect_from(&b, id), DuelError::NoSuchCard);
    w.later(86_400);
    w.claw(&a, false).unwrap();
    is(w.pack(&a, ix::OpenSeasonPack {}), DuelError::CollectFirst);
    println!("collect: {} CU", w.collect_from(&a, id).unwrap());
    is(w.collect_from(&a, id), DuelError::NoSuchCard);
}

#[test]
fn only_the_program_owner_runs_the_season() {
    let mut w = World::new();
    let (x, owner) = (w.player(), w.owner.insecure_clone());
    is(w.start(&x), DuelError::NotTheOwner);
    w.start(&owner).unwrap();
    assert!(w.start(&owner).is_err(), "started twice");
    is(w.mint(&x, 0), DuelError::NotTheOwner);
    w.mint(&owner, 0).unwrap();
    let window = |by: &Keypair, end| call(ix::SetSeasonWindow { start: 0, end }, acc::SeasonAdmin { authority: key(by), season: season_key() });
    is(w.send(&x, &[window(&x, 0)]), DuelError::NotTheOwner);
    w.claw(&x, true).unwrap();
    w.send(&owner, &[window(&owner, 0)]).unwrap();
    is(w.pack(&x, ix::OpenSeasonPack {}), DuelError::SeasonClosed);
    assert_eq!(w.pass(&x).won, 1, "the ticket is kept");
}

#[test]
fn rolls_cannot_be_forged_and_a_lost_race_returns_the_ticket() {
    let mut w = World::new();
    let (a, b, owner) = (w.player(), w.player(), w.owner.insecure_clone());
    w.start(&owner).unwrap();
    w.mint(&owner, 7).unwrap();
    for p in [&a, &b] {
        w.claw(p, true).unwrap();
        is(w.claw(p, true), DuelError::NoFreeTickets);
        w.pack(p, ix::OpenSeasonPack {}).unwrap();
        is(w.pack(p, ix::OpenSeasonPack {}), DuelError::PackOpening);
        is(w.pack(p, ix::RetrySeasonPack {}), DuelError::TooEarly);
    }
    let mut forged = call(ix::FillSeasonPack { randomness: [0; 32], nonce: 1 }, acc::FillSeasonPack { vrf_program_identity: key(&a), pass: pass_of(&a), season: season_key() });
    forged.accounts[0].is_signer = true;
    assert!(w.send(&a, &[forged]).is_err());
    w.later(RETRY_SECS);
    w.pack(&a, ix::RetrySeasonPack {}).unwrap();
    // Two requests from `a` (the first is now stale) and one from `b`, for a single card.
    let rolls = w.roll();
    assert_eq!((rolls.len(), rolls.iter().filter(|r| r.is_ok()).count()), (3, 2), "{rolls:?}");
    let (pa, pb) = (w.pass(&a), w.pass(&b));
    let (winner, other) = if pa.card == 7 { (pa, pb) } else { (pb, pa) };
    assert_eq!((winner.card, winner.won, other.card, other.won, other.opening), (7, 0, NO_CARD, 1, false));
}
