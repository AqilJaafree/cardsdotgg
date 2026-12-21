// Plays a whole match on devnet with the app's own client code and reports how long each step takes.
// The host is your Solana CLI wallet (about 0.01 SOL is held during the match, most of it returned). The guest is a
// fresh wallet with no SOL at all, which proves that joining and playing are free.
// Run: pnpm e2e:rollup            HOST_KEYPAIR=path overrides the wallet
// SESSION_KEYPAIRS=a.json,b.json   fixed session keys, for a local rollup whose test oracle queue charges a fee
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Connection, Keypair, type Transaction } from "@solana/web3.js";
import { computerTurn } from "../lib/game/duelEngine";
import { BASE_RPC, RollupMatch, baseStatus, nearestRegions, openLobbies, sendBase, waitForRollup } from "../lib/rollup/match";
import { Status, decodeProfile, duelAddress, finishDuel, joinDuel, openDuel, ping, playTurn, profileAddress } from "../lib/rollup/program";

const load = (path: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
const signWith = (k: Keypair) => async (tx: Transaction) => { tx.partialSign(k); return tx; };
const now = () => performance.now();
const times: [string, number][] = [];
const timed = async <T>(name: string, run: () => Promise<T>) => { const t = now(); const r = await run(); times.push([name, now() - t]); console.log(`${name}: ${Math.round(now() - t)} ms`); return r; };
const middle = (xs: number[]) => Math.round([...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]);

async function main() {
  const base = new Connection(BASE_RPC, "confirmed");
  const host = load(process.env.HOST_KEYPAIR ?? execFileSync("solana", ["config", "get", "keypair"], { encoding: "utf8" }).split(":").pop()!.trim());
  console.log("host wallet:", host.publicKey.toBase58());
  const guest = Keypair.generate();
  const [hostKey, guestKey] = process.env.SESSION_KEYPAIRS?.split(",").map(load) ?? [Keypair.generate(), Keypair.generate()];
  const before = await base.getBalance(host.publicKey);
  const regions = await nearestRegions(), region = regions[0];
  console.log("rollups:", regions.map((r) => `${r.country} ${r.ms} ms`).join(", "));

  const duel = duelAddress(host.publicKey, hostKey.publicKey);
  const a = new RollupMatch(region.url, duel, hostKey);
  await timed("open lobby (Solana)", () => sendBase(base, host.publicKey, openDuel(host.publicKey, hostKey.publicKey, 0, region.validator), signWith(host)));
  await timed("lobby reaches the rollup", () => waitForRollup(a));
  a.start();
  await a.send(ping(hostKey.publicKey, duel));

  const lobby = (await timed("guest finds the lobby", () => openLobbies(guest.publicKey))).find((l) => l.duel.equals(duel));
  if (!lobby) throw new Error("the lobby is not listed");
  const b = new RollupMatch(lobby.region.url, duel, guestKey);
  b.start();
  await timed("join (guest has 0 SOL)", async () => { await b.send(joinDuel(guest.publicKey, duel, guestKey.publicKey, 2), signWith(guest)); await a.until((d) => d.status === Status.playing); });

  const turns: number[] = [], accepted: number[] = [];
  while (a.state!.status === Status.playing) {
    const d = a.state!, me = d.game.mover === 0 ? a : b, other = me === a ? b : a, turn = d.game.turn;
    const t = now();
    await me.send(playTurn(me.session.publicKey, duel, computerTurn(d.game, d.game.mover)));
    accepted.push(now() - t);
    // Counted until the OTHER player's client shows the resolved attack: send, random number, and live update.
    await Promise.all([me, other].map((m) => m.until((x) => x.status !== Status.playing || (!x.pending && x.game.turn > turn))));
    turns.push(now() - t);
  }
  const end = a.state!;
  console.log(`${turns.length} turns, winner: ${["host", "guest", "draw"][end.game.winner!]}. Move accepted: median ${middle(accepted)} ms. Attack resolved on both screens: median ${middle(turns)} ms, slowest ${Math.round(Math.max(...turns))} ms`);

  // An empty key closes the match, as in the app. Funded local keys would be asked for MagicBlock's fee vault.
  const closer = process.env.SESSION_KEYPAIRS ? new RollupMatch(region.url, duel, Keypair.generate()) : a;
  await timed("settled on Solana, no signature", async () => {
    await closer.send(finishDuel(closer.session.publicKey, duel));
    for (let i = 0; i < 60; i++) { if ((await baseStatus(base, duel)) === "settled") return; await new Promise((r) => setTimeout(r, 500)); }
    throw new Error(`not settled after 30 s: ${await baseStatus(base, duel)}`);
  });
  a.stop(); b.stop();
  for (const [who, key] of [["host", host.publicKey], ["guest", guest.publicKey]] as const) {
    const info = await base.getAccountInfo(profileAddress(key), "confirmed");
    if (!info) throw new Error(`${who} has no profile`);
    const p = decodeProfile(info.data);
    console.log(`${who}: rating ${p.rating}, ${p.wins}W ${p.losses}L ${p.draws}D`);
  }
  console.log(`host spent ${(before - (await base.getBalance(host.publicKey, "confirmed"))) / 1e9} SOL, guest spent 0`);
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
