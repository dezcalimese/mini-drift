import { chainClient, readHoldings } from "@mini-drift/chain";
import { createPortfolioSchema } from "@mini-drift/domain";
import { holdingsToJson } from "./codec";
import type { Env } from "./env";
import { CheckMessageSchema } from "./messages";
import { driftFeed } from "./prices";
import { startRebalance } from "./rebalance";

/**
 * Each message is handled on its own: a failing portfolio is retried (then dead-lettered)
 * without holding back the rest of the batch. Malformed messages are acked and logged, since
 * retrying them can never succeed.
 */
export async function consume(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const client = chainClient(env.RPC_URL);
  for (const msg of batch.messages) {
    const parsed = CheckMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      console.error(JSON.stringify({ msg: "malformed check message, dropping", id: msg.id, issues: parsed.error.issues }));
      msg.ack();
      continue;
    }
    const { portfolioId, snapshotKey, snapshot } = parsed.data;
    try {
      const feed = driftFeed(snapshot);
      const stub = env.PORTFOLIO.get(env.PORTFOLIO.idFromName(portfolioId));
      const configJson = await stub.configJson();
      if (feed === undefined || configJson === null) {
        msg.ack();
        continue;
      }
      const config = createPortfolioSchema().parse(configJson);
      const { holdings, blockNumber } = await readHoldings(client, config.vault, config.allocation);
      const r = await stub.checkDrift(feed, blockNumber.toString(), holdingsToJson(holdings));
      if (!r.ok) {
        console.warn(JSON.stringify({ msg: "drift check failed", portfolioId, error: r.error, detail: r.detail }));
        msg.ack();
        continue;
      }
      const decision = !r.drift.needsRebalance ? "within_band" : r.status !== "idle" ? `skipped_${r.status}` : "rebalance";
      const started = decision === "rebalance" ? await startRebalance(env, portfolioId, snapshotKey) : undefined;
      console.log(JSON.stringify({ msg: "drift", portfolioId, decision, block: blockNumber.toString(), totalUsd: r.drift.totalUsd, started }));
      msg.ack();
    } catch (e) {
      console.error(JSON.stringify({ msg: "check failed, retrying", portfolioId, error: String(e) }));
      msg.retry({ delaySeconds: 30 });
    }
  }
}
