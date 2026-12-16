"""Daily close prices from Coinbase Exchange public candles, cached as CSV.

cbBTC is priced with BTC-USD (Coinbase has no cbBTC pair, and cbBTC only launched in 2024);
USDC is held at exactly 1.0. Both simplifications mirror the Worker's Coinbase feed.
"""

from __future__ import annotations

import json
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pandas as pd

CANDLES_URL = "https://api.exchange.coinbase.com/products/{product}/candles?granularity=86400&start={start}&end={end}"
PRODUCTS = {"ETH": "ETH-USD", "cbBTC": "BTC-USD"}
MAX_CANDLES = 300  # Coinbase limit per request
DATA_DIR = Path(__file__).resolve().parents[2] / "data"


def _get(url: str) -> list[list[float]]:
    req = urllib.request.Request(url, headers={"User-Agent": "mini-drift-analysis/0.1", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:  # noqa: S310 (fixed https host)
        body = json.load(r)
    if not isinstance(body, list):
        raise RuntimeError(f"unexpected response: {str(body)[:200]}")
    return body


def fetch_closes(product: str, start: datetime, end: datetime) -> pd.Series:
    """Daily closes (UTC midnight index), paginated in 300-day windows."""
    rows: dict[pd.Timestamp, float] = {}
    cursor = start
    while cursor < end:
        window_end = min(cursor + timedelta(days=MAX_CANDLES - 1), end)
        url = CANDLES_URL.format(product=product, start=cursor.strftime("%Y-%m-%dT%H:%M:%SZ"), end=window_end.strftime("%Y-%m-%dT%H:%M:%SZ"))
        for t, _low, _high, _open, close, _vol in _get(url):
            rows[pd.Timestamp(int(t), unit="s", tz="UTC")] = float(close)
        cursor = window_end + timedelta(days=1)
        time.sleep(0.35)  # stay well under the public rate limit
    return pd.Series(rows, name=product).sort_index()


def load_prices(start: str, end: str | None = None, refresh: bool = False) -> pd.DataFrame:
    """DataFrame indexed by UTC date with columns ETH, cbBTC, USDC. Cached per (start, end)."""
    s = datetime.fromisoformat(start).replace(tzinfo=timezone.utc)
    e = (datetime.fromisoformat(end).replace(tzinfo=timezone.utc) if end else datetime.now(timezone.utc)).replace(
        hour=0, minute=0, second=0, microsecond=0
    ) - (timedelta(days=0) if end else timedelta(days=1))
    cache = DATA_DIR / f"prices_{s:%Y%m%d}_{e:%Y%m%d}.csv"
    if cache.exists() and not refresh:
        df = pd.read_csv(cache, index_col=0, parse_dates=True)
        return df
    cols = {asset: fetch_closes(product, s, e) for asset, product in PRODUCTS.items()}
    df = pd.DataFrame(cols).dropna()
    df["USDC"] = 1.0
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    df.to_csv(cache)
    return df
