"use client";
import { useState } from "react";
import { DeckCarousel } from "@/components/game/DeckCarousel";
import { GameScreen } from "@/components/game/GameScreen";
import { SendButton } from "@/components/solana/SendButton";
import { useYield } from "@/components/solana/useYield";
import { fmtUsd, parseAmount } from "@/lib/contracts";
import { POOLS, poolUrl } from "@/lib/rollup/meteora";
import { MAX_DECKS, MIN_DEPOSIT, claimCoins, openYieldDeck } from "@/lib/rollup/vault";

const QUICK = ["10", "50", "100", "500"];

/** The NEAR game's Get Coins page. Solana has one test coin, tUSD. */
export default function GetCoins() {
  const { coins, vault, yearly, error } = useYield();
  const [tier, setTier] = useState(0), [amt, setAmt] = useState("10");
  const wait = Math.ceil(((coins?.nextClaimAt ?? 0) - Date.now() / 1000) / 3600);
  const amount = parseAmount(amt, 6), balance = coins?.balance ?? 0n, slot = coins?.freeSlot;
  const why = !coins ? "" : slot === undefined ? `You have ${MAX_DECKS} decks, the most allowed. Cash one out first.` : amount > balance ? "You don’t have that many coins. Claim some first." : "";
  return (
    <GameScreen title="GET COINS">
      {coins && !vault && <section className="qm-card gs-card"><h2>Opening soon</h2><p>Yield decks are not open on Solana yet.</p></section>}
      {!coins && error && <p className="err" role="alert">Could not reach Solana. Trying again…</p>}
      <section className="qm-card gs-card">
        <h2><span className="gs-step">1</span>Free coins</h2>
        <p>Grab free test coins to play with. You can claim again every 24 hours.</p>
        <div className="gs-wallet" aria-label="Your coins"><span className="gs-coin usd"><i aria-hidden>$</i><b>{coins ? fmtUsd(balance) : "…"}</b><small>tUSD</small></span></div>
        <SendButton label={wait > 0 ? `CLAIM IN ${wait}H` : "CLAIM FREE COINS"} disabled={!vault || wait > 0} build={(me) => [claimCoins(me)]} />
        <p className="gs-note">You also need a little devnet SOL for network fees. Get it free at <a href="https://faucet.solana.com" target="_blank" rel="noreferrer">faucet.solana.com</a>.</p>
      </section>

      <section className="qm-card gs-card">
        <h2><span className="gs-step">2</span>Make your deck</h2>
        <p>Put coins in to get a deck. The deck keeps earning rewards while you play. You can cash out any time.</p>
        <DeckCarousel tier={tier} onTier={setTier} yearly={yearly} />
        <input className="gs-amount" value={amt} onChange={(e) => setAmt(e.target.value)} inputMode="decimal" aria-label="Amount of tUSD" />
        <div className="gs-quick">
          {QUICK.map((v) => <button key={v} className={amt === v ? "on" : ""} onClick={() => setAmt(v)}>{v}</button>)}
          <button onClick={() => setAmt((Number(balance) / 1e6).toString())}>MAX</button>
        </div>
        <p className="gs-note">Minimum: 10 tUSD.</p>
        <SendButton label="MAKE MY DECK" disabled={!vault || slot === undefined || amount < MIN_DEPOSIT || amount > balance} build={(me) => [openYieldDeck(me, slot!, tier, amount)]} />
        {why && <p className="gs-warn">{why}</p>}
        <p className="gs-note">
          Rewards are test coins paid from the game’s pot. The rate follows the <a href={poolUrl(POOLS[tier])} target="_blank" rel="noreferrer">{POOLS[tier].name} pool on Meteora</a>, up to 50% a year
          {vault ? `, last updated ${new Date(vault.updatedAt * 1000).toLocaleString()}` : ""}. Your coins are not put into the pool.
        </p>
      </section>
    </GameScreen>
  );
}
