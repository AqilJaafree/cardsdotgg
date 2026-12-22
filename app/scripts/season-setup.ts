// Opens the White Flare season on Solana: starts it, then mints all 23 cards as NFTs into the season's vault.
// Safe to run again: it only does what is missing. Costs the owner about 0.08 SOL.
//   pnpm season:metadata   writes the NFT metadata to public/cards/wf-token/meta. Commit and push it first.
//   pnpm season:setup      WALLET=path is the wallet that can upgrade the program (default: the Solana CLI wallet)
//                          DAYS=60 is how long packs can be opened. Set it again to move the end of a running season.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Connection, Keypair, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import cards from "../lib/game/rwa-catalog.json";
import { BASE_RPC, sendBase } from "../lib/rollup/match";
import { explain } from "../lib/rollup/program";
import { SEASON, decodeSeason, mintCard, setSeasonWindow, startSeason } from "../lib/rollup/season";

const RAW = "https://raw.githubusercontent.com/AqilJaafree/cardsdotgg";
const DIR = "cards/wf-token/meta";
const label = (c: (typeof cards)[number]) => `${c.name} ${c.set} ${String(c.number).padStart(3, "0")}`;
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();

function metadata() {
  // Links name a commit, so a card's picture cannot change later.
  const image = (src: string) => `${RAW}/${git("log", "-1", "--format=%H", "--", "public/cards/wf-token/wf.jpg")}/app/public${encodeURI(src)}`;
  const out = new URL(`../public/${DIR}/`, import.meta.url);
  mkdirSync(out, { recursive: true });
  const write = (name: string, value: object) => writeFileSync(new URL(name, out), JSON.stringify(value, null, 2) + "\n");
  write("collection.json", { name: "Cardsdotgg White Flare", description: "23 real cards, one of each, held by Cardsdotgg. Devnet test tokens.", image: image("/cards/wf-token/wf.jpg") });
  for (const c of cards) write(`${c.id}.json`, {
    name: label(c),
    description: "One physical card held by Cardsdotgg. This is its only token on Solana. Devnet test token.",
    image: image(c.src),
    attributes: [{ trait_type: "Set", value: c.set }, { trait_type: "Number", value: String(c.number).padStart(3, "0") }, { trait_type: "Rarity", value: c.rarity }, { trait_type: "Copies", value: "1" }],
  });
  console.log(`Wrote ${cards.length + 1} files to public/${DIR}`);
}

async function setup() {
  const base = new Connection(BASE_RPC, "confirmed");
  if ((await base.getGenesisHash()) !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") throw new Error("This script only runs on devnet.");
  const path = process.env.WALLET ?? execFileSync("solana", ["config", "get", "keypair"], { encoding: "utf8" }).split(":").pop()!.trim();
  const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")))), me = owner.publicKey;
  const send = (...ixs: TransactionInstruction[]) => sendBase(base, me, ixs, async (tx: Transaction) => { tx.partialSign(owner); return tx; });
  const from = process.env.METADATA_URL ?? `${RAW}/${git("log", "-1", "--format=%H", "--", `public/${DIR}`)}/app/public/${DIR}`;
  console.log(`Owner ${me.toBase58()}\nMetadata ${from}`);

  // An NFT keeps its link for good, so check every one before minting.
  await Promise.all(["collection", ...cards.map((c) => c.id)].map(async (f) => {
    const image = await fetch(`${from}/${f}.json`).then((r) => r.json()).then((m) => fetch(m.image)).catch(() => undefined);
    if (!image?.ok) throw new Error(`${f}.json or its picture is not online yet. Push it first.`);
  }));

  const before = await base.getBalance(me);
  const read = async () => { const a = await base.getAccountInfo(SEASON); return a && decodeSeason(a.data); };
  const now = Math.floor(Date.now() / 1000), end = now + Number(process.env.DAYS ?? 60) * 86_400;
  const season = await read();
  if (!season) await send(startSeason(me, now, end, "Cardsdotgg White Flare", `${from}/collection.json`));
  else if (process.env.DAYS) await send(setSeasonWindow(me, season.start, end));
  const missing = cards.filter((c) => !season?.minted.includes(c.id));
  for (let i = 0; i < missing.length; i += 3) {
    const some = missing.slice(i, i + 3);
    await send(...some.map((c) => mintCard(me, c.id, label(c), `${from}/${c.id}.json`)));
    console.log(`Minted ${some.map(label).join(", ")}`);
  }
  const done = (await read())!;
  console.log(`${done.minted.length} cards minted, ${done.pulled.length} pulled. Packs open until ${new Date(done.end * 1000).toISOString()}. Spent ${(before - await base.getBalance(me)) / 1e9} SOL.`);
}

if (process.argv[2] === "metadata") metadata();
else setup().catch((e) => { console.error(explain(e)); process.exit(1); });
