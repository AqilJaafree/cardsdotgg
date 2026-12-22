"use client";
import { useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { GameScreen } from "@/components/game/GameScreen";
import MatchScreen, { short, type Before } from "@/components/solana/MatchScreen";
import { TIERS, fmtUsd } from "@/lib/contracts";
import { isOpen } from "@/lib/rollup/match";

const account = (s: string) => { try { return new PublicKey(s); } catch { return undefined; } };

function Friends({ me, lobbies, play, error, stake }: Before) {
  const [deck, setDeck] = useState(0), [friend, setFriend] = useState(""), [copied, setCopied] = useState(false);
  const rival = friend ? account(friend) : undefined;
  const problem = !friend ? "" : !rival ? "That doesn’t look like a Solana address." : rival.toBase58() === me ? "That’s your own address." : "";
  const copy = () => { navigator.clipboard?.writeText(me).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {}); };
  return (
    <GameScreen title="FRIENDS">
      <section className="qm-card gs-card">
        <h2>Challenge a friend</h2>
        <select value={deck} onChange={(e) => setDeck(Number(e.target.value))} aria-label="Your deck">
          {TIERS.map((t, i) => <option key={t} value={i}>{t} trial deck</option>)}
        </select>
        <input placeholder="Friend’s Solana address, or empty for anyone" value={friend} onChange={(e) => setFriend(e.target.value.trim())} aria-label="Friend’s Solana address" />
        {problem && <p className="gs-warn">{problem}</p>}
        <button className="cm-btn cm-play qm-btn" disabled={!!problem} onClick={() => play(deck, rival ? { rival } : {})}>{friend ? "SEND CHALLENGE" : "PLAY ANYONE"}</button>
        {error}
        <p className="gs-note">Your friend sees the challenge here while you wait in the lobby. {stake(deck) > 0n ? `Your bet is ${fmtUsd(stake(deck))} tUSD from your deck’s rewards, if you both can bet. Otherwise the match is just for rank.` : "This deck has no rewards to bet, so the match is just for rank."}</p>
        <button className="gs-mini" onClick={copy}>{copied ? "Copied" : `Copy my address (${short(me)})`}</button>
      </section>
      <section className="qm-card gs-card">
        <h2>Waiting now</h2>
        {!lobbies.length && <p className="gs-note">Nobody is waiting right now. This list updates by itself.</p>}
        <div className="gs-choices">{lobbies.map((l) => (
          <div className="gs-match" key={l.duel.toBase58()}>
            <div className="gs-match-top"><b>{short(l.state.host.toBase58())} {isOpen(l) ? "wants to battle" : "challenges you"}</b><span className={`gs-badge ${isOpen(l) ? "open" : "live"}`}>{isOpen(l) ? "OPEN" : "FOR YOU"}</span></div>
            <small>{TIERS[l.state.game.sides[0].tier]} deck · {l.state.hostStake > 0n ? `Bet: ${fmtUsd(l.state.hostStake)} tUSD${stake(deck) > 0n ? `, yours ${fmtUsd(stake(deck))}` : ", but your deck has none, so just for rank"}` : "just for rank"}</small>
            <button className="cm-btn cm-play qm-btn" onClick={() => play(deck, { lobby: l })}>ACCEPT</button>
          </div>
        ))}</div>
      </section>
    </GameScreen>
  );
}

export default function SolanaFriends() {
  return <MatchScreen>{(b) => <Friends {...b} />}</MatchScreen>;
}
