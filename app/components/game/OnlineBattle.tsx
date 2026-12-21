"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import DuelScreen, { type DuelGame } from "./DuelScreen";
import { QuickPlay, QuickPlaySetting } from "./QuickPlay";
import { A, type MatchJson } from "@/lib/contracts";
import { readable } from "@/lib/errors";
import { TURN_SECS, type DuelJson } from "@/lib/game/duel";
import { TGAS } from "@/lib/near";
import { useView } from "@/lib/useView";
import { useWallet } from "@/lib/wallet";

/** A duel on the NEAR contract: the board follows `get_duel`, and a whole turn is sent in one transaction. */
export default function OnlineBattle({ match, me, onLeave }: { match: MatchJson; me: string; onLeave: () => void }) {
  const { call, session } = useWallet();
  const router = useRouter();
  const duel = useView<DuelJson>(A.game, "get_duel", { match_id: match.id }, { interval: match.status === 3 ? undefined : 5000 });
  const [claimed, setClaimed] = useState(false), [err, setErr] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);

  const send = async (methodName: string, args: object = {}, gas = 60) => {
    const r = await call({ receiverId: A.game, methodName, args: { match_id: match.id, ...args }, gas: TGAS(gas) });
    if (r.failure) return readable(r.failure);
    await duel.refetch();
  };

  /** Claim rewards: collects the deck's yield and, if quick play is on, closes it in the same wallet approval. */
  const finish = async () => {
    setErr("");
    try {
      const claim = () => session.endWith({ receiverId: A.game, methodName: "checkpoint", args: { deck_id: match.player_a === me ? match.deck_a : match.deck_b }, gas: TGAS(30) });
      let r;
      try { r = await claim(); }
      catch (e) { // the free RPC briefly refuses when it is busy: wait a moment and try once more
        if (!/429|rate limit/i.test(String((e as Error)?.message ?? e))) throw e;
        await new Promise((res) => setTimeout(res, 2500)); r = await claim();
      }
      if (r.failure) setErr(readable(r.failure));
      else { setClaimed(true); timer.current = setTimeout(() => router.push("/"), 1200); } // show "Rewards claimed" briefly, then back to the menu
    } catch (e) { setErr(readable((e as Error)?.message ?? String(e))); } // declined: the session stays on
  };

  const game: DuelGame = {
    duel: duel.data,
    turnSecs: TURN_SECS,
    play: (moves) => send("play_turn", { moves }, 120),
    forfeit: () => send("forfeit"),
    claimTimeout: () => send("claim_timeout"),
    labels: { mode: "Online duel", opponent: "Online player", win: "Settled onchain. The win is yours." },
    result: {
      primary: <button className="ob-primary" disabled={session.busy || claimed} onClick={finish}>{claimed ? "Rewards claimed ✓" : session.busy ? "Waiting for your wallet…" : "Claim rewards"}</button>,
      secondary: <button className="ob-play" onClick={onLeave}>Play again</button>,
      note: (err || session.error) && <small role="alert" className="ob-reason">{err || session.error}</small>,
    },
    extra: !session.active && <QuickPlay />,
    settings: <QuickPlaySetting inDuel={match.status !== 3} />,
  };
  return <DuelScreen match={match} me={me} game={game} />;
}
