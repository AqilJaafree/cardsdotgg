"use client";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Copy, Droplets, LogOut, Wallet, X } from "lucide-react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { ConnectButtons } from "./ConnectButtons";

const FAUCET = "https://faucet.solana.com";

/** The NEAR game's wallet button and sheet (components/game/AppShell.tsx), for Solana wallets. */
export function WalletButton() {
  const { connection } = useConnection();
  const { publicKey, disconnect } = useWallet();
  const [open, setOpen] = useState(false), [copied, setCopied] = useState(false), [balance, setBalance] = useState<string | null>(null);
  const address = publicKey?.toBase58();
  useEffect(() => { setOpen(false); }, [address]); // connected or signed out: done here
  // Read when the sheet opens.
  useEffect(() => {
    if (!open || !publicKey) return;
    let live = true; setBalance(null);
    connection.getBalance(publicKey).then((b) => { if (live) setBalance((b / 1e9).toFixed(3)); }).catch(() => {});
    return () => { live = false; };
  }, [open, publicKey, connection]);
  const copy = () => { if (address) navigator.clipboard?.writeText(address).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {}); };
  return <>
    <button className="wallet-button" onClick={() => setOpen(true)}><Wallet size={15} /><span>{address ? `${address.slice(0, 4)}…${address.slice(-4)}` : "Connect wallet"}</span><ChevronDown size={12} /></button>
    {open && createPortal(<div className="modal-backdrop" onClick={() => setOpen(false)}><section className="confirmation wallet-dialog wd" role="dialog" aria-modal="true" aria-label="Wallet" onClick={(e) => e.stopPropagation()}>
      <button className="wd-close" onClick={() => setOpen(false)} aria-label="Close wallet"><X size={18} strokeWidth={3} /></button>
      <span className="wd-icon"><Wallet size={26} strokeWidth={2.4} /></span>
      <h2>{address ? "Your wallet" : "Connect your wallet"}</h2>
      <p>Your Solana wallet plays matches, opens packs and holds your cards. Devnet SOL is free and has no real value.</p>
      {address ? <>
        <div className="wd-acct"><span className="wd-net">DEVNET</span><code title={address}>{address}</code><button className="wd-copy" onClick={copy} aria-label="Copy address">{copied ? <Check size={15} /> : <Copy size={15} />}{copied ? "Copied" : "Copy"}</button></div>
        <div className="wd-bal"><small>Balance</small><b>{balance ?? "…"} <i>SOL</i></b>{balance !== null && Number(balance) < 0.02 && <span className="wd-low">Low: top up for fees</span>}</div>
        <a className="cm-btn cm-packs wd-btn" href={FAUCET} target="_blank" rel="noreferrer" onClick={copy}><Droplets size={20} />GET DEVNET SOL</a>
        <small className="wd-hint">Opens Solana’s official faucet. Your address is copied: paste it there.</small>
        <button className="cm-btn cm-collection wd-btn" onClick={() => void disconnect()}><LogOut size={18} />SIGN OUT</button>
      </> : <ConnectButtons />}
    </section></div>, document.body)}
  </>;
}
