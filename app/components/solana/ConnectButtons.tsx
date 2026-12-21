"use client";
import { useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";

/** One button for each installed Solana wallet. */
export function ConnectButtons() {
  const { wallets, wallet, select, connecting } = useWallet();
  const [mounted, setMounted] = useState(false); // wallets exist only in the browser, so the server page must not differ
  useEffect(() => setMounted(true), []);
  const ready = !mounted ? [] : wallets.filter((w) => w.readyState === "Installed" || w.readyState === "Loadable");
  return <>
    {ready.length ? ready.map((w) => <button key={w.adapter.name} className="cm-btn cm-play qm-btn" disabled={connecting} onClick={() => select(w.adapter.name)}>{connecting && wallet?.adapter.name === w.adapter.name ? "CONNECTING…" : w.adapter.name.toUpperCase()}</button>)
      : mounted && <p>Install a Solana wallet such as Phantom or Solflare, switch it to devnet, and reload this page.</p>}
    <small>Connect a wallet on Solana devnet to play.</small>
  </>;
}
