"use client";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import MatchScreen, { short } from "@/components/solana/MatchScreen";
import { TIERS } from "@/lib/contracts";

/** The same Battle screen as the NEAR game: join a waiting player, or open a lobby and wait. */
function QuickMatch() {
  const tier = Number(useSearchParams().get("tier") ?? 0);
  const deck = TIERS[tier] ? tier : 0; // chosen on the main menu
  return <MatchScreen card>{({ lobbies, play }) => {
    const rival = lobbies[0]?.state.host.toBase58();
    return <>
      <h2>{rival ? "Opponent found!" : "Ready to battle?"}</h2>
      {rival && <p className="qm-vs"><b>You</b> vs <b>{short(rival)}</b></p>}
      <p className="qm-deck">Your {TIERS[deck]} trial deck{rival ? " is ready" : ""}</p>
      <p>{rival ? "A player is waiting in the lobby. Tap to join and the fight starts." : "Find a player to duel. Knock out 3 cards to win."}</p>
      <button className="cm-btn cm-play qm-btn" onClick={() => play(deck)}>{rival ? "JOIN BATTLE" : "FIND OPPONENT"}</button>
      <small>One approval now, then no pop-ups during the fight.</small>
    </>;
  }}</MatchScreen>;
}

export default function SolanaPlay() {
  return <Suspense><QuickMatch /></Suspense>;
}
