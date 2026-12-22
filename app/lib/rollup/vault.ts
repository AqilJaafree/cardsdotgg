// Yield decks on Solana: free test coins (tUSD), deposits that earn, and cashing out. See solana/programs/duel/src/vault.rs.
// scripts/test-rollup-client.ts checks these instructions against the program's generated IDL.
import { PublicKey, SystemProgram, type AccountInfo } from "@solana/web3.js";
import { PROGRAM_ID, Reader, build, isAccount, pda, readonly, signer, writable } from "./program";

const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

export const VAULT = pda(["vault"]);
/** The tUSD mint. */
export const COIN = pda(["tusd"]);
const POT = pda(["pot"]);
export const CLAIM_SECS = 86_400, MAX_DECKS = 5, MIN_DEPOSIT = 10_000_000n, MAX_BPS = 5000;
const YEAR_BPS = 10_000n * 365n * 86_400n;

export const deckAddress = (player: PublicKey, slot: number) => pda(["yield", player, slot]);
const claimAddress = (player: PublicKey) => pda(["claim", player]);
/** Where a player's tUSD lives: their standard token account. */
export const coinsAddress = (player: PublicKey) => pda([player, TOKEN, COIN], ATA);

const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const u16s = (n: number[]) => { const b = Buffer.alloc(n.length * 2); n.forEach((v, i) => b.writeUInt16LE(v, i * 2)); return b; };
const system = () => readonly(SystemProgram.programId);

// ---- For the owner and the keeper. Used by scripts/yield.ts.
export const openVault = (owner: PublicKey, keeper: PublicKey, rates: number[]) =>
  build("open_vault", [signer(owner, true), writable(VAULT), writable(COIN), writable(POT), readonly(PROGRAM_ID), readonly(pda([PROGRAM_ID], LOADER)), readonly(TOKEN), system()], keeper.toBytes(), u16s(rates));
export const fundReserve = (owner: PublicKey, amount: bigint) => build("fund_reserve", [signer(owner), writable(VAULT), writable(COIN), writable(POT), readonly(TOKEN)], u64(amount));
export const setKeeper = (owner: PublicKey, keeper: PublicKey) => build("set_keeper", [signer(owner), writable(VAULT)], keeper.toBytes());
/** `force` is for the owner: it skips the limit of 2 points per update. */
export const setRates = (by: PublicKey, rates: number[], force = false) => build("set_rates", [signer(by), writable(VAULT)], u16s(rates), [force ? 1 : 0]);

// ---- For players.
export const claimCoins = (player: PublicKey) =>
  build("claim_coins", [signer(player, true), writable(claimAddress(player)), readonly(VAULT), writable(COIN), writable(coinsAddress(player)), readonly(TOKEN), readonly(ATA), system()]);
export const openYieldDeck = (player: PublicKey, slot: number, tier: number, amount: bigint) =>
  build("open_yield_deck", [signer(player, true), writable(deckAddress(player, slot)), writable(VAULT), readonly(COIN), writable(POT), writable(coinsAddress(player)), readonly(TOKEN), system()], [slot, tier], u64(amount));
const payKeys = (player: PublicKey, slot: number) => [signer(player, true), writable(deckAddress(player, slot)), writable(VAULT), readonly(COIN), writable(POT), writable(coinsAddress(player)), readonly(TOKEN), readonly(ATA), system()];
/** Pay a deck's rewards to the player's wallet. */
export const collectYield = (player: PublicKey, slot: number) => build("collect_yield", payKeys(player, slot), [slot]);
/** Close a deck and get its coins and rewards back. */
export const cashOut = (player: PublicKey, slot: number) => build("cash_out", payKeys(player, slot), [slot]);

// ---- Reading.
export type Vault = { authority: PublicKey; keeper: PublicKey; /** Yearly, in hundredths of a percent, by deck type. */ rates: number[]; cumulative: bigint[]; updatedAt: number; reserve: bigint; principal: bigint };
export function decodeVault(data: Uint8Array): Vault {
  if (!isAccount(data, "Vault")) throw new Error("not a vault account");
  const r = new Reader(data);
  return { authority: r.key(), keeper: r.key(), rates: [r.u16(), r.u16(), r.u16()], cumulative: [r.u128(), r.u128(), r.u128()], updatedAt: r.i64(), reserve: r.u64(), principal: r.u64() };
}
export type YieldDeck = { slot: number; tier: number; principal: bigint; openedAt: number; lastCumulative: bigint; collected: bigint };
export function decodeYieldDeck(data: Uint8Array): YieldDeck {
  if (!isAccount(data, "YieldDeck")) throw new Error("not a yield deck");
  const r = new Reader(data);
  r.key();
  return { slot: r.u8(), tier: r.u8(), principal: r.u64(), openedAt: r.i64(), lastCumulative: r.u128(), collected: r.u64() };
}
/** What a deck has earned and not collected at `now` (unix seconds). The same sum as the program's `take_rewards`. */
export function rewards(v: Vault, d: YieldDeck, now: number): bigint {
  const total = v.cumulative[d.tier] + BigInt(v.rates[d.tier]) * BigInt(Math.max(0, Math.floor(now) - v.updatedAt));
  const due = total > d.lastCumulative ? d.principal * (total - d.lastCumulative) / YEAR_BPS : 0n;
  return due < v.reserve ? due : v.reserve;
}

/** The accounts `readCoins` wants, in order. */
export const coinAccounts = (player: PublicKey) => [VAULT, claimAddress(player), coinsAddress(player), ...Array.from({ length: MAX_DECKS }, (_, i) => deckAddress(player, i))];
export type CoinState = { /** Null until the owner has opened it. */ vault: Vault | null; /** Unix seconds; 0 = now. */ nextClaimAt: number; balance: bigint; decks: YieldDeck[]; /** For the next deck. Undefined = the player has the most allowed. */ freeSlot?: number };
export function readCoins([vault, claim, coins, ...decks]: (AccountInfo<Buffer> | null)[]): CoinState {
  const open = decks.slice(0, MAX_DECKS), free = open.findIndex((d) => !d);
  return {
    vault: vault && decodeVault(vault.data),
    nextClaimAt: claim && isAccount(claim.data, "Claim") ? new Reader(claim.data).i64() + CLAIM_SECS : 0,
    balance: coins ? Buffer.from(coins.data).readBigUInt64LE(64) : 0n, // a token account: mint, owner, amount
    decks: open.flatMap((d) => (d ? [decodeYieldDeck(d.data)] : [])),
    freeSlot: free < 0 ? undefined : free,
  };
}
