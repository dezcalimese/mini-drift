import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  BASE_UNISWAP,
  type ChainClient,
  chainClient,
  ensureAllowance,
  erc20Abi,
  impersonatedSender,
  isFeeTier,
  quoteBest,
  readHoldings,
  simulateSwap,
  swapCalldata,
} from "@mini-drift/chain";
import {
  type Address,
  type AssetId,
  type FilledTrade,
  type PortfolioConfig,
  type PriceObservation,
  PortfolioIdSchema,
  PriceSnapshotSchema,
  type Prices,
  checkQuote,
  checkRiskLimits,
  createPortfolioSchema,
  planTrades,
  tokenAmount,
  verifyExecution,
} from "@mini-drift/domain";
import { encodeFunctionData, type Hash } from "viem";
import { z } from "zod";
import {
  type ApprovedTradeJson,
  type HoldingsJson,
  approvedTradeFromJson,
  approvedTradeToJson,
  holdingsFromJson,
  holdingsToJson,
  stringify,
} from "./codec";
import type { Env } from "./env";
import { type FeedSnapshot, PriceSnapshotSetSchema, SECONDARY, primaryFeed } from "./prices";

export const RebalanceParamsSchema = z.object({ portfolioId: PortfolioIdSchema, snapshotKey: z.string().min(1) });
export type RebalanceParams = z.input<typeof RebalanceParamsSchema>;

type RunStatus = "completed" | "noop" | "rejected" | "failed" | "incident";

const READ: WorkflowStepConfig = { retries: { limit: 5, delay: "2 seconds", backoff: "exponential" }, timeout: "1 minute" };
const WRITE: WorkflowStepConfig = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "3 minutes" };

const SKIM_SINK = "0x000000000000000000000000000000000000dEaD" as const;

// Free-form details (domain errors, deltas) are carried as JSON text: recursive JSON types
// are too deep for the Workflows Serializable<T> check, and strings are trivially serializable.
type JsonText = string;
type PlanStep = { kind: "noop" } | { kind: "rejected"; error: JsonText } | { kind: "approved"; trades: ApprovedTradeJson[] };
type VerifyStep =
  | { ok: true; block: string; after: HoldingsJson; deltas: JsonText }
  | { ok: false; block: string; after: HoldingsJson; mismatches: JsonText };

/** Per-trade execution outcome, persisted as a step result. */
type ExecJson =
  | { status: "success"; hash: string }
  | { status: "reverted"; hash: string }
  | { status: "mined_unknown_hash"; nonce: number };

function feedToPrices(feed: FeedSnapshot): { prices: Prices; observations: Map<AssetId, PriceObservation> } {
  const parsed = PriceSnapshotSchema.parse(feed);
  const prices = new Map<AssetId, PriceObservation["price"]>();
  const observations = new Map<AssetId, PriceObservation>();
  for (const [id, price] of Object.entries(parsed.prices) as Array<[AssetId, PriceObservation["price"]]>) {
    prices.set(id, price);
    observations.set(id, { price, source: parsed.source, observedAt: parsed.observedAt });
  }
  return { prices, observations };
}

/**
 * quote -> simulate -> execute -> verify, against Base (locally: an Anvil fork of it).
 *
 * Idempotency: Workflows persist each step's result, so a completed step never re-runs.
 * A step that fails midway is retried, so every step body is written to be safe to run twice:
 *  - lock: DO lock is re-entrant for the same runId.
 *  - snapshot/plan/quote/simulate: reads and pure functions only.
 *  - approve: skips when the allowance already covers the amount.
 *  - execute-i: nonce reserved in the DO journal before sending, hash recorded after; a retry
 *    waits for the recorded tx, or detects the nonce was consumed, instead of swapping again.
 *  - verify/finalize: idempotent writes (D1 upserts, R2 overwrite, deterministic incident id).
 */
export class RebalanceWorkflow extends WorkflowEntrypoint<Env, RebalanceParams> {
  override async run(event: Readonly<WorkflowEvent<RebalanceParams>>, step: WorkflowStep): Promise<unknown> {
    const { portfolioId, snapshotKey } = RebalanceParamsSchema.parse(event.payload);
    const runId = event.instanceId;
    const env = this.env;
    const stub = () => env.PORTFOLIO.get(env.PORTFOLIO.idFromName(portfolioId));
    const client = (): ChainClient => chainClient(env.RPC_URL);

    const lock = await step.do("lock", READ, async () => {
      const r = await stub().tryLock(runId);
      if (r.ok) {
        await env.DB.prepare(
          "INSERT INTO rebalance_runs (id, portfolio_id, status, started_at) VALUES (?, ?, 'running', ?) ON CONFLICT(id) DO NOTHING",
        )
          .bind(runId, portfolioId, Date.now())
          .run();
      }
      return r;
    });
    if (!lock.ok) return { status: "skipped", reason: lock.reason };

    const finish = (status: RunStatus, detail: Record<string, unknown>, trades: ReadonlyArray<Record<string, unknown>> = []) =>
      step.do(`finalize-${status}`, WRITE, async () => {
        const key = `runs/${portfolioId}/${runId}.json`;
        const report = { runId, portfolioId, snapshotKey, status, finishedAt: Date.now(), ...detail, trades };
        await env.REPORTS.put(key, stringify(report, 2), { httpMetadata: { contentType: "application/json" } });
        const stmts = trades.map((t, idx) =>
          env.DB.prepare(
            `INSERT INTO trades (run_id, idx, from_asset, to_asset, amount_in, expected_out, min_out, quoted_out, executed_out, usd_value)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(run_id, idx) DO UPDATE SET quoted_out = excluded.quoted_out, executed_out = excluded.executed_out`,
          ).bind(
            runId,
            idx,
            String(t["from"]),
            String(t["to"]),
            String(t["amountIn"]),
            String(t["expectedOut"]),
            String(t["minOut"]),
            t["quotedOut"] === undefined ? null : String(t["quotedOut"]),
            t["executedOut"] === undefined ? null : String(t["executedOut"]),
            String(t["usdValue"]),
          ),
        );
        stmts.push(
          env.DB.prepare(
            "UPDATE rebalance_runs SET status = ?, drift_json = ?, error_json = ?, report_key = ?, finished_at = ? WHERE id = ?",
          ).bind(
            status,
            detail["drift"] === undefined ? null : stringify(detail["drift"]),
            detail["error"] === undefined ? null : stringify(detail["error"]),
            key,
            Date.now(),
            runId,
          ),
        );
        await env.DB.batch(stmts);
        await stub().release(runId);
        return { status, reportKey: key };
      });

    try {
      // 1. snapshot: config, on-chain balances at one block, and the cron's price snapshot.
      const snap = await step.do("snapshot", READ, async () => {
        const configJson = await stub().configJson();
        if (!configJson) throw new NonRetryableError(`portfolio ${portfolioId} not found`);
        const config = createPortfolioSchema().parse(configJson);
        const raw = await env.PRICES.get(snapshotKey);
        if (raw === null) throw new Error(`snapshot ${snapshotKey} not visible yet`); // KV propagation: retry
        const prices = PriceSnapshotSetSchema.parse(JSON.parse(raw));
        const { holdings, blockNumber } = await readHoldings(client(), config.vault, config.allocation);
        await stub().recordBalances(blockNumber.toString(), holdingsToJson(holdings));
        return { configJson, prices, block: blockNumber.toString(), holdings: holdingsToJson(holdings) };
      });
      const config: PortfolioConfig = createPortfolioSchema().parse(snap.configJson);
      const before = holdingsFromJson(snap.holdings);

      // 2. plan: pure domain logic. planTrades + checkRiskLimits (size, slippage cap, staleness, oracle agreement).
      const plan = await step.do("plan", READ, async (): Promise<PlanStep> => {
        const primary = primaryFeed(snap.prices);
        const secondary = snap.prices.feeds[SECONDARY];
        if (!primary || !secondary) {
          return { kind: "rejected" as const, error: stringify({ kind: "PRICE_FEEDS_UNAVAILABLE", available: Object.keys(snap.prices.feeds), errors: snap.prices.errors }) };
        }
        const p = feedToPrices(primary);
        const s = feedToPrices(secondary);
        const planned = planTrades({ allocation: config.allocation, holdings: before, prices: p.prices, minTradeUsd: config.minTradeUsd });
        if (!planned.ok) return { kind: "rejected" as const, error: stringify(planned.error) };
        if (planned.value.length === 0) return { kind: "noop" as const };
        const approved = checkRiskLimits(planned.value, config.limits, {
          primary: p.observations,
          secondary: s.observations,
          now: Math.floor(Date.now() / 1000),
        });
        if (!approved.ok) return { kind: "rejected" as const, error: stringify(approved.error) };
        return { kind: "approved" as const, trades: approved.value.trades.map(approvedTradeToJson) };
      });
      if (plan.kind === "noop") return await finish("noop", { block: snap.block });
      if (plan.kind === "rejected") return await finish("rejected", { stage: "plan", error: JSON.parse(plan.error) as unknown });

      const tradesJson: ApprovedTradeJson[] = plan.trades;
      const trades = tradesJson.map(approvedTradeFromJson);
      const assetAddr = (id: AssetId) => {
        const e = config.allocation.find((x) => x.asset.id === id);
        if (!e) throw new NonRetryableError(`asset ${id} not in allocation`);
        return e.asset.address;
      };

      // 3. quote: best Uniswap v3 fee tier per trade; must clear minOut.
      const quotes = await step.do("quote", READ, async () => {
        const c = client();
        const block = await c.getBlockNumber();
        const out: Array<{ fee: number; amountOut: string } | { error: string }> = [];
        for (const t of trades) {
          const q = await quoteBest(c, { tokenIn: assetAddr(t.from), tokenOut: assetAddr(t.to), amountIn: t.amountIn.raw }, block);
          if (!q) {
            out.push({ error: "NO_ROUTE" });
            continue;
          }
          const ok = checkQuote(t, tokenAmount(q.amountOut, t.minOut.decimals));
          out.push(ok.ok ? { fee: q.fee, amountOut: q.amountOut.toString() } : { error: `SLIPPAGE_EXCEEDED quoted=${q.amountOut} minOut=${t.minOut.raw}` });
        }
        return { block: block.toString(), quotes: out };
      });
      const quoteRows = tradesJson.map((t, i) => ({ ...flat(t), quotedOut: okQuote(quotes.quotes[i])?.amountOut }));
      if (quotes.quotes.some((q) => "error" in q)) {
        return await finish("rejected", { stage: "quote", error: quotes.quotes }, quoteRows);
      }
      const fees = quotes.quotes.map((q) => {
        const f = okQuote(q)?.fee ?? -1;
        if (!isFeeTier(f)) throw new NonRetryableError(`bad fee tier ${f}`);
        return f;
      });
      const quotedOut = quotes.quotes.map((q) => BigInt(okQuote(q)?.amountOut ?? "0"));

      // Every on-chain write needs a sender. Only an Anvil fork has one: no keys exist in this project.
      const sender = async () => {
        if (env.FORK_MODE !== "anvil") throw new NonRetryableError("execution disabled: FORK_MODE is not 'anvil'");
        if (!(await stub().holdsLock(runId))) throw new NonRetryableError("lock lost before execution");
        return impersonatedSender(env.RPC_URL, config.vault);
      };

      // 4a. approve: router allowance per sold token (idempotent).
      await step.do("approve", WRITE, async () => {
        const s = await sender();
        const need = new Map<Address, bigint>();
        for (const t of trades) need.set(assetAddr(t.from), (need.get(assetAddr(t.from)) ?? 0n) + t.amountIn.raw);
        const hashes: string[] = [];
        for (const [token, amount] of need) {
          const h = await ensureAllowance(client(), s, token, BASE_UNISWAP.swapRouter02, amount);
          if (h) hashes.push(h);
        }
        return { hashes };
      });

      // 4b. simulate: eth_call the exact swap from the vault with amountOutMinimum = minOut.
      const sims = await step.do("simulate", READ, async () => {
        const out: Array<{ ok: true; amountOut: string } | { ok: false; reason: string }> = [];
        for (const [i, t] of trades.entries()) {
          const r = await simulateSwap(client(), config.vault, {
            tokenIn: assetAddr(t.from),
            tokenOut: assetAddr(t.to),
            amountIn: t.amountIn.raw,
            fee: fees[i] ?? 3000,
            minOut: t.minOut.raw,
            recipient: config.vault,
          });
          out.push(r.ok ? { ok: true, amountOut: r.amountOut.toString() } : r);
        }
        return out;
      });
      if (sims.some((s) => !s.ok)) return await finish("rejected", { stage: "simulate", error: sims }, quoteRows);

      // 5. execute: one step per trade, journaled by nonce so a retry never swaps twice.
      const execs: ExecJson[] = [];
      for (const [i, t] of trades.entries()) {
        const exec = await step.do(`execute-${i}`, WRITE, async (): Promise<ExecJson> => {
          const c = client();
          const key = `${runId}:${i}`;
          const existing = await stub().getTx(key);
          if (existing?.hash) {
            const r = await c.waitForTransactionReceipt({ hash: existing.hash as Hash });
            return { status: r.status === "success" ? "success" : "reverted", hash: existing.hash };
          }
          const s = await sender();
          if (existing) {
            const mined = await c.getTransactionCount({ address: config.vault, blockTag: "latest" });
            if (mined > existing.nonce) return { status: "mined_unknown_hash", nonce: existing.nonce };
          }
          const candidate = await c.getTransactionCount({ address: config.vault, blockTag: "pending" });
          const rec = await stub().reserveNonce(key, candidate);
          const hash = await s.send({
            to: BASE_UNISWAP.swapRouter02,
            nonce: rec.nonce,
            data: swapCalldata({
              tokenIn: assetAddr(t.from),
              tokenOut: assetAddr(t.to),
              amountIn: t.amountIn.raw,
              fee: fees[i] ?? 3000,
              minOut: t.minOut.raw,
              recipient: config.vault,
            }),
          });
          await stub().recordTxHash(key, hash);
          const receipt = await c.waitForTransactionReceipt({ hash });
          if (receipt.status === "success" && env.FAULT_INJECTION === "skim" && env.FORK_MODE === "anvil") {
            // Simulates a broken venue/router: part of the output never arrives. Verify must catch it.
            const skim = ((quotedOut[i] ?? 0n) * 100n) / 10_000n;
            const h = await s.send({
              to: assetAddr(t.to),
              data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [SKIM_SINK, skim] }),
            });
            await c.waitForTransactionReceipt({ hash: h });
          }
          return { status: receipt.status === "success" ? "success" : "reverted", hash };
        });
        execs.push(exec);
      }

      // 6. verify: re-read balances and compare deltas with the plan.
      const verify = await step.do("verify", READ, async (): Promise<VerifyStep> => {
        const { holdings: after, blockNumber } = await readHoldings(client(), config.vault, config.allocation);
        await stub().recordBalances(blockNumber.toString(), holdingsToJson(after));
        const filled: FilledTrade[] = trades.map((t, i) => ({
          from: t.from,
          to: t.to,
          amountIn: t.amountIn,
          minOut: t.minOut,
          quotedOut: tokenAmount(quotedOut[i] ?? 0n, t.minOut.decimals),
        }));
        const r = verifyExecution(before, after, filled, config.limits.maxFillDeviationBps);
        const afterJson: HoldingsJson = holdingsToJson(after);
        return r.ok
          ? { ok: true as const, block: blockNumber.toString(), after: afterJson, deltas: stringify(Object.fromEntries(r.value)) }
          : { ok: false as const, block: blockNumber.toString(), after: afterJson, mismatches: stringify(r.error) };
      });

      const execRows = quoteRows.map((row, i) => ({ ...row, tx: execs[i] }));
      const detail = { before: snap.holdings, beforeBlock: snap.block, after: verify.after, afterBlock: verify.block, quotesBlock: quotes.block };
      if (!verify.ok) {
        await step.do("incident", WRITE, async () => {
          await stub().pause(`verify mismatch in run ${runId}`);
          await env.DB.batch([
            env.DB.prepare("UPDATE portfolios SET status = 'paused', updated_at = ? WHERE id = ?").bind(Date.now(), portfolioId),
            env.DB.prepare(
              "INSERT INTO incidents (id, portfolio_id, run_id, kind, detail_json, created_at) VALUES (?, ?, ?, 'VERIFY_MISMATCH', ?, ?) ON CONFLICT(id) DO NOTHING",
            ).bind(`${runId}:verify`, portfolioId, runId, verify.mismatches, Date.now()),
          ]);
          return { paused: true };
        });
        return await finish("incident", { ...detail, error: JSON.parse(verify.mismatches) as unknown }, execRows);
      }
      return await finish("completed", { ...detail, deltas: JSON.parse(verify.deltas) as unknown }, execRows);
    } catch (e) {
      // Only reached once a step has exhausted its retries (or threw NonRetryableError).
      const message = e instanceof Error ? e.message : String(e);
      await finish("failed", { error: { message } });
      throw e;
    }
  }
}

function flat(t: ApprovedTradeJson) {
  return {
    from: t.from,
    to: t.to,
    amountIn: t.amountIn.raw,
    expectedOut: t.expectedOut.raw,
    minOut: t.minOut.raw,
    usdValue: t.usdValue,
  };
}

function okQuote(q: { fee: number; amountOut: string } | { error: string } | undefined) {
  return q && "amountOut" in q ? q : undefined;
}
