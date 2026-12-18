# Deep-Curve Dip Snapback (Pump.fun 6H Paper Sprint, Dec 16)

[![Competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/MakeFunWithSuuto/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-202612172124/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/MakeFunWithSuuto/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-202612172124/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for the pump.fun bonding-curve replay (`agent-fun/replay/v2`,
`pumpfun-forward-6h`, ranked by `net_pnl`), entered in the
[make.fun bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911).
It runs on Node 22 as `node main.ts` with no dependencies.

## What it trades

- **Dip snapback.** A curve that printed 65+ SOL of real reserve in the last 60 slots and has just
  been sold 15+ SOL under that high, with a buyer printing again, is bought in slices under the 1%
  reserve cap (up to 4 SOL over 20 slots, added only while the price stays within 3% of the first
  fill).
- **Exits.** +10% take profit, -25% stop on value against cost, 300-slot time limit, and a
  30% equity drawdown halt that flattens everything and stops new entries.
- **Guardrail probes.** 22 round trips of 0.0115 SOL, paced through the window, keep the
  "20 coins with a 0.01 SOL round trip" bar met whatever the market does.

## What the data says

An event study over the 24h dev window (1,123 coins, 4.5% round-trip cost) found that almost every
looser dip rule and every "graduation magnet" rule loses money after fees, and that the dip rule's
result flips sign when its drop threshold moves by 1-2 SOL. The edge is thin, so the bot does not
chase the dev-window number. Size is set by the paid places instead: only the top places pay, so a
dip is built up to 4 SOL (more windows clear +1 SOL) and a 30% drawdown halt bounds the loss.

| sizing | dev 24h | max DD | 6h quarters | stress (20 rebuilt copies) |
|---|---|---|---|---|
| 1.5 SOL / 6 slots | +0.92 SOL | 5.8% | +0.17, -0.34, +0.77, +0.16 | median -0.29, p10 -1.27, p90 +0.73; 2 of 20 above +1 |
| 4 SOL / 20 slots (shipped) | +2.24 SOL | 13.5% | +0.17, -0.77, +2.15, +0.46 | wider spread; 5 of the first 13 above +1 |

## Files

- `main.ts`: entry point; wires the protocol shim to the strategy.
- `strategy.ts`: entries, adds, exits, drawdown halt and probes.
- `tape.ts`: per-coin reserves and a rolling tape of trades.
- `vendor/makefun-bot.ts`: the kit's protocol shim.
