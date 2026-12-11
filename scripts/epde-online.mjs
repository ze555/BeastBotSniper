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

// Five specialists, each with its own online return regressors and out-of-sample
// prediction scores. Routing uses observable state at prediction time, not future labels.
export const EXPERTS=['TREND','EXPLOSION','REVERSAL','RANGE','LIQUIDITY'];
const sigmoid=x=>1/(1+Math.exp(-x));
const newExperts=()=>Object.fromEntries(EXPERTS.map(k=>[k,Object.fromEntries(HORIZONS.map(h=>[h,{long:cell(),short:cell()}]))]));
export function routing(x){
 const trend=Math.abs((x[11]+x[12]+x[13])/3), flow=Math.abs((x[3]+x[5])/2), accel=Math.abs((x[4]+x[6])/2);
 const reversal=Math.max(0,-x[11]*(x[3]+x[5])/2)+Math.max(0,-x[11]*x[7]);
 return {TREND:sigmoid(2*trend+flow-1.2),EXPLOSION:sigmoid(2*x[9]+Math.max(0,x[8])+Math.abs(x[2])+accel-1.7),REVERSAL:sigmoid(2*reversal+Math.abs(x[15])-1.5),RANGE:sigmoid(1.2-2*trend-flow-Math.abs(x[8])),LIQUIDITY:sigmoid(Math.abs(x[7])+Math.abs(x[15])+flow-1)};
}
const expertVector=(k,x)=>{
 // Keep the common feature vector dimensions; deliberately apply different
 // nonlinear interactions so specialists aren't identical clones.
 const y=x.slice();
 if(k==='TREND'){y[10]=clamp(x[10]*(1+Math.abs(x[11])));y[11]=clamp(x[11]*(1+Math.abs(x[12]+x[13])/2));y[7]*=.4;}
 if(k==='EXPLOSION'){y[8]=clamp(x[8]*(1+Math.max(0,x[9])));y[2]=clamp(x[2]*(1+Math.abs(x[4]+x[6])/2));y[11]*=.5;}
 if(k==='REVERSAL'){y[3]=clamp(x[3]-x[11]);y[5]=clamp(x[5]-x[11]);y[7]=clamp(x[7]*(1+Math.abs(x[11])));}
 if(k==='RANGE'){y[11]=clamp(-x[11]*(1+Math.max(0,x[9])));y[10]=clamp(-x[10]);y[2]*=.4;}
 if(k==='LIQUIDITY'){y[7]=clamp(x[7]*(1+Math.abs(x[15])));y[15]=clamp(x[15]*(1+Math.abs(x[5])));y[12]*=.4;y[13]*=.4;}
 return y;
};
function ensureExperts(b){if(!b.experts)b.experts=newExperts();return b.experts;}
const forecast=(models,x)=>Object.fromEntries(HORIZONS.map(h=>[h,{long:predict(models[h].long,x),short:predict(models[h].short,x)}]));
const expertForecast=(experts,x)=>Object.fromEntries(EXPERTS.map(k=>[k,forecast(experts[k],expertVector(k,x))]));
// Prequential quality of each specialist is learned from its *own* stored forecasts.
// Keep weights bounded; past profit is not a guarantee of future profit.
const expertWeight=(m5,m15,r)=>r*Math.exp(clamp(Math.min(m5.evalMean,m15.evalMean)/25,2));
function expertChoice(brain,x){
 const experts=brain.experts??newExperts(), route=routing(x), forecasts=expertForecast(experts,x);
 const actions={};
 for(const side of ['long','short']){
   const candidates=EXPERTS.filter(k=>[5,15].every(h=>eligible(experts[k][h][side])));
   const weights=Object.fromEntries(candidates.map(k=>[k,expertWeight(experts[k][5][side],experts[k][15][side],route[k])]));
   const total=Object.values(weights).reduce((s,v)=>s+v,0);
   const projections=Object.fromEntries(HORIZONS.map(h=>[h,total?candidates.reduce((s,k)=>s+weights[k]*forecasts[k][h][side],0)/total:0]));
   const normalized=Object.fromEntries(candidates.map(k=>[k,weights[k]/total]));
   const leader=candidates.sort((a,b)=>weights[b]-weights[a])[0]??null;
   actions[side]={ready:total>0,projections,weights:normalized,leader,edge:Math.min(projections[5],projections[15])};
 }
 return {actions,route,forecasts};
}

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
 const experts=ensureExperts(brain);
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
     // Pre-upgrade pending rows train the unchanged reference only; no invented expert forecasts.
     if(row.expertPred&&row.route)for(const k of EXPERTS){if(row.route[k]<.35)continue;const ex=expertVector(k,row.x);update(experts[k][h].long,ex,clamp(long,250),row.expertPred[k][h].long,day);update(experts[k][h].short,ex,clamp(short,250),row.expertPred[k][h].short,day);}
   }
   if(remaining.length)keep.push({...row,remaining});
 }
 const pred=Object.fromEntries(HORIZONS.map(h=>[h,{long:predict(brain.models[h].long,x),short:predict(brain.models[h].short,x)}]));
 keep.push({at:now,bid:q.bid,ask:q.ask,x,pred,route:routing(x),expertPred:expertForecast(experts,x),remaining:[...HORIZONS]});
 brain.pending[symbol]=keep.slice(-65);brain.observed++;
 return true;
}
const eligible=m=>m.n>=150&&m.days>=3&&m.evalN>=50&&m.evalDays>=3&&m.evalMean>3;
export function referenceDecision(brain,f,q,barAt,position){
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

export function brainDecision(brain,f,q,barAt,position,{ensemble=false}={}){
 const ref=referenceDecision(brain,f,q,barAt,position);
 if(!ensemble)return ref;
 const x=vector(f,q);
 if(!x)return ref;
 const {actions,route}=expertChoice(brain,x);
 const {long,short}=actions,ready={long:long.ready,short:short.ready};
 const projections=Object.fromEntries(HORIZONS.map(h=>[h,{long:long.projections[h],short:short.projections[h]}]));
 const candidates=['long','short'].filter(k=>actions[k].ready&&actions[k].edge>5).sort((a,b)=>actions[b].edge-actions[a].edge);
 const choice=candidates[0], side=choice==='long'?1:choice==='short'?-1:0;
 const key=position?.side>0?'long':'short';
 // Exit only on qualified model evidence; normal ledger stop/flow/timeout remain.
 const learnedExit=!!position&&actions[key].ready&&actions[key].projections[5]<-10&&actions[key].projections[15]<-10;
 const base={...ref,kind:'MIXTURE_OF_EXPERTS',projections,ready,learnedExit,expert:choice?actions[choice].leader:null,expertWeights:{long:long.weights,short:short.weights},regimeAffinity:route,reference:{side:ref.side,projections:ref.projections,ready:ref.ready}};
 return side?{...base,phase:'TRIGGERED',side,score:actions[choice].edge,reason:'AI_EXPERT_NET_EDGE',riskScale:.5}:{...base,phase:'WATCH',side:0,score:0,reason:ready.long||ready.short?'AI_WAIT_NO_NET_EDGE':'AI_EXPERT_WARMUP'};
}
export function brainSummary(b){return {policy:'FIVE_EXPERTS_PREQUENTIAL_V1',experts:Object.fromEntries(EXPERTS.map(k=>[k,Object.fromEntries([5,15].map(h=>[h,Object.fromEntries(['long','short'].map(d=>{const v=b.experts?.[k]?.[h]?.[d]??cell();return [d,{n:v.n,days:v.days,evalN:v.evalN,evalMean:v.evalMean,ready:eligible(v)}]}))]))])),observed:b.observed,discarded:b.discarded,pending:Object.values(b.pending).reduce((n,x)=>n+x.length,0),horizons:Object.fromEntries(HORIZONS.map(h=>[h,Object.fromEntries(['long','short'].map(k=>{const {n,days,evalN,evalMean,evalDays}=b.models[h][k];return [k,{n,days,evalN,evalMean,evalDays,ready:eligible(b.models[h][k])}]}))]))};}
