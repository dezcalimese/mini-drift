/**
 * Alternative deploy with Alchemy (TypeScript infrastructure as code).
 * Wrangler (wrangler.jsonc) is the primary path. This declares the same resources and
 * wires bindings by reference, so there are no placeholder IDs to paste in.
 *
 *   CLOUDFLARE_API_TOKEN=... ALCHEMY_PASSWORD=... bun alchemy.run.ts            # deploy
 *   CLOUDFLARE_API_TOKEN=... ALCHEMY_PASSWORD=... bun alchemy.run.ts --destroy  # tear down
 *
 * A cloud deploy deliberately does NOT set FORK_MODE: the Worker cannot reach a local
 * Anvil fork, and without FORK_MODE=anvil execution is refused. A deployed instance
 * watches prices, plans and risk-checks, but never sends a transaction.
 */
import alchemy from "alchemy";
import {
  D1Database,
  DurableObjectNamespace,
  KVNamespace,
  Queue,
  R2Bucket,
  Worker,
  Workflow,
} from "alchemy/cloudflare";

const app = await alchemy("mini-drift", process.env.ALCHEMY_PASSWORD ? { password: process.env.ALCHEMY_PASSWORD } : {});

const db = await D1Database("db", { name: "mini-drift", migrationsDir: "migrations" });
const prices = await KVNamespace("prices", { title: "mini-drift-prices" });
const reports = await R2Bucket("reports", { name: "mini-drift-reports" });
const dlq = await Queue("checks-dlq", { name: "mini-drift-checks-dlq" });
const checks = await Queue("checks", { name: "mini-drift-checks" });

const pythKey = process.env.PYTH_API_KEY;

export const worker = await Worker("worker", {
  name: "mini-drift",
  entrypoint: "src/index.ts",
  compatibilityDate: "2025-09-01",
  observability: { enabled: true },
  crons: ["*/5 * * * *"],
  bindings: {
    PORTFOLIO: DurableObjectNamespace("portfolio", { className: "PortfolioDO", sqlite: true }),
    DB: db,
    PRICES: prices,
    CHECKS: checks,
    REBALANCE_WORKFLOW: Workflow("rebalance", {
      workflowName: "mini-drift-rebalance",
      className: "RebalanceWorkflow",
    }),
    REPORTS: reports,
    RPC_URL: process.env.BASE_RPC_URL ?? "https://mainnet.base.org",
    ...(pythKey ? { PYTH_API_KEY: alchemy.secret(pythKey) } : {}),
  },
  eventSources: [
    {
      queue: checks,
      settings: { batchSize: 10, maxWaitTimeMs: 5_000, maxRetries: 3, deadLetterQueue: dlq },
    },
  ],
});

console.log(`mini-drift deployed: ${worker.url ?? "(no workers.dev url)"}`);
await app.finalize();
