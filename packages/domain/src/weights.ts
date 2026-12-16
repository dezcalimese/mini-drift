import { err, ok, type Result } from "./brand";
import type { AssetId } from "./ids";
import type { Allocation, Holdings, MissingPrice, Prices } from "./portfolio";
import {
  BPS_DENOMINATOR,
  type Bps,
  type SignedBps,
  type UsdValue,
  absBig,
  bps,
  signedBps,
  usdValue,
  valueOf,
  zeroAmount,
} from "./units";

export interface Valuation {
  readonly total: UsdValue;
  readonly values: ReadonlyMap<AssetId, UsdValue>;
}

/**
 * Values every asset in the allocation. Holdings outside the allocation are ignored:
 * the portfolio only manages what it targets. A held asset with no price is an error,
 * an asset with zero balance needs no price.
 */
export function valuePortfolio(
  allocation: Allocation,
  holdings: Holdings,
  prices: Prices,
): Result<Valuation, MissingPrice> {
  const values = new Map<AssetId, UsdValue>();
  let total = 0n;
  for (const { asset } of allocation) {
    const held = holdings.get(asset.id) ?? zeroAmount(asset.decimals);
    if (held.raw === 0n) {
      values.set(asset.id, usdValue(0n));
      continue;
    }
    const p = prices.get(asset.id);
    if (p === undefined) return err({ kind: "MISSING_PRICE", asset: asset.id });
    const v = valueOf(held, p);
    values.set(asset.id, v);
    total += v;
  }
  return ok({ total: usdValue(total), values });
}

export interface Weights {
  readonly total: UsdValue;
  /** Rounded down, so the sum may be slightly under 10_000. All zero for an empty portfolio. */
  readonly weights: ReadonlyMap<AssetId, Bps>;
}

export function computeWeights(
  allocation: Allocation,
  holdings: Holdings,
  prices: Prices,
): Result<Weights, MissingPrice> {
  const v = valuePortfolio(allocation, holdings, prices);
  if (!v.ok) return v;
  const { total, values } = v.value;
  const weights = new Map<AssetId, Bps>();
  for (const [id, value] of values) {
    weights.set(id, total === 0n ? bps(0) : bps(Number((value * BPS_DENOMINATOR) / total)));
  }
  return ok({ total, weights });
}

export interface AssetDrift {
  readonly asset: AssetId;
  readonly current: Bps;
  readonly target: Bps;
  readonly band: Bps;
  /** current - target, truncated toward zero. For display only; band checks use exact arithmetic. */
  readonly drift: SignedBps;
  readonly outsideBand: boolean;
}

export interface DriftReport {
  readonly total: UsdValue;
  readonly assets: ReadonlyArray<AssetDrift>;
}

/**
 * Band check is exact: |value * 10_000 - target * total| > band * total,
 * so a weight of 4_000.4 bps against a 4_000 target never rounds into or out of a band.
 */
export function computeDrift(
  allocation: Allocation,
  holdings: Holdings,
  prices: Prices,
): Result<DriftReport, MissingPrice> {
  const w = computeWeights(allocation, holdings, prices);
  if (!w.ok) return w;
  const v = valuePortfolio(allocation, holdings, prices);
  if (!v.ok) return v;
  const { total, values } = v.value;

  const assets = allocation.map((e): AssetDrift => {
    const value = values.get(e.asset.id) ?? 0n;
    const current = w.value.weights.get(e.asset.id) ?? bps(0);
    if (total === 0n) {
      // Nothing to rebalance: an empty portfolio cannot be moved toward any target.
      return { asset: e.asset.id, current, target: e.target, band: e.band, drift: signedBps(0), outsideBand: false };
    }
    const scaledDiff = value * BPS_DENOMINATOR - BigInt(e.target) * total;
    return {
      asset: e.asset.id,
      current,
      target: e.target,
      band: e.band,
      drift: signedBps(Number(scaledDiff / total)),
      outsideBand: absBig(scaledDiff) > BigInt(e.band) * total,
    };
  });
  return ok({ total, assets });
}

export function needsRebalance(report: DriftReport): boolean {
  return report.assets.some((a) => a.outsideBand);
}
