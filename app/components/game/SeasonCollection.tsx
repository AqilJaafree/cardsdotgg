"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Gift, Send, Sparkles, Truck } from "lucide-react";
import { readable } from "@/lib/errors";
import HoloCard from "./HoloCard";
import dynamic from "next/dynamic";
import type { TheaterCard } from "./CardTheater";
import { useChain, type SeasonCards } from "@/lib/game/chain";
import { SEASON } from "@/lib/game/catalog";
import { rwaCards, type RwaCard, type RwaTokenJson } from "@/lib/game/rwa";

const CardTheater = dynamic(() => import("./CardTheater"), { ssr: false });

/** The chain's season. Only rendered where the chain has one. */
const useSeason = (): SeasonCards => useChain().season!.useCards();

/** The photo of a physical card as the card theater shows it. */
const theaterCard = (c: RwaCard, t?: RwaTokenJson): TheaterCard => ({ src: c.src, name: c.name, rarity: `${c.set} ${String(c.number).padStart(3, "0")} · token #${c.id}${t?.redeemed ? " · redeemed" : ""}` });

/** Season stats, in the same cream panel as the base collection's stats. */
export function SeasonStats() {
  const data = useSeason(), chain = useChain();
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => { const t = setInterval(() => setNow(Date.now() / 1000), 60000); return () => clearInterval(t); }, []);
  const days = data.info ? Math.max(0, Math.ceil((data.info.end - now) / 86400)) : 0;
  const ended = !!data.info && now >= data.info.end;
  return <div className="collection-stats">
    <div><b>{data.mine.size}<small>/ {data.stock?.total ?? rwaCards.length}</small></b><span>CARDS COLLECTED</span></div>
    <div><b>{data.stock?.remaining ?? "–"}</b><span>LEFT IN PACKS</span></div>
    <div><b>{SEASON.name}</b><span>{!data.info ? "SEASON" : ended ? "SEASON ENDED" : `SEASON · ${days} DAYS LEFT`}</span></div>
    <p>Real {SEASON.name} cards held in the vault. Each one exists once and is tokenized on {chain.name}.<br />Keep yours, or send it to another player.</p>
  </div>;
}

/** The 23 physical cards in the collection grid style: yours, pulled by someone else, still in packs, or redeemed. */
export function SeasonGrid({ query, onlyOwned, onOnlyOwned }: { query: string; onlyOwned: boolean; onOnlyOwned: (v: boolean) => void }) {
  const data = useSeason(), chain = useChain();
  const byId = new Map((data.all ?? []).map((t) => [t.id, t]));
  const [inspect, setInspect] = useState<TheaterCard | null>(null);
  const [busy, setBusy] = useState<number | null>(null), [msg, setMsg] = useState("");
  const list = rwaCards.filter((c) => c.name.toLowerCase().includes(query.toLowerCase()) && (!onlyOwned || data.mine.has(c.id)));

  async function run(id: number, action: () => Promise<void>, done: string) {
    setBusy(id); setMsg("");
    try { await action(); setMsg(done); data.refetch(); }
    catch (e) { setMsg(readable((e as Error)?.message ?? String(e))); }
    setBusy(null);
  }
  const send = (c: RwaCard) => { const to = window.prompt(`Send ${c.name} to which ${chain.name} account?`)?.trim(); if (to) run(c.id, () => data.send(c.id, to), `${c.name} was sent to ${to}.`); };
  const redeem = (c: RwaCard) => { if (data.redeem && window.confirm(`Redeem ${c.name}? ${data.redeem.ask}`)) run(c.id, () => data.redeem!.run(c.id), `${c.name} was redeemed.`); };

  return <>
    <div className="collection-subbar"><span>{list.length} cards</span><label><input type="checkbox" checked={onlyOwned} onChange={(e) => onOnlyOwned(e.target.checked)} />Collected only</label></div>
    {msg && <p className="season-msg" role="status">{msg}</p>}
    <div className="collection-grid">{list.map((c) => {
      const t = byId.get(c.id), yours = data.mine.has(c.id);
      const badge = t?.redeemed ? <span className="uncollected">Redeemed</span>
        : yours ? <span className="owned-count">Yours</span>
        : t?.owner ? <span className="uncollected">Pulled</span>
        : <span className="uncollected trial">In packs</span>;
      return <div key={c.id} className="season-cell">
        <button className={`collection-card holo ${yours ? "owned" : "unowned"}`} onClick={() => setInspect(theaterCard(c, t))}>
          <div className="collection-image"><HoloCard rarity="Holo Rare"><img src={c.src} alt={c.name} loading="lazy" /></HoloCard>{badge}</div>
          <div><b>{c.name}</b><span>{String(c.number).padStart(3, "0")}</span></div>
          <small><Sparkles size={10} /> {c.set} · token #{c.id}</small>
        </button>
        {yours && !t?.redeemed && <div className="season-actions">
          {data.waiting === c.id && data.collect ? <button disabled={busy !== null} onClick={() => run(c.id, data.collect!, `${c.name} is in your wallet.`)}><Gift size={13} />Collect</button> : <>
            <button disabled={busy !== null} onClick={() => send(c)}><Send size={13} />Send</button>
            {data.redeem && <button disabled={busy !== null} onClick={() => redeem(c)}><Truck size={13} />Redeem</button>}
          </>}
        </div>}
      </div>;
    })}</div>
    {!list.length && <div className="empty-collection"><Sparkles size={26} /><h2>{onlyOwned ? "No season cards yet." : "No cards found."}</h2><p>{onlyOwned ? "Every season pack holds one real card." : "Try another name."}</p><Link className="subtle-button" href={chain.prefix + "/packs?tab=season"}>Open a season pack</Link></div>}
    {inspect && <CardTheater ids={[0]} cards={[inspect]} title={`${SEASON.name} season`} inspection onDone={() => setInspect(null)} />}
  </>;
}
