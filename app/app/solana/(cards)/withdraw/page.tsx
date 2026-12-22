"use client";
import Link from "next/link";
import { DeckHero } from "@/components/game/DeckCarousel";
import { GameScreen } from "@/components/game/GameScreen";
import { SendButton } from "@/components/solana/SendButton";
import { fmtEarned, useYield } from "@/components/solana/useYield";
import { TIERS, fmtUsd } from "@/lib/contracts";
import { locked, unlock } from "@/lib/rollup/bets";
import { cashOut } from "@/lib/rollup/vault";

/** The NEAR game's Cash Out page. */
export default function CashOut() {
  const { coins, decks, error } = useYield();
  return (
    <GameScreen title="CASH OUT">
      {!coins && <p className="gs-note" role="status">{error ? "Could not reach Solana. Trying again…" : "Loading your decks…"}</p>}
      {coins && decks.length === 0 && (
        <section className="qm-card gs-card">
          <h2>Nothing to cash out</h2>
          <p>You have no coins in a deck right now.</p>
          <Link className="cm-btn cm-play qm-btn" href="/solana/deposit">GET COINS</Link>
        </section>
      )}
      {decks.map((d) => (
        <section className="qm-card gs-card" key={d.slot}>
          <h2>Deck #{d.slot + 1}</h2>
          <DeckHero tier={d.tier} compact title={`${TIERS[d.tier].toUpperCase()} DECK`} />
          <p>Cashing out closes this deposit and sends everything to your wallet. You keep your cards.</p>
          <div className="gs-chips">
            <div className="gs-chip"><small>Coins you put in</small><b>{fmtUsd(d.principal)} tUSD</b></div>
            <div className="gs-chip"><small>Rewards and winnings</small><b>{fmtEarned(d.earned)} tUSD</b></div>
          </div>
          <div className="gs-big"><small>You get about</small><b>{fmtUsd(d.principal + d.earned)} tUSD</b></div>
          {locked(d) && <p className="gs-warn">This deck is in a match. You can cash out when it is over.</p>}
          <SendButton label="CASH OUT" disabled={locked(d)} build={(me) => [...unlock(me, d), cashOut(me, d.slot)]} />
        </section>
      ))}
    </GameScreen>
  );
}
