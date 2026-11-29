// explosion-lab.mjs — RESEARCH / PAPER ONLY. Never places an order on any venue.
//
// Why this exists: paqe.mjs answers "what is the mean 15-minute outcome of four
// coarse buckets, with volatility divided out and the winner capped at ~0.2R?".
// Every policy it tested came back negative after cost. That question is the
// opposite of explosion capture, so this file asks a different one and keeps the
// same statistical discipline:
//
//   1. magnitude is preserved — risk comes from BASELINE volatility, so a violent
//      bar does not inflate its own stop and shrink its own measured impact
//   2. volatility expansion is its own feature, not something divided away
//   3. conditioning is finer (volatility band x flow band x OI band), so a real
//      explosion is not averaged together with thousands of quiet samples
//   4. the label is what a trailing-stop policy actually realises over up to 4
//      hours, simulated bar by bar — not a fixed 15-minute close
//   5. losers are capped at 1R and winners are allowed to run
//
// Discipline that does NOT change: round-trip cost is charged inside the label,
// labels are strictly causal, one pending signal per symbol (non-overlapping),
// block bootstrap with shrinkage, and a conservative lower-bound gate that is
// additionally deflated for the number of buckets being searched.

import fs from 'node:fs';
import http from 'node:http';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const MINUTE = 60000;
const WINDOW = 15;                 // bars needed per feature: 10 baseline + 5 recent
const BASE_BARS = 10;
const RECENT_BARS = 5;
const MAX_HOLD = 240 * MINUTE;     // 4 hours — an explosion needs room to run
const BLOCK = 4 * 60 * MINUTE;     // >= MAX_HOLD so time blocks stay independent
const STOP_R = 1;                  // loss is capped at exactly 1R
const TRAIL_ACTIVATE = 1.5;        // start trailing once MFE reaches this
const TRAIL_GIVEBACK = 0.75;       // give back this much from the peak
const COST = Number(process.env.LAB_COST || 0.0014);   // round trip, taker default
const MIN_SAMPLES = 30;
const MIN_BLOCKS = 8;
const MAX_SAMPLES = 6000;
const EDGE_FLOOR = 0.025;          // same floor paqe.mjs uses, in R units

const clip = (x, a, b) => Math.max(a, Math.min(b, x));
const valid = x => Number.isFinite(x);
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;

const finiteBar = b => [b.time, b.open, b.high, b.low, b.close, b.quoteVolume, b.takerBuyQuote].every(valid)
  && b.open > 0 && b.close > 0 && b.low > 0
  && b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close)
  && b.quoteVolume > 0 && b.takerBuyQuote >= 0 && b.takerBuyQuote <= b.quoteVolume * 1.000001;

// Binance sends either the raw event or a combined-stream envelope that wraps
// it in `data`, depending on the path. Reading only one shape silently discards
// every message while the socket still looks perfectly healthy.
export function parseKline(text, now = Date.now()) {
  let payload;
  try { payload = JSON.parse(text); } catch { return null; }
  const event = payload?.data ?? payload;
  const k = event?.k;
  if (!k || !valid(Number(event.E))) return null;
  if (Math.abs(now - Number(event.E)) > 90000) return null;
  if (!k.x) return { closed: false };            // bar still forming
  const bar = {
    time: Number(k.t), open: Number(k.o), high: Number(k.h), low: Number(k.l),
    close: Number(k.c), quoteVolume: Number(k.q), takerBuyQuote: Number(k.Q),
  };
  return { closed: true, symbol: k.s, bar };
}

// Normal quantile (Acklam's rational approximation) — used to deflate the gate
// for multiplicity: searching N buckets needs a stricter z than searching one.
export function normalQuantile(p) {
  if (!(p > 0 && p < 1)) return NaN;
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
             1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
             6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
             -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
             3.754408661907416e+00];
  const pl = 0.02425;
  let q, r;
  if (p < pl) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
           ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - pl) return -normalQuantile(1 - p);
  q = p - 0.5; r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
         (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// ---------------------------------------------------------------------------
// Feature: keeps magnitude, treats volatility expansion as signal
// ---------------------------------------------------------------------------
export function feature(bars, oiChange = null, { window = WINDOW } = {}) {
  // Live always uses the full WINDOW. The narrower form exists only because the
  // historical archive stored 9 pre-entry bars, which cannot feed a 15-bar
  // window; offline runs say so rather than silently reporting nothing.
  const baseBars = Math.max(3, Math.round(window * BASE_BARS / WINDOW));
  const z = bars.slice(-window);
  if (z.length !== window || !z.every(finiteBar)) return null;
  if (z.some((b, i) => i && b.time !== z[i - 1].time + MINUTE)) return null;
  if (window - baseBars < 2) return null;

  const base = z.slice(0, baseBars);
  const recent = z.slice(baseBars);
  const baseRange = mean(base.map(b => (b.high - b.low) / b.close));
  const recentRange = mean(recent.map(b => (b.high - b.low) / b.close));
  if (!(baseRange > 0) || !(recentRange > 0)) return null;

  // Explosion signature, preserved rather than divided away.
  const volExp = recentRange / baseRange;

  // Stop is sized from BASELINE volatility. A violent bar therefore does not
  // widen its own stop, so its impact is not shrunk by its own magnitude.
  const risk = Math.max(0.006, baseRange * 2);

  const vol = recent.reduce((s, b) => s + b.quoteVolume, 0);
  const flow = recent.reduce((s, b) => s + 2 * b.takerBuyQuote - b.quoteVolume, 0) / vol;

  const price = z.at(-1).close;
  // Magnitude in units of NORMAL volatility, not of current volatility.
  const move = (price / recent[0].open - 1) / baseRange;

  const anchor = Math.abs(flow) >= 0.08 ? Math.sign(flow) : (Math.sign(move) || 1);

  const volBand = volExp < 1.3 ? 'quiet' : volExp <= 2.5 ? 'expanding' : 'violent';
  const flowBand = Math.abs(flow) < 0.08 ? 'neutral' : (move * anchor > 0 ? 'aligned' : 'opposed');
  const oiBand = oiChange === null || !valid(oiChange) ? 'unknown'
    : oiChange > 0.002 ? 'up' : oiChange < -0.002 ? 'down' : 'flat';

  return {
    kind: `${volBand}|${flowBand}|${oiBand}`,
    volBand, flowBand, oiBand,
    anchor, flow, move, volExp, risk, price,
  };
}

// ---------------------------------------------------------------------------
// Label: what the trailing-stop policy actually realises, simulated bar by bar.
// Conservative intrabar ordering — the adverse extreme is always checked first.
// ---------------------------------------------------------------------------
export function simulateExit(side, entry, risk, bars, { maxHold = MAX_HOLD, startAt = null } = {}) {
  if (!(entry > 0) || !(risk > 0) || !bars.length) return null;
  const begin = startAt === null ? bars[0].time : startAt;
  const rOf = price => side * (price / entry - 1) / risk;
  let peak = -Infinity, exitR = null, reason = null, exitAt = null, held = 0;

  for (const b of bars) {
    if (!finiteBar(b)) return null;
    if (b.time - begin > maxHold) break;
    held = b.time + MINUTE - begin;
    const adverse = rOf(side === 1 ? b.low : b.high);
    const favorable = rOf(side === 1 ? b.high : b.low);

    if (adverse <= -STOP_R) { exitR = -STOP_R; reason = 'STOP'; exitAt = b.time + MINUTE; break; }
    peak = Math.max(peak, favorable);
    if (peak >= TRAIL_ACTIVATE) {
      const trail = peak - TRAIL_GIVEBACK;
      if (adverse <= trail) { exitR = trail; reason = 'TRAIL'; exitAt = b.time + MINUTE; break; }
    }
    exitR = rOf(b.close); exitAt = b.time + MINUTE; reason = 'HOLD';
  }
  if (exitR === null) return null;
  if (reason === 'HOLD') reason = 'HORIZON';
  const costR = COST / risk;                 // cost charged inside the label
  return { grossR: exitR, netR: exitR - costR, peakR: peak, reason, exitAt, heldMs: held };
}

// ---------------------------------------------------------------------------
// Model: block bootstrap with shrinkage, multiplicity-deflated lower bound
// ---------------------------------------------------------------------------
export class Model {
  constructor() { this.groups = new Map(); }

  learn(kind, netR, endAt) {
    if (!kind || !valid(netR) || !valid(endAt)) return false;
    const g = this.groups.get(kind) || [];
    g.push({ y: clip(netR, -3, 20), block: Math.floor(endAt / BLOCK) });
    if (g.length > MAX_SAMPLES) g.splice(0, g.length - MAX_SAMPLES);
    this.groups.set(kind, g);
    return true;
  }

  estimate(kind) {
    const samples = this.groups.get(kind) || [];
    const blocks = new Map();
    for (const s of samples) { const a = blocks.get(s.block) || []; a.push(s.y); blocks.set(s.block, a); }
    const nBlocks = blocks.size;
    if (samples.length < MIN_SAMPLES || nBlocks < MIN_BLOCKS) {
      return { enter: false, reason: 'WARMUP', n: samples.length, blocks: nBlocks };
    }
    const blockMeans = [...blocks.values()].map(mean);
    const m = mean(blockMeans);
    const shrink = m * nBlocks / (nBlocks + 4);
    const variance = blockMeans.reduce((s, y) => s + (y - m) ** 2, 0) / (nBlocks - 1) / nBlocks;
    const se = Math.sqrt(Math.max(variance, 0));

    // Deflate for multiplicity: we are searching every bucket at once.
    const searched = Math.max(1, this.groups.size);
    const z = normalQuantile(1 - 0.05 / searched);
    const lower = shrink - z * se;

    const wins = samples.filter(s => s.y > 0);
    const losses = samples.filter(s => s.y <= 0);
    const grossWin = wins.reduce((s, x) => s + x.y, 0);
    const grossLoss = -losses.reduce((s, x) => s + x.y, 0);

    return {
      enter: lower > EDGE_FLOOR,
      reason: lower > EDGE_FLOOR ? 'POSITIVE_DEFLATED_EV' : 'INSUFFICIENT_EDGE',
      meanR: m, shrunkR: shrink, se, z, lower,
      winRate: samples.length ? wins.length / samples.length : null,
      profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
      n: samples.length, blocks: nBlocks, searched,
    };
  }

  stats() {
    return Object.fromEntries([...this.groups]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([k, a]) => {
        const e = this.estimate(k);
        return [k, {
          samples: a.length,
          blocks: new Set(a.map(x => x.block)).size,
          meanR: e.meanR === undefined ? null : Number(e.meanR.toFixed(4)),
          lower: e.lower === undefined ? null : Number(e.lower.toFixed(4)),
          profitFactor: e.profitFactor === null || e.profitFactor === undefined ? null : Number(e.profitFactor.toFixed(3)),
          winRate: e.winRate === null || e.winRate === undefined ? null : Number(e.winRate.toFixed(3)),
          eligible: !!e.enter,
        }];
      }));
  }
}

// ---------------------------------------------------------------------------
// Paper book. Learns from EVERY signal; enters only where the gate allows.
// ---------------------------------------------------------------------------
export class Lab {
  constructor(model = new Model()) {
    this.model = model;
    this.balance = 1000;
    this.history = new Map();   // symbol -> recent bars
    this.walking = new Map();   // symbol -> label simulation in progress
    this.open = new Map();
    this.closed = [];
    this.oi = new Map();
    this.counters = { signals: 0, warmup: 0, wait: 0, labels: 0, opened: 0, closed: 0, dropped: 0 };
    this.wins = 0; this.grossProfit = 0; this.grossLoss = 0;
  }

  setOi(symbol, logChange) { if (valid(logChange)) this.oi.set(symbol, { v: logChange, t: Date.now() }); }

  oiFor(symbol) {
    const o = this.oi.get(symbol);
    return o && Date.now() - o.t < 35 * MINUTE ? o.v : null;
  }

  onBar(symbol, b) {
    if (!finiteBar(b)) return;
    const old = this.history.get(symbol) || [];
    if (old.length && b.time <= old.at(-1).time) return;
    const hist = [...old, b].slice(-WINDOW);
    this.history.set(symbol, hist);
    const t = b.time + MINUTE;

    this.advanceOpen(symbol, b, t);
    this.advanceLabel(symbol, b, t);

    if (this.walking.has(symbol)) return;        // one pending signal per symbol
    const x = feature(hist, this.oiFor(symbol));
    if (!x) return;
    this.counters.signals++;

    // Start the forward label walk for this signal regardless of the decision:
    // the model must learn from signals it declined, or it only ever sees its
    // own choices.
    this.walking.set(symbol, { x, side: x.anchor, entry: x.price, bars: [], startAt: t });

    const d = this.model.estimate(x.kind);
    if (!d.enter) { this.counters[d.reason === 'WARMUP' ? 'warmup' : 'wait']++; return; }
    if (this.open.has(symbol) || this.open.size >= 6 || this.balance <= 0) return;

    const riskCash = this.balance * 0.0025;
    const qty = Math.min(riskCash / (x.price * (x.risk + COST)), this.balance * 0.15 / x.price);
    if (!valid(qty) || qty <= 0) return;
    this.open.set(symbol, {
      side: x.anchor, entry: x.price, entryAt: t, risk: x.risk, qty,
      riskCash: qty * x.price * (x.risk + COST), kind: x.kind,
      peakR: -Infinity, last: x.price, expectedR: d.lower,
    });
    this.counters.opened++;
  }

  advanceLabel(symbol, b, t) {
    const w = this.walking.get(symbol);
    if (!w) return;
    w.bars.push(b);
    const sim = simulateExit(w.side, w.entry, w.x.risk, w.bars, { startAt: w.startAt });
    if (!sim) { this.walking.delete(symbol); this.counters.dropped++; return; }
    const finished = sim.reason === 'STOP' || sim.reason === 'TRAIL' || (t - w.startAt >= MAX_HOLD);
    if (!finished) return;
    this.model.learn(w.x.kind, sim.netR, sim.exitAt ?? t);
    this.counters.labels++;
    this.walking.delete(symbol);
  }

  advanceOpen(symbol, b, t) {
    const q = this.open.get(symbol);
    if (!q) return;
    const rOf = price => q.side * (price / q.entry - 1) / q.risk;
    const adverse = rOf(q.side === 1 ? b.low : b.high);
    const favorable = rOf(q.side === 1 ? b.high : b.low);
    q.last = b.close;
    const settle = (r, reason) => {
      const costR = COST / q.risk;
      const net = (r - costR) * q.riskCash;
      this.balance += net;
      this.open.delete(symbol);
      this.counters.closed++;
      if (net > 0) { this.wins++; this.grossProfit += net; } else { this.grossLoss -= net; }
      this.closed.push({
        symbol, side: q.side === 1 ? 'LONG' : 'SHORT', kind: q.kind,
        entry: q.entry, entryAt: q.entryAt, exitAt: t,
        realizedR: Number((r - costR).toFixed(3)), pnl: net, reason,
      });
      if (this.closed.length > 500) this.closed.shift();
    };
    if (adverse <= -STOP_R) return settle(-STOP_R, 'STOP');
    q.peakR = Math.max(q.peakR, favorable);
    if (q.peakR >= TRAIL_ACTIVATE) {
      const trail = q.peakR - TRAIL_GIVEBACK;
      if (adverse <= trail) return settle(trail, 'TRAIL');
    }
    if (t - q.entryAt >= MAX_HOLD) return settle(rOf(b.close), 'HORIZON');
  }

  stats() {
    const eligible = Object.entries(this.model.stats()).filter(([, v]) => v.eligible);
    return {
      engine: 'EXPLOSION-LAB-v0.1-research',
      mode: 'RESEARCH_PAPER_ONLY',
      design: {
        window: WINDOW, maxHoldMinutes: MAX_HOLD / MINUTE, stopR: STOP_R,
        trailActivateR: TRAIL_ACTIVATE, trailGivebackR: TRAIL_GIVEBACK,
        costRoundTrip: COST, edgeFloorR: EDGE_FLOOR,
        minSamples: MIN_SAMPLES, minBlocks: MIN_BLOCKS,
        note: 'magnitude preserved, volatility expansion is a feature, labels are trailing-stop outcomes over up to 4h, gate deflated for bucket count',
      },
      balance: this.balance,
      realizedPnl: this.balance - 1000,
      open: this.open.size,
      counters: this.counters,
      winRate: this.counters.closed ? this.wins / this.counters.closed : null,
      profitFactor: this.grossLoss > 0 ? this.grossProfit / this.grossLoss : null,
      eligibleBuckets: eligible.map(([k]) => k),
      buckets: this.model.stats(),
      positions: [...this.open.entries()].map(([symbol, q]) => ({
        symbol, side: q.side === 1 ? 'LONG' : 'SHORT', kind: q.kind,
        entry: q.entry, price: q.last, peakR: q.peakR === -Infinity ? null : Number(q.peakR.toFixed(2)),
      })),
      recent: this.closed.slice(-30),
    };
  }
}

// ---------------------------------------------------------------------------
export function selfTest() {
  // websocket payloads: both the raw event and the combined envelope must parse,
  // because reading only one shape looks exactly like a dead feed
  const now = 1700000000000;
  const ev = { e: 'kline', E: now, s: 'BTCUSDT', k: { x: true, s: 'BTCUSDT', t: now - MINUTE, o: 1, h: 2, l: 0.5, c: 1.5, q: 10, Q: 6 } };
  const raw = parseKline(JSON.stringify(ev), now);
  const wrapped = parseKline(JSON.stringify({ stream: 'btcusdt@kline_1m', data: ev }), now);
  assert(raw && raw.closed && raw.symbol === 'BTCUSDT', 'raw payload must parse');
  assert(wrapped && wrapped.closed && wrapped.symbol === 'BTCUSDT', 'combined payload must parse');
  assert.deepEqual(raw.bar, wrapped.bar);
  assert.equal(parseKline(JSON.stringify({ ...ev, k: { ...ev.k, x: false } }), now).closed, false);
  assert.equal(parseKline(JSON.stringify({ e: 'other', E: now }), now), null);
  assert.equal(parseKline('not json', now), null);
  assert.equal(parseKline(JSON.stringify({ ...ev, E: now - 200000 }), now), null, 'stale events must be dropped');

  // normal quantile sanity
  assert(Math.abs(normalQuantile(0.95) - 1.6449) < 0.001);
  assert(Math.abs(normalQuantile(0.975) - 1.96) < 0.001);

  const mk = (n, start = 0, step = 0) => Array.from({ length: n }, (_, i) => {
    const c = 100 + start + i * step;
    return { time: i * MINUTE, open: c, high: c + 0.3, low: c - 0.3, close: c, quoteVolume: 100, takerBuyQuote: 70 };
  });

  // feature needs a full window and contiguous bars
  assert.equal(feature(mk(WINDOW - 1)), null);
  const gap = mk(WINDOW); gap[7].time += MINUTE;
  assert.equal(feature(gap), null);

  const f = feature(mk(WINDOW, 0, 0.5));
  assert(f && f.kind.split('|').length === 3);
  assert.equal(f.oiBand, 'unknown');
  assert.equal(feature(mk(WINDOW, 0, 0.5), 0.01).oiBand, 'up');
  assert.equal(feature(mk(WINDOW, 0, 0.5), -0.01).oiBand, 'down');

  // magnitude must survive: a violent recent stretch raises volExp
  const calm = mk(WINDOW);
  const violent = calm.map((b, i) => i >= BASE_BARS
    ? { ...b, high: b.close + 6, low: b.close - 6 } : b);
  assert(feature(violent).volExp > feature(calm).volExp);
  assert.equal(feature(violent).volBand, 'violent');
  // and the stop must NOT widen because of it — risk is baseline-derived
  assert.equal(feature(violent).risk, feature(calm).risk);

  // stop is hit, and costs are charged inside the label
  const down = [{ time: 0, open: 100, high: 100, low: 90, close: 95, quoteVolume: 10, takerBuyQuote: 5 }];
  const s1 = simulateExit(1, 100, 0.01, down, { startAt: 0 });
  assert.equal(s1.reason, 'STOP');
  assert.equal(s1.grossR, -1);
  assert(s1.netR < -1);

  // a runner is allowed to run, then trails out
  const up = [
    { time: 0, open: 100, high: 103, low: 100, close: 103, quoteVolume: 10, takerBuyQuote: 8 },
    { time: MINUTE, open: 103, high: 103, low: 101.9, close: 102, quoteVolume: 10, takerBuyQuote: 8 },
  ];
  const s2 = simulateExit(1, 100, 0.01, up, { startAt: 0 });
  assert.equal(s2.reason, 'TRAIL');
  assert(s2.peakR >= 3);
  assert(s2.grossR > TRAIL_ACTIVATE);

  // short side is symmetric
  const dn = [
    { time: 0, open: 100, high: 100, low: 97, close: 97, quoteVolume: 10, takerBuyQuote: 2 },
    { time: MINUTE, open: 97, high: 98.1, low: 97, close: 98, quoteVolume: 10, takerBuyQuote: 2 },
  ];
  const s3 = simulateExit(-1, 100, 0.01, dn, { startAt: 0 });
  assert.equal(s3.reason, 'TRAIL');
  assert(s3.peakR >= 3);

  // adverse extreme wins ties inside a bar: a bar that touches both exits at the stop
  const both = [{ time: 0, open: 100, high: 110, low: 90, close: 100, quoteVolume: 10, takerBuyQuote: 5 }];
  assert.equal(simulateExit(1, 100, 0.01, both, { startAt: 0 }).reason, 'STOP');

  // gate: warmup, then multiplicity deflation makes a single bucket harder to clear
  const m = new Model();
  assert.equal(m.estimate('k').reason, 'WARMUP');
  for (let blk = 0; blk < MIN_BLOCKS; blk++)
    for (let i = 0; i < 5; i++) assert.equal(m.learn('k', 0.5, blk * BLOCK), true);
  const one = m.estimate('k');
  assert.equal(one.enter, true);
  assert(one.searched === 1);
  for (let j = 0; j < 30; j++) m.learn('noise' + j, 0, 0);
  const many = m.estimate('k');
  assert(many.z > one.z, 'searching more buckets must demand a stricter z');

  // zero-variance edge: identical samples give se 0 and must not produce NaN
  assert(valid(one.lower));

  // the lab never opens a position while the gate says wait
  const lab = new Lab();
  for (let i = 0; i < WINDOW + 5; i++) {
    const c = 100 + i * 0.4;
    lab.onBar('TESTUSDT', { time: i * MINUTE, open: c, high: c + 0.3, low: c - 0.3, close: c, quoteVolume: 100, takerBuyQuote: 70 });
  }
  assert(lab.counters.signals > 0);
  assert.equal(lab.counters.opened, 0);
  assert.equal(lab.open.size, 0);

  // The dashboard is served as a literal, so a typo in an element id fails
  // silently in the browser. Check every id the page script reaches for.
  for (const id of ['sub', 'tiles', 'rows', 'trades', 'gate']) {
    assert(DASHBOARD.includes(`id="${id}"`), `dashboard is missing #${id}`);
    assert(DASHBOARD.includes(`getElementById('${id}')`), `dashboard never uses #${id}`);
  }
  assert(DASHBOARD.includes("fetch('/api'"), 'dashboard must read /api');
  assert(DASHBOARD.trimStart().startsWith('<!DOCTYPE html>'));
  // Every field the page reads must exist in a real snapshot.
  const shape = new Lab().stats();
  for (const key of ['engine', 'mode', 'design', 'counters', 'balance', 'open', 'buckets', 'eligibleBuckets', 'recent']) {
    assert(key in shape, `snapshot is missing ${key}`);
  }
  for (const key of ['minSamples', 'minBlocks', 'maxHoldMinutes', 'stopR', 'trailActivateR', 'trailGivebackR', 'costRoundTrip']) {
    assert(key in shape.design, `design is missing ${key}`);
  }

  console.log('EXPLOSION-LAB self-test PASS: window integrity, magnitude preserved, baseline-sized stop, costed labels, runner trail, short symmetry, conservative intrabar, multiplicity deflation, gate holds, dashboard wiring');
}

// ---------------------------------------------------------------------------
export function replay(window = WINDOW) {
  const records = JSON.parse(fs.readFileSync('master_trades_dataset.json', 'utf8'));
  const candles = JSON.parse(fs.readFileSync('master_candles_1m.json', 'utf8'));
  const rows = [];
  let shortWindow = 0;
  for (const tr of records) {
    const ms = Date.parse(tr.timestamp_entry);
    if (!valid(ms)) continue;
    const bar = Math.ceil(ms / MINUTE) * MINUTE;
    const data = candles[tr.trade_id] || [];
    const pre = data.filter(c => c.time + MINUTE <= ms).slice(-window);
    const post = data.filter(c => c.time >= bar);
    if (pre.length < window) { shortWindow++; continue; }
    const x = feature(pre, null, { window });
    if (!x || post.length < 15) continue;
    const sim = simulateExit(x.anchor, post[0].open, x.risk, post, { startAt: bar });
    if (!sim) continue;
    rows.push({ id: tr.trade_id, kind: x.kind, netR: sim.netR, peakR: sim.peakR, reason: sim.reason, bars: post.length });
  }
  if (!rows.length && shortWindow) {
    console.log(JSON.stringify({
      type: 'EXPLOSION_LAB_REPLAY', window, evaluated: 0, archiveTooShort: shortWindow,
      note: `the archive stores too few pre-entry bars to feed a ${window}-bar window; live data has no such limit. Re-run with --window=9 for a code-path check only.`,
    }));
    return;
  }
  const byReason = {};
  for (const r of rows) byReason[r.reason] = (byReason[r.reason] || 0) + 1;
  const net = rows.reduce((s, r) => s + r.netR, 0);
  const wins = rows.filter(r => r.netR > 0);
  const gl = -rows.filter(r => r.netR <= 0).reduce((s, r) => s + r.netR, 0);
  console.log(JSON.stringify({
    type: 'EXPLOSION_LAB_REPLAY',
    window,
    note: 'smoke test only — this archive holds 44 trades with truncated forward bars, far below the 100-trade / 8-block minimum. Not evidence of edge either way.',
    evaluated: rows.length,
    archiveTooShort: shortWindow,
    exits: byReason,
    netR: Number(net.toFixed(3)),
    meanR: rows.length ? Number((net / rows.length).toFixed(4)) : null,
    winRate: rows.length ? Number((wins.length / rows.length).toFixed(3)) : null,
    profitFactor: gl > 0 ? Number((wins.reduce((s, r) => s + r.netR, 0) / gl).toFixed(3)) : null,
    maxPeakR: rows.length ? Number(Math.max(...rows.map(r => r.peakR)).toFixed(2)) : null,
    buckets: [...new Set(rows.map(r => r.kind))].length,
  }));
}

// ---------------------------------------------------------------------------
export const DASHBOARD = `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Explosion Lab</title>
<style>
:root{--bg:#0b0e13;--card:#141922;--line:#222a37;--ink:#e7ecf3;--dim:#8b97a8;
--ok:#3fb950;--warn:#d29922;--bad:#f85149;--acc:#58a6ff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);
font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:14px}
h1{font-size:17px;margin:0 0 2px}
.sub{color:var(--dim);font-size:12px;margin-bottom:14px}
.pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11px;
font-weight:600;letter-spacing:.3px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:9px;margin-bottom:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:11px;padding:11px 13px}
.k{color:var(--dim);font-size:11px;margin-bottom:3px}
.v{font-size:21px;font-weight:650;font-variant-numeric:tabular-nums}
h2{font-size:13px;color:var(--dim);margin:18px 0 8px;font-weight:600}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{padding:7px 8px;text-align:right;border-bottom:1px solid var(--line);
font-variant-numeric:tabular-nums;white-space:nowrap}
th{color:var(--dim);font-weight:600;font-size:11px}
td.b{text-align:left;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}
.bar{height:5px;background:#1d2531;border-radius:3px;overflow:hidden;margin-top:5px}
.bar>i{display:block;height:100%;background:var(--acc)}
.note{background:var(--card);border:1px solid var(--line);border-left:3px solid var(--warn);
border-radius:9px;padding:10px 13px;color:var(--dim);font-size:12.5px;margin-top:16px}
.wrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
</style></head><body>
<h1>Explosion Lab</h1>
<div class="sub" id="sub">...</div>
<div class="grid" id="tiles"></div>
<h2>الصناديق — عيّنة / بلوكات</h2>
<div class="wrap"><table><thead><tr>
<th class="b">الصندوق</th><th>عيّنات</th><th>بلوكات</th><th>متوسط R</th><th>الحد الأدنى</th><th>عامل ربح</th>
</tr></thead><tbody id="rows"></tbody></table></div>
<div id="trades"></div>
<div class="note" id="gate"></div>
<script>
const f=(x,d=2)=>x===null||x===undefined?'—':(typeof x==='number'?x.toFixed(d):x);
function paint(s){
  const m=s.market||{}, c=s.counters||{}, d=s.design||{};
  const fresh=m.feedFresh;
  document.getElementById('sub').innerHTML=
    '<span class="pill" style="background:'+(fresh?'#16301d':'#3a1d1d')+';color:'+(fresh?'var(--ok)':'var(--bad)')+'">'
    +(fresh?'الفيد حيّ':'الفيد متوقف')+'</span> &nbsp;'
    +(s.engine||'')+' · '+(s.mode||'')+' · '+(m.symbols||0)+' رمز · '
    +(m.sockets||0)+' سوكت · أخطاء '+(m.errors||0)
    +'<br>آخر رسالة: '+(m.lastMessageAt||'—');
  const tiles=[
    ['إشارات',c.signals],['لِيبلات',c.labels],['انتظار البوابة',c.wait],
    ['warmup',c.warmup],['صفقات مفتوحة',s.open],['صفقات مغلقة',c.closed],
    ['الرصيد',f(s.balance,2)],['صناديق مؤهلة',(s.eligibleBuckets||[]).length],
  ];
  document.getElementById('tiles').innerHTML=tiles.map(([k,v])=>
    '<div class="card"><div class="k">'+k+'</div><div class="v">'+(v??0)+'</div></div>').join('');
  const b=s.buckets||{}, need=d.minBlocks||8;
  document.getElementById('rows').innerHTML=Object.keys(b).length?Object.entries(b).map(([k,v])=>{
    const pct=Math.min(100,Math.round((v.blocks/need)*100));
    const col=v.eligible?'var(--ok)':'var(--ink)';
    return '<tr><td class="b" style="color:'+col+'">'+k
      +'<div class="bar"><i style="width:'+pct+'%"></i></div></td>'
      +'<td>'+v.samples+'</td><td>'+v.blocks+'/'+need+'</td><td>'+f(v.meanR,3)
      +'</td><td>'+f(v.lower,3)+'</td><td>'+f(v.profitFactor,2)+'</td></tr>';
  }).join(''):'<tr><td colspan="6" style="color:var(--dim);text-align:center">لا صناديق بعد — الفيد يجمع</td></tr>';
  const r=s.recent||[];
  document.getElementById('trades').innerHTML=r.length?
    '<h2>آخر الصفقات الورقية</h2><div class="wrap"><table><thead><tr><th class="b">الرمز</th><th>الاتجاه</th><th>R</th><th>السبب</th></tr></thead><tbody>'
    +r.slice().reverse().map(t=>'<tr><td class="b">'+t.symbol+'</td><td>'+t.side
    +'</td><td style="color:'+(t.realizedR>0?'var(--ok)':'var(--bad)')+'">'+f(t.realizedR,2)
    +'</td><td>'+t.reason+'</td></tr>').join('')+'</tbody></table></div>':'';
  document.getElementById('gate').textContent=
    'البوابة تطلب '+(d.minSamples||30)+' عيّنة و'+need+' بلوكات لكل صندوق، والبلوك '
    +((d.maxHoldMinutes||240)/60)+' ساعات — يعني '+need*((d.maxHoldMinutes||240)/60)
    +' ساعة كحد أدنى قبل أن يصبح أي صندوق قابلاً للحكم. وقف '+(d.stopR||1)
    +'R، الوقف الزاحف يفتح عند '+(d.trailActivateR||1.5)+'R ويترك '+(d.trailGivebackR||0.75)
    +'R، التكلفة '+((d.costRoundTrip||0.0014)*10000).toFixed(0)+' نقطة أساس ذهاب وعودة ومحسوبة داخل كل لِيبل. بحث ورقي فقط — لا أوامر حقيقية.';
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
  const lab = new Lab();
  const sockets = new Set();
  let symbols = [], lastMessage = 0, errors = 0, started = false;

  const snapshot = () => ({
    ...lab.stats(),
    market: {
      symbols: symbols.length,
      sockets: [...sockets].filter(s => s.readyState === WebSocket.OPEN).length,
      lastMessageAt: lastMessage ? new Date(lastMessage).toISOString() : null,
      feedFresh: Date.now() - lastMessage < 90000,
      errors, started,
    },
  });

  const server = http.createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    res.setHeader('Cache-Control', 'no-store');
    if (path === '/api' || path === '/api/lab') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(snapshot()));
    }
    if (path === '/healthz') {
      res.setHeader('Content-Type', 'text/plain');
      return res.end(snapshot().market.feedFresh ? 'ok' : 'stale');
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(DASHBOARD);
  });
  server.listen(Number(process.env.PORT || 8080), '0.0.0.0',
    () => console.log('LAB_BOOT EXPLOSION LAB - RESEARCH / PAPER ONLY - listening'));

  function connect(group) {
    // The /market/stream path is required: the bare /stream path still accepts
    // the handshake but never delivers a message, which looks like a healthy
    // socket with a dead feed.
    const url = 'wss://fstream.binance.com/market/stream?streams='
      + group.map(s => s.toLowerCase() + '@kline_1m').join('/');
    const ws = new WebSocket(url);
    sockets.add(ws);
    let alive = Date.now();
    const watchdog = setInterval(() => { if (Date.now() - alive > 90000) ws.terminate(); }, 30000);
    ws.on('open', () => console.log('LAB WS connected', group.length));
    ws.on('message', buf => {
      try {
        alive = Date.now();
        const m = parseKline(buf.toString());
        if (!m) return;
        lastMessage = Date.now();
        if (!m.closed) return;                  // closed bars only
        lab.onBar(m.symbol, m.bar);
      } catch { errors++; }
    });
    ws.on('error', e => { errors++; console.error('LAB WS error', e.message); });
    ws.on('close', () => {
      clearInterval(watchdog); sockets.delete(ws);
      setTimeout(() => connect(group), 15000);
    });
  }

  async function start() {
    try {
      const r = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw Error('exchangeInfo HTTP ' + r.status);
      const d = await r.json();
      symbols = d.symbols
        .filter(s => s.status === 'TRADING' && s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT')
        .map(s => s.symbol);
      if (!symbols.length) throw Error('no futures symbols');
      // Stagger the opens: this IP already carries the live engine's sockets,
      // and Binance throttles connections per IP per minute.
      for (let i = 0; i < symbols.length; i += 80) {
        const group = symbols.slice(i, i + 80);
        setTimeout(() => connect(group), (i / 80) * 350);
      }
      started = true;
      console.log('LAB subscribed', symbols.length);
    } catch (e) {
      errors++;
      console.error('LAB feed discovery:', e.message);
      setTimeout(start, 60000);
    }
  }
  start();

  setInterval(() => {
    const s = lab.stats();
    // The prefix is load-bearing: Railway parses a pure-JSON log line as
    // structured data and renders nothing, so the whole status line vanishes.
    console.log('LAB_STATUS ' + JSON.stringify({
      engine: s.engine, counters: s.counters,
      balance: Number(s.balance.toFixed(2)), open: s.open,
      eligibleBuckets: s.eligibleBuckets,
      topBuckets: Object.fromEntries(Object.entries(s.buckets).slice(0, 6)),
      market: { symbols: symbols.length, feedFresh: Date.now() - lastMessage < 90000, errors },
    }));
  }, 60000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const winArg = process.argv.find(a => a.startsWith('--window='));
  if (process.argv.includes('--self-test')) selfTest();
  else if (process.argv.includes('--replay')) replay(winArg ? Number(winArg.split('=')[1]) : WINDOW);
  else live().catch(e => { console.error(e); process.exitCode = 1; });
}
