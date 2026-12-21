import { Providers } from "@/components/Providers";
import AppShell from "@/components/game/AppShell";
import { NearChain } from "@/components/near/NearChain";

/** Every NEAR page. The Solana game in app/solana has its own layout, so neither loads the other's wallet code. */
export default function NearLayout({ children }: { children: React.ReactNode }) {
  return <Providers><AppShell><NearChain>{children}</NearChain></AppShell></Providers>;
}
