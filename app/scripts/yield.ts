// The yield decks' keeper: reads Meteora pools on Solana mainnet and writes their rates to the vault on devnet.
//   pnpm yield:dry      only read and print the rates
//   pnpm yield:rates    write them. Each run moves a rate by at most 2 points. FORCE=1 (owner only) sets them outright
//   pnpm yield:setup    once: create tUSD and the vault, set the first rates, and fill the reserve that pays rewards
//                       KEEPER=address lets another wallet update the rates. RESERVE=1000000 is in tUSD
//   pnpm yield:seed <player> <deck number> <tUSD>   owner: give a deck coins to bet with before it has earned enough
// WALLET=path is the wallet that signs (default: the Solana CLI wallet). Safe to run again: setup only does what is missing.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import { TIERS } from "../lib/contracts";
import { BASE_RPC, sendBase } from "../lib/rollup/match";
import { readPools } from "../lib/rollup/meteora";
import { explain } from "../lib/rollup/program";
import { COIN, VAULT, decodeVault, fundReserve, openVault, seedBet, setKeeper, setRates } from "../lib/rollup/vault";

const percent = (bps: number) => `${(bps / 100).toFixed(2)}%`;

async function main(command: string) {
  const pools = command === "seed" ? [] : await readPools();
  pools.forEach((r, i) => console.log(`${TIERS[i]}: ${percent(r.bps)} a year${r.rawBps > r.bps ? ` (capped from ${percent(r.rawBps)})` : ""}, Meteora ${r.pool.name}, TVL $${Math.round(r.tvl)}, 24h fees $${Math.round(r.fees24h)}`));
  if (command === "dry") return;

  const base = new Connection(BASE_RPC, "confirmed");
  if ((await base.getGenesisHash()) !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") throw new Error("This script only writes to devnet.");
  const path = process.env.WALLET ?? execFileSync("solana", ["config", "get", "keypair"], { encoding: "utf8" }).split(":").pop()!.trim();
  const wallet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")))), me = wallet.publicKey;
  const send = (...ixs: TransactionInstruction[]) => sendBase(base, me, ixs, async (tx: Transaction) => { tx.partialSign(wallet); return tx; });
  const read = async () => { const a = await base.getAccountInfo(VAULT); return a && decodeVault(a.data); };
  const rates = pools.map((p) => p.bps), vault = await read();

  if (command === "seed") {
    const [player, deck, amount] = process.argv.slice(3), units = BigInt(Math.round(Number(amount) * 1e6));
    if (!player || !(Number(deck) >= 1) || units <= 0n) throw new Error("Usage: pnpm yield:seed <player address> <deck number, from 1> <tUSD>");
    await send(seedBet(me, new PublicKey(player), Number(deck) - 1, units));
    console.log(`Gave ${amount} tUSD from the reserve to deck #${deck} of ${player}.`);
    return;
  }
  if (command === "setup") {
    const keeper = process.env.KEEPER ? new PublicKey(process.env.KEEPER) : undefined;
    if (!vault) await send(openVault(me, keeper ?? me, rates));
    else if (keeper && !keeper.equals(vault.keeper)) await send(setKeeper(me, keeper));
    // Tops the reserve up to the target, so running this twice does not mint twice.
    const missing = BigInt(process.env.RESERVE ?? 1_000_000) * 1_000_000n - (vault?.reserve ?? 0n);
    if (missing > 0n) await send(fundReserve(me, missing));
  } else {
    if (!vault) throw new Error("The vault is not open yet. Run pnpm yield:setup first.");
    await send(setRates(me, rates, process.env.FORCE === "1"));
  }
  const now = (await read())!;
  console.log(`On devnet: ${now.rates.map((r, i) => `${TIERS[i]} ${percent(r)}`).join(", ")}. Reserve ${Number(now.reserve) / 1e6} tUSD, deposits ${Number(now.principal) / 1e6} tUSD.\nVault ${VAULT.toBase58()}, tUSD ${COIN.toBase58()}, keeper ${now.keeper.toBase58()}`);
}

main(process.argv[2]).catch((e) => { console.error(explain(e)); process.exit(1); });
