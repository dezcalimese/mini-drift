import { z } from "zod";
import type { Env } from "./env";
import type { CheckMessage } from "./messages";
import { type PriceSnapshotSet, driftFeed, takeSnapshot } from "./prices";

export const LATEST_KEY = "prices:latest";
export const snapshotKey = (takenAt: number) => `prices:${takenAt}`;
const HISTORY_TTL_SECONDS = 7 * 24 * 3600;
const QUEUE_BATCH_MAX = 100;

export interface TickResult {
  readonly snapshotKey: string | null;
  readonly enqueued: number;
  readonly errors: Record<string, string>;
}

/** Cron: snapshot prices -> KV, then fan out one check per active portfolio onto the Queue. */
export async function tick(env: Env, nowMs: number): Promise<TickResult> {
  const takenAt = Math.floor(nowMs / 1000);
  const snapshot: PriceSnapshotSet = await takeSnapshot(fetch, { pythApiKey: env.PYTH_API_KEY }, takenAt);

  if (driftFeed(snapshot) === undefined) {
    console.error(JSON.stringify({ msg: "no price feed available, skipping tick", errors: snapshot.errors }));
    return { snapshotKey: null, enqueued: 0, errors: snapshot.errors };
  }

  const key = snapshotKey(takenAt);
  const body = JSON.stringify(snapshot);
  await Promise.all([
    env.PRICES.put(key, body, { expirationTtl: HISTORY_TTL_SECONDS }),
    env.PRICES.put(LATEST_KEY, body),
  ]);

  // D1 status is a mirror; paused portfolios are skipped here as an optimisation and the DO
  // re-checks its own status before any rebalance starts.
  const { results } = await env.DB.prepare("SELECT id FROM portfolios WHERE status != 'paused' ORDER BY id").all();
  const ids = z.array(z.object({ id: z.string() })).parse(results).map((r) => r.id);

  for (let i = 0; i < ids.length; i += QUEUE_BATCH_MAX) {
    const batch = ids.slice(i, i + QUEUE_BATCH_MAX).map((portfolioId): { body: CheckMessage } => ({
      body: { portfolioId, snapshotKey: key, snapshot },
    }));
    await env.CHECKS.sendBatch(batch);
  }
  console.log(JSON.stringify({ msg: "tick", snapshotKey: key, feeds: Object.keys(snapshot.feeds), errors: snapshot.errors, enqueued: ids.length }));
  return { snapshotKey: key, enqueued: ids.length, errors: snapshot.errors };
}
