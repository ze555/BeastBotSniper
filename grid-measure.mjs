// grid-measure.mjs — measures the inequality that decides whether AMIT's
// Dynamic Grid Trading engine has positive expectancy:
//
//     total harvest  >  unrealised loss on frozen inventory  ?
//
// Nothing in the AMIT repository is touched. This is an independent replica of
// its documented rules, read from engine.py, so the question can be answered on
// two years of real Binance data instead of argued.
//
// Rules replicated (engine.py, DGT_SCENARIO2_V3 defaults):
//   levels            center*(1+k)^i for i in -m..m, so 2m+1 levels
//   initialisation    buy principal*entry_fraction at the centre
//   downward crossing buy grid_cash/(i+1) of the reserved cash, i = new index
//   upward crossing   sell held/(levels-i) of inventory
//   profit_only       a lot is only sellable if px*(1-fee) > its cost basis;
//                     if too little is sellable the level is HELD, not sold
//   lower boundary    i==0: inventory is FROZEN and kept, realised profit is
//                     reserved, the grid is deleted
//   upper boundary    i==last: cash and profit recovered, the grid is deleted
//   re-entry          a new grid on a symbol with frozen stock requires price
//                     <= freeze_anchor*(1-frozen_reentry_drop)
//
// Two deliberate simplifications, both of which FAVOUR the strategy, so every
// number here is an upper bound on what the real engine could achieve:
//   - fills happen at the close with a fee, with no order-book walk and no
//     slippage beyond it
//   - the fresh-demand gate and the weak-demand multiplier are not applied, so
//     no add is ever blocked
//
// If the inequality fails even with those advantages, it fails.

import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { fetchDay, archiveDates, DEFAULT_HISTORY_SYMBOLS } from './explosion-lab.mjs';
import { fetchSpotDay, fetchAnyDay } from './rotation-lab.mjs';

const r2 = x => (Number.isFinite(x) ? Number(x.toFixed(2)) : null);
const r4 = x => (Number.isFinite(x) ? Number(x.toFixed(4)) : null);

export const DGT_DEFAULTS = {
  initialCapital: 1000,
  gridPrincipal: 100,
  gridSize: 0.03,          // k
  gridHalf: 3,             // m -> 7 levels, lower ~-8.5%, upper ~+9.3%
  entryFraction: 0.35,
  feeRate: 0.001,
  minOrder: 10,
  frozenReentryDrop: 0.10,
  maxSymbolFraction: 0.20,
  profitOnly: true,
};

export function gridLevels(center, k, m) {
  const out = [];
  for (let i = -m; i <= m; i++) out.push(center * (1 + k) ** i);
  return out;
}

export function simulateDGT(bars, opts = {}) {
  const c = { ...DGT_DEFAULTS, ...opts };
  if (!bars || bars.length < 50) return null;
  const n = 2 * c.gridHalf + 1;

  let cash = c.initialCapital;
  let grid = null;                 // { levels, index, cash, profitCash, lots }
  const frozen = [];               // { qty, cost }
  let rollover = 0;                // profits reserved for the next grid
  let freezeAnchor = null;

  let harvest = 0;                 // realised profit, the "wins"
  let roundTrips = 0, wins = 0, losses = 0;
  let buys = 0, sells = 0, freezes = 0, recoveries = 0, blockedSells = 0;
  let fees = 0;
  let gridsOpened = 0;

  const lotValue = (lots, px) => lots.reduce((s, l) => s + l.qty * px, 0);
  const lotCost = l => l.cost / l.qty;

  const equity = px => cash + (grid ? lotValue(grid.lots, px) : 0) + lotValue(frozen, px);

  let peak = c.initialCapital, maxDd = 0;
  let maxFrozenCost = 0, maxFrozenLoss = 0;
  const curve = [];

  const buy = (budget, px) => {
    if (!(budget > 0)) return false;
    const spend = Math.min(budget, cash, grid.cash);
    if (spend / (1 + c.feeRate) < c.minOrder) return false;
    const qty = spend / (px * (1 + c.feeRate));
    const fee = qty * px * c.feeRate;
    const cost = qty * px + fee;
    if (cost > cash + 1e-9 || cost > grid.cash + 1e-9) return false;
    grid.lots.push({ qty, cost });
    grid.cash -= cost; cash -= cost; fees += fee; buys++;
    return true;
  };

  // Returns false when profit_only leaves too little sellable, which the engine
  // treats as HOLD rather than a loss-taking sale.
  const sell = (qty, px) => {
    let lots = [...grid.lots].sort((a, b) => lotCost(a) - lotCost(b));
    if (c.profitOnly) lots = lots.filter(l => px * (1 - c.feeRate) > lotCost(l));
    const sellable = lots.reduce((s, l) => s + l.qty, 0);
    if (sellable + 1e-10 < qty) { blockedSells++; return false; }
    let remaining = qty, proceeds = 0, realised = 0;
    for (const l of lots) {
      if (remaining <= 1e-12) break;
      const take = Math.min(remaining, l.qty);
      const cost = l.cost * take / l.qty;
      const fee = take * px * c.feeRate;
      const net = take * px - fee;
      l.qty -= take; l.cost -= cost;
      remaining -= take; proceeds += net; realised += net - cost;
      fees += fee;
      roundTrips++;
      if (net - cost > 0) wins++; else losses++;
    }
    grid.lots = grid.lots.filter(l => l.qty > 1e-12);
    const profit = Math.max(0, realised);
    grid.cash += proceeds - profit;
    grid.profitCash += profit;
    cash += proceeds;
    harvest += realised;
    sells++;
    return true;
  };

  for (let b = 0; b < bars.length; b++) {
    const px = bars[b].close;
    if (!(px > 0)) continue;

    const eq = equity(px);
    peak = Math.max(peak, eq);
    if (peak > 0) maxDd = Math.max(maxDd, (peak - eq) / peak);
    if (b % 240 === 0) curve.push({ t: bars[b].time, eq: r2(eq) });

    const fCost = frozen.reduce((s, l) => s + l.cost, 0);
    const fValue = lotValue(frozen, px);
    maxFrozenCost = Math.max(maxFrozenCost, fCost);
    maxFrozenLoss = Math.max(maxFrozenLoss, fCost - fValue);

    if (!grid) {
      // Start a new grid when cash allows and, if stock is frozen, only once
      // price has dropped the required distance below the freeze anchor.
      const principal = Math.min(c.gridPrincipal + rollover, cash);
      const capAllows = (principal + fCost) <= c.initialCapital * c.maxSymbolFraction + 1e-9;
      const reentryOk = freezeAnchor === null || px <= freezeAnchor * (1 - c.frozenReentryDrop);
      if (principal >= c.minOrder / c.entryFraction && capAllows && reentryOk) {
        grid = {
          levels: gridLevels(px, c.gridSize, c.gridHalf),
          index: c.gridHalf, cash: principal, profitCash: 0, lots: [],
        };
        rollover = 0; gridsOpened++;
        if (!buy(principal * c.entryFraction, px)) { grid = null; gridsOpened--; }
      }
      continue;
    }

    const i = grid.index;
    let side = null, target = i;
    if (i < n - 1 && px >= grid.levels[i + 1]) { side = 'SELL'; target = i + 1; }
    else if (i > 0 && px <= grid.levels[i - 1]) { side = 'BUY'; target = i - 1; }
    if (!side) continue;

    if (side === 'BUY') {
      const budget = grid.cash / (target + 1);
      if (!buy(budget, px)) continue;          // tranche below minimum: hold
      grid.index = target;
      if (target === 0) {
        // Lower boundary: the inventory is frozen and kept, not sold.
        freezeAnchor = px;
        for (const l of grid.lots) frozen.push({ qty: l.qty, cost: l.cost });
        rollover += grid.profitCash;
        grid = null; freezes++;
      }
    } else {
      const held = grid.lots.reduce((s, l) => s + l.qty, 0);
      let qty = held / (n - target);
      qty = Math.min(held, Math.max(qty, c.minOrder / px));
      if (held <= 1e-12 || qty * px < c.minOrder - 1e-9) continue;
      if (!sell(qty, px)) continue;            // profit_only blocked it: hold
      grid.index = target;
      if (target === n - 1) {
        rollover += grid.cash + grid.profitCash;
        cash += 0;
        // Any remaining inventory stays with the symbol, held, not dumped.
        for (const l of grid.lots) frozen.push({ qty: l.qty, cost: l.cost });
        grid = null; recoveries++;
      }
    }
  }

  const last = bars.at(-1).close;
  const first = bars[0].close;
  const frozenCost = frozen.reduce((s, l) => s + l.cost, 0);
  const frozenValue = lotValue(frozen, last);
  const activeCost = grid ? grid.lots.reduce((s, l) => s + l.cost, 0) : 0;
  const activeValue = grid ? lotValue(grid.lots, last) : 0;
  const finalEq = equity(last);
  const hold = c.initialCapital * (1 - c.feeRate) * (last / first);

  return {
    // The inequality the whole design rests on.
    harvestUsd: r2(harvest),
    frozenLossUsd: r2(frozenCost - frozenValue),
    activeLossUsd: r2(activeCost - activeValue),
    netUsd: r2(harvest - (frozenCost - frozenValue) - (activeCost - activeValue)),
    inequalityHolds: harvest > (frozenCost - frozenValue) + (activeCost - activeValue),

    finalUsd: r2(finalEq),
    returnPct: r4((finalEq / c.initialCapital - 1) * 100),
    holdUsd: r2(hold),
    holdReturnPct: r4((hold / c.initialCapital - 1) * 100),
    vsHoldPoints: r4((finalEq / c.initialCapital - 1) * 100 - (hold / c.initialCapital - 1) * 100),
    maxDrawdownPct: r4(maxDd * 100),

    // The metric trap, measured.
    roundTrips, wins, losses,
    winRate: roundTrips ? r4(wins / roundTrips) : null,
    avgWinUsd: wins ? r4(harvest / wins) : null,

    frozenCostUsd: r2(frozenCost), frozenValueUsd: r2(frozenValue),
    maxFrozenCostUsd: r2(maxFrozenCost), maxFrozenLossUsd: r2(maxFrozenLoss),
    frozenLots: frozen.length,
    cashUsd: r2(cash),
    gridsOpened, freezes, recoveries, buys, sells, blockedSells,
    feesPaid: r2(fees),
    priceChangePct: r4((last / first - 1) * 100),
    curve: curve.slice(-400),
  };
}

// ---------------------------------------------------------------------------
export async function measure({
  days = Number(process.env.GM_DAYS || 180),
  symbols = (process.env.GM_SYMBOLS || '').trim()
    ? process.env.GM_SYMBOLS.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    : ['XRPUSDT', 'KORUBUSDT', 'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT', 'AVAXUSDT', 'SUIUSDT'],
  split = Number(process.env.GM_SPLIT || 3),
  log = (...a) => console.log(...a),
  fetcher = fetch,
} = {}) {
  const dates = archiveDates(days);
  log(`GM start days=${days} symbols=${symbols.length} split=${split} k=${DGT_DEFAULTS.gridSize} m=${DGT_DEFAULTS.gridHalf} profitOnly=${DGT_DEFAULTS.profitOnly}`);
  const perSymbol = {};
  let files = 0, missing = 0, failed = 0;

  for (const symbol of symbols) {
    let bars = [], market = null;
    for (const date of dates) {
      try {
        const got = await fetchAnyDay(symbol, date, { fetcher, prefer: market });
        if (!got) { missing++; continue; }
        market = got.market; files++; bars = bars.concat(got.bars);
      } catch (e) { failed++; log(`GM warn ${symbol} ${date}: ${e.message}`); }
    }
    if (bars.length < 5000) { log(`GM skip ${symbol}: ${bars.length} bars`); continue; }
    bars.sort((a, b) => a.time - b.time);
    bars = bars.filter((b, k) => k === 0 || b.time !== bars[k - 1].time);

    const whole = simulateDGT(bars);
    if (!whole) continue;
    const t0 = bars[0].time, t1 = bars.at(-1).time, span = (t1 - t0) / split;
    const periods = [];
    for (let k = 0; k < split; k++) {
      const slice = bars.filter(b =>
        b.time >= t0 + k * span && (k === split - 1 ? true : b.time < t0 + (k + 1) * span));
      const res = simulateDGT(slice);
      periods.push(res ? {
        period: k + 1, returnPct: res.returnPct, holdReturnPct: res.holdReturnPct,
        harvestUsd: res.harvestUsd, frozenLossUsd: res.frozenLossUsd,
        netUsd: res.netUsd, inequalityHolds: res.inequalityHolds,
        winRate: res.winRate, freezes: res.freezes,
      } : { period: k + 1, returnPct: null });
    }
    perSymbol[symbol] = { market, bars: bars.length, whole, periods };
    log(`GM ${symbol} [${market}] price=${whole.priceChangePct}% ret=${whole.returnPct}% hold=${whole.holdReturnPct}% `
      + `harvest=$${whole.harvestUsd} frozenLoss=$${whole.frozenLossUsd} net=$${whole.netUsd} `
      + `holds=${whole.inequalityHolds} winRate=${whole.winRate} trips=${whole.roundTrips} `
      + `freezes=${whole.freezes} recov=${whole.recoveries} blockedSells=${whole.blockedSells} dd=${whole.maxDrawdownPct}%`);
    log(`GM_PERIODS ${symbol} ` + JSON.stringify(periods));
  }

  const names = Object.keys(perSymbol);
  const pick = f => names.map(x => f(perSymbol[x])).filter(Number.isFinite);
  const med = a => {
    if (!a.length) return null;
    const b = [...a].sort((x, y) => x - y);
    return b.length % 2 ? b[(b.length - 1) / 2] : (b[b.length / 2 - 1] + b[b.length / 2]) / 2;
  };
  const summary = {
    symbols: names.length,
    inequalityHeld: names.filter(x => perSymbol[x].whole.inequalityHolds),
    inequalityHeldEveryPeriod: names.filter(x =>
      perSymbol[x].periods.every(p => p.inequalityHolds === true)),
    medianHarvestUsd: r2(med(pick(v => v.whole.harvestUsd))),
    medianFrozenLossUsd: r2(med(pick(v => v.whole.frozenLossUsd))),
    medianNetUsd: r2(med(pick(v => v.whole.netUsd))),
    medianReturnPct: r4(med(pick(v => v.whole.returnPct))),
    medianHoldReturnPct: r4(med(pick(v => v.whole.holdReturnPct))),
    medianVsHoldPoints: r4(med(pick(v => v.whole.vsHoldPoints))),
    medianMaxDrawdownPct: r4(med(pick(v => v.whole.maxDrawdownPct))),
    medianWinRate: r4(med(pick(v => v.whole.winRate))),
    positiveCount: pick(v => v.whole.returnPct).filter(x => x > 0).length,
    beatHoldCount: pick(v => v.whole.vsHoldPoints).filter(x => x > 0).length,
  };
  log('GM summary ' + JSON.stringify(summary));
  log('GM files ' + JSON.stringify({ files, missing, failed }));
  return { perSymbol, summary, days, split };
}

// ---------------------------------------------------------------------------
export function selfTest() {
  const mk = prices => prices.map((p, i) => ({
    time: 1700000000000 + i * 60000, open: p, high: p * 1.0001, low: p * 0.9999,
    close: p, quoteVolume: 1000, takerBuyQuote: 600,
  }));

  assert.deepEqual(gridLevels(100, 0.03, 1).map(x => Number(x.toFixed(4))),
    [97.0874, 100, 103]);
  assert.equal(gridLevels(100, 0.03, 3).length, 7);

  // An oscillation wide enough to cross levels must harvest, and every closed
  // trip must be a win, because profit_only cannot sell at a loss.
  const osc = [];
  for (let c2 = 0; c2 < 40; c2++) {
    for (let i = 0; i < 60; i++) osc.push(100 * (1 + 0.05 * Math.sin(i / 9.5)));
  }
  const o = simulateDGT(mk(osc));
  assert(o.roundTrips > 0, 'an oscillation must produce round trips');
  assert.equal(o.losses, 0, 'profit_only makes a losing closed trip impossible');
  assert.equal(o.winRate, 1, 'so the win rate is 1 by construction, not by skill');
  assert(o.harvestUsd > 0, 'and the harvest is positive');

  // A decline past the lower boundary must FREEZE rather than sell, leaving an
  // unrealised loss that the win rate cannot see.
  const down = simulateDGT(mk(Array.from({ length: 3000 }, (_, i) => 100 * (1 - i * 0.0002))));
  assert(down.freezes >= 1, 'crossing the lower boundary must freeze inventory');
  assert(down.frozenLossUsd > 0, 'frozen stock must carry an unrealised loss');
  assert(down.losses === 0, 'and still not a single closed trip is a loss');
  assert(down.returnPct < 0, 'while the book itself is down');
  assert.equal(down.inequalityHolds, false, 'harvest cannot cover a deep decline');

  // The trap stated as an assertion: a 100% win rate alongside a losing book.
  assert(down.winRate === null || down.winRate === 1);
  assert(down.netUsd < 0);

  // A rally must recover cash at the upper boundary rather than freeze.
  const up = simulateDGT(mk(Array.from({ length: 3000 }, (_, i) => 100 * (1 + i * 0.0002))));
  assert(up.recoveries >= 1, 'crossing the upper boundary must recover capital');
  assert(up.returnPct > 0, 'a rally must make money');
  assert(up.vsHoldPoints < 0, 'but less than simply holding, since it sells into strength');

  // No leverage and no invented money anywhere.
  for (const res of [o, down, up]) {
    assert(res.cashUsd >= -1e-6, 'cash must never go negative');
    assert(res.finalUsd <= DGT_DEFAULTS.initialCapital * 20, 'no path may invent money');
  }

  // The symbol cap must bind: frozen cost plus a new principal cannot exceed it.
  assert(down.maxFrozenCostUsd <= DGT_DEFAULTS.initialCapital * DGT_DEFAULTS.maxSymbolFraction + DGT_DEFAULTS.gridPrincipal + 1,
    'frozen exposure must respect the per-symbol cap: ' + down.maxFrozenCostUsd);

  console.log('GRID-MEASURE self-test PASS: geometric levels, profit_only makes every closed trip a win, '
    + 'a decline freezes instead of selling, 100% win rate sits beside a losing book, '
    + 'a rally recovers capital but trails holding, no leverage, symbol cap binds');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--self-test')) selfTest();
  else {
    const d = process.argv.find(a => a.startsWith('--days='));
    measure(d ? { days: Number(d.split('=')[1]) } : {})
      .catch(e => { console.error(e); process.exitCode = 1; });
  }
}
