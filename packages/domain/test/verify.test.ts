import { describe, expect, test } from "bun:test";
import { type FilledTrade, type Holdings, bps, verifyExecution } from "../src";
import { BTC, ETH, USDC, btc, eth, holdings, usdc } from "./fixtures";

const before = holdings({ usdc: "10000" });
const trades: FilledTrade[] = [
  { from: USDC, to: ETH, amountIn: usdc("4000"), minOut: eth("1.32"), quotedOut: eth("1.33") },
  { from: USDC, to: BTC, amountIn: usdc("3000"), minOut: btc("0.0297"), quotedOut: btc("0.03") },
];
const TOL = bps(50);

const after = (h: { eth?: string; btc?: string; usdc?: string }): Holdings => holdings(h);

describe("verifyExecution", () => {
  test("fills matching the quotes pass and report deltas", () => {
    const r = verifyExecution(before, after({ usdc: "3000", eth: "1.33", btc: "0.03" }), trades, TOL);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.get(USDC)).toBe(-7000_000000n);
  });

  test("sold amount must match exactly, to the base unit", () => {
    const r = verifyExecution(before, after({ usdc: "2999.999999", eth: "1.33", btc: "0.03" }), trades, TOL);
    expect(r.ok ? [] : r.error.map((m) => m.kind)).toEqual(["SOLD_MISMATCH"]);
  });

  test("received below minOut", () => {
    const r = verifyExecution(before, after({ usdc: "3000", eth: "1.31", btc: "0.03" }), trades, TOL);
    expect(r.ok ? [] : r.error.map((m) => m.kind)).toEqual(["RECEIVED_BELOW_MIN"]);
  });

  test("received above minOut but far off the quote (e.g. skimmed)", () => {
    // 1.3234 vs quoted 1.33 is ~50.4 bps off: past a 50 bps tolerance, above the 1.32 minOut.
    const r = verifyExecution(before, after({ usdc: "3000", eth: "1.3233", btc: "0.03" }), trades, TOL);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error[0]).toMatchObject({ kind: "RECEIVED_OFF_QUOTE", asset: ETH });
  });

  test("an asset outside the plan must not move", () => {
    const h: Holdings = new Map(before).set(ETH, eth("1"));
    const onlyBtc = [trades[1] as FilledTrade];
    const r = verifyExecution(h, new Map(h).set(USDC, usdc("7000")).set(BTC, btc("0.03")).set(ETH, eth("0.9")), onlyBtc, TOL);
    expect(r.ok ? [] : r.error.map((m) => m.kind)).toEqual(["UNEXPECTED_CHANGE"]);
  });

  test("nothing traded, nothing moved", () => {
    expect(verifyExecution(before, before, [], TOL).ok).toBe(true);
  });

  test("collects every mismatch", () => {
    const r = verifyExecution(before, after({ usdc: "0", eth: "0", btc: "0" }), trades, TOL);
    expect(r.ok ? 0 : r.error.length).toBe(3);
  });
});
