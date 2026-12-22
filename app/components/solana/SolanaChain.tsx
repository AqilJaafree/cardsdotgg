"use client";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { useCards } from "./Cards";
import { TIERS } from "@/lib/contracts";
import { ARCADE, type TicketsJson } from "@/lib/game/arcade";
import { SEASON } from "@/lib/game/catalog";
import { ChainProvider, type ArcadeAction, type GameChain, type SeasonCards } from "@/lib/game/chain";
import { starterCards } from "@/lib/game/duel";
import { STARTER_PICS } from "@/lib/game/pictures";
import { rwaCard } from "@/lib/game/rwa";
import { RETRY_SECS, earnTicket, explain, openPack, retryPack, saveDeck } from "@/lib/rollup/program";
import { CLAW_PER_DAY, collectCard, openSeasonPack, playClaw, redeemCard, retrySeasonPack, sendCard } from "@/lib/rollup/season";

const DECKS = TIERS.map((name, tier) => ({ id: String(tier), tier, label: name, locked: false }));
const ALL_TIERS = DECKS.map((d) => d.tier);
const today = () => Math.floor(Date.now() / 86_400_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function useTickets() {
  const { cards, season: state, refresh } = useCards();
  const pass = state?.pass;
  // A pack that is paid for but was never filled still counts, so the player can come back and finish it.
  const t: TicketsJson | undefined = cards === undefined ? undefined : {
    pack: (cards?.tickets ?? 0) + (cards?.opening ? 1 : 0), season_win: pass?.won ?? 0, season_lose: (pass?.lost ?? 0) + (pass?.opening || pass?.card !== undefined ? 1 : 0),
    claw_pending: CLAW_PER_DAY - (pass?.day === today() ? pass.today : 0),
    free_left: ARCADE.freePerDay - (cards?.freeDay === today() ? cards.freeToday : 0),
  };
  return { t, season: (t?.season_win ?? 0) + (t?.season_lose ?? 0), loaded: !!t, refetch: () => { void refresh().catch(() => {}); } };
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
      const before = (await refresh())?.cards;
      if (!before?.opening) await send(openPack(me));
      else if (Date.now() / 1000 - before.openingSince > RETRY_SECS + 2) await send(retryPack(me));
      // The random number usually lands a second or two after the ticket is spent.
      for (let i = 0; i < 40; i++) {
        const now = (await refresh().catch(() => null))?.cards;
        if (now && !now.opening && now.opened > (before?.opened ?? 0)) return now.lastPack;
        await sleep(600);
      }
    } catch (e) { throw new Error(explain(e)); }
    throw new Error("Your pack is paid for but still sealed. Tap Open again in a moment; it won’t cost another ticket.");
  };
}

/** The season window and stock, from the last read. */
function useSeasonInfo() {
  const s = useCards().season?.season;
  return useMemo(() => {
    if (!s) return {};
    const now = Date.now() / 1000;
    return { info: { name: SEASON.name, start: s.start, end: s.end, now, open: s.start <= now && now < s.end }, stock: { total: s.minted.length, remaining: s.minted.length - s.pulled.length } };
  }, [s]);
}

/** Opening takes two approvals: one spends the ticket, one moves the card that was pulled into the player's wallet. */
function useSeasonPack() {
  const { refresh, send } = useCards();
  const { publicKey: me } = useWallet();
  const open = async () => {
    if (!me) throw new Error("Connect your wallet first.");
    let card: number | undefined;
    try {
      const pass = (await refresh())?.season.pass;
      card = pass?.card;
      if (card === undefined) {
        if (!pass?.opening) await send(openSeasonPack(me));
        else if (Date.now() / 1000 - pass.openingSince > RETRY_SECS + 2) await send(retrySeasonPack(me));
        for (let i = 0; i < 40 && card === undefined; i++) {
          const now = (await refresh().catch(() => null))?.season.pass;
          card = now?.card;
          if (card === undefined && now && !now.opening) throw new Error("Someone else pulled the last card. Your ticket was returned.");
          if (card === undefined) await sleep(600);
        }
      }
      if (card !== undefined) await send(collectCard(me, card));
    } catch (e) {
      const why = explain(e);
      throw new Error(card === undefined ? why : `${why} Your card is reserved for you: tap Open again to collect it. It won’t cost another ticket.`);
    }
    if (card === undefined) throw new Error("Your pack is paid for but still sealed. Tap Open again in a moment; it won’t cost another ticket.");
    return { id: card, card: rwaCard(card)!.card, owner: me.toBase58(), minted_at: null, redeemed: false };
  };
  return { ...useSeasonInfo(), open };
}

function useSeasonCards(): SeasonCards {
  const { season: state, refresh, send } = useCards();
  const { publicKey: me } = useWallet();
  useEffect(() => { const t = setInterval(() => void refresh().catch(() => {}), 30_000); return () => clearInterval(t); }, [refresh]);
  const waiting = state?.pass?.card;
  const mine = new Set((state?.tokens ?? []).filter((t) => !!me && t.owner === me.toBase58()).map((t) => t.id));
  if (waiting !== undefined) mine.add(waiting);
  const plain = async (...ixs: Parameters<typeof send>) => { try { await send(...ixs); } catch (e) { throw new Error(explain(e)); } };
  return {
    ...useSeasonInfo(), all: state?.tokens, mine, waiting,
    refetch: () => { void refresh().catch(() => {}); },
    send: async (id, to) => {
      let key: PublicKey;
      try { key = new PublicKey(to); } catch { throw new Error("That is not a Solana address."); }
      // An NFT sent to an address without a private key could never be moved again.
      if (!PublicKey.isOnCurve(key.toBytes())) throw new Error("That address is not a wallet.");
      await plain(sendCard(me!, id, key));
    },
    collect: () => plain(collectCard(me!, waiting!)),
    redeem: { ask: "This burns its NFT for good and records that you are owed the physical card. This is a test network, so nothing is shipped.", run: (id) => plain(redeemCard(me!, id)) },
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
    return async (action: ArcadeAction) => {
      if (!me || action === "coin") return { status: "fail" }; // the Claw is free here
      try { await send(action === "ticket" ? earnTicket(me) : playClaw(me, action === "claw-won")); return { status: "ok" }; }
      catch (e) { const error = explain(e); return /closed the wallet/.test(error) ? { status: "cancel" } : { status: "fail", error }; }
    };
  },
  useSeasonPack,
  season: { useCards: useSeasonCards },
};

export const SolanaChain = ({ children }: { children: ReactNode }) => <ChainProvider chain={SOLANA}>{children}</ChainProvider>;
