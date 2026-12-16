import { api } from "./api";
import { tick } from "./cron";
import type { Env } from "./env";
import { consume } from "./queue";

export { PortfolioDO } from "./portfolio-do";
export { RebalanceWorkflow } from "./workflow";

export default {
  fetch: (req, env, ctx) => api.fetch(req, env, ctx),
  scheduled: async (controller, env, ctx) => {
    ctx.waitUntil(tick(env, controller.scheduledTime));
  },
  queue: (batch, env) => consume(batch, env),
} satisfies ExportedHandler<Env, unknown>;
