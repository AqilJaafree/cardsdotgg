//! Yield decks: put in test coins (tUSD), get a deck of one type, and earn at that type's rate until you cash out.
//!
//! The same rules as the vault in near/game/src/lib.rs. The rates are read from Meteora pools on Solana mainnet by
//! app/scripts/yield.ts. The coins never leave this program: rewards are paid from a reserve the owner filled.
//!
//! tUSD held in the pot = `reserve` + `principal` + every `Bet`'s `balance` and `stake`. Rewards only ever come out of
//! `reserve`, so they cannot touch deposits.
//!
//! Match bets: each player stakes 0.1% of their deposit, out of its rewards. Both stakes are locked here, on Solana,
//! before the match starts on the rollup, and `settle` moves them when it is over.
use crate::DuelError;
use anchor_lang::prelude::*;

pub const DECIMALS: u8 = 6;
/// Free coins per wallet, once every `CLAIM_SECS`.
pub const CLAIM: u64 = 1_000_000_000;
pub const CLAIM_SECS: i64 = 86_400;
pub const MIN_DEPOSIT: u64 = 10_000_000;
pub const MAX_DECKS: u8 = 5;
/// No deck earns more than 50% a year, whatever the pool reports.
pub const MAX_BPS: u16 = 5_000;
/// The furthest one update can move a rate, so one bad reading does little harm.
pub const STEP_BPS: u16 = 200;
/// The winner gets the loser's stake less this share, which goes back to the reserve.
pub const CUT_PERCENT: u64 = 5;
/// Both bets must be this fresh when the guest sits down.
pub const JOIN_SECS: i64 = 3_600;
/// A bet whose duel never came back can be taken back after this. Longer than `JOIN_SECS` plus the longest match there
/// can be (64 turns, each with a full turn timer and a full oracle timeout), so a loser cannot use it to get away.
pub const BET_SECS: i64 = 6 * 3_600;
const YEAR_BPS: u128 = 10_000 * 365 * 86_400;

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub authority: Pubkey,
    /// May update the rates, a step at a time, and nothing else.
    pub keeper: Pubkey,
    /// Yearly rate of each deck type, in hundredths of a percent.
    pub rates: [u16; 3],
    /// Rate x seconds since the vault opened, up to `updated_at`.
    pub cumulative: [u128; 3],
    pub updated_at: i64,
    /// What is left to pay rewards with.
    pub reserve: u64,
    /// The players' deposits.
    pub principal: u64,
}

impl Vault {
    pub fn cumulative_now(&self, tier: u8, now: i64) -> u128 {
        let i = tier as usize;
        self.cumulative[i] + self.rates[i] as u128 * (now - self.updated_at).max(0) as u128
    }

    /// `force` sets the rates as given (still capped). Otherwise each one moves by at most `STEP_BPS`.
    pub fn set_rates(&mut self, rates: [u16; 3], force: bool, now: i64) {
        for (i, rate) in rates.into_iter().enumerate() {
            self.cumulative[i] = self.cumulative_now(i as u8, now);
            let (old, target) = (self.rates[i], rate.min(MAX_BPS));
            self.rates[i] = if force { target } else { target.clamp(old.saturating_sub(STEP_BPS), old + STEP_BPS) };
        }
        self.updated_at = now.max(self.updated_at);
    }

    /// Take the deck's rewards so far out of the reserve. If the reserve is short, it pays what it has.
    pub fn take_rewards(&mut self, deck: &mut YieldDeck, now: i64) -> u64 {
        let total = self.cumulative_now(deck.tier, now);
        let due = deck.principal as u128 * (total - deck.last_cumulative) / YEAR_BPS;
        let paid = due.min(self.reserve as u128) as u64;
        self.reserve -= paid;
        deck.last_cumulative = total;
        deck.collected += paid;
        paid
    }
}

/// One deposit. A player has up to `MAX_DECKS`, numbered by `slot`. Cashing out closes it and frees the slot.
#[account]
#[derive(InitSpace)]
pub struct YieldDeck {
    pub owner: Pubkey,
    pub slot: u8,
    pub tier: u8,
    pub principal: u64,
    pub opened_at: i64,
    /// The type's `cumulative` when rewards were last paid.
    pub last_cumulative: u128,
    /// Rewards paid out so far.
    pub collected: u64,
}

/// A deck's battle wallet: rewards set aside for bets, and the stake of the match it is in.
#[account]
#[derive(InitSpace)]
pub struct Bet {
    pub player: Pubkey,
    pub slot: u8,
    /// Winnings and rewards that are not staked. Paid out with the deck's rewards.
    pub balance: u64,
    /// Locked until `duel` is settled. 0 = no bet.
    pub stake: u64,
    pub duel: Pubkey,
    pub at: i64,
}

impl Bet {
    /// Lock 0.1% of the deposit for `duel`. The deck's rewards so far are moved in first.
    pub fn place(&mut self, vault: &mut Vault, deck: &mut YieldDeck, duel: Pubkey, now: i64) -> Result<()> {
        require!(self.stake == 0, DuelError::BetActive);
        (self.player, self.slot) = (deck.owner, deck.slot);
        self.balance += vault.take_rewards(deck, now);
        let stake = deck.principal / 1_000;
        self.balance = self.balance.checked_sub(stake).ok_or(DuelError::NotEnoughRewards)?;
        (self.stake, self.duel, self.at) = (stake, duel, now);
        Ok(())
    }
    pub fn release(&mut self) {
        self.balance += std::mem::take(&mut self.stake);
    }
    /// The loser's stake goes to the winner. Returns the cut.
    pub fn win_from(&mut self, loser: &mut Bet) -> u64 {
        let lost = std::mem::take(&mut loser.stake);
        let cut = lost * CUT_PERCENT / 100;
        self.release();
        self.balance += lost - cut;
        cut
    }
}

/// When a wallet last took its free coins.
#[account]
#[derive(InitSpace)]
pub struct Claim {
    pub at: i64,
}

impl Claim {
    pub fn take(&mut self, now: i64) -> Result<()> {
        require!(self.at == 0 || now - self.at >= CLAIM_SECS, DuelError::ClaimedToday);
        self.at = now;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const YEAR: i64 = 365 * 86_400;

    fn vault(rates: [u16; 3]) -> Vault {
        Vault { authority: Pubkey::default(), keeper: Pubkey::default(), rates, cumulative: [0; 3], updated_at: 1_000, reserve: 1_000_000_000_000, principal: 0 }
    }
    fn deck(v: &Vault, tier: u8, principal: u64, now: i64) -> YieldDeck {
        YieldDeck { owner: Pubkey::default(), slot: 0, tier, principal, opened_at: now, last_cumulative: v.cumulative_now(tier, now), collected: 0 }
    }

    #[test]
    fn a_year_at_the_rate_pays_the_rate() {
        let mut v = vault([172, 3_451, 5_000]);
        for (tier, want) in [(0, 1_720_000), (1, 34_510_000), (2, 50_000_000)] {
            let mut d = deck(&v, tier, 100_000_000, 5_000);
            assert_eq!(v.take_rewards(&mut d, 5_000), 0);
            assert_eq!(v.take_rewards(&mut d, 5_000 + YEAR), want);
            assert_eq!((v.take_rewards(&mut d, 5_000 + YEAR), d.collected), (0, want));
        }
    }

    #[test]
    fn a_new_rate_only_counts_from_when_it_was_set() {
        let mut v = vault([1_000, 0, 0]);
        let mut d = deck(&v, 0, 100_000_000, 1_000);
        v.set_rates([2_000, 0, 0], true, 1_000 + YEAR / 2);
        assert_eq!(v.take_rewards(&mut d, 1_000 + YEAR), 5_000_000 + 10_000_000);
    }

    #[test]
    fn rates_are_capped_and_the_keeper_moves_them_in_steps() {
        let mut v = vault([0; 3]);
        v.set_rates([172, 3_451, 65_535], true, 2_000);
        assert_eq!(v.rates, [172, 3_451, 5_000]);
        v.set_rates([0, 5_000, 65_535], false, 3_000);
        assert_eq!(v.rates, [0, 3_651, 5_000]);
        v.set_rates([100, 3_600, 0], false, 4_000);
        assert_eq!(v.rates, [100, 3_600, 4_800]);
    }

    #[test]
    fn rewards_stop_at_the_reserve_and_a_clock_that_steps_back_is_harmless() {
        let mut v = vault([5_000; 3]);
        v.reserve = 7;
        let mut d = deck(&v, 2, u64::MAX, 1_000);
        assert_eq!(v.take_rewards(&mut d, 900), 0);
        assert_eq!((v.take_rewards(&mut d, 1_000 + YEAR), v.reserve), (7, 0));
    }

    fn bet() -> Bet {
        Bet { player: Pubkey::default(), slot: 0, balance: 0, stake: 0, duel: Pubkey::default(), at: 0 }
    }

    #[test]
    fn a_bet_is_paid_from_rewards_and_moves_to_the_winner() {
        let mut v = vault([5_000; 3]);
        let (mut da, mut db) = (deck(&v, 0, 100_000_000, 1_000), deck(&v, 1, 500_000_000, 1_000));
        let (mut a, mut b, d, later) = (bet(), bet(), Pubkey::new_unique(), 1_000 + YEAR / 100);
        let mut fresh = deck(&v, 0, 100_000_000, 1_000);
        assert!(bet().place(&mut v, &mut fresh, d, 1_001).is_err(), "nothing earned yet");
        a.place(&mut v, &mut da, d, later).unwrap();
        b.place(&mut v, &mut db, d, later).unwrap();
        assert_eq!((a.balance, a.stake, b.balance, b.stake), (400_000, 100_000, 2_000_000, 500_000));
        assert!(a.place(&mut v, &mut da, d, later).is_err(), "one bet at a time");
        assert_eq!(a.win_from(&mut b), 25_000);
        assert_eq!((a.balance, a.stake, b.balance, b.stake), (400_000 + 100_000 + 475_000, 0, 2_000_000, 0));
    }

    #[test]
    fn a_stuck_bet_outlasts_the_longest_match() {
        assert!(BET_SECS > JOIN_SECS + crate::engine::MAX_TURNS as i64 * (crate::TURN_SECS + crate::ORACLE_SECS));
    }

    #[test]
    fn free_coins_once_a_day() {
        let mut c = Claim { at: 0 };
        c.take(50_000).unwrap();
        assert!(c.take(50_000 + CLAIM_SECS - 1).is_err());
        c.take(50_000 + CLAIM_SECS).unwrap();
    }

    /// The app reads these by hand: app/lib/rollup/vault.ts.
    #[test]
    fn account_sizes_match_the_app() {
        assert_eq!((8 + Vault::INIT_SPACE, 8 + YieldDeck::INIT_SPACE, 8 + Claim::INIT_SPACE, 8 + Bet::INIT_SPACE), (150, 82, 16, 97));
    }
}
