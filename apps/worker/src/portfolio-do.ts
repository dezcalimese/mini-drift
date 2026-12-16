import { DurableObject } from "cloudflare:workers";
import {
  type AssetId,
  type Holdings,
  type PortfolioConfig,
  type PortfolioConfigJson,
  type Prices,
  PriceSnapshotSchema,
  USD_DECIMALS,
  computeDrift,
  createPortfolioSchema,
  formatUnits,
  needsRebalance,
  portfolioConfigToJson,
} from "@mini-drift/domain";
import { z } from "zod";
import { type HoldingsJson, holdingsFromJson, holdingsToJson } from "./codec";
import { type DriftView, LockSchema, type PortfolioView, StatusSchema } from "./dto";
import type { Env } from "./env";
import { type FeedSnapshot, FeedSnapshotSchema } from "./prices";

/** A run that has not released its lock after this long is presumed dead and may be superseded. */
export const LOCK_LEASE_MS = 30 * 60 * 1000;

const StateSchema = z.object({
  status: StatusSchema,
  lock: LockSchema.nullable(),
  pausedReason: z.string().nullable(),
  updatedAt: z.number().int(),
});
type State = z.infer<typeof StateSchema>;

const BalancesSnapshotSchema = z.object({ block: z.string().regex(/^\d+$/), holdings: z.unknown() });

export type InitResult = { ok: true; view: PortfolioView } | { ok: false; error: "already_exists" | "invalid_config"; detail?: string };
export type DriftResult =
  | { ok: true; status: State["status"]; drift: DriftView }
  | { ok: false; error: "not_found" | "missing_price"; detail?: string };
export type LockResult =
  | { ok: true; reentered: boolean }
  | { ok: false; reason: "not_found" | "paused" | "locked"; heldBy?: string };
export interface TxRecord {
  key: string;
  nonce: number;
  hash: string | null;
}

/**
 * One instance per portfolio (idFromName(portfolioId)). Owns config, status, the rebalance lock,
 * the last observed prices and balances, and the per-trade transaction journal that makes
 * execution idempotent. DO input gates make each method atomic: no await between read and write.
 */
export class PortfolioDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS txs (key TEXT PRIMARY KEY, nonce INTEGER NOT NULL, hash TEXT);
    `);
  }

  // ---- storage helpers: every read is parsed, DO storage is a boundary too ----

  private readMeta<S extends z.ZodType>(key: string, schema: S): z.output<S> | undefined {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row === undefined ? undefined : schema.parse(JSON.parse(row.value));
  }

  private writeMeta(key: string, value: unknown): void {
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      JSON.stringify(value),
    );
  }

  private config(): PortfolioConfig | undefined {
    return this.readMeta("config", createPortfolioSchema());
  }

  private state(): State | undefined {
    return this.readMeta("state", StateSchema);
  }

  private setState(next: Omit<State, "updatedAt">): State {
    const s: State = { ...next, updatedAt: Date.now() };
    this.writeMeta("state", s);
    return s;
  }

  private lastBalances(): { block: string; holdings: Holdings } | undefined {
    const b = this.readMeta("balances", BalancesSnapshotSchema);
    return b ? { block: b.block, holdings: holdingsFromJson(b.holdings) } : undefined;
  }

  private toView(config: PortfolioConfig, s: State): PortfolioView {
    const b = this.lastBalances();
    return {
      config: portfolioConfigToJson(config),
      status: s.status,
      lock: s.lock,
      pausedReason: s.pausedReason,
      balances: b ? holdingsToJson(b.holdings) : {},
      balancesBlock: b?.block ?? null,
      lastPrices: this.readMeta("lastPrices", FeedSnapshotSchema) ?? null,
      updatedAt: s.updatedAt,
    };
  }

  // ---- RPC surface ----

  async init(configJson: PortfolioConfigJson): Promise<InitResult> {
    if (this.config() !== undefined) return { ok: false, error: "already_exists" };
    const parsed = createPortfolioSchema().safeParse(configJson);
    if (!parsed.success) return { ok: false, error: "invalid_config", detail: parsed.error.message };
    this.writeMeta("config", portfolioConfigToJson(parsed.data));
    const s = this.setState({ status: "idle", lock: null, pausedReason: null });
    return { ok: true, view: this.toView(parsed.data, s) };
  }

  async view(): Promise<PortfolioView | null> {
    const c = this.config();
    const s = this.state();
    return c && s ? this.toView(c, s) : null;
  }

  async configJson(): Promise<PortfolioConfigJson | null> {
    const c = this.config();
    return c ? portfolioConfigToJson(c) : null;
  }

  async pause(reason: string): Promise<PortfolioView | null> {
    const c = this.config();
    const s = this.state();
    if (!c || !s) return null;
    // Keep any lock: an in-flight run still owns it and will release it; status stays paused.
    return this.toView(c, this.setState({ status: "paused", lock: s.lock, pausedReason: reason }));
  }

  async resume(): Promise<PortfolioView | null> {
    const c = this.config();
    const s = this.state();
    if (!c || !s) return null;
    if (s.status !== "paused") return this.toView(c, s);
    return this.toView(c, this.setState({ status: s.lock ? "rebalancing" : "idle", lock: s.lock, pausedReason: null }));
  }

  /** Cache of the latest on-chain balances (the chain is the source of truth). */
  async recordBalances(block: string, holdings: HoldingsJson): Promise<void> {
    const prev = this.readMeta("balances", BalancesSnapshotSchema);
    if (prev && BigInt(prev.block) > BigInt(block)) return; // never regress to an older block
    holdingsFromJson(holdings); // validate
    this.writeMeta("balances", { block, holdings });
  }

  /** Records prices and balances, and reports drift against them. */
  async checkDrift(feedJson: FeedSnapshot, block: string, holdingsJson: HoldingsJson): Promise<DriftResult> {
    const c = this.config();
    const s = this.state();
    if (!c || !s) return { ok: false, error: "not_found" };
    const feed = PriceSnapshotSchema.parse(FeedSnapshotSchema.parse(feedJson));
    const holdings = holdingsFromJson(holdingsJson);
    this.writeMeta("lastPrices", feedJson);
    await this.recordBalances(block, holdingsJson);
    const prices: Prices = new Map(Object.entries(feed.prices) as Array<[AssetId, (typeof feed.prices)[AssetId]]>);
    const r = computeDrift(c.allocation, holdings, prices);
    if (!r.ok) return { ok: false, error: "missing_price", detail: r.error.asset };
    return {
      ok: true,
      status: s.status,
      drift: {
        totalUsd: formatUnits(r.value.total, USD_DECIMALS),
        priceSource: feed.source,
        priceObservedAt: feed.observedAt,
        needsRebalance: needsRebalance(r.value),
        assets: r.value.assets.map((a) => ({
          asset: a.asset,
          currentBps: a.current,
          targetBps: a.target,
          bandBps: a.band,
          driftBps: a.drift,
          outsideBand: a.outsideBand,
        })),
      },
    };
  }

  /**
   * One rebalance at a time. Re-acquiring with the same runId succeeds (workflow step retries).
   * A lock older than LOCK_LEASE_MS can be taken over, so a crashed run cannot wedge the portfolio.
   */
  async tryLock(runId: string, now: number = Date.now()): Promise<LockResult> {
    const s = this.state();
    if (!s) return { ok: false, reason: "not_found" };
    if (s.status === "paused") return { ok: false, reason: "paused" };
    if (s.lock) {
      if (s.lock.runId === runId) return { ok: true, reentered: true };
      if (now - s.lock.lockedAt < LOCK_LEASE_MS) return { ok: false, reason: "locked", heldBy: s.lock.runId };
    }
    this.setState({ status: "rebalancing", lock: { runId, lockedAt: now }, pausedReason: null });
    return { ok: true, reentered: false };
  }

  /** Idempotent: releasing a lock you do not hold is a no-op. A paused portfolio stays paused. */
  async release(runId: string): Promise<void> {
    const s = this.state();
    if (!s || s.lock?.runId !== runId) return;
    this.setState({ status: s.status === "paused" ? "paused" : "idle", lock: null, pausedReason: s.pausedReason });
  }

  /** True if `runId` currently holds the lock: execution steps check this before sending anything. */
  async holdsLock(runId: string): Promise<boolean> {
    return this.state()?.lock?.runId === runId;
  }

  // ---- transaction journal ----

  /** First call for `key` stores `candidate`; every later call returns the stored nonce. */
  async reserveNonce(key: string, candidate: number): Promise<TxRecord> {
    this.sql.exec("INSERT INTO txs (key, nonce, hash) VALUES (?, ?, NULL) ON CONFLICT(key) DO NOTHING", key, candidate);
    return this.getTx(key) as Promise<TxRecord>;
  }

  async recordTxHash(key: string, hash: string): Promise<void> {
    this.sql.exec("UPDATE txs SET hash = ? WHERE key = ? AND hash IS NULL", hash, key);
  }

  async getTx(key: string): Promise<TxRecord | null> {
    const row = this.sql.exec<{ key: string; nonce: number; hash: string | null }>("SELECT key, nonce, hash FROM txs WHERE key = ?", key).toArray()[0];
    return row ? { key: row.key, nonce: row.nonce, hash: row.hash } : null;
  }
}
