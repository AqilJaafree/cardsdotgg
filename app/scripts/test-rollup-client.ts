// Checks the hand-written client (lib/rollup/program.ts, season.ts and vault.ts) against the program's generated IDL, so the two cannot drift.
// Needs a built program: `anchor build --ignore-keys` in solana/. Run: pnpm test:rollup-client
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Keypair, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import * as p from "../lib/rollup/program";
import * as w from "../lib/rollup/season";
import { POOLS, readPool } from "../lib/rollup/meteora";
import * as bets from "../lib/rollup/bets";
import * as v from "../lib/rollup/vault";

type Item = { name: string; discriminator: number[]; accounts: { name: string; signer?: boolean; writable?: boolean; address?: string }[] };
const idl = JSON.parse(readFileSync(new URL("../../solana/target/idl/duel.json", import.meta.url), "utf8")) as { address: string; instructions: Item[]; accounts: Item[] };
const [a, b, s] = [Keypair.generate(), Keypair.generate(), Keypair.generate()].map((k) => k.publicKey);
const duel = p.duelAddress(a, s);
const [create, delegate] = p.openDuel(a, s, 1, b);
const built: Record<string, TransactionInstruction> = {
  create_duel: create, delegate_duel: delegate, join_duel: p.joinDuel(b, duel, s, 2), ping: p.ping(s, duel), play_turn: p.playTurn(s, duel, [[0, 0], [1, 0]]), retry_roll: p.retryRoll(s, duel),
  earn_ticket: p.earnTicket(a), save_deck: p.saveDeck(a, 1, [8, 9, 10, 11, 12, 13, 14, 15], Array(8).fill(0)), open_pack: p.openPack(a), retry_pack: p.retryPack(a),
  forfeit: p.forfeit(s, duel), claim_timeout: p.claimTimeout(s, duel), cancel_duel: p.cancelDuel(s, duel), finish_duel: p.finishDuel(s, duel), settle: p.settleDuel(duel, { host: a, guest: b, hostSlot: 1, guestSlot: 2 }),
  host_bet: p.openDuel(a, s, 1, b, { betSlot: 3 })[1], guest_bet: p.guestBet(b, duel, 3), release_bet: v.releaseBet(a, 3, duel), seed_bet: v.seedBet(a, b, 3, 5n),
  start_season: w.startSeason(a, 1, 2, "Name", "uri"), set_season_window: w.setSeasonWindow(a, 1, 2), mint_card: w.mintCard(a, 7, "Name", "uri"), play_claw: w.playClaw(a, true),
  open_season_pack: w.openSeasonPack(a), retry_season_pack: w.retrySeasonPack(a), collect_card: w.collectCard(a, 7), redeem_card: w.redeemCard(a, 7),
  open_vault: v.openVault(a, b, [172, 3451, 5000]), fund_reserve: v.fundReserve(a, 5n), set_keeper: v.setKeeper(a, b), set_rates: v.setRates(a, [1, 2, 3]),
  claim_coins: v.claimCoins(a), open_yield_deck: v.openYieldDeck(a, 3, 2, 10_000_000n), collect_yield: v.collectYield(a, 3), cash_out: v.cashOut(a, 3),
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

test("yield deck instructions and accounts are read as the program writes them", () => {
  const u64 = (n: bigint) => { const x = Buffer.alloc(8); x.writeBigUInt64LE(n); return x; };
  const u128 = (n: bigint) => Buffer.concat([u64(n & (1n << 64n) - 1n), u64(n >> 64n)]);
  assert.deepEqual([...built.open_yield_deck.data.subarray(8)], [3, 2, 0x80, 0x96, 0x98, 0, 0, 0, 0, 0]);
  assert.deepEqual([...built.set_rates.data.subarray(8)], [1, 0, 2, 0, 3, 0, 0]);
  const big = (1n << 64n) + 5n, info = (data: Buffer) => ({ data, executable: false, lamports: 1, owner: p.PROGRAM_ID });
  const vault = Buffer.concat([Buffer.from(p.DISCRIMINATORS.Vault), a.toBuffer(), b.toBuffer(), Buffer.from([172, 0, 0x7b, 0x0d, 0x88, 0x13]), u128(1n), u128(2n), u128(big), u64(1000n), u64(10n ** 12n), u64(77n)]);
  const deck = Buffer.concat([Buffer.from(p.DISCRIMINATORS.YieldDeck), a.toBuffer(), Buffer.from([1, 2]), u64(100_000_000n), u64(900n), u128(big), u64(4n)]);
  assert.deepEqual([vault.length, deck.length], [150, 82]);
  const bet = Buffer.concat([Buffer.from(p.DISCRIMINATORS.Bet), a.toBuffer(), Buffer.from([1]), u64(50_000n), u64(100_000n), duel.toBuffer(), u64(700n)]);
  assert.equal(bet.length, 97);
  const token = Buffer.alloc(165); token.writeBigUInt64LE(9n, 64);
  const s = v.readCoins([info(vault), info(Buffer.concat([Buffer.from(p.DISCRIMINATORS.Claim), u64(500n)])), info(token), null, info(deck), null, null, null, null, info(bet), null, null, null]);
  assert.deepEqual(s.vault, { authority: a, keeper: b, rates: [172, 3451, 5000], cumulative: [1n, 2n, big], updatedAt: 1000, reserve: 10n ** 12n, principal: 77n });
  assert.deepEqual(s.decks, [{ slot: 1, tier: 2, principal: 100_000_000n, openedAt: 900, lastCumulative: big, collected: 4n, bet: { balance: 50_000n, stake: 100_000n, duel, at: 700 } }]);
  assert.deepEqual([s.balance, s.nextClaimAt, s.freeSlot], [9n, 500 + v.CLAIM_SECS, 0]);
  assert.equal(v.rewards(s.vault!, s.decks[0], 1000 + 365 * 86_400), 50_000_000n); // 50% of 100 tUSD, as in the program's own test
  assert.equal(v.rewards(s.vault!, s.decks[0], 0), 0n);
  assert.deepEqual(v.readCoins(Array(13).fill(null)), { vault: null, nextClaimAt: 0, balance: 0n, decks: [], freeSlot: 0 });
});

test("a deck bets only when it has earned its stake and is not in a match", () => {
  const vault: v.Vault = { authority: a, keeper: a, rates: [0, 0, 5000], cumulative: [0n, 0n, 0n], updatedAt: 1000, reserve: 10n ** 12n, principal: 0n };
  const deck = (slot: number, more: Partial<v.YieldDeck> = {}): v.YieldDeck => ({ slot, tier: 2, principal: 100_000_000n, openedAt: 1000, lastCumulative: 0n, collected: 0n, ...more });
  const pick = (decks: v.YieldDeck[], now: number, tier = 2) => bets.deckToBet({ vault, nextClaimAt: 0, balance: 0n, decks }, tier, now)?.slot;
  const day = 86_400, at = 1000;
  assert.equal(pick([deck(0)], at + day / 2), undefined); // 0.07 of the 0.1 it needs
  assert.equal(pick([deck(0)], at + day), 0);
  assert.equal(pick([deck(0)], at + day, 1), undefined);
  assert.equal(pick([deck(0), deck(1, { principal: 500_000_000n })], at + day), 1); // the largest stake
  const bet = { balance: 0n, stake: 100_000n, duel, at };
  assert.equal(pick([deck(0, { bet })], at + day), undefined);
  assert.equal(pick([deck(0, { bet: { ...bet, stuck: true } })], at + 40), 0);
  assert.equal(bets.prize(500_000n), 475_000n);
  assert.equal(bets.unlock(a, deck(0, { bet: { ...bet, stuck: true } })).length, 1);
});

test("a Meteora pool's daily fees become a yearly rate, and a wrong or broken reply is refused", () => {
  const good = { address: POOLS[2].address, is_blacklisted: false, tvl: 1_000_000, fees: { "24h": 1000 }, token_x: { address: POOLS[2].mints[0] }, token_y: { address: POOLS[2].mints[1] } };
  assert.equal(readPool(POOLS[2], good).bps, 3650);
  assert.deepEqual([readPool(POOLS[2], { ...good, fees: { "24h": 9000 } })].map((r) => [r.rawBps, r.bps]), [[32850, 5000]]);
  for (const bad of [null, {}, { ...good, address: POOLS[0].address }, { ...good, token_y: { address: POOLS[0].mints[0] } }, { ...good, is_blacklisted: true }, { ...good, tvl: 10 }, { ...good, tvl: "1000000" }, { ...good, fees: {} }, { ...good, fees: { "24h": -1 } }]) assert.throws(() => readPool(POOLS[2], bad), /Meteora HYPE-SOL/);
});

test("opening a match, with a leftover settlement or a bet, fits one transaction", () => {
  const size = (...ixs: TransactionInstruction[]) => new Transaction({ feePayer: a, blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 1 }).add(...ixs).serialize({ verifySignatures: false, requireAllSignatures: false }).length;
  const settle = p.settleDuel(p.duelAddress(a, b), { host: a, guest: b, hostSlot: 1, guestSlot: 2 });
  const sizes = [size(settle, ...p.openDuel(a, s, 1, b, { rival: b, cards: true })), size(v.releaseBet(a, 3, p.duelAddress(a, b)), ...p.openDuel(a, s, 1, b, { rival: b, cards: true, betSlot: 3 }))];
  assert.ok(sizes.every((n) => n <= 1232), String(sizes));
});

test("errors read as plain sentences", () => {
  assert.match(p.explain(new Error("custom program error: 0x1771")), /your turn/);
  assert.match(p.explain(new Error('{"InstructionError":[0,{"Custom":6013}]}')), /Energy/);
  assert.match(p.explain(new Error("custom program error: 0x178c")), /Season Ticket/);
  assert.match(p.explain(new Error("User rejected the request.")), /nothing was sent/);
});
