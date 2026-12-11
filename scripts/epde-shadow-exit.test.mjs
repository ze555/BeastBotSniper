import test from 'node:test';
import assert from 'node:assert/strict';
import {rollingModel,marketDecision,chooseExit,fundingFromActualEvents} from './epde-shadow-exit.mjs';
const Q=900000,t=1810000000000;
function mkRows(scale){let p=100;return Array.from({length:97},(_,i)=>{if(i)p*=Math.exp(scale*(.9*Math.sin(i*1.23)+.18*Math.cos(i*.8)));return {at:t-96*Q+i*Q,close:p};});}
test('rolling 96 returns from aligned closed candles, reject missing or stale rows',()=>{
 const btc=mkRows(.004),alt=mkRows(.006),now=t+1000;
 const m=rollingModel(alt,btc,now);
 assert.equal(m.samples,96);assert.ok(m.sigma15>0);assert.ok(Math.abs(m.beta-1.5)<1e-9);
 assert.equal(rollingModel(alt.slice(1),btc,now),null);
 assert.equal(rollingModel(alt.map((x,i)=>i===25?{...x,at:x.at+30000}:x),btc,now),null);
 assert.equal(rollingModel(alt,btc,now+21*60000),null);
});
test('matched BTC anchor and long/short extrema give coherent systemic ratios',()=>{
 const m={sigma15:.01,beta:1.5};
 const p={side:1,extreme:100,extremeAt:t-15*60000,btcAtExtreme:50000,flowAnchor:{since:1,qty:100,notional:10000}};
 const x=marketDecision(p,{price:98,totals:{since:1,qty:110,notional:10900,at:t}}, {price:49500},m,t);
 assert.ok(Math.abs(x.z-2)<1e-9);assert.ok(Math.abs(x.S-.75)<1e-9);
 assert.equal(x.avwap,90);assert.equal(x.vwapOpposing,false);
 const s={side:-1,extreme:100,extremeAt:t-15*60000,btcAtExtreme:50000,flowAnchor:{since:1,qty:100,notional:10000}};
 const y=marketDecision(s,{price:102,totals:{since:1,qty:110,notional:10900,at:t}}, {price:50500},m,t);
 assert.ok(y.z>1.9&&y.S>.7&&y.vwapOpposing);
 assert.equal(marketDecision(s,{price:102,totals:{since:2,qty:110,notional:10900,at:t}}, {price:50500},m,t).avwap,null);
});
test('partial protection requires positive net profit and never repeats',()=>{
 const p={side:1,stop:98,entry:100,remainingQty:1,initialQty:1,openedAt:t-200000,thirdTaken:false,halfTaken:false};
 const q={bid:101,ask:101.02,bidQty:1,askQty:1,at:t};
 assert.equal(chooseExit(p,{reason:'OBSERVED',z:.7,S:.7,vwapOpposing:false},null,t,q).fraction,1/3);p.thirdTaken=true;
 assert.equal(chooseExit(p,{reason:'OBSERVED',z:.7,S:.7,vwapOpposing:false},null,t,q).fraction,0);
 assert.equal(chooseExit(p,{reason:'OBSERVED',z:1.3,S:.1,vwapOpposing:false},null,t,q).fraction,.5);
 assert.equal(chooseExit(p,{reason:'OBSERVED',z:1.3,S:.9,vwapOpposing:true},null,t,q).fraction,1);
 assert.equal(chooseExit(p,{reason:'OBSERVED',z:2.1,S:0,vwapOpposing:false},null,t,q).fraction,1);
 assert.equal(chooseExit({...p,stop:102},{reason:'DATA_UNAVAILABLE'},null,t,q).reason,'SHADOW_HARD_STOP');
 assert.equal(chooseExit(p,{reason:'OBSERVED',z:.8,S:.7},-1,t,q).fraction,0);
});
test('actual funding event sees quantity remaining at event time',()=>{
 const p={symbol:'ETHUSDT',side:1,openedAt:t,initialQty:10,exitSlices:[{qty:4,at:t+5000},{qty:6,at:t+30000}]};
 const rows=[{fundingTime:t+10000,fundingRate:'.001',markPrice:'2000'}];
 assert.equal(fundingFromActualEvents(p,rows,t+30000),12);
 assert.equal(fundingFromActualEvents(p,null,t+30000),null);
});
