# mini-drift

A small onchain portfolio rebalancer on Cloudflare. Each portfolio has target weights (for example 40% ETH, 30% cbBTC, 30% USDC) and a drift band per asset. A cron trigger checks prices every five minutes. When an asset drifts past its band, a Cloudflare Workflow plans, quotes, simulates, executes and verifies a rebalance against **Base**: real Uniswap v3 pools, real ERC-20 balances, real transactions. Locally, "Base" is an Anvil fork, so no real funds move and no private key exists anywhere in the project.

Stack: Bun + Turborepo, TypeScript (strict, no `any`), zod at every boundary, viem, Hono, and Cloudflare Workers, Durable Objects, Workflows, Queues, KV, D1, R2 and cron triggers. Deployed with Wrangler, with an Alchemy config as an alternative. The backtest is Python (uv + pandas).

## Layout

```
packages/domain    Pure TypeScript, no I/O. Branded types, zod schemas, planning, risk checks, verification.
packages/chain     viem: balances (multicall), Uniswap v3 QuoterV2 + SwapRouter02, simulation, Anvil helpers.
apps/worker        The Cloudflare Worker: HTTP API, cron, queue consumer, PortfolioDO, RebalanceWorkflow.
apps/analysis      Python backtest: band vs calendar rebalancing on historical prices.
```

## Architecture

```mermaid
flowchart LR
  subgraph Sources[Price sources]
    PY[Pyth Hermes<br/>if PYTH_API_KEY]
    CB[Coinbase spot]
    CG[CoinGecko]
  end

  CRON([Cron */5 min]) --> TICK[tick]
  Sources --> TICK
  TICK -->|snapshot| KV[(KV<br/>prices:latest<br/>prices:ts)]
  TICK -->|active ids| D1R[(D1 portfolios)]
  TICK -->|one msg per portfolio<br/>snapshot inside| Q[[Queue mini-drift-checks]]
  Q --> CONS[Queue consumer]
  CONS -->|balanceOf multicall| CHAIN[(Base / Anvil fork)]
  CONS -->|checkDrift| DO[PortfolioDO<br/>SQLite: config, status,<br/>lock, tx journal]
  CONS -->|outside band and idle| WF

  subgraph WF[RebalanceWorkflow, one instance per portfolio+snapshot]
    direction TB
    L[lock] --> S[snapshot] --> P[plan + risk] --> QU[quote] --> A[approve] --> SI[simulate] --> E[execute-i] --> V[verify]
    V -->|ok| F[finalize]
    V -->|mismatch| I[incident: pause] --> F
  end

  WF <--> DO
  WF <-->|QuoterV2, SwapRouter02| CHAIN
  WF --> D1[(D1<br/>rebalance_runs, trades, incidents)]
  WF --> R2[(R2<br/>runs/id/run.json)]

  API[Hono HTTP API] --> DO
  API --> D1
  API --> R2
  Q -.->|3 retries| DLQ[[DLQ]]
```

**Who owns what**

| Component | Role |
|---|---|
| **PortfolioDO** (one per portfolio, SQLite storage) | Source of truth for config, status (`idle` / `rebalancing` / `paused`), the rebalance lock, last prices and balances, and the per-trade transaction journal. Each method is atomic, because DO input gates mean there is no `await` between a read and its write. |
| **D1** | The registry the cron iterates, plus run history: `portfolios`, `rebalance_runs`, `trades`, `incidents`. Amounts are stored as `TEXT`, because SQLite `INTEGER` is 64-bit and `REAL` is a float. |
| **KV** | Price snapshots: an immutable `prices:<ts>` (kept 7 days) and `prices:latest`. |
| **Queue** | Fans a tick out to one check per portfolio. A failing portfolio is retried and then dead-lettered without blocking the others. The snapshot travels inside the message: KV is eventually consistent across locations, so a consumer elsewhere could otherwise read an older `prices:latest` than the cron just wrote. |
| **R2** | One JSON report per run: balances before and after with block numbers, and per trade the plan, `minOut`, quote and transaction hash. |

## The rebalance workflow

Each step persists its result. A step that fails is retried, so **every step is safe to run twice**:

| Step | What it does | Why a re-run is safe |
|---|---|---|
| `lock` | `PortfolioDO.tryLock(runId)`. Refuses if the portfolio is paused or another run holds the lock. Inserts the `rebalance_runs` row. | The lock is re-entrant for the same `runId`. The insert is `ON CONFLICT DO NOTHING`. A lock older than 30 minutes can be taken over, so a crashed run can't block the portfolio for good. |
| `snapshot` | Config from the DO, on-chain balances at one block (multicall), and the cron's price snapshot by its immutable KV key. | Reads only. |
| `plan` | `planTrades` then `checkRiskLimits` (pure domain functions). Ends the run as `noop` (nothing worth trading) or `rejected`. | Pure. |
| `quote` | Uniswap QuoterV2 across every fee tier, all at one block. The best quote must clear `minOut`. | Reads only (`eth_call`). |
| `approve` | Router allowance for each token being sold. | Sends nothing if the allowance already covers the amount. |
| `simulate` | `eth_call` of the exact `exactInputSingle` call from the vault, with `amountOutMinimum = minOut`. Any revert ends the run as `rejected`. | Reads only. |
| `execute-i` | One step per trade. Reserves a nonce in the DO journal, sends, records the hash, waits for the receipt. | A retry finds the recorded hash and waits for that transaction. If no hash was recorded but the nonce is already used on-chain, it reports `mined_unknown_hash` rather than sending again. Either way, verify checks the real balances. |
| `verify` | Re-reads balances and runs `verifyExecution`. A mismatch pauses the portfolio and records an incident. | Reads, plus writes that are safe to repeat (incident id is `<runId>:verify`). |
| `finalize` | D1 upserts, the R2 report, and the lock release. | Upserts keyed by `(run_id, idx)`. R2 overwrite. Releasing a lock twice is a no-op. |

The run id is `<portfolio>-<snapshot key>`, so a redelivered queue message or a repeated manual trigger maps to the same Workflow instance instead of starting a second rebalance.

## Risk checks, and why each one exists

All checks are pure functions in `packages/domain` with unit tests. `checkRiskLimits` collects **every** violation rather than stopping at the first, so a rejected run shows the whole picture. It returns a branded `ApprovedPlan`, which is the only type the execute path accepts, so an unchecked plan can't reach execution even by mistake.

| Check | Where | Why |
|---|---|---|
| **Exact band check** | `computeDrift` | Integer arithmetic (`|v·10⁴ − t·total| > band·total`), not rounded weights. A position one wei past its band rebalances; one exactly on the band doesn't. Rounding can't create or hide a trade. |
| **Max trade size** (`maxTradeUsd`) | plan | Caps the damage from a bad price, a planning bug or a misconfigured target. A $10k portfolio should never send a $1M swap. |
| **Slippage limit → `minOut`** (`maxSlippageBps`) | plan, quote, simulate | `minOut = expectedOut·(1 − slippage)`, rounded down. The quote must clear it, the simulation must clear it, and the on-chain call carries it as `amountOutMinimum`, so the router itself reverts below it. This guards against thin pools and price moves between planning and execution. |
| **Slippage ceiling** (500 bps, hard-coded) | plan | Protects against a bad config. A portfolio set to 30% slippage effectively has no protection, so it's refused outright. |
| **Two price sources must agree** (`maxOracleDeviationBps`) | plan | A single feed can be wrong (outage, stale cache, a bad print, a depeg on one venue). Trading only when two independent sources agree within X bps turns a bad price into a skipped run, not a bad trade. The deviation is rounded up. |
| **Stale price** (`maxPriceAgeSeconds`) | plan | A correct price from an hour ago is a wrong price now. Each feed's timestamp is its **oldest** asset, so the check is conservative. |
| **Price from the future** (more than 30 s ahead) | plan | A timestamp ahead of our clock means a broken feed or clock skew. Neither is trustworthy. |
| **Missing price** | plan | No price for an asset we must buy or sell: refuse rather than guess. A zero balance needs no price. |
| **Dust filter** (`minTradeUsd`) | plan | Trades below the minimum cost more in fees and gas than they correct. Trades that round to zero base units are dropped too. |
| **Rounding always against the portfolio** | units, plan | `amountIn` rounds down and is capped at the balance. `expectedOut` and `minOut` round down. Prices from decimal sources are cut down (never rounded up) to 8 decimal places, once, at the boundary. |
| **Post-trade verification** | verify | Every check above happens before the money moves. This one confirms what actually happened. An asset sold must drop by exactly `amountIn` (exact-input swaps spend exactly that). An asset bought must rise by at least `minOut` and sit within `maxFillDeviationBps` (default 25) of the quote. Any other asset must not move at all. On a mismatch the portfolio is **paused** and an incident is recorded, because something happened that nobody planned (a skim, a wrong recipient, a bug) and a human should look before it runs again. |
| **One rebalance at a time** | PortfolioDO lock | Two concurrent runs would plan from the same balances and double-trade. |
| **Execution needs `FORK_MODE=anvil`** | workflow | Swaps are sent by impersonating the vault on a fork. Anywhere else, execution is refused (`NonRetryableError`). A production version would plug in a KMS signer or a Safe module behind the same `Sender` interface. |

**Why `maxFillDeviationBps` is separate from slippage.** An earlier version verified fills against `maxSlippageBps`. With a 150 bps slippage limit, a fault that diverted 1% of each swap's output passed verification. Slippage bounds what the venue may do to us; fill deviation bounds what may happen after the quote. They are different questions.

## Money is never a float

- `TokenAmount` is `{ raw: bigint, decimals }`. Prices are bigint USD with 8 decimals, and values are bigint USD with 18.
- Branded types (`Bps`, `Address`, `PortfolioId`, `AssetId`, `UsdValue`, and so on) make mixing them a compile error.
- Bigints cross every boundary as base-10 strings: HTTP, DO RPC, Workflow step results, D1, KV, Queue and R2. Each side parses them again with zod.
- Converting a decimal string with more precision than the token allows is an error, not a silent rounding.
- CoinGecko returns JSON numbers. The adapter reads each number's original text from the response (`JSON.parse` reviver `context.source`) instead of going through a float.

## Running locally

Requirements: [Bun](https://bun.sh) ≥ 1.2, [Foundry](https://getfoundry.sh) (`anvil`), and [uv](https://docs.astral.sh/uv/) for the backtest.

```bash
bun install
```

**1. Start a fork of Base.** Pin a block a little behind the tip: the public RPC load-balances across nodes, and the newest block may be missing on the node that answers.

```bash
anvil --fork-url https://mainnet.base.org --fork-block-number $(( $(cast block-number --rpc-url https://mainnet.base.org) - 30 ))
```

**Quick demo.** With the fork running, one command funds a fresh vault, starts the Worker, creates a portfolio, triggers the cron and prints the rebalance: trades, transaction hashes, and weights before and after. `bun run demo:incident` does the same with a 1% fill skim injected, so the verify step catches it and pauses the portfolio. The first run on a new fork takes about a minute while Anvil fetches pool state.

```bash
bun run demo
```

The steps below do the same thing by hand.

**2. Fund vaults with real tokens.** The script buys from real Uniswap pools on the fork. Any address works, because the fork impersonates it.

```bash
cd packages/chain
bun run fund 0x00000000000000000000000000000000000D71F7 3 2.25 2.25   # ~40/30/30
bun run fund 0x00000000000000000000000000000000000dA1F7 0.5 0 7      # ~5/0/95: will rebalance
cd ../..
```

The arguments are: vault, ETH to keep as WETH, ETH to swap into cbBTC, ETH to swap into USDC.

**3. Create the local D1 tables and start the Worker.**

```bash
cd apps/worker
bun run db:migrate:local
bunx wrangler dev --test-scheduled --port 8799
```

Port 8787 is Wrangler's default; use any free port. To use Pyth as the primary price feed, copy `.dev.vars.example` to `.dev.vars` and set `PYTH_API_KEY`. Without it, Coinbase is the primary and CoinGecko the secondary.

**4. Create portfolios and trigger the cron.**

```bash
create() {
  curl -s -XPOST localhost:8799/portfolios -d '{
    "id":"'"$1"'","name":"'"$1"'","vault":"'"$2"'",
    "allocation":[{"asset":"ETH","targetBps":4000,"bandBps":500},
                  {"asset":"cbBTC","targetBps":3000,"bandBps":500},
                  {"asset":"USDC","targetBps":3000,"bandBps":500}],
    "limits":{"maxTradeUsd":"5000","maxSlippageBps":50,"maxOracleDeviationBps":100,"maxPriceAgeSeconds":600},
    "minTradeUsd":"10"}'
}
create balanced 0x00000000000000000000000000000000000D71F7
create drifted  0x00000000000000000000000000000000000dA1F7
curl -s "localhost:8799/__scheduled?cron=*/5+*+*+*+*"
```

Then watch the run:

```bash
curl -s localhost:8799/portfolios/drifted/runs
curl -s localhost:8799/portfolios/drifted/runs/<runId>    # workflow status + R2 report
curl -s localhost:8799/portfolios/drifted                 # status, lock, balances, last prices
```

**What to expect.** On a freshly started fork the first run can take a minute or so. Anvil fetches each pool's storage from the public RPC on first touch, so the first quotes can hit viem's timeout. Those steps fail and are retried by the Workflow (you'll see the timeout errors in the Wrangler log), and later runs are fast.

The fork is pinned to a block from a few minutes ago, while oracle prices are live. If the market moved in between, the quote can land below a 50 bps `minOut` and the run ends as `rejected` before any transaction is sent. That's the slippage guardrail working. Raise `maxSlippageBps` (the hard ceiling is 500) or restart Anvil at a fresher block.

**Trying the incident path.** Restart the Worker with the skim fault switched on, which diverts 1% of each swap's output after execution:

```bash
bunx wrangler dev --test-scheduled --port 8799 --var FAULT_INJECTION:skim
```

Verify reports `RECEIVED_BELOW_MIN` or `RECEIVED_OFF_QUOTE`, the portfolio becomes `paused` in the DO and in D1, an incident row is written, and later cron ticks skip it until `POST /portfolios/:id/resume`.

### HTTP API

| Method | Path | |
|---|---|---|
| `POST` | `/portfolios` | Create. Body is validated by `createPortfolioSchema`: targets must sum to exactly 10,000 bps, assets must be unique and known, money is decimal strings. |
| `GET` | `/portfolios/:id` | Status, lock, cached balances (with block), last prices. |
| `GET` | `/portfolios/:id/runs?limit=20` | Run history from D1. |
| `GET` | `/portfolios/:id/runs/:runId` | Workflow instance status plus the R2 report. |
| `POST` | `/portfolios/:id/pause` | `{ "reason": "..." }` |
| `POST` | `/portfolios/:id/resume` | |
| `POST` | `/portfolios/:id/rebalance` | Manual trigger against `prices:latest`. All the same checks apply. |
| `GET` | `/prices/latest` | The latest snapshot from KV. |

### Tests

```bash
bun run typecheck && bun run test                 # all packages, through Turborepo
FORK_RPC_URL=http://127.0.0.1:8545 bun test       # in packages/chain: quote/simulate against the fork
```

- **Domain:** 58 tests, including zero balance, one asset at 100%, dust, 1-wei and 1-sat rounding, the exact band edge, every risk violation, and every verify mismatch.
- **Worker:** price adapters and snapshot failure handling.
- **Chain:** fork integration tests.
- **Analysis:** 14 Python `unittest` tests.

## Deploying with Wrangler

```bash
cd apps/worker
bunx wrangler d1 create mini-drift                   # put the id in wrangler.jsonc
bunx wrangler kv namespace create PRICES             # put the id in wrangler.jsonc
bunx wrangler queues create mini-drift-checks
bunx wrangler queues create mini-drift-checks-dlq
bunx wrangler r2 bucket create mini-drift-reports
bunx wrangler d1 migrations apply mini-drift --remote
bunx wrangler secret put PYTH_API_KEY                # optional
bunx wrangler deploy
```

A deployed Worker can't reach your local Anvil. Point `RPC_URL` at a hosted fork (for example a Tenderly Virtual TestNet) to run the full flow in the cloud. Against a real Base RPC with `FORK_MODE` unset, everything up to and including simulation runs, and execution is refused.

## Deploying with Alchemy (alternative)

[`apps/worker/alchemy.run.ts`](apps/worker/alchemy.run.ts) declares the same resources in TypeScript: D1 with its migrations, KV, R2, both queues and the consumer with its DLQ, the Durable Object, the Workflow, the cron and the Worker. Bindings are passed by reference, so there are no IDs to create and paste by hand. State lives in `.alchemy/`, which is gitignored.

```bash
cd apps/worker
export CLOUDFLARE_API_TOKEN=...        # your token, entered by you
export ALCHEMY_PASSWORD=...            # encrypts secrets in local state
export BASE_RPC_URL=...                # optional, defaults to https://mainnet.base.org
export PYTH_API_KEY=...                # optional, bound as a secret
bun run deploy:alchemy                 # bun run destroy:alchemy tears it all down
```

This config never sets `FORK_MODE`, so an Alchemy-deployed Worker monitors, plans and risk-checks but refuses to execute. It is pinned to Alchemy 0.94.0, the last stable release (npm `latest` is a 2.0 beta with a different API). The config is typechecked by `bun run typecheck` with the rest of the repo, but it has not been deployed to a real Cloudflare account.

## Backtest: band vs calendar rebalancing

```bash
cd apps/analysis && uv run python -m mini_drift_analysis --fee-bps 30
```

The backtest uses daily Coinbase closes from 2021-01-01 to 2026-12-15 (2,175 days) for a 40/30/30 portfolio. Costs are 30 bps of traded notional plus $0.05 gas per swap, and $10 dust. Tracking error is measured against an ideal portfolio rebalanced daily at no cost.

| Policy | Rebalances | Turnover/yr | Fees bps/yr | Tracking err | p95 drift | Max DD |
|---|---|---|---|---|---|---|
| Buy & hold | 0 | 0% | 0 | 13.3% | 3,066 bps | 71.4% |
| Calendar monthly | 71 | 47% | 14.6 | 2.91% | 733 bps | 61.0% |
| **Band 5%** | 46 | 43% | 13.2 | **1.61%** | 426 bps | 61.6% |
| Calendar quarterly | 23 | 29% | 8.8 | 5.57% | 1,388 bps | 59.1% |
| **Band 10%** | 16 | 26% | 7.9 | **3.04%** | 807 bps | 61.5% |

At the same turnover and fees, a band roughly halves tracking error compared with a calendar schedule, because it trades when drift happens rather than on a date. This holds with fees at 10 bps and at 60 bps, and over 2024–2026 alone. Differences in CAGR between policies (quarterly came out highest) depend on the particular price path and aren't evidence for any policy.

## Limitations

- **cbBTC is priced with BTC-USD** on Coinbase, and in the backtest. The oracle cross-check therefore can't catch cbBTC losing its peg to BTC. Pyth has a native cbBTC/USD feed, which needs an API key.
- **The Pyth adapter is untested end to end.** Hermes now requires an API key, and the `Bearer` header format is untested until someone tries a real key.
- **Single-hop swaps only.** Every trade is one pool, with the best of the four fee tiers. All three pairs have deep pools on Base.
- **The crash window in execute is narrowed, not eliminated.** If a transaction is sent and the worker dies before its hash is recorded, the retry detects that the nonce was used and doesn't resend. The trade is then recorded as `mined_unknown_hash`, and the verify step decides from real balances. This path is handled in code but has not been exercised by a forced failure.
- **The backtest checks bands once a day.** The live system checks every 5 minutes, so it tracks at least as well as the backtest suggests.
- **The PortfolioDO lock** is exercised end to end in local runs, but has no Workers-runtime unit tests. Those would need `@cloudflare/vitest-pool-workers`.
- **The Alchemy config is typechecked but not deployed.** No Cloudflare account was used, and its binding names are not checked against `src/env.ts` at compile time (importing the Worker source into the Bun-typed config clashes with the Workers types).
