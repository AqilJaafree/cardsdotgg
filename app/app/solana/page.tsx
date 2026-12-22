"use client";
import { useMemo } from "react";
import HomeScreen from "@/components/game/HomeScreen";
import { MenuView, type MenuProps } from "@/components/game/MenuView";
import PracticeDuel from "@/components/game/PracticeDuel";
import { useCards } from "@/components/solana/Cards";
import { WalletButton } from "@/components/solana/WalletButton";
import { defaultArt } from "@/lib/game/duel";
import { starterSetup, type Setup } from "@/lib/game/duelEngine";
import { STARTER_PICS, hpBonus } from "@/lib/game/pictures";

function Menu(props: MenuProps) {
  const own = useCards().cards?.decks[props.tier];
  return <>
    <header className="site-header"><div className="header-right"><WalletButton /></div></header>
    <MenuView {...props} label={own ? "YOUR DECK" : undefined} pictures={own?.cards.slice(0, 3).map((id, i) => own.art[i] || defaultArt(id))} />
  </>;
}

/** Practice uses the player's saved deck when there is one, as on NEAR. */
function Practice({ tier, onExit }: { tier: number; onExit: () => void }) {
  const own = useCards().cards?.decks[tier];
  const setup = useMemo((): Setup => (own ? { lineup: own.cards, art: own.art, perk: own.art.map((a) => (a && !STARTER_PICS.has(a) ? hpBonus(a) : 0)), tier } : starterSetup(tier)), [own, tier]);
  return <PracticeDuel setup={setup} tier={tier} onExit={onExit} />;
}

/** The same home screen as the NEAR game. Connecting a wallet is optional here; the screens that need one ask for it. */
export default function SolanaHome() {
  return <HomeScreen Menu={Menu} Practice={Practice} />;
}
