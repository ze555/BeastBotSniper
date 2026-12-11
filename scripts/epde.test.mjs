import assert from 'node:assert/strict';
import test from 'node:test';
const mod = await import('./epde-paper.mjs').catch(e => {
  if(e.code==='ERR_MODULE_NOT_FOUND' && e.url.endsWith('/epde-paper.mjs')) return {};
  throw e;
});
const {choosePressure, newLedger, stepLedger, validQuote, candleFrame} = mod;
const t=1_800_000_000_000;
const settings={fee:.0005,slip:.0002};
const market={barAt:t, bid:99.99,ask:100,bidQty:100,askQty:100,at:t, tick:0.01};
const signal={phase:'TRIGGERED',side:1,score:85,level:99.8,atr:.25};
const features={at:t,compression:.7,oiChange:.002,spot:.22,spotPrevious:.05,futures:.28,futuresPrevious:.04,rvol:2,atr:.25,high:99.8,low:99,close:100,book:.2,strength:.002,returnBtc:.001,returnEth:.001,funding:.0001};
test('fresh agreement opens a direction; compression itself only forms a setup',()=>{
  assert.equal(typeof choosePressure,'function');
  assert.equal(choosePressure(features).side,1);
  assert.equal(choosePressure({...features,close:99.5}).phase,'PRESSURE');
  assert.equal(choosePressure({...features,spot:-.28}).side,0);
  assert.equal(choosePressure({...features,spot:null}).phase,'DATA_UNAVAILABLE');
});
test('bearish price trigger and independently agreeing spot/futures can qualify a short',()=>{
  assert.equal(choosePressure({...features,spot:-.22,spotPrevious:-.03,futures:-.28,futuresPrevious:-.02,close:98.9,book:-.25,strength:-.002,returnBtc:-.001,returnEth:-.001}).side,-1);
});
test('quote refuses stale or crossed bid/ask',()=>{
  assert.equal(validQuote(market,t),true);
  assert.equal(validQuote({...market,ask:98},t),false);
  assert.equal(validQuote(market,t+21_000),false);
});
test('risk is bounded at paper entry; independent stop exits on valid quote without new signal and does not flip',()=>{
  const start=newLedger(t);
  const enter=stepLedger(start,'BTCUSDT',market,signal,t,settings);
  assert.equal(start.positions.BTCUSDT,undefined);
  const p=enter.state.positions.BTCUSDT;
  assert.equal(p.side,1);
  assert.ok(p.margin<1000 && p.margin===p.entry*p.qty/10);
  assert.ok(p.qty*p.risk<=5);
  const out=stepLedger(enter.state,'BTCUSDT',{...market,bid:98,ask:98.01,at:t+5000},null,t+5000,settings);
  assert.equal(out.state.positions.BTCUSDT,undefined);
  assert.equal(out.closed.reason,'STOP');
  assert.ok(out.closed.pnlBeforeFunding<0 && out.closed.fees>0);
  assert.equal(stepLedger(out.state,'BTCUSDT',market,signal,t,settings).state.positions.BTCUSDT,undefined);
});
test('same signal bar cannot retry, chase or open on stale data',()=>{
  const start=newLedger(t);
  assert.equal(stepLedger(start,'BTCUSDT',market,signal,t+100_000,settings).state.positions.BTCUSDT,undefined);
  const r=stepLedger(start,'BTCUSDT',{...market,bid:102,ask:102.01},signal,t,settings);
  assert.equal(r.reason,'CHASE_RISK');
  assert.equal(stepLedger(r.state,'BTCUSDT',market,signal,t,settings).state.positions.BTCUSDT,undefined);
});
test('closed candle frame excludes current candle and rejects a gap',()=>{
  const rows=Array.from({length:31},(_,i)=>[t+(i-30)*60000,99,101,98,100,10,t+(i-29)*60000-1,1000,100,5,600,0]);
  assert.equal(candleFrame(rows,t).at,t);
  assert.equal(candleFrame(rows.filter((_,i)=>i!==25),t),null);
});

test('BTC one-minute reversal guard ignores noise, verifies persistence, and closes basic EPDE without flipping',async()=>{
  const {createBtcReversalGuard}=await import('./epde-btc-guard.mjs');
  const g=createBtcReversalGuard();
  const btc={ret:-.002,imbalance:-.15,price:100000};
  const r=(ts,b=btc)=>g.observe('ETHUSDT',1,t,b,100,ts);
  assert.equal(r(t).confirmed,false);
  assert.equal(r(t+5_000).confirmed,false);
  assert.equal(r(t+10_000).confirmed,false);
  const confirmed=r(t+15_000);
  assert.equal(confirmed.confirmed,true);
  assert.equal(confirmed.threshold,.0015);
  const entry=stepLedger(newLedger(t),'ETHUSDT',market,signal,t,settings);
  const closed=stepLedger(entry.state,'ETHUSDT',{...market,at:t+15_000},
    {btcReversal:confirmed},t+15_000,settings);
  assert.equal(closed.reason,'BTC_REGIME_REVERSAL');
  assert.equal(closed.closed.btcReversalEvidence.confirmed,true);
  assert.equal(Object.keys(closed.state.positions).length,0);
  assert.equal(r(t+20_000,{...btc,imbalance:.1}).confirmed,false);
  assert.equal(r(t+25_000).confirmed,false);
  assert.equal(g.observe('AVAXUSDT',-1,t,{...btc,ret:.002,imbalance:.2},100,t).confirmed,false);
});
test('BTC guard raises threshold with volatility, resets after stale gap, and never exits on unavailable data',async()=>{
  const {createBtcReversalGuard}=await import('./epde-btc-guard.mjs');
  const g=createBtcReversalGuard();
  const weak={ret:-.0016,imbalance:-.20,price:100000};
  assert.equal(g.observe('LINKUSDT',1,t,weak,600,t).confirmed,false);
  const strong={...weak,ret:-.004};
  assert.equal(g.observe('LINKUSDT',1,t,strong,600,t+5_000).confirmed,false);
  assert.equal(g.observe('LINKUSDT',1,t,strong,600,t+30_000).confirmed,false);
  assert.equal(g.observe('LINKUSDT',1,t,null,600,t+35_000).confirmed,false);
  assert.equal(g.observe('LINKUSDT',1,t,strong,600,t+40_000).confirmed,false);
});
