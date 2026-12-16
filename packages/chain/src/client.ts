import { type PublicClient, createPublicClient, http } from "viem";
import { base } from "viem/chains";

export type ChainClient = PublicClient;

export function chainClient(rpcUrl: string): ChainClient {
  // Base, whether the real network or an Anvil fork of it (same chain id 8453).
  // cacheTime 0: viem caches eth_blockNumber for ~4s by default, which would let a balance read
  // right after a swap land on the pre-trade block. Verify must always see the latest state.
  return createPublicClient({ chain: base, cacheTime: 0, transport: http(rpcUrl, { retryCount: 2, timeout: 15_000 }) }) as ChainClient;
}
