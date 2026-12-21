//! The duel rules: a port of near/game/src/duel.rs, checked against the app's engine by tests/parity.rs.
//!
//! Differences from the NEAR version, all for the rollup:
//! - A turn is one call and must end with an attack. `begin_turn` applies the free moves and checks the attack;
//!   `resolve_attack` lands it once the random number arrives. The attack is locked in before anyone knows the roll.
//! - `resolve_attack` cannot fail, because it runs inside the VRF callback.
//! - Rolls read the 32 random bytes directly instead of hashing for each roll.
//! - A duel lasts at most `MAX_TURNS`, so the full move log always fits in the account. Most points wins.
//! - A speed tie goes to the host, who picked a deck without seeing the guest's.
use crate::{cards::CARDS, collection::perk};
use anchor_lang::prelude::*;

pub const WIN_POINTS: u8 = 3;
pub const MAX_ENERGY: u8 = 5;
pub const POWER_COST: u8 = 3;
pub const RETREAT_COST: u8 = 1;
pub const MAX_TURNS: u16 = 64;
/// Attach, retreat and attack: at most three entries per turn.
pub const MAX_LOG: usize = MAX_TURNS as usize * 3;
pub const DECKS: u8 = 3;

pub const NONE: u8 = 255;
pub const DRAW: u8 = 2;

pub const ATTACH: u8 = 0;
pub const ATTACK: u8 = 1;
pub const POWER: u8 = 2;
pub const RETREAT: u8 = 3;

const ENERGY_BPS: u32 = 1500;
const POWER_PCT: u32 = 160;
const SHIELD_RECHARGE: u8 = 3;

const PEGSHELL: u8 = 0;
const SENTINEL: u8 = 1;
const TORTOISE: u8 = 2;
const OWL: u8 = 3;
const GOLEM: u8 = 4;
const SPRITE: u8 = 5;
const CRAB: u8 = 6;
const BISON: u8 = 7;
const LYNX: u8 = 8;
const HERON: u8 = 9;
const RAM: u8 = 10;
const FOX: u8 = 11;
const BEAR: u8 = 12;
const BEETLE: u8 = 13;
const KESTREL: u8 = 14;
const SERPENT: u8 = 15;
const RAPTOR: u8 = 16;
const WOLF: u8 = 17;
const WASP: u8 = 18;
const KRAKEN: u8 = 19;
const PANTHER: u8 = 20;
const COMET: u8 = 21;
const MANTIS: u8 = 22;
const HYDRA: u8 = 23;

/// The deck a player brings: 8 creatures in play order and the picture each one wears (0 = its own).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Lineup {
    pub deck: u8,
    pub cards: [u8; 8],
    pub art: [u8; 8],
}

impl Lineup {
    /// Card ids `deck * 8 .. deck * 8 + 8`.
    pub fn starter(deck: u8) -> Lineup {
        Lineup { deck, cards: std::array::from_fn(|i| deck * 8 + i as u8), art: [0; 8] }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Debug, PartialEq)]
pub struct Card {
    pub id: u8,
    pub hp: u16,
    pub max_hp: u16,
    pub energy: u8,
    pub atk_bonus: u8,
    pub crit_bonus: u16,
    pub widen: u8,
    pub halved: bool,
    /// The card's once-per-match ability has fired.
    pub used: bool,
    pub shield_cd: u8,
}

impl Card {
    fn new(id: u8, perk: u8) -> Card {
        let max_hp = (CARDS[id as usize].hp as u32 * 50 * (100 + perk as u32) / 100) as u16;
        Card { id, hp: max_hp, max_hp, energy: 0, atk_bonus: 0, crit_bonus: 0, widen: 0, halved: false, used: false, shield_cd: 0 }
    }

    fn hurt(&mut self, amount: u32) {
        self.hp = (self.hp as u32).saturating_sub(amount) as u16;
    }

    fn heal(&mut self, mut amount: u32) {
        if self.hp == 0 {
            return;
        }
        if self.halved {
            self.halved = false;
            amount /= 2;
        }
        self.hp = (self.hp as u32 + amount).min(self.max_hp as u32) as u16;
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Debug, PartialEq)]
pub struct Side {
    /// Which of the three deck types this side plays. Sets the crit chance.
    pub deck: u8,
    pub cards: [u8; 8],
    pub art: [u8; 8],
    pub points: u8,
    pub faints: u8,
    pub turns: u8,
    pub active: Card,
    #[max_len(3)]
    pub bench: Vec<Card>,
    #[max_len(4)]
    pub hand: Vec<u8>,
}

impl Side {
    pub fn new(l: Lineup) -> Side {
        let card = |i: usize| Card::new(l.cards[i], perk(l.art[i]));
        Side {
            deck: l.deck,
            cards: l.cards,
            art: l.art,
            points: 0,
            faints: 0,
            turns: 0,
            active: card(0),
            bench: (1..4).map(card).collect(),
            hand: l.cards[4..].to_vec(),
        }
    }

    /// A card leaving the hand, with the perk of the picture it wears.
    fn enter(&self, id: u8) -> Card {
        let slot = self.cards.iter().position(|c| *c == id).unwrap_or(0);
        Card::new(id, perk(self.art[slot]))
    }
}

/// One recorded move. For attacks, `card` is the attacker, `target` the card it hit and `damage` the total dealt.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq)]
pub struct LogEntry {
    /// Bits 0-1 action, bit 2 side, bit 3 crit, bit 4 dodged, bit 5 knockout.
    pub flags: u8,
    pub arg: u8,
    pub card: u8,
    pub target: u8,
    pub damage: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Debug, PartialEq)]
pub struct Game {
    /// 0 or 1 for the winning side, `DRAW`, or `NONE` while the duel runs.
    pub winner: u8,
    pub mover: u8,
    pub turn: u16,
    pub sides: [Side; 2],
    #[max_len(MAX_LOG)]
    pub log: Vec<LogEntry>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Refusal {
    BadMove,
    AlreadyAttached,
    AlreadyRetreated,
    BadBench,
    NotEnoughEnergy,
    NoRetreatEnergy,
}

/// Rolls taken from one 32-byte random value, four bytes each. An attack needs six at most (Loop Kraken's two hits).
struct Rolls<'a> {
    bytes: &'a [u8; 32],
    next: usize,
}

impl Rolls<'_> {
    fn roll(&mut self, n: u32) -> u32 {
        let i = (self.next % 8) * 4;
        self.next += 1;
        u32::from_le_bytes([self.bytes[i], self.bytes[i + 1], self.bytes[i + 2], self.bytes[i + 3]]) % n
    }
}

#[derive(Default)]
struct Hit {
    damage: u32,
    self_damage: u32,
    crit: bool,
    dodged: bool,
}

/// Class wheel: each class is strong against the next one (Stable > Treasury > Gold > Credit > BTC > Stable).
fn class_pct(attacker: u8, defender: u8) -> u32 {
    let (a, d) = (CARDS[attacker as usize].class, CARDS[defender as usize].class);
    if (a + 1) % 5 == d {
        125
    } else if (d + 1) % 5 == a {
        80
    } else {
        100
    }
}

/// Crit chance in basis points and the crit multiplier in percent, by deck.
fn crit(deck: u8) -> (u32, u32) {
    match deck {
        0 => (500, 130),
        1 => (1200, 150),
        _ => (2500, 180),
    }
}

impl Game {
    pub fn new(host: Lineup, guest: Lineup) -> Game {
        let sides = [Side::new(host), Side::new(guest)];
        let speed = |me: usize| {
            let (mine, theirs) = (sides[me].active.id, sides[1 - me].active.id);
            let own = CARDS[mine as usize].spd;
            match mine {
                COMET => u8::MAX,
                KESTREL => own.max(CARDS[theirs as usize].spd),
                _ => own,
            }
        };
        let mover = (speed(1) > speed(0)) as u8;
        let mut g = Game { winner: NONE, mover, turn: 1, sides, log: Vec::new() };
        g.start_turn();
        g
    }

    fn start_turn(&mut self) {
        let s = &mut self.sides[self.mover as usize];
        s.turns = s.turns.saturating_add(1);
        for c in std::iter::once(&mut s.active).chain(s.bench.iter_mut()) {
            c.shield_cd = c.shield_cd.saturating_sub(1);
        }
    }

    /// Apply the mover's free moves and check that the attack closing the turn is legal. Returns true for a power
    /// attack. On a refusal the caller must discard this value, since earlier moves have already been applied.
    pub fn begin_turn(&mut self, moves: &[[u8; 2]]) -> std::result::Result<bool, Refusal> {
        let (last, free) = moves.split_last().ok_or(Refusal::BadMove)?;
        let me = self.mover as usize;
        let (mut attached, mut retreated) = (false, false);
        for [action, arg] in free {
            let side = &mut self.sides[me];
            match *action {
                ATTACH => {
                    if attached {
                        return Err(Refusal::AlreadyAttached);
                    }
                    attached = true;
                    side.active.energy = (side.active.energy + 1).min(MAX_ENERGY);
                    let id = side.active.id;
                    self.record(ATTACH, 0, id, id, &Hit::default(), false);
                }
                RETREAT => {
                    if retreated {
                        return Err(Refusal::AlreadyRetreated);
                    }
                    retreated = true;
                    let slot = *arg as usize;
                    if slot >= side.bench.len() {
                        return Err(Refusal::BadBench);
                    }
                    if side.active.energy < RETREAT_COST {
                        return Err(Refusal::NoRetreatEnergy);
                    }
                    side.active.energy -= RETREAT_COST;
                    std::mem::swap(&mut side.active, &mut side.bench[slot]);
                    let (sent_in, out) = (side.active.id, side.bench[slot].id);
                    self.record(RETREAT, *arg, sent_in, out, &Hit::default(), false);
                }
                _ => return Err(Refusal::BadMove),
            }
        }
        let (strong, cost) = match last[0] {
            ATTACK => (false, 1),
            POWER => (true, POWER_COST),
            _ => return Err(Refusal::BadMove),
        };
        if self.sides[me].active.energy < cost {
            return Err(Refusal::NotEnoughEnergy);
        }
        Ok(strong)
    }

    /// Land the attack that `begin_turn` accepted, then hand the turn over or end the duel.
    pub fn resolve_attack(&mut self, strong: bool, random: &[u8; 32]) {
        let me = self.mover as usize;
        let foe = 1 - me;
        let mut rolls = Rolls { bytes: random, next: 0 };
        let attacker = self.sides[me].active.id;
        let mut target = self.sides[foe].active.id;
        let (mut total, mut ko) = (Hit::default(), false);
        for _ in 0..if attacker == KRAKEN { 2 } else { 1 } {
            // Recursive Loop picks a target again for its second hit, and stops if the Kraken is gone.
            if self.winner != NONE || self.sides[me].active.id != attacker || self.sides[me].active.hp == 0 {
                break;
            }
            target = self.sides[foe].active.id;
            let h = self.strike(me, strong, &mut rolls);
            ko |= self.land(me, &h);
            total.damage += h.damage;
            total.crit |= h.crit;
            total.dodged |= h.dodged;
        }
        self.record(if strong { POWER } else { ATTACK }, 0, attacker, target, &total, ko);
        if self.winner == NONE {
            self.end_turn();
        }
    }

    fn record(&mut self, action: u8, arg: u8, card: u8, target: u8, h: &Hit, ko: bool) {
        // The turn limit keeps this in bounds; the check only guarantees that the callback cannot fail to serialize.
        if self.log.len() < MAX_LOG {
            let flags = action | self.mover << 2 | (h.crit as u8) << 3 | (h.dodged as u8) << 4 | (ko as u8) << 5;
            self.log.push(LogEntry { flags, arg, card, target, damage: h.damage.min(u16::MAX as u32) as u16 });
        }
    }

    fn strike(&mut self, me: usize, strong: bool, rolls: &mut Rolls) -> Hit {
        let foe = 1 - me;
        let mut h = Hit::default();
        let a = self.sides[me].active.clone();
        let d = self.sides[foe].active.clone();

        let opening = a.id == LYNX && self.sides[me].turns == 1;
        let atk = (CARDS[a.id as usize].atk as u32 + a.atk_bonus as u32) * if opening { 11000 } else { 10000 } / 10000;
        let mut def_mod = 10000;
        if d.id == GOLEM {
            def_mod += 1000 * self.sides[foe].faints.min(3) as u32;
        }
        if d.id == BEAR && (d.hp as u32) * 2 < d.max_hp as u32 {
            def_mod += 1500;
        }
        if d.widen > 0 {
            def_mod -= 1000;
        }
        let mut def = CARDS[d.id as usize].def as u32 * def_mod / 10000;
        if a.id == RAM && !a.used {
            self.sides[me].active.used = true;
            def /= 2;
        }

        let mut dmg = atk * 1000 / (50 + def);
        dmg = dmg * (10000 + ENERGY_BPS * a.energy as u32) / 10000;
        if strong {
            dmg = dmg * POWER_PCT / 100;
        }
        dmg = dmg * class_pct(a.id, d.id) / 100;
        dmg = dmg * (90 + rolls.roll(21)) / 100;

        let (chance, multiplier) = crit(self.sides[me].deck);
        if rolls.roll(10000) < chance + a.crit_bonus as u32 {
            let target = &mut self.sides[foe].active;
            if target.id == OWL && !target.used {
                target.used = true;
            } else {
                h.crit = true;
                dmg = dmg * multiplier / 100;
            }
        }

        if a.id == KRAKEN {
            dmg = dmg * 60 / 100;
        }
        if a.id == RAPTOR {
            if rolls.roll(100) < 60 {
                dmg *= 2;
            } else {
                dmg /= 2;
                h.self_damage = a.max_hp as u32 / 10;
            }
        }

        if d.id == MANTIS && rolls.roll(100) < 20 {
            h.dodged = true;
            return h;
        }
        let target = &mut self.sides[foe].active;
        if target.id == PEGSHELL && target.shield_cd == 0 {
            target.shield_cd = SHIELD_RECHARGE;
            return h;
        }
        if d.id == TORTOISE {
            dmg = dmg * 90 / 100;
        }
        h.damage = dmg.max(1);
        h
    }

    /// Apply a hit and its after-effects. Returns true if the defending card was knocked out.
    fn land(&mut self, me: usize, h: &Hit) -> bool {
        let foe = 1 - me;
        let [host, guest] = &mut self.sides;
        let (a, d) = if me == 0 { (&mut host.active, &mut guest.active) } else { (&mut guest.active, &mut host.active) };
        if h.damage > 0 {
            if h.damage >= d.hp as u32 && d.id == BISON && !d.used {
                d.used = true;
                d.hp = 1;
            } else {
                d.hurt(h.damage);
            }
            if a.id == WOLF && (d.hp as u32) * 5 < d.max_hp as u32 {
                d.hp = 0;
            }
            if d.id == CRAB {
                a.hurt(h.damage / 10);
            }
            if a.id == WASP {
                a.heal(h.damage * 30 / 100);
            }
            if a.id == SERPENT {
                d.widen = 2;
            }
            if a.id == HYDRA {
                d.halved = true;
            }
        }
        a.hurt(h.self_damage);
        let ko = self.sides[foe].active.hp == 0;
        if ko {
            self.knock_out(foe);
        }
        if self.winner == NONE && self.sides[me].active.hp == 0 {
            self.knock_out(me);
        }
        ko
    }

    /// The active card fainted: the other side scores, the first bench card steps up and the hand refills the bench.
    fn knock_out(&mut self, side: usize) {
        let other = 1 - side;
        self.sides[other].points += 1;
        let s = &mut self.sides[side];
        s.faints += 1;
        let out_of_cards = s.bench.is_empty() && s.hand.is_empty();
        if !out_of_cards {
            s.active = if s.bench.is_empty() { {
                let id = s.hand.remove(0);
                s.enter(id)
            } } else { s.bench.remove(0) };
            if !s.hand.is_empty() {
                let next = s.hand.remove(0);
                let card = s.enter(next);
                s.bench.push(card);
            }
        }
        let won = |i: usize| self.sides[i].points >= WIN_POINTS;
        self.winner = match (won(0), won(1)) {
            (true, true) => DRAW,
            (true, false) => 0,
            (false, true) => 1,
            _ if out_of_cards => other as u8,
            _ => self.winner,
        };
    }

    fn end_turn(&mut self) {
        let me = self.mover as usize;
        let s = &mut self.sides[me];
        let a = &mut s.active;
        let max_hp = a.max_hp as u32;
        match a.id {
            SENTINEL => a.heal(max_hp / 20),
            BEETLE => a.heal(max_hp * 3 / 100),
            HERON if a.atk_bonus < 10 => a.atk_bonus += 2,
            PANTHER if a.crit_bonus < 2500 => a.crit_bonus += 500,
            _ => {}
        }
        // Redeem (below 30% HP) and Rebalance (below 40% HP): once per match, a free swap with the first bench card.
        let threshold = match a.id {
            SPRITE => 30,
            FOX => 40,
            _ => 0,
        };
        if !a.used && (a.hp as u32) * 100 < max_hp * threshold && !s.bench.is_empty() {
            a.used = true;
            std::mem::swap(&mut s.active, &mut s.bench[0]);
        }
        let foe = &mut self.sides[1 - me];
        for c in std::iter::once(&mut foe.active).chain(foe.bench.iter_mut()) {
            c.widen = c.widen.saturating_sub(1);
        }
        if self.turn >= MAX_TURNS {
            let (a, b) = (self.sides[0].points, self.sides[1].points);
            self.winner = if a > b { 0 } else if b > a { 1 } else { DRAW };
            return;
        }
        self.mover = 1 - self.mover;
        self.turn += 1;
        self.start_turn();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_turn_must_end_with_a_legal_attack() {
        let refuse = |moves: &[[u8; 2]]| Game::new(Lineup::starter(0), Lineup::starter(1)).begin_turn(moves).unwrap_err();
        assert_eq!(refuse(&[]), Refusal::BadMove);
        assert_eq!(refuse(&[[ATTACH, 0]]), Refusal::BadMove);
        assert_eq!(refuse(&[[ATTACK, 0]]), Refusal::NotEnoughEnergy);
        assert_eq!(refuse(&[[ATTACH, 0], [POWER, 0]]), Refusal::NotEnoughEnergy);
        assert_eq!(refuse(&[[ATTACH, 0], [ATTACH, 0], [ATTACK, 0]]), Refusal::AlreadyAttached);
        assert_eq!(refuse(&[[RETREAT, 0], [ATTACK, 0]]), Refusal::NoRetreatEnergy);
        assert_eq!(refuse(&[[ATTACH, 0], [RETREAT, 3], [ATTACK, 0]]), Refusal::BadBench);
        assert_eq!(refuse(&[[ATTACK, 0], [ATTACK, 0]]), Refusal::BadMove);
        assert_eq!(Game::new(Lineup::starter(0), Lineup::starter(1)).begin_turn(&[[ATTACH, 0], [ATTACK, 0]]), Ok(false));
    }

    #[test]
    fn the_host_wins_a_speed_tie() {
        for deck in 0..DECKS {
            assert_eq!(Game::new(Lineup::starter(deck), Lineup::starter(deck)).mover, 0);
        }
    }

    /// Attack forever with random numbers: every duel ends, inside the turn limit, and its log fits the account.
    #[test]
    fn every_duel_ends_within_the_limits() {
        let mut state = 7u64;
        let (mut longest, mut capped) = (0, 0);
        for n in 0..9000u32 {
            let mut g = Game::new(Lineup::starter((n % 3) as u8), Lineup::starter((n / 3 % 3) as u8));
            while g.winner == NONE {
                let mut random = [0u8; 32];
                for b in random.iter_mut() {
                    state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                    *b = (state >> 56) as u8;
                }
                let strong = g.begin_turn(&[[ATTACH, 0], [ATTACK, 0]]).unwrap();
                g.resolve_attack(strong, &random);
            }
            longest = longest.max(g.turn);
            capped += (g.sides.iter().all(|s| s.points < WIN_POINTS)) as u32;
            assert!(g.log.len() <= MAX_LOG);
        }
        println!("longest duel: {longest} turns, {capped} of 9000 ended by the limit");
        assert!(longest <= MAX_TURNS);
    }
}
