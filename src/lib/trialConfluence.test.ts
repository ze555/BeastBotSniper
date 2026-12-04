import assert from "node:assert/strict";
import {checkTrialConfluence,trialSpotSymbol} from "./trialConfluence.js";
const row=(i:number,low:number,high:number,close:number,vol=100,buy=vol*.65)=>({openTime:i*60000,closeTime:(i+1)*60000-1,open:close,high,low,close,quoteVolume:vol,takerBuyQuote:buy});
const p=Array.from({length:20},(_,i)=>row(i,99,100,99.7)).concat([
 row(20,99.8,100.8,100.4,180),row(21,100.1,100.7,100.45,120),row(22,99.95,100.45,100.2,100),
 row(23,100.15,100.6,100.4),row(24,100.35,100.7,100.6)
]);
const now=25*60000;
assert.equal(checkTrialConfluence("LONG",p,now).allow,true);
const neg=p.map(b=>({...b,open:200-b.open,close:200-b.close,high:200-b.low,low:200-b.high,takerBuyQuote:b.quoteVolume-b.takerBuyQuote}));
assert.equal(checkTrialConfluence("SHORT",neg,now).allow,true);
assert.equal(checkTrialConfluence("LONG",p,now+120000).grade,"UNKNOWN");
assert.equal(checkTrialConfluence("LONG",p.filter((_,i)=>i!==5),now).allow,false);
assert.equal(checkTrialConfluence("LONG",p.map((b,i)=>i>=22?{...b,takerBuyQuote:b.quoteVolume*.4}:b),now).reason,"SPOT_FLOW_NOT_SUPPORTING");
assert.equal(checkTrialConfluence("LONG",p.map((b,i)=>i===20?{...b,quoteVolume:100,takerBuyQuote:60}:b),now).reason,"BREAK_VOLUME_NOT_SUPPORTING");
assert.equal(checkTrialConfluence("LONG",p.map((b,i)=>i===24?{...b,open:102,high:102.2,close:102}:b),now).reason,"MOVE_OVEREXTENDED");
assert.equal(checkTrialConfluence("LONG",p.map((b,i)=>i===22?{...b,low:99,close:99.8}:b),now).allow,false);
assert.equal(trialSpotSymbol("1000SHIBUSDT"),"SHIBUSDT");
assert.equal(trialSpotSymbol("1000UNKNOWNUSDT"),"1000UNKNOWNUSDT");
assert.equal(checkTrialConfluence("LONG",p.map((b,i)=>i===0?{...b,quoteVolume:0,takerBuyQuote:0}:b),now).allow,true);
assert.equal(checkTrialConfluence("LONG",p.map((b,i)=>i>=22?{...b,quoteVolume:0,takerBuyQuote:0}:b),now).reason,"SPOT_INSUFFICIENT_TRADES");
console.log("confluence fixtures passed on both sides; stale, ill-aligned and late entries rejected");
