export type HitAndRunReasonCode =
  | "NONE"
  | "RANGE_SCALP_TARGET"
  | "DOUBTFUL_CONTINUATION_BANK"
  | "RUNNER_FADE_PROTECT";

export interface HitAndRunInput {
  direction: "LONG" | "SHORT";
  profitR: number;
  peakR: number;
  aClosed: boolean;
  entryRegime?: string | null;
  adx: number;
  rvol: number;
  hhHl: boolean;
  lhLl: boolean;
  bullAlign: boolean;
  bearAlign: boolean;
  price: number;
  ema21: number;
  supportiveFlow: boolean;
  cvdMixed: boolean;
  exitAction: "HOLD" | "PROTECT" | "EXIT";
}

export interface HitAndRunDecision {
  shouldHitAndRunExit: boolean;
  isRangingRegime: boolean;
  hasTrendContinuationConfirmation: boolean;
  isContinuationDoubtful: boolean;
  reasonCode: HitAndRunReasonCode;
  reason: string;
}

export function evaluateHitAndRunPolicy(input: HitAndRunInput): HitAndRunDecision {
  const {
    direction,
    profitR,
    peakR,
    aClosed,
    entryRegime,
    adx,
    rvol,
    hhHl,
    lhLl,
    bullAlign,
    bearAlign,
    price,
    ema21,
    supportiveFlow,
    cvdMixed,
    exitAction,
  } = input;

  const entryWasRange =
    entryRegime === "TRANSITION" ||
    entryRegime === "RANGE" ||
    entryRegime === "RANGING";

  // 1. Determine if current market is in a ranging / non-trending state
  const liveNonTrending = (!hhHl && !lhLl) || adx < 22;
  const isRangingRegime = liveNonTrending || (entryWasRange && adx < 25);

  // 2. Determine if trend continuation is clearly confirmed in trade direction
  const directionalStructureOk =
    direction === "LONG"
      ? (hhHl || bullAlign || (ema21 > 0 && price > ema21))
      : (lhLl || bearAlign || (ema21 > 0 && price < ema21));

  const hasTrendContinuationConfirmation =
    directionalStructureOk &&
    adx >= 22 &&
    supportiveFlow &&
    exitAction === "HOLD" &&
    !cvdMixed;

  // 3. Determine if continuation is doubtful (weakening flow, mixed CVD, exhaustion warning, or sharp pullback from peak)
  const significantFadeFromPeak =
    peakR >= 0.50 && profitR <= peakR * 0.55;

  const isContinuationDoubtful =
    exitAction === "PROTECT" ||
    cvdMixed ||
    !supportiveFlow ||
    rvol < 0.90 ||
    significantFadeFromPeak;

  // Never exit at a loss via Hit & Run (only lock profits that comfortably clear fees/spread)
  if (profitR < 0.25) {
    return {
      shouldHitAndRunExit: false,
      isRangingRegime,
      hasTrendContinuationConfirmation,
      isContinuationDoubtful,
      reasonCode: "NONE",
      reason: "Profit below minimum Hit & Run threshold",
    };
  }

  // Case A: Ranging / Transition regime WITHOUT strong continuation confirmation -> full Hit & Run scalp at +0.55R
  if (isRangingRegime && !hasTrendContinuationConfirmation && profitR >= 0.55) {
    return {
      shouldHitAndRunExit: true,
      isRangingRegime,
      hasTrendContinuationConfirmation,
      isContinuationDoubtful,
      reasonCode: "RANGE_SCALP_TARGET",
      reason: `Range regime (ADX=${adx.toFixed(1)}) without confirmed continuation at +${profitR.toFixed(2)}R -> Full Hit & Run exit`,
    };
  }

  // Case B: Any trade (especially in range or post-TP1) where continuation turns doubtful while holding solid profit (+0.45R+)
  if (
    !hasTrendContinuationConfirmation &&
    isContinuationDoubtful &&
    (profitR >= 0.45 || (isRangingRegime && profitR >= 0.30 && (exitAction === "PROTECT" || !supportiveFlow)))
  ) {
    return {
      shouldHitAndRunExit: true,
      isRangingRegime,
      hasTrendContinuationConfirmation,
      isContinuationDoubtful,
      reasonCode: "DOUBTFUL_CONTINUATION_BANK",
      reason: `Continuation doubtful (flow=${supportiveFlow ? "OK" : "WEAK"}, exit=${exitAction}, cvdMixed=${cvdMixed}) at +${profitR.toFixed(2)}R -> Banking profit immediately`,
    };
  }

  // Case C: Already took TP1 (aClosed) and remaining runner starts fading in range / doubtful condition
  if (aClosed && !hasTrendContinuationConfirmation && significantFadeFromPeak && profitR >= 0.40) {
    return {
      shouldHitAndRunExit: true,
      isRangingRegime,
      hasTrendContinuationConfirmation,
      isContinuationDoubtful,
      reasonCode: "RUNNER_FADE_PROTECT",
      reason: `Post-TP1 runner faded from peak +${peakR.toFixed(2)}R to +${profitR.toFixed(2)}R without continuation confirmation -> Hit & Run full bank`,
    };
  }

  return {
    shouldHitAndRunExit: false,
    isRangingRegime,
    hasTrendContinuationConfirmation,
    isContinuationDoubtful,
    reasonCode: "NONE",
    reason: "Trend continuation confirmed or still developing",
  };
}
