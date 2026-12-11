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

test('V2 BTC guard requires adaptive 20bps move, 12% taker pressure and two alt confirmations',async()=>{
  const {createBtcReversalGuard}=await import('./epde-btc-guard.mjs');
  const g=createBtcReversalGuard({version:2});
  const btc={ret:-.0022,imbalance:-.16,price:100000};
  const alt={price:100,atr:.5,ret:-.002,spot:-.15,futures:-.14};
  const obs=(ts,b=btc,a=alt)=>g.observe('ETHUSDT',1,t,b,100,ts,a);
  assert.equal(obs(t,{...btc,ret:-.0016}).reason,'BTC_WARNING_ONLY');
  assert.equal(obs(t,{...btc,imbalance:-.09}).reason,'BTC_WARNING_ONLY');
  assert.equal(obs(t,btc,{...alt,spot:.15,futures:.14}).reason,'ALT_NOT_CONFIRMED');
  assert.equal(obs(t).confirmed,false);
  assert.equal(obs(t+5_000).confirmed,false);
  assert.equal(obs(t+10_000).confirmed,false);
  const c=obs(t+15_000);
  assert.equal(c.confirmed,true);
  assert.equal(c.threshold,.002);
  assert.equal(c.altConfirmation.count,3);
  assert.equal(obs(t+20_000,btc,{...alt,spot:.1,futures:.1}).confirmed,false);
  assert.equal(obs(t+25_000).confirmed,false);
  assert.equal(g.observe('AVAXUSDT',1,t,btc,300,t,alt).reason,'BTC_WARNING_ONLY');
});
test('V2 BTC guard validates short direction, missing flow and stale confirmation cadence',async()=>{
  const {createBtcReversalGuard}=await import('./epde-btc-guard.mjs');
  const g=createBtcReversalGuard({version:2});
  const up={ret:.0025,imbalance:.15,price:100000};
  const alt={price:100,atr:.5,ret:.002,spot:.15,futures:.13};
  const f=ms=>g.observe('LINKUSDT',-1,t,up,100,t+ms,alt);
  assert.equal(f(0).confirmed,false);
  assert.equal(f(5_000).confirmed,false);
  assert.equal(f(30_000).confirmed,false);
  assert.equal(f(35_000).confirmed,false);
  assert.equal(f(45_000).confirmed,false);
  assert.equal(f(50_000).confirmed,true);
  assert.equal(g.observe('DOGEUSDT',-1,t,up,100,t,null).reason,'ALT_DATA_UNAVAILABLE');
  assert.equal(g.observe('DOGEUSDT',1,t,up,100,t,alt).reason,'BTC_NO_ALERT');
});
test('V2 paper profit lock activates at net 0.5R and existing stop remains for legacy',()=>{
  const fees={fee:.0001,slip:0};
  const entry=stepLedger(newLedger(t),'ETHUSDT',market,signal,t,fees);
  const p=entry.state.positions.ETHUSDT;
  assert.ok(p);
  const bid=p.entry+.6*p.risk;
  const q={...market,bid,ask:bid+.01,at:t+5000};
  const enabled=stepLedger(entry.state,'ETHUSDT',q,{protectProfit:true},t+5000,fees);
  const old=stepLedger(entry.state,'ETHUSDT',q,null,t+5000,fees);
  assert.ok(enabled.state.positions.ETHUSDT.stop>p.stop);
  assert.ok(enabled.state.positions.ETHUSDT.peakNetR>=.5);
  assert.equal(old.state.positions.ETHUSDT.stop,p.stop);
  const locked=enabled.state.positions.ETHUSDT.stop;
  const retreat={...q,bid:locked-.001,ask:locked+.009,at:t+10_000};
  const closed=stepLedger(enabled.state,'ETHUSDT',retreat,{protectProfit:true},t+10_000,fees);
  assert.equal(closed.closed.reason,'TRAIL_STOP');
  assert.ok(closed.closed.pnl>0);
});
