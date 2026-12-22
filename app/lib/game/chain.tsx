"use client";
import { createContext, useContext, type ComponentType, type ReactNode } from "react";
import type { SolListing } from "../solana/listings";
import type { TicketsJson } from "./arcade";
import type { DeckCardsJson } from "./duel";
import type { RwaStockJson, RwaTokenJson } from "./rwa";
import type { SeasonJson } from "./useCollection";

export type Pack = { pictures: number[]; creature: number };
export type ArcadeAction = "ticket" | "coin" | "claw-won" | "claw-lost";
export type ArcadeReply = { status: "ok" | "cancel" | "fail"; error?: string };
export type BuilderDeck = { id: string; tier: number; label: string; locked: boolean };

export type SeasonCards = {
  /** Every token of the season, in the vault or not. */
  all?: RwaTokenJson[];
  /** The ids that are the player's. */
  mine: Set<number>;
  stock?: RwaStockJson;
  info?: SeasonJson;
  refetch: () => void;
  /** Move a card to another account. Throws in plain words. */
  send: (id: number, to: string) => Promise<void>;
  /** Pulled by the player and still waiting to be moved to their wallet. */
  waiting?: number;
  collect?: () => Promise<void>;
  /** Burn the token for the physical card. `ask` is what the player must agree to first. */
  redeem?: { ask: string; run: (id: number) => Promise<void> };
};

/**
 * What the shared screens need from a blockchain. NEAR and Solana each provide one, so the arcade, packs, collection,
 * market and deck builder are the same screens on both, and neither game loads the other's wallet code.
 * The `use…` members are React hooks. A provider never changes while its pages are open.
 */
export type GameChain = {
  name: string;
  /** Put in front of every link between game pages. */
  prefix: string;
  /** The small print at the bottom of the game screens. */
  foot: string;
  /** Tabs of the deck screens. */
  tabs: [string, string][];
  useAccount: () => string | null;
  /** Creatures and pictures unlocked from packs. `usable` adds the starter pictures. */
  useCollection: () => { creatures: Set<number>; pictures: Set<number>; usable: Set<number>; opened: number; refetch: () => void };
  /** The deck types this player owns. */
  useDeckTiers: () => number[];
  useTickets: () => { t?: TicketsJson; season: number; loaded: boolean; refetch: () => void };
  useArcade: () => (action: ArcadeAction) => Promise<ArcadeReply>;
  /** Spend a Pack Ticket. Resolves once the chain has recorded what was inside, or throws. */
  useOpenPack: () => () => Promise<Pack>;
  /** The deck being edited, `wanted` or the first one. `saved.data` is what the chain has. */
  useBuilder: (wanted: string | null) => { decks: BuilderDeck[]; deck?: BuilderDeck; saved: { data?: DeckCardsJson; error?: Error; refetch: () => void } };
  SaveDeck: ComponentType<{ deck: BuilderDeck; cards: number[]; art: number[]; onSaved: () => void }>;
  /** The White Flare season: tokenized physical cards. */
  season?: {
    /** What a Claw play costs. Left out = free, a few plays a day. */
    price?: string;
    useCards: () => SeasonCards;
  };
  useSeasonPack: () => { info?: SeasonJson; stock?: RwaStockJson; open: () => Promise<RwaTokenJson> } | null;
  /** Buys a graded card. Without it the market links to the seller's page. */
  BuySheet?: ComponentType<{ listing: SolListing; usd: { near: number; sol: number; usdc: number } | null; onClose: () => void }>;
};

const Ctx = createContext<GameChain | null>(null);
export const ChainProvider = ({ chain, children }: { chain: GameChain; children: ReactNode }) => <Ctx.Provider value={chain}>{children}</Ctx.Provider>;
export function useChain(): GameChain {
  const c = useContext(Ctx);
  if (!c) throw new Error("This screen needs a ChainProvider");
  return c;
}
