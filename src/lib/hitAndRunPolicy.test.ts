import assert from "node:assert/strict";
import { evaluateHitAndRunPolicy } from "./hitAndRunPolicy.js";

const baseTrend = {
  direction: "LONG" as const,
  profitR: 0.60,
  peakR: 0.60,
  aClosed: false,
  entryRegime: "TREND_UP",
  adx: 28,
  rvol: 1.5,
  hhHl: true,
  lhLl: false,
  bullAlign: true,
  bearAlign: false,
  price: 105,
  ema21: 102,
  supportiveFlow: true,
  cvdMixed: false,
  exitAction: "HOLD" as const,
};

// Test 1: Confirmed strong trend does NOT Hit & Run — lets TP1/TP2/TP3 run
const trendDecision = evaluateHitAndRunPolicy(baseTrend);
assert.equal(trendDecision.shouldHitAndRunExit, false, "Strong confirmed trend must not trigger Hit & Run");
assert.equal(trendDecision.hasTrendContinuationConfirmation, true);

// Test 2: Ranging regime without continuation confirmation triggers Hit & Run at +0.55R+
const rangeScalp = evaluateHitAndRunPolicy({
  ...baseTrend,
  entryRegime: "TRANSITION",
  adx: 17,
  hhHl: false,
  bullAlign: false,
  profitR: 0.56,
  peakR: 0.56,
});
assert.equal(rangeScalp.shouldHitAndRunExit, true, "Ranging regime without confirmation must Hit & Run at +0.56R");
assert.equal(rangeScalp.reasonCode, "RANGE_SCALP_TARGET");

// Test 3: Doubtful continuation (PROTECT / mixed CVD / weakening flow) in profit triggers bank
const doubtfulBank = evaluateHitAndRunPolicy({
  ...baseTrend,
  profitR: 0.48,
  peakR: 0.55,
  supportiveFlow: false,
  cvdMixed: true,
});
assert.equal(doubtfulBank.shouldHitAndRunExit, true, "Doubtful continuation at +0.48R must Hit & Run bank");
assert.equal(doubtfulBank.reasonCode, "DOUBTFUL_CONTINUATION_BANK");

// Test 4: Ranging regime with early +0.32R profit and exhaustion warning banks immediately
const rangeEarlyProtect = evaluateHitAndRunPolicy({
  ...baseTrend,
  entryRegime: "RANGE",
  adx: 18,
  hhHl: false,
  bullAlign: false,
  profitR: 0.32,
  peakR: 0.35,
  exitAction: "PROTECT",
});
assert.equal(rangeEarlyProtect.shouldHitAndRunExit, true, "Ranging regime with PROTECT at +0.32R must bank profit");
assert.equal(rangeEarlyProtect.reasonCode, "DOUBTFUL_CONTINUATION_BANK");

// Test 5: Never triggers Hit & Run when profitR is below +0.25R fee-clearance floor
const belowFloor = evaluateHitAndRunPolicy({
  ...baseTrend,
  entryRegime: "RANGE",
  adx: 16,
  hhHl: false,
  supportiveFlow: false,
  profitR: 0.15,
  peakR: 0.20,
});
assert.equal(belowFloor.shouldHitAndRunExit, false, "Must not Hit & Run below +0.25R floor");

// Test 6: Post-TP1 runner fading from peak in unconfirmed trend triggers Hit & Run full bank
const runnerFade = evaluateHitAndRunPolicy({
  ...baseTrend,
  aClosed: true,
  adx: 20,
  hhHl: false,
  bullAlign: false,
  peakR: 1.10,
  profitR: 0.52,
  rvol: 1.1,
});
assert.equal(runnerFade.shouldHitAndRunExit, true, "Post-TP1 fading runner without confirmation must Hit & Run");

console.log("✅ All Hit & Run Regime-Adaptive policy tests PASSED!");
