"use client";
import { useEffect, useRef, useState } from "react";
import DuelScreen, { type DuelGame } from "./DuelScreen";
import type { MatchJson } from "@/lib/contracts";
import type { DuelJson, Move } from "@/lib/game/duel";
import { computerTurn, concede, newDuel, play as applyMove, starterSetup, type Setup } from "@/lib/game/duelEngine";

/** A stand-in match record: practice has no onchain match, but the battle screen wants one for names and the replay. */
const PRACTICE_MATCH: MatchJson = { id: "practice", deck_a: "0", deck_b: "0", player_a: "you", player_b: "Computer", opponent: null, stake_a: "0", stake_b: "0", seed: null, status: 2, created_at: "0", seed_block: "0", winner: null };

export function PracticeLoading() {
  return <div className="arena-page game-fullscreen game-menu"><p className="duel-loading">Getting your deck ready…</p></div>;
}

/** The real duel rules against the computer, with the deck in `setup`. No wallet and no chain. */
export default function PracticeDuel({ setup, tier, onExit }: { setup: Setup; tier: number; onExit: () => void }) {
  const [round, setRound] = useState(0);
  const [game, setGame] = useState<DuelJson>();
  const ref = useRef<DuelJson>();
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const set = (d: DuelJson) => { ref.current = d; setGame(d); };

  // A new game whenever the deck, the opponent or the round changes. The computer plays a different deck type each round.
  const foeTier = (tier + 1 + (round % 2)) % 3;
  useEffect(() => {
    clearTimeout(timer.current);
    set(newDuel(setup, starterSetup(foeTier)));
    return () => clearTimeout(timer.current);
  }, [round, foeTier]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The computer takes its whole turn, a moment after the player's. The battle screen plays the new moves one by one. */
  function computerMove() {
    let d = ref.current;
    if (!d || d.winner !== null || d.mover !== 1) return;
    for (const m of computerTurn(d, 1)) {
      const r = applyMove(d, m);
      if ("refused" in r) break;
      d = r.duel;
      if (d.winner !== null) break;
    }
    set(d);
  }
  const scheduleComputer = (ms: number) => { clearTimeout(timer.current); timer.current = setTimeout(computerMove, ms); };

  const again = () => { clearTimeout(timer.current); ref.current = undefined; setGame(undefined); setRound((r) => r + 1); };
  const local: DuelGame | undefined = game && {
    duel: game, practice: true,
    labels: { mode: "Practice", opponent: "Computer opponent", win: "Nicely played. Nothing was staked." },
    result: { primary: <button className="ob-primary" onClick={again}>Play again</button>, secondary: <button className="ob-play" onClick={onExit}>Menu</button> },
    play(moves: Move[]) {
      let d = ref.current!;
      for (const m of moves) {
        const r = applyMove(d, m);
        if ("refused" in r) return r.refused;
        d = r.duel;
        if (d.winner !== null) break;
      }
      set(d);
      if (d.winner === null && d.mover === 1) scheduleComputer(1200);
    },
    forfeit() { clearTimeout(timer.current); set(concede(ref.current!, 0)); },
    onStart() { if (ref.current?.mover === 1) scheduleComputer(900); },
  };

  if (!game || !local) return <PracticeLoading />;
  return <DuelScreen key={round} match={PRACTICE_MATCH} me="you" game={local} />;
}
