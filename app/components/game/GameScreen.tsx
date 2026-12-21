"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Gate } from "@/components/NotDeployed";
import { useChain } from "@/lib/game/chain";

/** The arcade's own row of tabs. */
export const ARCADE_TABS: [string, string][] = [["/arcade", "ARCADE"], ["/market", "MARKET"]];

/** Shared full-screen layout for the wallet pages: same look as Battle and the leaderboard, one row of tabs. */
export function GameScreen({ title, children, tabs }: { title: string; children: React.ReactNode; tabs?: [string, string][] }) {
  const path = usePathname();
  const chain = useChain(), to = (href: string) => chain.prefix + href;
  return (
    <div className="qm-screen">
      <header className="qm-top">
        <Link className="cm-btn qm-back" href={to("") || "/"}>◀ MENU</Link>
        <Link className="cm-square" href={to("/leaderboard")} aria-label="Leaderboard">🏆</Link>
      </header>
      <h1 className="gs-title">{title}</h1>
      <nav className="gs-tabs" aria-label="Sections">
        {(tabs ?? chain.tabs).map(([href, name]) => <Link key={href} href={to(href)} className={`gs-tab ${path === to(href) ? "on" : ""}`}>{name}</Link>)}
      </nav>
      <Gate>{children}</Gate>
      <p className="qm-foot">{chain.foot}</p>
    </div>
  );
}
