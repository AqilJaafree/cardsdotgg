"use client";
import { A } from "@/lib/contracts";
import { defaultArt, type DeckCardsJson } from "@/lib/game/duel";
import { useDecks } from "@/lib/useDecks";
import { useView } from "@/lib/useView";
import { MenuView, type MenuProps } from "./MenuView";

/** The NEAR main menu: the shared menu with the player's own deck. */
export function MainMenu(props: MenuProps) {
  const { tier } = props;
  // Your real deck of this type, if you have one. Without it the menu shows the fixed trial deck, which is not yours.
  const { decks: chainDecks } = useDecks();
  const mine = chainDecks.find((d) => !d.retired && d.tier === tier);
  const saved = useView<DeckCardsJson>(A.game, "get_deck_cards", mine ? { deck_id: String(mine.id) } : undefined, { enabled: !!mine });
  const pictures = saved.data?.cards.slice(0, 3).map((id, i) => saved.data!.art[i] || defaultArt(id));
  return <MenuView {...props} label={mine ? `YOUR TRIAL DECK #${mine.id}` : undefined} pictures={pictures} />;
}
