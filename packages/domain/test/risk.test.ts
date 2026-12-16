import { describe, expect, test } from "bun:test";
import {
  type AssetId,
  type PriceObservation,
  type RiskContext,
  type RiskLimits,
  type Trade,
  bps,
  checkQuote,
  checkRiskLimits,
  deviationBps,
  minOutFor,
  planTrades,
  price,
  tokenAmount,
  usd,
} from "../src";
import { ALLOC, BTC, ETH, PRICES, eth, holdings, unwrap } from "./fixtures";

const NOW = 1_800_000_000;
const LIMITS: RiskLimits = {
  maxTradeUsd: usd("5000"),
  maxSlippageBps: bps(50),
  maxOracleDeviationBps: bps(100),
  maxPriceAgeSeconds: 600,
  maxFillDeviationBps: bps(25),
};

const feed = (source: string, at = NOW - 60, overrides: Partial<Record<string, string>> = {}) =>
  new Map<AssetId, PriceObservation>(
    [...PRICES].map(([id, p]) => [id, { price: overrides[id] ? price(overrides[id]) : p, source, observedAt: at }]),
  );

const ctx = (c: Partial<RiskContext> = {}): RiskContext => ({
  primary: feed("pyth"),
  secondary: feed("coingecko"),
  now: NOW,
  ...c,
});

const TRADES: ReadonlyArray<Trade> = unwrap(
  planTrades({ allocation: ALLOC, holdings: holdings({ usdc: "8000" }), prices: PRICES, minTradeUsd: usd("10") }),
);

const kinds = (r: ReturnType<typeof checkRiskLimits>) => (r.ok ? [] : r.error.map((v) => v.kind));

describe("checkRiskLimits", () => {
  test("approves a sane plan and attaches minOut", () => {
    const plan = unwrap(checkRiskLimits(TRADES, LIMITS, ctx()));
    expect(plan.trades.length).toBe(2);
    for (const t of plan.trades) {
      expect(t.minOut.raw).toBe((t.expectedOut.raw * 9950n) / 10000n);
    }
  });

  test("empty plan is approved", () => {
    expect(unwrap(checkRiskLimits([], LIMITS, ctx())).trades).toEqual([]);
  });

  test("trade too large", () => {
    expect(kinds(checkRiskLimits(TRADES, { ...LIMITS, maxTradeUsd: usd("1000") }, ctx()))).toEqual([
      "TRADE_TOO_LARGE",
      "TRADE_TOO_LARGE",
    ]);
  });

  test("stale price", () => {
    const r = checkRiskLimits(TRADES, LIMITS, ctx({ secondary: feed("coingecko", NOW - 601) }));
    expect(kinds(r)).toEqual(["STALE_PRICE", "STALE_PRICE", "STALE_PRICE"]);
  });

  test("price from the future", () => {
    expect(kinds(checkRiskLimits(TRADES, LIMITS, ctx({ primary: feed("pyth", NOW + 31) })))).toContain("PRICE_FROM_FUTURE");
    expect(checkRiskLimits(TRADES, LIMITS, ctx({ primary: feed("pyth", NOW + 30) })).ok).toBe(true);
  });

  test("missing secondary price", () => {
    const secondary = feed("coingecko");
    secondary.delete(BTC);
    expect(kinds(checkRiskLimits(TRADES, LIMITS, ctx({ secondary })))).toEqual(["MISSING_PRICE"]);
  });

  test("oracle deviation", () => {
    // 1.01x is exactly 100 bps: allowed. 1.0101x is not.
    expect(checkRiskLimits(TRADES, LIMITS, ctx({ secondary: feed("cg", NOW - 60, { ETH: "3030" }) })).ok).toBe(true);
    const r = checkRiskLimits(TRADES, LIMITS, ctx({ secondary: feed("cg", NOW - 60, { ETH: "3030.03" }) }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error[0]).toMatchObject({ kind: "ORACLE_DEVIATION", asset: ETH, deviationBps: 101 });
  });

  test("only assets in the plan are checked", () => {
    const secondary = feed("coingecko");
    secondary.delete(BTC);
    const onlyEth = TRADES.filter((t) => t.to === ETH);
    expect(checkRiskLimits(onlyEth, LIMITS, ctx({ secondary })).ok).toBe(true);
  });

  test("slippage limit above the hard ceiling is refused", () => {
    expect(kinds(checkRiskLimits(TRADES, { ...LIMITS, maxSlippageBps: bps(501) }, ctx()))).toEqual(["SLIPPAGE_LIMIT_TOO_HIGH"]);
  });

  test("collects every violation", () => {
    const r = checkRiskLimits(TRADES, { ...LIMITS, maxTradeUsd: usd("1") }, ctx({ primary: feed("pyth", NOW - 9999) }));
    expect(new Set(kinds(r))).toEqual(new Set(["TRADE_TOO_LARGE", "STALE_PRICE"]));
  });
});

describe("helpers", () => {
  test("deviationBps rounds up", () => {
    expect(deviationBps(10_000n, 10_100n)).toBe(100);
    expect(deviationBps(10_000n, 10_101n)).toBe(101);
    expect(deviationBps(10_000n, 10_001n)).toBe(1); // 0.1 bps rounds up to 1, never down to 0
    expect(deviationBps(10_000n, 10_000n)).toBe(0);
  });

  test("minOut rounds down", () => {
    expect(minOutFor(tokenAmount(999n, eth("0").decimals), bps(50)).raw).toBe(994n); // 994.005 -> 994
    expect(minOutFor(eth("1"), bps(0)).raw).toBe(eth("1").raw);
  });

  test("checkQuote enforces minOut", () => {
    const plan = unwrap(checkRiskLimits(TRADES, LIMITS, ctx()));
    const t = plan.trades[0];
    if (!t) throw new Error("no trade");
    expect(checkQuote(t, t.minOut).ok).toBe(true);
    expect(checkQuote(t, tokenAmount(t.minOut.raw - 1n, t.minOut.decimals)).ok).toBe(false);
    expect(checkQuote(t, tokenAmount(t.expectedOut.raw, 6 as typeof t.minOut.decimals)).ok).toBe(false);
  });
});

