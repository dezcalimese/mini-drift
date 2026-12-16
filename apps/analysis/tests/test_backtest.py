import unittest

import numpy as np
import pandas as pd

from mini_drift_analysis.backtest import Costs, band, calendar, every_day, never, rebalance_trade, run
from mini_drift_analysis.metrics import cagr, max_drawdown, tracking_error

TARGET = {"ETH": 0.4, "cbBTC": 0.3, "USDC": 0.3}
FREE = Costs(fee_bps=0, gas_usd=0, min_trade_usd=0)


def prices(eth: list[float], btc: list[float] | None = None) -> pd.DataFrame:
    n = len(eth)
    idx = pd.date_range("2024-01-01", periods=n, freq="D", tz="UTC")
    return pd.DataFrame({"ETH": eth, "cbBTC": btc or [100.0] * n, "USDC": [1.0] * n}, index=idx)


class RebalanceTrade(unittest.TestCase):
    def test_conserves_value_net_of_cost(self):
        v = np.array([6000.0, 2000.0, 2000.0])
        new, traded, cost, swaps = rebalance_trade(v, np.array([0.4, 0.3, 0.3]), Costs(fee_bps=30, gas_usd=0.05))
        self.assertAlmostEqual(traded, 2000.0)
        self.assertEqual(swaps, 2)  # one seller, two buyers
        self.assertAlmostEqual(cost, 2000 * 0.003 + 2 * 0.05)
        self.assertAlmostEqual(new.sum(), v.sum() - cost)
        np.testing.assert_allclose(new / new.sum(), [0.4, 0.3, 0.3])

    def test_dust_legs_are_left_alone_and_value_is_conserved(self):
        v = np.array([4500.0, 2995.0, 2505.0])  # cbBTC is $3 under target: dust at $10
        new, traded, cost, _ = rebalance_trade(v, np.array([0.4, 0.3, 0.3]), Costs(fee_bps=30, gas_usd=0, min_trade_usd=10))
        self.assertEqual(new[1], 2995.0)
        self.assertAlmostEqual(new.sum(), v.sum() - cost)
        self.assertGreater(traded, 0)

    def test_everything_dust_means_no_trade(self):
        v = np.array([4005.0, 2997.0, 2998.0])
        new, traded, cost, swaps = rebalance_trade(v, np.array([0.4, 0.3, 0.3]), Costs(min_trade_usd=10))
        self.assertEqual((traded, cost, swaps), (0.0, 0.0, 0))
        np.testing.assert_array_equal(new, v)

    def test_zero_balance_asset_gets_bought(self):
        v = np.array([0.0, 0.0, 10_000.0])
        new, traded, _, swaps = rebalance_trade(v, np.array([0.4, 0.3, 0.3]), FREE)
        self.assertAlmostEqual(traded, 7000.0)
        self.assertEqual(swaps, 2)
        np.testing.assert_allclose(new, [4000, 3000, 3000])


class Policies(unittest.TestCase):
    def test_band_is_strict(self):
        p = band(500)
        t = pd.Timestamp("2024-01-01", tz="UTC")
        self.assertFalse(p(t, None, np.array([0.45, 0.25, 0.30]), np.array([0.4, 0.3, 0.3])))
        self.assertTrue(p(t, None, np.array([0.4501, 0.2499, 0.30]), np.array([0.4, 0.3, 0.3])))

    def test_calendar_monthly_fires_on_month_change_only(self):
        p = calendar("M")
        jan31, feb1, feb2 = (pd.Timestamp(d, tz="UTC") for d in ("2024-01-31", "2024-02-01", "2024-02-02"))
        self.assertTrue(p(feb1, jan31, np.zeros(3), np.zeros(3)))
        self.assertFalse(p(feb2, feb1, np.zeros(3), np.zeros(3)))
        self.assertFalse(p(jan31, None, np.zeros(3), np.zeros(3)))


class Engine(unittest.TestCase):
    def test_flat_prices_never_trade(self):
        r = run(prices([100.0] * 30), TARGET, every_day(), "daily", Costs())
        self.assertEqual(r.traded_usd, 0.0)
        self.assertAlmostEqual(r.values.iloc[-1], 10_000.0)

    def test_buy_and_hold_tracks_prices(self):
        r = run(prices([100.0, 200.0]), TARGET, never(), "hold")
        self.assertAlmostEqual(r.values.iloc[-1], 10_000 + 4000)  # ETH leg doubles
        self.assertAlmostEqual(r.weights["ETH"].iloc[-1], 8000 / 14000)

    def test_band_triggers_and_restores_target(self):
        r = run(prices([100.0, 100.0, 200.0, 200.0]), TARGET, band(500), "band", FREE)
        self.assertEqual(len(r.rebalance_dates), 1)
        self.assertAlmostEqual(r.weights["ETH"].iloc[-1], 0.4)

    def test_costs_reduce_value(self):
        px = prices([100.0, 150.0, 90.0, 160.0, 80.0])
        free = run(px, TARGET, every_day(), "free", FREE)
        paid = run(px, TARGET, every_day(), "paid", Costs(fee_bps=30, gas_usd=0.05))
        self.assertLess(paid.values.iloc[-1], free.values.iloc[-1])
        self.assertGreater(paid.fees_usd, 0)

    def test_rejects_targets_not_summing_to_one(self):
        with self.assertRaises(ValueError):
            run(prices([1.0, 1.0]), {"ETH": 0.5, "cbBTC": 0.3, "USDC": 0.3}, never(), "bad")


class Metrics(unittest.TestCase):
    def test_max_drawdown(self):
        s = pd.Series([100, 120, 60, 90, 130.0])
        self.assertAlmostEqual(max_drawdown(s), 0.5)

    def test_tracking_error_zero_against_itself(self):
        r = run(prices([100, 110, 95, 120.0]), TARGET, every_day(), "x", FREE)
        self.assertAlmostEqual(tracking_error(r.values, r.values), 0.0)

    def test_cagr_one_year_double(self):
        idx = pd.to_datetime(["2023-01-01", "2024-01-01"], utc=True)
        self.assertAlmostEqual(cagr(pd.Series([100.0, 200.0], index=idx)), 1.0, places=2)


if __name__ == "__main__":
    unittest.main()
