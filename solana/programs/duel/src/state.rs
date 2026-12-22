use crate::{engine::Game, DuelError};
use anchor_lang::prelude::*;

pub const OPEN: u8 = 0;
pub const PLAYING: u8 = 1;
pub const FINISHED: u8 = 2;
pub const CANCELLED: u8 = 3;

/// One match. Created on Solana, played on the rollup, then settled into two profiles and closed.
#[account]
#[derive(InitSpace)]
pub struct Duel {
    /// First field, so lobbies can be found with a one-byte filter at offset 8.
    pub status: u8,
    /// The attack waiting for its random number: 0 none, 1 attack, 2 power attack.
    pub pending: u8,
    /// Counts random number requests. A callback for an older request is ignored.
    pub nonce: u32,
    pub pending_since: i64,
    /// Last sign of life: the host's ping while the lobby is open, the last move once playing.
    pub last_move_at: i64,
    pub host: Pubkey,
    /// Throwaway browser key that may play this duel for the host, and nothing else.
    pub host_session: Pubkey,
    /// While the lobby is open: the only player who may join, or all zero for anyone.
    pub guest: Pubkey,
    pub guest_session: Pubkey,
    /// Lamports the host left in the treasury to open the guest's profile. Returned if it is not needed.
    pub deposit: u64,
    /// Both players bet on this match, so `settle` moves the stakes. Otherwise it gives them back.
    pub bet: bool,
    /// Which of their yield decks each player staked, and how much (0 = none).
    pub host_slot: u8,
    pub guest_slot: u8,
    pub host_stake: u64,
    pub guest_stake: u64,
    /// When the host's stake was locked.
    pub bet_at: i64,
    pub game: Game,
}

impl Duel {
    /// The side `key` plays: 0 host, 1 guest. Accepts the player's wallet or the session key they named.
    pub fn side_of(&self, key: &Pubkey) -> Result<u8> {
        if *key == self.host || *key == self.host_session {
            Ok(0)
        } else if self.status != OPEN && (*key == self.guest || *key == self.guest_session) {
            Ok(1)
        } else {
            err!(DuelError::NotAPlayer)
        }
    }

    pub fn finish(&mut self, winner: u8) {
        self.status = FINISHED;
        self.pending = 0;
        self.game.winner = winner;
    }
}

/// A player's permanent record on Solana.
#[account]
#[derive(InitSpace)]
pub struct Profile {
    pub player: Pubkey,
    pub rating: u32,
    pub wins: u32,
    pub losses: u32,
    pub draws: u32,
}
