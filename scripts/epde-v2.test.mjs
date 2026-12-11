import test from 'node:test';
import assert from 'node:assert/strict';
const imp=await import('./epde-stream.mjs').catch(e=>e.code==='ERR_MODULE_NOT_FOUND'?{}:Promise.reject(e));
const {DepthBook,FlowBuckets}=imp;
const now=1_800_000_000_000;
test('depth accepts only a bridged snapshot and resets on a sequence gap',()=>{
 assert.equal(typeof DepthBook,'function');
 const b=new DepthBook();
 b.seed({lastUpdateId:52,bids:[[99,4],[98,2],[97,2],[96,2],[95,2]],asks:[[101,4],[102,2],[103,2],[104,2],[105,2]]});
 assert.equal(b.quote(now),null);
 assert.equal(b.apply({U:51,u:55,pu:50,T:now,b:[[99,2]],a:[]}),true);
 assert.equal(b.quote(now).bid,99);
 assert.equal(b.apply({U:58,u:58,pu:57,T:now+100,b:[],a:[]}),false);
 assert.equal(b.quote(now+100),null);
});
test('spot aggressive buy and sell amounts produce signed rolling CVD, with cold start distinct from zero',()=>{
 const w=new FlowBuckets(now);
 assert.equal(w.frame(now+10_000),null);
 w.add({a:10,T:now+30_000,p:'100',q:'1',m:true},now+30_000);
 w.add({a:11,T:now+115_000,p:'100',q:'1',m:false},now+115_000);
 w.add({a:12,T:now+115_100,p:'100',q:'1',m:false},now+115_100);
 assert.deepEqual(w.frame(now+120_000),{imbalance:1,previous:-1,delta:200,previousDelta:-100,price:100,ret:0,totals:{since:now,qty:3,notional:300,at:now+115_100}});
});
const {PressureModel,marketKind}=await import('./epde-pressure.mjs').catch(e=>e.code==='ERR_MODULE_NOT_FOUND'?{}:Promise.reject(e));
test('liquidations are classified only when OI and reported prints agree',()=>{
 assert.equal(typeof marketKind,'function');
 assert.equal(marketKind({ret:.003,oi:-.01,buyLiq:100,sellLiq:10,futures:.4}),'SHORT_SQUEEZE');
 assert.equal(marketKind({ret:-.003,oi:-.01,buyLiq:null,sellLiq:null,futures:-.4}),'UNCONFIRMED');
});
test('market history warms separately per symbol, then pressure precedes trigger',()=>{
 const m=new PressureModel();
 const neutral={at:now,price:99.6,high:100,low:99,atr:.3,compression:.55,oi:.003,oiAcceleration:.003,
  futures:.04,previousFutures:.02,spot:.02,previousSpot:.01,rvol:.9,strength:0,bidDepletion:.05,askDepletion:.05,
  funding:.00001,buyLiq:0,sellLiq:0,ret:.0001,btc:0,eth:0};
 for(let i=0;i<28;i++)m.examine('BTCUSDT',{...neutral,at:now+i*5_000,futures:neutral.futures+i*.001});
 const t=now+28*5_000;
 const high={...neutral,at:t,futures:.65,spot:.58,strength:.004,rvol:2,askDepletion:.8,ret:.003};
 assert.equal(m.examine('ETHUSDT',high).phase,'WARMING');
 const form=m.examine('BTCUSDT',high);
 assert.equal(form.phase,'PRESSURE');assert.ok(form.longScore>form.shortScore);
 assert.equal(m.examine('BTCUSDT',{...high,at:t+5_000,price:100.1}).phase,'TRIGGERED');
});
const {replayObserved}=await import('./epde-replay.mjs');
test('replay refuses to turn missing 30-day order flow into a fabricated P&L',()=>{
 const r=replayObserved([{source:'BINANCE_PUBLIC_EPDE_V2',symbol:'BTCUSDT',at:now,features:{}}]);
 assert.equal(r.status,'INSUFFICIENT_OBSERVED_HISTORY');
 assert.equal(r.epde,undefined);
});
const {createStream}=imp;
const {EventEmitter}=await import('node:events');
test('three Binance feeds are distinct and a disconnected book is invalidated',async()=>{
 class FakeSocket extends EventEmitter{
   static all=[];
   constructor(url){super();this.url=url;FakeSocket.all.push(this);}
   terminate(){this.emit('close');}
 }
 const rows=(price)=>Array.from({length:5},(_,i)=>[price+i,1]);
 const read=async()=>({lastUpdateId:52,bids:rows(95),asks:rows(101)});
 const stream=createStream(['BTCUSDT'],read,{clock:()=>now,WS:FakeSocket});
 try{
   stream.start();
   const [depth,usd,spot]=FakeSocket.all;
   assert.match(depth.url,/\/public\/stream.*depth@100ms/);
   assert.match(usd.url,/\/market\/stream.*aggTrade.*markPrice@1s.*forceOrder/);
   assert.match(spot.url,/data-stream\.binance\.vision/);
   for(const s of FakeSocket.all)s.emit('open');
   depth.emit('message',JSON.stringify({data:{s:'BTCUSDT',e:'depthUpdate',U:51,u:55,pu:50,T:now,b:[],a:[]}}));
   await new Promise(resolve=>setImmediate(resolve));
   assert.equal(stream.symbol('BTCUSDT').quote.bid,99);
   depth.terminate();
   assert.equal(stream.symbol('BTCUSDT').quote,null);
 }finally{stream.stop();}
});
test('archive uses observation time rather than the earlier score bucket for freshness',async()=>{
 const {observedRow}=await import('./epde-runtime.mjs');
 assert.equal(typeof observedRow,'function');
 const q={at:now+4_500,bid:99,ask:100,bidQty:5,askQty:5};
 const result=observedRow('BTCUSDT',q,{at:now},now+4_600);
 assert.equal(result.at,now+4_600);
 assert.equal(result.features.at,now);
 assert.equal(observedRow('BTCUSDT',q,{at:now},now+30_000),null);
});
test('OI tolerates provider snapshot lag but not a stale or non-monotonic sequence',async()=>{
 const {oiObservation,oiImpulse}=await import('./epde-sampling.mjs');
 const old={symbol:'BTCUSDT',time:now-17_000,openInterest:'123'};
 assert.deepEqual(oiObservation('BTCUSDT',old,now),{t:now-17_000,v:123});
 assert.equal(oiObservation('BTCUSDT',{...old,time:now-30_000},now),null);
 assert.ok(oiImpulse([{t:now-110_000,v:100},{t:now-60_000,v:101},{t:now-10_000,v:104}],now).accel>0);
 assert.equal(oiImpulse([{t:now-110_000,v:100},{t:now-10_000,v:101},{t:now-10_000,v:104}],now),null);
});
test('an open position distinguishes absorption from flow reversal and missing data',async()=>{
 const {positionLifecycle}=await import('./epde-pressure.mjs');
 const f={spot:.2,futures:.3,price:100,atr:.5,ret:.0001,oi:-.001};
 assert.equal(positionLifecycle(1,f),'EXHAUSTION');
 assert.equal(positionLifecycle(1,{...f,ret:.003,oi:.002}),'EXTENDING');
 assert.equal(positionLifecycle(1,{...f,spot:-.2,futures:-.3}),'EXHAUSTION');
 assert.equal(positionLifecycle(-1,{...f,spot:-.2,futures:-.3}),'EXHAUSTION');
 assert.equal(positionLifecycle(1,{...f,spot:null}),'DATA_UNAVAILABLE');
});
