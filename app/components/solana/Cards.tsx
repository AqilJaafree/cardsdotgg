"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { TransactionInstruction } from "@solana/web3.js";
import { useSigner } from "./useSigner";
import { sendBase } from "@/lib/rollup/match";
import { decodePlayer, playerAddress, type PlayerCards } from "@/lib/rollup/program";
import { readSeason, seasonAccounts, type SeasonState } from "@/lib/rollup/season";
import { markStuck } from "@/lib/rollup/bets";
import { coinAccounts, readCoins, type CoinState } from "@/lib/rollup/vault";

type Loaded = { cards: PlayerCards | null; season: SeasonState; coins: CoinState };
type CardsState = {
  /** Undefined while loading, null when the player has no card account yet. */
  cards?: PlayerCards | null;
  /** The White Flare season, with this player's tickets. Undefined while loading. */
  season?: SeasonState;
  /** The player's tUSD and yield decks, and the vault's rates. Undefined while loading. */
  coins?: CoinState;
  error?: Error;
  /** Read everything again and return it. */
  refresh: () => Promise<Loaded | null>;
  /** Send instructions to Solana with the player's wallet, then read everything again. */
  send: (...ixs: TransactionInstruction[]) => Promise<void>;
};
const Ctx = createContext<CardsState | null>(null);

/** The connected player's cards, tickets, decks, coins and season, read once for every Solana page. */
export function CardsProvider({ children }: { children: ReactNode }) {
  const { connection } = useConnection();
  const { publicKey: me } = useWallet();
  const sign = useSigner();
  const [state, setState] = useState<Partial<Loaded> & { error?: Error }>({});
  const current = useRef(me); current.current = me;

  const refresh = useCallback(async () => {
    if (!me) return null;
    try {
      const coins = coinAccounts(me);
      const all = await connection.getMultipleAccountsInfo([playerAddress(me), ...coins, ...seasonAccounts(me)], "confirmed");
      const player = all[0], at = 1 + coins.length;
      const loaded = { cards: player ? decodePlayer(player.data) : null, coins: await markStuck(connection, readCoins(all.slice(1, at))), season: readSeason(all.slice(at)) };
      if (current.current === me) setState(loaded);
      return loaded;
    } catch (e) {
      if (current.current === me) setState((s) => ({ ...s, error: e as Error }));
      throw e;
    }
  }, [connection, me]);
  useEffect(() => { setState({}); void refresh().catch(() => {}); }, [refresh]);

  const send = useCallback(async (...ixs: TransactionInstruction[]) => {
    if (!me || !sign) throw new Error("Connect your wallet first.");
    await sendBase(connection, me, ixs, sign);
    await refresh().catch(() => {}); // it went through; the next read shows it
  }, [connection, me, sign, refresh]);

  const value = useMemo(() => ({ ...state, refresh, send }), [state, refresh, send]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
export function useCards() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useCards needs a CardsProvider");
  return c;
}
