# Settled-Launch Rider — Pump.fun 6h Paper Replay

![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/kerry2803/pumpfun-6h-paper-replay/rank.svg)
![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/kerry2803/pumpfun-6h-paper-replay/reward.svg)

Entry for the [make.fun bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750):
a deterministic paper-trading bot for the `pumpfun-replay/v2` harness,
ranked by net PnL on an unseen 6-hour final window with 10 SOL of paper
capital.

## Strategy

The first slots of a pump.fun launch are mostly snipers and the creator's
own bundle. This bot waits for a launch to settle, then rides only broad,
proven demand:

- **Entry window:** 2–10 slots after the `CreateEvent`.
- **Settled demand:** at least 1 SOL of real reserve already on the curve.
- **Creator skin, no bundle:** the creator's own buys total between 0.1
  and 1.5 SOL — some skin in the launch, but not a bundled supply — and
  the creator has not sold.
- **No single outside actor:** at least five non-creator buyers, and no
  one non-creator wallet supplied more than 80% of the buy volume.
- **Sizing:** stake is `min(0.5 SOL, 1% of real reserve)` — exactly the
  harness order cap of 100 bps of real reserve, so orders are never
  size-rejected, and at the 1 SOL reserve floor the stake still meets the
  0.01 SOL guardrail round-trip minimum. At most 5 open positions, one
  attempt per mint, never average down.

## Exits

All ratios are estimated sell value over cost, with curve and transaction
fees deducted, valued on the constant-product curve:

- take-profit, stop-loss, and a trailing stop armed after a run-up;
- a maximum hold and a stale exit when the tape goes quiet;
- an immediate exit if the creator sells.

Exit parameters were picked from a sweep over the dev window, taking the
middle of a flat region of the parameter surface rather than the single
best-scoring point, because the final window is unseen data and a peak
fitted to dev coins does not transfer.

## Determinism and safety

No clock, no environment, no randomness: decisions use only slot numbers
and curve state delivered by the harness, so the two grading executions
produce byte-identical action logs. Exposure is bounded by the stake cap
and the 5-position limit, and new entries stop if cash falls far below the
starting balance, keeping drawdown inside the 50% guardrail.

## Layout

- `main.ts` — the strategy.
- `vendor/makefun-bot.ts` — the kit's TypeScript shim, copied byte-identical.
- `LICENSE` — MIT.
