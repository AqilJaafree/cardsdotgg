"use client";
import { useMemo } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Transaction } from "@solana/web3.js";

/** The one network this game runs on. */
const CHAIN = "solana:devnet";

/** The parts of a Wallet Standard wallet used here. */
type Account = { address: string };
type StandardWallet = {
  accounts: readonly Account[];
  features: { "solana:signTransaction"?: { signTransaction: (input: { account: Account; chain: string; transaction: Uint8Array }) => Promise<readonly { signedTransaction: Uint8Array }[]> } };
};

/**
 * Signs with the connected wallet and tells it the transaction is for devnet. The wallet adapter's own
 * `signTransaction` leaves the network out, and Solflare then assumes mainnet and refuses to sign.
 */
export function useSigner(): ((tx: Transaction) => Promise<Transaction>) | undefined {
  const { publicKey, wallet, signTransaction } = useWallet();
  return useMemo(() => {
    if (!publicKey || !signTransaction) return undefined;
    const standard = (wallet?.adapter as { wallet?: StandardWallet } | undefined)?.wallet;
    const feature = standard?.features["solana:signTransaction"];
    if (!standard || !feature) return signTransaction;
    return async (tx) => {
      const account = standard.accounts.find((a) => a.address === publicKey.toBase58());
      if (!account) throw new Error("Your wallet switched accounts. Connect it again.");
      const transaction = new Uint8Array(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
      const [signed] = await feature.signTransaction({ account, chain: CHAIN, transaction });
      return Transaction.from(signed.signedTransaction);
    };
  }, [publicKey, wallet, signTransaction]);
}
