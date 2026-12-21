// Deploys or upgrades the duel program on devnet. `solana program deploy` from 3.1.9 cannot read SBPF v3 files, and
// devnet accepts nothing older, so this sends the standard loader instructions itself. Devnet verifies the program.
// Run from solana/: node scripts/deploy.mjs     (uses the wallet of `solana config get`; WALLET=path overrides it)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction, sendAndConfirmTransaction } =
  createRequire(new URL("../../app/package.json", import.meta.url))("@solana/web3.js");

const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const load = (path) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
const file = (path) => new URL(`../${path}`, import.meta.url);
const connection = new Connection(process.env.SOLANA_RPC || "https://rpc.magicblock.app/devnet", "confirmed");
if ((await connection.getGenesisHash()) !== DEVNET) throw new Error("This script only deploys to devnet.");

const cliWallet = () => execFileSync("solana", ["config", "get", "keypair"], { encoding: "utf8" }).split(":").pop().trim();
const wallet = load(process.env.WALLET ?? cliWallet()), program = load(file(".keys/duel-program.json"));
console.log(`Paying and owning wallet: ${wallet.publicKey.toBase58()}`);
const elf = readFileSync(file("target/deploy/duel.so"));
if (elf.readUInt32LE(48) !== 3) throw new Error("Devnet needs SBPF v3. Build with: cargo build-sbf --tools-version v1.54 --arch v3");

const HEADER = 37, CHUNK = 960;
const buffer = Keypair.generate();
const [programData] = PublicKey.findProgramAddressSync([program.publicKey.toBuffer()], LOADER);
const existing = await connection.getAccountInfo(programData);
const owner = existing && new PublicKey(existing.data.subarray(13, 45));
if (owner && !owner.equals(wallet.publicKey)) throw new Error(`Only ${owner.toBase58()} can upgrade this program.`);
const key = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
const loader = (tag, keys, ...rest) => new TransactionInstruction({ programId: LOADER, keys, data: Buffer.concat([u32(tag), ...rest]) });
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

console.log(`${existing ? "Upgrading" : "Deploying"} ${program.publicKey.toBase58()} (${elf.length} bytes). Buffer: ${buffer.publicKey.toBase58()}`);
console.log(`If this stops halfway, get the SOL back with: solana program close ${buffer.publicKey.toBase58()} -u devnet`);
const space = HEADER + elf.length;
await sendAndConfirmTransaction(connection, new Transaction().add(
  SystemProgram.createAccount({ fromPubkey: wallet.publicKey, newAccountPubkey: buffer.publicKey, space, lamports: await connection.getMinimumBalanceForRentExemption(space), programId: LOADER }),
  loader(0, [key(buffer.publicKey, true), key(wallet.publicKey)]),
), [wallet, buffer]);

// Send every missing chunk, read the buffer back, and repeat until it matches the file.
for (let round = 1; ; round++) {
  const written = (await connection.getAccountInfo(buffer.publicKey))?.data.subarray(HEADER) ?? Buffer.alloc(0);
  const missing = [];
  for (let at = 0; at < elf.length; at += CHUNK) if (!elf.subarray(at, at + CHUNK).equals(written.subarray(at, at + CHUNK))) missing.push(at);
  console.log(`round ${round}: ${missing.length} parts left`);
  if (!missing.length) break;
  if (round > 12) throw new Error("The upload keeps losing parts.");
  const { blockhash } = await connection.getLatestBlockhash();
  for (let i = 0; i < missing.length; i += 20) {
    await Promise.all(missing.slice(i, i + 20).map((at) => {
      const part = elf.subarray(at, at + CHUNK);
      const tx = new Transaction({ feePayer: wallet.publicKey, recentBlockhash: blockhash }).add(loader(1, [key(buffer.publicKey, true), key(wallet.publicKey, false, true)], u32(at), u64(part.length), part));
      tx.sign(wallet);
      return connection.sendRawTransaction(tx.serialize(), { skipPreflight: true }).catch(() => {});
    }));
    await new Promise((r) => setTimeout(r, 250));
  }
  await new Promise((r) => setTimeout(r, 3000));
}

// Make room first if the new build is larger than the deployed one.
const extra = existing ? elf.length - (existing.data.length - 45) : 0;
if (extra > 0) {
  console.log(`Extending the program by ${extra} bytes`);
  await sendAndConfirmTransaction(connection, new Transaction().add(
    loader(6, [key(programData, true), key(program.publicKey, true), key(SystemProgram.programId), key(wallet.publicKey, true, true)], u32(extra)),
  ), [wallet]);
  // A program cannot be extended and upgraded in the same slot.
  const slot = await connection.getSlot();
  while ((await connection.getSlot()) <= slot + 1) await new Promise((r) => setTimeout(r, 400));
}

const sysvars = [key(SYSVAR_RENT_PUBKEY), key(SYSVAR_CLOCK_PUBKEY)];
const last = existing
  ? [loader(3, [key(programData, true), key(program.publicKey, true), key(buffer.publicKey, true), key(wallet.publicKey, true), ...sysvars, key(wallet.publicKey, false, true)])]
  : [
      SystemProgram.createAccount({ fromPubkey: wallet.publicKey, newAccountPubkey: program.publicKey, space: 36, lamports: await connection.getMinimumBalanceForRentExemption(36), programId: LOADER }),
      loader(2, [key(wallet.publicKey, true, true), key(programData, true), key(program.publicKey, true), key(buffer.publicKey, true), ...sysvars, key(SystemProgram.programId), key(wallet.publicKey, false, true)], u64(elf.length)),
    ];
console.log("Done:", await sendAndConfirmTransaction(connection, new Transaction().add(...last), existing ? [wallet] : [wallet, program]));
