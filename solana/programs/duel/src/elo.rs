//! Fixed-point Elo, K = 32, floor 0. Same table and rounding as near/game/src/elo.rs.
pub const START: u32 = 500;
pub const WIN: i64 = 1_000_000;
pub const DRAW: i64 = 500_000;
pub const LOSS: i64 = 0;

const ONE: i64 = 1_000_000;
const K: i64 = 32;
/// 10^(gap/400), scaled by 1e6, every 25 points up to 800.
#[rustfmt::skip]
const T: [i64; 33] = [
    1000000, 1154782, 1333521, 1539927, 1778279, 2053525, 2371374, 2738420, 3162278, 3651741, 4216965,
    4869675, 5623413, 6493816, 7498942, 8659643, 10000000, 11547820, 13335214, 15399265, 17782794,
    20535250, 23713737, 27384196, 31622777, 36517413, 42169650, 48696753, 56234133, 64938163, 74989421,
    86596432, 100000000,
];

fn pow(gap: i64) -> i64 {
    let i = (gap / 25) as usize;
    if i >= 32 {
        return T[32];
    }
    T[i] + ((T[i + 1] - T[i]) * (gap % 25)) / 25
}

fn expected(player: u32, opponent: u32) -> i64 {
    let gap = (opponent as i64 - player as i64).clamp(-800, 800);
    if gap >= 0 {
        (ONE * ONE) / (ONE + pow(gap))
    } else {
        ONE - (ONE * ONE) / (ONE + pow(-gap))
    }
}

/// The player's new rating after scoring `score` (`WIN`, `DRAW` or `LOSS`), rounded to the nearest point.
pub fn next(player: u32, opponent: u32, score: i64) -> u32 {
    let d = K * (score - expected(player, opponent));
    let d = if d >= 0 { (d + 500_000) / ONE } else { (d - 500_000) / ONE };
    (player as i64 + d).clamp(0, u32::MAX as i64) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_near_contract() {
        assert_eq!(next(500, 500, WIN), 516);
        assert_eq!(next(500, 500, LOSS), 484);
        assert_eq!(next(500, 500, DRAW), 500);
        assert_eq!(next(700, 500, WIN), 708);
        assert_eq!(next(500, 700, WIN), 524);
        assert_eq!(next(1, 500, LOSS), 0);
    }
}
