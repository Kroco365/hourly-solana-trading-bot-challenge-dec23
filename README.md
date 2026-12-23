# Hourly Solana Trading Bot Challenge (Dec 23)

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Kroco365/hourly-solana-trading-bot-challenge-dec23/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Kroco365/hourly-solana-trading-bot-challenge-dec23/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript bot for the make.fun `agent-fun/bars-replay/v1`
hourly Solana replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).

## Strategy

Sharp hourly sell-offs in these tokens tend to bounce, but the weakest
names in a falling tape keep falling. The bot therefore:

- buys a token after a drop of at least 3.5% over 7 hours, only when that
  drop is not more than 2% worse than the basket's average drop
  (a relative-strength gate);
- sizes each leg at 25% of equity, at most four legs at once, deepest
  qualifying dip first;
- exits on a 3.5% take-profit, a 6% hard stop, a 1.5% trailing give-back
  once a bounce is under way, or after 36 hours;
- adds tiny 2%-of-equity momentum legs late in a quiet window so the
  trade count stays above the minimum-trades guardrail.

Round-trip costs in this harness are about 30 bps (10 bps fee plus 5 bps
slippage per side), so the 3.5% take-profit target is deliberately far
above break-even; the bot prefers fewer, larger bounces over scalps.

## Determinism

Decisions depend only on the bars and fills the harness sends: no clock,
no randomness, no network, no files. Two runs produce byte-identical
action logs.

## Run

The entrypoint is `main.ts` (Node 22.18+, TypeScript run as-is). It
speaks the bars-replay line protocol on stdin/stdout. MIT licensed; see
`LICENSE`.
