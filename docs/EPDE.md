# EPDE v1 — Binance paper engine
Runs in the same Node process as BAIE, at /epde. Default on. EPDE_ENABLED=0
disables only EPDE. BAIE keeps its Bitget source, five portfolios and existing
tables. EPDE uses its own connection and baie_epde_state / baie_epde_trades
tables in the SQLite file already selected by BAIE. It never resets BAIE.

- 10 vetted spot/USDT-perpetual candidates, validated against live exchange
  listings. Public read-only endpoints; no account or trading API.
- Uses closed 1m Binance candles (executed taker quote volume), 5m OI
  acceleration, live top-5 book snapshots and latest funding observation.
  BTC and ETH provide regime context. Directional evidence precedes the price
  trigger. A score is a heuristic, not a probability. Missing or stale
  inputs are visible and do not open positions.
- Execution is simulated from available bid or ask with slippage, fee
  assumptions, position and aggregate risk caps. Hard stop has priority,
  with trailing protection, flow-reversal exit and time limit. No auto-flip.
  No simulated matching queues, actual liquidation or guaranteed stop fill.
- Actual published funding settlements are reconciled when closing; a close
  is provisional if Binance has not returned the settlement history.
- v1 is REST-based, not tick-level. It does not implement liquidation
  streaming, diff-depth depletion tracking or a 30–90-day replay. Live
  observation is not a substitute for a validated historical sample.
- GET /api/epde exposes decisions, quotes, positions and metrics; GET
  /api/epde/trades?page=0 returns 25 closes and total count. Decisions are
  retained in memory, not bulk-archived in SQLite.

Verification: npm run build; npm test. Integration smoke uses actual public
Binance data, temp SQLite, and the same npm start entry point as Railway.

## EPDE v2
By default EPDE v2 uses Binance's routed public diff-depth stream (100 ms),
routed market streams for executed futures aggregate trades, mark/funding and
forced orders, and the market-data-only spot aggregate trades stream. Order
book entries require a REST snapshot bridged to sequential diffs; a gap
invalidates the quote until resynced. REST is used for closed candles and
round-robin OI (~50 s per symbol before delays). A REST price fallback only
manages existing stops, never triggers a v2 entry. There is no claim that
reported forced-order snapshots comprise the full liquidation tape.

A rolling per-symbol percentile model produces LONG and SHORT scores, requires
an observed pressure phase before a price trigger and classifies expansion
and forced-order reversals separately. Evaluation is every five seconds,
distinct from data ingress frequency. Cold or gapped input fails closed for
new positions; existing stops still run whenever a valid bid/ask is available.
EPDE LONG+SHORT keeps its original tables. The SHORT-only comparison starts
at 1,000 USDT and stores its own positions and fills. BAIE remains unchanged.
The existing EPDE dashboard displays scores and positions for both ledgers.

A capped one-minute sampled archive begins at deployment (maximum 32 days,
payload cap ~90 MiB, with SQLite overhead); GET /api/epde/coverage reports its
actual observed coverage. Replay command: node scripts/epde-replay.mjs FILE 30.
It refuses insufficient coverage instead of synthesizing missing fills,
funding or historical order books. Even with enough coverage, this is a
sampled replay, not tick-equivalent. Up to 90 days needs an independently
sourced longer dataset compatible with the same schema. EPDE_STREAM=0 is an
explicit rollback to the prior REST EPDE signals, not an automatic fallback.

## Adaptive decision layer (paper only)
EPDE full v2 logs entry direction, market kind and BTC/ETH context, then learns from settled net PnL in initial-risk units. It uses at most 1,000 recent settled closes and a 90-day time window. At least 30 training and 15 later validation outcomes, spanning at least five and three distinct close days respectively, are required; training closes must precede validation entries. Both day-clustered estimates must be negative under a conservative two-standard-error heuristic before reducing new risk by half. This is not a calibrated confidence interval or profitability claim. No leverage increase, no change to existing stops, no funding-pending outcomes, no synthetic history. SHORT comparator and BAIE keep their original sizing. EPDE_LEARNING=0 disables the layer. /api/epde includes learning state and per-symbol explanations. Existing pre-context trades are excluded. This is adaptive sizing, not retraining the pressure weights or a validated walk-forward replay.

## Third portfolio: Adaptive AI (online research v1)
Separate 1000 USDT ledger, independent SQLite state/trades, shared Binance streams and OI sampler, no change to existing portfolio decisions. Learns bounded linear per-action models on observed quotes every minute at 1/5/15/60 minutes, including rejected entries, with explicit fees and slippage. 1/5/15-minute labels crossing an hourly boundary are excluded rather than inventing funding; 60m is a pre-funding research target only. 5/15-minute decisions require positive prequential evidence (at least 150 labels, 50 positive-prediction observations, three days, positive decayed net return), and use half baseline risk. All positions retain existing stops and execution guards. Learning state and pending observations are saved with ledger; stale labels are dropped. No external institutional or macro feed, no champion/challenger model promotion, no claim of independent walk-forward validation, no guaranteed profitability. /api/epde?engine=ai and /api/epde/compare; disable via EPDE_AI_ENABLED=0. Comparison shows distinct start times, not equal-period attribution. Actual funding is handled by the existing paper ledger for executed trades.

## Adaptive AI ensemble upgrade
Five specialists (TREND, EXPLOSION, REVERSAL, RANGE, LIQUIDITY) use different nonlinear feature interactions, context-affinity routing and independent online linear return estimators. The selector weights eligible specialists using current affinity and exponentially weighted prequential net return from their own prior recorded forecasts. No unanimity required; WAIT when qualified expected net return is insufficient. Existing reference model continues training and its decisions are exposed in the API; no separate reference portfolio or realized PnL comparison. Prior state and pending observations remain intact; experts begin with zero samples; old observations are never assigned invented expert predictions. Same paper wallet, unchanged baseline and SHORT ledgers, same execution guards. EPDE_AI_ENSEMBLE=0 restores reference decision policy while experts continue learning. Fixed feature interactions and gate parameters are initial research choices, not validated market regime classifications; no claim of profitability or reinforcement learning.
