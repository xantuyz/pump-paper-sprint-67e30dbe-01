# pump-paper-sprint-67e30dbe-01

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/xantuyz/pump-paper-sprint-67e30dbe-01/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/xantuyz/pump-paper-sprint-67e30dbe-01/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Lentera Sprint is a selective graduation-momentum paper trader for the
pump.fun replay harness: it buys only coins with real SOL already in the
curve, broad buyer participation and buy-dominant recent flow, sizes stakes
by curve depth, lets winners run behind a wide trailing stop, and paces its
distinct-mint count against the 6-hour window so it clears the 20-coin
guardrail without churning fees.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout: it reads
`hello` and `batch` lines and answers each batch with one reply line of
orders. Grade it locally with the competition kit's
`node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`.
