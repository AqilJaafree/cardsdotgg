"use client";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import MatchScreen, { short } from "@/components/solana/MatchScreen";
import { TIERS, fmtUsd } from "@/lib/contracts";

/** The same Battle screen as the NEAR game: join a waiting player, or open a lobby and wait. */
function QuickMatch() {
  const tier = Number(useSearchParams().get("tier") ?? 0);
  const deck = TIERS[tier] ? tier : 0; // chosen on the main menu
  return <MatchScreen card>{({ lobbies, play, stake }) => {
    const bet = stake(deck), theirs = lobbies[0]?.state.hostStake ?? 0n, both = bet > 0n && (!lobbies[0] || theirs > 0n);
    const rival = lobbies[0]?.state.host.toBase58();
    return <>
      <h2>{rival ? "Opponent found!" : "Ready to battle?"}</h2>
      {rival && <p className="qm-vs"><b>You</b> vs <b>{short(rival)}</b></p>}
      <p className="qm-deck">Your {TIERS[deck]} trial deck{rival ? " is ready" : ""}</p>
      <p>{rival ? "A player is waiting in the lobby. Tap to join and the fight starts." : "Find a player to duel. Knock out 3 cards to win."}</p>
      <p className="gs-note">{both ? `Your bet: ${fmtUsd(bet)} tUSD, from your deck’s rewards.${rival ? ` Theirs: ${fmtUsd(theirs)} tUSD.` : " It counts if the other player bets too."}` : "Just for rank, no bet."}</p>
      <button className="cm-btn cm-play qm-btn" onClick={() => play(deck)}>{rival ? "JOIN BATTLE" : "FIND OPPONENT"}</button>
      <small>{both && rival ? "Two approvals now, the bet and the match," : "One approval now,"} then no pop-ups during the fight.</small>
    </>;
  }}</MatchScreen>;
}

export default function SolanaPlay() {
  return <Suspense><QuickMatch /></Suspense>;
}
