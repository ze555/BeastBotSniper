// Score is a heuristic based on strictly prior samples, not a win probability.
const finite=(...xs)=>xs.every(Number.isFinite);
const clamp=(x,a=0,b=1)=>Math.max(a,Math.min(b,x));
export function marketKind(f){
 if(f.ret>0&&f.oi>0&&f.futures>0)return 'BULL_EXPANSION';
 if(f.ret<0&&f.oi>0&&f.futures<0)return 'BEAR_EXPANSION';
 if(finite(f.buyLiq,f.sellLiq)&&f.oi<0){
   if(f.ret>0&&f.buyLiq>f.sellLiq*1.5&&f.buyLiq>0)return 'SHORT_SQUEEZE';
   if(f.ret<0&&f.sellLiq>f.buyLiq*1.5&&f.sellLiq>0)return 'LONG_LIQUIDATION';
 }
 return 'UNCONFIRMED';
}
const factors=f=>[f.oiAcceleration,f.futures-f.previousFutures,f.spot-f.previousSpot,f.futures,
 f.askDepletion-f.bidDepletion,f.rvol,-f.compression,f.strength,f.funding];
function percentile(xs,x){return (xs.filter(v=>v<x).length+.5*xs.filter(v=>v===x).length)/xs.length;}
export class PressureModel{
 constructor(){this.history=new Map();this.setup=new Map();}
 examine(s,f){
   const none=(phase,reason,rest={})=>({phase,reason,side:0,score:0,longScore:null,shortScore:null,...rest});
   if(!f||!finite(f.at,f.price,f.high,f.low,f.atr,f.oi,f.ret,f.spot,f.futures,f.btc,f.eth)||f.atr<=0)
     return none('DATA_UNAVAILABLE','MISSING_STREAM_INPUT');
   const v=factors(f);
   if(!finite(...v))return none('DATA_UNAVAILABLE','MISSING_STREAM_DRIVER');
   let a=this.history.get(s)??[];
   a=a.filter(x=>x.at<f.at&&x.at>f.at-60*60_000);
   const next=[...a,{at:f.at,v}].slice(-360);
   this.history.set(s,next);
   if(a.length<24)return none('WARMING','CALIBRATION_WARMUP',{samples:a.length});
   const p=v.map((x,i)=>percentile(a.map(y=>y.v[i]),x));
   const score=side=>{
     const orient=x=>side>0?x:1-x;
     return Math.round(100*(.13*p[0]+.14*orient(p[1])+.15*orient(p[2])+.16*orient(p[3])+
       .11*orient(p[4])+.09*p[5]+.08*p[6]+.10*orient(p[7])+.04*(1-orient(p[8]))));
   };
   const longScore=score(1),shortScore=score(-1), side=longScore>=shortScore?1:-1,
     best=side>0?longScore:shortScore, kind=marketKind(f),
     level=side>0?f.high:f.low, barAt=f.barAt??f.at;
   const both={longScore,shortScore,score:best,kind,samples:a.length,level,barAt,atr:f.atr,
     flow:{futures:f.futures,spot:f.spot}};
   const prior=this.setup.get(s);
   const expansion=kind==='BULL_EXPANSION'||kind==='BEAR_EXPANSION';
   const squeeze=kind==='SHORT_SQUEEZE'||kind==='LONG_LIQUIDATION';
   if(f.compression>1.15||f.oiAcceleration<=0&&!squeeze) {
     this.setup.delete(s);return none('WATCH','NO_FORMING_PRESSURE',both);
   }
   if(side*f.spot<.03||side*f.futures<.045||best<58||Math.abs(longScore-shortScore)<9) {
     this.setup.delete(s);return none('FORMING','DIRECTIONAL_EVIDENCE_INCOMPLETE',both);
   }
   if(side*f.btc<-.004&&side*f.eth<-.004||side*f.funding>.0015) {
     this.setup.delete(s);return none('FORMING','REGIME_OR_FUNDING_CONFLICT',both);
   }
   if(!prior||prior.side!==side||f.at-prior.at>90_000){
     if(side*(f.price-level)>0)return none('WATCH','NO_PRESSURE_BEFORE_BREAK',both);
     this.setup.set(s,{side,at:f.at,level});
     return none('PRESSURE','PRESSURE_BUILDING',both);
   }
   if(side*(f.price-prior.level)<=0)return none('PRESSURE','PRICE_NOT_TRIGGERED',both);
   if(!(expansion||squeeze)||f.rvol<(squeeze?1.25:1.0)||best<(squeeze?70:62))
     return none('PRESSURE','WEAK_PARTICIPATION',both);
   // Forced-order snapshots only give context; squeezes still require spot agreement.
   if(squeeze&&side*f.spot<.10)return none('PRESSURE','SQUEEZE_WITHOUT_SPOT',both);
   return {...both,side,phase:'TRIGGERED',reason:'PRESSURE_THEN_PRICE',level:prior.level,
     riskScale:squeeze?.65:1};
 }
}

export function positionLifecycle(side,f){
 if(!f||!finite(f.ret,f.price,f.atr,f.spot,f.futures,f.oi)||f.atr<=0)return 'DATA_UNAVAILABLE';
 const impact=side*f.ret*f.price/f.atr;
 const absorption=side*f.spot>.10&&side*f.futures>.12&&impact<.12;
 const fading=side*f.spot<-.07&&side*f.futures<-.09 || f.oi<0&&impact<-.10;
 return absorption||fading?'EXHAUSTION':'EXTENDING';
}
