# BAIE V1 — paper research only

This branch replaces the legacy universal entry-veto chain with an experimental symbol-local regime router (trend, expansion, squeeze, range reversal, or defense), verified-data gates and modeled trading costs. Binance futures market stream routing is updated. Adaptive stops are selected at entry; hard-stop handling is prioritized in management. Existing partial targets and most exit logic are retained; this is not a complete portfolio rewrite or a calibrated expected-value model.

## Observed archive screening — 2026-12-09 UTC
78 complete closed records extracted from the first 1 MB of the running paper API response, entries 16:19:25–23:06:28 UTC. Original PnL is retained for matched entry direction; no new fills or exits simulated.
- baseline: 78, 21 wins, net -27.53218249 USD, PF 0.6454
- retained: 20, 4 wins, net -13.03569069 USD, PF 0.3707
- rejected: 58, net -14.49649180 USD
- Trend: 6, -1.82826818; Expansion: 9, -7.37537732; Range reversal: 2, +0.54292950; Squeeze: 3, -4.37497469.
This is a negative exploratory result, not an out-of-sample or independent backtest. Missing entries, variable exits, sizing, costs and event-level data prevent full historical evaluation. Direct Binance futures kline requests returned HTTP 451 in the research environment.
The branch must remain separate from production until independent replay with actual time-ordered trades/book, realistic fills, fees and funding, multiple market regimes, and comparison against baseline. Do not optimize against this tiny archive or promote based on reduced number of trades. Unit fixtures are synthetic for logic tests only, not evidence of profitability.
