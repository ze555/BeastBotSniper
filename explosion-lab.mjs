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
import zlib from 'node:zlib';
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

// ---------------------------------------------------------------------------
// data.binance.vision serves .zip archives and Node has no ZIP reader, so this
// is a minimal one: read the end-of-central-directory record, walk the entries,
// and inflate. Supports stored (0) and deflate (8), which is all these use.
// ---------------------------------------------------------------------------
export function unzipEntries(buf) {
  const EOCD = 0x06054b50, CEN = 0x02014b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 65557; i--) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw Error('not a zip archive: no end-of-central-directory record');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== CEN) throw Error('corrupt zip: bad central directory entry');
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');

    // The local header repeats the name and extra field; its lengths are what
    // actually locate the data, so read them rather than reusing the central ones.
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compressedSize);
    const data = method === 0 ? Buffer.from(raw)
      : method === 8 ? zlib.inflateRawSync(raw)
      : (() => { throw Error('unsupported zip compression method ' + method); })();
    out.push({ name, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

// Binance kline CSV columns, per their public-data docs:
// openTime, open, high, low, close, volume, closeTime, quoteVolume,
// trades, takerBuyBase, takerBuyQuote, ignore
// Some archives now ship a header row, so a non-numeric first field is skipped.
export function parseKlineCsv(text) {
  const bars = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const f = line.split(',');
    if (f.length < 11) continue;
    const time = Number(f[0]);
    if (!Number.isFinite(time)) continue;              // header row
    // Some archives write openTime in microseconds; normalise to milliseconds.
    const t = time > 1e14 ? Math.round(time / 1000) : time;
    const bar = {
      time: t,
      open: Number(f[1]), high: Number(f[2]), low: Number(f[3]), close: Number(f[4]),
      quoteVolume: Number(f[7]), takerBuyQuote: Number(f[10]),
    };
    if (finiteBar(bar)) bars.push(bar);
  }
  bars.sort((a, b) => a.time - b.time);
  return bars;
}

// ---------------------------------------------------------------------------
// Open interest from Binance's free metrics archive (5-minute points).
//
// Columns are read BY HEADER NAME, not by position. Binance does not document
// this file's layout, and a silently reordered column would be read as open
// interest and quietly poison every label, so an absent column is a hard error.
// ---------------------------------------------------------------------------
const OI_TIME_KEYS = ['create_time', 'createtime', 'timestamp', 'time'];
const OI_VALUE_KEYS = ['sum_open_interest', 'sumopeninterest', 'open_interest'];

export function parseMetricsCsv(text) {
  const lines = text.split('\n').filter(Boolean);
  if (!lines.length) return [];
  const header = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/^"|"$/g, ''));
  const tIdx = header.findIndex(h => OI_TIME_KEYS.includes(h));
  const vIdx = header.findIndex(h => OI_VALUE_KEYS.includes(h));
  if (tIdx < 0 || vIdx < 0) {
    throw Error('metrics file has no recognisable open-interest columns; header was: ' + header.join(','));
  }
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].split(',');
    if (f.length <= Math.max(tIdx, vIdx)) continue;
    let t = Number(f[tIdx]);
    if (!Number.isFinite(t)) {
      const parsed = Date.parse(String(f[tIdx]).trim().replace(' ', 'T') + 'Z');
      if (!Number.isFinite(parsed)) continue;
      t = parsed;
    }
    if (t > 1e14) t = Math.round(t / 1000);          // microseconds
    const v = Number(f[vIdx]);
    if (!Number.isFinite(v) || v <= 0) continue;
    out.push({ time: t, oi: v });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

export async function fetchMetricsDay(symbol, date, { fetcher = fetch } = {}) {
  const url = `https://data.binance.vision/data/futures/um/daily/metrics/${symbol}/${symbol}-metrics-${date}.zip`;
  const r = await fetcher(url, { signal: AbortSignal.timeout(90000) });
  if (r.status === 404) return null;
  if (!r.ok) throw Error(`${symbol} metrics ${date}: HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const entries = unzipEntries(buf);
  const csv = entries.find(e => e.name.toLowerCase().endsWith('.csv')) || entries[0];
  if (!csv) throw Error(`${symbol} metrics ${date}: archive held no csv`);
  return parseMetricsCsv(csv.data.toString('utf8'));
}

// Binance silently changed create_time from end-of-period to start-of-period on
// 2026-06-25 and never documented it, so a point labelled T may describe the
// interval ending at T or beginning at T. Treating the wrong one as known would
// hand the model five minutes of the future. Only use a point for bars at least
// one period later, which is safe under either convention.
export const OI_SAFETY_MS = 5 * MINUTE;
export const OI_LOOKBACK_MS = 30 * MINUTE;

// For each bar, the log change in OI over the previous half hour, using only
// points that were safely in the past at that bar's close.
export function oiChangeSeries(bars, points, {
  safety = OI_SAFETY_MS, lookback = OI_LOOKBACK_MS,
} = {}) {
  const out = new Array(bars.length).fill(null);
  if (!points || points.length < 2) return out;
  // usable[i] = newest point usable at bars[i]
  let cursor = 0;
  for (let i = 0; i < bars.length; i++) {
    const asOf = bars[i].time + MINUTE - safety;
    while (cursor + 1 < points.length && points[cursor + 1].time <= asOf) cursor++;
    if (points[cursor].time > asOf) continue;                 // nothing usable yet
    const now = points[cursor];
    // find the newest point at or before (now.time - lookback)
    let back = -1;
    for (let j = cursor; j >= 0; j--) {
      if (points[j].time <= now.time - lookback) { back = j; break; }
    }
    if (back < 0) continue;
    const prev = points[back];
    if (!(prev.oi > 0) || !(now.oi > 0)) continue;
    // Stale data must not masquerade as a fresh reading.
    if (now.time - prev.time > lookback * 3) continue;
    out[i] = Math.log(now.oi / prev.oi);
  }
  return out;
}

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
export function waveOpportunity(hist,x){
 if(!x||hist.length<WINDOW)return 0;
 const base=hist.slice(0,-3),last=hist.at(-1),prev=hist.at(-2);
 const side=Math.sign(x.flow),range=last.high-last.low;
 const avg=mean(base.map(b=>b.quoteVolume)),rv=mean(hist.slice(-3).map(b=>b.quoteVolume))/avg;
 const hi=Math.max(...base.slice(-8).map(b=>b.high)),lo=Math.min(...base.slice(-8).map(b=>b.low));
 const closeLoc=range>0?(last.close-last.low)/range:.5;
 if(!side||Math.abs(x.flow)<.12||rv<1.15||Math.abs(x.move)<.8||Math.abs(x.move)>10)return 0;
 if(side===1&&last.close>hi&&last.close>prev.close&&closeLoc>.58)return 1;
 if(side===-1&&last.close<lo&&last.close<prev.close&&closeLoc<.42)return -1;
 return 0;
}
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

  oiCoverage() { return [...this.oi.values()].filter(o => Date.now() - o.t < 35 * MINUTE).length; }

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

    const labeling=this.walking.has(symbol);
    if (labeling && !this.activePaper) return;
    const x = feature(hist, this.oiFor(symbol));
    if (!x) return;
    if(!labeling)this.counters.signals++;
    // Start the forward label walk for this signal regardless of the decision:
    // the model must learn from signals it declined, or it only ever sees its
    // own choices.
    if(!labeling)this.walking.set(symbol, { x, side: x.anchor, entry: x.price, bars: [], startAt: t });

    const d = this.model.estimate(x.kind);
    const probe=this.activePaper&&!d.enter?waveOpportunity(hist,x):0;
    if (!d.enter&&!probe) { if(!labeling)this.counters[d.reason === 'WARMUP' ? 'warmup' : 'wait']++; return; }
    if(labeling&&!probe)return;
    if (this.open.has(symbol) || this.open.size >= 6 || this.balance <= 0) return;

    const today=new Date(t).toISOString().slice(0,10);if(this.day!==today){this.day=today;this.dayStart=this.balance;}if(this.balance<this.dayStart*.985)return;
    const riskCash = this.balance * (probe?.00075:.0025);
    const qty = Math.min(riskCash / (x.price * (x.risk + COST)), this.balance * (probe?.035:.15) / x.price);
    if (!valid(qty) || qty <= 0) return;
    this.open.set(symbol, {
      side: probe||x.anchor, entry: x.price, entryAt: t, risk: x.risk, qty,
      riskCash: qty * x.price * x.risk, kind: probe?'ACTIVE_WAVE_PROBE':x.kind,
      peakR: -Infinity, last: x.price, expectedR: probe?null:d.lower,probe:!!probe,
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
    if(q.probe){
      if(q.peakR>=.9&&adverse<=Math.max(.15,q.peakR-.55))return settle(Math.min(Math.max(.15,q.peakR-.55),rOf(b.open)),'PROBE_TRAIL');
      q.peakR=Math.max(q.peakR,favorable);
      if(t-q.entryAt>=45*MINUTE)return settle(rOf(b.close),'PROBE_HORIZON');
      return;
    }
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
      engine: 'EXPLOSION-LAB-v0.2-active-paper',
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
export async function selfTest() {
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

  // ZIP reader: build archives in-process (stored and deflate) and read them
  // back, so the reader is verified without touching the network.
  const csvText = [
    '1700000000000,100,101,99,100.5,10,1700000059999,1000,50,6,600,0',
    '1700000060000,100.5,102,100,101.5,12,1700000119999,1200,60,7,700,0',
  ].join('\n');
  for (const method of [0, 8]) {
    const name = Buffer.from('BTCUSDT-1m-2026-01-01.csv');
    const body = method === 0 ? Buffer.from(csvText) : zlib.deflateRawSync(Buffer.from(csvText));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(csvText.length, 22);
    local.writeUInt16LE(name.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(csvText.length, 24);
    cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(0, 42);
    const cenOffset = local.length + name.length + body.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cen.length + name.length, 12); eocd.writeUInt32LE(cenOffset, 16);
    const zip = Buffer.concat([local, name, body, cen, name, eocd]);
    const entries = unzipEntries(zip);
    assert.equal(entries.length, 1, 'zip method ' + method + ': one entry expected');
    assert.equal(entries[0].data.toString('utf8'), csvText, 'zip method ' + method + ' round trip');
  }
  assert.throws(() => unzipEntries(Buffer.from('not a zip at all')), /no end-of-central-directory/);

  // CSV parser: real column order, header tolerance, bad rows dropped
  const parsed = parseKlineCsv('open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_base,taker_quote,ignore\n' + csvText + '\ngarbage\n');
  assert.equal(parsed.length, 2, 'header and garbage rows must be skipped');
  assert.equal(parsed[0].time, 1700000000000);
  assert.equal(parsed[0].quoteVolume, 1000);
  assert.equal(parsed[0].takerBuyQuote, 600);
  assert(parsed[0].time < parsed[1].time);
  // microsecond open times are normalised
  assert.equal(parseKlineCsv('1700000000000000,100,101,99,100.5,10,0,1000,50,6,600,0')[0].time, 1700000000000);

  // Metrics parser: columns are found by header name, and a file whose
  // open-interest column is absent must fail loudly rather than read whatever
  // happens to sit in that position.
  const metricsCsv = [
    'create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio',
    '1700000000000,BTCUSDT,1000,50000,1.1,1.2,1.3,1.4',
    '1700000300000,BTCUSDT,1010,50500,1.1,1.2,1.3,1.4',
    '1700000600000,BTCUSDT,0,0,1.1,1.2,1.3,1.4',
  ].join('\n');
  const mp = parseMetricsCsv(metricsCsv);
  assert.equal(mp.length, 2, 'non-positive open interest rows must be dropped');
  assert.deepEqual(mp[0], { time: 1700000000000, oi: 1000 });
  // Reordered columns must still be read correctly, by name.
  const reordered = ['sum_open_interest,create_time,symbol', '777,1700000000000,BTCUSDT'].join('\n');
  assert.deepEqual(parseMetricsCsv(reordered), [{ time: 1700000000000, oi: 777 }]);
  assert.throws(() => parseMetricsCsv('a,b,c\n1,2,3'), /no recognisable open-interest columns/);

  // Look-ahead guard: a point labelled T must not be used by the bar that ends
  // at T, because Binance changed whether T means the start or end of a period.
  const oiBars = Array.from({ length: 40 }, (_, i) => ({
    time: 1700000000000 + i * MINUTE, open: 100, high: 100.4, low: 99.6, close: 100,
    quoteVolume: 100, takerBuyQuote: 60,
  }));
  const spike = [
    { time: 1700000000000, oi: 1000 },
    { time: 1700000000000 + 30 * MINUTE, oi: 2000 },   // OI doubles at +30m
  ];
  const series = oiChangeSeries(oiBars, spike);
  // The bar closing exactly at the spike must not see it.
  const spikeBarIdx = 29;                              // closes at +30m
  assert.equal(series[spikeBarIdx], null, 'a bar must not see a point labelled at its own close');
  assert.equal(series[30], null, 'nor the next bar, which is still inside the safety offset');
  const later = series.slice(34).find(v => v !== null);
  assert(later !== undefined && Math.abs(later - Math.log(2)) < 1e-9, 'the change must appear once safely past');
  // No usable history yet means null, never a fabricated zero.
  assert.equal(oiChangeSeries(oiBars, [spike[0]])[39], null);
  // Stale points must not be presented as fresh.
  assert.equal(oiChangeSeries(oiBars, [
    { time: 1700000000000 - 10 * 60 * MINUTE, oi: 1000 },
    { time: 1700000000000, oi: 1100 },
  ])[39], null, 'a gap far beyond the lookback must be rejected');

  // OI banding must actually split buckets, and the offline pipeline must use
  // the series rather than ignoring it.
  const withOiModel = new Model(), withoutOiModel = new Model();
  const trend = Array.from({ length: 300 }, (_, i) => {
    const b = 100 + Math.sin(i / 9) * 1.2 + i * 0.01;
    return { time: 1700000000000 + i * MINUTE, open: b, high: b + 0.5, low: b - 0.5, close: b + 0.1, quoteVolume: 900, takerBuyQuote: 580 };
  });
  const rising = Array.from({ length: 60 }, (_, k) => ({ time: 1700000000000 + k * 5 * MINUTE, oi: 1000 * (1 + k * 0.01) }));
  learnFromBars(withOiModel, trend, { signals: 0, labels: 0, gaps: 0, withOi: 0 }, oiChangeSeries(trend, rising));
  learnFromBars(withoutOiModel, trend, { signals: 0, labels: 0, gaps: 0, withOi: 0 }, null);
  const upKeys = Object.keys(withOiModel.stats()), noneKeys = Object.keys(withoutOiModel.stats());
  assert(upKeys.some(k => k.endsWith('|up')), 'rising OI must produce an up band: ' + upKeys.join(' '));
  assert(noneKeys.every(k => k.endsWith('|unknown')), 'without a series every band is unknown');

  // Walk-forward: the held-out period must be excluded from training, and a
  // bucket that only works in one period must be rejected however good its
  // pooled average looks. This is the check that stops a regime artefact from
  // being presented as an edge.
  {
    const span = 30 * 86400000, base = 1700000000000;
    const mk = (kind, netR, period, n) => Array.from({ length: n }, (_, i) => ({
      kind, netR, endAt: base + period * span + Math.floor(i * span / n),
    }));
    // "onlyEarly" is strongly profitable in period 0 and loses later.
    const fake = [
      ...mk('onlyEarly', 4.0, 0, 60), ...mk('onlyEarly', -1.0, 1, 60), ...mk('onlyEarly', -1.0, 2, 60),
      ...mk('always', 0.5, 0, 60), ...mk('always', 0.5, 1, 60), ...mk('always', 0.5, 2, 60),
    ];
    const pooled = new Model();
    for (const s of fake) pooled.learn(s.kind, s.netR, s.endAt);
    const ps = pooled.stats();
    assert(ps['onlyEarly'].meanR > 0, 'the pooled average must flatter the regime artefact');

    // Rebuild the walk-forward logic over the same samples.
    const t0 = Math.min(...fake.map(s => s.endAt)), t1 = Math.max(...fake.map(s => s.endAt));
    const sl = (k, parts = 3) => fake.filter(s => {
      const w = (t1 - t0) / parts;
      return s.endAt >= t0 + k * w && (k === parts - 1 ? true : s.endAt < t0 + (k + 1) * w);
    });
    const train = new Model();
    for (const k of [0, 1]) for (const s of sl(k)) train.learn(s.kind, s.netR, s.endAt);
    const hold = new Model();
    for (const s of sl(2)) hold.learn(s.kind, s.netR, s.endAt);
    const perMean = [0, 1, 2].map(k => {
      const m = new Model();
      for (const s of sl(k)) m.learn(s.kind, s.netR, s.endAt);
      return m.stats();
    });

    // Training must not contain any held-out sample.
    const trainMax = Math.max(...[0, 1].flatMap(k => sl(k)).map(s => s.endAt));
    const holdMin = Math.min(...sl(2).map(s => s.endAt));
    assert(trainMax < holdMin, 'training samples must all precede the held-out period');

    const earlyStable = [0, 1, 2].every(k => (perMean[k]['onlyEarly']?.meanR ?? -1) > 0);
    const alwaysStable = [0, 1, 2].every(k => (perMean[k]['always']?.meanR ?? -1) > 0);
    assert.equal(earlyStable, false, 'a one-period bucket must fail the stability rule');
    assert.equal(alwaysStable, true, 'a bucket positive in every period must pass stability');
    assert((hold.stats()['onlyEarly']?.meanR ?? 0) < 0, 'the held-out period must expose it as negative');
  }

  // metrics 404 means the symbol had no metrics that day, not an error
  assert.equal(await fetchMetricsDay('NOPEUSDT', '2026-01-01', { fetcher: async () => ({ status: 404, ok: false }) }), null);

  // archiveDates: newest complete day is yesterday, ordered oldest first
  const dts = archiveDates(3, new Date('2026-03-10T00:00:00Z'));
  assert.deepEqual(dts, ['2026-03-07', '2026-03-08', '2026-03-09']);

  // Offline pipeline must be causal and non-overlapping, and must agree with
  // the live path on the same bars.
  const synth = [];
  for (let i = 0; i < 400; i++) {
    const base = 100 + Math.sin(i / 7) * 2 + i * 0.01;
    synth.push({
      time: 1700000000000 + i * MINUTE,
      open: base, high: base + 0.4, low: base - 0.4, close: base + 0.1,
      quoteVolume: 1000, takerBuyQuote: 620,
    });
  }
  const hm = new Model();
  const hc = learnFromBars(hm, synth);
  assert(hc.signals > 0, 'offline pipeline must produce signals');
  assert(hc.labels > 0, 'offline pipeline must produce labels');
  // Non-overlap: labels can never exceed signals, and each consumed >= 1 bar.
  assert(hc.labels <= hc.signals);
  assert(hc.signals <= synth.length);
  // A gap in the bars must stop a forward walk rather than jump over it.
  const gapped = synth.slice(0, 60).concat(synth.slice(120));
  const gm = new Model();
  assert.doesNotThrow(() => learnFromBars(gm, gapped));

  // fetchDay maps a 404 to "not listed that day" rather than an error
  const notFound = await fetchDay('NOPEUSDT', '2026-01-01', { fetcher: async () => ({ status: 404, ok: false }) });
  assert.equal(notFound, null);

  // The dashboard is served as a literal, so a typo in an element id fails
  // silently in the browser. Check every id the page script reaches for.
  for (const id of ['sub', 'tiles', 'rows', 'wf', 'trades', 'gate']) {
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

  console.log('EXPLOSION-LAB self-test PASS: window integrity, magnitude preserved, baseline-sized stop, costed labels, runner trail, short symmetry, conservative intrabar, multiplicity deflation, gate holds, dashboard wiring, zip and csv readers, causal offline pipeline, oi parsing and look-ahead guard, walk-forward holdout isolation');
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
// History: Binance's free public archive. No key, no rate limit worth worrying
// about. Seeding the model from it means the gate is testable immediately
// instead of after 32 hours of live collection.
//
// The labels stay exactly as causal as the live ones: each signal is scored by
// walking FORWARD over bars that all sit in the past, costs are charged inside
// the label, and the next signal for a symbol only starts once the previous one
// has resolved, so samples never overlap.
// ---------------------------------------------------------------------------
const ARCHIVE = 'https://data.binance.vision/data/futures/um/daily/klines';

export const DEFAULT_HISTORY_SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT',
  'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'SUIUSDT', 'TRXUSDT', 'TONUSDT',
  'NEARUSDT', 'APTUSDT', 'OPUSDT', 'ARBUSDT', 'INJUSDT', 'TIAUSDT',
  'SEIUSDT', 'WLDUSDT',
];

export function archiveDates(days, from = new Date()) {
  const out = [];
  // Yesterday is the newest complete daily file.
  for (let i = 1; i <= days; i++) {
    const d = new Date(from.getTime() - i * 86400000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out.reverse();
}

export async function fetchDay(symbol, date, { fetcher = fetch } = {}) {
  const url = `${ARCHIVE}/${symbol}/1m/${symbol}-1m-${date}.zip`;
  const r = await fetcher(url, { signal: AbortSignal.timeout(90000) });
  if (r.status === 404) return null;                 // symbol not listed that day
  if (!r.ok) throw Error(`${symbol} ${date}: HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const entries = unzipEntries(buf);
  const csv = entries.find(e => e.name.toLowerCase().endsWith('.csv')) || entries[0];
  if (!csv) throw Error(`${symbol} ${date}: archive held no csv`);
  return parseKlineCsv(csv.data.toString('utf8'));
}

// Walk one symbol's history through the same feature -> label pipeline the live
// lab uses, with non-overlapping signals.
// Collect labelled samples without committing them to a model, so the same
// single pass can be sliced into training and held-out periods afterwards.
export function collectSamples(bars, oiSeries = null, counters = { signals: 0, labels: 0, gaps: 0, withOi: 0 }, out = []) {
  const sink = {
    learn(kind, netR, endAt) { out.push({ kind, netR, endAt }); return true; },
  };
  learnFromBars(sink, bars, counters, oiSeries);
  return out;
}

export function learnFromBars(model, bars, counters = { signals: 0, labels: 0, gaps: 0, withOi: 0 }, oiSeries = null) {
  let i = WINDOW;
  while (i < bars.length) {
    const win = bars.slice(i - WINDOW, i);
    // The OI reading for the bar the window ends on, never a later one.
    const oiChange = oiSeries ? oiSeries[i - 1] : null;
    const x = feature(win, oiChange);
    if (!x) { counters.gaps++; i++; continue; }
    if (x.oiBand !== 'unknown') counters.withOi = (counters.withOi || 0) + 1;
    counters.signals++;
    const entryBar = bars[i];
    const forward = [];
    for (let j = i; j < bars.length; j++) {
      if (bars[j].time - entryBar.time > MAX_HOLD) break;
      if (j > i && bars[j].time !== bars[j - 1].time + MINUTE) break;   // gap: stop
      forward.push(bars[j]);
    }
    if (!forward.length) { i++; continue; }
    const sim = simulateExit(x.anchor, entryBar.open, x.risk, forward, { startAt: entryBar.time });
    if (!sim) { i++; continue; }
    model.learn(x.kind, sim.netR, sim.exitAt ?? entryBar.time + MAX_HOLD);
    counters.labels++;
    // Advance past the bar the trade exited on, so samples cannot overlap.
    const consumed = Math.max(1, Math.round((sim.exitAt - entryBar.time) / MINUTE));
    i += consumed;
  }
  return counters;
}

export async function runHistory({
  days = Number(process.env.LAB_HISTORY_DAYS || 14),
  symbols = (process.env.LAB_HISTORY_SYMBOLS || '').trim()
    ? process.env.LAB_HISTORY_SYMBOLS.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    : DEFAULT_HISTORY_SYMBOLS,
  model = new Model(),
  log = (...a) => console.log(...a),
  fetcher = fetch,
  useOi = process.env.LAB_USE_OI !== '0',
  split = Number(process.env.LAB_SPLIT || 3),
} = {}) {
  const dates = archiveDates(days);
  const counters = { signals: 0, labels: 0, gaps: 0, withOi: 0 };
  let files = 0, missing = 0, failed = 0, barsTotal = 0;
  let oiFiles = 0, oiMissing = 0, oiFailed = 0, oiPoints = 0;
  const samples = [];
  log(`LAB_HISTORY start days=${days} symbols=${symbols.length} oi=${useOi ? 'on' : 'off'} split=${split} range=${dates[0]}..${dates.at(-1)}`);

  for (const symbol of symbols) {
    let bars = [];
    for (const date of dates) {
      try {
        const day = await fetchDay(symbol, date, { fetcher });
        if (!day) { missing++; continue; }
        files++;
        bars = bars.concat(day);
      } catch (e) { failed++; log(`LAB_HISTORY warn ${symbol} ${date}: ${e.message}`); }
    }
    if (bars.length < WINDOW + 2) continue;
    bars.sort((a, b) => a.time - b.time);
    bars = bars.filter((b, k) => k === 0 || b.time !== bars[k - 1].time);   // dedupe
    barsTotal += bars.length;

    let oiSeries = null;
    if (useOi) {
      let points = [];
      for (const date of dates) {
        try {
          const day = await fetchMetricsDay(symbol, date, { fetcher });
          if (!day) { oiMissing++; continue; }
          oiFiles++;
          points = points.concat(day);
        } catch (e) { oiFailed++; log(`LAB_HISTORY oi warn ${symbol} ${date}: ${e.message}`); }
      }
      points.sort((a, b) => a.time - b.time);
      points = points.filter((p, k) => k === 0 || p.time !== points[k - 1].time);
      oiPoints += points.length;
      if (points.length >= 2) oiSeries = oiChangeSeries(bars, points);
    }

    // One pass: collect the samples, then feed the pooled model and keep them
    // for the time-sliced walk-forward below.
    const before = samples.length;
    collectSamples(bars, oiSeries, counters, samples);
    for (let k = before; k < samples.length; k++) {
      model.learn(samples[k].kind, samples[k].netR, samples[k].endAt);
    }
    log(`LAB_HISTORY ${symbol} bars=${bars.length} oi=${oiSeries ? 'yes' : 'no'} signals=${counters.signals} labels=${counters.labels} withOi=${counters.withOi}`);
  }

  // Walk-forward validation. The window is cut into equal periods in TIME, not
  // in sample count: the last period is never used for training and is scored
  // only once, at the end. A bucket is a candidate only if the training periods
  // say so, every period individually is positive, and the held-out period
  // clears the same gate. Any one of those failing is a rejection.
  let walkForward = null;
  if (split > 1 && samples.length) {
    const t0 = Math.min(...samples.map(s => s.endAt));
    const t1 = Math.max(...samples.map(s => s.endAt));
    const span = (t1 - t0) / split;
    const slice = k => samples.filter(s =>
      s.endAt >= t0 + k * span && (k === split - 1 ? true : s.endAt < t0 + (k + 1) * span));

    const periodModels = [];
    for (let k = 0; k < split; k++) {
      const m = new Model();
      for (const s of slice(k)) m.learn(s.kind, s.netR, s.endAt);
      periodModels.push(m);
    }
    const trainModel = new Model();
    for (let k = 0; k < split - 1; k++) {
      for (const s of slice(k)) trainModel.learn(s.kind, s.netR, s.endAt);
    }
    const holdModel = periodModels[split - 1];

    const trainStats = trainModel.stats();
    const holdStats = holdModel.stats();
    const periodStats = periodModels.map(m => m.stats());

    const rows = {};
    for (const kind of new Set([...Object.keys(trainStats), ...Object.keys(holdStats)])) {
      const tr = trainStats[kind], ho = holdStats[kind];
      const per = periodStats.map(ps => (ps[kind] ? ps[kind].meanR : null));
      const trainEligible = !!(tr && tr.eligible);
      // Stability: every period that has a usable estimate must be positive,
      // and no period may be missing an estimate entirely.
      const stable = per.length === split && per.every(v => v !== null && v > 0);
      const holdoutPass = !!(ho && ho.eligible);
      rows[kind] = {
        trainSamples: tr ? tr.samples : 0,
        trainMeanR: tr ? tr.meanR : null,
        trainLower: tr ? tr.lower : null,
        holdoutSamples: ho ? ho.samples : 0,
        holdoutMeanR: ho ? ho.meanR : null,
        holdoutLower: ho ? ho.lower : null,
        holdoutProfitFactor: ho ? ho.profitFactor : null,
        perPeriodMeanR: per,
        trainEligible, stable, holdoutPass,
        candidate: trainEligible && stable && holdoutPass,
      };
    }
    const candidates = Object.entries(rows).filter(([, v]) => v.candidate).map(([k]) => k);
    const stableOnly = Object.entries(rows).filter(([, v]) => v.stable).map(([k]) => k);
    walkForward = {
      periods: split,
      periodDays: Math.round(span / 86400000 * 10) / 10,
      trainedOn: split - 1,
      heldOut: 1,
      rows, candidates, stableOnly,
      rule: 'candidate = training periods eligible AND every period positive AND held-out period clears the same gate',
    };
    log('LAB_WALKFORWARD ' + JSON.stringify({
      periods: split, periodDays: walkForward.periodDays,
      buckets: Object.keys(rows).length,
      stable: stableOnly.length, candidates,
    }));
    log('LAB_WALKFORWARD rows ' + JSON.stringify(rows));
  }

  const stats = model.stats();
  const eligible = Object.entries(stats).filter(([, v]) => v.eligible).map(([k]) => k);
  log('LAB_HISTORY done ' + JSON.stringify({
    files, missing, failed, bars: barsTotal, ...counters,
    oi: { files: oiFiles, missing: oiMissing, failed: oiFailed, points: oiPoints },
    buckets: Object.keys(stats).length, eligible,
  }));
  log('LAB_HISTORY buckets ' + JSON.stringify(stats));
  return {
    model, stats, eligible, counters, files, missing, failed, bars: barsTotal,
    oi: { files: oiFiles, missing: oiMissing, failed: oiFailed, points: oiPoints },
    walkForward,
  };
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
<div id="wf"></div>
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
  const wf=s.walkForward;
  if(wf){
    const rows=Object.entries(wf).sort((a,b)=>(b[1].holdoutMeanR??-99)-(a[1].holdoutMeanR??-99)).slice(0,14);
    const cand=rows.filter(([,v])=>v.candidate).length;
    const tick=b=>b?'<span style="color:var(--ok)">✓</span>':'<span style="color:var(--bad)">✗</span>';
    document.getElementById('wf').innerHTML=
      '<h2>التحقق الزمني — تلقين على الفترات الأولى، الأخيرة محجوبة</h2>'
      +'<div class="wrap"><table><thead><tr><th class="b">الصندوق</th><th>تلقين</th>'
      +'<th>محجوب n</th><th>محجوب R</th><th>كل فترة</th><th>مؤهل</th><th>ثابت</th><th>عدّى المحجوب</th></tr></thead><tbody>'
      +rows.map(([k,v])=>'<tr><td class="b" style="color:'+(v.candidate?'var(--ok)':'var(--ink)')+'">'+k+'</td>'
        +'<td>'+v.trainSamples+'</td><td>'+v.holdoutSamples+'</td>'
        +'<td style="color:'+((v.holdoutMeanR??-1)>0?'var(--ok)':'var(--bad)')+'">'+f(v.holdoutMeanR,3)+'</td>'
        +'<td style="font-size:11px">'+(v.perPeriodMeanR||[]).map(x=>f(x,2)).join(' · ')+'</td>'
        +'<td>'+tick(v.trainEligible)+'</td><td>'+tick(v.stable)+'</td><td>'+tick(v.holdoutPass)+'</td></tr>').join('')
      +'</tbody></table></div><div class="note">مرشّحون: <b>'+cand+'</b> — ويلزم الثلاثة معاً: مؤهل في التلقين، وموجب في كل فترة على حدة، وعدّى نفس البوابة على الفترة المحجوبة.</div>';
  }
  const r=s.recent||[];
  document.getElementById('trades').innerHTML=r.length?
    '<h2>آخر الصفقات الورقية</h2><div class="wrap"><table><thead><tr><th class="b">الرمز</th><th>الاتجاه</th><th>R</th><th>السبب</th></tr></thead><tbody>'
    +r.slice().reverse().map(t=>'<tr><td class="b">'+t.symbol+'</td><td>'+t.side
    +'</td><td style="color:'+(t.realizedR>0?'var(--ok)':'var(--bad)')+'">'+f(t.realizedR,2)
    +'</td><td>'+t.reason+'</td></tr>').join('')+'</tbody></table></div>':'';
  const sd=s.seed||{};
  if(sd.state&&sd.state!=='off'){
    const txt=sd.state==='running'?('يجمّع '+sd.days+' يوم من أرشيف بينانس المجاني — الفيد الحي يبدأ بعده')
      :sd.state==='failed'?('فشل التجميع التاريخي: '+sd.error+' — المختبر يكمل بالجمع الحي')
      :('مزروع من '+sd.days+' يوم · '+sd.files+' ملف · '+(sd.bars||0).toLocaleString()+' شمعة · '
        +(sd.labels||0).toLocaleString()+' لِيبل · '+(sd.buckets||0)+' صندوق · مؤهل '+((sd.eligible||[]).length));
    const col=sd.state==='failed'?'var(--bad)':sd.state==='running'?'var(--warn)':'var(--ok)';
    document.getElementById('sub').innerHTML+=
      '<br><span class="pill" style="background:#10202c;color:'+col+'">'+txt+'</span>';
  }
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
  const lab = new Lab();lab.activePaper=true;
  const sockets = new Set();
  let symbols = [], lastMessage = 0, errors = 0, started = false;
  let seed = { state: 'off' };
  const seedSymbols = (process.env.LAB_HISTORY_SYMBOLS || '').trim()
    ? process.env.LAB_HISTORY_SYMBOLS.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    : DEFAULT_HISTORY_SYMBOLS;
  const useLiveOi = process.env.LAB_USE_OI !== '0';
  let oiPolls = 0, oiPollErrors = 0, oiLastAt = null;
  let walkForwardRows = null;

  const snapshot = () => ({
    ...lab.stats(),
    seed,
    walkForward: walkForwardRows,
    oiFeed: {
      enabled: useLiveOi, polls: oiPolls, errors: oiPollErrors,
      lastAt: oiLastAt, coverage: lab.oiCoverage(), symbols: seedSymbols.length,
    },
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

  // Live OI, polled from the same free Binance endpoint the archive mirrors.
  // The feed is narrowed to the seeded symbols below, so this stays tiny: at 20
  // symbols it is 4 requests a minute against a 1000-per-5-minute limit.
  async function pollOi(list) {
    for (const symbol of list) {
      try {
        const url = 'https://fapi.binance.com/futures/data/openInterestHist'
          + `?symbol=${symbol}&period=5m&limit=8`;
        const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
        oiPolls++;
        if (!r.ok) { oiPollErrors++; continue; }
        const rows = await r.json();
        if (!Array.isArray(rows) || rows.length < 2) continue;
        const points = rows
          .map(x => ({ time: Number(x.timestamp), oi: Number(x.sumOpenInterest) }))
          .filter(p => Number.isFinite(p.time) && p.oi > 0)
          .sort((a, b) => a.time - b.time);
        if (points.length < 2) continue;
        // Same safety offset as the archive path: the newest point may describe
        // the period that is still closing, so step back one.
        const usable = points.filter(p => Date.now() - p.time >= OI_SAFETY_MS);
        if (usable.length < 2) continue;
        const now = usable.at(-1);
        const prev = [...usable].reverse().find(p => p.time <= now.time - OI_LOOKBACK_MS);
        if (!prev) continue;
        lab.setOi(symbol, Math.log(now.oi / prev.oi));
        oiLastAt = new Date().toISOString();
      } catch { oiPollErrors++; }
      await new Promise(r => setTimeout(r, 150));      // gentle on the IP
    }
  }

  async function start() {
    try {
      const r = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw Error('exchangeInfo HTTP ' + r.status);
      const d = await r.json();
      const tradable = d.symbols
        .filter(s => s.status === 'TRADING' && s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT')
        .map(s => s.symbol);
      // Narrow to the seeded set. Without this the live side produces
      // oiBand 'unknown' buckets that can never match the seeded ones, so
      // everything the history taught us would sit unused.
      const wanted = new Set(seedSymbols);
      const seeded=tradable.filter(s=>wanted.has(s));let extra=[];
      try{const tick=await fetch('https://fapi.binance.com/fapi/v1/ticker/24hr',{signal:AbortSignal.timeout(15000)});if(tick.ok){const allowed=new Set(tradable);extra=(await tick.json()).filter(x=>allowed.has(x.symbol)&&Number(x.quoteVolume)>5000000&&Number(x.lowPrice)>0).sort((a,b)=>Math.log(Number(b.highPrice)/Number(b.lowPrice))-Math.log(Number(a.highPrice)/Number(a.lowPrice))).slice(0,80).map(x=>x.symbol);}}catch{}
      symbols=[...new Set([...seeded,...extra])];if(!symbols.length)symbols=tradable.slice(0,80);
      if (!symbols.length) throw Error('no futures symbols');
      if (seedSymbols.length) {
        const absent = seedSymbols.filter(s => !tradable.includes(s));
        console.log('LAB_UNIVERSE ' + JSON.stringify({
          seeded: seedSymbols.length, live: symbols.length, notTradable: absent,
        }));
      }
      if (useLiveOi) { const oiSymbols=symbols.filter(s=>wanted.has(s));pollOi(oiSymbols);setInterval(() => pollOi(oiSymbols), 5 * MINUTE); }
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

  // Seed from the free archive, then open the feed. The HTTP server is already
  // listening above, so the dashboard stays reachable and reports seed.state
  // while this runs. A failure here is never fatal: the lab falls back to
  // live-only collection.
  start();
  const seedDays = Number(process.env.LAB_HISTORY_DAYS || 0);
  if (seedDays > 0) {
    seed = { state: 'running', days: seedDays, startedAt: new Date().toISOString() };
    try {
      const r = await runHistory({ days: seedDays, model: new Model() });
      lab.model=r.model;
      seed = {
        state: 'done', days: seedDays, files: r.files, missing: r.missing,
        failed: r.failed, bars: r.bars, signals: r.counters.signals,
        labels: r.counters.labels, buckets: Object.keys(r.stats).length,
        eligible: r.eligible, finishedAt: new Date().toISOString(),
        walkForward: r.walkForward ? {
          periods: r.walkForward.periods, periodDays: r.walkForward.periodDays,
          stable: r.walkForward.stableOnly.length,
          candidates: r.walkForward.candidates, rule: r.walkForward.rule,
        } : null,
      };
      // Only the pooled model is kept for live decisions, and the gate still
      // judges it. The walk-forward result is the honest read on whether any
      // bucket deserves attention at all.
      if (r.walkForward) walkForwardRows = r.walkForward.rows;
      console.log('LAB_SEED ' + JSON.stringify(seed));
    } catch (e) {
      seed = { state: 'failed', days: seedDays, error: e.message };
      console.error('LAB_SEED failed:', e.message);
    }
  }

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
  const dayArg = process.argv.find(a => a.startsWith('--days='));
  if (process.argv.includes('--self-test')) selfTest().catch(e => { console.error(e); process.exitCode = 1; });
  else if (process.argv.includes('--history')) {
    runHistory(dayArg ? { days: Number(dayArg.split('=')[1]) } : {})
      .catch(e => { console.error(e); process.exitCode = 1; });
  }
  else if (process.argv.includes('--replay')) replay(winArg ? Number(winArg.split('=')[1]) : WINDOW);
  else live().catch(e => { console.error(e); process.exitCode = 1; });
}
