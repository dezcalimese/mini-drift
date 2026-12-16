import { type Brand, err, ok, type Result } from "./brand";
import type { AssetId } from "./ids";
import type { Trade } from "./plan";
import {
  BPS_DENOMINATOR,
  type Bps,
  type TokenAmount,
  type UsdPrice,
  type UsdValue,
  absBig,
  minBig,
  tokenAmount,
} from "./units";

export interface RiskLimits {
  /** Largest single trade, USD. Caps damage from a bad price or a bug in planning. */
  readonly maxTradeUsd: UsdValue;
  /** Allowed shortfall of quoted output vs. oracle-fair output. */
  readonly maxSlippageBps: Bps;
  /** Two independent price sources must agree within this. */
  readonly maxOracleDeviationBps: Bps;
  /** Prices older than this are refused. */
  readonly maxPriceAgeSeconds: number;
  /**
   * Post-trade check: how far actual received amounts may sit from the quote. Separate from, and
   * much tighter than, maxSlippageBps: minOut bounds what the venue may do to us; this flags
   * anything that happened after the quote that nobody planned (a skim, a wrong recipient, a bug).
   */
  readonly maxFillDeviationBps: Bps;
}

/** Hard ceiling on configurable slippage, whatever a portfolio's limits say. */
export const MAX_SLIPPAGE_CEILING_BPS = 500;
/** Clock skew tolerated before a price "from the future" is refused. */
export const MAX_FUTURE_SKEW_SECONDS = 30;

export interface PriceObservation {
  readonly price: UsdPrice;
  readonly source: string;
  /** Unix seconds. */
  readonly observedAt: number;
}

export interface RiskContext {
  readonly primary: ReadonlyMap<AssetId, PriceObservation>;
  readonly secondary: ReadonlyMap<AssetId, PriceObservation>;
  /** Unix seconds. Passed in so the check stays pure. */
  readonly now: number;
}

export type RiskViolation =
  | { readonly kind: "SLIPPAGE_LIMIT_TOO_HIGH"; readonly configured: Bps; readonly ceiling: number }
  | { readonly kind: "TRADE_TOO_LARGE"; readonly index: number; readonly usdValue: UsdValue; readonly max: UsdValue }
  | { readonly kind: "MISSING_PRICE"; readonly asset: AssetId; readonly feed: "primary" | "secondary" }
  | { readonly kind: "STALE_PRICE"; readonly asset: AssetId; readonly source: string; readonly ageSeconds: number; readonly max: number }
  | { readonly kind: "PRICE_FROM_FUTURE"; readonly asset: AssetId; readonly source: string; readonly aheadSeconds: number }
  | { readonly kind: "ORACLE_DEVIATION"; readonly asset: AssetId; readonly deviationBps: number; readonly max: Bps };

export interface ApprovedTrade extends Trade {
  /** expectedOut * (1 - maxSlippage), rounded down. Simulation and execution must return at least this. */
  readonly minOut: TokenAmount;
}

/** Only checkRiskLimits can produce one, so execution code cannot receive an unchecked plan. */
export type ApprovedPlan = Brand<{ readonly trades: ReadonlyArray<ApprovedTrade> }, "ApprovedPlan">;

/** |a - b| / min(a, b) in bps, rounded up (conservative). */
export function deviationBps(a: bigint, b: bigint): number {
  const lo = minBig(a, b);
  if (lo <= 0n) return Number.POSITIVE_INFINITY;
  const num = absBig(a - b) * BPS_DENOMINATOR;
  return Number((num + lo - 1n) / lo);
}

export function minOutFor(expectedOut: TokenAmount, slippage: Bps): TokenAmount {
  const keep = BPS_DENOMINATOR - BigInt(slippage);
  return tokenAmount((expectedOut.raw * keep) / BPS_DENOMINATOR, expectedOut.decimals);
}

function checkFeed(
  asset: AssetId,
  feed: "primary" | "secondary",
  obs: PriceObservation | undefined,
  limits: RiskLimits,
  now: number,
): RiskViolation | PriceObservation {
  if (obs === undefined) return { kind: "MISSING_PRICE", asset, feed };
  const age = now - obs.observedAt;
  if (age < -MAX_FUTURE_SKEW_SECONDS) return { kind: "PRICE_FROM_FUTURE", asset, source: obs.source, aheadSeconds: -age };
  if (age > limits.maxPriceAgeSeconds)
    return { kind: "STALE_PRICE", asset, source: obs.source, ageSeconds: age, max: limits.maxPriceAgeSeconds };
  return obs;
}

const isViolation = (x: RiskViolation | PriceObservation): x is RiskViolation => "kind" in x;

/** Collects every violation rather than stopping at the first, so an incident shows the whole picture. */
export function checkRiskLimits(
  trades: ReadonlyArray<Trade>,
  limits: RiskLimits,
  ctx: RiskContext,
): Result<ApprovedPlan, ReadonlyArray<RiskViolation>> {
  const violations: RiskViolation[] = [];

  if (limits.maxSlippageBps > MAX_SLIPPAGE_CEILING_BPS) {
    violations.push({ kind: "SLIPPAGE_LIMIT_TOO_HIGH", configured: limits.maxSlippageBps, ceiling: MAX_SLIPPAGE_CEILING_BPS });
  }

  trades.forEach((t, index) => {
    if (t.usdValue > limits.maxTradeUsd) {
      violations.push({ kind: "TRADE_TOO_LARGE", index, usdValue: t.usdValue, max: limits.maxTradeUsd });
    }
  });

  const touched = [...new Set(trades.flatMap((t) => [t.from, t.to]))].sort();
  for (const asset of touched) {
    const p = checkFeed(asset, "primary", ctx.primary.get(asset), limits, ctx.now);
    const s = checkFeed(asset, "secondary", ctx.secondary.get(asset), limits, ctx.now);
    if (isViolation(p)) violations.push(p);
    if (isViolation(s)) violations.push(s);
    if (isViolation(p) || isViolation(s)) continue;
    const dev = deviationBps(p.price, s.price);
    if (dev > limits.maxOracleDeviationBps) {
      violations.push({ kind: "ORACLE_DEVIATION", asset, deviationBps: dev, max: limits.maxOracleDeviationBps });
    }
  }

  if (violations.length > 0) return err(violations);
  const approved: ReadonlyArray<ApprovedTrade> = trades.map((t) => ({
    ...t,
    minOut: minOutFor(t.expectedOut, limits.maxSlippageBps),
  }));
  const plan: { readonly trades: ReadonlyArray<ApprovedTrade> } = { trades: approved };
  return ok(plan as ApprovedPlan);
}

export type QuoteRejection = {
  readonly kind: "SLIPPAGE_EXCEEDED";
  readonly quotedOut: TokenAmount;
  readonly minOut: TokenAmount;
};

/** Used by the quote and simulate steps: a route must deliver at least minOut. */
export function checkQuote(trade: ApprovedTrade, quotedOut: TokenAmount): Result<TokenAmount, QuoteRejection> {
  if (quotedOut.decimals !== trade.minOut.decimals || quotedOut.raw < trade.minOut.raw) {
    return err({ kind: "SLIPPAGE_EXCEEDED", quotedOut, minOut: trade.minOut });
  }
  return ok(quotedOut);
}
