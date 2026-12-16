import { type Address, address } from "@mini-drift/domain";

/** Uniswap v3 on Base mainnet (8453). Verified on a fork: all three have code. */
export const BASE_UNISWAP = {
  quoterV2: address("0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a"),
  swapRouter02: address("0x2626664c2603336E57B271c5C0b26F421741e481"),
  factory: address("0x33128a8fC17869897dcE68Ed026d694621f6FDfD"),
} as const satisfies Record<string, Address>;

export const FEE_TIERS = [100, 500, 3000, 10_000] as const;
export type FeeTier = (typeof FEE_TIERS)[number];
export const isFeeTier = (n: number): n is FeeTier => (FEE_TIERS as readonly number[]).includes(n);
