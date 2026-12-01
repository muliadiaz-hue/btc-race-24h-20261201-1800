# Core-150 + deep-dip-120 cbBTC bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/muliadiaz-hue/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/muliadiaz-hue/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC, one minute at a
time, on $1,000 of paper money for make.fun's "Race a BTC trading bot live
for 24 hours" bounty ($100 in USDC).

## How it trades

Four sleeves, all long-only, all decided from the bars and fills seen so far:

- **Core** — one $150 buy on the first bar, held until the window ends.
- **Churn** — a slow $100 scalp that keeps the bot in the market: at most one
  fill per 90 bars inside each 240-bar block, only on a down one-minute
  print, out at +6 bps, −8 bps, or after 6 bars.
- **Dip** — a $100 buy whenever the close is 30 bps or more under its
  20-bar average (at most two lots open), out at +40 bps, −80 bps, or
  after 45 bars.
- **Deep dip** — a $100 buy only when the close is 120 bps or more under its
  60-bar average (at most six lots open), out only on a +200 bps recovery:
  no stop-loss, no time stop.

Buys in one bar share a shadow cash balance, so the bot never spends more
than it holds. Lots are tracked from their fill events and always sold whole.

## Dev window

Graded locally on the kit's frozen 24-hour dev window
(`makefun grade-local --driver process`): **net PnL +$4.52, 33 trades,
max drawdown 0.48%** — above the $0 dev gate. Two runs produce
byte-identical action logs.

## Run it

```sh
node main.ts
```

Node 22, standard library only. The bot speaks `agent-fun/bars-replay/v1`
over stdin/stdout through the `vendor/makefun-bars.ts` shim.

---

<sub>Entered on [make.fun](https://make.fun/?ref=roarmintstudios&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
