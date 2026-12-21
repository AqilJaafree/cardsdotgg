"use client";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { BASE_RPC } from "@/lib/rollup/match";

/** Installed wallets (Phantom, Solflare, Backpack…) announce themselves, so there is no list to ship or maintain. */
const WALLETS: never[] = [];

export function SolanaProviders({ children }: { children: React.ReactNode }) {
  return <ConnectionProvider endpoint={BASE_RPC} config={{ commitment: "confirmed" }}>
    <WalletProvider wallets={WALLETS} autoConnect>{children}</WalletProvider>
  </ConnectionProvider>;
}
