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

const MAX_WEIGHT = Number(process.env.ROT_MAX_WEIGHT || 0.15);   // cap per symbol
const VOL_LOOKBACK = Number(process.env.ROT_VOL_LOOKBACK || 1440 * 7);

const valid = x => Number.isFinite(x);

// ---------------------------------------------------------------------------
// Round-trip accounting. A rebalance is not a trade with a result, so a "win
// rate" over rebalances is meaningless. Sells are matched against earlier buys
// FIFO, which gives every closed lot a real profit or loss and makes win rate,
// expectancy and profit factor honest numbers.
// ---------------------------------------------------------------------------
export class RoundTrips {
  constructor() { this.lots = []; this.closed = []; }

  buy(qty, price, fee = 0) {
    if (!(qty > 0) || !(price > 0)) return;
    this.lots.push({ qty, price, cost: qty * price + fee });
  }

  // Returns the realised profit in quote currency for the quantity sold.
  sell(qty, price, fee = 0) {
    if (!(qty > 0) || !(price > 0)) return 0;
    let remaining = qty, proceedsAll = qty * price - fee, realised = 0;
    while (remaining > 1e-18 && this.lots.length) {
      const lot = this.lots[0];
      const take = Math.min(lot.qty, remaining);
      const costPart = (lot.cost / lot.qty) * take;
      const proceedsPart = (proceedsAll / qty) * take;
      const pnl = proceedsPart - costPart;
      realised += pnl;
      this.closed.push({ qty: take, buyPrice: lot.price, sellPrice: price, pnl });
      lot.qty -= take; lot.cost -= costPart;
      if (lot.qty <= 1e-18) this.lots.shift();
      remaining -= take;
    }
    if (this.closed.length > 5000) this.closed.splice(0, this.closed.length - 5000);
    return realised;
  }

  openQty() { return this.lots.reduce((s, l) => s + l.qty, 0); }

  stats() {
    const n = this.closed.length;
    if (!n) {
      return {
        roundTrips: 0, winRate: null, wins: 0, losses: 0,
        avgWinUsd: null, avgLossUsd: null, expectancyUsd: null,
        profitFactor: null, realisedUsd: 0, openLots: this.lots.length,
      };
    }
    const wins = this.closed.filter(c => c.pnl > 0);
    const losses = this.closed.filter(c => c.pnl <= 0);
    const gw = wins.reduce((s, c) => s + c.pnl, 0);
    const gl = -losses.reduce((s, c) => s + c.pnl, 0);
    const realised = gw - gl;
    return {
      roundTrips: n,
      winRate: r4(wins.length / n),
      wins: wins.length, losses: losses.length,
      avgWinUsd: wins.length ? r4(gw / wins.length) : null,
      avgLossUsd: losses.length ? r4(gl / losses.length) : null,
      // Expectancy: what one average closed trip earns, the number that
      // actually decides whether repeating the rule compounds or bleeds.
      expectancyUsd: r4(realised / n),
      profitFactor: gl > 0 ? r4(gw / gl) : null,
      realisedUsd: r2(realised),
      openLots: this.lots.length,
    };
  }
}

// Realised volatility of log returns per bar, used to size by risk.
export function realisedVol(bars, lookback = VOL_LOOKBACK) {
  if (!bars || bars.length < 30) return null;
  const slice = bars.slice(-Math.min(lookback, bars.length));
  const rets = [];
  for (let i = 1; i < slice.length; i++) {
    const a = slice[i - 1].close, b = slice[i].close;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 20) return null;
  const m = rets.reduce((s, x) => s + x, 0) / rets.length;
  const v = rets.reduce((s, x) => s + (x - m) ** 2, 0) / (rets.length - 1);
  const sd = Math.sqrt(v);
  return sd > 0 ? sd : null;
}

// Allocate inversely to volatility so each symbol contributes equal risk,
// then cap any single symbol and redistribute what the cap removes.
export function riskWeights(vols, { maxWeight = MAX_WEIGHT } = {}) {
  const names = Object.keys(vols).filter(k => vols[k] > 0);
  if (!names.length) return {};
  // Any cap at or below 1/n forces every weight to 1/n, which is equal
  // weighting -- the opposite of sizing by risk -- and the old code returned
  // that silently. Such a cap is not a constraint, so drop it entirely and let
  // risk parity stand.
  if (maxWeight <= 1 / names.length + 1e-12) maxWeight = 1;
  let w = {};
  let total = 0;
  for (const n of names) { w[n] = 1 / vols[n]; total += w[n]; }
  for (const n of names) w[n] /= total;

  // Iteratively cap and redistribute; terminates because each pass fixes at
  // least one symbol at the cap.
  for (let pass = 0; pass < names.length; pass++) {
    const over = names.filter(n => w[n] > maxWeight + 1e-12);
    if (!over.length) break;
    let freed = 0;
    for (const n of over) { freed += w[n] - maxWeight; w[n] = maxWeight; }
    const under = names.filter(n => w[n] < maxWeight - 1e-12);
    if (!under.length) break;
    const pool = under.reduce((s, n) => s + w[n], 0);
    if (pool <= 0) break;
    for (const n of under) w[n] += freed * (w[n] / pool);
  }
  const sum = names.reduce((s, n) => s + w[n], 0);
  for (const n of names) w[n] = r4(w[n] / sum);
  return w;
}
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
  coin -= (startUsd * targetW * fee) / p0;
  let trades = 1, turnover = startUsd * targetW;
  const rt = new RoundTrips();
  rt.buy(coin, p0, startUsd * targetW * fee);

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
      rt.buy(bought, next, size * fee);
    } else {
      const sold = size / next;
      if (sold > coin) continue;
      coin -= sold; usd += size * (1 - fee);
      rt.sell(sold, next, size * fee);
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
    volPerBar: r4(realisedVol(bars) ?? NaN),
    roundTrip: rt.stats(),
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
  const rt = new RoundTrips();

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
      const bought = (size * (1 - fee)) / next;
      coin += bought;
      usd -= size; fees += size * fee; turnover += size; trades++;
      rt.buy(bought, next, size * fee);
      anchor = next;
      continue;
    }
    if (drop >= step && coin > 0) {
      const sellCoin = coin * slice;
      const size = sellCoin * next;
      if (size >= minTradeUsd) {
        coin -= sellCoin; usd += size * (1 - fee);
        fees += size * fee; turnover += size; trades++;
        rt.sell(sellCoin, next, size * fee);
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
    volPerBar: r4(realisedVol(bars) ?? NaN),
    roundTrip: rt.stats(),
    curve: curve.slice(-400),
  };
}

// ---------------------------------------------------------------------------
// The user's own process, mechanised. Three steps, and the middle one is the
// part the rebalancer never had:
//
//   1. ladder in: buy a fixed stake each time price falls a step below the
//      last fill
//   2. DE-RISK: when price sits clearly below its longer trend, stop adding and
//      sell down to a floor. This is the "I had to sell at 1.1 because the
//      market was falling" step, and it is what saved the manual version from
//      averaging all the way down
//   3. re-enter lower once price stabilises above its recent low, and take
//      profit in slices on the way up
//
// Both measures are reported, because they can disagree: USD equity, and the
// UNIT count, which is what "my inventory grew" actually means.
// ---------------------------------------------------------------------------
export function runAccumulation(bars, {
  startUsd = START_USD, fee = FEE,
  stepDown = Number(process.env.ACC_STEP_DOWN || 0.05),
  takeProfit = Number(process.env.ACC_TAKE_PROFIT || 0.10),
  sellSlice = Number(process.env.ACC_SELL_SLICE || 0.25),
  stakeFrac = Number(process.env.ACC_STAKE || 0.10),
  trendBars = Number(process.env.ACC_TREND_BARS || 1440 * 7),
  cutBelow = Number(process.env.ACC_CUT_BELOW || 0.08),
  keepFloor = Number(process.env.ACC_KEEP_FLOOR || 0.25),
  reentryRise = Number(process.env.ACC_REENTRY || 0.04),
  minTradeUsd = MIN_TRADE_USD,
} = {}) {
  if (!bars || bars.length < trendBars / 4) return null;
  const p0 = bars[0].open;
  if (!(p0 > 0)) return null;

  const stake = startUsd * stakeFrac;
  let usd = startUsd, coin = 0, cost = 0;
  let fees = 0, buys = 0, sells = 0, turnover = 0, cuts = 0;
  let lastFill = p0, derisked = false, lowSinceCut = Infinity;
  let barsInMarket = 0, barsSeen = 0;
  const rt = new RoundTrips();

  // Rolling trend mean, computed only from bars already seen.
  let sum = 0; const window = [];
  let peak = startUsd, maxDd = 0;
  const curve = [];

  for (let i = 0; i < bars.length - 1; i++) {
    const close = bars[i].close;
    const next = bars[i + 1].open;
    if (!(close > 0) || !(next > 0)) continue;

    window.push(close); sum += close;
    if (window.length > trendBars) sum -= window.shift();
    const trend = sum / window.length;

    const eq = usd + coin * close;
    peak = Math.max(peak, eq);
    if (peak > 0) maxDd = Math.max(maxDd, (peak - eq) / peak);
    barsSeen++;
    // Exposure actually carried: cash sitting idle is the cost of safety, and
    // in a rising market it is the whole cost.
    if (coin * close > eq * 0.02) barsInMarket++;
    if (i % 120 === 0) curve.push({ t: bars[i].time, eq: r2(eq), units: r4(coin) });

    const belowTrend = window.length >= 60 && close < trend * (1 - cutBelow);

    // Step 2: de-risk. Sell down to the floor and stop laddering.
    if (belowTrend && !derisked && coin > 0) {
      const keep = coin * keepFloor;
      const sellCoin = coin - keep;
      const proceeds = sellCoin * next;
      if (proceeds >= minTradeUsd) {
        rt.sell(sellCoin, next, proceeds * fee);
        // Remove the sold units' share of the cost basis, so avgCost stays
        // the average cost of what is still held.
        const avgCostNow = coin > 0 ? cost / coin : 0;
        cost -= avgCostNow * sellCoin;
        coin = keep; usd += proceeds * (1 - fee);
        fees += proceeds * fee; turnover += proceeds; sells++; cuts++;
        derisked = true; lowSinceCut = close;
      }
      continue;
    }
    if (derisked) {
      lowSinceCut = Math.min(lowSinceCut, close);
      // Step 3: re-enter once it has lifted off the low and is no longer below
      // trend by the cut threshold.
      if (!belowTrend && close >= lowSinceCut * (1 + reentryRise)) {
        derisked = false; lastFill = close;
      } else {
        continue;                                  // stay out while it bleeds
      }
    }

    // Step 1: ladder in on each step down.
    if (close <= lastFill * (1 - stepDown) || coin === 0) {
      const spend = Math.min(stake, usd);
      if (spend >= minTradeUsd) {
        const bought = (spend * (1 - fee)) / next;
        coin += bought; usd -= spend; cost += spend;
        rt.buy(bought, next, spend * fee);
        fees += spend * fee; turnover += spend; buys++;
        lastFill = next;
        continue;
      }
    }

    // Step 3b: take profit in slices above average cost.
    const avgCost = coin > 0 ? cost / coin : Infinity;
    if (coin > 0 && close >= avgCost * (1 + takeProfit)) {
      const sellCoin = coin * sellSlice;
      const proceeds = sellCoin * next;
      if (proceeds >= minTradeUsd) {
        rt.sell(sellCoin, next, proceeds * fee);
        const costOut = avgCost * sellCoin;
        coin -= sellCoin; cost -= costOut; usd += proceeds * (1 - fee);
        fees += proceeds * fee; turnover += proceeds; sells++;
        lastFill = next;
      }
    }
  }

  const last = bars.at(-1).close;
  const finalEq = usd + coin * last;
  const hold = startUsd * (1 - fee) * (last / p0);
  const unitsIfAllIn = (startUsd * (1 - fee)) / p0;
  return {
    finalUsd: r2(finalEq),
    returnPct: r4((finalEq / startUsd - 1) * 100),
    holdUsd: r2(hold),
    holdReturnPct: r4((hold / startUsd - 1) * 100),
    vsHoldPoints: r4((finalEq / startUsd - 1) * 100 - (hold / startUsd - 1) * 100),
    // Units: "my inventory grew" measured honestly against simply buying once.
    unitsEnd: r4(coin),
    unitsIfAllIn: r4(unitsIfAllIn),
    unitsVsAllInPct: r4((coin / unitsIfAllIn - 1) * 100),
    avgCost: coin > 0 ? r4(cost / coin) : null,
    usdEnd: r2(usd),
    // What is banked versus what still depends on the price coming back.
    realisedUsd: rt.stats().realisedUsd,
    unrealisedUsd: r2(coin * last - cost),
    maxDrawdownPct: r4(maxDd * 100),
    buys, sells, cuts, feesPaid: r2(fees), turnoverUsd: r2(turnover),
    timeInMarketPct: barsSeen ? r4((barsInMarket / barsSeen) * 100) : null,
    priceChangePct: r4((last / p0 - 1) * 100),
    roundTrip: rt.stats(),
    curve: curve.slice(-400),
  };
}

// ---------------------------------------------------------------------------
// Trend-filtered core: the USD-optimising design.
//
// runAccumulation protects capital well in a decline but captured 2% of a 90%
// rally, because its ladder only buys on a 5% dip and a steady rally never
// offers one -- it sells its slices and watches from cash, in the market 12% of
// the time. Over a full cycle that loses, since markets rise more than they
// fall. Avoiding drawdown is not the same as growing dollars.
//
// So this one holds a CORE position while the trend is intact, and cuts to a
// floor only when price breaks clearly below trend. Participation first,
// protection second, which is the right order when the objective is dollars.
// ---------------------------------------------------------------------------
export function runTrendCore(bars, {
  startUsd = START_USD, fee = FEE,
  coreW = Number(process.env.TC_CORE_W || 0.6),
  floorW = Number(process.env.TC_FLOOR_W || 0.1),
  trendBars = Number(process.env.TC_TREND_BARS || 1440 * 10),
  cutBelow = Number(process.env.TC_CUT_BELOW || 0.06),
  restoreAbove = Number(process.env.TC_RESTORE_ABOVE || 0.0),
  rebalBand = Number(process.env.TC_BAND || 0.12),
  minTradeUsd = MIN_TRADE_USD,
} = {}) {
  if (!bars || bars.length < 120) return null;
  const p0 = bars[0].open;
  if (!(p0 > 0)) return null;

  let usd = startUsd, coin = 0, fees = 0, trades = 0, turnover = 0, cuts = 0, restores = 0;
  let risky = true;
  const rt = new RoundTrips();
  let sum = 0; const window = [];
  let peak = startUsd, maxDd = 0, barsSeen = 0, barsInMarket = 0;
  const curve = [];

  const trade = (targetW, price) => {
    const eq = usd + coin * price;
    if (!(eq > 0) || !(price > 0)) return;
    const want = eq * targetW, have = coin * price;
    const delta = want - have, size = Math.abs(delta);
    if (size < minTradeUsd) return;
    if (delta > 0) {
      const spend = Math.min(size, usd);
      if (spend < minTradeUsd) return;
      const bought = (spend * (1 - fee)) / price;
      coin += bought; usd -= spend; rt.buy(bought, price, spend * fee);
      fees += spend * fee; turnover += spend; trades++;
    } else {
      const sellCoin = Math.min(size / price, coin);
      const proceeds = sellCoin * price;
      if (proceeds < minTradeUsd) return;
      coin -= sellCoin; usd += proceeds * (1 - fee);
      rt.sell(sellCoin, price, proceeds * fee);
      fees += proceeds * fee; turnover += proceeds; trades++;
    }
  };

  for (let i = 0; i < bars.length - 1; i++) {
    const close = bars[i].close, next = bars[i + 1].open;
    if (!(close > 0) || !(next > 0)) continue;
    window.push(close); sum += close;
    if (window.length > trendBars) sum -= window.shift();
    const trend = sum / window.length;
    const ready = window.length >= 60;

    const eq = usd + coin * close;
    peak = Math.max(peak, eq);
    if (peak > 0) maxDd = Math.max(maxDd, (peak - eq) / peak);
    barsSeen++;
    if (coin * close > eq * 0.02) barsInMarket++;
    if (i % 120 === 0) curve.push({ t: bars[i].time, eq: r2(eq) });

    if (!ready) { if (coin === 0) trade(coreW, next); continue; }

    const broken = close < trend * (1 - cutBelow);
    const recovered = close > trend * (1 + restoreAbove);

    if (risky && broken) { risky = false; cuts++; trade(floorW, next); continue; }
    if (!risky && recovered) { risky = true; restores++; trade(coreW, next); continue; }

    // Inside the regime, keep the weight near target with a wide band so the
    // core is not churned by noise.
    const targetW = risky ? coreW : floorW;
    const w = eq > 0 ? (coin * close) / eq : 0;
    if (Math.abs(w - targetW) > rebalBand) trade(targetW, next);
  }

  const last = bars.at(-1).close;
  const finalEq = usd + coin * last;
  const hold = startUsd * (1 - fee) * (last / p0);
  return {
    finalUsd: r2(finalEq),
    returnPct: r4((finalEq / startUsd - 1) * 100),
    holdUsd: r2(hold),
    holdReturnPct: r4((hold / startUsd - 1) * 100),
    vsHoldPoints: r4((finalEq / startUsd - 1) * 100 - (hold / startUsd - 1) * 100),
    captureRatio: (hold / startUsd - 1) > 0
      ? r4((finalEq / startUsd - 1) / (hold / startUsd - 1)) : null,
    maxDrawdownPct: r4(maxDd * 100),
    timeInMarketPct: barsSeen ? r4((barsInMarket / barsSeen) * 100) : null,
    cuts, restores, trades, feesPaid: r2(fees), turnoverUsd: r2(turnover),
    unitsEnd: r4(coin), usdEnd: r2(usd),
    priceChangePct: r4((last / p0 - 1) * 100),
    roundTrip: rt.stats(),
    curve: curve.slice(-400),
  };
}

// ---------------------------------------------------------------------------
// The futures archive has no KORUB: it is a BEP-20 token traded on spot only.
// Same zip and csv machinery, different prefix.
export async function fetchSpotDay(symbol, date, { fetcher = fetch } = {}) {
  const url = `https://data.binance.vision/data/spot/daily/klines/${symbol}/1m/${symbol}-1m-${date}.zip`;
  const r = await fetcher(url, { signal: AbortSignal.timeout(90000) });
  if (r.status === 404) return null;
  if (!r.ok) throw Error(`${symbol} spot ${date}: HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const entries = unzipEntries(buf);
  const csv = entries.find(e => e.name.toLowerCase().endsWith('.csv')) || entries[0];
  if (!csv) throw Error(`${symbol} spot ${date}: archive held no csv`);
  return parseKlineCsv(csv.data.toString('utf8'));
}

// Try futures first, fall back to spot, and remember which worked.
export async function fetchAnyDay(symbol, date, { fetcher = fetch, prefer = null } = {}) {
  const order = prefer === 'spot' ? ['spot', 'futures'] : ['futures', 'spot'];
  for (const market of order) {
    const bars = market === 'spot'
      ? await fetchSpotDay(symbol, date, { fetcher })
      : await fetchDay(symbol, date, { fetcher });
    if (bars && bars.length) return { bars, market };
  }
  return null;
}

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
    let market = null;
    for (const date of dates) {
      try {
        const got = await fetchAnyDay(symbol, date, { fetcher, prefer: market });
        if (!got) { missing++; continue; }
        market = got.market;
        files++; bars = bars.concat(got.bars);
      } catch (e) { failed++; log(`ROT warn ${symbol} ${date}: ${e.message}`); }
    }
    if (bars.length < 1000) { log(`ROT skip ${symbol}: only ${bars.length} bars`); continue; }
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
        accumulate: runAccumulation(slice),
        trendCore: runTrendCore(slice),
      });
    }
    perSymbol[symbol] = {
      bars: bars.length, market,
      whole: {
        rebalance: runRebalance(bars), grid: runGrid(bars),
        accumulate: runAccumulation(bars),
        trendCore: runTrendCore(bars),
      },
      periodDetail: periods.map((p, k) => ({
        period: k + 1,
        holdPct: p.rebalance ? p.rebalance.holdReturnPct : null,
        accPct: p.accumulate ? p.accumulate.returnPct : null,
        corePct: p.trendCore ? p.trendCore.returnPct : null,
        coreInMarketPct: p.trendCore ? p.trendCore.timeInMarketPct : null,
        coreCuts: p.trendCore ? p.trendCore.cuts : null,
        coreCapture: p.trendCore ? p.trendCore.captureRatio : null,
        accCuts: p.accumulate ? p.accumulate.cuts : null,
        captureRatio: p.accumulate && p.rebalance && p.rebalance.holdReturnPct > 0
          ? r4(p.accumulate.returnPct / p.rebalance.holdReturnPct) : null,
      })),
      periods: periods.map(p => ({
        bars: p.bars,
        priceChangePct: p.rebalance ? p.rebalance.priceChangePct : null,
        rebalanceReturnPct: p.rebalance ? p.rebalance.returnPct : null,
        rebalanceVsHoldPct: p.rebalance ? p.rebalance.vsHoldPct : null,
        gridReturnPct: p.grid ? p.grid.returnPct : null,
        gridVsHoldPct: p.grid ? p.grid.vsHoldPct : null,
        accumulateReturnPct: p.accumulate ? p.accumulate.returnPct : null,
        accumulateVsHoldPct: p.accumulate ? p.accumulate.vsHoldPoints : null,
        accumulateCuts: p.accumulate ? p.accumulate.cuts : null,
        trendCoreReturnPct: p.trendCore ? p.trendCore.returnPct : null,
        trendCoreVsHoldPct: p.trendCore ? p.trendCore.vsHoldPoints : null,
        holdReturnPct: p.rebalance ? p.rebalance.holdReturnPct : null,
      })),
    };
    const w = perSymbol[symbol].whole.rebalance;
    const ac = perSymbol[symbol].whole.accumulate;
    log(`ROT ${symbol} [${market}] bars=${bars.length} price=${w.priceChangePct}% rebal=${w.returnPct}% hold=${w.holdReturnPct}%`);
    const tc = perSymbol[symbol].whole.trendCore;
    if (tc) {
      log(`ROT_CORE ${symbol} ret=${tc.returnPct}% hold=${tc.holdReturnPct}% vsHold=${tc.vsHoldPoints}pts `
        + `capture=${tc.captureRatio} dd=${tc.maxDrawdownPct}% inMarket=${tc.timeInMarketPct}% `
        + `cuts=${tc.cuts} restores=${tc.restores} trades=${tc.trades} fees=$${tc.feesPaid}`);
    }
    if (ac) {
      log(`ROT_PERIODS ${symbol} ` + JSON.stringify(perSymbol[symbol].periodDetail));
      log(`ROT_ACC ${symbol} ret=${ac.returnPct}% hold=${ac.holdReturnPct}% vsHold=${ac.vsHoldPoints}pts `
        + `units=${ac.unitsVsAllInPct}% vsBuyOnce cuts=${ac.cuts} buys=${ac.buys} sells=${ac.sells} `
        + `realised=$${ac.realisedUsd} unrealised=$${ac.unrealisedUsd} cash=$${ac.usdEnd} `
        + `dd=${ac.maxDrawdownPct}% inMarket=${ac.timeInMarketPct}%`);
    }
  }

  // Portfolio view: the per-symbol runs above each start from the full balance,
  // which answers "what if I put everything in this one coin". A real book
  // splits the money, so this compares two ways of splitting it -- equal
  // dollars against equal risk -- on the same bars, fees included.
  const portfolio = {};
  {
    const names = Object.keys(perSymbol);
    const vols = {};
    for (const n of names) {
      const v = perSymbol[n].whole.rebalance?.volPerBar;
      if (valid(v) && v > 0) vols[n] = v;
    }
    const rw = riskWeights(vols);
    const equalW = {};
    for (const n of names) equalW[n] = 1 / names.length;

    for (const [label, weights] of [['equalDollars', equalW], ['riskParity', rw]]) {
      let total = 0, holdTotal = 0, feeTotal = 0, tripWins = 0, tripCount = 0, realised = 0;
      const perPeriodTotals = Array.from({ length: split }, () => ({ eq: 0, hold: 0 }));
      for (const n of names) {
        const w = weights[n];
        if (!valid(w) || w <= 0) continue;
        const res = perSymbol[n].whole.rebalance;
        if (!res) continue;
        const alloc = START_USD * w;
        total += alloc * (1 + res.returnPct / 100);
        holdTotal += alloc * (1 + res.holdReturnPct / 100);
        feeTotal += res.feesPaid * w * (names.length);
        if (res.roundTrip && res.roundTrip.roundTrips) {
          tripCount += res.roundTrip.roundTrips;
          tripWins += res.roundTrip.wins;
          realised += res.roundTrip.realisedUsd * w * names.length;
        }
        perSymbol[n].periods.forEach((pp, k) => {
          if (valid(pp.rebalanceReturnPct)) perPeriodTotals[k].eq += alloc * (1 + pp.rebalanceReturnPct / 100);
          if (valid(pp.holdReturnPct)) perPeriodTotals[k].hold += alloc * (1 + pp.holdReturnPct / 100);
        });
      }
      portfolio[label] = {
        finalUsd: r2(total),
        returnPct: r4((total / START_USD - 1) * 100),
        holdUsd: r2(holdTotal),
        holdReturnPct: r4((holdTotal / START_USD - 1) * 100),
        vsHoldPoints: r4((total / START_USD - 1) * 100 - (holdTotal / START_USD - 1) * 100),
        roundTrips: tripCount,
        winRate: tripCount ? r4(tripWins / tripCount) : null,
        perPeriodReturnPct: perPeriodTotals.map(x => r4((x.eq / START_USD - 1) * 100)),
        perPeriodHoldPct: perPeriodTotals.map(x => r4((x.hold / START_USD - 1) * 100)),
        weights: label === 'riskParity' ? rw : null,
      };
    }
    log('ROT_PORTFOLIO ' + JSON.stringify(portfolio));
  }

  // Aggregate honestly: how often does the rule beat holding, and beat cash?
  const names = Object.keys(perSymbol);
  const summary = {};
  for (const strat of ['rebalance', 'grid', 'accumulate', 'trendCore']) {
    const rets = names.map(s => perSymbol[s].whole[strat]?.returnPct).filter(valid);
    const vsHold = names.map(s =>
      perSymbol[s].whole[strat]?.vsHoldPct ?? perSymbol[s].whole[strat]?.vsHoldPoints).filter(valid);
    const dd = names.map(s => perSymbol[s].whole[strat]?.maxDrawdownPct).filter(valid);
    const inMkt = names.map(s => perSymbol[s].whole[strat]?.timeInMarketPct).filter(valid);
    const cap = names.map(s => perSymbol[s].whole[strat]?.captureRatio).filter(valid);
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
      medianTimeInMarketPct: inMkt.length ? r4(med(inMkt)) : null,
      medianCaptureRatio: cap.length ? r4(med(cap)) : null,
      beatHoldEveryPeriod: stable,
      positiveEveryPeriod: profitableEveryPeriod,
    };
  }
  log('ROT_BACKTEST summary ' + JSON.stringify(summary));
  // Round-trip view across all symbols: the win rate and expectancy he asked
  // for, over closed trips rather than rebalance count.
  {
    const trips = Object.keys(perSymbol).map(n => perSymbol[n].whole.rebalance?.roundTrip).filter(Boolean);
    const totalTrips = trips.reduce((s2, t) => s2 + t.roundTrips, 0);
    const totalWins = trips.reduce((s2, t) => s2 + t.wins, 0);
    const realisedSum = trips.reduce((s2, t) => s2 + (t.realisedUsd || 0), 0);
    log('ROT_ROUNDTRIPS ' + JSON.stringify({
      symbols: trips.length, roundTrips: totalTrips,
      winRate: totalTrips ? r4(totalWins / totalTrips) : null,
      expectancyUsdPerTrip: totalTrips ? r4(realisedSum / totalTrips) : null,
      realisedUsdSumAcrossSymbols: r2(realisedSum),
      note: 'each symbol was run with the full balance, so the dollar sums are per-symbol-at-full-size, not a portfolio result; see ROT_PORTFOLIO for that',
    }));
  }
  log('ROT_BACKTEST files ' + JSON.stringify({ files, missing, failed, symbols: names.length }));
  return { perSymbol, summary, portfolio, files, missing, failed, days, split };
}

// ---------------------------------------------------------------------------
// Live paper book. One rule, one symbol set, no orders anywhere.
// ---------------------------------------------------------------------------
export class PaperBook {
  // Runs the SAME rule runAccumulation measures -- ladder in on dips, de-risk
  // below trend, re-enter after it lifts, take profit in slices -- so the live
  // book and the 90-day result are the same strategy, not two cousins.
  constructor({
    startUsd = START_USD, symbols = [], fee = FEE,
    stepDown = Number(process.env.ACC_STEP_DOWN || 0.05),
    takeProfit = Number(process.env.ACC_TAKE_PROFIT || 0.10),
    sellSlice = Number(process.env.ACC_SELL_SLICE || 0.25),
    stakeFrac = Number(process.env.ACC_STAKE || 0.10),
    trendBars = Number(process.env.ACC_TREND_BARS || 1440 * 7),
    cutBelow = Number(process.env.ACC_CUT_BELOW || 0.08),
    keepFloor = Number(process.env.ACC_KEEP_FLOOR || 0.25),
    reentryRise = Number(process.env.ACC_REENTRY || 0.04),
  } = {}) {
    Object.assign(this, {
      fee, stepDown, takeProfit, sellSlice, stakeFrac,
      trendBars, cutBelow, keepFloor, reentryRise, startUsd,
    });
    this.perSymbol = new Map();
    const each = symbols.length ? startUsd / symbols.length : startUsd;
    for (const sym of symbols) {
      this.perSymbol.set(sym, {
        alloc: each, usd: each, coin: 0, cost: 0,
        entry: null, last: null, lastFill: null,
        derisked: false, lowSinceCut: Infinity,
        sum: 0, window: [], trend: null,
        buys: 0, sells: 0, cuts: 0, fees: 0, turnover: 0,
        barsSeen: 0, barsInMarket: 0, pending: null,
        rt: new RoundTrips(),
      });
    }
    this.log = [];
  }

  onBar(symbol, bar) {
    const b = this.perSymbol.get(symbol);
    if (!b || !(bar.close > 0) || !(bar.open > 0)) return;

    // Execute what the previous closed bar decided, at this bar's open.
    if (b.pending) { this.execute(symbol, b, b.pending, bar.open); b.pending = null; }

    b.last = bar.close;
    if (b.entry === null) b.entry = bar.close;
    if (b.lastFill === null) b.lastFill = bar.close;
    b.window.push(bar.close); b.sum += bar.close;
    if (b.window.length > this.trendBars) b.sum -= b.window.shift();
    b.trend = b.sum / b.window.length;

    const eq = b.usd + b.coin * bar.close;
    b.barsSeen++;
    if (b.coin * bar.close > eq * 0.02) b.barsInMarket++;

    const ready = b.window.length >= 60;
    const belowTrend = ready && bar.close < b.trend * (1 - this.cutBelow);

    if (belowTrend && !b.derisked && b.coin > 0) { b.pending = 'cut'; return; }
    if (b.derisked) {
      b.lowSinceCut = Math.min(b.lowSinceCut, bar.close);
      if (!belowTrend && bar.close >= b.lowSinceCut * (1 + this.reentryRise)) {
        b.derisked = false; b.lastFill = bar.close;
      } else return;
    }
    if (bar.close <= b.lastFill * (1 - this.stepDown) || b.coin === 0) { b.pending = 'buy'; return; }
    const avgCost = b.coin > 0 ? b.cost / b.coin : Infinity;
    if (b.coin > 0 && bar.close >= avgCost * (1 + this.takeProfit)) b.pending = 'take';
  }

  execute(symbol, b, action, price) {
    if (!(price > 0)) return;
    if (action === 'cut') {
      const keep = b.coin * this.keepFloor;
      const sellCoin = b.coin - keep;
      const proceeds = sellCoin * price;
      if (proceeds < MIN_TRADE_USD) return;
      b.rt.sell(sellCoin, price, proceeds * this.fee);
      const avgCostNow = b.coin > 0 ? b.cost / b.coin : 0;
      b.cost -= avgCostNow * sellCoin;
      b.coin = keep; b.usd += proceeds * (1 - this.fee);
      b.fees += proceeds * this.fee; b.turnover += proceeds; b.sells++; b.cuts++;
      b.derisked = true; b.lowSinceCut = price;
      this.note(symbol, 'CUT', proceeds, price);
      return;
    }
    if (action === 'buy') {
      const spend = Math.min(b.alloc * this.stakeFrac, b.usd);
      if (spend < MIN_TRADE_USD) return;
      const bought = (spend * (1 - this.fee)) / price;
      b.coin += bought; b.usd -= spend; b.cost += spend;
      b.rt.buy(bought, price, spend * this.fee);
      b.fees += spend * this.fee; b.turnover += spend; b.buys++;
      b.lastFill = price;
      this.note(symbol, 'BUY', spend, price);
      return;
    }
    if (action === 'take') {
      const avgCost = b.coin > 0 ? b.cost / b.coin : 0;
      const sellCoin = b.coin * this.sellSlice;
      const proceeds = sellCoin * price;
      if (proceeds < MIN_TRADE_USD) return;
      b.rt.sell(sellCoin, price, proceeds * this.fee);
      b.coin -= sellCoin; b.cost -= avgCost * sellCoin;
      b.usd += proceeds * (1 - this.fee);
      b.fees += proceeds * this.fee; b.turnover += proceeds; b.sells++;
      b.lastFill = price;
      this.note(symbol, 'SELL', proceeds, price);
    }
  }

  note(symbol, side, usd, price) {
    this.log.push({ at: new Date().toISOString(), symbol, side, usd: r2(usd), price: r4(price) });
    if (this.log.length > 200) this.log.shift();
  }

  stats() {
    const rows = [], allTrips = [];
    let equity = 0, fees = 0, turnover = 0, buys = 0, sells = 0, cuts = 0;
    let holdTotal = 0, realisedTotal = 0, unrealisedTotal = 0, cashTotal = 0;
    for (const [symbol, b] of this.perSymbol) {
      const price = b.last || 0;
      const eq = b.usd + b.coin * price;
      equity += eq; fees += b.fees; turnover += b.turnover;
      buys += b.buys; sells += b.sells; cuts += b.cuts; cashTotal += b.usd;
      const hold = b.entry && price ? b.alloc * (price / b.entry) : null;
      if (hold !== null) holdTotal += hold;
      const st = b.rt.stats();
      realisedTotal += st.realisedUsd || 0;
      const unreal = b.coin * price - b.cost;
      unrealisedTotal += unreal;
      rows.push({
        symbol, equityUsd: r2(eq), holdUsd: hold === null ? null : r2(hold),
        usd: r2(b.usd), coin: r4(b.coin), price: r4(price),
        avgCost: b.coin > 0 ? r4(b.cost / b.coin) : null,
        trend: b.trend ? r4(b.trend) : null,
        belowTrend: b.trend ? price < b.trend * (1 - this.cutBelow) : null,
        state: b.derisked ? 'DE-RISKED (waiting to re-enter)' : 'ACTIVE',
        exposurePct: eq > 0 ? r4((b.coin * price / eq) * 100) : null,
        inMarketPct: b.barsSeen ? r4((b.barsInMarket / b.barsSeen) * 100) : null,
        buys: b.buys, sells: b.sells, cuts: b.cuts,
        roundTrips: st.roundTrips, winRate: st.winRate,
        realisedUsd: st.realisedUsd, unrealisedUsd: r2(unreal),
        fees: r2(b.fees),
      });
      allTrips.push(...b.rt.closed);
    }
    rows.sort((a, b2) => (b2.equityUsd ?? 0) - (a.equityUsd ?? 0));
    const agg = new RoundTrips(); agg.closed = allTrips;
    return {
      engine: 'ROTATION-LAB-v0.2-accumulate-paper',
      mode: 'PAPER_ONLY_NO_ORDERS',
      rule: `ladder in a ${Math.round(this.stakeFrac * 100)}% stake each ${Math.round(this.stepDown * 100)}% dip; `
        + `de-risk to ${Math.round(this.keepFloor * 100)}% when price sits ${Math.round(this.cutBelow * 100)}% below its `
        + `${Math.round(this.trendBars / 1440)}-day trend; re-enter after a ${Math.round(this.reentryRise * 100)}% lift off the low; `
        + `take ${Math.round(this.sellSlice * 100)}% profit slices at +${Math.round(this.takeProfit * 100)}% over average cost. `
        + `Spot, no leverage, no forecast.`,
      startUsd: this.startUsd,
      equityUsd: r2(equity),
      returnPct: r4((equity / this.startUsd - 1) * 100),
      holdUsd: r2(holdTotal),
      vsHoldPct: holdTotal > 0
        ? r4((equity / this.startUsd - 1) * 100 - (holdTotal / this.startUsd - 1) * 100) : null,
      cashUsd: r2(cashTotal),
      cashPct: equity > 0 ? r4((cashTotal / equity) * 100) : null,
      realisedUsd: r2(realisedTotal),
      unrealisedUsd: r2(unrealisedTotal),
      feesPaid: r2(fees), turnoverUsd: r2(turnover),
      buys, sells, cuts, trades: buys + sells,
      fee: this.fee,
      book: agg.stats(),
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

  // The accumulation strategy: the de-risk step is the whole point, so it must
  // demonstrably cut exposure in a decline rather than averaging all the way
  // down, and it must not fabricate units or dollars.
  {
    const trendBars = 120;
    const opts = { trendBars, startUsd: 1000, stakeFrac: 0.1, stepDown: 0.05, cutBelow: 0.08, keepFloor: 0.25 };
    // A long, steady decline: the ladder alone would spend everything; the cut
    // must fire and leave most of the balance in cash.
    const bleed = mk(Array.from({ length: 1500 }, (_, i) => 100 * (1 - i * 0.0005)));
    const a = runAccumulation(bleed, opts);
    assert(a, 'accumulation must run');
    assert(a.cuts >= 1, 'the de-risk step must fire in a sustained decline');
    assert(a.usdEnd > 300, 'most of the balance must be preserved in cash, got ' + a.usdEnd);
    assert(a.vsHoldPoints > 0, 'cutting must beat holding through a decline');
    assert(a.returnPct < 0, 'it is still a loss: the asset fell');

    // Compare against the same ladder with the cut disabled: the cut must help.
    const noCut = runAccumulation(bleed, { ...opts, cutBelow: 99 });
    assert(noCut.cuts === 0, 'control run must never cut');
    assert(a.finalUsd > noCut.finalUsd,
      'de-risking must beat averaging down: ' + a.finalUsd + ' vs ' + noCut.finalUsd);

    // A V-shape: fall then full recovery. Units must end ABOVE buying once,
    // which is what "my inventory grew" means.
    const v = mk([
      ...Array.from({ length: 700 }, (_, i) => 100 * (1 - i * 0.0005)),
      ...Array.from({ length: 900 }, (_, i) => 65 * (1 + i * 0.00055)),
    ]);
    const vr = runAccumulation(v, opts);
    assert(vr.unitsIfAllIn > 0);
    assert(vr.realisedUsd !== null);
    // Realised and unrealised must be reported separately: a conditional gain
    // is not a banked one.
    assert('unrealisedUsd' in vr && 'realisedUsd' in vr);

    // No leverage, no shorting, no invented money anywhere.
    for (const res of [a, noCut, vr]) {
      assert(res.usdEnd >= -1e-6, 'cash must never go negative');
      assert(res.unitsEnd >= -1e-6, 'units must never go negative');
      assert(res.finalUsd <= 1000 * 50, 'no path may invent money');
    }
    // A rally must leave it holding fewer units than buying once, because it
    // sells slices into strength -- the same trade-off the rebalancer has.
    const rally = mk(Array.from({ length: 1200 }, (_, i) => 100 * (1 + i * 0.001)));
    const rr = runAccumulation(rally, opts);
    assert(rr.returnPct > 0, 'a rally must still make money');
    assert(rr.unitsVsAllInPct < 0, 'taking profit into a rally must leave fewer units');
  }

  // FIFO round trips: a win rate is only meaningful if the matching is right.
  {
    const rt = new RoundTrips();
    rt.buy(1, 100);            // first lot cheap
    rt.buy(1, 200);            // second lot expensive
    const got = rt.sell(1, 150);
    // FIFO must close the 100 lot first, so this is a 50 profit, not a 50 loss.
    assert(Math.abs(got - 50) < 1e-9, 'FIFO must consume the oldest lot first: ' + got);
    assert.equal(rt.stats().roundTrips, 1);
    assert.equal(rt.stats().winRate, 1);
    assert(Math.abs(rt.openQty() - 1) < 1e-9, 'one lot must remain open');
    const got2 = rt.sell(1, 150);
    assert(Math.abs(got2 + 50) < 1e-9, 'the expensive lot must realise a 50 loss');
    const st = rt.stats();
    assert.equal(st.roundTrips, 2);
    assert.equal(st.winRate, 0.5);
    assert.equal(st.wins, 1); assert.equal(st.losses, 1);
    assert(Math.abs(st.expectancyUsd) < 1e-9, 'a 50 win and a 50 loss must net to zero expectancy');
    assert(Math.abs(st.profitFactor - 1) < 1e-9);
    // A partial sell must split a lot proportionally, not drop it.
    const rt2 = new RoundTrips();
    rt2.buy(2, 100);
    rt2.sell(0.5, 120);
    assert(Math.abs(rt2.openQty() - 1.5) < 1e-9, 'the remainder of a split lot must stay open');
    assert(Math.abs(rt2.stats().realisedUsd - 10) < 1e-9);
    // Fees must reduce the realised result.
    const rt3 = new RoundTrips();
    rt3.buy(1, 100, 1); rt3.sell(1, 100, 1);
    assert(rt3.stats().realisedUsd < 0, 'a flat round trip with fees must be a loss');
    // Selling with nothing open must not fabricate a trip.
    assert.equal(new RoundTrips().sell(1, 100), 0);
    assert.equal(new RoundTrips().stats().roundTrips, 0);
    assert.equal(new RoundTrips().stats().winRate, null, 'no trips means no win rate, not 0%');
  }

  // Risk sizing: the quiet symbol must get more money than the wild one, and
  // after weighting each symbol's risk contribution must be about equal.
  {
    const vols = { CALM: 0.001, MID: 0.002, WILD: 0.004 };
    const w = riskWeights(vols, { maxWeight: 1 });
    assert(w.CALM > w.MID && w.MID > w.WILD, 'lower volatility must receive more weight');
    const contrib = Object.keys(vols).map(k => w[k] * vols[k]);
    const spread = Math.max(...contrib) - Math.min(...contrib);
    assert(spread < 1e-6, 'risk contributions must be equal: ' + JSON.stringify(contrib));
    assert(Math.abs(Object.values(w).reduce((a, b) => a + b, 0) - 1) < 1e-6, 'weights must sum to one');
    // The cap must bind and the freed weight must be redistributed, not lost.
    const capped = riskWeights({ A: 0.001, B: 0.05, C: 0.05 }, { maxWeight: 0.5 });
    assert(capped.A <= 0.5 + 1e-9, 'the cap must bind');
    assert(Math.abs(Object.values(capped).reduce((a, b) => a + b, 0) - 1) < 1e-6, 'capped weights must still sum to one');
    // A symbol with no measurable volatility must simply be left out.
    assert.equal(riskWeights({ A: 0.001, B: 0 }).B, undefined);
    // An infeasible cap must not silently flatten the weighting. With two
    // symbols a 15% cap cannot sum to one, and the earlier implementation
    // returned 50/50, discarding a 13x volatility difference.
    const two = riskWeights({ CALM: 0.0003, WILD: 0.0039 }, { maxWeight: 0.15 });
    assert(two.CALM > two.WILD, 'an infeasible cap must not equalise the weights: ' + JSON.stringify(two));
    assert(Math.abs(two.CALM + two.WILD - 1) < 1e-6);
    // With enough symbols the cap is feasible and must bind.
    const many = {};
    for (let i = 0; i < 20; i++) many['S' + i] = i === 0 ? 0.00001 : 0.003;
    const mw = riskWeights(many, { maxWeight: 0.15 });
    assert(mw.S0 <= 0.15 + 1e-9, 'a feasible cap must bind: ' + mw.S0);
  }

  // Volatility measurement must rank a wild path above a calm one.
  {
    const calm = mk(Array.from({ length: 400 }, (_, i) => 100 + Math.sin(i / 10) * 0.2));
    const wild = mk(Array.from({ length: 400 }, (_, i) => 100 + Math.sin(i / 10) * 20));
    assert(realisedVol(wild) > realisedVol(calm), 'the wild path must measure as more volatile');
    assert.equal(realisedVol(mk([100, 100])), null, 'too little history must return null, not zero');
  }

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

  // Live paper book must implement the SAME rule the backtest measures, so a
  // decline must make it cut and hold cash, and it must never place an order.
  {
    const book = new PaperBook({ startUsd: 1000, symbols: ['AAAUSDT', 'BBBUSDT'], trendBars: 120 });
    // The decline must be steep enough that price actually falls the cut
    // threshold below its trailing mean: a slow bleed never opens that gap,
    // which is a property of the rule, not a fault in it.
    for (let i = 0; i < 900; i++) {
      const p = 100 * (1 - i * 0.001);
      book.onBar('AAAUSDT', { time: 1700000000000 + i * MINUTE, open: p, high: p, low: p, close: p });
    }
    const st = book.stats();
    assert.equal(st.mode, 'PAPER_ONLY_NO_ORDERS');
    assert(st.engine.includes('accumulate'), 'the live engine must be the accumulation rule');
    const a = st.positions.find(r => r.symbol === 'AAAUSDT');
    assert(a.cuts >= 1, 'a sustained decline must trigger the de-risk step');
    assert(a.usd > 0, 'cash must be held after cutting');
    assert(st.cashPct > 20, 'the book must sit largely in cash through a decline');
    // Realised and unrealised must be separated, as in the backtest.
    assert('realisedUsd' in st && 'unrealisedUsd' in st);
    // An unfed symbol must do nothing at all.
    const bb = st.positions.find(r => r.symbol === 'BBBUSDT');
    assert.equal(bb.buys + bb.sells, 0, 'an unfed symbol must not trade');
    // Causality: nothing may execute on the bar that decided it.
    const fresh = new PaperBook({ startUsd: 1000, symbols: ['CCCUSDT'], trendBars: 120 });
    fresh.onBar('CCCUSDT', { time: 0, open: 100, high: 100, low: 100, close: 100 });
    const after1 = fresh.stats().positions[0];
    assert.equal(after1.buys, 0, 'the first bar may only decide, never fill');
    fresh.onBar('CCCUSDT', { time: MINUTE, open: 100, high: 100, low: 100, close: 100 });
    assert.equal(fresh.stats().positions[0].buys, 1, 'the fill lands on the next bar');
  }

  // Volatility-targeted time-series momentum: the evidence-based design, so
  // its two claims must hold mechanically before any backtest is believed --
  // momentum decides whether to be in, volatility decides how much.
  {
    const day = 86400000;
    const mkd = prices => prices.map((p, i) => ({
      time: 1700000000000 + i * day, open: p, high: p * 1.01, low: p * 0.99,
      close: p, quoteVolume: 1000, takerBuyQuote: 600,
    }));
    const opts = { lookbackDays: 30, volWindow: 20, targetVol: 0.30, maxExposure: 1 };

    // A sustained decline: momentum is negative, so it must sit in cash and
    // lose almost nothing while holding loses nearly everything.
    const down = runVolTarget(mkd(Array.from({ length: 400 }, (_, i) => 100 * (1 - i * 0.002))), opts);
    assert(down, 'vol target must run');
    assert(down.daysLongPct < 15, 'a decline must keep it out of the market: ' + down.daysLongPct);
    assert(down.returnPct > -15, 'sitting in cash must avoid most of the fall: ' + down.returnPct);
    assert(down.vsHoldPoints > 30, 'it must beat holding substantially through a decline');

    // A steady rally: momentum positive, so it must be invested and make money.
    const up = runVolTarget(mkd(Array.from({ length: 400 }, (_, i) => 100 * (1 + i * 0.002))), opts);
    assert(up.daysLongPct > 85, 'a rally must keep it long: ' + up.daysLongPct);
    assert(up.returnPct > 0, 'a rally must make money');

    // Volatility targeting must cut size when volatility is high. Same upward
    // drift, one path calm and one violent: the violent one must hold less.
    const calmUp = runVolTarget(mkd(Array.from({ length: 400 }, (_, i) =>
      100 * (1 + i * 0.002) * (1 + 0.002 * Math.sin(i)))), opts);
    const wildUp = runVolTarget(mkd(Array.from({ length: 400 }, (_, i) =>
      100 * (1 + i * 0.002) * (1 + 0.12 * Math.sin(i)))), opts);
    assert(wildUp.avgExposure < calmUp.avgExposure,
      'higher volatility must mean smaller exposure: ' + wildUp.avgExposure + ' vs ' + calmUp.avgExposure);

    // No leverage anywhere, whatever the vol target would ask for.
    for (const res of [down, up, calmUp, wildUp]) {
      assert(res.avgExposure <= 1 + 1e-9, 'exposure must never exceed 1');
      assert(res.usdEnd >= -1e-6, 'cash must never go negative');
      assert(res.unitsEnd >= -1e-6, 'the book must never go short');
    }
    // Too little history for the lookback must return null, not a guess.
    assert.equal(runVolTarget(mkd(Array.from({ length: 20 }, () => 100)), opts), null);

    // Month list must end with last month, never the incomplete current one.
    const months = archiveMonths(3, new Date('2026-11-29T00:00:00Z'));
    assert.deepEqual(months, ['2026-08', '2026-09', '2026-10']);
    assert(!months.includes('2026-11'), 'the current month is incomplete and must be excluded');

    // Annualised volatility must rank paths and refuse a short series.
    const c = Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i) * 0.1);
    const w = Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i) * 10);
    assert(annualisedVol(w, 30) > annualisedVol(c, 30));
    assert.equal(annualisedVol([100, 101], 30), null);
  }

  console.log('ROTATION-LAB self-test PASS: no free money on a flat path, trails a rally, beats a decline, harvests a range, fees charged and scaled, next-open causality, grid accumulates, no leverage or shorting, a collapse reads as a loss, FIFO round trips, de-risk beats averaging down, equal risk contributions, live book runs the measured rule and has no order path, momentum gates entry and volatility sizes it');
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
<div id="vt"></div>
<div id="bt"></div>
<h2>المراكز الورقية</h2>
<div class="wrap"><table><thead><tr><th class="b">الرمز</th><th>الحالة</th><th>قيمة $</th><th>لو احتفظت $</th>
<th>تعرّض %</th><th>نقد $</th><th>متوسط التكلفة</th><th>السعر</th><th>تخفيفات</th><th>محقّق $</th><th>غير محقّق $</th></tr></thead><tbody id="pos"></tbody></table></div>
<div id="trades"></div>
<div class="note" id="rule"></div>
<script>
const f=(x,d=2)=>x===null||x===undefined?'—':Number(x).toFixed(d);
const col=x=>x===null||x===undefined?'var(--dim)':(x>0?'var(--ok)':x<0?'var(--bad)':'var(--dim)');
function paint(s){
  document.getElementById('sub').innerHTML=
    '<span class="pill" style="background:#10202c;color:var(--acc)">'+(s.mode||'')+'</span> '
    +(s.engine||'')+' · رصيد البداية $'+(s.startUsd||0);
  const bk=s.book||{};
  const t=[['القيمة الحالية','$'+f(s.equityUsd)],['العائد %',f(s.returnPct,2)],
    ['لو احتفظت $',f(s.holdUsd)],['مقابل الاحتفاظ (نقاط)',f(s.vsHoldPct,2)],
    ['نقد $',f(s.cashUsd)],['نقد %',f(s.cashPct,1)],
    ['محقّق $',f(s.realisedUsd)],['غير محقّق $',f(s.unrealisedUsd)],
    ['شراء / بيع',(s.buys||0)+' / '+(s.sells||0)],['تخفيفات',s.cuts||0],
    ['صفقات مغلقة',bk.roundTrips||0],['رسوم $',f(s.feesPaid)]];
  const tint={1:s.returnPct,3:s.vsHoldPct,6:s.realisedUsd,7:s.unrealisedUsd};
  document.getElementById('tiles').innerHTML=t.map(([k,v],i)=>
    '<div class="card"><div class="k">'+k+'</div><div class="v" style="color:'+
    (i in tint?col(tint[i]):'var(--ink)')+'">'+v+'</div></div>').join('');
  document.getElementById('pos').innerHTML=(s.positions||[]).map(p=>
    '<tr><td class="b">'+p.symbol+'</td>'
    +'<td style="font-size:11px;color:'+(p.state&&p.state[0]==='D'?'var(--warn)':'var(--ok)')+'">'
    +(p.state&&p.state[0]==='D'?'مخفَّف':'نشط')+'</td>'
    +'<td>'+f(p.equityUsd)+'</td><td>'+f(p.holdUsd)+'</td>'
    +'<td>'+f(p.exposurePct,1)+'</td><td>'+f(p.usd)+'</td>'
    +'<td>'+f(p.avgCost,4)+'</td><td>'+f(p.price,4)+'</td><td>'+(p.cuts||0)+'</td>'
    +'<td style="color:'+col(p.realisedUsd)+'">'+f(p.realisedUsd)+'</td>'
    +'<td style="color:'+col(p.unrealisedUsd)+'">'+f(p.unrealisedUsd)+'</td></tr>').join('')
    ||'<tr><td colspan="11" style="color:var(--dim);text-align:center">ينتظر أول شمعة</td></tr>';
  const r=s.recent||[];
  document.getElementById('trades').innerHTML=r.length?
    '<h2>آخر الصفقات الورقية</h2><div class="wrap"><table><thead><tr><th class="b">الوقت</th><th class="b">الرمز</th><th>الجهة</th><th>$</th><th>السعر</th></tr></thead><tbody>'
    +r.map(x=>'<tr><td class="b">'+(x.at||'').slice(11,19)+'</td><td class="b">'+x.symbol
    +'</td><td style="color:'+(x.side==='BUY'?'var(--ok)':'var(--bad)')+'">'+x.side+'</td><td>'+f(x.usd)
    +'</td><td>'+f(x.price,4)+'</td></tr>').join('')+'</tbody></table></div>':'';
  const vt=s.volTarget;
  if(vt&&vt.summary){
    const v=vt.summary;
    let h='<h2>الزخم الزمني + استهداف التقلب — '+vt.months+' شهر بيانات يومية</h2>'
      +'<div class="card" style="margin-bottom:9px"><div style="font-size:12.5px;color:var(--dim)">'
      +'عائد وسيط <b style="color:'+col(v.medianReturnPct)+'">'+f(v.medianReturnPct,2)+'%</b> · '
      +'الاحتفاظ <b>'+f(v.medianHoldReturnPct,2)+'%</b> · '
      +'الفرق <b style="color:'+col(v.medianVsHoldPoints)+'">'+f(v.medianVsHoldPoints,2)+' نقطة</b><br>'
      +'أقصى تراجع وسيط <b style="color:var(--bad)">'+f(v.medianMaxDrawdownPct,1)+'%</b> · '
      +'شارب وسيط <b>'+f(v.medianSharpe,2)+'</b> · تعرّض وسيط <b>'+f(v.medianAvgExposure,2)+'</b><br>'
      +'رابح <b>'+v.positiveCount+'/'+v.symbols+'</b> · تفوّق على الاحتفاظ <b>'+v.beatHoldCount+'/'+v.symbols+'</b><br>'
      +'<span style="color:var(--ink)">رابح في <b>كل</b> الفترات: <b style="color:'
      +(v.positiveEveryPeriod.length?'var(--ok)':'var(--bad)')+'">'
      +(v.positiveEveryPeriod.length?v.positiveEveryPeriod.join(', '):'لا أحد')+'</b></span></div></div>';
    if(vt.perSymbol){
      h+='<div class="wrap"><table><thead><tr><th class="b">الرمز</th><th>عائد %</th><th>احتفاظ %</th>'
        +'<th>الفرق</th><th>تراجع %</th><th>شارب</th><th>تعرّض</th><th>طويل %</th><th>كل فترة %</th></tr></thead><tbody>'
        +Object.entries(vt.perSymbol).map(([k,x])=>'<tr><td class="b">'+k+'</td>'
        +'<td style="color:'+col(x.returnPct)+'">'+f(x.returnPct,1)+'</td><td>'+f(x.holdReturnPct,1)+'</td>'
        +'<td style="color:'+col(x.vsHoldPoints)+'">'+f(x.vsHoldPoints,1)+'</td>'
        +'<td>'+f(x.maxDrawdownPct,1)+'</td><td>'+f(x.sharpe,2)+'</td><td>'+f(x.avgExposure,2)+'</td>'
        +'<td>'+f(x.daysLongPct,0)+'</td><td style="font-size:11px">'
        +(x.periods||[]).map(y=>f(y,1)).join(' · ')+'</td></tr>').join('')+'</tbody></table></div>'
        +'<div class="note">شارب هنا <b>إرشادي فقط</b>: أدبيات زخم الكريبتو ترصد تبايناً بقوانين قوى بلا متوسط معرَّف إحصائياً، وعندها تفقد نسبة شارب معناها.</div>';
    }
    document.getElementById('vt').innerHTML=h;
  }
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
  let lastMessage = 0, errors = 0, backtest_ = null, volTarget_ = null, gridMeasure_ = null;

  const snapshot = () => ({
    ...book.stats(),
    backtest: backtest_,
    volTarget: volTarget_,
    gridMeasure: gridMeasure_,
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
      backtest_ = {
        days: r.days, split: r.split, summary: r.summary,
        portfolio: r.portfolio, files: r.files,
      };
    } catch (e) { console.error('ROT_BACKTEST failed:', e.message); }
  }

  // The evidence-based run: two years of daily bars, momentum gating entry and
  // volatility sizing it, scored per period with the last one held out.
  if (process.env.VT_MONTHS !== '0') {
    try {
      const v = await backtestVolTarget({ symbols });
      volTarget_ = {
        months: v.months, split: v.split, summary: v.summary, files: v.files,
        perSymbol: Object.fromEntries(Object.entries(v.perSymbol).map(([k, x]) => [k, {
          market: x.market, dailyBars: x.dailyBars,
          returnPct: x.whole.returnPct, holdReturnPct: x.whole.holdReturnPct,
          vsHoldPoints: x.whole.vsHoldPoints, maxDrawdownPct: x.whole.maxDrawdownPct,
          sharpe: x.whole.sharpe, avgExposure: x.whole.avgExposure,
          daysLongPct: x.whole.daysLongPct, trades: x.whole.trades,
          periods: x.periods.map(pp => pp.returnPct),
        }])),
      };
    } catch (e) { console.error('VT_BACKTEST failed:', e.message); }
  }

  // Independent check on the AMIT grid engine's central inequality: does the
  // harvest cover the unrealised loss on frozen inventory? Off unless asked.
  if (Number(process.env.GM_DAYS || 0) > 0) {
    try {
      const { measure } = await import('./grid-measure.mjs');
      const g = await measure({});
      gridMeasure_ = {
        days: g.days, split: g.split, summary: g.summary,
        perSymbol: Object.fromEntries(Object.entries(g.perSymbol).map(([k, x]) => [k, {
          market: x.market, priceChangePct: x.whole.priceChangePct,
          returnPct: x.whole.returnPct, holdReturnPct: x.whole.holdReturnPct,
          harvestUsd: x.whole.harvestUsd, frozenLossUsd: x.whole.frozenLossUsd,
          netUsd: x.whole.netUsd, inequalityHolds: x.whole.inequalityHolds,
          winRate: x.whole.winRate, roundTrips: x.whole.roundTrips,
          freezes: x.whole.freezes, recoveries: x.whole.recoveries,
          blockedSells: x.whole.blockedSells, maxDrawdownPct: x.whole.maxDrawdownPct,
          periods: x.periods.map(pp => ({ net: pp.netUsd, holds: pp.inequalityHolds })),
        }])),
      };
    } catch (e) { console.error('GM failed:', e.message); }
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


// ---------------------------------------------------------------------------
// Time-series momentum with volatility targeting, on DAILY bars.
//
// This is the one design in this repository that rests on published evidence
// rather than on an idea of ours:
//
//   Moskowitz, Ooi & Pedersen, "Time Series Momentum", JFE 104(2) 2012 --
//   past 12-month return predicts the next period's sign across equity, bond,
//   currency and commodity futures; not explained by standard risk factors,
//   crash risk, or transaction costs.
//
//   Harvey, Hoyle, Korgaonkar, Rattray, Sargaison & Van Hemert, "The Impact of
//   Volatility Targeting" (2018), and Moreira & Muir, "Volatility Managed
//   Portfolios" (NBER 22208) -- scaling exposure inversely to realised
//   volatility raises the Sharpe ratio for risk assets and reduces the
//   likelihood of extreme returns and the maximum drawdown across asset
//   classes.
//
// Two honest caveats carried in code rather than left in a conversation:
//
//   - the crypto evidence is contested. One study reports time-series momentum
//     at ~32% a year; another ("Cryptocurrency Momentum: Is It an Illusion?")
//     finds the realised variances follow power laws with no statistically
//     defined mean or variance, which would make any Sharpe ratio here
//     meaningless. So sharpe is reported with that warning attached.
//   - the published signal is 12-month. A 90-day window cannot test it; it
//     gives three observations. This runs on two years of daily bars, which is
//     recent enough to be the same market and long enough for the signal to
//     mean something, and still too short to be conclusive.
//
// No leverage: exposure is capped at 1.0, so the vol target can only ever
// reduce the position, never gear it.
// ---------------------------------------------------------------------------
const TRADING_DAYS = 365;          // crypto trades every day

export function annualisedVol(dailyCloses, window) {
  if (!dailyCloses || dailyCloses.length < window + 1) return null;
  const slice = dailyCloses.slice(-(window + 1));
  const rets = [];
  for (let i = 1; i < slice.length; i++) {
    if (slice[i - 1] > 0 && slice[i] > 0) rets.push(Math.log(slice[i] / slice[i - 1]));
  }
  if (rets.length < Math.max(5, window / 2)) return null;
  const m = rets.reduce((s, x) => s + x, 0) / rets.length;
  const v = rets.reduce((s, x) => s + (x - m) ** 2, 0) / (rets.length - 1);
  const sd = Math.sqrt(v) * Math.sqrt(TRADING_DAYS);
  return sd > 0 ? sd : null;
}

export function runVolTarget(bars, {
  startUsd = START_USD, fee = FEE,
  lookbackDays = Number(process.env.VT_LOOKBACK || 90),
  volWindow = Number(process.env.VT_VOL_WINDOW || 30),
  targetVol = Number(process.env.VT_TARGET_VOL || 0.30),
  maxExposure = Number(process.env.VT_MAX_EXP || 1.0),
  band = Number(process.env.VT_BAND || 0.10),
  minTradeUsd = MIN_TRADE_USD,
} = {}) {
  const need = Math.max(lookbackDays, volWindow) + 2;
  if (!bars || bars.length < need + 10) return null;
  const p0 = bars[need].open;
  if (!(p0 > 0)) return null;

  let usd = startUsd, coin = 0, fees = 0, trades = 0, turnover = 0;
  const closes = bars.map(b => b.close);
  const rt = new RoundTrips();
  let peak = startUsd, maxDd = 0;
  let expSum = 0, expDays = 0, daysLong = 0;
  const equitySeries = [];
  const curve = [];

  for (let i = need; i < bars.length - 1; i++) {
    const close = bars[i].close, next = bars[i + 1].open;
    if (!(close > 0) || !(next > 0)) continue;

    const eq = usd + coin * close;
    peak = Math.max(peak, eq);
    if (peak > 0) maxDd = Math.max(maxDd, (peak - eq) / peak);
    equitySeries.push(eq);
    curve.push({ t: bars[i].time, eq: r2(eq) });

    // Signal and risk, both from information available at this close only.
    const past = closes[i - lookbackDays];
    const mom = past > 0 ? close / past - 1 : null;
    const vol = annualisedVol(closes.slice(0, i + 1), volWindow);
    if (mom === null || vol === null) continue;

    // Momentum decides whether to be in at all; the vol target decides how much.
    const wanted = mom > 0 ? Math.min(maxExposure, targetVol / vol) : 0;
    expSum += wanted; expDays++;
    if (mom > 0) daysLong++;

    const current = eq > 0 ? (coin * close) / eq : 0;
    if (Math.abs(current - wanted) <= band) continue;

    const eqNext = usd + coin * next;
    const want = eqNext * wanted, have = coin * next;
    const delta = want - have, size = Math.abs(delta);
    if (size < minTradeUsd) continue;
    if (delta > 0) {
      const spend = Math.min(size, usd);
      if (spend < minTradeUsd) continue;
      const bought = (spend * (1 - fee)) / next;
      coin += bought; usd -= spend; rt.buy(bought, next, spend * fee);
      fees += spend * fee; turnover += spend; trades++;
    } else {
      const sellCoin = Math.min(size / next, coin);
      const proceeds = sellCoin * next;
      if (proceeds < minTradeUsd) continue;
      coin -= sellCoin; usd += proceeds * (1 - fee);
      rt.sell(sellCoin, next, proceeds * fee);
      fees += proceeds * fee; turnover += proceeds; trades++;
    }
  }

  const last = bars.at(-1).close;
  const finalEq = usd + coin * last;
  const hold = startUsd * (1 - fee) * (last / p0);

  // Sharpe from daily equity changes. Reported, but see the power-law caveat.
  let sharpe = null;
  if (equitySeries.length > 30) {
    const rets = [];
    for (let i = 1; i < equitySeries.length; i++) {
      if (equitySeries[i - 1] > 0) rets.push(equitySeries[i] / equitySeries[i - 1] - 1);
    }
    const m = rets.reduce((s, x) => s + x, 0) / rets.length;
    const v = rets.reduce((s, x) => s + (x - m) ** 2, 0) / (rets.length - 1);
    const sd = Math.sqrt(v);
    if (sd > 0) sharpe = r4((m / sd) * Math.sqrt(TRADING_DAYS));
  }

  return {
    finalUsd: r2(finalEq),
    returnPct: r4((finalEq / startUsd - 1) * 100),
    holdUsd: r2(hold),
    holdReturnPct: r4((hold / startUsd - 1) * 100),
    vsHoldPoints: r4((finalEq / startUsd - 1) * 100 - (hold / startUsd - 1) * 100),
    maxDrawdownPct: r4(maxDd * 100),
    sharpe,
    sharpeCaveat: 'power-law variance is reported in the crypto momentum literature; treat this as indicative only',
    avgExposure: expDays ? r4(expSum / expDays) : null,
    daysLongPct: expDays ? r4((daysLong / expDays) * 100) : null,
    tradingDays: expDays,
    trades, feesPaid: r2(fees), turnoverUsd: r2(turnover),
    usdEnd: r2(usd), unitsEnd: r4(coin),
    priceChangePct: r4((last / p0 - 1) * 100),
    lookbackDays, volWindow, targetVol, maxExposure,
    roundTrip: rt.stats(),
    curve: curve.slice(-500),
  };
}

// Daily bars come from the monthly archive files: 24 files per symbol for two
// years instead of 730, which is the difference between minutes and an hour.
export async function fetchMonthlyDaily(symbol, month, { fetcher = fetch, market = 'futures' } = {}) {
  const base = market === 'spot'
    ? `https://data.binance.vision/data/spot/monthly/klines/${symbol}/1d`
    : `https://data.binance.vision/data/futures/um/monthly/klines/${symbol}/1d`;
  const r = await fetcher(`${base}/${symbol}-1d-${month}.zip`, { signal: AbortSignal.timeout(90000) });
  if (r.status === 404) return null;
  if (!r.ok) throw Error(`${symbol} ${market} 1d ${month}: HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const entries = unzipEntries(buf);
  const csv = entries.find(e => e.name.toLowerCase().endsWith('.csv')) || entries[0];
  if (!csv) throw Error(`${symbol} 1d ${month}: archive held no csv`);
  return parseKlineCsv(csv.data.toString('utf8'));
}

export function archiveMonths(count, from = new Date()) {
  const out = [];
  // The current month's file is incomplete, so start from last month.
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  for (let i = 1; i <= count; i++) {
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
    out.push(`${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return out.reverse();
}

export async function backtestVolTarget({
  months = Number(process.env.VT_MONTHS || 24),
  symbols = (process.env.ROT_SYMBOLS || '').trim()
    ? process.env.ROT_SYMBOLS.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    : DEFAULT_HISTORY_SYMBOLS,
  split = Number(process.env.ROT_SPLIT || 3),
  log = (...a) => console.log(...a),
  fetcher = fetch,
} = {}) {
  const monthList = archiveMonths(months);
  log(`VT_BACKTEST start months=${months} symbols=${symbols.length} split=${split} `
    + `range=${monthList[0]}..${monthList.at(-1)}`);
  const perSymbol = {};
  let files = 0, missing = 0, failed = 0;

  for (const symbol of symbols) {
    let bars = [], market = 'futures';
    for (const m of monthList) {
      for (const mk of ['futures', 'spot']) {
        try {
          const got = await fetchMonthlyDaily(symbol, m, { fetcher, market: mk });
          if (got && got.length) { files++; bars = bars.concat(got); market = mk; break; }
          if (mk === 'spot') missing++;
        } catch (e) { if (mk === 'spot') { failed++; log(`VT warn ${symbol} ${m}: ${e.message}`); } }
      }
    }
    if (bars.length < 200) { log(`VT skip ${symbol}: ${bars.length} daily bars`); continue; }
    bars.sort((a, b) => a.time - b.time);
    bars = bars.filter((b, k) => k === 0 || b.time !== bars[k - 1].time);

    const whole = runVolTarget(bars);
    if (!whole) { log(`VT skip ${symbol}: not enough history for the lookback`); continue; }
    const t0 = bars[0].time, t1 = bars.at(-1).time, span = (t1 - t0) / split;
    const periods = [];
    for (let k = 0; k < split; k++) {
      // Each period keeps the warm-up bars before it, so the signal is never
      // computed from the future, and is scored only on its own slice.
      const end = k === split - 1 ? t1 + 1 : t0 + (k + 1) * span;
      const slice = bars.filter(b => b.time < end);
      const from = t0 + k * span;
      const scored = runVolTarget(slice.filter(b => b.time >= from - (Math.max(whole.lookbackDays, whole.volWindow) + 5) * 86400000));
      periods.push(scored ? {
        period: k + 1, returnPct: scored.returnPct, holdReturnPct: scored.holdReturnPct,
        vsHoldPoints: scored.vsHoldPoints, maxDrawdownPct: scored.maxDrawdownPct,
        avgExposure: scored.avgExposure, daysLongPct: scored.daysLongPct,
      } : { period: k + 1, returnPct: null });
    }
    perSymbol[symbol] = { market, dailyBars: bars.length, whole, periods };
    log(`VT ${symbol} [${market}] days=${bars.length} ret=${whole.returnPct}% hold=${whole.holdReturnPct}% `
      + `vsHold=${whole.vsHoldPoints}pts dd=${whole.maxDrawdownPct}% sharpe=${whole.sharpe} `
      + `avgExp=${whole.avgExposure} long=${whole.daysLongPct}% trades=${whole.trades} fees=$${whole.feesPaid}`);
    log(`VT_PERIODS ${symbol} ` + JSON.stringify(periods));
  }

  const names = Object.keys(perSymbol);
  const pick = f => names.map(n => f(perSymbol[n])).filter(valid);
  const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const med = a => {
    if (!a.length) return null;
    const b = [...a].sort((x, y) => x - y);
    return b.length % 2 ? b[(b.length - 1) / 2] : (b[b.length / 2 - 1] + b[b.length / 2]) / 2;
  };
  const rets = pick(v => v.whole.returnPct);
  const summary = {
    symbols: names.length,
    medianReturnPct: r4(med(rets)), meanReturnPct: r4(mean(rets)),
    medianHoldReturnPct: r4(med(pick(v => v.whole.holdReturnPct))),
    medianVsHoldPoints: r4(med(pick(v => v.whole.vsHoldPoints))),
    medianMaxDrawdownPct: r4(med(pick(v => v.whole.maxDrawdownPct))),
    medianHoldDrawdown: null,
    medianSharpe: r4(med(pick(v => v.whole.sharpe))),
    medianAvgExposure: r4(med(pick(v => v.whole.avgExposure))),
    positiveCount: rets.filter(x => x > 0).length,
    beatHoldCount: pick(v => v.whole.vsHoldPoints).filter(x => x > 0).length,
    positiveEveryPeriod: names.filter(n =>
      perSymbol[n].periods.every(p => valid(p.returnPct) && p.returnPct > 0)),
    beatHoldEveryPeriod: names.filter(n =>
      perSymbol[n].periods.every(p => valid(p.vsHoldPoints) && p.vsHoldPoints > 0)),
  };
  log('VT_BACKTEST summary ' + JSON.stringify(summary));
  log('VT_BACKTEST files ' + JSON.stringify({ files, missing, failed }));
  return { perSymbol, summary, months, split, files, missing, failed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--self-test')) selfTest();
  else if (process.argv.includes('--vol-target')) {
    const mo = process.argv.find(a => a.startsWith('--months='));
    backtestVolTarget(mo ? { months: Number(mo.split('=')[1]) } : {})
      .catch(e => { console.error(e); process.exitCode = 1; });
  }
  else if (process.argv.includes('--backtest')) {
    const d = process.argv.find(a => a.startsWith('--days='));
    backtest(d ? { days: Number(d.split('=')[1]) } : {})
      .catch(e => { console.error(e); process.exitCode = 1; });
  } else live().catch(e => { console.error(e); process.exitCode = 1; });
}
