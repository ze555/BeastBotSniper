import assert from "node:assert/strict";
import { binanceRateLimiter, BINANCE_HIGH_WEIGHT_THRESHOLD } from "./binanceRateLimiter.js";

const t0 = 1_800_000_000_000;

// Test 1: Normal weight below threshold does not throttle
binanceRateLimiter.reset();
binanceRateLimiter.recordResponseHeaders({ "x-mbx-used-weight-1m": "950" }, t0);
assert.equal(binanceRateLimiter.isHighWeightPressure(t0 + 1000), false);
assert.equal(binanceRateLimiter.isRateLimitPaused(t0 + 1000), false);
assert.equal(binanceRateLimiter.shouldThrottleBackgroundScan(t0 + 1000), false);

// Test 2: High weight (>= 1800) throttles background scan while keeping system unpaused
binanceRateLimiter.recordResponseHeaders({ "x-mbx-used-weight-1m": String(BINANCE_HIGH_WEIGHT_THRESHOLD) }, t0);
assert.equal(binanceRateLimiter.isHighWeightPressure(t0 + 2000), true);
assert.equal(binanceRateLimiter.isRateLimitPaused(t0 + 2000), false);
assert.equal(binanceRateLimiter.shouldThrottleBackgroundScan(t0 + 2000), true);

// Test 3: Stale weight observation (> 65s old) automatically clears high-pressure state
assert.equal(binanceRateLimiter.isHighWeightPressure(t0 + 70_000), false);

// Test 4: HTTP 429 with Retry-After pauses all scanning for exact duration
binanceRateLimiter.reset();
const pauseMs = binanceRateLimiter.recordRateLimitError(429, "20", t0);
assert.equal(pauseMs, 20_000);
assert.equal(binanceRateLimiter.isRateLimitPaused(t0 + 5_000), true);
assert.equal(binanceRateLimiter.shouldThrottleBackgroundScan(t0 + 5_000), true);
assert.equal(binanceRateLimiter.isRateLimitPaused(t0 + 21_000), false);

// Test 5: HTTP 429 without Retry-After escalates backoff cleanly (15s -> 30s -> 60s)
binanceRateLimiter.reset();
assert.equal(binanceRateLimiter.recordRateLimitError(429, null, t0), 15_000);
assert.equal(binanceRateLimiter.recordRateLimitError(429, null, t0 + 16_000), 30_000);
assert.equal(binanceRateLimiter.recordRateLimitError(429, null, t0 + 47_000), 60_000);

console.log("✅ All Binance Rate Limiter & 429 Backoff tests PASSED!");
