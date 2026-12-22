// Where yield deck rates come from: one Meteora DLMM pool on Solana mainnet for each deck type.
// https://docs.meteora.ag/api-reference/dlmm/pools/pool
import { MAX_BPS } from "./vault";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", SOL = "So11111111111111111111111111111111111111112";
export type MeteoraPool = { name: string; address: string; mints: [string, string] };
/** By deck type: a stable pair, the main SOL pair, and a volatile pair. */
export const POOLS: MeteoraPool[] = [
  { name: "USDC-USDT", address: "ARwi1S4DaiTG5DX7S4M4ZsrXqpMD1MrTmbu9ue2tpmEq", mints: [USDC, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"] },
  { name: "SOL-USDC", address: "BVRbyLjjfSBcoyiYFuxbgKYnWuiFaF9CSXEa5vdSZ9Hh", mints: [SOL, USDC] },
  { name: "HYPE-SOL", address: "81GpCm4d13y8TozYtThabuSCLQN2o3bbrvDogXFPn8sA", mints: ["98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g", SOL] },
];
export const poolUrl = (p: MeteoraPool) => `https://app.meteora.ag/dlmm/${p.address}`;
/** A smaller pool's rate jumps around too much to use. */
const MIN_TVL = 50_000;

export type PoolReading = { pool: MeteoraPool; tvl: number; fees24h: number; /** Before the 50% cap. */ rawBps: number; bps: number };
/**
 * A pool's yearly rate from its last 24 hours of fees: fees x 365 / TVL, without compounding, because decks pay simple
 * interest. (Meteora's own `apr` is the same figure for one day.) It is the whole pool's rate, not what one position
 * earned, and it ignores impermanent loss. Throws on anything that does not look like the pool we chose.
 */
export function readPool(pool: MeteoraPool, body: unknown): PoolReading {
  const p = body as { address?: string; is_blacklisted?: boolean; tvl?: number; fees?: Record<string, number>; token_x?: { address: string }; token_y?: { address: string } };
  const bad = (why: string) => new Error(`Meteora ${pool.name}: ${why}`);
  if (p?.address !== pool.address || p.token_x?.address !== pool.mints[0] || p.token_y?.address !== pool.mints[1]) throw bad("the reply is for another pool");
  if (p.is_blacklisted) throw bad("the pool is blacklisted");
  const tvl = p.tvl, fees24h = p.fees?.["24h"];
  if (typeof tvl !== "number" || typeof fees24h !== "number" || !Number.isFinite(tvl) || !Number.isFinite(fees24h) || fees24h < 0) throw bad("TVL or fees are missing");
  if (tvl < MIN_TVL) throw bad(`only $${Math.round(tvl)} is left in it`);
  const rawBps = Math.floor(fees24h * 365 * 10_000 / tvl);
  return { pool, tvl, fees24h, rawBps, bps: Math.min(rawBps, MAX_BPS) };
}

export const readPools = () => Promise.all(POOLS.map(async (pool) => {
  const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${pool.address}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Meteora ${pool.name}: HTTP ${res.status}`);
  return readPool(pool, await res.json());
}));
