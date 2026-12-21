import { decks } from "./catalog";

/** The 24 pictures printed on the starter decks. A deck can always use them, and they give no perk. */
export const STARTER_PICS = new Set<number>(decks.flatMap((d) => [...d.cards]));

/** Max-HP perk, in percent, of a picture unlocked from a pack. Mirrors `hp_bonus_pct` in near/game/src/collection.rs. */
export const hpBonus = (pic: number) => ((pic >= 1 && pic <= 22) || (pic >= 103 && pic <= 108) ? 5 : (pic >= 23 && pic <= 42) || (pic >= 109 && pic <= 116) ? 2 : 0);

/** The rarity the game uses for a picture (same bands as the contract), which decides its perk. */
export const rarityName = (pic: number) => {
  const band = (pic >= 1 && pic <= 22) || (pic >= 103 && pic <= 108) ? "Rare" : (pic >= 23 && pic <= 42) || (pic >= 109 && pic <= 116) ? "Uncommon" : "Common";
  return pic >= 103 ? `Season ${band}` : band;
};
