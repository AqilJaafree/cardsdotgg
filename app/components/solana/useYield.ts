"use client";
import { useEffect, useState } from "react";
import { useCards } from "./Cards";
import { available } from "@/lib/rollup/bets";

/** The player's coins and yield decks. Each deck's `earned`, rewards plus winnings, counts up every second, as it does on chain. */
export function useYield() {
  const { coins, error, refresh } = useCards();
  const [now, setNow] = useState(() => Date.now() / 1000);
  const earning = !!coins?.decks.length;
  useEffect(() => { if (!earning) return; const t = setInterval(() => setNow(Date.now() / 1000), 1000); return () => clearInterval(t); }, [earning]);
  // The keeper changes the rates now and then.
  useEffect(() => { const t = setInterval(() => void refresh().catch(() => {}), 30_000); return () => clearInterval(t); }, [refresh]);
  const vault = coins?.vault;
  return {
    coins, vault, error,
    decks: (coins?.decks ?? []).map((d) => ({ ...d, earned: vault ? available(vault, d, now) : 0n })),
    yearly: (tier: number) => (vault ? `${(vault.rates[tier] / 100).toFixed(1)}%` : "…"),
  };
}
/** tUSD with enough decimals to see a small deck earn. */
export const fmtEarned = (v: bigint) => (Number(v) / 1e6).toLocaleString(undefined, { minimumFractionDigits: 6, maximumFractionDigits: 6 });
