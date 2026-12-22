//! The White Flare season: 23 real cards, each one a Metaplex Core NFT. All of them are minted into the game's vault
//! before the season starts. A season pack picks one at random and the player collects it.
//!
//! The same rules as near/game/src/arcade.rs and rwa.rs, except that the Claw is free here and limited to one ticket a
//! day, because this version has no coin.
use crate::DuelError;
use anchor_lang::{prelude::*, solana_program::{instruction::Instruction, program::invoke_signed}, system_program};

pub const TOTAL: u8 = 23;
/// Bit i = card i is rare or uncommon (app/lib/game/rwa-catalog.json).
pub const RARE: u32 = 1 << 1 | 1 << 6 | 1 << 10 | 1 << 11 | 1 << 13 | 1 << 16 | 1 << 18 | 1 << 22;
pub const WIN_RARE_BPS: u32 = 7_500;
pub const LOSE_RARE_BPS: u32 = 2_500;
pub const CLAW_PER_DAY: u8 = 1;
pub const NO_CARD: u8 = 255;

/// Metaplex Core, the NFT program.
pub const CORE: Pubkey = pubkey!("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");

/// The season and its stock. It also owns every card that has not been collected yet.
#[account]
#[derive(InitSpace)]
pub struct Season {
    pub authority: Pubkey,
    /// Packs open while `start <= now < end`.
    pub start: i64,
    pub end: i64,
    /// Bit i = card i exists as an NFT.
    pub minted: u32,
    /// Bit i = card i was pulled from a pack.
    pub pulled: u32,
    /// Bit i = card i was burned for the physical card.
    pub redeemed: u32,
}

impl Season {
    pub fn is_open(&self, now: i64) -> bool {
        self.start <= now && now < self.end
    }
    pub fn stock(&self) -> u32 {
        self.minted & !self.pulled
    }
    /// Take one card from the stock, a rare one with the odds of the ticket. If that kind has run out, the other is used.
    pub fn draw(&mut self, won: bool, random: &[u8; 32]) -> Option<u8> {
        let roll = |i: usize| u32::from_le_bytes([random[i], random[i + 1], random[i + 2], random[i + 3]]);
        let (rare, common) = (self.stock() & RARE, self.stock() & !RARE);
        let want_rare = roll(0) % 10_000 < if won { WIN_RARE_BPS } else { LOSE_RARE_BPS };
        let pool = if (want_rare && rare != 0) || common == 0 { rare } else { common };
        if pool == 0 {
            return None;
        }
        let nth = roll(4) % pool.count_ones();
        let id = (0..TOTAL).filter(|i| pool >> i & 1 == 1).nth(nth as usize)?;
        self.pulled |= 1 << id;
        Some(id)
    }
}

/// One player's Season Tickets and the card they are about to collect.
#[account]
#[derive(InitSpace)]
pub struct Pass {
    pub player: Pubkey,
    /// Season Tickets from won and lost Claw plays. Won ones are used first.
    pub won: u32,
    pub lost: u32,
    pub day: u32,
    pub today: u8,
    /// A pack is paid for and waits for its random number.
    pub opening: bool,
    /// The ticket in that pack was a won one.
    pub lucky: bool,
    pub opening_since: i64,
    pub nonce: u32,
    /// Pulled and reserved for this player, not collected yet. `NO_CARD` = none.
    pub card: u8,
}

impl Pass {
    pub fn play_claw(&mut self, won: bool, now: i64) -> Result<()> {
        let day = (now / 86_400) as u32;
        if self.day != day {
            self.day = day;
            self.today = 0;
        }
        require!(self.today < CLAW_PER_DAY, DuelError::NoFreeTickets);
        self.today += 1;
        self.give_back(won);
        Ok(())
    }
    pub fn take_ticket(&mut self) -> Result<()> {
        self.lucky = self.won > 0;
        let tickets = if self.lucky { &mut self.won } else { &mut self.lost };
        *tickets = tickets.checked_sub(1).ok_or(DuelError::NoSeasonTicket)?;
        Ok(())
    }
    pub fn give_back(&mut self, won: bool) {
        if won { self.won += 1 } else { self.lost += 1 }
    }
}

/// Written when a card is burned: who the physical card is owed to.
#[account]
#[derive(InitSpace)]
pub struct Redemption {
    pub player: Pubkey,
    pub at: i64,
    pub card: u8,
}

// ---- Metaplex Core instructions. An optional account that is left out is the Core program itself, read-only.

fn meta(key: Pubkey, is_signer: bool, is_writable: bool) -> AccountMeta {
    AccountMeta { pubkey: key, is_signer, is_writable }
}
fn none() -> AccountMeta {
    meta(CORE, false, false)
}
fn named(tag: &[u8], name: &str, uri: &str) -> Vec<u8> {
    let mut data = tag.to_vec();
    for s in [name, uri] {
        data.extend((s.len() as u32).to_le_bytes());
        data.extend(s.as_bytes());
    }
    data.extend([0, 0]); // no plugins, no external plugins
    data
}

pub fn create_collection<'info>(collection: &AccountInfo<'info>, season: &AccountInfo<'info>, payer: &AccountInfo<'info>, system: &AccountInfo<'info>, name: &str, uri: &str, seeds: &[&[&[u8]]]) -> Result<()> {
    let accounts = vec![meta(*collection.key, true, true), meta(*season.key, false, false), meta(*payer.key, true, true), meta(system_program::ID, false, false)];
    let ix = Instruction { program_id: CORE, accounts, data: named(&[21], name, uri) };
    Ok(invoke_signed(&ix, &[collection.clone(), season.clone(), payer.clone(), system.clone()], seeds)?)
}

/// The season approves the card into its collection and is its first owner.
pub fn create_card<'info>(card: &AccountInfo<'info>, collection: &AccountInfo<'info>, season: &AccountInfo<'info>, payer: &AccountInfo<'info>, system: &AccountInfo<'info>, name: &str, uri: &str, seeds: &[&[&[u8]]]) -> Result<()> {
    let accounts = vec![
        meta(*card.key, true, true),
        meta(*collection.key, false, true),
        meta(*season.key, true, false),
        meta(*payer.key, true, true),
        meta(*season.key, false, false),
        none(),
        meta(system_program::ID, false, false),
        none(),
    ];
    let ix = Instruction { program_id: CORE, accounts, data: named(&[20, 0], name, uri) };
    Ok(invoke_signed(&ix, &[card.clone(), collection.clone(), season.clone(), payer.clone(), system.clone()], seeds)?)
}

pub fn transfer_card<'info>(card: &AccountInfo<'info>, collection: &AccountInfo<'info>, season: &AccountInfo<'info>, to: &AccountInfo<'info>, system: &AccountInfo<'info>, seeds: &[&[&[u8]]]) -> Result<()> {
    let accounts = vec![meta(*card.key, false, true), meta(*collection.key, false, false), meta(*to.key, true, true), meta(*season.key, true, false), meta(*to.key, false, false), meta(system_program::ID, false, false), none()];
    let ix = Instruction { program_id: CORE, accounts, data: vec![14, 0] };
    Ok(invoke_signed(&ix, &[card.clone(), collection.clone(), season.clone(), to.clone(), system.clone()], seeds)?)
}

/// Burned by its holder, who gets the rent. Core never lets the address be used again.
pub fn burn_card<'info>(card: &AccountInfo<'info>, collection: &AccountInfo<'info>, holder: &AccountInfo<'info>, system: &AccountInfo<'info>) -> Result<()> {
    let accounts = vec![meta(*card.key, false, true), meta(*collection.key, false, true), meta(*holder.key, true, true), meta(*holder.key, true, false), meta(system_program::ID, false, false), none()];
    let ix = Instruction { program_id: CORE, accounts, data: vec![12, 0] };
    Ok(invoke_signed(&ix, &[card.clone(), collection.clone(), holder.clone(), system.clone()], &[])?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn season() -> Season {
        Season { authority: Pubkey::default(), start: 0, end: 10, minted: (1 << TOTAL) - 1, pulled: 0, redeemed: 0 }
    }
    fn random(n: u32) -> [u8; 32] {
        let mut x = n.wrapping_mul(0x9E37_79B9) ^ 0x5bd1_e995;
        std::array::from_fn(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            x as u8
        })
    }

    #[test]
    fn every_card_is_drawn_once_then_it_sells_out() {
        let mut s = season();
        let mut seen: Vec<u8> = (0..23).map(|n| s.draw(n % 2 == 0, &random(n)).unwrap()).collect();
        seen.sort();
        assert_eq!(seen, (0..23).collect::<Vec<u8>>());
        assert_eq!(s.draw(true, &random(99)), None);
    }

    #[test]
    fn only_minted_cards_are_drawn() {
        let mut s = Season { minted: 1 << 4, ..season() };
        assert_eq!((s.draw(true, &random(1)), s.draw(true, &random(2))), (Some(4), None));
    }

    #[test]
    fn the_claw_result_sets_the_odds() {
        let rare = |won| (0..4000).filter(|n| RARE >> season().draw(won, &random(*n)).unwrap() & 1 == 1).count();
        let (win, lose) = (rare(true), rare(false));
        assert!((2850..3150).contains(&win) && (850..1150).contains(&lose), "{win} {lose}");
    }

    #[test]
    fn one_claw_ticket_a_day_and_won_ones_go_first() {
        let mut p = Pass { player: Pubkey::default(), won: 0, lost: 0, day: 0, today: 0, opening: false, lucky: false, opening_since: 0, nonce: 0, card: NO_CARD };
        p.play_claw(false, 86_400 * 5).unwrap();
        assert!(p.play_claw(true, 86_400 * 5 + 9).is_err());
        p.play_claw(true, 86_400 * 6).unwrap();
        p.take_ticket().unwrap();
        assert!(p.lucky && p.won == 0 && p.lost == 1);
        p.take_ticket().unwrap();
        assert!(!p.lucky && p.take_ticket().is_err());
    }

    /// The app reads these by hand: app/lib/rollup/season.ts.
    #[test]
    fn account_sizes_match_the_app() {
        assert_eq!((8 + Season::INIT_SPACE, 8 + Pass::INIT_SPACE), (68, 68));
    }
}
