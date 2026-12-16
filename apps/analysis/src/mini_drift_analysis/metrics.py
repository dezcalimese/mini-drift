"""Performance and cost metrics. Crypto trades every day, so annualisation uses 365."""

from __future__ import annotations

import numpy as np
import pandas as pd

from .backtest import Result

DAYS_PER_YEAR = 365


def max_drawdown(values: pd.Series) -> float:
    """Largest peak-to-trough fall, as a positive fraction (0.42 = -42%)."""
    peak = values.cummax()
    return float(((peak - values) / peak).max())


def cagr(values: pd.Series) -> float:
    years = (values.index[-1] - values.index[0]).days / DAYS_PER_YEAR
    return float((values.iloc[-1] / values.iloc[0]) ** (1 / years) - 1) if years > 0 else 0.0


def tracking_error(values: pd.Series, benchmark: pd.Series) -> float:
    """Annualised std of daily return differences vs the benchmark."""
    diff = values.pct_change().sub(benchmark.pct_change()).dropna()
    return float(diff.std(ddof=1) * np.sqrt(DAYS_PER_YEAR))


def summarize(results: list[Result], benchmark: Result, target: dict[str, float]) -> pd.DataFrame:
    tgt = pd.Series(target)
    rows = []
    for r in results:
        years = (r.values.index[-1] - r.values.index[0]).days / DAYS_PER_YEAR
        avg_value = float(r.values.mean())
        drift = (r.weights - tgt).abs().max(axis=1) * 10_000
        rows.append(
            {
                "policy": r.name,
                "rebalances": len(r.rebalance_dates),
                "swaps": r.swaps,
                "turnover_%/yr": 100 * r.traded_usd / avg_value / years,
                "fees_$": r.fees_usd,
                "fees_bps/yr": 10_000 * r.fees_usd / avg_value / years,
                "tracking_err_%": 100 * tracking_error(r.values, benchmark.values),
                "max_drawdown_%": 100 * max_drawdown(r.values),
                "cagr_%": 100 * cagr(r.values),
                "final_$": float(r.values.iloc[-1]),
                "avg_max_drift_bps": float(drift.mean()),
                "p95_max_drift_bps": float(drift.quantile(0.95)),
            }
        )
    return pd.DataFrame(rows).set_index("policy")
