import type { Address } from "@mini-drift/domain";
import { BaseError, ContractFunctionRevertedError, type Hash, encodeFunctionData } from "viem";
import { erc20Abi, quoterV2Abi, swapRouter02Abi } from "./abi";
import { BASE_UNISWAP, FEE_TIERS, type FeeTier } from "./addresses";
import type { ChainClient } from "./client";
import type { Sender } from "./sender";

export interface SwapRequest {
  readonly tokenIn: Address;
  readonly tokenOut: Address;
  readonly amountIn: bigint;
}

export interface Quote {
  readonly fee: FeeTier;
  readonly amountOut: bigint;
  readonly gasEstimate: bigint;
  readonly blockNumber: bigint;
}

const isRevert = (e: unknown): boolean =>
  e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError) !== null;

/** Quotes every fee tier at one block and returns the best. Tiers with no pool or no liquidity revert and are skipped. */
export async function quoteBest(client: ChainClient, req: SwapRequest, blockNumber?: bigint): Promise<Quote | null> {
  const block = blockNumber ?? (await client.getBlockNumber());
  const quotes = await Promise.all(
    FEE_TIERS.map(async (fee): Promise<Quote | null> => {
      try {
        const { result } = await client.simulateContract({
          address: BASE_UNISWAP.quoterV2,
          abi: quoterV2Abi,
          functionName: "quoteExactInputSingle",
          args: [{ tokenIn: req.tokenIn, tokenOut: req.tokenOut, amountIn: req.amountIn, fee, sqrtPriceLimitX96: 0n }],
          blockNumber: block,
        });
        return { fee, amountOut: result[0], gasEstimate: result[3], blockNumber: block };
      } catch (e) {
        if (isRevert(e)) return null;
        throw e; // transport errors must surface so the workflow step retries
      }
    }),
  );
  return quotes.reduce<Quote | null>((best, q) => (q && (!best || q.amountOut > best.amountOut) ? q : best), null);
}

export interface SwapCall extends SwapRequest {
  readonly fee: FeeTier;
  readonly minOut: bigint;
  readonly recipient: Address;
}

function swapArgs(c: SwapCall) {
  return [
    {
      tokenIn: c.tokenIn,
      tokenOut: c.tokenOut,
      fee: c.fee,
      recipient: c.recipient,
      amountIn: c.amountIn,
      amountOutMinimum: c.minOut,
      sqrtPriceLimitX96: 0n,
    },
  ] as const;
}

export type SimulationResult = { ok: true; amountOut: bigint } | { ok: false; reason: string };

/** eth_call of the exact swap the executor will send, from the vault, with the risk-checked minOut. */
export async function simulateSwap(client: ChainClient, from: Address, c: SwapCall): Promise<SimulationResult> {
  try {
    const { result } = await client.simulateContract({
      account: from,
      address: BASE_UNISWAP.swapRouter02,
      abi: swapRouter02Abi,
      functionName: "exactInputSingle",
      args: swapArgs(c),
    });
    return { ok: true, amountOut: result };
  } catch (e) {
    if (isRevert(e) || e instanceof BaseError) return { ok: false, reason: e instanceof BaseError ? e.shortMessage : String(e) };
    throw e;
  }
}

export const swapCalldata = (c: SwapCall) =>
  encodeFunctionData({ abi: swapRouter02Abi, functionName: "exactInputSingle", args: swapArgs(c) });

export async function allowance(client: ChainClient, token: Address, owner: Address, spender: Address): Promise<bigint> {
  return client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
}

/** Idempotent: sends nothing when the allowance already covers `amount`. */
export async function ensureAllowance(
  client: ChainClient,
  sender: Sender,
  token: Address,
  spender: Address,
  amount: bigint,
): Promise<Hash | null> {
  if ((await allowance(client, token, sender.address, spender)) >= amount) return null;
  const hash = await sender.send({
    to: token,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] }),
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`approve reverted: ${hash}`);
  return hash;
}
