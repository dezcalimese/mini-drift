import type { Asset } from "./assets";
import { err, ok, type Result } from "./brand";
import type { AssetId } from "./ids";
import type { Allocation, Holdings, MissingPrice, Prices } from "./portfolio";
import {
  type TokenAmount,
  type UsdPrice,
  type UsdValue,
  amountForValue,
  minBig,
  tokenAmount,
  mulBps,
  usdValue,
  valueOf,
  zeroAmount,
} from "./units";
import { valuePortfolio } from "./weights";

/** Swap `amountIn` of `from` into `to`. Unpriced for slippage until it passes checkRiskLimits. */
export interface Trade {
  readonly from: AssetId;
  readonly to: AssetId;
  readonly amountIn: TokenAmount;
  /** Fair output at oracle prices, rounded down. Before fees and slippage. */
  readonly expectedOut: TokenAmount;
  readonly usdValue: UsdValue;
}

export interface PlanInput {
  readonly allocation: Allocation;
  readonly holdings: Holdings;
  readonly prices: Prices;
  /** Trades below this USD value are dust and are dropped. */
  readonly minTradeUsd: UsdValue;
}

interface Leg {
  readonly asset: Asset;
  readonly price: UsdPrice;
  remaining: bigint; // USD WAD still to sell / buy
}

const byRemainingDescThenId = (a: Leg, b: Leg): number =>
  a.remaining === b.remaining ? (a.asset.id < b.asset.id ? -1 : 1) : a.remaining > b.remaining ? -1 : 1;

/**
 * Greedy pairing of overweight (sell) and underweight (buy) assets, largest first.
 * Deterministic for a given input. Rounding is always against the portfolio:
 * amountIn rounds down and is capped at the balance, expectedOut rounds down.
 */
export function planTrades(input: PlanInput): Result<ReadonlyArray<Trade>, MissingPrice> {
  const { allocation, holdings, prices, minTradeUsd } = input;
  const valuation = valuePortfolio(allocation, holdings, prices);
  if (!valuation.ok) return valuation;
  const { total, values } = valuation.value;
  if (total === 0n) return ok([]);

  const sells: Leg[] = [];
  const buys: Leg[] = [];
  for (const e of allocation) {
    const current = values.get(e.asset.id) ?? 0n;
    const target = mulBps(total, e.target);
    const delta = target - current;
    if (delta === 0n) continue;
    const price = prices.get(e.asset.id);
    if (price === undefined) return err({ kind: "MISSING_PRICE", asset: e.asset.id });
    (delta < 0n ? sells : buys).push({ asset: e.asset, price, remaining: delta < 0n ? -delta : delta });
  }
  sells.sort(byRemainingDescThenId);
  buys.sort(byRemainingDescThenId);

  const balanceLeft = new Map<AssetId, bigint>();
  const trades: Trade[] = [];
  let i = 0;
  let j = 0;
  while (i < sells.length && j < buys.length) {
    const sell = sells[i];
    const buy = buys[j];
    if (sell === undefined || buy === undefined) break;
    const chunk = minBig(sell.remaining, buy.remaining);
    sell.remaining -= chunk;
    buy.remaining -= chunk;
    if (sell.remaining === 0n) i++;
    if (buy.remaining === 0n) j++;
    if (chunk < minTradeUsd) continue;

    const held = holdings.get(sell.asset.id) ?? zeroAmount(sell.asset.decimals);
    const left = balanceLeft.get(sell.asset.id) ?? held.raw;
    const wanted = amountForValue(usdValue(chunk), sell.price, sell.asset.decimals);
    const raw = minBig(wanted.raw, left);
    if (raw === 0n) continue;
    balanceLeft.set(sell.asset.id, left - raw);

    const amountIn = tokenAmount(raw, sell.asset.decimals);
    const value = valueOf(amountIn, sell.price);
    if (value < minTradeUsd) continue;
    trades.push({
      from: sell.asset.id,
      to: buy.asset.id,
      amountIn,
      expectedOut: amountForValue(value, buy.price, buy.asset.decimals),
      usdValue: value,
    });
  }
  return ok(trades);
}
