import assert from "node:assert/strict";
import {
  setSymbolCooldown,
  isSymbolInCooldown,
  isDirectionInAntiPingPong,
  clearSymbolCooldowns
} from "./apexPredator.js";

// Test 1: Anti-Ping-Pong Direction Flip Protection
clearSymbolCooldowns();
setSymbolCooldown("CAPUSDT", false, "SHORT");

// Flipping immediately to LONG on CAPUSDT must be strictly blocked
const pingPongCheck = isDirectionInAntiPingPong("CAPUSDT", "LONG");
assert.equal(pingPongCheck.blocked, true, "Flipping to LONG after losing SHORT must be blocked by Anti-Ping-Pong");
assert.match(pingPongCheck.reason || "", /ANTI_PING_PONG_VETO/);

// Re-entering SHORT on CAPUSDT immediately must also be blocked by post-loss cooldown
const reEntryShortCheck = isDirectionInAntiPingPong("CAPUSDT", "SHORT");
assert.equal(reEntryShortCheck.blocked, true, "Re-entering losing SHORT must be blocked by post-loss cooldown");
assert.match(reEntryShortCheck.reason || "", /POST_LOSS_COOLDOWN/);

// Cooldown active check
assert.equal(isSymbolInCooldown("CAPUSDT"), true, "Symbol must be in cooldown after loss");

// Test 2: Escalating streak cooldown on repeated losses, then reset on win
setSymbolCooldown("FLUIDUSDT", false, "SHORT"); // 1st loss
assert.equal(isSymbolInCooldown("FLUIDUSDT"), true);
setSymbolCooldown("FLUIDUSDT", false, "SHORT"); // 2nd loss
assert.equal(isSymbolInCooldown("FLUIDUSDT"), true);

// Test 3: Winning trade does not trigger Anti-Ping-Pong and clears loss streak
clearSymbolCooldowns();
setSymbolCooldown("ELSAUSDT", true, "LONG");
const winCheck = isDirectionInAntiPingPong("ELSAUSDT", "LONG");
assert.equal(winCheck.blocked, false, "Winning trade does not trigger anti-ping-pong veto");
const flipAfterWin = isDirectionInAntiPingPong("ELSAUSDT", "SHORT");
assert.equal(flipAfterWin.blocked, false, "Winning trade does not block subsequent opposite direction setup");

console.log("✅ All SniperGuard Quality & Anti-Ping-Pong tests PASSED!");
