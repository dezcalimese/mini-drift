import {
  type Allocation,
  type AssetId,
  type Holdings,
  type Prices,
  type TokenAmount,
  BASE_ASSETS,
  amount,
  assetId,
  bps,
  price,
} from "../src";

export const ETH = assetId("ETH");
export const BTC = assetId("cbBTC");
export const USDC = assetId("USDC");

const asset = (id: AssetId) => {
  const a = BASE_ASSETS.get(id);
  if (a === undefined) throw new Error(`fixture asset ${id}`);
  return a;
};
export const A = { ETH: asset(ETH), BTC: asset(BTC), USDC: asset(USDC) };

/** 40% ETH / 30% cbBTC / 30% USDC, 5% bands. */
export const ALLOC: Allocation = [
  { asset: A.ETH, target: bps(4000), band: bps(500) },
  { asset: A.BTC, target: bps(3000), band: bps(500) },
  { asset: A.USDC, target: bps(3000), band: bps(500) },
];

export const PRICES: Prices = new Map([
  [ETH, price("3000")],
  [BTC, price("100000")],
  [USDC, price("1")],
]);

export const eth = (s: string): TokenAmount => amount(s, A.ETH.decimals);
export const btc = (s: string): TokenAmount => amount(s, A.BTC.decimals);
export const usdc = (s: string): TokenAmount => amount(s, A.USDC.decimals);

export const holdings = (h: { eth?: string; btc?: string; usdc?: string }): Holdings =>
  new Map([
    [ETH, eth(h.eth ?? "0")],
    [BTC, btc(h.btc ?? "0")],
    [USDC, usdc(h.usdc ?? "0")],
  ]);

/** $10,000 split exactly 40/30/30. */
export const BALANCED = holdings({ eth: "1.333333333333333333", btc: "0.03", usdc: "3000" });

export function unwrap<T, E>(r: { ok: true; value: T } | { ok: false; error: E }): T {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  return r.value;
}
