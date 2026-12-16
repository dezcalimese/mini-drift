"""Event-driven daily backtest of rebalancing policies for a target-weight portfolio.

Analysis code, so floats are fine here: nothing moves money. The rebalance rule mirrors the
Worker's domain package: an asset is out of band when |weight - target| is *strictly* greater
than its band, trades below a minimum notional are dust and skipped, and costs are charged on
traded notional (venue fee + slippage) plus a fixed gas cost per swap.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Literal

import numpy as np
import pandas as pd

Policy = Callable[[pd.Timestamp, pd.Timestamp | None, np.ndarray, np.ndarray], bool]


@dataclass(frozen=True)
class Costs:
    fee_bps: float = 30.0  # venue fee + slippage on traded notional (e.g. 5 bps pool + 25 bps impact)
    gas_usd: float = 0.05  # per swap on Base
    min_trade_usd: float = 10.0  # dust threshold, same default as the Worker


@dataclass
class Result:
    name: str
    values: pd.Series
    weights: pd.DataFrame
    rebalance_dates: list[pd.Timestamp] = field(default_factory=list)
    traded_usd: float = 0.0
    fees_usd: float = 0.0
    swaps: int = 0


# ---- policies -------------------------------------------------------------


def never() -> Policy:
    return lambda _t, _prev, _w, _tgt: False


def every_day() -> Policy:
    return lambda _t, _prev, _w, _tgt: True


def calendar(freq: Literal["W", "M", "Q"]) -> Policy:
    """Rebalance on the first day of each new week / month / quarter."""

    def period(t: pd.Timestamp) -> tuple[int, int]:
        if freq == "W":
            iso = t.isocalendar()
            return (iso.year, iso.week)
        if freq == "M":
            return (t.year, t.month)
        return (t.year, (t.month - 1) // 3)

    return lambda t, prev, _w, _tgt: prev is not None and period(t) != period(prev)


def band(band_bps: float) -> Policy:
    """Rebalance when any asset's weight is strictly more than `band_bps` from target."""
    b = band_bps / 10_000
    return lambda _t, _prev, w, tgt: bool(np.any(np.abs(w - tgt) > b + 1e-12))


# ---- engine ---------------------------------------------------------------


def rebalance_trade(values: np.ndarray, target: np.ndarray, costs: Costs) -> tuple[np.ndarray, float, float, int]:
    """Returns (new_values, traded_usd, cost_usd, swaps). Legs below the dust threshold are left alone."""
    total = values.sum()
    delta = total * target - values
    active = np.abs(delta) >= costs.min_trade_usd
    if not active.any():
        return values, 0.0, 0.0, 0
    buys = delta[active & (delta > 0)].sum()
    sells = -delta[active & (delta < 0)].sum()
    traded = min(buys, sells)  # each swap pairs a sell with a buy, so notional is the matched amount
    if traded < costs.min_trade_usd:
        return values, 0.0, 0.0, 0
    n_buy = int((active & (delta > 0)).sum())
    n_sell = int((active & (delta < 0)).sum())
    swaps = n_buy + n_sell - 1  # greedy pairing, as in planTrades
    cost = traded * costs.fee_bps / 10_000 + swaps * costs.gas_usd
    new_total = total - cost
    # Dust legs keep their value; active legs share what is left, in proportion to their targets.
    new_values = values.copy()
    active_total = new_total - values[~active].sum()
    new_values[active] = active_total * target[active] / target[active].sum()
    return new_values, float(traded), float(cost), swaps


def run(prices: pd.DataFrame, target: dict[str, float], policy: Policy, name: str, costs: Costs = Costs(), initial_usd: float = 10_000.0) -> Result:
    assets = list(target)
    tgt = np.array([target[a] for a in assets], dtype=float)
    if not np.isclose(tgt.sum(), 1.0):
        raise ValueError(f"targets must sum to 1, got {tgt.sum()}")
    px = prices[assets].to_numpy(dtype=float)
    dates = prices.index

    units = initial_usd * tgt / px[0]
    out_values = np.empty(len(dates))
    out_weights = np.empty((len(dates), len(assets)))
    res = Result(name=name, values=pd.Series(dtype=float), weights=pd.DataFrame())
    prev: pd.Timestamp | None = None

    for i, t in enumerate(dates):
        values = units * px[i]
        total = values.sum()
        w = values / total if total > 0 else np.zeros_like(values)
        if i > 0 and total > 0 and policy(t, prev, w, tgt):
            new_values, traded, cost, swaps = rebalance_trade(values, tgt, costs)
            if traded > 0:
                units = new_values / px[i]
                values = new_values
                total = values.sum()
                w = values / total
                res.rebalance_dates.append(t)
                res.traded_usd += traded
                res.fees_usd += cost
                res.swaps += swaps
        out_values[i] = total
        out_weights[i] = w
        prev = t

    res.values = pd.Series(out_values, index=dates, name=name)
    res.weights = pd.DataFrame(out_weights, index=dates, columns=assets)
    return res
