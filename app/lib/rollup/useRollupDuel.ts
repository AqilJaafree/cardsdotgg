"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, type Transaction } from "@solana/web3.js";
import { RollupMatch, baseStatus, nearestRegions, openLobbies, sendBase, waitForRollup, type Lobby } from "./match";
import { ORACLE_SECS, RETRY_SECS, Status, cancelDuel, claimTimeout, decodeDuel, duelAddress, explain, finishDuel, forfeit, guestBet, joinDuel, openDuel, ping, playTurn, playerAddress, retryRoll, settleDuel, type RollupDuel } from "./program";
import { betOnRollup, deckToBet, loadCoins, unlock } from "./bets";
import type { Move } from "@/lib/game/duel";

type Sign = (tx: Transaction) => Promise<Transaction>;
/** What is needed to pick a match up again after a reload. The key can only play this one duel. */
type Saved = { url: string; duel: string; secret: number[]; host: boolean };
export type Phase = "idle" | "searching" | "betting" | "signing" | "opening" | "waiting" | "playing";

const store = {
  key: (me: PublicKey) => `cardsdotgg.rollup.${me.toBase58()}`,
  read(me: PublicKey): Saved | undefined { try { return JSON.parse(localStorage.getItem(this.key(me)) ?? "null") ?? undefined; } catch { return undefined; } },
  write(me: PublicKey, s?: Saved) { try { if (s) localStorage.setItem(this.key(me), JSON.stringify(s)); else localStorage.removeItem(this.key(me)); } catch { /* private mode: no resume */ } },
};
const over = (d: RollupDuel) => d.status === Status.finished || d.status === Status.cancelled;

/**
 * One tap to play. Joins a waiting lobby if there is one, otherwise opens one in the nearest region. Either way the
 * wallet signs once (twice for a guest who bets); after that a throwaway key signs every move and the match settles itself on Solana.
 */
export function useRollupDuel(base: Connection, me: PublicKey | null, sign: Sign | undefined) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [duel, setDuel] = useState<RollupDuel>();
  const [error, setError] = useState("");
  const [settled, setSettled] = useState<"saving" | "saved" | "late">("saving");
  const match = useRef<RollupMatch>();
  const run = useRef(0); // increases whenever the current match is dropped, so late async work can tell

  const drop = useCallback(() => {
    run.current++; match.current?.stop(); match.current = undefined;
    setDuel(undefined); setSettled("saving"); setPhase("idle");
  }, []);

  const attach = useCallback((m: RollupMatch) => {
    match.current?.stop(); match.current = m; setSettled("saving");
    m.onChange((d) => {
      // While an attack is resolving, keep showing the board from before it: the attack and its result animate together.
      if (!d.pending) setDuel(d);
      setPhase((p) => (d.status === Status.open ? (p === "opening" ? "waiting" : p === "idle" ? "waiting" : p) : "playing"));
    });
    m.start();
  }, []);

  // Leaving the screen closes the connection. The match itself is saved, so coming back picks it up.
  useEffect(() => () => { run.current++; match.current?.stop(); match.current = undefined; }, []);

  // Pick up a match after a reload.
  useEffect(() => {
    drop(); setError("");
    const saved = me && store.read(me);
    if (!me || !saved) return;
    const mine = run.current;
    const m = new RollupMatch(saved.url, new PublicKey(saved.duel), Keypair.fromSecretKey(Uint8Array.from(saved.secret)));
    m.refresh().then(() => {
      if (run.current !== mine || !m.state || over(m.state)) return;
      attach(m);
    }).catch(() => {});
    return drop;
  }, [me?.toBase58(), attach, drop]); // eslint-disable-line react-hooks/exhaustive-deps

  /** `rival` opens a challenge for that player only. `lobby` joins that lobby and nothing else. */
  const play = useCallback(async (deck: number, { rival, lobby: only }: { rival?: PublicKey; lobby?: Lobby } = {}) => {
    if (!me || !sign) return;
    drop(); setError(""); setPhase("searching");
    const mine = run.current;
    const session = Keypair.generate();
    let opening = false; // only opening a lobby costs SOL; joining is free
    try {
      const [regions, lobbies, cards, coins, funds] = await Promise.all([nearestRegions(), only ? [only] : rival ? [] : openLobbies(me), base.getAccountInfo(playerAddress(me), "confirmed").then((i) => !!i),
        loadCoins(base, me).catch(() => undefined), base.getBalance(me).catch(() => 0)]);
      if (run.current !== mine) return;
      const staked = deckToBet(coins, deck, Date.now() / 1000);
      let canBet = funds > 0.005 * LAMPORTS_PER_SOL; // a guest's bet is a transaction on Solana, and its account needs rent once
      for (const lobby of lobbies.slice(0, 2)) {
        const m = new RollupMatch(lobby.region.url, lobby.duel, session);
        try {
          let bet: number | undefined;
          if (staked && canBet && lobby.state.hostStake > 0n) {
            setPhase("betting"); canBet = false; // the deck is locked for this lobby now
            await sendBase(base, me, [...unlock(me, staked), guestBet(me, lobby.duel, staked.slot)], sign);
            if (await betOnRollup(m.connection, me, staked.slot, lobby.duel)) bet = staked.slot; // otherwise the match is just for rank
            if (run.current !== mine) return;
          }
          setPhase("signing");
          await m.send(joinDuel(me, lobby.duel, session.publicKey, deck, cards, bet), sign);
          if (run.current !== mine) return;
          store.write(me, { url: lobby.region.url, duel: lobby.duel.toBase58(), secret: [...session.secretKey], host: false });
          attach(m);
          return;
        } catch (e) {
          m.stop();
          // Someone else took the seat or the host left: try the next lobby. Anything else is a real problem.
          if (!/0x1772|0x1778|"Custom":600[28]/.test(String((e as Error)?.message)) || only) throw e;
        }
      }
      setPhase("signing"); opening = true;
      const region = regions[0], address = duelAddress(me, session.publicKey);
      const stuck = await unsettled(base, me);
      // A leftover settlement leaves no room in the transaction for a bet, and may be what frees the stake.
      const bet = stuck || !canBet ? undefined : staked;
      const ixs = openDuel(me, session.publicKey, deck, region.validator, { rival, cards, betSlot: bet?.slot });
      await sendBase(base, me, [...(stuck ? [stuck] : []), ...(bet ? unlock(me, bet) : []), ...ixs], async (tx) => { const signed = await sign(tx); if (run.current === mine) setPhase("opening"); return signed; });
      store.write(me, { url: region.url, duel: address.toBase58(), secret: [...session.secretKey], host: true });
      if (run.current !== mine) return;
      const m = new RollupMatch(region.url, address, session);
      await waitForRollup(m);
      if (run.current !== mine) return;
      setPhase("waiting"); attach(m);
      void m.send(ping(session.publicKey, address)).catch(() => {});
    } catch (e) {
      // Solana's error for an empty wallet does not say so, so look at the balance before showing it.
      const poor = opening && /simulation failed/i.test(String((e as Error)?.message)) && await base.getBalance(me).then((b) => b < 0.02 * LAMPORTS_PER_SOL).catch(() => false);
      if (run.current === mine) { setPhase("idle"); setError(explain(poor ? "insufficient funds" : e)); }
    }
  }, [me, sign, base, attach, drop]);

  // Housekeeping, all free and signed by the session key: keep the lobby alive, ask again for a late random number.
  useEffect(() => {
    if (phase !== "waiting" && phase !== "playing") return;
    const t = setInterval(() => {
      const m = match.current, d = m?.state;
      if (!m || !d) return;
      const now = Date.now() / 1000, key = m.session.publicKey;
      if (d.status === Status.open && now - d.game.last_move_at > 8) void m.send(ping(key, m.duel)).catch(() => {});
      if (d.status === Status.playing && d.pending) {
        if (now - d.game.last_move_at > ORACLE_SECS + 2) void m.send(claimTimeout(key, m.duel)).catch(() => {});
        else if (now - d.pendingSince > RETRY_SECS + 1) void m.send(retryRoll(key, m.duel)).catch(() => {});
      }
    }, 3000);
    return () => clearInterval(t);
  }, [phase]);

  // The match is over: send it back to Solana. The winner's browser goes first, the other one only if that fails.
  const status = duel?.status, winner = duel?.game.winner;
  useEffect(() => {
    const m = match.current;
    if (!m || !me || status !== Status.finished) return;
    let live = true;
    const side = m.state!.host.equals(me) ? 0 : 1;
    (async () => {
      const first = winner === side || (winner === 2 && side === 0);
      for (let i = 0; live && i < 30; i++) {
        if (i === (first ? 0 : 4) || i === 12) await m.send(finishDuel(m.session.publicKey, m.duel)).catch(() => {});
        await new Promise((r) => setTimeout(r, 1000));
        const at = await baseStatus(base, m.duel).catch(() => "rollup" as const);
        if (at === "settled" && live) { setSettled("saved"); store.write(me); return; }
      }
      if (live) setSettled("late"); // the saved match is picked up again by `unsettled` on the next Play
    })();
    return () => { live = false; };
  }, [status, winner, me, base]);

  /** Run a move and wait for the board to show it. Returns the refusal, if any. */
  const act = useCallback(async (build: (m: RollupMatch) => Parameters<RollupMatch["send"]>[0], done: (d: RollupDuel, turn: number) => boolean) => {
    const m = match.current;
    if (!m?.state) return "The match is still loading.";
    const turn = m.state.game.turn;
    try { await m.send(build(m)); await m.until((d) => done(d, turn)); }
    catch (e) { void m.refresh().catch(() => {}); return explain(e); }
  }, []);
  const turn = useCallback((moves: Move[]) => act((m) => playTurn(m.session.publicKey, m.duel, moves), (d, t) => over(d) || (!d.pending && d.game.turn > t)), [act]);
  const giveUp = useCallback(() => act((m) => forfeit(m.session.publicKey, m.duel), over), [act]);
  const timeout = useCallback(() => act((m) => claimTimeout(m.session.publicKey, m.duel), over), [act]);
  const cancel = useCallback(async () => {
    const m = match.current;
    if (m && me) {
      try { await m.send(cancelDuel(m.session.publicKey, m.duel)); await m.send(finishDuel(m.session.publicKey, m.duel)); }
      catch (e) { await m.refresh().catch(() => {}); if (m.state?.status === Status.playing) { setPhase("playing"); return; } setError(explain(e)); return; }
    }
    drop();
  }, [drop, me]);

  return { phase, duel, error, settled, play, turn, forfeit: giveUp, claimTimeout: timeout, cancel, leave: drop };
}

/**
 * The last match was never settled. If it is still on the rollup, ask for it again. If it came back to Solana but its
 * settlement was dropped, return the settlement to send along with the next transaction.
 */
async function unsettled(base: Connection, me: PublicKey) {
  const saved = store.read(me);
  if (!saved) return;
  const duel = new PublicKey(saved.duel);
  const at = await baseStatus(base, duel).catch(() => "settled" as const);
  if (at === "settled") return;
  if (at === "rollup") {
    const m = new RollupMatch(saved.url, duel, Keypair.fromSecretKey(Uint8Array.from(saved.secret)));
    await m.refresh().then(() => (m.state && over(m.state) ? m.send(finishDuel(m.session.publicKey, duel)) : undefined)).catch(() => {});
    return;
  }
  const info = await base.getAccountInfo(duel, "confirmed");
  const d = info && decodeDuel(info.data);
  return d && over(d) ? settleDuel(duel, d) : undefined;
}
