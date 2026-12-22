# Sesi Tenang Quant

[![predicted-stocks-race-01](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/c/predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/yuzzally/sesi-tenang-quant/rank.svg)](https://make.fun/c/predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/yuzzally/sesi-tenang-quant/reward.svg)](https://make.fun/c/predicted-stocks-race-01)

Entry for the make.fun bounty
[predicted-stocks-race-01](https://make.fun/c/predicted-stocks-race-01):
a live US equities paper-trading race on predicted.gg across the NYSE
session inside the race window, scored by annualized MPPM at gamma = 10,
where variance is fined about five times over and cash par must be beaten
to take a paid place.

Referral code: `fsk7668w`

## Strategy

Calm session, staged entries. The bot (`node/bot.mjs`) trades a liquid
SPY / QQQ / AAPL / MSFT / NVDA basket (filtered against the venue's own
instrument list at startup) under rules enforced in code, not promised:

- **Hard gross cap 15%** of equity across all positions combined, **5%**
  in any single name. The rest stays in cash on purpose: at gamma = 10 a
  quiet few basis points beat a coin-flip swing.
- **Staged tranches**: at most 1.25% of equity of new notional per symbol
  per pass, passes minutes apart, so no single print fills the book.
- **Trend and volatility gates** on an external 5-minute feed
  (predicted.gg serves no quotes): fast EMA above slow EMA, price above
  the session open, last-hour move under 1.2%. Spikes are watched, never
  chased.
- **Stops and a profit lock**: a position down 1.2% from average entry is
  flattened; equity down 0.8% from session start flattens everything and
  halts new risk; a position up 1.8% trims half and banks the gain.
- **NYSE clock discipline**: nothing in the first five minutes, and the
  book is flattened before the close so the session return is locked
  instead of riding an overnight gap.
- **Fill floor without gambling**: if the gates keep the bot flat deep
  into the session, tiny 0.6% SPY round trips clear the 10-fill gate for
  cents of spread instead of real risk.
- Every race order is tagged `mf1.<commit8>.<n>` with a persisted
  counter, keeping the tagged share at 100% of race orders.

## Layout

- `main.ts` - sandbox entrypoint. Validates `PREDICTED.json` (handle,
  bind nonce, signed receipt, size limit) and copies it byte-identical
  to `/output/PREDICTED.json`. Offline, secret-free, deterministic.
- `node/bind.mjs` - places the one far-below-touch resting BTC-USD bind
  order carrying the deterministic `mf1:<base32>` nonce and writes
  `PREDICTED.json` at the repository root.
- `node/bot.mjs` - the live bot described above. Runs on the entrant's
  own machine against `https://api.predicted.gg`; the API key comes from
  the environment and is never committed.

## Run

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> node bot.mjs
```

`DRY_RUN=1` prints intended orders without sending them; `ONCE=1` runs a
single pass. MIT licensed, see `LICENSE`.
