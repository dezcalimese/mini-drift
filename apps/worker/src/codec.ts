import {
  type ApprovedTrade,
  type AssetId,
  type Holdings,
  type TokenAmount,
  type UsdValue,
  AssetIdSchema,
  TokenAmountSchema,
  tokenAmountToJson,
} from "@mini-drift/domain";
import { z } from "zod";
import { TokenAmountJsonSchema } from "./dto";

// Workflow step results are persisted between steps and replays, so they are plain JSON.
// These codecs are the only way in and out; decoding re-validates.

export type TokenAmountJson = z.infer<typeof TokenAmountJsonSchema>;
export const HoldingsJsonSchema = z.record(z.string(), TokenAmountJsonSchema);
export type HoldingsJson = z.infer<typeof HoldingsJsonSchema>;

export function holdingsToJson(h: Holdings): HoldingsJson {
  const out: HoldingsJson = {};
  for (const [k, v] of h) out[k] = tokenAmountToJson(v);
  return out;
}

export function holdingsFromJson(j: unknown): Holdings {
  const parsed = HoldingsJsonSchema.parse(j);
  return new Map(Object.entries(parsed).map(([k, v]) => [AssetIdSchema.parse(k), TokenAmountSchema.parse(v)] as [AssetId, TokenAmount]));
}

export const ApprovedTradeJsonSchema = z.object({
  from: z.string(),
  to: z.string(),
  amountIn: TokenAmountJsonSchema,
  expectedOut: TokenAmountJsonSchema,
  minOut: TokenAmountJsonSchema,
  usdValue: z.string().regex(/^\d+$/),
});
export type ApprovedTradeJson = z.infer<typeof ApprovedTradeJsonSchema>;

export const approvedTradeToJson = (t: ApprovedTrade): ApprovedTradeJson => ({
  from: t.from,
  to: t.to,
  amountIn: tokenAmountToJson(t.amountIn),
  expectedOut: tokenAmountToJson(t.expectedOut),
  minOut: tokenAmountToJson(t.minOut),
  usdValue: t.usdValue.toString(),
});

export function approvedTradeFromJson(j: unknown): ApprovedTrade {
  const t = ApprovedTradeJsonSchema.parse(j);
  return {
    from: AssetIdSchema.parse(t.from),
    to: AssetIdSchema.parse(t.to),
    amountIn: TokenAmountSchema.parse(t.amountIn),
    expectedOut: TokenAmountSchema.parse(t.expectedOut),
    minOut: TokenAmountSchema.parse(t.minOut),
    usdValue: BigInt(t.usdValue) as UsdValue,
  };
}

/** JSON.stringify that writes bigints as strings (for D1 columns, logs and R2 reports). */
export const stringify = (v: unknown, space?: number): string =>
  JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x), space);

export type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
/** Domain errors carry bigints; this turns any of them into persistable JSON. */
export const toJson = (v: unknown): Json => JSON.parse(stringify(v)) as Json;
