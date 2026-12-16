import { describe, expect, test } from "bun:test";
import { computeDrift, computeWeights, needsRebalance, usd } from "../src";
import { ALLOC, BALANCED, BTC, ETH, PRICES, USDC, holdings, unwrap } from "./fixtures";

describe("computeWeights", () => {
  test("balanced portfolio", () => {
    const w = unwrap(computeWeights(ALLOC, BALANCED, PRICES));
    expect<unknown>(w.weights.get(ETH)).toBe(3999); // 1.333...333 ETH is a hair under $4000: floor
    expect<unknown>(w.weights.get(BTC)).toBe(3000);
    expect<unknown>(w.weights.get(USDC)).toBe(3000);
  });

  test("zero balance: total 0, all weights 0, no rebalance", () => {
    const empty = holdings({});
    const w = unwrap(computeWeights(ALLOC, empty, PRICES));
    expect(w.total).toBe(usd("0"));
    expect<unknown>([...w.weights.values()]).toEqual([0, 0, 0]);
    expect(needsRebalance(unwrap(computeDrift(ALLOC, empty, PRICES)))).toBe(false);
  });

  test("one asset at 100%", () => {
    const h = holdings({ usdc: "10000" });
    const w = unwrap(computeWeights(ALLOC, h, PRICES));
    expect<unknown>(w.weights.get(USDC)).toBe(10_000);
    const d = unwrap(computeDrift(ALLOC, h, PRICES));
    expect<unknown>(d.assets.find((a) => a.asset === USDC)?.drift).toBe(7000);
    expect<unknown>(d.assets.find((a) => a.asset === ETH)?.drift).toBe(-4000);
    expect(needsRebalance(d)).toBe(true);
  });

  test("missing price on a held asset is an error", () => {
    const prices = new Map(PRICES);
    prices.delete(BTC);
    const r = computeWeights(ALLOC, BALANCED, prices);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toEqual({ kind: "MISSING_PRICE", asset: BTC });
  });

  test("missing price on a zero balance is fine", () => {
    const prices = new Map(PRICES);
    prices.delete(BTC);
    expect(computeWeights(ALLOC, holdings({ eth: "1", usdc: "100" }), prices).ok).toBe(true);
  });
});

describe("band check is exact", () => {
  // $10,000 total: ETH $4,500 (exactly +500 bps), cbBTC $2,750, USDC $2,750.
  const atEdge = holdings({ eth: "1.5", btc: "0.0275", usdc: "2750" });

  test("exactly on the band edge is inside", () => {
    const d = unwrap(computeDrift(ALLOC, atEdge, PRICES));
    expect<unknown>(d.assets.find((a) => a.asset === ETH)?.drift).toBe(500);
    expect(needsRebalance(d)).toBe(false);
  });

  test("one wei past the edge is outside", () => {
    const h = holdings({ eth: "1.500000000000000001", btc: "0.0275", usdc: "2750" });
    const d = unwrap(computeDrift(ALLOC, h, PRICES));
    expect<unknown>(d.assets.find((a) => a.asset === ETH)?.drift).toBe(500); // display rounds...
    expect(needsRebalance(d)).toBe(true); // ...the decision does not
  });

  test("balanced portfolio needs nothing", () => {
    expect(needsRebalance(unwrap(computeDrift(ALLOC, BALANCED, PRICES)))).toBe(false);
  });
});
