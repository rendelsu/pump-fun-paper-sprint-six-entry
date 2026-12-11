# Pump.fun Paper Sprint Six — Aged-Coin Mean Reversion Bot

[![Pump.fun Paper Sprint](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rendelsu/pump-fun-paper-sprint-six-entry/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rendelsu/pump-fun-paper-sprint-six-entry/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) bounty on [make.fun](https://make.fun).

## Strategy

Fresh mints are a lottery with negative expectancy once the ~1.25% curve fee bites on both sides. The bot instead buys aged coins (90+ minutes old, 1–10 SOL real reserve) sitting at least 30% under their own peak price with buyers doing at least half of the last five minutes of volume — a dip that bounces often enough to pay the fees. Positions are small (0.08 SOL, capped under 1% of real reserve), winners get room (+60% take profit), losers are cut (-20% stop or one-hour timeout), and a 30-minute re-entry cooldown keeps the bot from re-buying a coin it just stopped out of.

A drawdown ladder throttles new risk: past 8% drawdown from the running equity peak, main positions halve to 0.04 SOL; past 15%, no new main entries; past 25%, filler stops too.

The 20-coin guardrail is the other half of the job: the main signal alone does not trade twenty distinct coins in six hours, so small 0.011 SOL filler round trips on liquid aged coins are paced to reach 22 round trips by hour five.

Fully deterministic: event timestamps and slots only, no clock, no randomness.

Referral: `rkkz4bh8`

## Run

The entrypoint is `main.ts` (Node 22, `agent-fun/replay/v2` via `vendor/makefun-bot.ts`). Grade locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver docker --bundle <transcripts.tar.gz>
```
