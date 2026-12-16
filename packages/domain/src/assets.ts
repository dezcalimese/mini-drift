import { type Address, type AssetId, address, assetId } from "./ids";
import { type Decimals, decimals } from "./units";

export interface Asset {
  readonly id: AssetId;
  readonly decimals: Decimals;
  /** ERC-20 used for swaps. Native ETH is represented by WETH. */
  readonly address: Address;
}

export type AssetRegistry = ReadonlyMap<AssetId, Asset>;

const mk = (id: string, dec: number, addr: string): Asset => ({
  id: assetId(id),
  decimals: decimals(dec),
  address: address(addr),
});

/** Base mainnet (chain id 8453). Pure data, no I/O. */
export const BASE_ASSETS: AssetRegistry = new Map(
  [
    mk("ETH", 18, "0x4200000000000000000000000000000000000006"),
    mk("cbBTC", 8, "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf"),
    mk("USDC", 6, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
  ].map((a) => [a.id, a] as const),
);
