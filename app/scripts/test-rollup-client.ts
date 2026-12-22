// Checks the hand-written client (lib/rollup/program.ts and season.ts) against the program's generated IDL, so the two cannot drift.
// Needs a built program: `anchor build --ignore-keys` in solana/. Run: pnpm test:rollup-client
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Keypair, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import * as p from "../lib/rollup/program";
import * as w from "../lib/rollup/season";

type Item = { name: string; discriminator: number[]; accounts: { name: string; signer?: boolean; writable?: boolean; address?: string }[] };
const idl = JSON.parse(readFileSync(new URL("../../solana/target/idl/duel.json", import.meta.url), "utf8")) as { address: string; instructions: Item[]; accounts: Item[] };
const [a, b, s] = [Keypair.generate(), Keypair.generate(), Keypair.generate()].map((k) => k.publicKey);
const duel = p.duelAddress(a, s);
const [create, delegate] = p.openDuel(a, s, 1, b);
const built: Record<string, TransactionInstruction> = {
  create_duel: create, delegate_duel: delegate, join_duel: p.joinDuel(b, duel, s, 2), ping: p.ping(s, duel), play_turn: p.playTurn(s, duel, [[0, 0], [1, 0]]), retry_roll: p.retryRoll(s, duel),
  earn_ticket: p.earnTicket(a), save_deck: p.saveDeck(a, 1, [8, 9, 10, 11, 12, 13, 14, 15], Array(8).fill(0)), open_pack: p.openPack(a), retry_pack: p.retryPack(a),
  forfeit: p.forfeit(s, duel), claim_timeout: p.claimTimeout(s, duel), cancel_duel: p.cancelDuel(s, duel), finish_duel: p.finishDuel(s, duel), settle: p.settleDuel(duel, a, b),
  start_season: w.startSeason(a, 1, 2, "Name", "uri"), set_season_window: w.setSeasonWindow(a, 1, 2), mint_card: w.mintCard(a, 7, "Name", "uri"), play_claw: w.playClaw(a, true),
  open_season_pack: w.openSeasonPack(a), retry_season_pack: w.retrySeasonPack(a), collect_card: w.collectCard(a, 7), redeem_card: w.redeemCard(a, 7),
};

test("every instruction matches the IDL: id, discriminator, account order and flags", () => {
  assert.equal(p.PROGRAM_ID.toBase58(), idl.address);
  const expected = idl.instructions.filter((i) => !["process_undelegation", "resolve_turn", "fill_pack", "fill_season_pack"].includes(i.name));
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

test("a custom deck and a rival are passed as the program reads them", () => {
  const [mine] = p.openDuel(a, s, 1, b, { rival: b, cards: true });
  assert.deepEqual([...mine.data.subarray(40)], [1, ...b.toBytes()]);
  assert.ok(mine.keys[4].pubkey.equals(p.playerAddress(a)) && create.keys[4].pubkey.equals(p.PROGRAM_ID));
  assert.ok(p.joinDuel(b, duel, s, 2, true).keys[2].pubkey.equals(p.playerAddress(b)));
  assert.deepEqual([...built.save_deck.data.subarray(8)], [1, 8, 9, 10, 11, 12, 13, 14, 15, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test("a card account decodes field by field", () => {
  const u32 = (n: number) => { const x = Buffer.alloc(4); x.writeUInt32LE(n); return x; };
  const i64 = (n: number) => { const x = Buffer.alloc(8); x.writeBigInt64LE(BigInt(n)); return x; };
  const pics = Buffer.alloc(16); pics[0] = 1 << 7; pics[12] = 1 << 6; // pictures 7 and 102
  const deck = [16, 1, 2, 3, 4, 5, 6, 7], art = [102, 7, 0, 0, 0, 0, 0, 0];
  const data = Buffer.concat([Buffer.from(p.DISCRIMINATORS.Player), a.toBuffer(), u32((1 << 16) | 1), pics, u32(3), Buffer.from([50, 60, 25, 30, 7, 16]), u32(2), u32(20000), Buffer.from([1, 1]), i64(1234567), u32(9), Buffer.from([...deck, ...art]), Buffer.alloc(32)]);
  assert.deepEqual(p.decodePlayer(data), { creatures: [0, 16], pictures: [7, 102], opened: 3, lastPack: { pictures: [50, 60, 25, 30, 7], creature: 16 }, tickets: 2, freeDay: 20000, freeToday: 1, opening: true, openingSince: 1234567, decks: [{ cards: deck, art }, undefined, undefined] });
});

test("season instructions and accounts are read as the program writes them", () => {
  const u32 = (n: number) => { const x = Buffer.alloc(4); x.writeUInt32LE(n); return x; };
  const i64 = (n: number) => { const x = Buffer.alloc(8); x.writeBigInt64LE(BigInt(n)); return x; };
  assert.deepEqual([...built.mint_card.data.subarray(8)], [7, 4, 0, 0, 0, ...Buffer.from("Name"), 3, 0, 0, 0, ...Buffer.from("uri")]);
  const season = Buffer.concat([Buffer.from(p.DISCRIMINATORS.Season), a.toBuffer(), i64(5), i64(9), u32(0b10111), u32(0b110), u32(0b10)]);
  assert.equal(season.length, 68);
  const pass = (card: number) => Buffer.concat([Buffer.from(p.DISCRIMINATORS.Pass), a.toBuffer(), u32(2), u32(1), u32(20000), Buffer.from([1, 1, 1]), i64(77), u32(3), Buffer.from([card])]);
  assert.equal(pass(4).length, 68);
  assert.deepEqual(w.decodePass(pass(4)), { won: 2, lost: 1, day: 20000, today: 1, opening: true, openingSince: 77, card: 4 });
  assert.equal(w.decodePass(pass(255)).card, undefined);
  const info = (data: Buffer) => ({ data, executable: false, lamports: 1, owner: w.CORE });
  const asset = (owner: typeof a) => info(Buffer.concat([Buffer.from([1]), owner.toBuffer(), Buffer.alloc(40)]));
  // 0 is in the packs, 1 was redeemed (Core leaves one byte), 2 belongs to b.
  const s = w.readSeason([info(season), null, asset(w.SEASON), info(Buffer.from([0])), asset(b)]);
  assert.deepEqual(s.season, { start: 5, end: 9, minted: [0, 1, 2, 4], pulled: [1, 2], redeemed: [1] });
  assert.deepEqual(s.tokens.slice(0, 3).map((t) => [t.owner, t.redeemed]), [[null, false], [null, true], [b.toBase58(), false]]);
  assert.equal(s.tokens.length, 23);
});

test("opening a match, even with a leftover settlement, fits one transaction", () => {
  const tx = new Transaction({ feePayer: a, blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 1 }).add(p.settleDuel(p.duelAddress(a, b), a, b), ...p.openDuel(a, s, 1, b, { rival: b, cards: true }));
  assert.ok(tx.serialize({ verifySignatures: false, requireAllSignatures: false }).length <= 1232);
});

test("errors read as plain sentences", () => {
  assert.match(p.explain(new Error("custom program error: 0x1771")), /your turn/);
  assert.match(p.explain(new Error('{"InstructionError":[0,{"Custom":6013}]}')), /Energy/);
  assert.match(p.explain(new Error("custom program error: 0x178c")), /Season Ticket/);
  assert.match(p.explain(new Error("User rejected the request.")), /nothing was sent/);
});
