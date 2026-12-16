import type { Address } from "@mini-drift/domain";
import { type Hash, type Hex, createTestClient, createWalletClient, http } from "viem";
import { base } from "viem/chains";

export interface TxRequest {
  readonly to: Address;
  readonly data: Hex;
  readonly value?: bigint;
  /** Pin the nonce so a retried send replaces, never duplicates, the original. */
  readonly nonce?: number;
}

/** How transactions leave the vault. Production would be a KMS signer or a Safe module; here it is Anvil impersonation. */
export interface Sender {
  readonly address: Address;
  send(tx: TxRequest): Promise<Hash>;
}

/**
 * Anvil-only. No private key exists anywhere: the fork accepts eth_sendTransaction
 * from any address after anvil_impersonateAccount.
 */
export async function impersonatedSender(rpcUrl: string, vault: Address): Promise<Sender> {
  const wallet = createWalletClient({ account: vault, chain: base, transport: http(rpcUrl) });
  await createTestClient({ mode: "anvil", chain: base, transport: http(rpcUrl) }).impersonateAccount({ address: vault });
  return {
    address: vault,
    send: (tx) =>
      wallet.sendTransaction({
        to: tx.to,
        data: tx.data,
        ...(tx.value !== undefined ? { value: tx.value } : {}),
        ...(tx.nonce !== undefined ? { nonce: tx.nonce } : {}),
      }),
  };
}
