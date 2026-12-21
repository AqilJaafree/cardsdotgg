import { Providers } from "@/components/Providers";
import AppShell from "@/components/game/AppShell";

/** Every NEAR page. The Solana game in app/solana has its own layout, so neither loads the other's wallet code. */
export default function NearLayout({ children }: { children: React.ReactNode }) {
  return <Providers><AppShell>{children}</AppShell></Providers>;
}
