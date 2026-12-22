"use client";
import Link from "next/link";
import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { DeckHero } from "@/components/game/DeckCarousel";
import { GameScreen } from "@/components/game/GameScreen";
import { TIERS, cards, fmtUsd } from "@/lib/contracts";
import { useChain } from "@/lib/game/chain";
import { SendButton } from "@/components/solana/SendButton";
import { fmtEarned, useYield } from "@/components/solana/useYield";
import { collectYield } from "@/lib/rollup/vault";

const LOOK = ["Safe", "Balanced", "Risky"];

/** The three decks every player has. Custom cards are saved on Solana. Coins put into a deck type earn at its rate. */
export default function SolanaDecks() {
  const chain = useChain();
  const [at, setAt] = useState(0);
  const { saved } = chain.useBuilder(String(at));
  const { t } = chain.useTickets();
  const col = chain.useCollection();
  const { decks, yearly } = useYield();
  const mine = decks.filter((d) => d.tier === at), total = (of: "principal" | "earned") => mine.reduce((sum, d) => sum + d[of], 0n);
  const n = TIERS.length;
  return (
    <GameScreen title="MY DECKS">
      <section className="qm-card gs-card">
        <h2>{TIERS[at]} deck <span className="trial-tag">{saved.data?.custom ? "Custom" : "Starter"}</span></h2>
        <DeckHero tier={at} title={`${TIERS[at].toUpperCase()} · ${LOOK[at]}`} />
        <div className="gs-chips">
          {mine.length > 0 && <>
            <div className="gs-chip"><small>Coins in this deck</small><b>{fmtUsd(total("principal"))} tUSD</b></div>
            <div className="gs-chip"><small>Rewards, {yearly(at)} a year</small><b>{fmtEarned(total("earned"))}</b></div>
          </>}
          <div className="gs-chip"><small>Creatures unlocked</small><b>{col.creatures.size}</b></div>
          <div className="gs-chip"><small>Pack Tickets</small><b>{t?.pack ?? "…"}</b></div>
        </div>
        <div className="gs-actions">
          <Link className="cm-btn cm-play qm-btn" href={`/solana/play?tier=${at}`}>BATTLE</Link>
          <Link className="cm-btn cm-collection qm-btn" href={`/solana/decks/build?deck=${at}`}>CUSTOMIZE CARDS</Link>
          {mine.length > 0
            ? <SendButton key={at} tone="soft" label="COLLECT REWARDS" build={(me) => mine.map((d) => collectYield(me, d.slot))} />
            : <Link className="cm-btn cm-packs qm-btn" href="/solana/deposit">EARN {yearly(at)} A YEAR</Link>}
        </div>
        <details className="gs-more"><summary>Cards in this deck{saved.data?.custom ? " (custom)" : ""}</summary>
          {saved.data?.cards.map((id) => cards[id]).map((c) => <p key={c.id}><b>{c.name}</b> · HP {c.hp} · Attack {c.atk} · Defense {c.def} · Speed {c.spd}<br />{c.ability}: {c.rule}</p>)}
        </details>
      </section>
      <div className="dk-nav">
        <button className="dk-arrow" onClick={() => setAt(at - 1)} disabled={at === 0} aria-label="Previous deck"><ChevronLeft size={22} strokeWidth={3} /></button>
        <div className="dk-dots" role="tablist" aria-label="Choose a deck">
          {TIERS.map((name, i) => <button key={name} role="tab" aria-selected={i === at} aria-label={name} className={i === at ? "on" : ""} onClick={() => setAt(i)} />)}
        </div>
        <button className="dk-arrow" onClick={() => setAt(at + 1)} disabled={at === n - 1} aria-label="Next deck"><ChevronRight size={22} strokeWidth={3} /></button>
      </div>
    </GameScreen>
  );
}
