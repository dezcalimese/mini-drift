import { describe, expect, test } from "bun:test";
import {
  type AssetId,
  AddressSchema,
  BigIntStringSchema,
  PriceSnapshotSchema,
  TokenAmountSchema,
  UsdPriceDecimalSchema,
  allocationSchema,
  createPortfolioSchema,
  price,
  portfolioConfigToJson,
  tokenAmountToJson,
  usd,
} from "../src";

const alloc = (entries: Array<[string, number, number]>) =>
  entries.map(([asset, targetBps, bandBps]) => ({ asset, targetBps, bandBps }));

describe("allocationSchema", () => {
  const schema = allocationSchema();

  test("accepts 40/30/30", () => {
    const r = schema.parse(alloc([["ETH", 4000, 500], ["cbBTC", 3000, 500], ["USDC", 3000, 500]]));
    expect<unknown>(r.map((e) => e.asset.id)).toEqual(["ETH", "cbBTC", "USDC"]);
    expect<unknown>(r[1]?.asset.decimals).toBe(8);
  });

  test("accepts one asset at 100%", () => {
    expect(schema.safeParse(alloc([["USDC", 10_000, 100]])).success).toBe(true);
  });

  test("rejects targets not summing to 10000", () => {
    expect(schema.safeParse(alloc([["ETH", 4000, 500], ["USDC", 5999, 500]])).success).toBe(false);
  });

  test("rejects duplicates, unknown assets, fractional bps, zero bands", () => {
    expect(schema.safeParse(alloc([["ETH", 5000, 500], ["ETH", 5000, 500]])).success).toBe(false);
    expect(schema.safeParse(alloc([["DOGE", 10_000, 500]])).success).toBe(false);
    expect(schema.safeParse(alloc([["ETH", 4000.5, 500], ["USDC", 5999.5, 500]])).success).toBe(false);
    expect(schema.safeParse(alloc([["USDC", 10_000, 0]])).success).toBe(false);
  });
});

describe("bigint boundaries", () => {
  test("integer strings only", () => {
    expect(BigIntStringSchema.parse("123456789012345678901234567890")).toBe(123456789012345678901234567890n);
    for (const bad of ["-1", "1.0", "01", "1e18", "", " 1"]) expect(BigIntStringSchema.safeParse(bad).success).toBe(false);
  });

  test("numbers are refused (precision loss past 2^53)", () => {
    expect(BigIntStringSchema.safeParse(1).success).toBe(false);
  });

  test("token amount round trips through JSON", () => {
    const a = TokenAmountSchema.parse({ raw: "1500000000000000001", decimals: 18 });
    expect(TokenAmountSchema.parse(JSON.parse(JSON.stringify(tokenAmountToJson(a))))).toEqual(a);
  });

  test("prices: positive, at most 8 dp", () => {
    expect(UsdPriceDecimalSchema.parse("3150.12345678")).toBe(price("3150.12345678"));
    expect(UsdPriceDecimalSchema.safeParse("3150.123456789").success).toBe(false);
    expect(UsdPriceDecimalSchema.safeParse("0").success).toBe(false);
  });
});

describe("other boundaries", () => {
  test("addresses are lowercased", () => {
    expect(AddressSchema.parse("0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf")).toBe(
      "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf" as never,
    );
    expect(AddressSchema.safeParse("0x123").success).toBe(false);
  });

  test("price snapshot", () => {
    const s = PriceSnapshotSchema.parse({ source: "pyth", observedAt: 1_800_000_000, prices: { ETH: "3000.5" } });
    expect<unknown>(s.prices["ETH" as AssetId]).toBe(price("3000.5"));
  });

  test("create portfolio", () => {
    const r = createPortfolioSchema().safeParse({
      id: "core-40-30-30",
      name: "Core",
      vault: "0x000000000000000000000000000000000000dEaD",
      allocation: alloc([["ETH", 4000, 500], ["cbBTC", 3000, 500], ["USDC", 3000, 500]]),
      limits: { maxTradeUsd: "5000", maxSlippageBps: 50, maxOracleDeviationBps: 100, maxPriceAgeSeconds: 600 },
      minTradeUsd: "10",
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.limits.maxTradeUsd).toBe(usd("5000"));
  });
});

test("portfolio config round-trips through its JSON form", () => {
  const input = {
    id: "rt-1",
    name: "RT",
    vault: "0x000000000000000000000000000000000000dead",
    allocation: alloc([["ETH", 5000, 300], ["USDC", 5000, 300]]),
    limits: { maxTradeUsd: "1234.5", maxSlippageBps: 30, maxOracleDeviationBps: 75, maxPriceAgeSeconds: 300, maxFillDeviationBps: 25 },
    minTradeUsd: "0.01",
  };
  const parsed = createPortfolioSchema().parse(input);
  expect(portfolioConfigToJson(parsed)).toEqual(input);
});
