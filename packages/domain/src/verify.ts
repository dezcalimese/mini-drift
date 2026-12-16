import { err, ok, type Result } from "./brand";
import type { AssetId } from "./ids";
import type { Holdings } from "./portfolio";
import { BPS_DENOMINATOR, type Bps, type TokenAmount, absBig } from "./units";

export interface FilledTrade {
  readonly from: AssetId;
  readonly to: AssetId;
  readonly amountIn: TokenAmount;
  readonly minOut: TokenAmount;
  readonly quotedOut: TokenAmount;
}

export type VerifyMismatch =
  | { readonly kind: "SOLD_MISMATCH"; readonly asset: AssetId; readonly expectedDelta: bigint; readonly actualDelta: bigint }
  | { readonly kind: "RECEIVED_BELOW_MIN"; readonly asset: AssetId; readonly minDelta: bigint; readonly actualDelta: bigint }
  | {
      readonly kind: "RECEIVED_OFF_QUOTE";
      readonly asset: AssetId;
      readonly quotedDelta: bigint;
      readonly actualDelta: bigint;
      readonly deviationBps: number;
      readonly toleranceBps: Bps;
    }
  | { readonly kind: "UNEXPECTED_CHANGE"; readonly asset: AssetId; readonly actualDelta: bigint };

export type BalanceDeltas = ReadonlyMap<AssetId, bigint>;

interface Expect {
  sold: bigint;
  min: bigint;
  quoted: bigint;
}

/**
 * Compares on-chain balances before and after execution with what the plan said would happen.
 *  - An asset only sold must drop by exactly the sum of amountIn (exact-input swaps spend exactly that).
 *  - An asset bought must rise by at least the sum of minOut, and be within `toleranceBps` of the quotes.
 *  - Any other asset must not move at all.
 * Every mismatch is reported, so the incident record shows the whole picture.
 */
export function verifyExecution(
  before: Holdings,
  after: Holdings,
  trades: ReadonlyArray<FilledTrade>,
  toleranceBps: Bps,
): Result<BalanceDeltas, ReadonlyArray<VerifyMismatch>> {
  const expect = new Map<AssetId, Expect>();
  const get = (a: AssetId): Expect => {
    const e = expect.get(a) ?? { sold: 0n, min: 0n, quoted: 0n };
    expect.set(a, e);
    return e;
  };
  for (const t of trades) {
    get(t.from).sold += t.amountIn.raw;
    const to = get(t.to);
    to.min += t.minOut.raw;
    to.quoted += t.quotedOut.raw;
  }

  const assets = [...new Set([...before.keys(), ...after.keys(), ...expect.keys()])].sort();
  const deltas = new Map<AssetId, bigint>();
  const mismatches: VerifyMismatch[] = [];

  for (const asset of assets) {
    const actual = (after.get(asset)?.raw ?? 0n) - (before.get(asset)?.raw ?? 0n);
    deltas.set(asset, actual);
    const e = expect.get(asset);
    if (e === undefined) {
      if (actual !== 0n) mismatches.push({ kind: "UNEXPECTED_CHANGE", asset, actualDelta: actual });
      continue;
    }
    if (e.min === 0n) {
      if (actual !== -e.sold) mismatches.push({ kind: "SOLD_MISMATCH", asset, expectedDelta: -e.sold, actualDelta: actual });
      continue;
    }
    const minDelta = e.min - e.sold;
    const quotedDelta = e.quoted - e.sold;
    if (actual < minDelta) {
      mismatches.push({ kind: "RECEIVED_BELOW_MIN", asset, minDelta, actualDelta: actual });
      continue;
    }
    const ref = absBig(quotedDelta) === 0n ? 1n : absBig(quotedDelta);
    const dev = Number((absBig(actual - quotedDelta) * BPS_DENOMINATOR + ref - 1n) / ref);
    if (dev > toleranceBps) {
      mismatches.push({ kind: "RECEIVED_OFF_QUOTE", asset, quotedDelta, actualDelta: actual, deviationBps: dev, toleranceBps });
    }
  }
  return mismatches.length > 0 ? err(mismatches) : ok(deltas);
}
