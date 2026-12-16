import { describe, expect, test } from "bun:test";
import { amountForValue, decimals, formatUnits, parseUnits, price, tokenAmount, usd, valueOf } from "../src";

describe("parseUnits / formatUnits", () => {
  test("exact conversion", () => {
    expect(parseUnits("1.5", 6)).toBe(1_500_000n);
    expect(parseUnits("0", 18)).toBe(0n);
    expect(parseUnits("0.000000000000000001", 18)).toBe(1n);
    expect(formatUnits(1_500_000n, 6)).toBe("1.5");
    expect(formatUnits(1n, 18)).toBe("0.000000000000000001");
    expect(formatUnits(-25n, 1)).toBe("-2.5");
  });

  test("refuses to silently round extra precision", () => {
    expect(() => parseUnits("1.0000001", 6)).toThrow();
  });

  test("rejects malformed numbers", () => {
    for (const bad of ["-1", "1e6", "01", ".5", "1.", "", "NaN"]) expect(() => parseUnits(bad, 6)).toThrow();
  });

  test("negative token amounts cannot be constructed", () => {
    expect(() => tokenAmount(-1n, decimals(6))).toThrow();
  });
});

describe("valueOf / amountForValue", () => {
  const d18 = decimals(18);
  const d6 = decimals(6);
  const d8 = decimals(8);

  test("values across decimals", () => {
    expect(valueOf(tokenAmount(10n ** 18n, d18), price("3000"))).toBe(usd("3000"));
    expect(valueOf(tokenAmount(1_000_000n, d6), price("1"))).toBe(usd("1"));
    expect(valueOf(tokenAmount(1n, d8), price("100000"))).toBe(usd("0.001"));
  });

  test("1 wei keeps value at WAD precision (no truncation to zero)", () => {
    expect<unknown>(valueOf(tokenAmount(1n, d18), price("3000"))).toBe(3000n);
  });

  test("amountForValue rounds down: buying back never exceeds the value", () => {
    const p = price("3000.33333333");
    const v = usd("1234.567890123456789");
    const a = amountForValue(v, p, d18);
    expect(valueOf(a, p) <= v).toBe(true);
    const plusOne = tokenAmount(a.raw + 1n, d18);
    expect(valueOf(plusOne, p) >= v).toBe(true);
  });

  test("value too small for one base unit rounds to zero", () => {
    expect(amountForValue(usd("0.000001"), price("100000"), d8).raw).toBe(0n);
  });
});
