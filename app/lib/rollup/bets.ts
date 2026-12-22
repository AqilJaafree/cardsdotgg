// Match bets on Solana. A deck stakes 0.1% of its deposit, out of its rewards, and the winner takes the other stake.
// See solana/programs/duel/src/vault.rs for the rules.
import type { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { betAddress } from "./program";
import { BET_SECS, coinAccounts, decodeBet, readCoins, releaseBet, rewards, type CoinState, type Vault, type YieldDeck } from "./vault";

/** The winner gets the other stake less 5%, which goes back to the reserve. */
export const prize = (lost: bigint) => lost - lost * 5n / 100n;
export const stakeOf = (d: YieldDeck) => d.principal / 1_000n;
/** Rewards plus winnings: what can be collected or staked now. */
export const available = (v: Vault, d: YieldDeck, now: number) => rewards(v, d, now) + (d.bet?.balance ?? 0n) + (d.bet?.stuck ? d.bet.stake : 0n);
/** A stake that no match will settle any more has to be taken back first. */
export const unlock = (me: PublicKey, d: YieldDeck): TransactionInstruction[] => (d.bet?.stuck ? [releaseBet(me, d.slot, d.bet.duel)] : []);
/** In a match right now. */
export const locked = (d: YieldDeck) => !!d.bet && d.bet.stake > 0n && !d.bet.stuck;

/** The deck of this type that can stake the most, if any has earned enough. */
export function deckToBet(coins: CoinState | undefined, tier: number, now: number): YieldDeck | undefined {
  const vault = coins?.vault;
  if (!vault) return undefined;
  // Solana's clock runs a little behind the player's, so do not count the last half minute.
  return coins.decks.filter((d) => d.tier === tier && !locked(d) && available(vault, d, now - 30) >= stakeOf(d)).sort((a, b) => Number(b.principal - a.principal))[0];
}

/** Mark the stakes whose match is gone, or took longer than any match can. */
export async function markStuck(base: Connection, coins: CoinState): Promise<CoinState> {
  const staked = coins.decks.filter((d) => d.bet && d.bet.stake > 0n);
  if (!staked.length) return coins;
  const duels = await base.getMultipleAccountsInfo(staked.map((d) => d.bet!.duel), "confirmed");
  const stuck = new Set(staked.filter((d, i) => !duels[i] || Date.now() / 1000 - d.bet!.at > BET_SECS + 60).map((d) => d.slot));
  return { ...coins, decks: coins.decks.map((d) => (stuck.has(d.slot) ? { ...d, bet: { ...d.bet!, stuck: true } } : d)) };
}
export const loadCoins = async (base: Connection, me: PublicKey) => markStuck(base, readCoins(await base.getMultipleAccountsInfo(coinAccounts(me), "confirmed")));

/** Wait until the rollup can read the bet that was just placed on Solana. False if it does not show up in time. */
export async function betOnRollup(rollup: Connection, me: PublicKey, slot: number, duel: PublicKey, timeout = 12_000): Promise<boolean> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const info = await rollup.getAccountInfo(betAddress(me, slot), "confirmed").catch(() => null);
    if (info?.data.length) { const bet = decodeBet(info.data); if (bet.stake > 0n && bet.duel.equals(duel)) return true; }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}
