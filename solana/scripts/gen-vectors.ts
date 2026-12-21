// Plays random games with the app's duel engine (lib/game/duelEngine.ts) and writes every step to
// programs/duel/tests/fixtures/games.json, which tests/parity.rs replays in Rust.
// Run from app/: pnpm exec tsx ../solana/scripts/gen-vectors.ts
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { newDuel, play, starterSetup, type Roll, type Setup } from "../../app/lib/game/duelEngine";
import { hpBonus, STARTER_PICS } from "../../app/lib/game/pictures";
import type { DuelCard, DuelJson, Move } from "../../app/lib/game/duel";

const GAMES = 270, CUSTOM_FROM = 180, MAX_TURNS = 64;
const bytes = (label: string) => createHash("sha256").update(label).digest();
const roller = (b: Buffer): Roll => { let i = 0; return (n) => b.readUInt32LE((i++ % 8) * 4) % n; };
const card = (c: DuelCard) => [c.id, c.hp, c.max_hp, c.energy, c.atk_bonus, c.crit_bonus, c.widen, +c.halved, +c.used, c.shield_cd];
const snapshot = (d: DuelJson) => ({
  winner: d.winner ?? 255, mover: d.mover, turn: d.turn,
  sides: d.sides.map((s) => ({ points: s.points, faints: s.faints, turns: s.turns, active: card(s.active), bench: s.bench.map(card), hand: s.hand })),
});

/** A custom deck: any 8 creatures, each wearing a different picture or its own. */
function customSetup(label: string, tier: number): Setup {
  const order = (n: number, salt: string) => Array.from({ length: n }, (_, i) => i).sort((a, b) => bytes(`${label} ${salt} ${a}`).compare(bytes(`${label} ${salt} ${b}`)));
  const lineup = order(24, "cards").slice(0, 8);
  const art = order(102, "art").slice(0, 8).map((p, i) => (i % 3 ? p + 1 : 0));
  return { lineup, art, perk: art.map((a) => (a && !STARTER_PICS.has(a) ? hpBonus(a) : 0)), tier };
}

const games = [];
for (let g = 0; g < GAMES; g++) {
  const setups = [g % 3, Math.floor(g / 3) % 3].map((tier, i) => (g < CUSTOM_FROM ? starterSetup(tier) : customSetup(`deck ${g} ${i}`, tier)));
  const decks = setups.map((s) => [s.tier, s.lineup, s.art]);
  let d = newDuel(setups[0], setups[1], () => 0); // a speed tie goes to the host
  const start = snapshot(d), turns = [];
  for (let t = 0; d.winner === null && t < MAX_TURNS - 1; t++) {
    const pick = bytes(`choice ${g} ${t}`), random = bytes(`random ${g} ${t}`);
    const s = d.sides[d.mover], moves: Move[] = [];
    // Mix orders: retreat then attach, or attach then retreat when the bench card can still attack.
    if (pick[0] < 60 && s.active.energy >= 1 && s.bench.length) { const slot = pick[1] % s.bench.length; moves.push([3, slot], [0, 0]); }
    else {
      moves.push([0, 0]);
      const slot = s.bench.findIndex((b) => b.energy > 0);
      if (pick[0] > 200 && slot >= 0) moves.push([3, slot]);
    }
    let next = d;
    for (const m of moves) { const r = play(next, m); if ("refused" in r) throw new Error(r.refused); next = r.duel; }
    const attack: Move = next.sides[next.mover].active.energy >= 3 && pick[2] < 220 ? [2, 0] : [1, 0];
    const r = play(next, attack, roller(random));
    if ("refused" in r) throw new Error(r.refused);
    d = r.duel;
    turns.push({ moves: [...moves, attack], random: random.toString("hex"), after: snapshot(d) });
  }
  games.push({ decks, start, turns, log: d.log.map((e) => [e.action | (e.side << 2) | (+e.crit << 3) | (+e.dodged << 4) | (+e.ko << 5), e.arg, e.card, e.target, e.damage]) });
}
const used = new Set(games.flatMap((g) => g.log.map((e) => e[2])));
writeFileSync(new URL("../programs/duel/tests/fixtures/games.json", import.meta.url), JSON.stringify(games));
console.log(`${games.length} games, ${games.reduce((n, g) => n + g.turns.length, 0)} turns, ${used.size} of 24 cards acted, ${games.filter((g) => g.turns.at(-1)!.after.winner !== 255).length} finished`);
