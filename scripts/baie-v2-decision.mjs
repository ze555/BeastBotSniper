// BAIE V2: deterministic decision logic. Scores are heuristic, not calibrated probabilities.
export const V2_VERSION="2.0.0";
const avg=a=>a.reduce((x,y)=>x+y,0)/Math.max(1,a.length);
const median=a=>[...a].sort((x,y)=>x-y)[Math.floor(a.length/2)];
const clip=(x,a,b)=>Math.max(a,Math.min(b,x));
export function frame(a){
 if(!Array.isArray(a)||a.length<25||a.slice(-25).some(x=>!Array.isArray(x)||x.length<6||!x.slice(0,6).every(Number.isFinite)||x[3]<=0||x[2]<x[3]))return null;
 const p=a.at(-1),prev=a.slice(-25,-1),cl=p[4],atr=median(prev.slice(-20).map((x,i,z)=>Math.max(x[2]-x[3],i?Math.abs(x[2]-z[i-1][4]):0,i?Math.abs(x[3]-z[i-1][4]):0)));
 if(!(atr>0))return null;
 const fast=avg(a.slice(-8).map(x=>x[4])),slow=avg(a.slice(-24).map(x=>x[4])),path=a.slice(-24).reduce((s,x,i,z)=>s+(i?Math.abs(x[4]-z[i-1][4]):0),0),er=Math.abs(cl-a.at(-24)[4])/Math.max(path,1e-12);
 const trend=er>=.27&&Math.abs(fast-slow)>.35*atr?Math.sign(fast-slow):0;
 const hi=Math.max(...prev.slice(-12).map(x=>x[2])),lo=Math.min(...prev.slice(-12).map(x=>x[3])),volume=p[5]/Math.max(median(prev.map(x=>x[5])),1e-12);
 return {t:p[0],cl,open:p[1],high:p[2],low:p[3],atr,fast,slow,trend,er,hi,lo,volume,move:(cl-prev.at(-1)[4])/atr,compression:median(prev.slice(-6).map(x=>x[2]-x[3]))/atr,location:(cl-lo)/Math.max(hi-lo,1e-12),prior:prev.at(-1)[4]};
}
export function setup(frames,btc){
 const h=frames.h,m=frames.m,f=frames.f,e=frames.e;
 if(!h||!m||!f||!e)return {side:0,reason:"CANDLES_NOT_READY",regime:"UNKNOWN"};
 const s=e.move>=.12?1:e.move<=-.12?-1:0;
 if(!s)return {side:0,reason:"NO_EXECUTION_MOMENTUM",regime:m.trend?"TREND":"RANGE"};
 const breakout=s>0?f.cl>f.hi:f.cl<f.lo;
 const impulse=s*f.move>.55&&f.volume>=1.2;
 const macro=h.trend===s||m.trend===s;
 const independent=breakout&&impulse&&s*f.move>=1.2&&f.volume>=1.8;
 const conflict=h.trend===-s&&m.trend===-s;
 const btcConflict=btc?.m?.trend===-s&&btc?.f?.trend===-s;
 let mode=null,regime=m.trend===1?"TREND_UP":m.trend===-1?"TREND_DOWN":"RANGE";
 if(h.trend===-s&&m.trend===s&&breakout&&impulse){mode="REVERSAL";regime=s>0?"REVERSAL_UP":"REVERSAL_DOWN";}
 else if(breakout&&impulse&&(macro||independent)&&(!conflict||independent)){mode=f.compression<.75?"SQUEEZE":"EXPANSION";regime=s>0?"EXPANSION_UP":"EXPANSION_DOWN";}
 else if(macro&&!conflict&&s*f.move>=.1&&s*(e.cl-e.fast)>=0&&s*(f.cl-f.fast)>=-.25*f.atr&&Math.abs(e.move)<2.5){mode="TREND_PULLBACK";}
 else if(!h.trend&&!m.trend&&f.hi-f.lo>=5*f.atr&&((s>0&&f.location<.3)||(s<0&&f.location>.7))&&s*f.move>.25&&s*(e.cl-e.open)>0){mode="RANGE_REVERSAL";}
 if(!mode)return {side:0,regime,reason:"NO_REGIME_EDGE"};
 if(btcConflict&&!independent)return {side:0,regime,reason:"BTC_CONFLICT"};
 if(Math.abs(e.move)>3||Math.abs(f.move)>4)return {side:0,regime,reason:"CHASE_RISK"};
 return {side:s,mode,regime,independent,btcConflict,atr:f.atr,score:2+(macro?1:0)+(impulse?1:0)+(breakout?1:0),reason:"PRICE_STRUCTURE"};
}
export function decide(input){
 const {frames,btc,flow,book,ticker,oiChange,price,now,history=[]}=input,d=setup(frames,btc);
 const wait=reason=>({...d,side:0,reason});
 if(!d.side)return d;
 if(!Number.isFinite(price)||price<=0)return wait("PRICE_INVALID");
 if(!flow||!Number.isFinite(flow.at)||now-flow.at>10000||flow.at>now+2000||flow.coverageMs<60000||flow.count<10||flow.notional<500||!Number.isFinite(flow.delta30)||!Number.isFinite(flow.delta60))return wait("FLOW_WARMUP_OR_MISSING");
 if(!book||now-book.at>15000||book.at>now+2000||!Number.isFinite(book.spreadBps)||book.spreadBps>20||book.spreadBps<0||Math.min(book.bid,book.ask)<500||!Number.isFinite(book.imbalance))return wait("BOOK_MISSING_OR_THIN");
 if(!ticker||now-ticker.ts>30000||!Number.isFinite(ticker.funding)||!Number.isFinite(oiChange))return wait("OI_FUNDING_WARMUP");
 const s=d.side;
 if(s*flow.delta30<.10||s*flow.delta60<.06)return wait("AGGRESSOR_FLOW_CONFLICT");
 if(s*book.imbalance<-.45)return wait("BOOK_OPPOSITION");
 if(s*ticker.funding>.001)return wait("CROWDED_FUNDING");
 const fee=.0006,slip=.0002,roundCost=price*(2*(fee+slip)+book.spreadBps/10000+Math.abs(ticker.funding));
 const stop=Math.max(1.15*d.atr,price*.0025,roundCost*2.5);
 const target=d.mode==="RANGE_REVERSAL"?Math.min(2*stop,Math.abs((frames.f.hi+frames.f.lo)/2-price)):2.5*stop;
 if(stop>price*.05||target<1.6*stop||target<3*roundCost)return wait("INSUFFICIENT_NET_ROOM");
 let score=d.score+Math.min(2,Math.max(0,s*flow.delta60*3))+clip(s*book.imbalance,-.5,.7)+(oiChange>.001?.5:oiChange<-.004?-.4:0);
 // Bounded empirical feedback, no fabricated calibrated win probability.
 const hist=history.filter(x=>x.mode===d.mode&&x.side===s&&Number.isFinite(x.pnl)&&Number.isFinite(x.riskCash)&&x.riskCash>0).slice(-40);
 let empiricalR=null;
 if(hist.length>=20){empiricalR=avg(hist.map(x=>clip(x.pnl/x.riskCash,-3,4)));score+=clip(empiricalR,-.8,.8);if(empiricalR<-.25)return wait("NEGATIVE_OBSERVED_EDGE");}
 if(score<4.0)return wait("LOW_CONFLUENCE");
 const prior=hist.slice(-3);if(prior.length===3&&prior.every(x=>x.pnl<0)&&now-prior.at(-1).closedAt<1800000)return wait("LOSS_COOLDOWN");
 return {...d,reason:"STRUCTURE_FLOW_COST_ALIGNED",score,empiricalR,riskFraction:clip(.003*(score/5),.002,.005)*(d.btcConflict?.5:1),stopDistance:stop,targetDistance:target,flowDelta:flow.delta60,bookImbalance:book.imbalance,oiChange,funding:ticker.funding};
}
export function checksV2(){
 const h={trend:1},m={trend:1},f={trend:1,cl:105,hi:104,lo:92,move:1.3,volume:2,atr:1,compression:.6,fast:103,location:1.1},e={move:.6,cl:105,fast:104,open:104},now=1800000000000;
 const long={frames:{h,m,f,e},btc:{m,f},flow:{at:now,coverageMs:65000,count:40,notional:10000,delta30:.4,delta60:.35},book:{at:now,spreadBps:2,bid:10000,ask:9000,imbalance:.05},ticker:{ts:now,funding:.0001},oiChange:.002,price:105,now};
 const a=decide(long);if(a.side!==1||a.mode!=="SQUEEZE")throw Error("LONG");
 const short={...long,frames:{h:{trend:-1},m:{trend:-1},f:{...f,cl:95,hi:108,lo:96,move:-1.3,fast:97},e:{move:-.6,cl:95,fast:96,open:96}},btc:{m:{trend:-1},f:{trend:-1}},flow:{...long.flow,delta30:-.4,delta60:-.35},price:95};
 if(decide(short).side!==-1)throw Error("SHORT");
 if(decide({...long,flow:null}).side!==0)throw Error("missing flow");
 if(decide({...long,flow:{...long.flow,at:now-11000}}).side!==0)throw Error("stale flow");
 if(decide({...long,book:{...long.book,spreadBps:50}}).side!==0)throw Error("bad spread");
 if(decide({...long,flow:{...long.flow,delta30:-.4}}).side!==0)throw Error("opposing flow");
 if(decide({...long,ticker:{ts:now,funding:.002}}).side!==0)throw Error("funding crowd");
 if(decide({...long,history:Array.from({length:20},()=>({mode:"SQUEEZE",side:1,pnl:-1,riskCash:1,closedAt:now}))}).side!==0)throw Error("negative edge");
 if(frame([])!==null)throw Error("bad candles");
 return "9 V2 decision assertions passed";
}
