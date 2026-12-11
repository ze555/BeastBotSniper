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
