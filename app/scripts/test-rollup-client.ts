// Checks the hand-written client (lib/rollup/program.ts) against the program's generated IDL, so the two cannot drift.
// Needs a built program: `anchor build --ignore-keys` in solana/. Run: pnpm test:rollup-client
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Keypair, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import * as p from "../lib/rollup/program";

type Item = { name: string; discriminator: number[]; accounts: { name: string; signer?: boolean; writable?: boolean; address?: string }[] };
const idl = JSON.parse(readFileSync(new URL("../../solana/target/idl/duel.json", import.meta.url), "utf8")) as { address: string; instructions: Item[]; accounts: Item[] };
const [a, b, s] = [Keypair.generate(), Keypair.generate(), Keypair.generate()].map((k) => k.publicKey);
const duel = p.duelAddress(a, s);
const [create, delegate] = p.openDuel(a, s, 1, b);
const built: Record<string, TransactionInstruction> = {
  create_duel: create, delegate_duel: delegate, join_duel: p.joinDuel(b, duel, s, 2), ping: p.ping(s, duel), play_turn: p.playTurn(s, duel, [[0, 0], [1, 0]]), retry_roll: p.retryRoll(s, duel),
  forfeit: p.forfeit(s, duel), claim_timeout: p.claimTimeout(s, duel), cancel_duel: p.cancelDuel(s, duel), finish_duel: p.finishDuel(s, duel), settle: p.settleDuel(duel, a, b),
};

test("every instruction matches the IDL: id, discriminator, account order and flags", () => {
  assert.equal(p.PROGRAM_ID.toBase58(), idl.address);
  const expected = idl.instructions.filter((i) => !["process_undelegation", "resolve_turn"].includes(i.name));
  assert.deepEqual(expected.map((i) => i.name).sort(), Object.keys(built).sort());
  for (const i of expected) {
    const ix = built[i.name];
    assert.deepEqual([...ix.data.subarray(0, 8)], i.discriminator, i.name);
    assert.deepEqual(ix.keys.map((k) => [k.isSigner, k.isWritable]), i.accounts.map((x) => [!!x.signer, !!x.writable]), i.name);
    i.accounts.forEach((x, n) => { if (x.address) assert.equal(ix.keys[n].pubkey.toBase58(), x.address, `${i.name}.${x.name}`); });
  }
  for (const x of idl.accounts) assert.deepEqual(p.DISCRIMINATORS[x.name], x.discriminator, x.name);
});

test("a turn is encoded as the program reads it", () => {
  assert.deepEqual([...built.play_turn.data.subarray(8)], [2, 0, 0, 0, 0, 0, 1, 0]);
});

test("opening a match, even with a leftover settlement, fits one transaction", () => {
  const tx = new Transaction({ feePayer: a, blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 1 }).add(p.settleDuel(p.duelAddress(a, b), a, b), create, delegate);
  assert.ok(tx.serialize({ verifySignatures: false, requireAllSignatures: false }).length <= 1232);
});

test("errors read as plain sentences", () => {
  assert.match(p.explain(new Error("custom program error: 0x1771")), /your turn/);
  assert.match(p.explain(new Error('{"InstructionError":[0,{"Custom":6013}]}')), /Energy/);
  assert.match(p.explain(new Error("User rejected the request.")), /nothing was sent/);
});
