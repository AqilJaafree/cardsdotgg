"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { TransactionInstruction } from "@solana/web3.js";
import { sendBase } from "@/lib/rollup/match";
import { decodePlayer, playerAddress, type PlayerCards } from "@/lib/rollup/program";

type CardsState = {
  /** Undefined while loading, null when the player has no card account yet. */
  cards?: PlayerCards | null;
  error?: Error;
  /** Read the account again and return it. */
  refresh: () => Promise<PlayerCards | null>;
  /** Send instructions to Solana with the player's wallet, then read the account again. */
  send: (...ixs: TransactionInstruction[]) => Promise<void>;
};
const Ctx = createContext<CardsState | null>(null);

/** The connected player's cards, tickets and decks, read once for every Solana page. */
export function CardsProvider({ children }: { children: ReactNode }) {
  const { connection } = useConnection();
  const { publicKey: me, signTransaction } = useWallet();
  const [state, setState] = useState<{ cards?: PlayerCards | null; error?: Error }>({});
  const current = useRef(me); current.current = me;

  const refresh = useCallback(async () => {
    if (!me) return null;
    try {
      const info = await connection.getAccountInfo(playerAddress(me), "confirmed");
      const cards = info ? decodePlayer(info.data) : null;
      if (current.current === me) setState({ cards });
      return cards;
    } catch (e) {
      if (current.current === me) setState((s) => ({ ...s, error: e as Error }));
      throw e;
    }
  }, [connection, me]);
  useEffect(() => { setState({}); void refresh().catch(() => {}); }, [refresh]);

  const send = useCallback(async (...ixs: TransactionInstruction[]) => {
    if (!me || !signTransaction) throw new Error("Connect your wallet first.");
    await sendBase(connection, me, ixs, signTransaction);
    await refresh().catch(() => {}); // it went through; the next read shows it
  }, [connection, me, signTransaction, refresh]);

  const value = useMemo(() => ({ ...state, refresh, send }), [state, refresh, send]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
export function useCards() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useCards needs a CardsProvider");
  return c;
}
