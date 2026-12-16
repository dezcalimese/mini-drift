import type { Address } from "@mini-drift/domain";
import { createTestClient, encodeFunctionData, http, parseEther } from "viem";
import { base } from "viem/chains";
import { wethAbi } from "./abi";
import { BASE_UNISWAP } from "./addresses";
import type { ChainClient } from "./client";
import { impersonatedSender } from "./sender";
import { ensureAllowance, quoteBest, swapCalldata } from "./uniswap";

/** Dev-only helpers for an Anvil fork. Never imported by the Worker's production paths. */

export async function setNativeBalance(rpcUrl: string, who: Address, eth: string): Promise<void> {
  await createTestClient({ mode: "anvil", chain: base, transport: http(rpcUrl) }).setBalance({ address: who, value: parseEther(eth) });
}

export async function mine(rpcUrl: string, blocks = 1): Promise<void> {
  await createTestClient({ mode: "anvil", chain: base, transport: http(rpcUrl) }).mine({ blocks });
}

/**
 * Funds a vault with real tokens on the fork: gives it native ETH for gas, wraps some into WETH,
 * then buys each requested token from real Uniswap pools. Balances are whatever the pools return.
 */
export async function fundVault(
  client: ChainClient,
  rpcUrl: string,
  vault: Address,
  weth: Address,
  plan: { keepWeth: string; buys: ReadonlyArray<{ token: Address; ethIn: string }> },
): Promise<void> {
  const totalWrap = [plan.keepWeth, ...plan.buys.map((b) => b.ethIn)].reduce((s, x) => s + parseEther(x), 0n);
  await setNativeBalance(rpcUrl, vault, (Number(totalWrap / 10n ** 18n) + 10).toString());
  const sender = await impersonatedSender(rpcUrl, vault);

  const wrap = await sender.send({ to: weth, data: encodeFunctionData({ abi: wethAbi, functionName: "deposit" }), value: totalWrap });
  await client.waitForTransactionReceipt({ hash: wrap });
  await ensureAllowance(client, sender, weth, BASE_UNISWAP.swapRouter02, totalWrap);

  for (const b of plan.buys) {
    const amountIn = parseEther(b.ethIn);
    const q = await quoteBest(client, { tokenIn: weth, tokenOut: b.token, amountIn });
    if (!q) throw new Error(`no pool WETH -> ${b.token}`);
    const hash = await sender.send({
      to: BASE_UNISWAP.swapRouter02,
      data: swapCalldata({ tokenIn: weth, tokenOut: b.token, amountIn, fee: q.fee, minOut: (q.amountOut * 99n) / 100n, recipient: vault }),
    });
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`funding swap reverted ${hash}`);
  }
}
