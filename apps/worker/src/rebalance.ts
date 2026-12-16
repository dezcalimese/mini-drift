import type { PortfolioId } from "@mini-drift/domain";
import type { Env } from "./env";

export type StartResult = { started: true; runId: string } | { started: false; runId: string; reason: string };

/**
 * Instance id is derived from (portfolio, snapshot), so a redelivered queue message or a
 * double-click on the API maps to the same run instead of starting a second one.
 */
export const runIdFor = (portfolioId: PortfolioId, snapshotKey: string): string =>
  `${portfolioId}-${snapshotKey.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 100);

export async function startRebalance(env: Env, portfolioId: PortfolioId, snapshotKey: string): Promise<StartResult> {
  const runId = runIdFor(portfolioId, snapshotKey);
  try {
    await env.REBALANCE_WORKFLOW.create({ id: runId, params: { portfolioId, snapshotKey } });
    return { started: true, runId };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/already exists|duplicate/i.test(msg)) return { started: false, runId, reason: "already_started" };
    throw e;
  }
}
