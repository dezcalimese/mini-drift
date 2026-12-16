import type { CheckMessage } from "./messages";
import type { PortfolioDO } from "./portfolio-do";
import type { RebalanceParams } from "./workflow";

export interface Env {
  readonly PORTFOLIO: DurableObjectNamespace<PortfolioDO>;
  readonly DB: D1Database;
  readonly PRICES: KVNamespace;
  readonly CHECKS: Queue<CheckMessage>;
  readonly REBALANCE_WORKFLOW: Workflow<RebalanceParams>;
  readonly REPORTS: R2Bucket;
  /** Base RPC. Locally an Anvil fork: http://127.0.0.1:8545 */
  readonly RPC_URL: string;
  /** "anvil" enables execution via account impersonation. Anything else: execution is refused. */
  readonly FORK_MODE?: string;
  /** Dev-only fault injection on a fork. "skim": divert 1% of each swap's output after execution. */
  readonly FAULT_INJECTION?: string;
  /** Optional secret. Without it Pyth is skipped and Coinbase is the primary feed. */
  readonly PYTH_API_KEY?: string;
}
