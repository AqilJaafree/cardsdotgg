"use client";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { ConnectButtons } from "./ConnectButtons";
import { useCards } from "./Cards";
import { useSigner } from "./useSigner";
import { SettingsSheet } from "@/components/game/SettingsSheet";
import { fmtUsd, type MatchJson } from "@/lib/contracts";
import { deckToBet, prize, stakeOf } from "@/lib/rollup/bets";
import { nearestRegions, openLobbies, type Lobby, type Region } from "@/lib/rollup/match";
import { TURN_SECS, decodeProfile, profileAddress, type Profile } from "@/lib/rollup/program";
import { useRollupDuel } from "@/lib/rollup/useRollupDuel";

const DuelScreen = dynamic(() => import("@/components/game/DuelScreen"), { ssr: false });
export const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const STEPS: Record<string, string> = { searching: "Looking for a player…", betting: "Placing your bet…", signing: "Approve once in your wallet", opening: "Opening your lobby…", playing: "Dealing the cards…" };

/** The part of the screen before a match: `lobbies` are the ones this player may join, challenges to them first. */
export type Before = { me: string; lobbies: Lobby[]; play: ReturnType<typeof useRollupDuel>["play"]; error: ReactNode; /** What the player's deck of this type would stake, or nothing if the match is just for rank. */ stake: (tier: number) => bigint };

/** A match from lobby to result. `children` draws what comes before it; `card` puts that in the Battle screen's frame. */
export default function MatchScreen({ card = false, children }: { card?: boolean; children: (b: Before) => ReactNode }) {
  const router = useRouter();
  const { connection } = useConnection();
  const { publicKey: me, disconnect } = useWallet();
  const game = useRollupDuel(connection, me, useSigner());
  const [region, setRegion] = useState<Region>();
  const [profile, setProfile] = useState<Profile | null>();
  const [lobbies, setLobbies] = useState<Lobby[]>([]);
  const [settings, setSettings] = useState(false), [copied, setCopied] = useState(false);

  // Find the nearest rollup and load the battle screen before the player taps the button.
  useEffect(() => { nearestRegions().then((r) => setRegion(r[0])).catch(() => {}); void import("@/components/game/DuelScreen"); }, []);
  const idle = game.phase === "idle";
  const { coins, refresh } = useCards();
  const stake = (tier: number) => { const d = deckToBet(coins, tier, Date.now() / 1000); return d ? stakeOf(d) : 0n; };
  // Stakes move when a lobby opens and when a match settles.
  useEffect(() => { if (idle || game.settled === "saved") void refresh().catch(() => {}); }, [idle, game.settled, refresh]);
  useEffect(() => {
    if (!idle && game.settled !== "saved") return;
    let live = true;
    if (me) connection.getAccountInfo(profileAddress(me), "confirmed").then((i) => { if (live) setProfile(i ? decodeProfile(i.data) : null); }).catch(() => {});
    return () => { live = false; };
  }, [me, connection, idle, game.settled]);

  // Look for waiting players, so the screen can say who the opponent is before the wallet opens.
  useEffect(() => {
    setLobbies([]);
    if (!me || !idle) return;
    let live = true, timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      const found = await openLobbies(me).catch(() => []);
      if (!live) return;
      setLobbies(found);
      timer = setTimeout(look, 5000);
    };
    void look();
    return () => { live = false; clearTimeout(timer); };
  }, [me, idle]);

  const d = game.duel;
  if (me && game.phase === "playing" && d) {
    // The battle screen takes its names from a match record; only these fields are read.
    const match = { id: "", player_a: d.host.toBase58(), player_b: d.guest.toBase58() } as MatchJson;
    const host = d.host.equals(me), mine = host ? d.hostStake : d.guestStake, theirs = prize(host ? d.guestStake : d.hostStake);
    const won = d.game.winner === (host ? 0 : 1), lost = d.game.winner === (host ? 1 : 0);
    const money = !d.bet ? "" : won ? ` · you won ${fmtUsd(theirs)} tUSD` : lost ? ` · you lost ${fmtUsd(mine)} tUSD` : " · bets returned";
    return <DuelScreen match={match} me={me.toBase58()} game={{
      duel: d.game, turnSecs: TURN_SECS,
      play: game.turn, forfeit: game.forfeit, claimTimeout: game.claimTimeout,
      labels: { mode: d.bet ? `Solana duel · bet ${fmtUsd(mine)} tUSD` : "Solana duel", opponent: "Online player", win: d.bet ? `You win ${fmtUsd(theirs)} tUSD and your rating goes up.` : "Your rating goes up on Solana.", forfeit: d.bet ? `Quitting counts as a loss. You lose your ${fmtUsd(mine)} tUSD bet and your rating goes down.` : "Quitting counts as a loss and lowers your rating." },
      result: {
        primary: <button className="ob-primary" onClick={game.leave}>Play again</button>,
        secondary: <button className="ob-play" onClick={() => router.push("/solana")}>Menu</button>,
        note: <small className="ob-reason" role="status">{game.settled === "saved" ? `Saved on Solana${profile ? ` · rating ${profile.rating}` : ""}${money}` : game.settled === "late" ? "Solana is slow right now. Your result is kept and saves later." : "Saving the result on Solana…"}</small>,
      },
    }} />;
  }

  const error = game.error && <p className="err" role="alert">{game.error}</p>;
  if (idle && !card && me) return <>{children({ me: me.toBase58(), lobbies, play: game.play, error, stake })}</>;

  const rival = d && !d.guest.equals(PublicKey.default) ? d.guest.toBase58() : undefined;
  const copy = () => { navigator.clipboard?.writeText(`${location.origin}/solana/arena`).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {}); };
  return (
    <div className="qm-screen">
      <header className="qm-top">
        <Link className="cm-btn qm-back" href="/solana">◀ MENU</Link>
        <span className="qm-top-actions">
          <span className="qm-rating" title="Your rating"><small>RATING</small><b>{me ? profile?.rating ?? 500 : "–"}</b></span>
          <button className="cm-square qm-gear" onClick={() => setSettings(true)} aria-label="Settings">⚙</button>
          <Link className="cm-square qm-trophy" href="/solana/leaderboard" aria-label="Leaderboard">🏆</Link>
        </span>
      </header>
      <section className="qm-card">
        {me && <button className="gs-mini" onClick={() => { game.leave(); void disconnect(); }} title="Disconnect wallet">{short(me.toBase58())} ✕</button>}
        {!me ? <><h2>Sign in to play</h2><ConnectButtons /></>
          : game.phase === "waiting" ? <>
            <div className="qm-spinner" aria-hidden />
            <h2>{rival ? "Waiting for your friend…" : "Waiting for a player…"}</h2>
            <p className="qm-deck">{rival ? `Only ${short(rival)} can join` : "Your trial deck is in the lobby"}</p>
            <p>{rival ? "Ask them to open Friends and accept. Stay on this screen until they do." : "Stay on this screen. The fight starts as soon as another player joins."}</p>
            {d && <p className="gs-note">{d.hostStake > 0n ? `Your bet: ${fmtUsd(d.hostStake)} tUSD. You get it back if the other player does not bet.` : "This match is just for rank."}</p>}
            {rival && <button className="cm-btn cm-play qm-btn" onClick={copy}>{copied ? "COPIED" : "COPY LINK"}</button>}
            <button className="cm-btn cm-collection qm-btn" onClick={game.cancel}>LEAVE LOBBY</button>
          </>
          : !idle ? <>
            <div className="qm-spinner" aria-hidden />
            <h2 role="status">{STEPS[game.phase]}</h2>
            <p>{game.phase === "betting" ? "Approve the bet in your wallet, then the match. Your moves need no approval." : game.phase === "signing" ? "This is the only approval. Your moves need none." : "This takes a few seconds."}</p>
          </>
          : children({ me: me.toBase58(), lobbies, play: game.play, error: null, stake })}
        {error}
      </section>
      {settings && <SettingsSheet onClose={() => setSettings(false)} quickPlay={
        <div className="settings-row settings-quick"><div className="settings-text"><b>⚡ Quick play <span className="settings-badge on">ON</span></b><small>Always on here. You approve the match once, and a throwaway key that can only play that match sends your moves.</small></div></div>
      } />}
      <p className="qm-foot">Solana devnet{region ? ` · ${region.country} rollup, ${region.ms} ms away` : ""}</p>
    </div>
  );
}
