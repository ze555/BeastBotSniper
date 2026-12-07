export const BINANCE_WEIGHT_LIMIT_1M = 2400;
export const BINANCE_HIGH_WEIGHT_THRESHOLD = 1800;

export interface RateLimitStateSnapshot {
  usedWeight1m: number;
  weightObservedAt: number;
  rateLimitBlockedUntil: number;
  consecutive429Count: number;
  paused: boolean;
  highPressure: boolean;
  remainingPauseMs: number;
}

class BinanceRateLimitController {
  private usedWeight1m = 0;
  private weightObservedAt = 0;
  private rateLimitBlockedUntil = 0;
  private consecutive429Count = 0;

  reset() {
    this.usedWeight1m = 0;
    this.weightObservedAt = 0;
    this.rateLimitBlockedUntil = 0;
    this.consecutive429Count = 0;
  }

  recordResponseHeaders(headers: Record<string, any> | undefined | null, now = Date.now()) {
    if (!headers || typeof headers !== "object") return;
    const rawWeight =
      headers["x-mbx-used-weight-1m"] ??
      headers["X-MBX-USED-WEIGHT-1M"] ??
      headers["x-mbx-used-weight"];
    const parsed = Number(rawWeight);
    if (Number.isFinite(parsed) && parsed >= 0) {
      this.usedWeight1m = parsed;
      this.weightObservedAt = now;
      // Clear 429 streak on healthy response when not blocked
      if (now >= this.rateLimitBlockedUntil) {
        this.consecutive429Count = 0;
      }
    }
  }

  recordRateLimitError(status: number | undefined, retryAfterHeader?: string | number | null, now = Date.now()): number {
    if (status !== 429 && status !== 418) return 0;
    this.consecutive429Count += 1;

    let retryAfterSeconds = Number(retryAfterHeader);
    if (!Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0) {
      // Progressive safe cooldown: 15s -> 30s -> 60s (or 90s for 418 IP ban warning)
      retryAfterSeconds = status === 418
        ? 90
        : Math.min(60, 15 * Math.pow(2, Math.min(2, this.consecutive429Count - 1)));
    }

    const pauseMs = Math.max(5_000, Math.round(retryAfterSeconds * 1000));
    this.rateLimitBlockedUntil = Math.max(this.rateLimitBlockedUntil, now + pauseMs);
    return pauseMs;
  }

  isRateLimitPaused(now = Date.now()): boolean {
    return now < this.rateLimitBlockedUntil;
  }

  isHighWeightPressure(now = Date.now()): boolean {
    if (this.weightObservedAt <= 0 || now - this.weightObservedAt > 65_000) {
      return false;
    }
    return this.usedWeight1m >= BINANCE_HIGH_WEIGHT_THRESHOLD;
  }

  shouldThrottleBackgroundScan(now = Date.now()): boolean {
    return this.isRateLimitPaused(now) || this.isHighWeightPressure(now);
  }

  getStatus(now = Date.now()): RateLimitStateSnapshot {
    const paused = this.isRateLimitPaused(now);
    const highPressure = this.isHighWeightPressure(now);
    return {
      usedWeight1m: now - this.weightObservedAt <= 65_000 ? this.usedWeight1m : 0,
      weightObservedAt: this.weightObservedAt,
      rateLimitBlockedUntil: this.rateLimitBlockedUntil,
      consecutive429Count: this.consecutive429Count,
      paused,
      highPressure,
      remainingPauseMs: paused ? Math.max(0, this.rateLimitBlockedUntil - now) : 0,
    };
  }
}

export const binanceRateLimiter = new BinanceRateLimitController();
