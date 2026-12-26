# Northstar Quality Momentum — operator notes

Entry for make.fun `predicted-stocks-week-01`. The predicted.gg agent is
`northstar-quality-momentum-epn6`; `PREDICTED.json` at the repo root is the
signed bind receipt and must not be regenerated after submission.

- `main.ts` is the offline sandbox entrypoint: it only copies
  `PREDICTED.json` to the output directory. No network, no secrets.
- `node/bot.mjs` is the live strategy. It runs on the entrant's machine
  during the Dec 28-30, 2026 NYSE sessions, reads `CT_API_KEY` and
  `RACE_COMMIT8` from the environment, and tags every race order
  `mf1.<commit8>.<n>` with a persistent counter outside the repo.
- Strategy in one line: ~50% gross in a low-volatility basket
  (SPY/USMV/SCHD/QQQ/AAPL/MSFT/NVDA/SHY), two-tranche entry on Dec 28,
  banded rebalances Dec 29-30, flatten into the Dec 30 close, with
  day-PnL circuit breakers. Scoring is MPPM at gamma=10, so variance
  control matters more than chasing return.
- Never commit the API key or the counter state file.
