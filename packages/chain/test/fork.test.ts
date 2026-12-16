import { describe, expect, test } from "bun:test";
import { BASE_ASSETS, address, assetId } from "@mini-drift/domain";
import { parseEther } from "viem";
import { fundVault } from "../src/anvil";
import { chainClient } from "../src/client";
import { impersonatedSender } from "../src/sender";
import { BASE_UNISWAP } from "../src/addresses";
import { ensureAllowance, quoteBest, simulateSwap } from "../src/uniswap";

// Integration tests against an Anvil fork of Base. Skipped unless FORK_RPC_URL is set:
//   anvil --fork-url https://mainnet.base.org --fork-block-number <n>
//   FORK_RPC_URL=http://127.0.0.1:8545 bun test
const RPC = process.env["FORK_RPC_URL"];
const a = (id: string) => {
  const x = BASE_ASSETS.get(assetId(id));
  if (!x) throw new Error(id);
  return x;
};
const WETH = a("ETH").address;
const USDC = a("USDC").address;
const CBBTC = a("cbBTC").address;

describe.skipIf(!RPC)("uniswap on a Base fork", () => {
  const rpc = RPC ?? "";
  const client = chainClient(rpc);
  const vault = address("0x00000000000000000000000000000000000f0e57");

  test("quotes the best fee tier for real pairs", async () => {
    for (const [tokenIn, tokenOut] of [[WETH, USDC], [WETH, CBBTC], [USDC, CBBTC]] as const) {
      const q = await quoteBest(client, { tokenIn, tokenOut, amountIn: tokenIn === USDC ? 1_000_000_000n : parseEther("1") });
      expect(q).not.toBeNull();
      expect(q?.amountOut).toBeGreaterThan(0n);
    }
  }, 120_000);

  test("simulation passes at the quote and reverts above it", async () => {
    await fundVault(client, rpc, vault, WETH, { keepWeth: "1", buys: [] });
    const sender = await impersonatedSender(rpc, vault);
    await ensureAllowance(client, sender, WETH, BASE_UNISWAP.swapRouter02, parseEther("1"));
    const req = { tokenIn: WETH, tokenOut: USDC, amountIn: parseEther("0.5") };
    const q = await quoteBest(client, req);
    if (!q) throw new Error("no quote");
    const atQuote = await simulateSwap(client, vault, { ...req, fee: q.fee, minOut: q.amountOut, recipient: vault });
    expect(atQuote).toEqual({ ok: true, amountOut: q.amountOut });
    const tooGreedy = await simulateSwap(client, vault, { ...req, fee: q.fee, minOut: q.amountOut + 1n, recipient: vault });
    expect(tooGreedy.ok).toBe(false);
  }, 180_000);
});
