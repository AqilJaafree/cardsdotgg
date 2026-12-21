"use client";
import { useEffect, useState } from "react";
import { Award, Zap } from "lucide-react";
import { collectorCryptCheapest, magicEdenCheapest, type SolListing } from "@/lib/solana/listings";
import { FEE_BUFFER, usdPrices } from "@/lib/solana/intents";

export const SOURCES = { CC: "Collector Crypt", ME: "Magic Eden" } as const;
export type Usd = { near: number; sol: number; usdc: number };
/** A listing's asking price in USD (listings are priced in USDC or SOL). */
export const usdOf = (l: SolListing, u: Usd | null) => (u ? l.price * (l.currency === "SOL" ? u.sol : u.usdc) : null);
export const money = (n: number | null) => (n == null ? "…" : `$${n.toFixed(2)}`);

/** The cheapest graded Pokémon cards for sale: 5 from Collector Crypt and 5 from Magic Eden, cheapest first. */
export function useGradedCards() {
  const [cards, setCards] = useState<SolListing[] | null>(null), [failed, setFailed] = useState(false), [usd, setUsd] = useState<Usd | null>(null);
  useEffect(() => {
    let live = true;
    usdPrices().then((u) => live && setUsd(u)).catch(() => {});
    Promise.allSettled([collectorCryptCheapest(), magicEdenCheapest()]).then((r) => {
      if (!live) return;
      const ok = r.flatMap((x) => (x.status === "fulfilled" ? x.value : []));
      setFailed(ok.length === 0); setCards(ok);
    });
    return () => { live = false; };
  }, []);
  return { cards, failed, usd };
}

/** One graded card as a market tile, in the same style as the packs. Without `onBuy` it links to the seller's page. */
export function GradedTile({ l, usd, onBuy }: { l: SolListing; usd: Usd | null; onBuy?: () => void }) {
  const price = usdOf(l, usd), near = price != null && usd?.near ? (price * (1 + FEE_BUFFER)) / usd.near : null;
  return <section className="qm-card gs-card mk-item mk-graded">
    <span className="arc-tag graded"><Award size={12} />GRADED CARD</span>
    <a className="mk-art" href={l.url} target="_blank" rel="noreferrer" aria-label={`${l.name} on ${SOURCES[l.source]}`}><img src={l.image} alt={l.name} loading="lazy" /></a>
    <h2 title={l.name}>{l.name.replace(/\s+Pokemon$/i, "")}</h2>
    <p>{[l.grade, SOURCES[l.source]].filter(Boolean).join(" · ")}</p>
    <span className="mk-cost"><Zap size={14} />{money(price)}{onBuy && near ? ` · ≈ ${near.toFixed(2)} NEAR` : ""}</span>
    {onBuy
      ? <button className="cm-btn cm-market qm-btn mk-btn" onClick={onBuy}>BUY WITH NEAR</button>
      : <a className="cm-btn cm-market qm-btn mk-btn" href={l.url} target="_blank" rel="noreferrer">SEE LISTING</a>}
  </section>;
}
