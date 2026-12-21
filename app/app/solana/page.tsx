"use client";
import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import HoloCard from "@/components/game/HoloCard";
import type { MatchJson } from "@/lib/contracts";
import { cardById, decks } from "@/lib/game/catalog";
import { leaderboard, nearestRegions, type Region } from "@/lib/rollup/match";
import { TURN_SECS, decodeProfile, profileAddress, type Profile } from "@/lib/rollup/program";
import { useRollupDuel } from "@/lib/rollup/useRollupDuel";

const DuelScreen = dynamic(() => import("@/components/game/DuelScreen"), { ssr: false });
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const STEPS: Record<string, string> = { searching: "Looking for a player…", signing: "Approve once in your wallet", opening: "Opening your lobby…", playing: "Dealing the cards…" };

export default function SolanaGame() {
  const { connection } = useConnection();
  const { publicKey: me, signTransaction, wallets, wallet, select, connecting, disconnect } = useWallet();
  const game = useRollupDuel(connection, me, signTransaction);
  const [deck, setDeck] = useState(0);
  const [mounted, setMounted] = useState(false); // wallets exist only in the browser, so the server page must not differ
  const [region, setRegion] = useState<Region>();
  const [profile, setProfile] = useState<Profile | null>();
  const [top, setTop] = useState<Profile[]>();

  // Find the nearest rollup and load the battle screen while the player is still choosing a deck.
  useEffect(() => { setMounted(true); nearestRegions().then((r) => setRegion(r[0])).catch(() => {}); void import("@/components/game/DuelScreen"); }, []);
  const idle = game.phase === "idle";
  useEffect(() => {
    if (!idle && game.settled !== "saved") return;
    let live = true;
    leaderboard().then((t) => { if (live) setTop(t); }).catch(() => {});
    if (me) connection.getAccountInfo(profileAddress(me), "confirmed").then((i) => { if (live) setProfile(i ? decodeProfile(i.data) : null); }).catch(() => {});
    return () => { live = false; };
  }, [me, connection, idle, game.settled]);

  const d = game.duel;
  if (me && game.phase === "playing" && d) {
    const names = [d.host.toBase58(), d.guest.toBase58()];
    // The battle screen takes its names from a match record; only these fields are read.
    const match = { id: "", player_a: names[0], player_b: names[1] } as MatchJson;
    return <DuelScreen match={match} me={me.toBase58()} game={{
      duel: d.game, turnSecs: TURN_SECS,
      play: game.turn, forfeit: game.forfeit, claimTimeout: game.claimTimeout,
      labels: { mode: "Solana duel", opponent: "Online player", win: "Your rating goes up on Solana.", forfeit: "Quitting counts as a loss and lowers your rating." },
      result: {
        primary: <button className="ob-primary" onClick={() => { game.leave(); void game.play(deck); }}>Play again</button>,
        secondary: <button className="ob-play" onClick={game.leave}>Menu</button>,
        note: <small className="ob-reason" role="status">{game.settled === "saved" ? `Saved on Solana${profile ? ` · rating ${profile.rating}` : ""}` : game.settled === "late" ? "Solana is slow right now. Your result is kept and saves later." : "Saving the result on Solana…"}</small>,
      },
    }} />;
  }

  const info = decks[deck];
  const step = (n: number) => setDeck((deck + n + decks.length) % decks.length);
  const ready = !mounted ? [] : wallets.filter((w) => w.readyState === "Installed" || w.readyState === "Loadable");
  return (
    <div className="qm-screen">
      <header className="qm-top">
        <span className="qm-rating"><small>RATING</small><b>{me ? profile?.rating ?? 500 : "–"}</b></span>
        {me && <button className="gs-mini" onClick={() => { game.leave(); void disconnect(); }} title="Disconnect wallet">{short(me.toBase58())} ✕</button>}
      </header>

      <section className="qm-card">
        {game.phase === "waiting" ? <>
          <div className="qm-spinner" aria-hidden />
          <h2>Waiting for a player…</h2>
          <p>The fight starts by itself as soon as someone joins. Keep this tab open.</p>
          <button className="cm-btn cm-collection qm-btn" onClick={game.cancel}>LEAVE LOBBY</button>
        </> : !idle ? <>
          <div className="qm-spinner" aria-hidden />
          <h2 role="status">{STEPS[game.phase]}</h2>
          <p>{game.phase === "signing" ? "This is the only approval. Your moves need none." : "This takes a few seconds."}</p>
        </> : <>
          <div className="cm-fan">
            {[1, 0, 2].map((n, i) => { const c = cardById(info.cards[n]); return (
              <div key={n} className="cm-fan-card" style={{ "--i": i - 1 } as React.CSSProperties}><HoloCard rarity={c.rarity}><img src={c.src} alt={c.name} draggable={false} /></HoloCard></div>); })}
          </div>
          <div className="cm-picker" style={{ "--tier": info.color } as React.CSSProperties}>
            <button onClick={() => step(-1)} aria-label="Previous deck"><ChevronLeft size={22} strokeWidth={3} /></button>
            <span><small>YOUR DECK</small>{info.name.toUpperCase()}</span>
            <button onClick={() => step(1)} aria-label="Next deck"><ChevronRight size={22} strokeWidth={3} /></button>
          </div>
          {me ? <button className="cm-btn cm-play qm-btn" onClick={() => game.play(deck)}>PLAY</button>
            : ready.length ? ready.map((w) => <button key={w.adapter.name} className="cm-btn cm-play qm-btn" disabled={connecting} onClick={() => select(w.adapter.name)}>{connecting && wallet?.adapter.name === w.adapter.name ? "CONNECTING…" : w.adapter.name.toUpperCase()}</button>)
            : mounted && <p>Install a Solana wallet such as Phantom or Solflare, switch it to devnet, and reload this page.</p>}
          <small>{me ? "One approval, then every move is instant and free." : "Connect a wallet on Solana devnet to play."}</small>
        </>}
        {game.error && <p className="err" role="alert">{game.error}</p>}
      </section>

      {idle && !!top?.length && <section className="qm-card gs-card">
        <h3>Top players</h3>
        {top.map((p, i) => <div className="gs-stat" key={p.player.toBase58()}><span>{i + 1}. {me?.equals(p.player) ? "You" : short(p.player.toBase58())}</span><span>{p.wins}W {p.losses}L <b>{p.rating}</b></span></div>)}
      </section>}
      <p className="qm-foot">Solana devnet{region ? ` · ${region.country} rollup, ${region.ms} ms away` : ""}</p>
    </div>
  );
}
