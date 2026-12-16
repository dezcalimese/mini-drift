import { type Brand, invariant } from "./brand";

/** Lowercased 20-byte hex address. Checksumming is a presentation concern for packages/chain. */
export type Address = Brand<`0x${string}`, "Address">;
export type PortfolioId = Brand<string, "PortfolioId">;
export type AssetId = Brand<string, "AssetId">;
export type RunId = Brand<string, "RunId">;

export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const PORTFOLIO_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
export const ASSET_ID_RE = /^[A-Za-z0-9]{2,16}$/;

export function address(s: string): Address {
  invariant(ADDRESS_RE.test(s), `invalid address: ${s}`);
  return s.toLowerCase() as Address;
}

export function portfolioId(s: string): PortfolioId {
  invariant(PORTFOLIO_ID_RE.test(s), `invalid portfolio id: ${s}`);
  return s as PortfolioId;
}

export function assetId(s: string): AssetId {
  invariant(ASSET_ID_RE.test(s), `invalid asset id: ${s}`);
  return s as AssetId;
}

export function runId(s: string): RunId {
  invariant(s.length > 0 && s.length <= 128, `invalid run id: ${s}`);
  return s as RunId;
}
