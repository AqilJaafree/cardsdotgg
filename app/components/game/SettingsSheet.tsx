"use client";
import { useEffect } from "react";

/** Game settings: sound, forfeit, and on NEAR the quick play switch (`quickPlay`). Opens as a sheet over the screen. */
export function SettingsSheet({ onClose, sound, onForfeit, forfeitNote = "Quitting counts as a loss. Your opponent wins and the stake settles.", quickPlay }: { onClose: () => void; sound?: { on: boolean; toggle: () => void }; onForfeit?: () => void; forfeitNote?: string; quickPlay?: React.ReactNode }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
  return (
    <div className="settings-backdrop" onClick={onClose}>
      <section className="settings-sheet" role="dialog" aria-modal="true" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <header><h2>Settings</h2><button className="settings-x" onClick={onClose} aria-label="Close settings">✕</button></header>

        {quickPlay}

        {sound && (
          <div className="settings-row">
            <div className="settings-text"><b>🔊 Sound <span className={`settings-badge ${sound.on ? "on" : ""}`}>{sound.on ? "ON" : "OFF"}</span></b></div>
            <button className="settings-btn" onClick={sound.toggle}>{sound.on ? "Mute" : "Unmute"}</button>
          </div>
        )}
        {onForfeit && (
          <div className="settings-row settings-danger">
            <div className="settings-text"><b>🏳 Forfeit match</b><small>{forfeitNote}</small></div>
            <button className="settings-btn danger" onClick={onForfeit}>Forfeit match</button>
          </div>
        )}
        <button className="settings-btn done settings-close" onClick={onClose}>Done</button>
      </section>
    </div>
  );
}
