# Regime-Gated Selective Momentum with Completion Ride

A deterministic paper-trading bot for the make.fun pump.fun replay
(agent-fun/replay/v2), built for the
[Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
bounty on [make.fun](https://make.fun).

![bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)
![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/emasinves0-commits/pumpfree-regime-momentum/rank.svg)
![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/emasinves0-commits/pumpfree-regime-momentum/reward.svg)

## Strategy

Selective flow momentum on mature bonding curves, gated by the market-wide
regime: a curve is bought only when its recent tape shows broad, accelerating
buy flow from many distinct wallets (with a bundle guard on the largest
buyer's share), and only while aggregate flow across all mints is not in a
dead regime. Positions pyramid into strength in small adds, bank a partial
take-profit at +60%, and exit on a stop loss, a trailing stop, a time stop,
a creator sell, or a single large sell. Once a held curve's real SOL reserve
approaches graduation, the trailing and time exits disarm — the completion
ride — so the curve's own completion closes the position. The 20-coin
round-trip guardrail is insured late with tiny probe round trips on the most
liquid curve, only when the pace of completed round trips lags.

The bot is a pure function of the batch stream: no clock, no randomness, no
network, no environment reads. `main.ts` is the entrypoint, `strategy.ts`
holds the strategy, and `vendor/agentfun-bot.ts` is the kit's SDK shim.
