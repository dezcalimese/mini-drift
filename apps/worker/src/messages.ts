import { PortfolioIdSchema } from "@mini-drift/domain";
import { z } from "zod";
import { PriceSnapshotSetSchema } from "./prices";

/**
 * One per portfolio per cron tick. The snapshot travels inside the message (a few hundred
 * bytes) instead of by KV key: KV is eventually consistent across locations, so a consumer
 * elsewhere could read an older `prices:latest` than the one the cron just wrote.
 */
export const CheckMessageSchema = z.object({
  portfolioId: PortfolioIdSchema,
  snapshotKey: z.string(),
  snapshot: PriceSnapshotSetSchema,
});
export type CheckMessage = z.input<typeof CheckMessageSchema>;
