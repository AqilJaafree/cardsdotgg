"use client";
import { useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { useCards } from "./Cards";
import { explain } from "@/lib/rollup/program";

/** Sends one transaction with the player's wallet and says what went wrong. The NEAR pages use components/TxButton.tsx. */
export function SendButton({ label, build, disabled, onDone, tone = "" }: { label: string; build: (me: PublicKey) => TransactionInstruction[]; disabled?: boolean; onDone?: () => void; tone?: "soft" | "" }) {
  const { send } = useCards();
  const { publicKey: me } = useWallet();
  const [state, setState] = useState<"idle" | "busy" | "done">("idle"), [err, setErr] = useState("");
  const run = async () => {
    if (!me) return;
    setState("busy"); setErr("");
    try { await send(...build(me)); setState("done"); onDone?.(); } catch (e) { setErr(explain(e)); setState("idle"); }
  };
  return (
    <div className={`tx ${tone}`}>
      <button disabled={disabled || !me || state === "busy"} onClick={run}>{state === "busy" ? "Confirm in wallet…" : label}</button>
      {state === "done" && <p className="gs-note" role="status">✓ Confirmed</p>}
      {err && <p className="err" role="alert">{err}</p>}
    </div>
  );
}
