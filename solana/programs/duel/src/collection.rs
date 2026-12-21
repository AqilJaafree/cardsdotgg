//! What a player owns: arcade tickets, creatures and pictures from packs, and their saved decks.
//! The same rules as near/game/src/collection.rs and arcade.rs. Lives on Solana and is never delegated; the rollup
//! reads it when a match starts.
use crate::{engine::Lineup, DuelError};
use anchor_lang::prelude::*;

pub const CREATURES: u8 = 24;
pub const PICTURES: u8 = 102;
pub const FREE_TICKETS_PER_DAY: u8 = 3;
/// The picture printed on each starter creature, in creature id order. Always usable, never gives a perk.
pub const STARTER_PICS: [u8; 24] = [15, 2, 1, 3, 13, 17, 30, 44, 14, 9, 16, 20, 21, 22, 58, 27, 4, 10, 12, 6, 8, 7, 5, 11];

/// Extra max HP, in percent, for a card wearing this picture: rare 5, uncommon 2. Decks are checked for ownership when
/// they are saved and nothing is ever taken away, so a saved picture that is not a starter one is an unlocked one.
pub fn perk(pic: u8) -> u8 {
    match pic {
        p if STARTER_PICS.contains(&p) => 0,
        1..=22 => 5,
        23..=42 => 2,
        _ => 0,
    }
}

/// One saved deck: 8 creatures in play order and the picture each one wears (0 = its own).
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, Default, PartialEq)]
pub struct SavedDeck {
    pub cards: [u8; 8],
    pub art: [u8; 8],
}

#[account]
#[derive(InitSpace, Default)]
pub struct Player {
    pub player: Pubkey,
    /// Bit i = creature i, unlocked from a pack.
    pub creatures: u32,
    /// Bit p = picture p, unlocked from a pack.
    pub pictures: u128,
    pub opened: u32,
    /// The latest pack: 2 common, 2 uncommon and 1 rare picture, then the creature.
    pub last_pictures: [u8; 5],
    pub last_creature: u8,
    /// Pack Tickets.
    pub tickets: u32,
    /// UTC day of `free_today`.
    pub free_day: u32,
    pub free_today: u8,
    /// A pack is paid for and waits for its random number.
    pub opening: bool,
    pub opening_since: i64,
    /// Counts random number requests. A callback for an older request is ignored.
    pub nonce: u32,
    /// Custom decks, one for each deck type. All zero = still the starter deck.
    pub decks: [SavedDeck; 3],
}

impl Player {
    /// A free arcade play: one Pack Ticket, up to the daily limit.
    pub fn earn_ticket(&mut self, now: i64) -> Result<()> {
        let day = (now / 86_400) as u32;
        if self.free_day != day {
            self.free_day = day;
            self.free_today = 0;
        }
        require!(self.free_today < FREE_TICKETS_PER_DAY, DuelError::NoFreeTickets);
        self.free_today += 1;
        self.tickets += 1;
        Ok(())
    }

    /// Fill the pack from 32 random bytes, four for each draw.
    pub fn receive_pack(&mut self, random: &[u8; 32]) {
        let roll = |i: usize, n: u32| (u32::from_le_bytes([random[i * 4], random[i * 4 + 1], random[i * 4 + 2], random[i * 4 + 3]]) % n) as u8;
        self.last_pictures = [43 + roll(0, 60), 43 + roll(1, 60), 23 + roll(2, 20), 23 + roll(3, 20), 1 + roll(4, 22)];
        self.last_creature = roll(5, CREATURES as u32);
        for p in self.last_pictures {
            self.pictures |= 1 << p;
        }
        self.creatures |= 1 << self.last_creature;
        self.opened += 1;
        self.opening = false;
    }

    /// Save a deck after checking that every card in it is usable by this player.
    pub fn save_deck(&mut self, deck: u8, cards: [u8; 8], art: [u8; 8]) -> Result<()> {
        for i in 0..8 {
            let (c, a) = (cards[i], art[i]);
            require!(c < CREATURES && a <= PICTURES && !cards[..i].contains(&c), DuelError::BadCards);
            require!(c / 8 == deck || self.creatures >> c & 1 == 1, DuelError::LockedCreature);
            if a != 0 {
                require!(STARTER_PICS.contains(&a) || self.pictures >> a & 1 == 1, DuelError::LockedPicture);
                require!(!art[..i].contains(&a), DuelError::RepeatedPicture);
            }
        }
        self.decks[deck as usize] = SavedDeck { cards, art };
        Ok(())
    }

    /// The deck this player brings to a match.
    pub fn lineup(&self, deck: u8) -> Lineup {
        let saved = self.decks[deck as usize];
        if saved.cards == [0; 8] {
            Lineup::starter(deck)
        } else {
            Lineup { deck, cards: saved.cards, art: saved.art }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pack_has_the_right_mix_and_unlocks_it() {
        for n in 0..=255u8 {
            let mut random = [0u8; 32];
            random.iter_mut().enumerate().for_each(|(i, b)| *b = n.wrapping_mul((i as u8).wrapping_mul(37).wrapping_add(11)).wrapping_add(i as u8));
            let mut p = Player { opening: true, ..Default::default() };
            p.receive_pack(&random);
            let l = p.last_pictures;
            assert!(l[..2].iter().all(|x| (43..=102).contains(x)) && l[2..4].iter().all(|x| (23..=42).contains(x)) && (1..=22).contains(&l[4]));
            assert!(p.last_creature < CREATURES && p.creatures == 1 << p.last_creature);
            assert!(l.iter().all(|x| p.pictures >> x & 1 == 1) && p.opened == 1 && !p.opening);
        }
    }

    /// The app reads both accounts by hand: `DUEL_SIZE` and `decodePlayer` in app/lib/rollup/program.ts.
    #[test]
    fn account_sizes_match_the_app() {
        assert_eq!((8 + crate::state::Duel::INIT_SPACE, 8 + Player::INIT_SPACE), (1494, 140));
    }

    #[test]
    fn free_tickets_stop_at_three_a_day() {
        let mut p = Player::default();
        let day = 20_000 * 86_400;
        for _ in 0..3 {
            p.earn_ticket(day).unwrap();
        }
        assert!(p.earn_ticket(day + 86_399).is_err());
        p.earn_ticket(day + 86_400).unwrap();
        assert_eq!((p.tickets, p.free_today), (4, 1));
    }

    #[test]
    fn decks_need_unlocked_cards() {
        let mut p = Player::default();
        let own = [7, 6, 5, 4, 3, 2, 1, 0];
        assert_eq!(p.lineup(1), Lineup::starter(1));
        p.save_deck(0, own, [15, 0, 0, 0, 0, 0, 0, 0]).unwrap();
        assert_eq!(p.lineup(0).cards, own);
        assert!(p.save_deck(0, [16, 1, 2, 3, 4, 5, 6, 7], [0; 8]).is_err());
        assert!(p.save_deck(0, [0, 0, 2, 3, 4, 5, 6, 7], [0; 8]).is_err());
        assert!(p.save_deck(0, [24, 1, 2, 3, 4, 5, 6, 7], [0; 8]).is_err());
        assert!(p.save_deck(0, own, [18, 0, 0, 0, 0, 0, 0, 0]).is_err());
        assert!(p.save_deck(0, own, [15, 15, 0, 0, 0, 0, 0, 0]).is_err());
        p.creatures = 1 << 16;
        p.pictures = 1 << 18;
        p.save_deck(0, [16, 1, 2, 3, 4, 5, 6, 7], [18, 0, 0, 0, 0, 0, 0, 0]).unwrap();
        assert_eq!((perk(18), perk(15), perk(25), perk(80), perk(0)), (5, 0, 2, 0, 0));
    }
}
