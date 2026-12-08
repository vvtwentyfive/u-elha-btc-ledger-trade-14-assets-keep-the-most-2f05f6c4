# BTC Ledger: Trade 3 Assets, Keep the Most BTC

[![Bounty](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/vvtwentyfive/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A deterministic trend-following bot for the `btc-ledger/v1` harness. It trades
ETH, SOL and RAY against BTC on 15-minute candles, starting from 1 BTC, and
is scored on `final BTC × (1 − worst drawdown)`.

## How it works

- **Entry:** only on a confirmed multi-candle uptrend — SMA3 above SMA9,
  6-candle return above +1.5%, 3-candle return positive, candle closed up.
- **Sizing:** 20% / 35% / 50% of total holdings by trend strength.
- **Exit:** full position on trend reversal, a 4% trailing stop, an 8% hard
  stop, or a 5% portfolio drawdown brake.
- **Discipline:** exact `BigInt` math on integer pBTC prices, own-balance
  tracking so no order is sent that must be rejected, stop-out cooldowns to
  stop whipsaw churn. No network, no clock, no randomness — two runs on the
  same input give byte-identical action logs.

See [STRATEGY.md](STRATEGY.md) for the full reasoning.

## Run

```sh
node main.ts < candles.jsonl
```

One JSON candle per stdin line, one JSON decision per stdout line
(`{"action":"hold"}` / `{"action":"buy","pct":N}` /
`{"action":"sell","pct":N}`).
