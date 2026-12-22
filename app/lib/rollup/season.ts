// The White Flare season on Solana: 23 real cards, each one a Metaplex Core NFT. See solana/programs/duel/src/season.rs.
// scripts/test-rollup-client.ts checks these instructions against the program's generated IDL.
import { PublicKey, SystemProgram, TransactionInstruction, type AccountInfo } from "@solana/web3.js";
import { rwaCards, type RwaTokenJson } from "@/lib/game/rwa";
import { PROGRAM_ID, Reader, build, isAccount, pda, randomKeys, readonly, signer, writable } from "./program";

/** Metaplex Core, the NFT program. */
export const CORE = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
export const CLAW_PER_DAY = 1;
const NO_CARD = 255;
export const SEASON = pda(["season"]);
export const COLLECTION = pda(["collection"]);
export const passAddress = (player: PublicKey) => pda(["pass", player]);
export const cardAddress = (id: number) => pda(["card", id]);
const programData = () => pda([PROGRAM_ID], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"));

const text = (s: string) => { const b = Buffer.from(s), n = Buffer.alloc(4); n.writeUInt32LE(b.length); return Buffer.concat([n, b]); };
const time = (s: number) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(s)); return b; };
const programs = () => [readonly(CORE), readonly(SystemProgram.programId)];

// ---- For the owner of the program. Used by scripts/season-setup.ts.
export const startSeason = (owner: PublicKey, start: number, end: number, name: string, uri: string) =>
  build("start_season", [signer(owner, true), writable(SEASON), writable(COLLECTION), readonly(PROGRAM_ID), readonly(programData()), ...programs()], time(start), time(end), text(name), text(uri));
export const setSeasonWindow = (owner: PublicKey, start: number, end: number) => build("set_season_window", [signer(owner), writable(SEASON)], time(start), time(end));
export const mintCard = (owner: PublicKey, id: number, name: string, uri: string) =>
  build("mint_card", [signer(owner, true), writable(SEASON), writable(COLLECTION), writable(cardAddress(id)), ...programs()], [id], text(name), text(uri));

// ---- For players.
export const playClaw = (player: PublicKey, won: boolean) => build("play_claw", [signer(player, true), writable(passAddress(player)), readonly(SystemProgram.programId)], [won ? 1 : 0]);
const packKeys = (player: PublicKey) => [signer(player, true), writable(passAddress(player)), readonly(SEASON), ...randomKeys()];
export const openSeasonPack = (player: PublicKey) => build("open_season_pack", packKeys(player));
export const retrySeasonPack = (player: PublicKey) => build("retry_season_pack", packKeys(player));
/** Move the card that was pulled into the player's wallet. */
export const collectCard = (player: PublicKey, id: number) =>
  build("collect_card", [signer(player, true), writable(passAddress(player)), readonly(SEASON), readonly(COLLECTION), writable(cardAddress(id)), ...programs()]);
/** Burn the NFT and record that its holder is owed the physical card. */
export const redeemCard = (player: PublicKey, id: number) =>
  build("redeem_card", [signer(player, true), writable(SEASON), writable(pda(["redeem", id])), writable(COLLECTION), writable(cardAddress(id)), ...programs()], [id]);
/** A plain Metaplex Core transfer, the same as a wallet's Send button. */
export const sendCard = (from: PublicKey, id: number, to: PublicKey) => new TransactionInstruction({
  programId: CORE,
  keys: [writable(cardAddress(id)), readonly(COLLECTION), signer(from, true), readonly(CORE), readonly(to), readonly(SystemProgram.programId), readonly(CORE)],
  data: Buffer.from([14, 0]),
});

// ---- Reading.
export type Season = { start: number; end: number; minted: number[]; pulled: number[]; redeemed: number[] };
export function decodeSeason(data: Uint8Array): Season {
  if (!isAccount(data, "Season")) throw new Error("not a season account");
  const r = new Reader(data);
  r.key();
  return { start: r.i64(), end: r.i64(), minted: r.bits(4), pulled: r.bits(4), redeemed: r.bits(4) };
}
export type Pass = {
  won: number; lost: number; day: number; today: number;
  /** A pack is paid for and waits for its random number, since this time (unix seconds). */
  opening: boolean; openingSince: number;
  /** Pulled and not collected yet. */
  card?: number;
};
export function decodePass(data: Uint8Array): Pass {
  if (!isAccount(data, "Pass")) throw new Error("not a season pass");
  const r = new Reader(data);
  r.key();
  const won = r.u32(), lost = r.u32(), day = r.u32(), today = r.u8(), opening = r.bool();
  r.bool(); // the open pack's ticket was a won one
  const openingSince = r.i64();
  r.u32(); // nonce
  const card = r.u8();
  return { won, lost, day, today, opening, openingSince, card: card === NO_CARD ? undefined : card };
}

/** The accounts `readSeason` wants, in order. */
export const seasonAccounts = (player: PublicKey) => [SEASON, passAddress(player), ...rwaCards.map((c) => cardAddress(c.id))];
export type SeasonState = { season: Season | null; pass: Pass | null; tokens: RwaTokenJson[] };
export function readSeason([season, pass, ...cards]: (AccountInfo<Buffer> | null)[]): SeasonState {
  const s = season && decodeSeason(season.data);
  const tokens = rwaCards.map((c, i): RwaTokenJson => {
    const data = cards[i]?.data;
    // A Core asset starts with its type (1) and its owner. A burned one keeps a single zero byte.
    const owner = data && data.length > 33 && data[0] === 1 ? new PublicKey(data.subarray(1, 33)) : null;
    const inPacks = !s?.pulled.includes(c.id);
    return { id: c.id, card: c.card, owner: inPacks || !owner ? null : owner.toBase58(), minted_at: null, redeemed: !!s?.redeemed.includes(c.id) };
  });
  return { season: s, pass: pass && decodePass(pass.data), tokens };
}
