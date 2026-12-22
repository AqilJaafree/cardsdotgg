"use client";
import dynamic from "next/dynamic";
import type { ReactNode } from "react";
import { TxButton } from "@/components/TxButton";
import { A } from "@/lib/contracts";
import { isCancel, readable } from "@/lib/errors";
import { ARCADE, landed, type TicketsJson } from "@/lib/game/arcade";
import { ChainProvider, type ArcadeAction, type GameChain, type SeasonCards } from "@/lib/game/chain";
import type { DeckCardsJson } from "@/lib/game/duel";
import type { RwaStockJson, RwaTokenJson } from "@/lib/game/rwa";
import { useCollection, type CollectionJson, type SeasonJson } from "@/lib/game/useCollection";
import { ONE_YOCTO, TGAS, view } from "@/lib/near";
import { useDecks } from "@/lib/useDecks";
import { useView } from "@/lib/useView";
import { useWallet, type CallArgs } from "@/lib/wallet";

/** Fresh tickets straight from the chain (not the polled hook), for before/after checks around a transaction. */
const fetchTickets = (accountId: string) => view<TicketsJson>(A.game!, "get_tickets", { account_id: accountId });

/** The signed-in player's arcade tickets. */
function useTickets() {
  const { accountId } = useWallet();
  const res = useView<TicketsJson>(A.game, "get_tickets", accountId ? { account_id: accountId } : undefined, { enabled: !!accountId && !!A.game, interval: 20000 });
  const t = res.data;
  return { t, season: (t?.season_win ?? 0) + (t?.season_lose ?? 0), refetch: res.refetch, loaded: !!t };
}

/** How many physical cards the season pack still holds. */
function useRwaStock() {
  return useView<RwaStockJson>(A.game, "rwa_stock", {}, { enabled: !!A.game, interval: 20000 });
}

/**
 * Send one transaction, then let the chain decide: `done(before, now)` says whether it landed. Some wallets (Meteor)
 * report "closed the window" or never answer even after sending, so a reply alone is never trusted.
 */
function useArcade() {
  const { call, accountId } = useWallet();
  const calls: Record<ArcadeAction, [() => CallArgs, (before: TicketsJson, now: TicketsJson) => boolean]> = {
    ticket: [() => ({ receiverId: A.game!, methodName: "arcade_free_play", args: {}, gas: TGAS(20) }), (b, n) => n.pack > b.pack],
    coin: [() => ({ receiverId: A.tusd!, methodName: "ft_transfer_call", args: { receiver_id: A.game, amount: ARCADE.clawPrice, msg: JSON.stringify({ action: "arcade_claw" }) }, deposit: ONE_YOCTO, gas: TGAS(60) }), (b, n) => n.claw_pending > b.claw_pending],
    "claw-won": [() => clawResult(true), moreSeason],
    "claw-lost": [() => clawResult(false), moreSeason],
  };
  return async (action: ArcadeAction) => {
    if (!accountId) return { status: "fail" as const };
    const [request, done] = calls[action];
    const before = await fetchTickets(accountId);
    let m = "";
    try { const r = await call(request()); if (r.failure) m = r.failure; } catch (e) { m = (e as Error)?.message ?? String(e); }
    if (/Smart contract panicked/.test(m)) return { status: "fail" as const, error: readable(m) };
    if (await landed(async () => done(before, await fetchTickets(accountId)), m && isCancel(m) ? 6 : 14)) return { status: "ok" as const };
    if (m && isCancel(m)) return { status: "cancel" as const };
    return { status: "fail" as const, error: readable(m || "It did not go through. Try again.") };
  };
}
const clawResult = (won: boolean): CallArgs => ({ receiverId: A.game!, methodName: "arcade_claw_result", args: { won }, gas: TGAS(20) });
const moreSeason = (b: TicketsJson, n: TicketsJson) => n.season_win + n.season_lose > b.season_win + b.season_lose;

/** The wallet's answer is only a hint: some report "closed" even after sending, so the chain decides. */
function useSend() {
  const { call } = useWallet();
  return async (methodName: string, gas: number) => {
    let walletErr = "";
    try { const r = await call({ receiverId: A.game, methodName, args: {}, gas: TGAS(gas) }); if (r.failure) walletErr = r.failure; }
    catch (e) { walletErr = (e as Error)?.message ?? String(e); }
    // A contract refusal (no ticket, sold out…) is final; anything else, check whether the pack really opened.
    if (/Smart contract panicked/.test(walletErr)) throw new Error(walletErr);
    return { walletErr, tries: walletErr && isCancel(walletErr) ? 6 : 14 };
  };
}

function useOpenPack() {
  const { accountId } = useWallet();
  const send = useSend();
  return async () => {
    const read = () => view<CollectionJson>(A.game, "get_collection", { account_id: accountId });
    const { opened } = await read();
    const { walletErr, tries } = await send("open_pack", 30);
    let c: CollectionJson | undefined;
    await landed(async () => { c = await read(); return c.opened > opened; }, tries);
    if (!c || c.opened <= opened || !c.last_pack) throw new Error(walletErr || "Your pack has not shown up yet. Check again in a moment.");
    return c.last_pack;
  };
}

function useSeasonPack() {
  const { accountId } = useWallet();
  const send = useSend();
  // The season window comes from the contract, which also refuses a season pack outside it.
  const info = useView<SeasonJson>(A.game, "get_season", {}, { enabled: !!A.game, interval: 60000 }).data;
  const stock = useRwaStock();
  const open = async () => {
    const mine = () => view<RwaTokenJson[]>(A.game, "rwa_tokens_of", { account_id: accountId });
    const had = new Set((await mine()).map((t) => t.id));
    const { walletErr, tries } = await send("open_season_pack", 50);
    let got: RwaTokenJson | undefined;
    await landed(async () => !!(got = (await mine()).find((t) => !had.has(t.id))), tries);
    if (!got) throw new Error(walletErr || "Your card has not shown up yet. Check your collection in a moment.");
    void stock.refetch();
    return got;
  };
  return { info, stock: stock.data, open };
}

/** Every season token (minted or still in packs), the stock and the season window, for the collection's season tab. */
function useSeasonCards(): SeasonCards {
  const { accountId, call } = useWallet();
  const all = useView<RwaTokenJson[]>(A.game, "rwa_all", {}, { enabled: !!A.game, interval: 30000 });
  const stock = useView<RwaStockJson>(A.game, "rwa_stock", {}, { enabled: !!A.game, interval: 30000 });
  const info = useView<SeasonJson>(A.game, "get_season", {}, { enabled: !!A.game, interval: 60000 }).data;
  return {
    all: all.data, stock: stock.data, info,
    mine: new Set((all.data ?? []).filter((t) => !!accountId && t.owner === accountId).map((t) => t.id)),
    refetch: () => { all.refetch(); stock.refetch(); },
    send: async (id, to) => {
      const r = await call({ receiverId: A.game!, methodName: "nft_transfer", args: { token_id: String(id), receiver_id: to }, gas: TGAS(30), deposit: ONE_YOCTO });
      if (r.failure) throw new Error(r.failure);
    },
  };
}

function useBuilder(wanted: string | null) {
  const { decks } = useDecks();
  const live = decks.filter((d) => !d.retired).map((d) => ({ id: String(d.id), tier: d.tier, label: `Deck #${d.id}`, locked: d.locked > 0n }));
  const deck = live.find((d) => d.id === wanted) ?? live[0];
  const saved = useView<DeckCardsJson>(A.game, "get_deck_cards", deck ? { deck_id: deck.id } : undefined, { enabled: !!deck });
  return { decks: live, deck, saved };
}

const SaveDeck: GameChain["SaveDeck"] = ({ deck, cards, art, onSaved }) => (
  <TxButton label="SAVE MY DECK" disabled={deck.locked} onConfirmed={onSaved}
    request={{ receiverId: A.game, methodName: "set_deck_cards", args: { deck_id: deck.id, cards, art }, gas: TGAS(30) }} />
);

const BuySheet = dynamic(() => import("@/components/game/GradedBuy").then((m) => m.BuySheet), { ssr: false });

const NEAR: GameChain = {
  name: "NEAR",
  prefix: "",
  foot: "NEAR testnet · test coins are free and have no real value",
  tabs: [["/deposit", "GET COINS"], ["/decks", "MY DECKS"], ["/withdraw", "CASH OUT"], ["/pool", "SWAP"], ["/arena", "FRIENDS"]],
  useAccount: () => useWallet().accountId,
  useCollection,
  useDeckTiers: () => useDecks().decks.filter((d) => !d.retired).map((d) => d.tier),
  useTickets, useArcade, useOpenPack, useSeasonPack, useBuilder, SaveDeck, BuySheet,
  season: { price: "2 tUSD", useCards: useSeasonCards },
};

export const NearChain = ({ children }: { children: ReactNode }) => <ChainProvider chain={NEAR}>{children}</ChainProvider>;
