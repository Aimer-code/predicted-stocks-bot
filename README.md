# predicted-stocks-bot

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Aimer-code/predicted-stocks-bot/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Aimer-code/predicted-stocks-bot/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Northstar Quality Momentum: a low-volatility US equities paper-trading bot for
predicted.gg, built for make.fun's predicted-stocks-week-01 race (MPPM γ=10).

## Run it

```sh
cd node
CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<submitted commit, first 8 hex> node bot.mjs
```

Add `DRY_RUN=1` to print intended orders without placing any, and `--once` for a
single evaluation tick. Node 22+, standard library only.

---

<sub>Entered on [make.fun](https://make.fun/?ref=5xej4w3r&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>

## Strategy

The race is scored by annualized MPPM at γ=10 over five NYSE daily splits, which
penalizes daily variance roughly five-fold. With two of the five days already flat
for a late joiner, the objective is a small, steady positive drift with minimal
variance — not maximum return, and never leverage (a liquidation scores −100).

- **Basket (~50% gross, no leverage):** SPY 12%, USMV (minimum volatility) 10%,
  SCHD (dividend quality) 8%, QQQ 6%, AAPL 4%, MSFT 4%, NVDA 2%, SHY (1–3y
  Treasury ballast) 4% of equity; the rest stays in cash.
- **Entry:** two tranches on the first session traded — 60% of target after
  09:35 ET, the remaining 40% after 13:00 ET — to average the entry price.
- **Rebalance:** once per later session after 10:00 ET, only symbols drifted
  more than 1.2% of equity from target.
- **Circuit breakers:** day PnL ≤ −0.8% of equity halves exposure; ≤ −1.5%
  flattens for the day. Day PnL ≥ +1.0% trims to 60% of target (concave utility
  favors banking a strong day).
- **Exit:** flatten everything from 15:40 ET on the final session (Dec 30).

Orders are market orders (`asset_class: stock`, `time_in_force: day`), each tagged
`client_order_id = mf1.<commit8>.<n>` with a persistent counter kept in a state
file outside the repo. Entry tranches, rebalances and the final flatten produce
well over the 10 required fills, all tagged.

## Prices

predicted.gg serves no market quotes, so the bot reads reference prices from
Yahoo Finance's public chart API, falling back to Stooq CSV and then to position
mark prices. Prices only drive sizing; orders are market orders.

## Layout

- `node/bot.mjs` — the live strategy (runs on the entrant's machine).
- `node/bind.mjs` — bind-by-receipt helper that writes `PREDICTED.json`.
- `PREDICTED.json` — signed bind receipt tying the predicted.gg agent to this entry.
- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output` (offline,
  no secrets). `main.py` / `python/` are the starter's Python equivalents.
- `LICENSE` — MIT.

No API keys or secrets are committed; the bot reads `CT_API_KEY` from the
environment at runtime.
