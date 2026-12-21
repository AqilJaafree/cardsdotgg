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

export const TURN_SECS = 60, LOBBY_SECS = 30, RETRY_SECS = 15, ORACLE_SECS = 180;
export const Status = { open: 0, playing: 1, finished: 2, cancelled: 3 } as const;

const pda = (seeds: (string | PublicKey)[], program = PROGRAM_ID) =>
  PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : s.toBuffer())), program)[0];
export const duelAddress = (host: PublicKey, session: PublicKey) => pda(["duel", host, session]);
export const profileAddress = (player: PublicKey) => pda(["profile", player]);
const TREASURY = pda(["treasury"]);
const VRF_IDENTITY = pda(["identity"]);

/** First 8 bytes of sha256("global:<instruction>") and sha256("account:<Account>"). */
export const DISCRIMINATORS = {
  cancel_duel: [83, 124, 224, 237, 235, 44, 38, 57],
  claim_timeout: [130, 234, 45, 53, 120, 90, 86, 178],
  create_duel: [49, 28, 93, 11, 75, 242, 69, 165],
  delegate_duel: [126, 33, 7, 30, 154, 115, 199, 100],
  finish_duel: [181, 31, 60, 158, 38, 75, 188, 200],
  forfeit: [80, 154, 237, 158, 244, 198, 154, 9],
  join_duel: [7, 247, 76, 103, 101, 139, 254, 61],
  ping: [173, 0, 94, 236, 73, 133, 225, 153],
  play_turn: [116, 200, 44, 67, 23, 228, 209, 99],
  retry_roll: [57, 206, 183, 220, 79, 56, 227, 191],
  settle: [175, 42, 185, 87, 144, 131, 102, 212],
  Duel: [126, 229, 210, 60, 177, 135, 124, 224],
  Profile: [184, 101, 165, 188, 95, 63, 127, 188],
} as Record<string, number[]>;

const signer = (pubkey: PublicKey, isWritable = false): AccountMeta => ({ pubkey, isSigner: true, isWritable });
const writable = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const readonly = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const build = (name: string, keys: AccountMeta[], ...data: (Uint8Array | number[])[]) =>
  new TransactionInstruction({ programId: PROGRAM_ID, keys, data: Buffer.concat([DISCRIMINATORS[name], ...data].map((d) => Buffer.from(d))) });

/** Solana: open a lobby and hand it to a rollup. One transaction, signed by the host's wallet. */
export function openDuel(host: PublicKey, session: PublicKey, deck: number, validator: PublicKey): TransactionInstruction[] {
  const duel = duelAddress(host, session);
  return [
    build("create_duel", [signer(host, true), writable(duel), writable(profileAddress(host)), writable(TREASURY), readonly(SystemProgram.programId)], session.toBytes(), [deck]),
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
export const joinDuel = (guest: PublicKey, duel: PublicKey, session: PublicKey, deck: number) => play("join_duel", guest, duel, session.toBytes(), [deck]);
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
export const settleDuel = (duel: PublicKey, host: PublicKey, guest: PublicKey) =>
  build("settle", [writable(duel), writable(host), writable(profileAddress(host)), writable(profileAddress(guest)), writable(TREASURY), readonly(SystemProgram.programId)]);

class Reader {
  private at = 8;
  private view: DataView;
  constructor(private data: Uint8Array) { this.view = new DataView(data.buffer, data.byteOffset, data.byteLength); }
  u8 = () => this.data[this.at++];
  bool = () => this.u8() === 1;
  u16 = () => { const v = this.view.getUint16(this.at, true); this.at += 2; return v; };
  u32 = () => { const v = this.view.getUint32(this.at, true); this.at += 4; return v; };
  i64 = () => { const v = Number(this.view.getBigInt64(this.at, true)); this.at += 8; return v; };
  key = () => { const v = new PublicKey(this.data.subarray(this.at, this.at + 32)); this.at += 32; return v; };
  list = <T>(item: () => T): T[] => Array.from({ length: this.u32() }, item);
}
const isAccount = (data: Uint8Array, name: string) => DISCRIMINATORS[name].every((b, i) => data[i] === b);

export type RollupDuel = {
  status: number;
  /** An attack is locked in and its random number has not arrived yet. */
  pending: boolean;
  pendingSince: number;
  host: PublicKey; hostSession: PublicKey; guest: PublicKey; guestSession: PublicKey;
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
  const winner = r.u8(), mover = r.u8(), turn = r.u16();
  const card = (): DuelCard => ({ id: r.u8(), hp: r.u16(), max_hp: r.u16(), energy: r.u8(), atk_bonus: r.u8(), crit_bonus: r.u16(), widen: r.u8(), halved: r.bool(), used: r.bool(), shield_cd: r.u8() });
  const side = (): DuelSide => {
    const deck = r.u8(), points = r.u8(), faints = r.u8(), turns = r.u8();
    return { active: card(), bench: r.list(card), hand: r.list(r.u8), points, faints, turns, lineup: Array.from({ length: 8 }, (_, i) => deck * 8 + i), art: Array(8).fill(0), tier: deck };
  };
  const sides: [DuelSide, DuelSide] = [side(), side()];
  const log = r.list((): DuelLog => {
    const f = r.u8();
    return { action: f & 3, side: (f >> 2) & 1, crit: !!(f & 8), dodged: !!(f & 16), ko: !!(f & 32), arg: r.u8(), card: r.u8(), target: r.u8(), damage: r.u16() };
  });
  return { status, pending, pendingSince, host, hostSession, guest, guestSession, game: { sides, mover, turn, energy_used: false, retreated: false, winner: winner === 255 ? null : winner, last_move_at: lastMoveAt, log } };
}

export type Profile = { player: PublicKey; rating: number; wins: number; losses: number; draws: number };
export function decodeProfile(data: Uint8Array): Profile {
  if (!isAccount(data, "Profile")) throw new Error("not a profile account");
  const r = new Reader(data);
  return { player: r.key(), rating: r.u32(), wins: r.u32(), losses: r.u32(), draws: r.u32() };
}

const REFUSALS = [
  "You are not a player in this duel.", "It isn’t your turn yet.", "That duel has moved on. Refreshing…", "The last attack is still landing.",
  "That roll was replaced by a newer one.", "Too early for that.", "Unknown deck.", "That lobby is yours. Wait for another player to join it.",
  "The other player left that lobby.", "A turn has to end with an attack.", "Energy is already attached this turn.", "You already retreated this turn.",
  "There is no card in that bench slot.", "Not enough Energy to attack.", "Retreat costs 1 Energy.",
];
/** A failed transaction in plain words. */
export function explain(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  const hex = s.match(/custom program error: 0x([0-9a-f]+)/i), dec = s.match(/"?Custom"?[:(]\s*(\d+)/);
  const code = hex ? parseInt(hex[1], 16) : dec ? Number(dec[1]) : NaN;
  if (REFUSALS[code - 6000]) return REFUSALS[code - 6000];
  if (/reject|denied|cancel|closed/i.test(s)) return "You closed the wallet, so nothing was sent.";
  if (/insufficient (lamports|funds)|debit an account|0x1\b/i.test(s)) return "Your wallet needs about 0.02 devnet SOL to open a match. Get some free at faucet.solana.com.";
  return s.slice(0, 200);
}
