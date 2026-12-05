import assert from "node:assert/strict";
import {QUARTER,closedQuarter,classifyShortMarket,evaluateHybridShort,hybridTrailStop} from "./hybridShort.js";
const now=1800000000000;
const end=closedQuarter(now);
function bars(slope:number){
 return Array.from({length:124},(_,i)=>{const close=100+slope*i,openTime=end+1-(124-i)*QUARTER;
 return {openTime,closeTime:openTime+QUARTER-1,open:close+.04,high:close+.12,low:close-.04,close,quoteVolume:1000,takerBuyQuote:400};});
}
const down=bars(-.24),range=bars(0),up=bars(.10);
assert.equal(classifyShortMarket(down,end).mode,"TREND");
assert.equal(classifyShortMarket(range,end).reason,"SHORT_RANGE_BLOCK");
assert.equal(classifyShortMarket(up,end).mode,null);
const asset=bars(-.10);Object.assign(asset[123],{open:87.8,high:87.85,low:87.46,close:87.48,quoteVolume:1800});
assert.equal(evaluateHybridShort(asset,down,now)?.side,"SHORT");
assert.equal(evaluateHybridShort(asset,range,now),null);
assert.equal(evaluateHybridShort(asset,down,now+300001),null);
assert.equal(evaluateHybridShort(asset.slice(1,-1),down,now),null);
assert.equal(classifyShortMarket(down.filter((_,i)=>i!==30),end).mode,null);
assert.equal(hybridTrailStop(100,2,96,106),99.5);
assert.equal(hybridTrailStop(100,2,94,99.5),96.5);
assert.equal(hybridTrailStop(100,2,99,96.5),96.5);
console.log("HYBRID SHORT TEST PASSED");
