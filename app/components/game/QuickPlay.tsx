"use client";
import { useWallet } from "@/lib/wallet";

/**
 * Quick play: your game moves send with no pop-up. It normally starts with matchmaking (same approval); turning it off or on
 * later is in Settings. This strip only offers it when a duel is already running without it. The key added to your account can
 * only call this game's move methods (no token transfers, no deposits) and you can turn it off at any time.
 */
export function QuickPlay() {
  const { session, accountId } = useWallet();
  // Once it is on, the only control is in Settings (the gear). This strip is just the offer.
  if (!accountId || session.active) return null;
  return (
    <div className="quick-box">
      <button className="quick-play" onClick={session.enable} disabled={session.busy}>
        ⚡ {session.busy ? "Waiting for your wallet…" : "Turn on quick play"}
        <small>Approve once, then every move sends with no pop-up. It can only play this game, never move your coins.</small>
      </button>
      {session.error && <p className="quick-err" role="alert">{session.error}</p>}
    </div>
  );
}

/** The quick play switch shown in Settings on NEAR. */
export function QuickPlaySetting({ inDuel = false }: { inDuel?: boolean }) {
  const { session, accountId } = useWallet();
  return (
    <div className="settings-row settings-quick">
      <div className="settings-text">
        <b>⚡ Quick play <span className={`settings-badge ${session.active ? "on" : ""}`}>{session.active ? "ON" : "OFF"}</span></b>
        <small>
          {session.active
            ? "Your moves and forfeit send with no wallet pop-ups. The key can only play this game, never move your coins."
            : "Every move asks your wallet. Turn it on once and moves send with no pop-ups."}
          {session.active && inDuel ? " If you turn it off during a fight, every move will ask your wallet." : ""}
        </small>
      </div>
      {session.active
        ? <button className="settings-btn" onClick={session.disable} disabled={session.busy || !accountId}>{session.busy ? "Waiting for your wallet…" : "Turn off quick play"}</button>
        : <button className="settings-btn on" onClick={session.enable} disabled={session.busy || !accountId}>{session.busy ? "Waiting for your wallet…" : "Turn on quick play"}</button>}
      {session.error && <small className="settings-err" role="alert">{session.error}</small>}
    </div>
  );
}
