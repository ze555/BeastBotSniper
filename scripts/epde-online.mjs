// Online, prequential paper-only decision research. No exchange orders.
export const HORIZONS=[1,5,15,60];
const MIN=60000, clamp=(x,m=4)=>Math.max(-m,Math.min(m,x));
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
const finite=(...x)=>x.every(Number.isFinite);
export function vector(f,q){
 if(!f||!q||!finite(f.price,f.atr,f.oi,f.oiAcceleration,f.spot,f.previousSpot,f.futures,f.previousFutures,f.bidDepletion,f.askDepletion,f.rvol,f.compression,f.strength,f.ret,f.btc,f.eth,f.funding,f.buyLiq,f.sellLiq,q.bid,q.ask)||f.price<=0||f.atr<=0||q.bid<=0||q.ask<q.bid)return null;
 return [1,f.oi*1000,f.oiAcceleration*1000,f.spot*3,(f.spot-f.previousSpot)*3,f.futures*3,(f.futures-f.previousFutures)*3,f.askDepletion-f.bidDepletion,Math.log(Math.max(.01,f.rvol)),1-f.compression,f.strength*200,f.ret*200,f.btc*200,f.eth*200,f.funding*1000,Math.sign(f.buyLiq-f.sellLiq)*Math.log1p(Math.abs(f.buyLiq-f.sellLiq)/10000),(q.ask-q.bid)/f.price*1000,f.atr/f.price*100].map(x=>clamp(x));
}
const cell=()=>({w:Array(18).fill(0),n:0,days:0,lastDay:-1,evalN:0,evalMean:0,evalDays:0,lastEvalDay:-1});
export function newBrain(){return {version:1,models:Object.fromEntries(HORIZONS.map(h=>[h,{long:cell(),short:cell()}])),pending:{},last:{},observed:0,discarded:0};}
const predict=(m,x)=>clamp(dot(m.w,x),250);
function update(m,x,y,p,day){
 const err=clamp(y-predict(m,x),100), scale=.06/(1+dot(x,x));
 for(let i=0;i<x.length;i++)m.w[i]=clamp(m.w[i]*.99995+scale*err*x[i],250);
 m.n++;if(day>m.lastDay){m.days++;m.lastDay=day;}
 // Evaluate the prediction recorded BEFORE its outcome and any intervening training.
 if(p>5){m.evalMean=m.evalN?m.evalMean*.98+y*.02:y;m.evalN++;if(day>m.lastEvalDay){m.evalDays++;m.lastEvalDay=day;}}
}
export function observeBrain(brain,symbol,f,q,now){
 const x=vector(f,q);if(!x||!Number.isFinite(now)||!Number.isFinite(q.at)||now-q.at>6000||q.at>now+2000)return false;
 const bucket=Math.floor(now/MIN);if(brain.last[symbol]===bucket)return false;
 brain.last[symbol]=bucket;
 const queue=brain.pending[symbol]??[], keep=[];
 for(const row of queue){
   const remaining=[];
   for(const h of row.remaining){
     const due=row.at+h*MIN;
     if(now<due){remaining.push(h);continue;}
     if(now-due>90000){brain.discarded++;continue;}
     const fee=.0005,slip=.0002;
     const buy=row.ask*(1+slip),sell=row.bid*(1-slip),exitSell=q.bid*(1-slip),exitBuy=q.ask*(1+slip);
     const long=10000*((exitSell-buy)-fee*(exitSell+buy))/buy;
     const short=10000*((sell-exitBuy)-fee*(sell+exitBuy))/sell;
     // Training labels exclude unknown funding: short horizons crossing a UTC hour are not used.
     // 60m is a pre-funding research label only; never used for execution.
     if(h!==60&&Math.floor(row.at/3600000)!==Math.floor(now/3600000)){brain.discarded++;continue;}
     const day=Math.floor(now/86400000);
     update(brain.models[h].long,row.x,clamp(long,250),row.pred[h].long,day);
     update(brain.models[h].short,row.x,clamp(short,250),row.pred[h].short,day);
   }
   if(remaining.length)keep.push({...row,remaining});
 }
 const pred=Object.fromEntries(HORIZONS.map(h=>[h,{long:predict(brain.models[h].long,x),short:predict(brain.models[h].short,x)}]));
 keep.push({at:now,bid:q.bid,ask:q.ask,x,pred,remaining:[...HORIZONS]});
 brain.pending[symbol]=keep.slice(-65);brain.observed++;
 return true;
}
const eligible=m=>m.n>=150&&m.days>=3&&m.evalN>=50&&m.evalDays>=3&&m.evalMean>3;
export function brainDecision(brain,f,q,barAt,position){
 const x=vector(f,q);
 if(!x)return {phase:'DATA_UNAVAILABLE',side:0,reason:'AI_DATA_UNAVAILABLE'};
 const projections=Object.fromEntries(HORIZONS.map(h=>[h,{long:predict(brain.models[h].long,x),short:predict(brain.models[h].short,x)}]));
 const base={barAt,atr:f.atr,level:(q.bid+q.ask)/2,flow:{spot:f.spot,futures:f.futures},projections,score:0,kind:'ONLINE_MODEL'};
 const edges={long:Math.min(projections[5].long,projections[15].long),short:Math.min(projections[5].short,projections[15].short)};
 const ready=Object.fromEntries(['long','short'].map(k=>[k,[5,15].every(h=>eligible(brain.models[h][k]))]));
 const candidates=['long','short'].filter(k=>ready[k]&&edges[k]>5).sort((a,b)=>edges[b]-edges[a]);
 const side=candidates[0]==='long'?1:candidates[0]==='short'?-1:0;
 const key=position?.side>0?'long':'short';
 const learnedExit=!!position&&ready[key]&&projections[5][key]<-10&&projections[15][key]<-10;
 if(!side)return {...base,phase:'WATCH',side:0,reason:ready.long||ready.short?'AI_WAIT_NO_NET_EDGE':'AI_LEARNING_WARMUP',learnedExit,ready};
 return {...base,phase:'TRIGGERED',side,reason:'AI_VALIDATED_NET_EDGE',score:edges[candidates[0]],riskScale:.5,learnedExit,ready};
}
export function brainSummary(b){return {observed:b.observed,discarded:b.discarded,pending:Object.values(b.pending).reduce((n,x)=>n+x.length,0),horizons:Object.fromEntries(HORIZONS.map(h=>[h,Object.fromEntries(['long','short'].map(k=>{const {n,days,evalN,evalMean,evalDays}=b.models[h][k];return [k,{n,days,evalN,evalMean,evalDays,ready:eligible(b.models[h][k])}]}))]))};}
