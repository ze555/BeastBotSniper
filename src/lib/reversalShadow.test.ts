import assert from "node:assert/strict";
import {readShortReversal,readReversal,trialNet,shortShadowNet,type ReversalBar} from "./reversalShadow.js";
const bars=(rows:number[][],buy=65):ReversalBar[]=>rows.map(([low,high,close],i)=>({openTime:i*60_000,closeTime:(i+1)*60_000-1,open:close,low,high,close,quoteVolume:100,takerBuyQuote:buy}));
const p=bars([[109,113,112],[108,112,111],[106,111,109],[103,109,105],[100,105,102],[102,106,105],[104,108,106],[103,107,105],[102,105,104],[104,107,106],[105,107,106],[107,110,109],[108.2,111,110],[108,110,109]]);
const now=840_000;
assert.equal(readShortReversal(p,p,now).stage,"CONFIRMED");
assert.equal(readShortReversal(p,[],now).stage,"UNKNOWN");
assert.equal(readShortReversal(p,p,now+120_000).stage,"UNKNOWN");
assert.equal(readShortReversal(p,p.map(x=>({...x,takerBuyQuote:30})),now).stage,"WATCH");
const failed=p.map((x,i)=>i===13?{...x,low:106,close:107}:x);
assert.notEqual(readShortReversal(failed,p,now).stage,"CONFIRMED");
const spike=p.map((x,i)=>i===10?{...x,high:111,close:109}:x);
assert.notEqual(readShortReversal(spike,[],now).stage,"CONFIRMED");
const x=shortShadowNet(100,2,90,0.001,0.001);
assert.ok(x.net<20&&x.net>19);
console.log("reversal shadow tests passed");

// Deterministic test fixtures only: mirror the tape to check bearish confirmation.
const bearish=p.map(b=>({...b,open:220-b.open,close:220-b.close,low:220-b.high,high:220-b.low,takerBuyQuote:b.quoteVolume-b.takerBuyQuote}));
assert.equal(readReversal("LONG",bearish,bearish,now).reason,"LOWER_HIGH_BREAK_RETEST_AND_EXECUTED_SPOT_SELLING");
assert.equal(readReversal("LONG",bearish,bearish,now).level,112);
assert.equal(readReversal("LONG",bearish,[],now).stage,"UNKNOWN");
assert.equal(readReversal("LONG",bearish,bearish.map(x=>({...x,takerBuyQuote:70})),now).reason,"BREAK_RETEST_WITHOUT_SPOT_SELLING");
const stalled=bars([[98,103,102],[99,104,103],[101,106,105],[102,107,106],[104,109,108],[105,111,110],[107,113,112],[109,115,114],[108,114,112],[108,114,112],[108,113.5,112],[109,114,113],[110,114,113],[110,114.5,114]],70);
assert.equal(readReversal("LONG",stalled,[],now).reason,"BUYING_WITHOUT_A_NEW_HIGH");
const long=trialNet("LONG",100,2,110,0.001,0.001);
assert.ok(long.execution<110&&long.net<20&&long.net>19);
console.log("long reversal and long paper-exit accounting tests passed");
