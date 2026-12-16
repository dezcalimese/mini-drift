import type { Asset } from "./assets";
import type { AssetId } from "./ids";
import type { Bps, TokenAmount, UsdPrice } from "./units";

export interface AllocationEntry {
  readonly asset: Asset;
  readonly target: Bps;
  /** Rebalance when |current - target| is strictly greater than this. */
  readonly band: Bps;
}

/** Invariant (enforced by AllocationSchema): unique assets, targets sum to exactly 10_000 bps. */
export type Allocation = ReadonlyArray<AllocationEntry>;

export type Holdings = ReadonlyMap<AssetId, TokenAmount>;
export type Prices = ReadonlyMap<AssetId, UsdPrice>;

export type PortfolioStatus = "idle" | "rebalancing" | "paused";

export type MissingPrice = { readonly kind: "MISSING_PRICE"; readonly asset: AssetId };
