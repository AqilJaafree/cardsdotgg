"use client";
import { useMemo } from "react";
import PracticeDuel, { PracticeLoading } from "./PracticeDuel";
import { A } from "@/lib/contracts";
import type { DeckCardsJson } from "@/lib/game/duel";
import { starterSetup, type Setup } from "@/lib/game/duelEngine";
import { STARTER_PICS, hpBonus, useCollection } from "@/lib/game/useCollection";
import { useDecks } from "@/lib/useDecks";
import { useView } from "@/lib/useView";
import { useWallet } from "@/lib/wallet";

/**
 * Practice: the real duel rules against the computer, with your own saved deck (your unlocked creatures, pictures and
 * perks) when you are signed in and have a deck of this type, otherwise the starter deck. Nothing is sent to the chain.
 */
export default function PracticeBattle({ tier, onExit }: { tier: number; onExit: () => void }) {
  const { accountId } = useWallet();
  const { decks, loaded } = useDecks(false);
  const mine = decks.find((d) => !d.retired && d.tier === tier);
  const saved = useView<DeckCardsJson>(A.game, "get_deck_cards", mine ? { deck_id: String(mine.id) } : undefined, { enabled: !!mine });
  const col = useCollection();
  const ready = !accountId || (loaded && (!mine || saved.data !== undefined || !!saved.error));

  // Your deck: the saved cards and pictures, with the HP perk of each picture unlocked from a pack.
  const setup: Setup = useMemo(() => {
    const d = saved.data;
    if (!d) return starterSetup(tier);
    return { lineup: d.cards, art: d.art, perk: d.art.map((a) => (a > 0 && col.pictures.has(a) && !STARTER_PICS.has(a) ? hpBonus(a) : 0)), tier };
  }, [saved.data, col.pictures, tier]);

  return ready ? <PracticeDuel setup={setup} tier={tier} onExit={onExit} /> : <PracticeLoading />;
}
