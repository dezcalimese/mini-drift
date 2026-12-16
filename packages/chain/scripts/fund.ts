/**
 * Fund a vault on a local Anvil fork of Base with real tokens bought from real pools.
 *   bun run fund <vault> [keepWeth=3] [ethToCbbtc=2.25] [ethToUsdc=2.25] [rpc=http://127.0.0.1:8545]
 */
import { BASE_ASSETS, address, assetId, bps, formatUnits } from "@mini-drift/domain";
import { fundVault } from "../src/anvil";
import { chainClient } from "../src/client";
import { readHoldings } from "../src/balances";

const [vaultArg, keepWeth = "3", toBtc = "2.25", toUsdc = "2.25", rpc = "http://127.0.0.1:8545"] = process.argv.slice(2);
if (!vaultArg) throw new Error("usage: bun run fund <vault> [keepWeth] [ethToCbbtc] [ethToUsdc] [rpc]");
const vault = address(vaultArg);
const asset = (id: string) => {
  const a = BASE_ASSETS.get(assetId(id));
  if (!a) throw new Error(id);
  return a;
};
const client = chainClient(rpc);
const buys = [
  { token: asset("cbBTC").address, ethIn: toBtc },
  { token: asset("USDC").address, ethIn: toUsdc },
].filter((b) => Number(b.ethIn) > 0);
await fundVault(client, rpc, vault, asset("ETH").address, { keepWeth, buys });

const alloc = [...BASE_ASSETS.values()].map((a) => ({ asset: a, target: bps(0), band: bps(0) }));
const { holdings, blockNumber } = await readHoldings(client, vault, alloc);
console.log(`vault ${vault} @ block ${blockNumber}`);
for (const [id, amt] of holdings) console.log(`  ${id.padEnd(6)} ${formatUnits(amt.raw, amt.decimals)}`);
