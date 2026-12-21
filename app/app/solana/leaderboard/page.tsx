"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { leaderboard } from "@/lib/rollup/match";
import type { Profile } from "@/lib/rollup/program";

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** Every player who has finished a match on Solana, ranked by rating. */
export default function SolanaLeaderboard() {
  const { publicKey: me } = useWallet();
  const [rows, setRows] = useState<Profile[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const load = () => leaderboard(200).then((r) => { if (live) { setRows(r); setFailed(false); } }).catch(() => { if (live) setFailed(true); });
    void load();
    const t = setInterval(load, 10_000);
    return () => { live = false; clearInterval(t); };
  }, []);

  return (
    <div className="qm-screen lb-screen">
      <header className="qm-top">
        <Link className="cm-btn qm-back" href="/solana">◀ MENU</Link>
        <Link className="cm-btn cm-play qm-back" href="/solana/play">BATTLE</Link>
      </header>
      <h1 className="lb-title">LEADERBOARD</h1>
      <section className="qm-card lb-card">
        {!rows && <p>{failed ? "Can't reach Solana right now. Trying again…" : "Loading ratings from Solana…"}</p>}
        {rows?.length === 0 && <p>No matches yet. Be the first: tap Battle.</p>}
        <ol className="lb-list">
          {rows?.map((p, i) => {
            const mine = !!me?.equals(p.player);
            return (
              <li key={p.player.toBase58()} className={`${mine ? "me" : ""} ${i < 3 ? `top top-${i + 1}` : ""}`}>
                <span className="lb-rank">{i < 3 ? ["🥇", "🥈", "🥉"][i] : i + 1}</span>
                <span className="lb-who">{mine ? "You" : short(p.player.toBase58())}<small>{p.wins}W · {p.losses}L{p.draws ? ` · ${p.draws}D` : ""}</small></span>
                <b className="lb-rating">{p.rating}</b>
              </li>
            );
          })}
        </ol>
      </section>
      <p className="qm-foot">Elo ratings stored on Solana devnet</p>
    </div>
  );
}
