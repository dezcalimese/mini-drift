-- Token amounts and USD values are stored as base-10 TEXT: SQLite INTEGER is 64-bit
-- and REAL is a float, neither is acceptable for money.

CREATE TABLE portfolios (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  vault         TEXT NOT NULL,
  config_json   TEXT NOT NULL,           -- canonical PortfolioConfigJson
  status        TEXT NOT NULL CHECK (status IN ('idle', 'rebalancing', 'paused')),
  created_at    INTEGER NOT NULL,        -- unix ms
  updated_at    INTEGER NOT NULL
);

CREATE TABLE rebalance_runs (
  id            TEXT PRIMARY KEY,        -- workflow instance id
  portfolio_id  TEXT NOT NULL REFERENCES portfolios(id),
  status        TEXT NOT NULL CHECK (status IN ('running', 'completed', 'noop', 'rejected', 'failed', 'incident')),
  drift_json    TEXT,
  error_json    TEXT,
  report_key    TEXT,                    -- R2 object key
  started_at    INTEGER NOT NULL,
  finished_at   INTEGER
);
CREATE INDEX rebalance_runs_portfolio ON rebalance_runs (portfolio_id, started_at DESC);

CREATE TABLE trades (
  run_id        TEXT NOT NULL REFERENCES rebalance_runs(id),
  idx           INTEGER NOT NULL,
  from_asset    TEXT NOT NULL,
  to_asset      TEXT NOT NULL,
  amount_in     TEXT NOT NULL,
  expected_out  TEXT NOT NULL,
  min_out       TEXT NOT NULL,
  quoted_out    TEXT,
  executed_out  TEXT,
  usd_value     TEXT NOT NULL,
  PRIMARY KEY (run_id, idx)              -- re-running a step upserts, never duplicates
);

CREATE TABLE incidents (
  id            TEXT PRIMARY KEY,        -- deterministic: <run_id>:<kind>
  portfolio_id  TEXT NOT NULL REFERENCES portfolios(id),
  run_id        TEXT REFERENCES rebalance_runs(id),
  kind          TEXT NOT NULL,
  detail_json   TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX incidents_portfolio ON incidents (portfolio_id, created_at DESC);
