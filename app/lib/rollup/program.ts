// The duel program (solana/programs/duel): addresses, instructions and account decoding.
// Written by hand instead of loading Anchor and the IDL, which keeps a large library out of the page.
// scripts/test-rollup-client.ts checks it against the program's generated IDL.
import { PublicKey, SYSVAR_SLOT_HASHES_PUBKEY, SystemProgram, TransactionInstruction, type AccountMeta } from "@solana/web3.js";
import type { DuelCard, DuelJson, DuelLog, DuelSide, Move } from "@/lib/game/duel";

export const PROGRAM_ID = new PublicKey("GUJmyKc6RBEq9MKg4qh4QTxyJWXCAaVmEYJkqFcvoJvs");
export const DELEGATION_PROGRAM_ID = new PublicKey("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
const VRF_PROGRAM_ID = new PublicKey("Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz");
// Overridden only for a local rollup, with a program built with `--features localnet`.
const VRF_QUEUE = new PublicKey(process.env.NEXT_PUBLIC_VRF_QUEUE || "5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
const MAGIC_PROGRAM_ID = new PublicKey("Magic11111111111111111111111111111111111111");
const MAGIC_CONTEXT_ID = new PublicKey("MagicContext1111111111111111111111111111111");

const PACK_QUEUE = new PublicKey(process.env.NEXT_PUBLIC_PACK_QUEUE || "Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh");

/** Size of a `Duel` account. Lobbies left over from an older version of the program have another size and are skipped. */
export const DUEL_SIZE = 1521;
export const TURN_SECS = 60, LOBBY_SECS = 30, RETRY_SECS = 15, ORACLE_SECS = 180;
export const Status = { open: 0, playing: 1, finished: 2, cancelled: 3 } as const;

export const pda = (seeds: (string | PublicKey | number)[], program = PROGRAM_ID) =>
  PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : typeof s === "number" ? Buffer.from([s]) : s.toBuffer())), program)[0];
export const duelAddress = (host: PublicKey, session: PublicKey) => pda(["duel", host, session]);
export const profileAddress = (player: PublicKey) => pda(["profile", player]);
export const playerAddress = (player: PublicKey) => pda(["player", player]);
/** The battle wallet of a player's yield deck. */
export const betAddress = (player: PublicKey, slot: number) => pda(["bet", player, slot]);
export const VAULT = pda(["vault"]);
const TREASURY = pda(["treasury"]);
const VRF_IDENTITY = pda(["identity"]);

/** First 8 bytes of sha256("global:<instruction>") and sha256("account:<Account>"). */
export const DISCRIMINATORS = {
  cancel_duel: [83, 124, 224, 237, 235, 44, 38, 57],
  claim_timeout: [130, 234, 45, 53, 120, 90, 86, 178],
  create_duel: [49, 28, 93, 11, 75, 242, 69, 165],
  delegate_duel: [126, 33, 7, 30, 154, 115, 199, 100],
  earn_ticket: [45, 155, 206, 58, 22, 163, 201, 240],
  finish_duel: [181, 31, 60, 158, 38, 75, 188, 200],
  forfeit: [80, 154, 237, 158, 244, 198, 154, 9],
  join_duel: [7, 247, 76, 103, 101, 139, 254, 61],
  open_pack: [75, 203, 144, 65, 63, 253, 103, 85],
  ping: [173, 0, 94, 236, 73, 133, 225, 153],
  play_turn: [116, 200, 44, 67, 23, 228, 209, 99],
  retry_pack: [55, 140, 230, 5, 137, 5, 152, 113],
  retry_roll: [57, 206, 183, 220, 79, 56, 227, 191],
  save_deck: [60, 123, 78, 73, 68, 233, 192, 56],
  settle: [175, 42, 185, 87, 144, 131, 102, 212],
  start_season: [152, 173, 197, 144, 221, 79, 236, 62],
  set_season_window: [183, 103, 246, 53, 82, 56, 119, 24],
  mint_card: [58, 198, 225, 36, 193, 210, 202, 108],
  play_claw: [204, 76, 166, 182, 228, 212, 248, 25],
  open_season_pack: [170, 130, 170, 33, 76, 111, 36, 88],
  retry_season_pack: [25, 83, 12, 234, 54, 126, 60, 190],
  collect_card: [185, 212, 169, 67, 110, 82, 76, 201],
  redeem_card: [131, 111, 251, 88, 180, 136, 12, 25],
  open_vault: [181, 248, 228, 67, 6, 175, 37, 167],
  fund_reserve: [17, 82, 71, 222, 117, 210, 58, 12],
  set_keeper: [102, 94, 23, 78, 157, 222, 243, 214],
  set_rates: [53, 124, 188, 253, 56, 211, 29, 2],
  claim_coins: [1, 117, 171, 176, 95, 112, 242, 190],
  open_yield_deck: [145, 118, 125, 215, 218, 62, 65, 181],
  collect_yield: [167, 192, 142, 13, 25, 97, 42, 162],
  cash_out: [1, 110, 57, 58, 159, 157, 243, 192],
  host_bet: [10, 122, 29, 243, 91, 52, 161, 139],
  guest_bet: [203, 136, 26, 51, 185, 181, 15, 84],
  release_bet: [96, 58, 91, 157, 219, 116, 216, 26],
  seed_bet: [30, 8, 216, 162, 117, 17, 182, 0],
  Duel: [126, 229, 210, 60, 177, 135, 124, 224],
  Player: [205, 222, 112, 7, 165, 155, 206, 218],
  Profile: [184, 101, 165, 188, 95, 63, 127, 188],
  Season: [76, 67, 93, 156, 180, 157, 248, 47],
  Pass: [40, 247, 140, 113, 56, 14, 57, 44],
  Redemption: [112, 75, 232, 189, 22, 114, 156, 203],
  Vault: [211, 8, 232, 43, 2, 152, 117, 119],
  YieldDeck: [189, 96, 79, 224, 194, 61, 164, 11],
  Bet: [147, 23, 35, 59, 15, 75, 155, 32],
  Claim: [155, 70, 22, 176, 123, 215, 246, 102],
} as Record<string, number[]>;

export const signer = (pubkey: PublicKey, isWritable = false): AccountMeta => ({ pubkey, isSigner: true, isWritable });
export const writable = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
export const readonly = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
export const build = (name: string, keys: AccountMeta[], ...data: (Uint8Array | number[])[]) =>
  new TransactionInstruction({ programId: PROGRAM_ID, keys, data: Buffer.concat([DISCRIMINATORS[name], ...data].map((d) => Buffer.from(d))) });

/** The player's cards, or the program's own address, which is how Anchor marks an optional account as left out. */
const cardsOf = (player: PublicKey, use: boolean) => readonly(use ? playerAddress(player) : PROGRAM_ID);

const placeBet = (name: "host_bet" | "guest_bet", player: PublicKey, duel: PublicKey, slot: number) =>
  build(name, [signer(player, true), name === "host_bet" ? writable(duel) : readonly(duel), writable(pda(["yield", player, slot])), writable(betAddress(player, slot)), writable(VAULT), readonly(SystemProgram.programId)], [slot]);
/** Solana: stake a yield deck on a lobby, just before joining it. */
export const guestBet = (guest: PublicKey, duel: PublicKey, slot: number) => placeBet("guest_bet", guest, duel, slot);

/** `rival`: the only player who may join. `cards`: the player has a card account, so their saved deck is used. */
export type MatchOptions = { rival?: PublicKey; cards?: boolean; /** The yield deck to stake. */ betSlot?: number };
/** Solana: open a lobby and hand it to a rollup. One transaction, signed by the host's wallet. */
export function openDuel(host: PublicKey, session: PublicKey, deck: number, validator: PublicKey, { rival = PublicKey.default, cards = false, betSlot }: MatchOptions = {}): TransactionInstruction[] {
  const duel = duelAddress(host, session);
  return [
    build("create_duel", [signer(host, true), writable(duel), writable(profileAddress(host)), writable(TREASURY), cardsOf(host, cards), readonly(SystemProgram.programId)], session.toBytes(), [deck], rival.toBytes()),
    ...(betSlot === undefined ? [] : [placeBet("host_bet", host, duel, betSlot)]),
    build("delegate_duel", [
      signer(host, true),
      writable(pda(["buffer", duel])),
      writable(pda(["delegation", duel], DELEGATION_PROGRAM_ID)),
      writable(pda(["delegation-metadata", duel], DELEGATION_PROGRAM_ID)),
      writable(duel),
      readonly(validator),
      readonly(PROGRAM_ID),
      readonly(DELEGATION_PROGRAM_ID),
      readonly(SystemProgram.programId),
    ], session.toBytes()),
  ];
}

const play = (name: string, player: PublicKey, duel: PublicKey, ...data: (Uint8Array | number[])[]) => build(name, [signer(player), writable(duel)], ...data);
export const joinDuel = (guest: PublicKey, duel: PublicKey, session: PublicKey, deck: number, cards = false, betSlot?: number) =>
  build("join_duel", [signer(guest), writable(duel), cardsOf(guest, cards), readonly(betSlot === undefined ? PROGRAM_ID : betAddress(guest, betSlot))], session.toBytes(), [deck]);
export const ping = (player: PublicKey, duel: PublicKey) => play("ping", player, duel);
export const forfeit = (player: PublicKey, duel: PublicKey) => play("forfeit", player, duel);
export const claimTimeout = (player: PublicKey, duel: PublicKey) => play("claim_timeout", player, duel);
export const cancelDuel = (player: PublicKey, duel: PublicKey) => play("cancel_duel", player, duel);

const turnKeys = (player: PublicKey, duel: PublicKey) =>
  [signer(player, true), writable(duel), writable(VRF_QUEUE), readonly(VRF_IDENTITY), readonly(VRF_PROGRAM_ID), readonly(SYSVAR_SLOT_HASHES_PUBKEY), readonly(SystemProgram.programId)];
export const playTurn = (player: PublicKey, duel: PublicKey, moves: Move[]) => build("play_turn", turnKeys(player, duel), [moves.length, 0, 0, 0], moves.flat());
export const retryRoll = (player: PublicKey, duel: PublicKey) => build("retry_roll", turnKeys(player, duel));

/** Rollup: send a finished duel back to Solana, where it settles itself. */
export const finishDuel = (payer: PublicKey, duel: PublicKey) =>
  build("finish_duel", [signer(payer, true), writable(duel), readonly(PROGRAM_ID), readonly(MAGIC_PROGRAM_ID), writable(MAGIC_CONTEXT_ID)]);
/** Solana: settle a duel whose automatic settlement did not run. Any wallet may send it. */
export const settleDuel = (duel: PublicKey, { host, guest, hostSlot, guestSlot }: Pick<RollupDuel, "host" | "guest" | "hostSlot" | "guestSlot">) =>
  build("settle", [writable(duel), writable(host), writable(profileAddress(host)), writable(profileAddress(guest)), writable(TREASURY), readonly(SystemProgram.programId), writable(betAddress(host, hostSlot)), writable(betAddress(guest, guestSlot)), writable(VAULT)]);

const cardKeys = (player: PublicKey) => [signer(player, true), writable(playerAddress(player)), readonly(SystemProgram.programId)];
/** Solana: claim the Pack Ticket of a free arcade play. */
export const earnTicket = (player: PublicKey) => build("earn_ticket", cardKeys(player));
/** Solana: save the 8 cards, and the picture on each, of one deck type. */
export const saveDeck = (player: PublicKey, deck: number, cards: number[], art: number[]) => build("save_deck", cardKeys(player), [deck], cards, art);

/** What an instruction needs, last, to ask for a random number on Solana. */
export const randomKeys = () => [writable(PACK_QUEUE), readonly(VRF_IDENTITY), readonly(VRF_PROGRAM_ID), readonly(SYSVAR_SLOT_HASHES_PUBKEY), readonly(SystemProgram.programId)];
const packKeys = (player: PublicKey) => [signer(player, true), writable(playerAddress(player)), ...randomKeys()];
/** Solana: open a pack with a Pack Ticket. It is filled a moment later, when its random number arrives. */
export const openPack = (player: PublicKey) => build("open_pack", packKeys(player));
export const retryPack = (player: PublicKey) => build("retry_pack", packKeys(player));

export class Reader {
  private at = 8;
  private view: DataView;
  constructor(private data: Uint8Array) { this.view = new DataView(data.buffer, data.byteOffset, data.byteLength); }
  u8 = () => this.data[this.at++];
  bool = () => this.u8() === 1;
  u16 = () => { const v = this.view.getUint16(this.at, true); this.at += 2; return v; };
  u32 = () => { const v = this.view.getUint32(this.at, true); this.at += 4; return v; };
  i64 = () => { const v = Number(this.view.getBigInt64(this.at, true)); this.at += 8; return v; };
  u64 = () => { const v = this.view.getBigUint64(this.at, true); this.at += 8; return v; };
  u128 = () => { const low = this.u64(); return low + (this.u64() << 64n); };
  bits = (bytes: number) => { const on: number[] = []; for (let i = 0; i < bytes; i++) { const b = this.u8(); for (let k = 0; k < 8; k++) if (b >> k & 1) on.push(i * 8 + k); } return on; };
  bytes = (n: number) => Array.from({ length: n }, this.u8);
  key = () => { const v = new PublicKey(this.data.subarray(this.at, this.at + 32)); this.at += 32; return v; };
  list = <T>(item: () => T): T[] => Array.from({ length: this.u32() }, item);
}
export const isAccount = (data: Uint8Array, name: string) => DISCRIMINATORS[name].every((b, i) => data[i] === b);

export type RollupDuel = {
  status: number;
  /** An attack is locked in and its random number has not arrived yet. */
  pending: boolean;
  pendingSince: number;
  host: PublicKey; hostSession: PublicKey; guest: PublicKey; guestSession: PublicKey;
  /** Both players bet, so the winner takes the other stake. */
  bet: boolean;
  hostSlot: number; guestSlot: number; hostStake: bigint; guestStake: bigint;
  game: DuelJson;
};

export function decodeDuel(data: Uint8Array): RollupDuel {
  if (!isAccount(data, "Duel")) throw new Error("not a duel account");
  const r = new Reader(data);
  const status = r.u8(), pending = r.u8() !== 0;
  r.u32(); // nonce
  const pendingSince = r.i64(), lastMoveAt = r.i64();
  const host = r.key(), hostSession = r.key(), guest = r.key(), guestSession = r.key();
  r.i64(); // deposit
  const bet = r.bool(), hostSlot = r.u8(), guestSlot = r.u8(), hostStake = r.u64(), guestStake = r.u64();
  r.i64(); // when the host's stake was locked
  const winner = r.u8(), mover = r.u8(), turn = r.u16();
  const card = (): DuelCard => ({ id: r.u8(), hp: r.u16(), max_hp: r.u16(), energy: r.u8(), atk_bonus: r.u8(), crit_bonus: r.u16(), widen: r.u8(), halved: r.bool(), used: r.bool(), shield_cd: r.u8() });
  const side = (): DuelSide => {
    const deck = r.u8(), lineup = r.bytes(8), art = r.bytes(8), points = r.u8(), faints = r.u8(), turns = r.u8();
    return { active: card(), bench: r.list(card), hand: r.list(r.u8), points, faints, turns, lineup, art, tier: deck };
  };
  const sides: [DuelSide, DuelSide] = [side(), side()];
  const log = r.list((): DuelLog => {
    const f = r.u8();
    return { action: f & 3, side: (f >> 2) & 1, crit: !!(f & 8), dodged: !!(f & 16), ko: !!(f & 32), arg: r.u8(), card: r.u8(), target: r.u8(), damage: r.u16() };
  });
  return { status, pending, pendingSince, host, hostSession, guest, guestSession, bet, hostSlot, guestSlot, hostStake, guestStake, game: { sides, mover, turn, energy_used: false, retreated: false, winner: winner === 255 ? null : winner, last_move_at: lastMoveAt, log } };
}

export type Profile = { player: PublicKey; rating: number; wins: number; losses: number; draws: number };
export function decodeProfile(data: Uint8Array): Profile {
  if (!isAccount(data, "Profile")) throw new Error("not a profile account");
  const r = new Reader(data);
  return { player: r.key(), rating: r.u32(), wins: r.u32(), losses: r.u32(), draws: r.u32() };
}

/** A player's cards, tickets and saved decks. */
export type PlayerCards = {
  creatures: number[]; pictures: number[]; opened: number;
  lastPack: { pictures: number[]; creature: number };
  tickets: number; freeDay: number; freeToday: number;
  /** A pack is paid for and waits for its random number, since this time (unix seconds). */
  opening: boolean; openingSince: number;
  /** One for each deck type. Undefined = still the starter deck. */
  decks: ({ cards: number[]; art: number[] } | undefined)[];
};
export function decodePlayer(data: Uint8Array): PlayerCards {
  if (!isAccount(data, "Player")) throw new Error("not a player account");
  const r = new Reader(data);
  r.key();
  const creatures = r.bits(4), pictures = r.bits(16), opened = r.u32();
  const lastPack = { pictures: r.bytes(5), creature: r.u8() };
  const tickets = r.u32(), freeDay = r.u32(), freeToday = r.u8(), opening = r.bool(), openingSince = r.i64();
  r.u32(); // nonce
  const decks = [0, 1, 2].map(() => { const d = { cards: r.bytes(8), art: r.bytes(8) }; return d.cards.some((c) => c) ? d : undefined; });
  return { creatures, pictures, opened, lastPack, tickets, freeDay, freeToday, opening, openingSince, decks };
}

const REFUSALS = [
  "You are not a player in this duel.", "It isn’t your turn yet.", "That duel has moved on. Refreshing…", "The last attack is still landing.",
  "That roll was replaced by a newer one.", "Too early for that.", "Unknown deck.", "That lobby is yours. Wait for another player to join it.",
  "The other player left that lobby.", "A turn has to end with an attack.", "Energy is already attached this turn.", "You already retreated this turn.",
  "There is no card in that bench slot.", "Not enough Energy to attack.", "Retreat costs 1 Energy.",
  "That lobby is for another player.", "A deck is 8 different cards.", "You have not unlocked that creature yet.", "You have not unlocked that picture yet.",
  "Each picture can be used once per deck.", "You need a Pack Ticket. Play Stacker in the arcade first.", "Today’s free tickets are used. Come back tomorrow.", "Your last pack is still opening.",
  "Only the owner of the game can do that.", "There is no such card.", "The season is not open right now.", "Every card of the season has been pulled.", "Collect your last card first.", "You need a Season Ticket. Play the Claw first.",
  "You already claimed today. Come back tomorrow.", "A deck needs at least 10 tUSD.",
  "That deck is in a match. Finish the match first.", "That deck has not earned enough to bet yet.", "Your bet is still on its way. Try again in a moment.",
];
/** A failed transaction in plain words. */
export function explain(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  const hex = s.match(/custom program error: 0x([0-9a-f]+)/i), dec = s.match(/"?Custom"?[:(]\s*(\d+)/);
  const code = hex ? parseInt(hex[1], 16) : dec ? Number(dec[1]) : NaN;
  if (REFUSALS[code - 6000]) return REFUSALS[code - 6000];
  if (/reject|denied|cancel|closed/i.test(s)) return "You closed the wallet, so nothing was sent.";
  if (/insufficient (lamports|funds)|debit an account|0x1\b/i.test(s)) return "Your wallet needs about 0.02 devnet SOL for that. Get some free at faucet.solana.com.";
  return s.slice(0, 200);
}
