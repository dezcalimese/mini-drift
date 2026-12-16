/**
 * One-command demo against a local Anvil fork of Base.
 *
 *   bun run demo             happy path: drift detected -> real Uniswap swaps -> verified
 *   bun run demo:incident    same, with a fault that skims 1% of each swap's output -> paused
 *
 * Needs Anvil running (see README). Each run funds a fresh vault and creates a fresh
 * portfolio, so it can be repeated without resetting anything.
 */
import { chainClient, readHoldings } from "@mini-drift/chain";
import { fundVault } from "@mini-drift/chain/anvil";
import {
  type AssetId,
  type Holdings,
  type Prices,
  BASE_ASSETS,
  PriceSnapshotSchema,
  address,
  assetId,
  computeWeights,
  createPortfolioSchema,
  formatUnits,
} from "@mini-drift/domain";
import { z } from "zod";
import { PriceSnapshotSetSchema, primaryFeed } from "../src/prices";

const scenario = process.argv[2] === "incident" ? "incident" : "happy";
const RPC = process.env["RPC_URL"] ?? "http://127.0.0.1:8545";
const PORT = Number(process.env["DEMO_PORT"] ?? 8799);
const API = `http://localhost:${PORT}`;
const WORKER_DIR = `${import.meta.dir}/..`; // not URL.pathname: that keeps %20 for spaces
const WRANGLER = [process.execPath, "x", "wrangler"]; // bun x, without relying on PATH

// ---- output helpers ---------------------------------------------------------
const c = { bold: "\x1b[1m", dim: "\x1b[2m", green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", cyan: "\x1b[36m", reset: "\x1b[0m" };
const step = (n: number, s: string) => console.log(`\n${c.bold}${c.cyan}${n}. ${s}${c.reset}`);
const info = (s: string) => console.log(`   ${s}`);
const dim = (s: string) => console.log(`   ${c.dim}${s}${c.reset}`);

function asset(id: string) {
  const a = BASE_ASSETS.get(assetId(id));
  if (!a) throw new Error(`unknown asset ${id}`);
  return a;
}

// ---- preflight --------------------------------------------------------------
async function checkAnvil(): Promise<bigint> {
  try {
    const client = chainClient(RPC);
    const block = await client.getBlockNumber();
    // New blocks on a fork get the current time, so measure staleness from the block it forked at.
    const res = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_nodeInfo", params: [] }),
    });
    const info = z
      .object({ result: z.object({ forkConfig: z.object({ forkBlockNumber: z.number().int() }).partial() }) })
      .safeParse(await res.json());
    const forkBlock = info.success ? info.data.result.forkConfig.forkBlockNumber : undefined;
    if (forkBlock !== undefined) {
      const { timestamp } = await client.getBlock({ blockNumber: BigInt(forkBlock) });
      const ageMin = Math.round((Date.now() / 1000 - Number(timestamp)) / 60);
      if (ageMin > 15) {
        console.warn(`${c.yellow}The fork is from ~${ageMin} min ago. Live prices have likely moved, so quotes may miss minOut and the run will be rejected.${c.reset}`);
        console.warn(`${c.yellow}Restart Anvil at a fresh block before recording.${c.reset}\n`);
      }
    }
    return block;
  } catch {
    console.error(`${c.red}No chain at ${RPC}.${c.reset} Start the fork first:\n`);
    console.error("  anvil --fork-url https://mainnet.base.org --fork-block-number $(( $(cast block-number --rpc-url https://mainnet.base.org) - 30 ))\n");
    process.exit(1);
  }
}

async function portFree(): Promise<boolean> {
  try {
    await fetch(API, { signal: AbortSignal.timeout(500) });
    return false;
  } catch {
    return true;
  }
}

// ---- worker lifecycle -------------------------------------------------------
async function run(cmd: string[]): Promise<void> {
  const p = Bun.spawn(cmd, { cwd: WORKER_DIR, stdout: "ignore", stderr: "pipe" });
  if ((await p.exited) !== 0) throw new Error(`${cmd.join(" ")} failed:\n${await new Response(p.stderr).text()}`);
}

async function startWorker(): Promise<{ stop: () => void }> {
  const args = [...WRANGLER, "dev", "--port", String(PORT), "--test-scheduled"];
  if (scenario === "incident") args.push("--var", "FAULT_INJECTION:skim");
  const proc = Bun.spawn(args, { cwd: WORKER_DIR, stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  const deadline = Date.now() + 60_000;
  while (!seen.includes("Ready on")) {
    if (Date.now() > deadline) {
      proc.kill();
      throw new Error(`wrangler dev did not start:\n${seen.slice(-2000)}`);
    }
    const { value, done } = await reader.read();
    if (done) throw new Error(`wrangler dev exited:\n${seen.slice(-2000)}${await new Response(proc.stderr).text()}`);
    seen += decoder.decode(value);
  }
  // Keep draining output so the pipe never blocks the worker.
  void (async () => {
    for (;;) if ((await reader.read()).done) break;
  })();
  return { stop: () => proc.kill() };
}

// ---- API --------------------------------------------------------------------
async function api<S extends z.ZodType>(path: string, schema: S, init?: RequestInit): Promise<z.output<S>> {
  const res = await fetch(`${API}${path}`, init);
  const body: unknown = await res.json();
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${res.status}: ${JSON.stringify(body)}`);
  return schema.parse(body);
}

const RunsSchema = z.object({ runs: z.array(z.object({ id: z.string(), status: z.string(), error: z.unknown() })) });
const ReportSchema = z.object({
  workflow: z.object({ status: z.string() }).passthrough().nullable(),
  report: z
    .object({
      status: z.string(),
      error: z.unknown().optional(),
      stage: z.string().optional(),
      trades: z.array(
        z.object({
          from: z.string(),
          to: z.string(),
          amountIn: z.string(),
          minOut: z.string(),
          quotedOut: z.string().optional(),
          tx: z.object({ status: z.string(), hash: z.string().optional() }).optional(),
        }),
      ),
    })
    .nullable(),
});
const ViewSchema = z.object({ status: z.string(), pausedReason: z.string().nullable() });

// ---- display ----------------------------------------------------------------
async function livePrices(): Promise<Prices> {
  const snap = PriceSnapshotSetSchema.parse(await (await fetch(`${API}/prices/latest`)).json());
  const feed = primaryFeed(snap) ?? Object.values(snap.feeds)[0];
  if (!feed) throw new Error("no prices");
  const parsed = PriceSnapshotSchema.parse(feed);
  return new Map(Object.entries(parsed.prices) as Array<[AssetId, (typeof parsed.prices)[AssetId]]>);
}

function showHoldings(label: string, holdings: Holdings, prices: Prices | undefined, allocation: Parameters<typeof computeWeights>[0]) {
  const weights = prices ? computeWeights(allocation, holdings, prices) : undefined;
  const parts = allocation.map((e) => {
    const amt = holdings.get(e.asset.id);
    const qty = amt ? Number(formatUnits(amt.raw, amt.decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 }) : "0";
    const w = weights?.ok ? `${((weights.value.weights.get(e.asset.id) ?? 0) / 100).toFixed(1)}%` : "";
    return `${e.asset.id} ${qty}${w ? ` ${c.bold}(${w})${c.reset}` : ""}`;
  });
  info(`${label.padEnd(7)} ${parts.join("   ")}`);
}

const fmt = (raw: string, id: string) =>
  Number(formatUnits(BigInt(raw), asset(id).decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 });

// ---- main -------------------------------------------------------------------
const block = await checkAnvil();
if (!(await portFree())) {
  console.error(`${c.red}Port ${PORT} is busy.${c.reset} Stop the other server or set DEMO_PORT.`);
  process.exit(1);
}

const tag = Date.now().toString(36);
const id = `demo-${scenario}-${tag}`;
const vault = address(`0x${"de30".padEnd(28, "0")}${Date.now().toString(16).padStart(12, "0")}`);
const body = {
  id,
  name: `Demo (${scenario})`,
  vault,
  allocation: [
    { asset: "ETH", targetBps: 4000, bandBps: 500 },
    { asset: "cbBTC", targetBps: 3000, bandBps: 500 },
    { asset: "USDC", targetBps: 3000, bandBps: 500 },
  ],
  limits: { maxTradeUsd: "5000", maxSlippageBps: 100, maxOracleDeviationBps: 100, maxPriceAgeSeconds: 600 },
  minTradeUsd: "10",
};
const config = createPortfolioSchema().parse(body);

console.log(`${c.bold}mini-drift demo: ${scenario === "happy" ? "rebalance" : "incident (1% skim fault)"}${c.reset}`);
dim(`Base fork at block ${block} (${RPC}). No real funds, no private keys.`);

step(1, "Fund a vault with real tokens from real Uniswap pools on the fork");
await fundVault(chainClient(RPC), RPC, vault, asset("ETH").address, {
  keepWeth: "0.5",
  buys: [{ token: asset("USDC").address, ethIn: "7" }],
});
const before = await readHoldings(chainClient(RPC), vault, config.allocation);
info(`vault  ${vault}`);
showHoldings("now", before.holdings, undefined, config.allocation);

step(2, `Start the Worker${scenario === "incident" ? " with FAULT_INJECTION=skim" : ""}`);
await run([...WRANGLER, "d1", "migrations", "apply", "mini-drift", "--local"]);
const worker = await startWorker();
let exitCode = 0;
try {
  dim(`wrangler dev on :${PORT} (Worker, Durable Objects, Workflows, Queues, KV, D1, R2)`);

  step(3, "Create the portfolio: 40% ETH / 30% cbBTC / 30% USDC, 5% bands");
  await api("/portfolios", z.unknown(), { method: "POST", body: JSON.stringify(body) });
  info(`POST /portfolios -> ${id}`);
  dim("limits: max trade $5,000 · slippage 100 bps · oracle agreement 100 bps · prices < 10 min old · fills within 25 bps of quote");

  step(4, "Cron tick: live prices -> KV -> Queue -> PortfolioDO drift check");
  await fetch(`${API}/__scheduled?cron=*/5+*+*+*+*`);
  const prices = await livePrices();
  info(`prices ETH $${formatUnits(prices.get(asset("ETH").id) ?? 0n, 8)}   cbBTC $${formatUnits(prices.get(asset("cbBTC").id) ?? 0n, 8)}   USDC $${formatUnits(prices.get(asset("USDC").id) ?? 0n, 8)}`);
  showHoldings("weights", before.holdings, prices, config.allocation);
  info(`${c.yellow}USDC is far past its 5% band -> RebalanceWorkflow started${c.reset}`);

  step(5, "Workflow: lock -> snapshot -> plan + risk -> quote -> approve -> simulate -> execute -> verify");
  const started = Date.now();
  let runId = "";
  let status = "running";
  while (Date.now() - started < 240_000) {
    const { runs } = await api(`/portfolios/${id}/runs`, RunsSchema);
    const r = runs[0];
    if (r) {
      runId = r.id;
      status = r.status;
      if (status !== "running") break;
    }
    process.stdout.write(`\r   ${c.dim}running… ${Math.round((Date.now() - started) / 1000)}s${c.reset}`);
    await Bun.sleep(2000);
  }
  process.stdout.write("\r\x1b[2K");
  if (!runId) throw new Error("no run started (was the portfolio already within band?)");
  info(`run ${runId} finished in ${Math.round((Date.now() - started) / 1000)}s`);

  step(6, "Result");
  const { report } = await api(`/portfolios/${id}/runs/${runId}`, ReportSchema);
  for (const t of report?.trades ?? []) {
    info(
      `${t.from} -> ${t.to}   in ${fmt(t.amountIn, t.from)} ${t.from}   quoted ${t.quotedOut ? fmt(t.quotedOut, t.to) : "-"} ${t.to}   min ${fmt(t.minOut, t.to)}`,
    );
    if (t.tx?.hash) dim(`tx ${t.tx.hash} (${t.tx.status})`);
  }
  const after = await readHoldings(chainClient(RPC), vault, config.allocation);
  showHoldings("before", before.holdings, prices, config.allocation);
  showHoldings("after", after.holdings, prices, config.allocation);

  const view = await api(`/portfolios/${id}`, ViewSchema);
  if (status === "completed") {
    info(`${c.green}${c.bold}✓ completed${c.reset} on-chain deltas match the plan; portfolio is ${view.status}`);
  } else if (status === "incident") {
    info(`${c.red}${c.bold}✗ incident${c.reset} verification failed:`);
    for (const m of z.array(z.record(z.string(), z.unknown())).parse(report?.error ?? [])) {
      dim(`${String(m["kind"])} ${String(m["asset"])}${m["deviationBps"] !== undefined ? ` (${String(m["deviationBps"])} bps off quote)` : ""}`);
    }
    info(`portfolio is ${c.bold}${view.status}${c.reset}: "${view.pausedReason ?? ""}"; future cron ticks skip it until POST /resume`);
  } else if (status === "rejected") {
    info(`${c.yellow}${c.bold}rejected at ${report?.stage ?? "?"}${c.reset}, before any transaction was sent:`);
    dim(JSON.stringify(report?.error).slice(0, 400));
    dim("Usually the pinned fork block is stale vs live prices: restart Anvil at a fresher block.");
    exitCode = 1;
  } else {
    info(`${c.red}${status}${c.reset} ${JSON.stringify(report?.error ?? null).slice(0, 400)}`);
    exitCode = 1;
  }
  dim(`full report: curl ${API}/portfolios/${id}/runs/${runId}`);
} finally {
  worker.stop();
}
process.exit(exitCode);
