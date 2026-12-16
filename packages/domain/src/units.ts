import { type Brand, invariant } from "./brand";

// ---------------------------------------------------------------------------
// Basis points
// ---------------------------------------------------------------------------

export const BPS_DENOMINATOR = 10_000n;

/** Integer basis points in [0, 10_000]. */
export type Bps = Brand<number, "Bps">;
/** Integer basis points, may be negative (drift). */
export type SignedBps = Brand<number, "SignedBps">;

export function bps(n: number): Bps {
  invariant(Number.isInteger(n) && n >= 0 && n <= 10_000, `invalid bps: ${n}`);
  return n as Bps;
}

export function signedBps(n: number): SignedBps {
  invariant(Number.isInteger(n) && Math.abs(n) <= 10_000, `invalid signed bps: ${n}`);
  return n as SignedBps;
}

/** floor(x * b / 10_000) */
export function mulBps(x: bigint, b: Bps): bigint {
  return (x * BigInt(b)) / BPS_DENOMINATOR;
}

// ---------------------------------------------------------------------------
// Token amounts: integer base units + decimals. Never a float.
// ---------------------------------------------------------------------------

export type Decimals = Brand<number, "Decimals">;

export function decimals(n: number): Decimals {
  invariant(Number.isInteger(n) && n >= 0 && n <= 36, `invalid decimals: ${n}`);
  return n as Decimals;
}

export type TokenAmount = Brand<{ readonly raw: bigint; readonly decimals: Decimals }, "TokenAmount">;

export function tokenAmount(raw: bigint, dec: Decimals): TokenAmount {
  invariant(raw >= 0n, `negative token amount: ${raw}`);
  return { raw, decimals: dec } as TokenAmount;
}

export const zeroAmount = (dec: Decimals): TokenAmount => tokenAmount(0n, dec);

// ---------------------------------------------------------------------------
// USD fixed point.
//   UsdPrice: USD per 1 whole token, 8 decimals (Chainlink/Pyth convention).
//   UsdValue: USD, 18 decimals (WAD) so that valuing 1 wei never truncates to 0 needlessly.
// ---------------------------------------------------------------------------

export const PRICE_DECIMALS = 8;
export const USD_DECIMALS = 18;

export type UsdPrice = Brand<bigint, "UsdPrice">;
export type UsdValue = Brand<bigint, "UsdValue">;

export function usdPrice(raw: bigint): UsdPrice {
  invariant(raw > 0n, `price must be positive: ${raw}`);
  return raw as UsdPrice;
}

export function usdValue(raw: bigint): UsdValue {
  invariant(raw >= 0n, `negative usd value: ${raw}`);
  return raw as UsdValue;
}

const pow10 = (n: number): bigint => 10n ** BigInt(n);

/** USD value of `amount` at `price`, rounded down. */
export function valueOf(amount: TokenAmount, price: UsdPrice): UsdValue {
  const num = amount.raw * price * pow10(USD_DECIMALS);
  const den = pow10(amount.decimals + PRICE_DECIMALS);
  return usdValue(num / den);
}

/** Token amount worth at most `value` at `price`, rounded down (never over-spends). */
export function amountForValue(value: UsdValue, price: UsdPrice, dec: Decimals): TokenAmount {
  const num = value * pow10(dec + PRICE_DECIMALS);
  const den = price * pow10(USD_DECIMALS);
  return tokenAmount(num / den, dec);
}

// ---------------------------------------------------------------------------
// Exact decimal-string <-> bigint conversion (boundary helpers).
// ---------------------------------------------------------------------------

const DECIMAL_RE = /^(0|[1-9]\d*)(\.\d+)?$/;

/** "1.5" with 6 decimals -> 1_500_000n. Rejects strings with more precision than `dec` (no silent rounding). */
export function parseUnits(s: string, dec: number): bigint {
  invariant(DECIMAL_RE.test(s), `not a non-negative decimal: ${s}`);
  const [whole = "0", frac = ""] = s.split(".");
  invariant(frac.length <= dec, `too many decimal places (${frac.length} > ${dec}): ${s}`);
  return BigInt(whole) * pow10(dec) + BigInt(frac.padEnd(dec, "0") || "0");
}

export function formatUnits(raw: bigint, dec: number): string {
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const base = pow10(dec);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(dec, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

export const usd = (s: string): UsdValue => usdValue(parseUnits(s, USD_DECIMALS));
export const price = (s: string): UsdPrice => usdPrice(parseUnits(s, PRICE_DECIMALS));
export const amount = (s: string, dec: Decimals): TokenAmount => tokenAmount(parseUnits(s, dec), dec);

export const absBig = (x: bigint): bigint => (x < 0n ? -x : x);
export const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);
