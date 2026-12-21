// The rollup connection for one match. No React and no wallet library, so scripts/e2e-rollup.ts drives the same code.
import { ComputeBudgetProgram, Connection, PublicKey, Transaction, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import { DELEGATION_PROGRAM_ID, DISCRIMINATORS, DUEL_SIZE, PROGRAM_ID, Status, LOBBY_SECS, decodeDuel, decodeProfile, type Profile, type RollupDuel } from "./program";

export const BASE_RPC = process.env.NEXT_PUBLIC_SOLANA_RPC || "https://rpc.magicblock.app/devnet";
const ROUTER = process.env.NEXT_PUBLIC_MAGICBLOCK_ROUTER || "https://devnet-router.magicblock.app/";

export type Region = { validator: PublicKey; url: string; country: string; ms: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rpc<T>(url: string, method: string, params: unknown[] = [], timeout = 6000): Promise<T> {
  const res = await fetch(url, { method: "POST", signal: AbortSignal.timeout(timeout), headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  return body.result as T;
}

let regions: Promise<Region[]> | undefined;
/** The public rollups, nearest first. Measured once per visit; the first call also warms each connection. */
export function nearestRegions(): Promise<Region[]> {
  regions ??= (async () => {
    const routes = await rpc<{ identity: string; fqdn: string; countryCode: string }[]>(ROUTER, "getRoutes");
    const timed = await Promise.all(routes.map(async (r) => {
      try {
        await rpc(r.fqdn, "getHealth"); // opens the connection, so the second request measures the round trip alone
        const t = performance.now();
        await rpc(r.fqdn, "getHealth");
        return { validator: new PublicKey(r.identity), url: r.fqdn, country: r.countryCode, ms: Math.round(performance.now() - t) };
      } catch { return undefined; }
    }));
    const up = timed.filter((r): r is Region => !!r).sort((a, b) => a.ms - b.ms);
    if (!up.length) throw new Error("No MagicBlock rollup is reachable right now.");
    return up;
  })();
  regions.catch(() => { regions = undefined; });
  return regions;
}

export type Lobby = { duel: PublicKey; region: Region; state: RollupDuel };
/** For anyone, not a challenge to one player. */
export const isOpen = (l: Lobby) => l.state.guest.equals(PublicKey.default);
type RawAccount = { pubkey: string; account: { data: [string, string] } };
const accountsOf = (url: string, name: string, filters: object[] = []) =>
  rpc<RawAccount[]>(url, "getProgramAccounts", [PROGRAM_ID.toBase58(), { encoding: "base64", commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: Buffer.from(DISCRIMINATORS[name]).toString("base64"), encoding: "base64" } }, ...filters] }]);

/**
 * Lobbies this player may join, whose host is still there: challenges sent to them first, then open ones, nearest
 * region first. The rollup itself is the lobby list.
 */
export async function openLobbies(me?: PublicKey): Promise<Lobby[]> {
  const found = await Promise.all((await nearestRegions()).map(async (region) => {
    try {
      const rows = await accountsOf(region.url, "Duel", [{ dataSize: DUEL_SIZE }, { memcmp: { offset: 8, bytes: Buffer.from([Status.open]).toString("base64"), encoding: "base64" } }]);
      const now = Date.now() / 1000;
      return rows.map((r) => ({ duel: new PublicKey(r.pubkey), region, state: decodeDuel(Buffer.from(r.account.data[0], "base64")) }))
        // A few seconds of margin, so the join still lands inside the program's own limit.
        .filter((l) => now - l.state.game.last_move_at < LOBBY_SECS - 8 && !(me && l.state.host.equals(me)) && (isOpen(l) || !!me?.equals(l.state.guest)));
    } catch { return []; }
  }));
  return found.flat().sort((a, b) => Number(isOpen(a)) - Number(isOpen(b)));
}

export async function leaderboard(top = 10): Promise<Profile[]> {
  const rows = await accountsOf(BASE_RPC, "Profile");
  return rows.map((r) => decodeProfile(Buffer.from(r.account.data[0], "base64"))).filter((p) => p.wins + p.losses + p.draws > 0).sort((a, b) => b.rating - a.rating || b.wins - a.wins).slice(0, top);
}

/**
 * Sends to and listens on one rollup. A blockhash is kept ready and the socket stays open, so a move costs a single
 * round trip: there is nothing to fetch before sending and nothing to poll afterwards.
 */
export class RollupMatch {
  readonly connection: Connection;
  state?: RollupDuel;
  private listeners = new Set<(d: RollupDuel) => void>();
  private hash?: { value: string; at: number };
  private timers: ReturnType<typeof setInterval>[] = [];
  private subscription?: number;
  private slot = -1;
  private lastUpdate = 0;
  private sent = 0;

  constructor(readonly url: string, readonly duel: PublicKey, readonly session: Keypair) {
    this.connection = new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true });
  }

  start() {
    this.subscription = this.connection.onAccountChange(this.duel, (info, ctx) => this.accept(info.data, info.owner, ctx.slot), { commitment: "processed" });
    void this.refresh().catch(() => {});
    void this.blockhash().catch(() => {});
    this.timers.push(
      setInterval(() => void this.blockhash(true).catch(() => {}), 15_000),
      // Safety net for a dropped socket: read the account if nothing has arrived for a while.
      setInterval(() => { if (Date.now() - this.lastUpdate > 4000) void this.refresh().catch(() => {}); }, 2000),
    );
  }
  stop() {
    this.timers.forEach(clearInterval); this.timers = [];
    if (this.subscription !== undefined) void this.connection.removeAccountChangeListener(this.subscription).catch(() => {});
    this.subscription = undefined; this.listeners.clear();
  }
  onChange(fn: (d: RollupDuel) => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }

  private accept(data: Uint8Array, owner: PublicKey, slot: number) {
    if (slot < this.slot || !owner.equals(PROGRAM_ID) || data.length === 0) return;
    this.slot = slot; this.lastUpdate = Date.now();
    this.state = decodeDuel(data);
    this.listeners.forEach((fn) => fn(this.state!));
  }
  async refresh() {
    const { value, context } = await this.connection.getAccountInfoAndContext(this.duel, "processed");
    this.lastUpdate = Date.now();
    if (value) this.accept(value.data, value.owner, context.slot);
  }
  private async blockhash(fresh = false) {
    if (fresh || !this.hash || Date.now() - this.hash.at > 25_000) {
      this.hash = { value: (await this.connection.getLatestBlockhash("confirmed")).blockhash, at: Date.now() };
    }
    return this.hash.value;
  }

  /** The session key pays (the fee is zero) and signs. `cosign` adds the wallet's signature, needed only to join. */
  async send(ix: TransactionInstruction, cosign?: (tx: Transaction) => Promise<Transaction>): Promise<string> {
    // The blockhash is reused, so two equal moves would be the same transaction and the second one would be refused.
    // A different compute limit each time keeps them apart without asking the rollup for anything.
    let tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 + this.sent++ }), ix);
    tx.feePayer = this.session.publicKey;
    tx.recentBlockhash = await this.blockhash();
    if (cosign) tx = await cosign(tx);
    tx.partialSign(this.session);
    // On the rollup, preflight is the real execution, so this returns the program's error at no extra cost.
    return this.connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: "confirmed" });
  }

  /** Resolve when the state satisfies `ok`, whether it already does or an update brings it. */
  until(ok: (d: RollupDuel) => boolean, timeout = 20_000): Promise<RollupDuel> {
    if (this.state && ok(this.state)) return Promise.resolve(this.state);
    return new Promise((resolve, reject) => {
      const off = this.onChange((d) => { if (ok(d)) { off(); clearTimeout(t); resolve(d); } });
      const t = setTimeout(() => { off(); reject(new Error("The rollup did not answer in time. Your move may still land.")); }, timeout);
    });
  }
}

/** Wait until the rollup has the lobby: Solana confirms the delegation, then the rollup picks the account up. */
export async function waitForRollup(match: RollupMatch, timeout = 40_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { await match.refresh(); if (match.state) return; } catch { /* not there yet */ }
    await sleep(400);
  }
  throw new Error("The rollup has not picked up your lobby yet. Try again in a moment.");
}

/** Send a wallet-signed transaction to Solana and wait for it to be confirmed. */
export async function sendBase(base: Connection, payer: PublicKey, ixs: TransactionInstruction[], sign: (tx: Transaction) => Promise<Transaction>): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await base.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...ixs);
  const signature = await base.sendRawTransaction((await sign(tx)).serialize(), { preflightCommitment: "confirmed" });
  const { value } = await base.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (value.err) throw new Error(JSON.stringify(value.err));
  return signature;
}

/** Where a duel stands on Solana: still on the rollup, back but not settled, or settled and closed. */
export async function baseStatus(base: Connection, duel: PublicKey): Promise<"rollup" | "unsettled" | "settled"> {
  const info = await base.getAccountInfo(duel, "confirmed");
  return !info ? "settled" : info.owner.equals(DELEGATION_PROGRAM_ID) ? "rollup" : "unsettled";
}
