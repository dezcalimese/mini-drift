import { createPortfolioSchema } from "@mini-drift/domain";
import { z } from "zod";
import { FeedSnapshotSchema } from "./prices";

// Wire formats. Everything here is plain JSON (bigints as strings) so it can cross
// HTTP, DO RPC, D1, KV, Queues and R2 unchanged, and is re-parsed on the far side.

export const StatusSchema = z.enum(["idle", "rebalancing", "paused"]);

export const TokenAmountJsonSchema = z.object({
  raw: z.string().regex(/^(0|[1-9]\d*)$/),
  decimals: z.number().int().min(0).max(36),
});

export const LockSchema = z.object({ runId: z.string().min(1), lockedAt: z.number().int() });

export const PortfolioViewSchema = z.object({
  config: z.object({
    id: z.string(),
    name: z.string(),
    vault: z.string(),
    allocation: z.array(z.object({ asset: z.string(), targetBps: z.number(), bandBps: z.number() })),
    limits: z.object({
      maxTradeUsd: z.string(),
      maxSlippageBps: z.number(),
      maxOracleDeviationBps: z.number(),
      maxPriceAgeSeconds: z.number(),
      maxFillDeviationBps: z.number(),
    }),
    minTradeUsd: z.string(),
  }),
  status: StatusSchema,
  lock: LockSchema.nullable(),
  pausedReason: z.string().nullable(),
  balances: z.record(z.string(), TokenAmountJsonSchema),
  balancesBlock: z.string().nullable(),
  lastPrices: FeedSnapshotSchema.nullable(),
  updatedAt: z.number().int(),
});
export type PortfolioView = z.infer<typeof PortfolioViewSchema>;

/** POST /portfolios. Balances are not supplied: they are read from the vault on-chain. */
export const createPortfolioRequestSchema = createPortfolioSchema;

export const PauseRequestSchema = z.object({ reason: z.string().min(1).max(500) });

export const RunRowSchema = z.object({
  id: z.string(),
  portfolio_id: z.string(),
  status: z.enum(["running", "completed", "noop", "rejected", "failed", "incident"]),
  drift_json: z.string().nullable(),
  error_json: z.string().nullable(),
  report_key: z.string().nullable(),
  started_at: z.number().int(),
  finished_at: z.number().int().nullable(),
});

export const safeJson = (s: string | null): unknown => (s === null ? null : JSON.parse(s));

export const DriftViewSchema = z.object({
  totalUsd: z.string(),
  priceSource: z.string(),
  priceObservedAt: z.number().int(),
  needsRebalance: z.boolean(),
  assets: z.array(
    z.object({
      asset: z.string(),
      currentBps: z.number().int(),
      targetBps: z.number().int(),
      bandBps: z.number().int(),
      driftBps: z.number().int(),
      outsideBand: z.boolean(),
    }),
  ),
});
export type DriftView = z.infer<typeof DriftViewSchema>;
