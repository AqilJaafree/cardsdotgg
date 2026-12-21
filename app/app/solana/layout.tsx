import type { Metadata } from "next";
import { SolanaProviders } from "@/components/solana/SolanaProviders";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: `${BRAND} on Solana`, description: "Real-time card duels on Solana, played on a MagicBlock Ephemeral Rollup." };

/** The Solana game: its own wallet, no NEAR code. */
export default function SolanaLayout({ children }: { children: React.ReactNode }) {
  return <>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Lilita+One&display=swap" />
    <SolanaProviders>{children}</SolanaProviders>
  </>;
}
