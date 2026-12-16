"""uv run python -m mini_drift_analysis [--start 2021-01-01] [--end YYYY-MM-DD] [--fee-bps 30] [--gas 0.05]"""

from __future__ import annotations

import argparse

import pandas as pd

from .backtest import Costs, band, calendar, every_day, never, run
from .data import load_prices
from .metrics import summarize

TARGET = {"ETH": 0.40, "cbBTC": 0.30, "USDC": 0.30}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--start", default="2021-01-01")
    ap.add_argument("--end", default=None)
    ap.add_argument("--fee-bps", type=float, default=30.0, help="fee + slippage on traded notional")
    ap.add_argument("--gas", type=float, default=0.05, help="USD per swap")
    ap.add_argument("--initial", type=float, default=10_000.0)
    ap.add_argument("--refresh", action="store_true", help="re-download prices")
    args = ap.parse_args()

    prices = load_prices(args.start, args.end, refresh=args.refresh)
    costs = Costs(fee_bps=args.fee_bps, gas_usd=args.gas)
    ideal = run(prices, TARGET, every_day(), "ideal (daily, no costs)", Costs(fee_bps=0, gas_usd=0, min_trade_usd=0), args.initial)

    policies = [
        ("buy & hold", never()),
        ("calendar weekly", calendar("W")),
        ("calendar monthly", calendar("M")),
        ("calendar quarterly", calendar("Q")),
        ("band 2.5%", band(250)),
        ("band 5%", band(500)),
        ("band 10%", band(1000)),
    ]
    results = [run(prices, TARGET, p, n, costs, args.initial) for n, p in policies]
    table = summarize([ideal, *results], ideal, TARGET)

    pd.set_option("display.width", 200)
    pd.set_option("display.float_format", lambda x: f"{x:,.2f}")
    print(f"Target {TARGET} | {prices.index[0].date()} -> {prices.index[-1].date()} ({len(prices)} days)")
    print(f"Costs: {costs.fee_bps} bps on traded notional + ${costs.gas_usd}/swap, dust < ${costs.min_trade_usd}")
    print("Tracking error is vs the ideal (daily, cost-free) rebalanced portfolio.\n")
    print(table.to_string())


if __name__ == "__main__":
    main()
