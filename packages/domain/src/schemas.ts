import { z } from "zod";
import { type AssetRegistry, BASE_ASSETS } from "./assets";
import { ADDRESS_RE, ASSET_ID_RE, PORTFOLIO_ID_RE, type Address, type AssetId, type PortfolioId } from "./ids";
import type { Allocation } from "./portfolio";
import type { RiskLimits } from "./risk";
import {
  type Bps,
  type Decimals,
  type TokenAmount,
  type UsdPrice,
  type UsdValue,
  PRICE_DECIMALS,
  USD_DECIMALS,
  formatUnits,
  parseUnits,
  tokenAmount,
} from "./units";

// Every value that crosses a boundary (HTTP, KV, Queue, DO storage, D1, R2, RPC)
// goes through one of these. Inside the domain, types are trusted.

export const AddressSchema = z
  .string()
  .regex(ADDRESS_RE, "expected 0x-prefixed 20-byte hex")
  .transform((s) => s.toLowerCase() as Address);

export const PortfolioIdSchema = z
  .string()
  .regex(PORTFOLIO_ID_RE, "lowercase letters, digits and dashes, 3-64 chars")
  .transform((s) => s as PortfolioId);

export const AssetIdSchema = z
  .string()
  .regex(ASSET_ID_RE)
  .transform((s) => s as AssetId);

export const BpsSchema = z
  .number()
  .int()
  .min(0)
  .max(10_000)
  .transform((n) => n as Bps);

export const DecimalsSchema = z
  .number()
  .int()
  .min(0)
  .max(36)
  .transform((n) => n as Decimals);

/** bigints travel as base-10 strings: JSON has no bigint and numbers lose precision past 2^53. */
export const BigIntStringSchema = z
  .string()
  .regex(/^(0|[1-9]\d*)$/, "expected a non-negative integer string")
  .transform((s) => BigInt(s));

const decimalString = (dec: number) =>
  z
    .string()
    .regex(/^(0|[1-9]\d*)(\.\d+)?$/, "expected a non-negative decimal string")
    .refine((s) => (s.split(".")[1]?.length ?? 0) <= dec, `at most ${dec} decimal places`)
    .transform((s) => parseUnits(s, dec));

/** "1234.56" -> UsdValue (18 dp). */
export const UsdDecimalSchema = decimalString(USD_DECIMALS).transform((v) => v as UsdValue);

/** "3150.12345678" -> UsdPrice (8 dp), strictly positive. */
export const UsdPriceDecimalSchema = decimalString(PRICE_DECIMALS)
  .refine((v) => v > 0n, "price must be positive")
  .transform((v) => v as UsdPrice);

export const TokenAmountSchema = z
  .object({ raw: BigIntStringSchema, decimals: DecimalsSchema })
  .transform(({ raw, decimals }): TokenAmount => tokenAmount(raw, decimals));

export const tokenAmountToJson = (a: TokenAmount): { raw: string; decimals: number } => ({
  raw: a.raw.toString(),
  decimals: a.decimals,
});

export const AllocationEntryInputSchema = z.object({
  asset: AssetIdSchema,
  targetBps: BpsSchema,
  bandBps: BpsSchema.refine((b) => b > 0, "band must be positive"),
});

export function allocationSchema(registry: AssetRegistry = BASE_ASSETS) {
  return z
    .array(AllocationEntryInputSchema)
    .min(1)
    .superRefine((entries, ctx) => {
      const seen = new Set<string>();
      entries.forEach((e, i) => {
        if (!registry.has(e.asset)) ctx.addIssue({ code: "custom", message: `unknown asset ${e.asset}`, path: [i, "asset"] });
        if (seen.has(e.asset)) ctx.addIssue({ code: "custom", message: `duplicate asset ${e.asset}`, path: [i, "asset"] });
        seen.add(e.asset);
      });
      const sum = entries.reduce((s, e) => s + e.targetBps, 0);
      if (sum !== 10_000) ctx.addIssue({ code: "custom", message: `targets must sum to 10000 bps, got ${sum}` });
    })
    .transform((entries): Allocation =>
      entries.flatMap((e) => {
        const asset = registry.get(e.asset);
        return asset === undefined ? [] : [{ asset, target: e.targetBps, band: e.bandBps }];
      }),
    );
}

export const RiskLimitsSchema = z
  .object({
    maxTradeUsd: UsdDecimalSchema,
    maxSlippageBps: BpsSchema,
    maxOracleDeviationBps: BpsSchema,
    maxPriceAgeSeconds: z.number().int().positive().max(86_400),
    maxFillDeviationBps: BpsSchema.default(25 as Bps),
  })
  .transform((l): RiskLimits => l);

export function createPortfolioSchema(registry: AssetRegistry = BASE_ASSETS) {
  return z.object({
    id: PortfolioIdSchema,
    name: z.string().min(1).max(80),
    vault: AddressSchema,
    allocation: allocationSchema(registry),
    limits: RiskLimitsSchema,
    minTradeUsd: UsdDecimalSchema,
  });
}

export const PriceSnapshotSchema = z.object({
  source: z.string().min(1),
  observedAt: z.number().int().positive(),
  prices: z.record(AssetIdSchema, UsdPriceDecimalSchema),
});
export type PriceSnapshot = z.output<typeof PriceSnapshotSchema>;

export type PortfolioConfig = z.output<ReturnType<typeof createPortfolioSchema>>;
type PortfolioConfigInput = z.input<ReturnType<typeof createPortfolioSchema>>;
/** Canonical JSON form: like the request input, but with every defaulted field written out. */
export type PortfolioConfigJson = Omit<PortfolioConfigInput, "limits"> & { limits: { [K in keyof PortfolioConfigInput["limits"]]-?: Exclude<PortfolioConfigInput["limits"][K], undefined> } };

/** Canonical JSON form; `createPortfolioSchema().parse(portfolioConfigToJson(c))` round-trips. */
export function portfolioConfigToJson(c: PortfolioConfig): PortfolioConfigJson {
  return {
    id: c.id,
    name: c.name,
    vault: c.vault,
    allocation: c.allocation.map((e) => ({ asset: e.asset.id, targetBps: e.target, bandBps: e.band })),
    limits: {
      maxTradeUsd: formatUnits(c.limits.maxTradeUsd, USD_DECIMALS),
      maxSlippageBps: c.limits.maxSlippageBps,
      maxOracleDeviationBps: c.limits.maxOracleDeviationBps,
      maxPriceAgeSeconds: c.limits.maxPriceAgeSeconds,
      maxFillDeviationBps: c.limits.maxFillDeviationBps,
    },
    minTradeUsd: formatUnits(c.minTradeUsd, USD_DECIMALS),
  };
}
