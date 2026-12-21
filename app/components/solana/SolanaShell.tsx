"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Gamepad2, Layers, LogOut, Store, Swords, Vault } from "lucide-react";
import { useWallet } from "@solana/wallet-adapter-react";
import { ConnectButtons } from "./ConnectButtons";

const LINKS = [["/solana", "Arena", Swords], ["/solana/arcade", "Arcade", Gamepad2], ["/solana/market", "Market", Store], ["/solana/collection", "Collection", Layers], ["/solana/decks", "Vault", Vault]] as const;

/** The same frame as the NEAR pages (components/game/AppShell.tsx), with a sign-in card until a wallet is connected. */
export function SolanaShell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { publicKey, disconnect } = useWallet();
  if (!publicKey) {
    return (
      <div className="qm-screen">
        <header className="qm-top"><Link className="cm-btn qm-back" href="/solana">◀ MENU</Link></header>
        <section className="qm-card"><h2>Sign in to play</h2><p>Your cards, tickets and decks live on Solana, so you need a wallet here.</p><ConnectButtons /></section>
        <p className="qm-foot">Solana devnet</p>
      </div>
    );
  }
  const a = publicKey.toBase58();
  const nav = (size: number) => LINKS.map(([href, name, Icon]) => <Link key={href} href={href} className={path === href ? "active" : ""}><Icon size={size} /><span>{name}</span></Link>);
  return <>
    <header className="site-header">
      <Link className="brand-lockup" href="/solana" aria-label="Cardsdotgg home"><span className="brand-icon"><Layers size={23} strokeWidth={1.7} /></span><b>Cardsdotgg</b></Link>
      <nav className="desktop-nav" aria-label="Main navigation">{nav(16)}</nav>
      <div className="header-right"><span className="network-label"><span />SOLANA DEVNET</span><button className="wallet-button" onClick={() => void disconnect()} title="Disconnect wallet"><LogOut size={15} /><span>{a.slice(0, 4)}…{a.slice(-4)}</span></button></div>
    </header>
    <main className="game-main">{children}</main>
    <nav className="mobile-nav" aria-label="Mobile navigation">{nav(20)}</nav>
  </>;
}
