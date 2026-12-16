import { type Address, type Allocation, type AssetId, type Holdings, type TokenAmount, tokenAmount } from "@mini-drift/domain";
import { erc20Abi } from "./abi";
import type { ChainClient } from "./client";

/**
 * Reads every allocation asset's ERC-20 balance at one block, so the snapshot is consistent.
 * ETH is held as WETH (the asset registry maps ETH to WETH); native ETH is gas money, not portfolio.
 */
export async function readHoldings(
  client: ChainClient,
  vault: Address,
  allocation: Allocation,
  blockNumber?: bigint,
): Promise<{ holdings: Holdings; blockNumber: bigint }> {
  const block = blockNumber ?? (await client.getBlockNumber());
  const results = await client.multicall({
    allowFailure: false,
    blockNumber: block,
    contracts: allocation.map((e) => ({ address: e.asset.address, abi: erc20Abi, functionName: "balanceOf" as const, args: [vault] as const })),
  });
  const holdings = new Map<AssetId, TokenAmount>();
  allocation.forEach((e, i) => {
    const raw = results[i];
    if (typeof raw !== "bigint") throw new Error(`balanceOf ${e.asset.id} returned ${String(raw)}`);
    holdings.set(e.asset.id, tokenAmount(raw, e.asset.decimals));
  });
  return { holdings, blockNumber: block };
}
