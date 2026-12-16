import { describe, expect, test } from "bun:test";
import {
  type Holdings,
  type Trade,
  computeDrift,
  needsRebalance,
  planTrades,
  tokenAmount,
  usd,
  valueOf,
} from "../src";
import { A, ALLOC, BALANCED, BTC, ETH, PRICES, USDC, holdings, unwrap } from "./fixtures";

const MIN = usd("10");

/** Apply trades at their expected (oracle-fair) output, as a perfect venue would. */
function apply(h: Holdings, trades: ReadonlyArray<Trade>): Holdings {
  const out = new Map(h);
  for (const t of trades) {
    const from = out.get(t.from);
    const to = out.get(t.to);
    if (!from || !to) throw new Error("missing holding");
    out.set(t.from, tokenAmount(from.raw - t.amountIn.raw, from.decimals));
    out.set(t.to, tokenAmount(to.raw + t.expectedOut.raw, to.decimals));
  }
  return out;
}

describe("planTrades", () => {
  test("balanced portfolio plans nothing", () => {
    expect(unwrap(planTrades({ allocation: ALLOC, holdings: BALANCED, prices: PRICES, minTradeUsd: MIN }))).toEqual([]);
  });

  test("zero balance plans nothing", () => {
    expect(unwrap(planTrades({ allocation: ALLOC, holdings: holdings({}), prices: PRICES, minTradeUsd: MIN }))).toEqual([]);
  });

  test("100% USDC sells USDC into ETH and cbBTC, landing within band", () => {
    const h = holdings({ usdc: "10000" });
    const trades = unwrap(planTrades({ allocation: ALLOC, holdings: h, prices: PRICES, minTradeUsd: MIN }));
    expect(trades.map((t) => [t.from, t.to])).toEqual([
      [USDC, ETH],
      [USDC, BTC],
    ]);
    expect(trades[0]?.amountIn.raw).toBe(4000_000000n);
    expect(trades[0]?.expectedOut.raw).toBe(1_333333333333333333n);
    expect(trades[1]?.expectedOut.raw).toBe(3_000000n); // 0.03 cbBTC
    const after = apply(h, trades);
    expect(needsRebalance(unwrap(computeDrift(ALLOC, after, PRICES)))).toBe(false);
  });

  test("one asset at 100% of a non-quote asset", () => {
    const h = holdings({ btc: "0.1" }); // $10,000 in cbBTC
    const trades = unwrap(planTrades({ allocation: ALLOC, holdings: h, prices: PRICES, minTradeUsd: MIN }));
    expect(trades.every((t) => t.from === BTC)).toBe(true);
    const sold = trades.reduce((s, t) => s + t.amountIn.raw, 0n);
    expect(sold <= 10_000000n).toBe(true);
    expect(needsRebalance(unwrap(computeDrift(ALLOC, apply(h, trades), PRICES)))).toBe(false);
  });

  test("never sells more than the balance and never overstates output", () => {
    const h = holdings({ eth: "3.333333333333333331", btc: "0.00000007", usdc: "0.000003" });
    const trades = unwrap(planTrades({ allocation: ALLOC, holdings: h, prices: PRICES, minTradeUsd: usd("0") }));
    const soldEth = trades.filter((t) => t.from === ETH).reduce((s, t) => s + t.amountIn.raw, 0n);
    expect(soldEth <= (h.get(ETH)?.raw ?? 0n)).toBe(true);
    for (const t of trades) {
      const inPrice = PRICES.get(t.from);
      const outPrice = PRICES.get(t.to);
      if (!inPrice || !outPrice) throw new Error("price");
      expect(valueOf(t.amountIn, inPrice)).toBe(t.usdValue);
      expect(valueOf(t.expectedOut, outPrice) <= t.usdValue).toBe(true);
    }
  });

  test("dust trades below the minimum are dropped", () => {
    // $10,000 portfolio, ETH $9 over target, USDC $9 under: past a 0-bps band but below a $10 minimum.
    const h = holdings({ eth: "1.336333333333333333", btc: "0.03", usdc: "2991" });
    const trades = unwrap(planTrades({ allocation: ALLOC, holdings: h, prices: PRICES, minTradeUsd: MIN }));
    expect(trades).toEqual([]);
    const withoutMin = unwrap(planTrades({ allocation: ALLOC, holdings: h, prices: PRICES, minTradeUsd: usd("1") }));
    expect(withoutMin.length).toBe(1);
  });

  test("trades whose sell amount rounds to zero base units are dropped", () => {
    // Overweight cbBTC by less than 1 sat worth ($0.001): amountIn would be 0.
    const h = holdings({ eth: "0", btc: "0.00000001", usdc: "0" });
    const trades = unwrap(planTrades({ allocation: ALLOC, holdings: h, prices: PRICES, minTradeUsd: usd("0") }));
    for (const t of trades) expect(t.amountIn.raw > 0n).toBe(true);
  });

  test("deterministic", () => {
    const h = holdings({ eth: "2", btc: "0.01", usdc: "1000" });
    const run = () => unwrap(planTrades({ allocation: ALLOC, holdings: h, prices: PRICES, minTradeUsd: MIN }));
    expect(run()).toEqual(run());
  });

  test("missing price for an asset that must be bought is an error", () => {
    const prices = new Map(PRICES);
    prices.delete(BTC);
    const r = planTrades({ allocation: ALLOC, holdings: holdings({ usdc: "100" }), prices, minTradeUsd: MIN });
    expect(r.ok).toBe(false);
  });

  test("decimals carried on every amount", () => {
    const trades = unwrap(planTrades({ allocation: ALLOC, holdings: holdings({ usdc: "10000" }), prices: PRICES, minTradeUsd: MIN }));
    expect(trades[0]?.amountIn.decimals).toBe(A.USDC.decimals);
    expect(trades[0]?.expectedOut.decimals).toBe(A.ETH.decimals);
  });
});
