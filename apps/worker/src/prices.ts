import { PRICE_DECIMALS, formatUnits, parseUnits } from "@mini-drift/domain";
import { z } from "zod";

// Price sources. Each adapter turns an untrusted HTTP response into a FeedSnapshot:
// decimal strings with at most 8 places, parsed again by the domain's PriceSnapshotSchema.
// Conversion is exact where the source allows it (Pyth: integer + exponent, Coinbase:
// decimal strings) and rounds exactly once, downward to 8 dp, everywhere else.

export const TRACKED = ["ETH", "cbBTC", "USDC"] as const;
export type Tracked = (typeof TRACKED)[number];

export const FeedSnapshotSchema = z.object({
  source: z.string().min(1),
  /** Unix seconds. The oldest per-asset timestamp, so staleness checks are conservative. */
  observedAt: z.number().int().positive(),
  prices: z.record(z.string(), z.string()),
});
export type FeedSnapshot = z.infer<typeof FeedSnapshotSchema>;

export const PriceSnapshotSetSchema = z.object({
  takenAt: z.number().int().positive(),
  feeds: z.record(z.string(), FeedSnapshotSchema),
  errors: z.record(z.string(), z.string()),
});
export type PriceSnapshotSet = z.infer<typeof PriceSnapshotSetSchema>;

const DECIMAL_RE = /^(0|[1-9]\d*)(\.\d+)?$/;

/** Truncate a non-negative decimal string to 8 dp. "1327.123456789" -> "1327.12345678". */
export function toPriceString(s: string): string {
  if (!DECIMAL_RE.test(s)) throw new Error(`not a decimal: ${s}`);
  const [whole = "0", frac = ""] = s.split(".");
  const raw = parseUnits(`${whole}${frac ? `.${frac.slice(0, PRICE_DECIMALS)}` : ""}`, PRICE_DECIMALS);
  if (raw <= 0n) throw new Error(`non-positive price: ${s}`);
  return formatUnits(raw, PRICE_DECIMALS);
}

/** Pyth: price = mantissa * 10^expo. Exact for expo >= -8, truncated below that. */
export function pythToPriceString(mantissa: string, expo: number): string {
  if (!/^-?\d+$/.test(mantissa) || !Number.isInteger(expo)) throw new Error(`bad pyth price ${mantissa}e${expo}`);
  const m = BigInt(mantissa);
  if (m <= 0n) throw new Error(`non-positive pyth price ${mantissa}`);
  const shift = expo + PRICE_DECIMALS;
  const raw = shift >= 0 ? m * 10n ** BigInt(shift) : m / 10n ** BigInt(-shift);
  if (raw <= 0n) throw new Error(`pyth price rounds to zero ${mantissa}e${expo}`);
  return formatUnits(raw, PRICE_DECIMALS);
}

/**
 * JSON numbers (CoinGecko) are doubles by the time JSON.parse returns. Use the literal source
 * text when the runtime exposes it (V8/workerd: JSON.parse reviver context), else the shortest
 * round-trip representation, which matches the literal for the <=17 significant digits sent.
 */
export function parseJsonKeepingNumberText(text: string): unknown {
  return JSON.parse(text, function (this: unknown, _key: string, value: unknown, context?: { source?: string }) {
    if (typeof value !== "number") return value;
    const src = context?.source;
    if (src !== undefined && DECIMAL_RE.test(src)) return src;
    const s = String(value);
    return /e/i.test(s) ? value.toFixed(12) : s;
  } as (key: string, value: unknown) => unknown);
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const TIMEOUT_MS = 5_000;

async function getText(fetchFn: Fetch, url: string, headers: Record<string, string> = {}): Promise<{ text: string; date: number }> {
  const res = await fetchFn(url, { headers: { accept: "application/json", "user-agent": "mini-drift/0.1", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${url.split("?")[0]} -> HTTP ${res.status}`);
  const dateHeader = res.headers.get("date");
  const date = dateHeader ? Math.floor(Date.parse(dateHeader) / 1000) : Math.floor(Date.now() / 1000);
  return { text: await res.text(), date };
}

// ---- Pyth Hermes ---------------------------------------------------------

export const PYTH_FEEDS: Record<Tracked, string> = {
  ETH: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  cbBTC: "2817d7bfe5c64b8ea956e9a26f573ef64e72e4d7891f2d6af9bcc93f7aff9a97",
  USDC: "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a",
};

const PythResponseSchema = z.object({
  parsed: z.array(
    z.object({
      id: z.string(),
      price: z.object({ price: z.string(), expo: z.number().int(), publish_time: z.number().int() }),
    }),
  ),
});

export function parsePyth(body: unknown): FeedSnapshot {
  const { parsed } = PythResponseSchema.parse(body);
  const byId = new Map(parsed.map((p) => [p.id.replace(/^0x/, ""), p.price]));
  const prices: Record<string, string> = {};
  let observedAt = Number.POSITIVE_INFINITY;
  for (const asset of TRACKED) {
    const p = byId.get(PYTH_FEEDS[asset]);
    if (p === undefined) throw new Error(`pyth: no price for ${asset}`);
    prices[asset] = pythToPriceString(p.price, p.expo);
    observedAt = Math.min(observedAt, p.publish_time);
  }
  return { source: "pyth", observedAt, prices };
}

export async function fetchPyth(fetchFn: Fetch, apiKey: string): Promise<FeedSnapshot> {
  const qs = TRACKED.map((a) => `ids[]=${PYTH_FEEDS[a]}`).join("&");
  // Hermes moved latest-price endpoints behind API keys. Header name per Pyth's key docs.
  const { text } = await getText(fetchFn, `https://hermes.pyth.network/v2/updates/price/latest?parsed=true&${qs}`, {
    authorization: `Bearer ${apiKey}`,
  });
  return parsePyth(JSON.parse(text));
}

// ---- Coinbase spot -------------------------------------------------------

/** Coinbase lists no cbBTC-USD pair; BTC-USD is the proxy. A cbBTC depeg would not show here. */
export const COINBASE_PAIRS: Record<Tracked, string> = { ETH: "ETH-USD", cbBTC: "BTC-USD", USDC: "USDC-USD" };

const CoinbaseResponseSchema = z.object({ data: z.object({ amount: z.string(), currency: z.literal("USD") }) });

export function parseCoinbase(bodies: Record<Tracked, unknown>, observedAt: number): FeedSnapshot {
  const prices: Record<string, string> = {};
  for (const asset of TRACKED) prices[asset] = toPriceString(CoinbaseResponseSchema.parse(bodies[asset]).data.amount);
  return { source: "coinbase", observedAt, prices };
}

export async function fetchCoinbase(fetchFn: Fetch): Promise<FeedSnapshot> {
  const results = await Promise.all(
    TRACKED.map(async (a) => [a, await getText(fetchFn, `https://api.coinbase.com/v2/prices/${COINBASE_PAIRS[a]}/spot`)] as const),
  );
  const bodies = Object.fromEntries(results.map(([a, r]) => [a, JSON.parse(r.text)])) as Record<Tracked, unknown>;
  return parseCoinbase(bodies, Math.min(...results.map(([, r]) => r.date)));
}

// ---- CoinGecko -----------------------------------------------------------

export const COINGECKO_IDS: Record<Tracked, string> = { ETH: "ethereum", cbBTC: "coinbase-wrapped-btc", USDC: "usd-coin" };

const CoinGeckoEntrySchema = z.object({ usd: z.string(), last_updated_at: z.string().regex(/^\d+$/) });

/** Expects the output of parseJsonKeepingNumberText (numbers as strings). */
export function parseCoinGecko(body: unknown): FeedSnapshot {
  const record = z.record(z.string(), CoinGeckoEntrySchema).parse(body);
  const prices: Record<string, string> = {};
  let observedAt = Number.POSITIVE_INFINITY;
  for (const asset of TRACKED) {
    const e = record[COINGECKO_IDS[asset]];
    if (e === undefined) throw new Error(`coingecko: no price for ${asset}`);
    prices[asset] = toPriceString(e.usd);
    observedAt = Math.min(observedAt, Number(e.last_updated_at));
  }
  return { source: "coingecko", observedAt, prices };
}

export async function fetchCoinGecko(fetchFn: Fetch): Promise<FeedSnapshot> {
  const ids = TRACKED.map((a) => COINGECKO_IDS[a]).join(",");
  const { text } = await getText(
    fetchFn,
    `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_last_updated_at=true`,
  );
  return parseCoinGecko(parseJsonKeepingNumberText(text));
}

// ---- Snapshot ------------------------------------------------------------

export interface SourceConfig {
  readonly pythApiKey?: string | undefined;
}

export async function takeSnapshot(fetchFn: Fetch, cfg: SourceConfig, now: number): Promise<PriceSnapshotSet> {
  const jobs: Array<[string, Promise<FeedSnapshot>]> = [
    ["coinbase", fetchCoinbase(fetchFn)],
    ["coingecko", fetchCoinGecko(fetchFn)],
  ];
  if (cfg.pythApiKey) jobs.unshift(["pyth", fetchPyth(fetchFn, cfg.pythApiKey)]);
  const settled = await Promise.allSettled(jobs.map(([, p]) => p));
  const feeds: Record<string, FeedSnapshot> = {};
  const errors: Record<string, string> = {};
  settled.forEach((r, i) => {
    const name = jobs[i]?.[0] ?? `source-${i}`;
    if (r.status === "fulfilled") feeds[name] = r.value;
    else errors[name] = r.reason instanceof Error ? r.reason.message : String(r.reason);
  });
  return { takenAt: now, feeds, errors };
}

/** Primary feed: Pyth if configured, else Coinbase. Secondary (oracle cross-check): CoinGecko. */
export const PRIMARY_ORDER = ["pyth", "coinbase"] as const;
export const SECONDARY = "coingecko";

export function primaryFeed(s: PriceSnapshotSet): FeedSnapshot | undefined {
  for (const name of PRIMARY_ORDER) {
    const f = s.feeds[name];
    if (f) return f;
  }
  return undefined;
}

/** For drift detection only: any feed will do. Execution still needs primary + secondary to agree. */
export function driftFeed(s: PriceSnapshotSet): FeedSnapshot | undefined {
  return primaryFeed(s) ?? s.feeds[SECONDARY];
}
