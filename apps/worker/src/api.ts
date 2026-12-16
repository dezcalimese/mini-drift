import { PortfolioIdSchema, portfolioConfigToJson } from "@mini-drift/domain";
import { Hono } from "hono";
import { z } from "zod";
import { PauseRequestSchema, PortfolioViewSchema, RunRowSchema, createPortfolioRequestSchema, safeJson } from "./dto";
import type { Env } from "./env";
import { LATEST_KEY } from "./cron";
import { PriceSnapshotSetSchema } from "./prices";
import { startRebalance } from "./rebalance";
import { snapshotKey as keyFor } from "./cron";

const CreateSchema = createPortfolioRequestSchema();
const RunsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) });

const stub = (env: Env, id: string) => env.PORTFOLIO.get(env.PORTFOLIO.idFromName(id));

class InvalidJson extends Error {}

async function body(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new InvalidJson();
  }
}

export const api = new Hono<{ Bindings: Env }>();

api.onError((e, c) => {
  if (e instanceof InvalidJson) return c.json({ error: "invalid_json" }, 400);
  if (e instanceof z.ZodError) return c.json({ error: "validation", issues: e.issues }, 400);
  console.error(e);
  return c.json({ error: "internal" }, 500);
});

api.post("/portfolios", async (c) => {
  const config = CreateSchema.parse(await body(c.req.raw));
  const now = Date.now();
  const json = portfolioConfigToJson(config);

  // D1 is the registry the cron iterates; the DO is the source of truth for state.
  const ins = await c.env.DB.prepare(
    `INSERT INTO portfolios (id, name, vault, config_json, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'idle', ?, ?) ON CONFLICT(id) DO NOTHING`,
  )
    .bind(config.id, config.name, config.vault, JSON.stringify(json), now, now)
    .run();
  if (ins.meta.changes === 0) return c.json({ error: "already_exists" }, 409);

  const res = await stub(c.env, config.id).init(json);
  if (!res.ok) {
    await c.env.DB.prepare("DELETE FROM portfolios WHERE id = ?").bind(config.id).run();
    return c.json({ error: res.error }, res.error === "already_exists" ? 409 : 400);
  }
  return c.json(PortfolioViewSchema.parse(res.view), 201);
});

api.get("/portfolios/:id", async (c) => {
  const id = PortfolioIdSchema.parse(c.req.param("id"));
  const view = await stub(c.env, id).view();
  if (view === null) return c.json({ error: "not_found" }, 404);
  return c.json(PortfolioViewSchema.parse(view));
});

api.get("/portfolios/:id/runs", async (c) => {
  const id = PortfolioIdSchema.parse(c.req.param("id"));
  const { limit } = RunsQuerySchema.parse(c.req.query());
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM rebalance_runs WHERE portfolio_id = ? ORDER BY started_at DESC LIMIT ?",
  )
    .bind(id, limit)
    .all();
  const runs = z.array(RunRowSchema).parse(results).map((r) => ({
    id: r.id,
    status: r.status,
    drift: safeJson(r.drift_json),
    error: safeJson(r.error_json),
    reportKey: r.report_key,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  }));
  return c.json({ runs });
});

const setStatus = (env: Env, id: string, status: string) =>
  env.DB.prepare("UPDATE portfolios SET status = ?, updated_at = ? WHERE id = ?").bind(status, Date.now(), id).run();

api.post("/portfolios/:id/pause", async (c) => {
  const id = PortfolioIdSchema.parse(c.req.param("id"));
  const { reason } = PauseRequestSchema.parse(await body(c.req.raw));
  const view = await stub(c.env, id).pause(reason);
  if (view === null) return c.json({ error: "not_found" }, 404);
  await setStatus(c.env, id, view.status);
  return c.json(PortfolioViewSchema.parse(view));
});

api.post("/portfolios/:id/resume", async (c) => {
  const id = PortfolioIdSchema.parse(c.req.param("id"));
  const view = await stub(c.env, id).resume();
  if (view === null) return c.json({ error: "not_found" }, 404);
  await setStatus(c.env, id, view.status);
  return c.json(PortfolioViewSchema.parse(view));
});

api.get("/prices/latest", async (c) => {
  const raw = await c.env.PRICES.get(LATEST_KEY);
  if (raw === null) return c.json({ error: "no_snapshot_yet" }, 404);
  return c.json(PriceSnapshotSetSchema.parse(JSON.parse(raw)));
});

/** Manual trigger against the latest snapshot. The workflow still re-checks lock, plan and risk limits. */
api.post("/portfolios/:id/rebalance", async (c) => {
  const id = PortfolioIdSchema.parse(c.req.param("id"));
  if ((await stub(c.env, id).view()) === null) return c.json({ error: "not_found" }, 404);
  const raw = await c.env.PRICES.get(LATEST_KEY);
  if (raw === null) return c.json({ error: "no_snapshot_yet" }, 409);
  const snap = PriceSnapshotSetSchema.parse(JSON.parse(raw));
  const res = await startRebalance(c.env, id, keyFor(snap.takenAt));
  return c.json(res, res.started ? 202 : 200);
});

api.get("/portfolios/:id/runs/:runId", async (c) => {
  const id = PortfolioIdSchema.parse(c.req.param("id"));
  const runId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).parse(c.req.param("runId"));
  const [obj, instance] = await Promise.all([
    c.env.REPORTS.get(`runs/${id}/${runId}.json`),
    c.env.REBALANCE_WORKFLOW.get(runId).then((i) => i.status()).catch(() => null),
  ]);
  return c.json({ workflow: instance, report: obj ? ((await obj.json()) as unknown) : null });
});
