# Theta Harbor Options — strategy notes

## Objective

Rank is annualized MPPM(gamma=10) over five NYSE daily splits, approximately
`252 * (mean daily return - 5 * daily variance)`, and paid places require
beating cash par (MPPM > 0). Variance is punished five times harder than mean
is rewarded, so position size is the main decision: a book that swings 1% a
day needs more than 0.5% a day of mean return just to break even on the
variance penalty. This bot targets a few tenths of a percent of daily mark
volatility and a worst case near 2.5% of equity if every condor maxes out.

## Book

Iron condors (short put spread + short call spread), all single-leg
`asset_class: "option"` orders, tagged `mf1.<commit8>.<n>`:

- Deribit BTC/ETH USDC options, near expiry (settles Jan 1) in small size and
  the following Friday (Jan 8) as the main tranche; a smaller add-on after
  the near expiry settles. Short strikes roughly 4-6% out of the money
  (put side farther, reflecting skew), wings about 2-4% beyond.
- SPY (3 contracts) and QQQ (1) US listed options expiring the Friday after
  the deadline, short strikes 3% out of the money, $6 wings. At least one US
  listed fill also puts the scoring window on the NYSE 252-day grid.

No stock/crypto/forex/prediction orders ever (options-only gate), apart from
the far-below-touch bind order that never fills.

## Execution

Positions mark at the closing touch, so crossing a spread costs the whole
spread plus fees. Deribit legs start as limit orders at the mid (public
Deribit book), concede halfway to the touch after 40 minutes, and go market
after 100 minutes. Legs are only planned when spreads are tight (shorts
<=6% of mid, wings <=9%) and touch credit is at least 16% of wing width.
US legs go market in the regular session; the venue refuses contracts quoted
wider than 10% of mid, which bounds the damage from trading without OPRA
quotes. Spot for strike selection comes from a public chart feed.

## Risk exits

- Close a condor when spot breaches a short strike by more than 1.5%.
- Take profit on a Deribit condor buyable back under 35% of entry credit.
- Flatten everything on a 1.2% equity drawdown from the $100k start.
- No new risk after the Jan 4 21:30Z deadline; close leftovers after the
  race so the account ends flat. Holding through the deadline (rather than
  crossing spreads to close) is deliberate: the final mark is already the
  liquidation touch.

## Sandbox

`main.ts` only validates and copies `PREDICTED.json` to `/output`. The live
bot (`node/bot.mjs`) runs on the entrant's machine with `CT_API_KEY` and
`RACE_COMMIT8` in the environment; no secrets are in this repository.
