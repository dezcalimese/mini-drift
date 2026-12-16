import { describe, expect, test } from "bun:test";
import {
  PYTH_FEEDS,
  type PriceSnapshotSet,
  driftFeed,
  parseCoinGecko,
  parseCoinbase,
  parseJsonKeepingNumberText,
  parsePyth,
  primaryFeed,
  pythToPriceString,
  takeSnapshot,
  toPriceString,
} from "../src/prices";
import { PriceSnapshotSchema } from "@mini-drift/domain";

describe("exact price conversion", () => {
  test("decimal strings truncate (never round up) to 8 dp", () => {
    expect(toPriceString("1327.885")).toBe("1327.885");
    expect(toPriceString("0.999999999")).toBe("0.99999999");
    expect(toPriceString("1")).toBe("1");
    expect(() => toPriceString("0")).toThrow();
    expect(() => toPriceString("0.000000001")).toThrow(); // truncates to zero
    expect(() => toPriceString("-1")).toThrow();
    expect(() => toPriceString("1e3")).toThrow();
  });

  test("pyth mantissa/exponent", () => {
    expect(pythToPriceString("132788500000", -8)).toBe("1327.885");
    expect(pythToPriceString("99995432", -8)).toBe("0.99995432");
    expect(pythToPriceString("1327885", -3)).toBe("1327.885");
    expect(pythToPriceString("1234567890123", -10)).toBe("123.45678901"); // truncated
    expect(() => pythToPriceString("-5", -8)).toThrow();
    expect(() => pythToPriceString("5", -10)).toThrow(); // rounds to zero
  });

  test("JSON number literals keep their text", () => {
    const v = parseJsonKeepingNumberText('{"a":0.999542,"b":43188,"c":0.1}') as Record<string, string>;
    expect(v).toEqual({ a: "0.999542", b: "43188", c: "0.1" });
  });
});

describe("source parsers", () => {
  test("pyth", () => {
    const f = parsePyth({
      parsed: [
        { id: PYTH_FEEDS.ETH, price: { price: "132788500000", expo: -8, publish_time: 1_800_000_010 } },
        { id: `0x${PYTH_FEEDS.cbBTC}`, price: { price: "4318800000000", expo: -8, publish_time: 1_800_000_000 } },
        { id: PYTH_FEEDS.USDC, price: { price: "99995432", expo: -8, publish_time: 1_800_000_020 } },
      ],
    });
    expect(f).toEqual({
      source: "pyth",
      observedAt: 1_800_000_000, // oldest asset wins
      prices: { ETH: "1327.885", cbBTC: "43188", USDC: "0.99995432" },
    });
    expect(() => parsePyth({ parsed: [] })).toThrow();
  });

  test("coinbase", () => {
    const f = parseCoinbase(
      {
        ETH: { data: { amount: "1327.885", base: "ETH", currency: "USD" } },
        cbBTC: { data: { amount: "43154.695", base: "BTC", currency: "USD" } },
        USDC: { data: { amount: "1", base: "USDC", currency: "USD" } },
      },
      1_800_000_000,
    );
    expect(f.prices).toEqual({ ETH: "1327.885", cbBTC: "43154.695", USDC: "1" });
    expect(() => parseCoinbase({ ETH: { data: { amount: "1", currency: "EUR" } }, cbBTC: {}, USDC: {} }, 1)).toThrow();
  });

  test("coingecko from raw text", () => {
    const text =
      '{"ethereum":{"usd":1329.56,"last_updated_at":1797434268},"coinbase-wrapped-btc":{"usd":43188,"last_updated_at":1797434287},"usd-coin":{"usd":0.999542,"last_updated_at":1797434287}}';
    const f = parseCoinGecko(parseJsonKeepingNumberText(text));
    expect(f).toEqual({
      source: "coingecko",
      observedAt: 1797434268,
      prices: { ETH: "1329.56", cbBTC: "43188", USDC: "0.999542" },
    });
  });

  test("every feed passes the domain boundary schema", () => {
    const f = parseCoinbase(
      { ETH: { data: { amount: "3000.123456789", currency: "USD" } }, cbBTC: { data: { amount: "1", currency: "USD" } }, USDC: { data: { amount: "1", currency: "USD" } } },
      1_800_000_000,
    );
    expect(PriceSnapshotSchema.safeParse(f).success).toBe(true);
  });
});

describe("snapshot", () => {
  const cbBody = (amount: string) => JSON.stringify({ data: { amount, currency: "USD" } });
  const cgBody =
    '{"ethereum":{"usd":3001,"last_updated_at":1800000000},"coinbase-wrapped-btc":{"usd":100000,"last_updated_at":1800000000},"usd-coin":{"usd":1,"last_updated_at":1800000000}}';

  const fakeFetch = (fail: Set<string>) => async (url: string) => {
    const host = new URL(url).host;
    if (fail.has(host)) return new Response("down", { status: 503 });
    if (host === "api.coingecko.com") return new Response(cgBody, { headers: { date: "Fri, 15 Jan 2027 08:00:00 GMT" } });
    return new Response(cbBody(url.includes("ETH") ? "3000" : url.includes("BTC") ? "100000" : "1"), {
      headers: { date: "Fri, 15 Jan 2027 08:00:00 GMT" },
    });
  };

  test("collects feeds and errors independently", async () => {
    const s = await takeSnapshot(fakeFetch(new Set(["api.coingecko.com"])), {}, 1_800_000_001);
    expect(Object.keys(s.feeds)).toEqual(["coinbase"]);
    expect(s.errors["coingecko"]).toContain("503");
    expect(primaryFeed(s)?.source).toBe("coinbase");
  });

  test("drift falls back to the secondary when no primary is up", async () => {
    const s: PriceSnapshotSet = await takeSnapshot(fakeFetch(new Set(["api.coinbase.com"])), {}, 1);
    expect(primaryFeed(s)).toBeUndefined();
    expect(driftFeed(s)?.source).toBe("coingecko");
  });

  test("pyth is used only when a key is configured", async () => {
    const s = await takeSnapshot(fakeFetch(new Set()), {}, 1);
    expect(s.feeds["pyth"]).toBeUndefined();
  });
});
