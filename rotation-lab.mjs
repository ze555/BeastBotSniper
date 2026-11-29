// rotation-lab.mjs — RESEARCH / PAPER ONLY. Places no order on any venue.
//
// A different question from explosion-lab.mjs, which tried to forecast
// direction and failed: 29 state buckets over 2.46M bars and three independent
// 30-day periods were negative in every period, the contrarian buckets least
// badly but still clearly negative.
//
// So this file forecasts nothing. It applies a RULE that mechanically buys what
// has fallen and sells what has risen, and measures what the rule earns:
//
//   - band rebalancing: hold a target weight in the coin, trade back to it
//     whenever the actual weight drifts past a band. Price down -> weight down
//     -> buy. Price up -> weight up -> sell. No opinion is required.
//   - grid accumulation: buy a fixed stake each time price falls a step below
//     the last fill, sell a slice each time it rises a step above.
//
// What this earns is volatility harvesting, which is a mathematical property of
// a mean-reverting path, not a predictive edge. It is paid for with trend risk:
// in a sustained decline the rule keeps buying something that keeps falling, and
// in a strong rally it sells too early and trails simple holding. So the only
// honest benchmarks are buy-and-hold and staying in cash, and both are reported
// beside every result, per period, never pooled into one flattering average.
//
// Spot only, no leverage, so there is no liquidation path at all. Fees are
// charged on every trade. Decisions use a bar's close and execute at the NEXT
// bar's open, so no fill ever uses a price the decision could not have seen.

import http from 'node:http';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import {
  fetchDay, archiveDates, DEFAULT_HISTORY_SYMBOLS, parseKlineCsv, unzipEntries,
} from './explosion-lab.mjs';

const MINUTE = 60000;
const START_USD = Number(process.env.ROT_START_USD || 1000);
const FEE = Number(process.env.ROT_FEE || 0.001);        // 10 bps per trade, spot taker
const TARGET_W = Number(process.env.ROT_TARGET_W || 0.5);
const BAND = Number(process.env.ROT_BAND || 0.05);       // drift in weight, not price
const GRID_STEP = Number(process.env.ROT_GRID_STEP || 0.03);
const GRID_SLICE = Number(process.env.ROT_GRID_SLICE || 0.1);
const MIN_TRADE_USD = Number(process.env.ROT_MIN_TRADE || 5);

const valid = x => Number.isFinite(x);
const r4 = x => (valid(x) ? Number(x.toFixed(4)) : null);
const r2 = x => (valid(x) ? Number(x.toFixed(2)) : null);

// ---------------------------------------------------------------------------
// Band rebalancing
// ---------------------------------------------------------------------------
export function runRebalance(bars, {
  startUsd = START_USD, fee = FEE, targetW = TARGET_W, band = BAND,
  minTradeUsd = MIN_TRADE_USD,
} = {}) {
  if (!bars || bars.length < 2) return null;
  const p0 = bars[0].open;
  if (!(p0 > 0)) return null;

  let usd = startUsd * (1 - targetW);
  let coin = (startUsd * targetW) / p0;
  let fees = startUsd * targetW * fee;
  usd -= 0;                                   // entry fee taken from the coin leg
  coin -= (startUsd * targetW * fee) / p0;
  let trades = 1, turnover = startUsd * targetW;

  const equityAt = price => usd + coin * price;
  let peak = equityAt(p0), maxDd = 0;
  const curve = [];

  for (let i = 0; i < bars.length - 1; i++) {
    const close = bars[i].close;
    const next = bars[i + 1].open;
    if (!(close > 0) || !(next > 0)) continue;

    const eq = equityAt(close);
    peak = Math.max(peak, eq);
    if (peak > 0) maxDd = Math.max(maxDd, (peak - eq) / peak);
    if (i % 60 === 0) curve.push({ t: bars[i].time, eq: r2(eq) });

    const w = (coin * close) / eq;
    if (!valid(w)) continue;
    if (Math.abs(w - targetW) <= band) continue;

    // Execute at the next open, never at the close that triggered the decision.
    const eqNext = usd + coin * next;
    const wantCoinUsd = eqNext * targetW;
    const haveCoinUsd = coin * next;
    const delta = wantCoinUsd - haveCoinUsd;          // >0 buy, <0 sell
    const size = Math.abs(delta);
    if (size < minTradeUsd) continue;
    if (delta > 0 && usd < size) continue;

    if (delta > 0) {
      const bought = (size * (1 - fee)) / next;
      coin += bought; usd -= size;
    } else {
      const sold = size / next;
      if (sold > coin) continue;
      coin -= sold; usd += size * (1 - fee);
    }
    fees += size * fee;
    turnover += size;
    trades++;
  }

  const last = bars.at(-1).close;
  const finalEq = equityAt(last);
  const hold = startUsd * (1 - fee) * (last / p0);
  return {
    finalUsd: r2(finalEq),
    returnPct: r4((finalEq / startUsd - 1) * 100),
    holdUsd: r2(hold),
    holdReturnPct: r4((hold / startUsd - 1) * 100),
    // Percentage POINTS, not a ratio. A ratio against a hold that went to near
    // zero explodes: a book that lost 98% once reported "+21552% vs hold",
    // which is arithmetically true and completely misleading.
    vsHoldPct: r4((finalEq / startUsd - 1) * 100 - (hold / startUsd - 1) * 100),
    cashUsd: r2(startUsd),
    maxDrawdownPct: r4(maxDd * 100),
    trades, feesPaid: r2(fees), turnoverUsd: r2(turnover),
    coinEnd: r4(coin), usdEnd: r2(usd),
    priceChangePct: r4((last / p0 - 1) * 100),
    curve: curve.slice(-400),
  };
}

// ---------------------------------------------------------------------------
// Grid accumulation
// ---------------------------------------------------------------------------
export function runGrid(bars, {
  startUsd = START_USD, fee = FEE, step = GRID_STEP, slice = GRID_SLICE,
  minTradeUsd = MIN_TRADE_USD,
} = {}) {
  if (!bars || bars.length < 2) return null;
  const p0 = bars[0].open;
  if (!(p0 > 0)) return null;

  const stake = startUsd * slice;
  let usd = startUsd, coin = 0, fees = 0, trades = 0, turnover = 0;
  let anchor = p0;                                   // last fill reference

  const equityAt = price => usd + coin * price;
  let peak = startUsd, maxDd = 0;
  const curve = [];

  for (let i = 0; i < bars.length - 1; i++) {
    const close = bars[i].close;
    const next = bars[i + 1].open;
    if (!(close > 0) || !(next > 0)) continue;

    const eq = equityAt(close);
    peak = Math.max(peak, eq);
    if (peak > 0) maxDd = Math.max(maxDd, (peak - eq) / peak);
    if (i % 60 === 0) curve.push({ t: bars[i].time, eq: r2(eq) });

    const drop = close / anchor - 1;
    if (drop <= -step && usd >= Math.max(minTradeUsd, stake)) {
      const size = Math.min(stake, usd);
      coin += (size * (1 - fee)) / next;
      usd -= size; fees += size * fee; turnover += size; trades++;
      anchor = next;
      continue;
    }
    if (drop >= step && coin > 0) {
      const sellCoin = coin * slice;
      const size = sellCoin * next;
      if (size >= minTradeUsd) {
        coin -= sellCoin; usd += size * (1 - fee);
        fees += size * fee; turnover += size; trades++;
        anchor = next;
      }
    }
  }

  const last = bars.at(-1).close;
  const finalEq = equityAt(last);
  const hold = startUsd * (1 - fee) * (last / p0);
  return {
    finalUsd: r2(finalEq),
    returnPct: r4((finalEq / startUsd - 1) * 100),
    holdUsd: r2(hold),
    holdReturnPct: r4((hold / startUsd - 1) * 100),
    vsHoldPct: r4((finalEq / startUsd - 1) * 100 - (hold / startUsd - 1) * 100),
    maxDrawdownPct: r4(maxDd * 100),
    trades, feesPaid: r2(fees), turnoverUsd: r2(turnover),
    coinEnd: r4(coin), usdEnd: r2(usd),
    priceChangePct: r4((last / p0 - 1) * 100),
    curve: curve.slice(-400),
  };
}

// ---------------------------------------------------------------------------
export async function backtest({
  days = Number(process.env.ROT_DAYS || 90),
  symbols = (process.env.ROT_SYMBOLS || '').trim()
    ? process.env.ROT_SYMBOLS.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    : DEFAULT_HISTORY_SYMBOLS,
  split = Number(process.env.ROT_SPLIT || 3),
  log = (...a) => console.log(...a),
  fetcher = fetch,
} = {}) {
  const dates = archiveDates(days);
  log(`ROT_BACKTEST start days=${days} symbols=${symbols.length} split=${split} fee=${FEE} targetW=${TARGET_W} band=${BAND}`);
  const perSymbol = {};
  let files = 0, missing = 0, failed = 0;

  for (const symbol of symbols) {
    let bars = [];
    for (const date of dates) {
      try {
        const day = await fetchDay(symbol, date, { fetcher });
        if (!day) { missing++; continue; }
        files++; bars = bars.concat(day);
      } catch (e) { failed++; log(`ROT warn ${symbol} ${date}: ${e.message}`); }
    }
    if (bars.length < 1000) continue;
    bars.sort((a, b) => a.time - b.time);
    bars = bars.filter((b, k) => k === 0 || b.time !== bars[k - 1].time);

    // Each period is scored on its own bars, starting fresh from the same
    // 1000 dollars, so a good first month cannot carry a bad third one.
    const t0 = bars[0].time, t1 = bars.at(-1).time, span = (t1 - t0) / split;
    const periods = [];
    for (let k = 0; k < split; k++) {
      const slice = bars.filter(b =>
        b.time >= t0 + k * span && (k === split - 1 ? true : b.time < t0 + (k + 1) * span));
      periods.push({
        bars: slice.length,
        rebalance: runRebalance(slice),
        grid: runGrid(slice),
      });
    }
    perSymbol[symbol] = {
      bars: bars.length,
      whole: { rebalance: runRebalance(bars), grid: runGrid(bars) },
      periods: periods.map(p => ({
        bars: p.bars,
        priceChangePct: p.rebalance ? p.rebalance.priceChangePct : null,
        rebalanceReturnPct: p.rebalance ? p.rebalance.returnPct : null,
        rebalanceVsHoldPct: p.rebalance ? p.rebalance.vsHoldPct : null,
        gridReturnPct: p.grid ? p.grid.returnPct : null,
        gridVsHoldPct: p.grid ? p.grid.vsHoldPct : null,
        holdReturnPct: p.rebalance ? p.rebalance.holdReturnPct : null,
      })),
    };
    const w = perSymbol[symbol].whole.rebalance;
    log(`ROT ${symbol} bars=${bars.length} price=${w.priceChangePct}% rebal=${w.returnPct}% hold=${w.holdReturnPct}% vsHold=${w.vsHoldPct}% trades=${w.trades} fees=${w.feesPaid}`);
  }

  // Aggregate honestly: how often does the rule beat holding, and beat cash?
  const names = Object.keys(perSymbol);
  const summary = {};
  for (const strat of ['rebalance', 'grid']) {
    const rets = names.map(s => perSymbol[s].whole[strat]?.returnPct).filter(valid);
    const vsHold = names.map(s => perSymbol[s].whole[strat]?.vsHoldPct).filter(valid);
    const dd = names.map(s => perSymbol[s].whole[strat]?.maxDrawdownPct).filter(valid);
    const holds = names.map(s => perSymbol[s].whole[strat]?.holdReturnPct).filter(valid);
    const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
    const med = a => {
      if (!a.length) return null;
      const b = [...a].sort((x, y) => x - y);
      return b.length % 2 ? b[(b.length - 1) / 2] : (b[b.length / 2 - 1] + b[b.length / 2]) / 2;
    };
    // Stability across periods: beat holding in EVERY period, not on average.
    const stable = names.filter(s =>
      perSymbol[s].periods.every(p => valid(p[strat + 'VsHoldPct']) && p[strat + 'VsHoldPct'] > 0));
    const profitableEveryPeriod = names.filter(s =>
      perSymbol[s].periods.every(p => valid(p[strat + 'ReturnPct']) && p[strat + 'ReturnPct'] > 0));
    summary[strat] = {
      symbols: rets.length,
      meanReturnPct: r4(mean(rets)), medianReturnPct: r4(med(rets)),
      meanHoldReturnPct: r4(mean(holds)),
      medianVsHoldPoints: r4(med(vsHold)), meanVsHoldPoints: r4(mean(vsHold)),
      beatHoldCount: vsHold.filter(x => x > 0).length,
      positiveCount: rets.filter(x => x > 0).length,
      meanMaxDrawdownPct: r4(mean(dd)),
      beatHoldEveryPeriod: stable,
      positiveEveryPeriod: profitableEveryPeriod,
    };
  }
  log('ROT_BACKTEST summary ' + JSON.stringify(summary));
  log('ROT_BACKTEST files ' + JSON.stringify({ files, missing, failed, symbols: names.length }));
  return { perSymbol, summary, files, missing, failed, days, split };
}

// ---------------------------------------------------------------------------
// Live paper book. One rule, one symbol set, no orders anywhere.
// ---------------------------------------------------------------------------
export class PaperBook {
  constructor({ startUsd = START_USD, symbols = [], fee = FEE, targetW = TARGET_W, band = BAND } = {}) {
    this.fee = fee; this.targetW = targetW; this.band = band;
    this.startUsd = startUsd;
    this.perSymbol = new Map();
    const each = symbols.length ? startUsd / symbols.length : startUsd;
    for (const s of symbols) {
      this.perSymbol.set(s, {
        usd: each, coin: 0, entry: null, last: null, trades: 0, fees: 0, turnover: 0, pending: null,
      });
    }
    this.log = [];
  }

  // Decide on a closed bar, execute on the next tick for that symbol, so no
  // fill uses a price the decision could not have seen.
  onBar(symbol, bar) {
    const b = this.perSymbol.get(symbol);
    if (!b || !(bar.close > 0)) return;
    b.last = bar.close;
    if (b.entry === null) b.entry = bar.close;

    if (b.pending !== null) {
      this.execute(symbol, b, bar.open > 0 ? bar.open : bar.close);
      b.pending = null;
    }
    const eq = b.usd + b.coin * bar.close;
    if (!(eq > 0)) return;
    const w = (b.coin * bar.close) / eq;
    if (b.coin === 0 && b.usd > 0) { b.pending = 'init'; return; }
    if (Math.abs(w - this.targetW) > this.band) b.pending = w > this.targetW ? 'sell' : 'buy';
  }

  execute(symbol, b, price) {
    const eq = b.usd + b.coin * price;
    const want = eq * this.targetW;
    const have = b.coin * price;
    const delta = want - have;
    const size = Math.abs(delta);
    if (size < MIN_TRADE_USD) return;
    if (delta > 0) {
      const spend = Math.min(size, b.usd);
      if (spend < MIN_TRADE_USD) return;
      b.coin += (spend * (1 - this.fee)) / price;
      b.usd -= spend; b.fees += spend * this.fee; b.turnover += spend; b.trades++;
      this.note(symbol, 'BUY', spend, price);
    } else {
      const sellCoin = Math.min(size / price, b.coin);
      const proceeds = sellCoin * price;
      if (proceeds < MIN_TRADE_USD) return;
      b.coin -= sellCoin; b.usd += proceeds * (1 - this.fee);
      b.fees += proceeds * this.fee; b.turnover += proceeds; b.trades++;
      this.note(symbol, 'SELL', proceeds, price);
    }
  }

  note(symbol, side, usd, price) {
    this.log.push({ at: new Date().toISOString(), symbol, side, usd: r2(usd), price: r4(price) });
    if (this.log.length > 200) this.log.shift();
  }

  stats() {
    const rows = [];
    let equity = 0, fees = 0, trades = 0, turnover = 0;
    for (const [symbol, b] of this.perSymbol) {
      const price = b.last || 0;
      const eq = b.usd + b.coin * price;
      equity += eq; fees += b.fees; trades += b.trades; turnover += b.turnover;
      rows.push({
        symbol, equityUsd: r2(eq), usd: r2(b.usd), coin: r4(b.coin), price: r4(price),
        weight: price > 0 && eq > 0 ? r4((b.coin * price) / eq) : null,
        holdUsd: b.entry && price ? r2((this.startUsd / this.perSymbol.size) * (price / b.entry)) : null,
        trades: b.trades, fees: r2(b.fees),
      });
    }
    rows.sort((a, b) => (b.equityUsd ?? 0) - (a.equityUsd ?? 0));
    const holdTotal = rows.reduce((s, r) => s + (r.holdUsd ?? 0), 0);
    return {
      engine: 'ROTATION-LAB-v0.1-paper',
      mode: 'PAPER_ONLY_NO_ORDERS',
      rule: `band rebalancing to ${Math.round(TARGET_W * 100)}% coin, rebalanced when weight drifts past ${Math.round(BAND * 100)} points; spot, no leverage, no forecast`,
      startUsd: this.startUsd,
      equityUsd: r2(equity),
      returnPct: r4((equity / this.startUsd - 1) * 100),
      holdUsd: r2(holdTotal),
      vsHoldPct: holdTotal > 0
        ? r4((equity / this.startUsd - 1) * 100 - (holdTotal / this.startUsd - 1) * 100)
        : null,
      feesPaid: r2(fees), trades, turnoverUsd: r2(turnover),
      fee: this.fee, targetW: this.targetW, band: this.band,
      positions: rows,
      recent: this.log.slice(-25).reverse(),
    };
  }
}

// ---------------------------------------------------------------------------
export function selfTest() {
  const mk = prices => prices.map((p, i) => ({
    time: 1700000000000 + i * MINUTE, open: p, high: p * 1.001, low: p * 0.999,
    close: p, quoteVolume: 1000, takerBuyQuote: 600,
  }));

  // A flat path must not invent money: with no drift the rule can only lose
  // fees, never gain.
  const flat = runRebalance(mk(Array.from({ length: 500 }, () => 100)));
  assert(flat.finalUsd <= START_USD, 'a flat path cannot produce a profit');
  assert(flat.trades >= 1);

  // A pure uptrend must UNDERPERFORM holding: the rule keeps selling into it.
  const up = runRebalance(mk(Array.from({ length: 600 }, (_, i) => 100 * (1 + i * 0.002))));
  assert(up.vsHoldPct < 0, 'rebalancing must trail holding in a straight rally');
  assert(up.returnPct > 0, 'but it should still be up in dollars');

  // A pure downtrend must BEAT holding, because half the book sat in cash.
  const down = runRebalance(mk(Array.from({ length: 600 }, (_, i) => 100 * (1 - i * 0.001))));
  assert(down.vsHoldPct > 0, 'rebalancing must beat holding in a decline');
  assert(down.returnPct < 0, 'it is still a loss: buying a falling asset loses money');

  // An oscillating path is where harvesting actually pays, and it must beat
  // holding once the swings are wide enough to clear the fees.
  const osc = runRebalance(mk(Array.from({ length: 2000 }, (_, i) => 100 * (1 + 0.25 * Math.sin(i / 40)))));
  assert(osc.vsHoldPct > 0, 'a ranging path must beat holding');

  // A collapse must never be dressed up as a win. When holding goes to near
  // zero, a RATIO against it explodes; the figure must stay in percentage
  // points so a book that lost almost everything reads as a loss.
  const crash = runRebalance(mk(Array.from({ length: 1200 }, (_, i) => 100 * Math.max(0.0001, 1 - i * 0.00083))));
  assert(crash.returnPct < -80, 'a 99% collapse must show as a deep loss');
  assert(crash.vsHoldPct > 0 && crash.vsHoldPct < 100,
    'vsHold must be a bounded points difference, not an exploding ratio: got ' + crash.vsHoldPct);

  // Fees must be charged, and must scale with turnover.
  assert(osc.feesPaid > 0 && osc.turnoverUsd > 0);
  const pricey = runRebalance(mk(Array.from({ length: 2000 }, (_, i) => 100 * (1 + 0.25 * Math.sin(i / 40)))), { fee: 0.01 });
  assert(pricey.finalUsd < osc.finalUsd, 'higher fees must reduce the result');

  // Causality: a final bar that spikes must not be tradable, because execution
  // happens at the NEXT open and there is none.
  const spike = mk([...Array.from({ length: 100 }, () => 100), 1000]);
  const spiked = runRebalance(spike);
  assert(spiked.coinEnd > 0, 'the position is still held');
  assert(spiked.trades < 3, 'the unreachable final bar must not trigger a fill');

  // Grid: a decline must leave coin accumulated and cash spent.
  const g = runGrid(mk(Array.from({ length: 800 }, (_, i) => 100 * (1 - i * 0.0008))));
  assert(g.coinEnd > 0 && g.usdEnd < START_USD, 'the grid must accumulate on the way down');
  assert(g.returnPct < 0, 'and still be a loss, because the asset fell');

  // No leverage anywhere: cash can never go negative and coin can never be short.
  for (const res of [flat, up, down, osc, g]) {
    assert(res.usdEnd >= -1e-6, 'cash must never go negative');
    assert(res.coinEnd >= -1e-6, 'the book must never go short');
  }

  // Live paper book: no order path, and weights converge toward the target.
  const book = new PaperBook({ startUsd: 1000, symbols: ['AAAUSDT', 'BBBUSDT'] });
  for (let i = 0; i < 300; i++) {
    const p = 100 * (1 + 0.2 * Math.sin(i / 25));
    book.onBar('AAAUSDT', { time: 1700000000000 + i * MINUTE, open: p, high: p, low: p, close: p });
  }
  const st = book.stats();
  assert.equal(st.mode, 'PAPER_ONLY_NO_ORDERS');
  assert(st.trades > 0, 'the paper book must have rebalanced');
  const a = st.positions.find(r => r.symbol === 'AAAUSDT');
  assert(Math.abs(a.weight - TARGET_W) <= BAND + 0.02, 'weight must sit near the target');
  assert(st.positions.find(r => r.symbol === 'BBBUSDT').trades === 0, 'an unfed symbol must not trade');

  console.log('ROTATION-LAB self-test PASS: no free money on a flat path, trails a rally, beats a decline, harvests a range, fees charged and scaled, next-open causality, grid accumulates, no leverage or shorting, a collapse reads as a loss, paper book has no order path');
}

// ---------------------------------------------------------------------------
export const DASHBOARD = `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rotation Lab</title>
<style>
:root{--bg:#0b0e13;--card:#141922;--line:#222a37;--ink:#e7ecf3;--dim:#8b97a8;
--ok:#3fb950;--warn:#d29922;--bad:#f85149;--acc:#58a6ff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);
font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:14px}
h1{font-size:17px;margin:0 0 2px}
.sub{color:var(--dim);font-size:12px;margin-bottom:14px}
.pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:600}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:9px;margin-bottom:6px}
.card{background:var(--card);border:1px solid var(--line);border-radius:11px;padding:11px 13px}
.k{color:var(--dim);font-size:11px;margin-bottom:3px}
.v{font-size:21px;font-weight:650;font-variant-numeric:tabular-nums}
h2{font-size:13px;color:var(--dim);margin:18px 0 8px;font-weight:600}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{padding:7px 8px;text-align:right;border-bottom:1px solid var(--line);
font-variant-numeric:tabular-nums;white-space:nowrap}
th{color:var(--dim);font-weight:600;font-size:11px}
td.b{text-align:left;font-family:ui-monospace,Menlo,monospace;font-size:11.5px}
.note{background:var(--card);border:1px solid var(--line);border-left:3px solid var(--warn);
border-radius:9px;padding:10px 13px;color:var(--dim);font-size:12.5px;margin-top:16px}
.wrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
</style></head><body>
<h1>Rotation Lab</h1>
<div class="sub" id="sub">...</div>
<div class="grid" id="tiles"></div>
<div id="bt"></div>
<h2>المراكز الورقية</h2>
<div class="wrap"><table><thead><tr><th class="b">الرمز</th><th>قيمة $</th><th>لو احتفظت $</th>
<th>الوزن</th><th>نقد $</th><th>صفقات</th><th>رسوم $</th></tr></thead><tbody id="pos"></tbody></table></div>
<div id="trades"></div>
<div class="note" id="rule"></div>
<script>
const f=(x,d=2)=>x===null||x===undefined?'—':Number(x).toFixed(d);
const col=x=>x===null||x===undefined?'var(--dim)':(x>0?'var(--ok)':x<0?'var(--bad)':'var(--dim)');
function paint(s){
  document.getElementById('sub').innerHTML=
    '<span class="pill" style="background:#10202c;color:var(--acc)">'+(s.mode||'')+'</span> '
    +(s.engine||'')+' · رصيد البداية $'+(s.startUsd||0);
  const t=[['القيمة الحالية','$'+f(s.equityUsd)],['العائد %',f(s.returnPct,2)],
    ['لو احتفظت $',f(s.holdUsd)],['مقابل الاحتفاظ (نقاط)',f(s.vsHoldPct,2)],
    ['صفقات',s.trades||0],['رسوم مدفوعة $',f(s.feesPaid)]];
  document.getElementById('tiles').innerHTML=t.map(([k,v],i)=>
    '<div class="card"><div class="k">'+k+'</div><div class="v" style="color:'+
    ((i===1||i===3)?col(i===1?s.returnPct:s.vsHoldPct):'var(--ink)')+'">'+v+'</div></div>').join('');
  document.getElementById('pos').innerHTML=(s.positions||[]).map(p=>
    '<tr><td class="b">'+p.symbol+'</td><td>'+f(p.equityUsd)+'</td><td>'+f(p.holdUsd)
    +'</td><td>'+f(p.weight,3)+'</td><td>'+f(p.usd)+'</td><td>'+p.trades+'</td><td>'+f(p.fees)+'</td></tr>').join('')
    ||'<tr><td colspan="7" style="color:var(--dim);text-align:center">ينتظر أول شمعة</td></tr>';
  const r=s.recent||[];
  document.getElementById('trades').innerHTML=r.length?
    '<h2>آخر الصفقات الورقية</h2><div class="wrap"><table><thead><tr><th class="b">الوقت</th><th class="b">الرمز</th><th>الجهة</th><th>$</th><th>السعر</th></tr></thead><tbody>'
    +r.map(x=>'<tr><td class="b">'+(x.at||'').slice(11,19)+'</td><td class="b">'+x.symbol
    +'</td><td style="color:'+(x.side==='BUY'?'var(--ok)':'var(--bad)')+'">'+x.side+'</td><td>'+f(x.usd)
    +'</td><td>'+f(x.price,4)+'</td></tr>').join('')+'</tbody></table></div>':'';
  const b=s.backtest;
  if(b&&b.summary){
    let h='<h2>الاختبار التاريخي — '+b.days+' يوم، '+b.split+' فترات، كل فترة تبدأ من $'+(s.startUsd||1000)+'</h2>';
    for(const [name,v] of Object.entries(b.summary)){
      h+='<div class="card" style="margin-bottom:9px"><b>'+(name==='rebalance'?'إعادة التوازن':'الشبكة')+'</b>'
        +'<div style="font-size:12.5px;color:var(--dim);margin-top:6px">'
        +'عائد وسيط <b style="color:'+col(v.medianReturnPct)+'">'+f(v.medianReturnPct,2)+'%</b> · '
        +'الاحتفاظ وسيط <b>'+f(v.meanHoldReturnPct,2)+'%</b> · '
        +'مقابل الاحتفاظ وسيط <b style="color:'+col(v.medianVsHoldPoints)+'">'+f(v.medianVsHoldPoints,2)+'%</b><br>'
        +'تفوّق على الاحتفاظ في <b>'+v.beatHoldCount+'/'+v.symbols+'</b> رمز · '
        +'رابح في <b>'+v.positiveCount+'/'+v.symbols+'</b> رمز · '
        +'أقصى تراجع وسيط <b style="color:var(--bad)">'+f(v.meanMaxDrawdownPct,1)+'%</b><br>'
        +'<span style="color:var(--ink)">تفوّق في <b>كل</b> الفترات: '
        +'<b style="color:'+(v.beatHoldEveryPeriod.length?'var(--ok)':'var(--bad)')+'">'
        +(v.beatHoldEveryPeriod.length?v.beatHoldEveryPeriod.join(', '):'لا أحد')+'</b> · '
        +'رابح في كل الفترات: <b style="color:'+(v.positiveEveryPeriod.length?'var(--ok)':'var(--bad)')+'">'
        +(v.positiveEveryPeriod.length?v.positiveEveryPeriod.join(', '):'لا أحد')+'</b></span>'
        +'</div></div>';
    }
    document.getElementById('bt').innerHTML=h;
  }
  document.getElementById('rule').textContent=(s.rule||'')
    +' · رسوم '+((s.fee||0)*10000).toFixed(0)+' نقطة أساس لكل صفقة، محسوبة في كل نتيجة'
    +' · القرار على إغلاق الشمعة والتنفيذ على افتتاح التالية'
    +' · بحث ورقي فقط: لا يوجد في هذا الملف أي مسار لإرسال أمر حقيقي.';
}
async function tick(){
  try{const r=await fetch('/api',{cache:'no-store'});paint(await r.json());}
  catch(e){document.getElementById('sub').textContent='تعذّر الوصول للبيانات';}
}
tick();setInterval(tick,15000);
</script></body></html>`;

// ---------------------------------------------------------------------------
async function live() {
  const { default: WebSocket } = await import('ws');
  const symbols = (process.env.ROT_SYMBOLS || '').trim()
    ? process.env.ROT_SYMBOLS.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    : DEFAULT_HISTORY_SYMBOLS;
  const book = new PaperBook({ startUsd: START_USD, symbols });
  let lastMessage = 0, errors = 0, backtest_ = null;

  const snapshot = () => ({
    ...book.stats(),
    backtest: backtest_,
    market: {
      symbols: symbols.length,
      lastMessageAt: lastMessage ? new Date(lastMessage).toISOString() : null,
      feedFresh: Date.now() - lastMessage < 120000,
      errors,
    },
  });

  const server = http.createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    res.setHeader('Cache-Control', 'no-store');
    if (path === '/api' || path === '/api/rotation') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(snapshot()));
    }
    if (path === '/healthz') {
      res.setHeader('Content-Type', 'text/plain');
      return res.end('ok');
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(DASHBOARD);
  });
  server.listen(Number(process.env.PORT || 8080), '0.0.0.0',
    () => console.log('ROT_BOOT ROTATION LAB - PAPER ONLY - listening'));

  if (process.env.ROT_DAYS !== '0') {
    try {
      const r = await backtest({ symbols });
      backtest_ = { days: r.days, split: r.split, summary: r.summary, files: r.files };
    } catch (e) { console.error('ROT_BACKTEST failed:', e.message); }
  }

  function connect(group) {
    const url = 'wss://fstream.binance.com/market/stream?streams='
      + group.map(s => s.toLowerCase() + '@kline_1m').join('/');
    const ws = new WebSocket(url);
    let alive = Date.now();
    const watchdog = setInterval(() => { if (Date.now() - alive > 120000) ws.terminate(); }, 30000);
    ws.on('open', () => console.log('ROT WS connected', group.length));
    ws.on('message', buf => {
      try {
        alive = Date.now();
        const payload = JSON.parse(buf.toString());
        const event = payload?.data ?? payload;
        const k = event?.k;
        if (!k || !Number.isFinite(Number(event.E))) return;
        lastMessage = Date.now();
        if (!k.x) return;
        book.onBar(k.s, {
          time: Number(k.t), open: Number(k.o), high: Number(k.h),
          low: Number(k.l), close: Number(k.c),
        });
      } catch { errors++; }
    });
    ws.on('error', e => { errors++; console.error('ROT WS error', e.message); });
    ws.on('close', () => { clearInterval(watchdog); setTimeout(() => connect(group), 15000); });
  }
  for (let i = 0; i < symbols.length; i += 40) {
    const g = symbols.slice(i, i + 40);
    setTimeout(() => connect(g), (i / 40) * 400);
  }

  setInterval(() => {
    const s = book.stats();
    console.log('ROT_STATUS ' + JSON.stringify({
      equityUsd: s.equityUsd, returnPct: s.returnPct, holdUsd: s.holdUsd,
      vsHoldPct: s.vsHoldPct, trades: s.trades, feesPaid: s.feesPaid,
      feedFresh: Date.now() - lastMessage < 120000, errors,
    }));
  }, 60000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--self-test')) selfTest();
  else if (process.argv.includes('--backtest')) {
    const d = process.argv.find(a => a.startsWith('--days='));
    backtest(d ? { days: Number(d.split('=')[1]) } : {})
      .catch(e => { console.error(e); process.exitCode = 1; });
  } else live().catch(e => { console.error(e); process.exitCode = 1; });
}
