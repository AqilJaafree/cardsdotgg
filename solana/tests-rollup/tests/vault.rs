//! Yield decks with the real token program: free coins, deposit, earn, collect, cash out. Needs the compiled program.
use anchor_lang::{prelude::Pubkey, AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::{associated_token::{self, get_associated_token_address}, token::{self, TokenAccount}};
use duel::{accounts as acc, instruction as ix, vault::*, DuelError, BET_SEED, CLAIM_SEED, COIN_SEED, POT_SEED, VAULT_SEED, YIELD_SEED};
use magicsvm::{MagicSVM, TransactionTarget::Base};
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const SOL: u64 = 1_000_000_000;
const YEAR: i64 = 365 * 86_400;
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
fn coin() -> Pubkey {
    pda(&[COIN_SEED])
}
fn pot() -> Pubkey {
    pda(&[POT_SEED])
}
fn deck(owner: &Keypair, slot: u8) -> Pubkey {
    pda(&[YIELD_SEED, key(owner).as_ref(), &[slot]])
}
fn bet(owner: &Keypair, slot: u8) -> Pubkey {
    pda(&[BET_SEED, key(owner).as_ref(), &[slot]])
}
fn wallet(p: &Keypair) -> Pubkey {
    get_associated_token_address(&key(p), &coin())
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
    keeper: Keypair,
}

impl World {
    /// The program deployed with `owner` as its upgrade wallet, and nothing set up yet.
    fn new() -> World {
        let mut svm = MagicSVM::new();
        svm.add_program_from_file(addr(duel::ID), format!("{}/../target/deploy/duel.so", env!("CARGO_MANIFEST_DIR"))).unwrap();
        let program_data = addr(Pubkey::find_program_address(&[duel::ID.as_ref()], &LOADER).0);
        let (owner, keeper) = (Keypair::new(), Keypair::new());
        let mut data = svm.get_account_for(Base, &program_data).expect("program data");
        data.data[12] = 1;
        data.data[13..45].copy_from_slice(key(&owner).as_ref());
        svm.set_account(program_data, data).unwrap();
        for k in [&owner, &keeper] {
            svm.airdrop(&k.pubkey(), 10 * SOL).unwrap();
        }
        let mut w = World { svm, owner, keeper };
        w.later(1_790_000_000); // the simulator's clock starts at 0, which no real chain does
        w
    }
    fn send(&mut self, signer: &Keypair, i: Instruction) -> Result<u64, String> {
        self.svm.expire_blockhash_for(Base);
        let tx = Transaction::new(&[signer], Message::new(&[i], Some(&signer.pubkey())), self.svm.latest_blockhash_for(Base));
        self.svm.send_transaction_to(Base, tx).map(|m| m.compute_units_consumed).map_err(|e| format!("{:?} {:#?}", e.err, e.meta.logs))
    }
    fn later(&mut self, secs: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.unix_timestamp += secs;
        self.svm.set_sysvar(&c);
    }
    fn open(&mut self, by: &Keypair) -> Result<u64, String> {
        let program_data = Pubkey::find_program_address(&[duel::ID.as_ref()], &LOADER).0;
        let a = acc::OpenVault { authority: key(by), vault: vault(), coin: coin(), pot: pot(), program: duel::ID, program_data, token_program: token::ID, system_program: SYSTEM };
        let keeper = key(&self.keeper);
        self.send(by, call(ix::OpenVault { keeper, rates: [172, 3_451, 6_900] }, a))
    }
    fn fund(&mut self, by: &Keypair, amount: u64) -> Result<u64, String> {
        let a = acc::FundReserve { authority: key(by), vault: vault(), coin: coin(), pot: pot(), token_program: token::ID };
        self.send(by, call(ix::FundReserve { amount }, a))
    }
    fn rates(&mut self, by: &Keypair, rates: [u16; 3], force: bool) -> Result<u64, String> {
        self.send(by, call(ix::SetRates { rates, force }, acc::SetRates { signer: key(by), vault: vault() }))
    }
    fn ready() -> World {
        let mut w = World::new();
        let owner = w.owner.insecure_clone();
        println!("open: {} CU", w.open(&owner).unwrap());
        println!("fund: {} CU", w.fund(&owner, RESERVE).unwrap());
        w
    }
    fn claim(&mut self, p: &Keypair) -> Result<u64, String> {
        let a = acc::ClaimCoins { player: key(p), claim: pda(&[CLAIM_SEED, key(p).as_ref()]), vault: vault(), coin: coin(), wallet: wallet(p), token_program: token::ID, associated_token_program: associated_token::ID, system_program: SYSTEM };
        self.send(p, call(ix::ClaimCoins {}, a))
    }
    fn player(&mut self) -> Keypair {
        let p = Keypair::new();
        self.svm.airdrop(&p.pubkey(), SOL).unwrap();
        println!("claim: {} CU", self.claim(&p).unwrap());
        p
    }
    fn deposit(&mut self, p: &Keypair, slot: u8, tier: u8, amount: u64) -> Result<u64, String> {
        let a = acc::OpenYieldDeck { player: key(p), deck: deck(p, slot), vault: vault(), coin: coin(), pot: pot(), wallet: wallet(p), token_program: token::ID, system_program: SYSTEM };
        self.send(p, call(ix::OpenYieldDeck { slot, tier, amount }, a))
    }
    /// `p` signs and is paid; `of` is the deck they name.
    fn collect(&mut self, p: &Keypair, of: Pubkey) -> Result<u64, String> {
        let a = acc::CollectYield { player: key(p), deck: of, vault: vault(), coin: coin(), pot: pot(), wallet: wallet(p), bet: bet(p, 0), token_program: token::ID, associated_token_program: associated_token::ID, system_program: SYSTEM };
        self.send(p, call(ix::CollectYield { _slot: 0 }, a))
    }
    fn cash_out(&mut self, p: &Keypair, of: Pubkey, slot: u8) -> Result<u64, String> {
        let a = acc::CashOut { player: key(p), deck: of, vault: vault(), coin: coin(), pot: pot(), wallet: wallet(p), bet: bet(p, slot), token_program: token::ID, associated_token_program: associated_token::ID, system_program: SYSTEM };
        self.send(p, call(ix::CashOut { _slot: slot }, a))
    }
    fn read<T: AccountDeserialize>(&self, at: Pubkey) -> T {
        T::try_deserialize(&mut &self.svm.get_account_for(Base, &addr(at)).unwrap().data[..]).unwrap()
    }
    fn coins(&self, at: Pubkey) -> u64 {
        self.read::<TokenAccount>(at).amount
    }
    /// The pot always holds exactly the deposits plus the reserve.
    fn check(&self) -> Vault {
        let v: Vault = self.read(vault());
        assert_eq!(self.coins(pot()), v.reserve + v.principal);
        v
    }
}

#[test]
fn deposit_earn_collect_and_cash_out() {
    let mut w = World::ready();
    let p = w.player();
    assert_eq!(w.coins(wallet(&p)), CLAIM);
    assert_eq!(w.check().rates, [172, 3_451, 5_000]);
    println!("deposit: {} CU", w.deposit(&p, 0, 2, 100_000_000).unwrap());
    assert_eq!((w.coins(wallet(&p)), w.check().principal), (900_000_000, 100_000_000));

    w.later(YEAR / 2);
    println!("collect: {} CU", w.collect(&p, deck(&p, 0)).unwrap());
    assert_eq!((w.coins(wallet(&p)), w.check().reserve), (925_000_000, RESERVE - 25_000_000));
    w.collect(&p, deck(&p, 0)).unwrap(); // nothing new to pay
    assert_eq!(w.coins(wallet(&p)), 925_000_000);

    w.later(YEAR / 2);
    println!("cash out: {} CU", w.cash_out(&p, deck(&p, 0), 0).unwrap());
    assert_eq!((w.coins(wallet(&p)), w.check().principal), (1_050_000_000, 0));
    assert!(w.svm.get_account_for(Base, &addr(deck(&p, 0))).map_or(true, |a| a.data.is_empty()));
    w.deposit(&p, 0, 1, 10_000_000).unwrap(); // the slot is free again
    assert_eq!(w.read::<YieldDeck>(deck(&p, 0)).tier, 1);
}

#[test]
fn an_empty_reserve_never_blocks_the_deposit() {
    let mut w = World::new();
    let owner = w.owner.insecure_clone();
    w.open(&owner).unwrap();
    let (a, b) = (w.player(), w.player());
    w.deposit(&a, 0, 2, 100_000_000).unwrap();
    w.deposit(&b, 0, 2, 100_000_000).unwrap();
    w.later(YEAR);
    w.cash_out(&a, deck(&a, 0), 0).unwrap();
    assert_eq!((w.coins(wallet(&a)), w.check().principal), (CLAIM, 100_000_000));
}

#[test]
fn deposits_are_checked() {
    let mut w = World::ready();
    let p = w.player();
    is(w.claim(&p), DuelError::ClaimedToday);
    is(w.deposit(&p, 0, 0, MIN_DEPOSIT - 1), DuelError::DepositTooSmall);
    is(w.deposit(&p, 0, 3, MIN_DEPOSIT), DuelError::BadDeck);
    is(w.deposit(&p, MAX_DECKS, 0, MIN_DEPOSIT), DuelError::BadDeck);
    assert!(w.deposit(&p, 0, 0, CLAIM + 1).is_err(), "more than they have");
    for slot in 0..MAX_DECKS {
        w.deposit(&p, slot, slot % 3, MIN_DEPOSIT).unwrap();
    }
    assert!(w.deposit(&p, 0, 0, MIN_DEPOSIT).is_err(), "that slot is taken");
    assert_eq!(w.check().principal, 5 * MIN_DEPOSIT);
    w.later(CLAIM_SECS);
    w.claim(&p).unwrap();
}

#[test]
fn nobody_can_take_another_players_deck() {
    let mut w = World::ready();
    let (p, thief) = (w.player(), w.player());
    w.deposit(&p, 0, 2, 100_000_000).unwrap();
    w.later(YEAR);
    assert!(w.collect(&thief, deck(&p, 0)).is_err());
    assert!(w.cash_out(&thief, deck(&p, 0), 0).is_err());
    assert_eq!((w.coins(wallet(&thief)), w.check().principal), (CLAIM, 100_000_000));
}

#[test]
fn only_the_owner_and_keeper_run_the_vault() {
    let mut w = World::new();
    let (owner, keeper, other) = (w.owner.insecure_clone(), w.keeper.insecure_clone(), Keypair::new());
    w.svm.airdrop(&other.pubkey(), SOL).unwrap();
    is(w.open(&other), DuelError::NotTheOwner);
    w.open(&owner).unwrap();
    assert!(w.open(&owner).is_err(), "the vault opens once");
    is(w.fund(&other, 1), DuelError::NotTheOwner);
    is(w.fund(&keeper, 1), DuelError::NotTheOwner);
    is(w.rates(&other, [1; 3], false), DuelError::NotTheOwner);
    is(w.rates(&keeper, [1; 3], true), DuelError::NotTheOwner);
    println!("rates: {} CU", w.rates(&keeper, [0, 5_000, 5_000], false).unwrap());
    assert_eq!(w.check().rates, [0, 3_651, 5_000]);
    w.rates(&owner, [200, 3_000, 9_999], true).unwrap();
    assert_eq!(w.check().rates, [200, 3_000, 5_000]);
}
