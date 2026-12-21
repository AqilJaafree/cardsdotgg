//! Replays games recorded from the app's duel engine and compares the whole board after every turn.
//! Regenerate the recording with solana/scripts/gen-vectors.ts.
use duel::engine::{Card, Game, Lineup};
use serde::Deserialize;

#[derive(Deserialize)]
struct SideShot {
    points: u8,
    faints: u8,
    turns: u8,
    active: [u32; 10],
    bench: Vec<[u32; 10]>,
    hand: Vec<u8>,
}

#[derive(Deserialize)]
struct Shot {
    winner: u8,
    mover: u8,
    turn: u16,
    sides: [SideShot; 2],
}

#[derive(Deserialize)]
struct Turn {
    moves: Vec<[u8; 2]>,
    random: String,
    after: Shot,
}

#[derive(Deserialize)]
struct Recorded {
    /// For each side: the deck type, the 8 cards and the picture on each.
    decks: [(u8, [u8; 8], [u8; 8]); 2],
    start: Shot,
    turns: Vec<Turn>,
    log: Vec<[u32; 5]>,
}

fn lineup((deck, cards, art): (u8, [u8; 8], [u8; 8])) -> Lineup {
    Lineup { deck, cards, art }
}

fn card(c: &Card) -> [u32; 10] {
    [
        c.id as u32, c.hp as u32, c.max_hp as u32, c.energy as u32, c.atk_bonus as u32,
        c.crit_bonus as u32, c.widen as u32, c.halved as u32, c.used as u32, c.shield_cd as u32,
    ]
}

fn check(g: &Game, s: &Shot, at: &str) {
    assert_eq!((g.winner, g.mover, g.turn), (s.winner, s.mover, s.turn), "{at}");
    for (i, (a, b)) in g.sides.iter().zip(&s.sides).enumerate() {
        assert_eq!((a.points, a.faints, a.turns), (b.points, b.faints, b.turns), "{at} side {i}");
        assert_eq!(card(&a.active), b.active, "{at} side {i} active");
        assert_eq!(a.bench.iter().map(card).collect::<Vec<_>>(), b.bench, "{at} side {i} bench");
        assert_eq!(a.hand, b.hand, "{at} side {i} hand");
    }
}

#[test]
fn plays_exactly_like_the_app_engine() {
    let games: Vec<Recorded> = serde_json::from_str(include_str!("fixtures/games.json")).unwrap();
    assert!(games.len() >= 100);
    for (n, r) in games.iter().enumerate() {
        let mut g = Game::new(lineup(r.decks[0]), lineup(r.decks[1]));
        check(&g, &r.start, &format!("game {n} start"));
        for (t, turn) in r.turns.iter().enumerate() {
            let mut random = [0u8; 32];
            for (i, b) in random.iter_mut().enumerate() {
                *b = u8::from_str_radix(&turn.random[i * 2..i * 2 + 2], 16).unwrap();
            }
            let strong = g.begin_turn(&turn.moves).unwrap();
            g.resolve_attack(strong, &random);
            check(&g, &turn.after, &format!("game {n} turn {t}"));
        }
        let log: Vec<[u32; 5]> = g.log.iter().map(|e| [e.flags as u32, e.arg as u32, e.card as u32, e.target as u32, e.damage as u32]).collect();
        assert_eq!(log, r.log, "game {n} log");
    }
}
