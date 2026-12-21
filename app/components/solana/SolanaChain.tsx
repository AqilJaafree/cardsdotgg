"use client";
import { useMemo, useState, type ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { useCards } from "./Cards";
import { TIERS } from "@/lib/contracts";
import { ARCADE, type TicketsJson } from "@/lib/game/arcade";
import { ChainProvider, type GameChain } from "@/lib/game/chain";
import { starterCards } from "@/lib/game/duel";
import { STARTER_PICS } from "@/lib/game/pictures";
import { RETRY_SECS, earnTicket, explain, openPack, retryPack, saveDeck } from "@/lib/rollup/program";

const DECKS = TIERS.map((name, tier) => ({ id: String(tier), tier, label: name, locked: false }));
const ALL_TIERS = DECKS.map((d) => d.tier);
const today = () => Math.floor(Date.now() / 86_400_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function useTickets() {
  const { cards, refresh } = useCards();
  // A pack that is paid for but was never filled still counts, so the player can come back and finish it.
  const t: TicketsJson | undefined = cards === undefined ? undefined : {
    pack: (cards?.tickets ?? 0) + (cards?.opening ? 1 : 0), season_win: 0, season_lose: 0, claw_pending: 0,
    free_left: ARCADE.freePerDay - (cards?.freeDay === today() ? cards.freeToday : 0),
  };
  return { t, season: 0, loaded: !!t, refetch: () => { void refresh().catch(() => {}); } };
}

function useCollection() {
  const { cards, refresh } = useCards();
  return useMemo(() => {
    const pictures = new Set(cards?.pictures);
    return { pictures, creatures: new Set(cards?.creatures), usable: new Set([...STARTER_PICS, ...pictures]), opened: cards?.opened ?? 0, refetch: () => { void refresh().catch(() => {}); } };
  }, [cards, refresh]);
}

function useOpenPack() {
  const { refresh, send } = useCards();
  const { publicKey: me } = useWallet();
  return async () => {
    if (!me) throw new Error("Connect your wallet first.");
    try {
      const before = await refresh();
      if (!before?.opening) await send(openPack(me));
      else if (Date.now() / 1000 - before.openingSince > RETRY_SECS + 2) await send(retryPack(me));
      // The random number usually lands a second or two after the ticket is spent.
      for (let i = 0; i < 40; i++) {
        const now = await refresh().catch(() => null);
        if (now && !now.opening && now.opened > (before?.opened ?? 0)) return now.lastPack;
        await sleep(600);
      }
    } catch (e) { throw new Error(explain(e)); }
    throw new Error("Your pack is paid for but still sealed. Tap Open again in a moment; it won’t cost another ticket.");
  };
}

function useBuilder(wanted: string | null) {
  const { cards, error, refresh } = useCards();
  const deck = DECKS.find((d) => d.id === wanted) ?? DECKS[0];
  const own = cards?.decks[deck.tier];
  const data = cards === undefined ? undefined : { cards: own?.cards ?? starterCards(deck.tier), art: own?.art ?? Array<number>(8).fill(0), custom: !!own };
  return { decks: DECKS, deck, saved: { data, error: data ? undefined : error, refetch: () => { void refresh().catch(() => {}); } } };
}

const SaveDeck: GameChain["SaveDeck"] = ({ deck, cards, art, onSaved }) => {
  const { send } = useCards();
  const { publicKey: me } = useWallet();
  const [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const save = async () => {
    if (!me) return;
    setBusy(true); setErr("");
    try { await send(saveDeck(me, deck.tier, cards, art)); onSaved(); } catch (e) { setErr(explain(e)); }
    setBusy(false);
  };
  return <div className="tx"><button disabled={busy || !me} onClick={save}>{busy ? "Confirm in wallet…" : "SAVE MY DECK"}</button>{err && <p className="err" role="alert">{err}</p>}</div>;
};

const SOLANA: GameChain = {
  name: "Solana",
  prefix: "/solana",
  foot: "Solana devnet · nothing here costs real money",
  tabs: [["/decks", "MY DECKS"], ["/packs", "PACKS"], ["/arena", "FRIENDS"]],
  useAccount: () => useWallet().publicKey?.toBase58() ?? null,
  useCollection, useTickets, useOpenPack, useBuilder, SaveDeck,
  useDeckTiers: () => ALL_TIERS, // every player has the three starter decks
  useArcade() {
    const { send } = useCards();
    const { publicKey: me } = useWallet();
    return async (action) => {
      if (!me || action !== "ticket") return { status: "fail" };
      try { await send(earnTicket(me)); return { status: "ok" }; }
      catch (e) { const error = explain(e); return /closed the wallet/.test(error) ? { status: "cancel" } : { status: "fail", error }; }
    };
  },
  useSeasonPack: () => null,
};

export const SolanaChain = ({ children }: { children: ReactNode }) => <ChainProvider chain={SOLANA}>{children}</ChainProvider>;
