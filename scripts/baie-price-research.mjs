// Price-only independent futures experiment. No L2/flow fabrication.
function runResearch(input,options={}){
 const modes=["BREAKOUT","PULLBACK","RANGE","SQUEEZE"];
 const fee=options.fee??.0004,slip=options.slip??.0002,funding=options.funding??.0001;
 const median=v=>[...v].sort((a,b)=>a-b)[Math.floor(v.length/2)];
 const avg=v=>v.reduce((a,b)=>a+b,0)/v.length;
 const features=(a,i)=>{
   const prior=a.slice(i-48,i),p=a[i],cl=p[4],ranges=prior.map((x,j)=>Math.max(x[2]-x[3],j?Math.abs(x[2]-prior[j-1][4]):0,j?Math.abs(x[3]-prior[j-1][4]):0));
   const atr=median(ranges.slice(-20)),fast=avg(prior.slice(-12).map(x=>x[4])),slow=avg(prior.map(x=>x[4]));
   const path=prior.slice(-24).reduce((s,x,j,arr)=>s+(j?Math.abs(x[4]-arr[j-1][4]):0),0),dist=prior.at(-1)[4]-prior.at(-24)[4],er=Math.abs(dist)/Math.max(path,1e-10);
   const regime=er>.30&&Math.abs(fast-slow)>atr?(fast>slow?"UP":"DOWN"):"RANGE";
   const hi=Math.max(...prior.slice(-20).map(x=>x[2])),lo=Math.min(...prior.slice(-20).map(x=>x[3])),rh=Math.max(...prior.slice(-8).map(x=>x[2])),rl=Math.min(...prior.slice(-8).map(x=>x[3]));
   const v=median(prior.slice(-20).map(x=>x[5])),rv=p[5]/Math.max(v,1e-10),prev=a[i-1][4],compression=median(ranges.slice(-8))/Math.max(median(ranges.slice(-40,-8)),1e-10);
   return {atr,fast,slow,regime,hi,lo,rh,rl,rv,prev,compression,cl,open:p[1],er};
 };
 function signal(f,mode){
  const {atr,fast,regime,hi,lo,rh,rl,rv,prev,compression,cl,open}=f;
  if(!(atr>0)||atr/cl<.0015)return 0;
  if(mode==="BREAKOUT")return cl>hi&&regime==="UP"&&rv>=1?1:cl<lo&&regime==="DOWN"&&rv>=1?-1:0;
  if(mode==="PULLBACK")return regime==="UP"&&prev<=fast&&cl>fast&&cl>open?1:regime==="DOWN"&&prev>=fast&&cl<fast&&cl<open?-1:0;
  if(mode==="RANGE")return regime==="RANGE"&&hi-lo>4*atr?(prev<=lo+.25*(hi-lo)&&cl>prev&&cl>open?1:prev>=hi-.25*(hi-lo)&&cl<prev&&cl<open?-1:0):0;
  if(mode==="SQUEEZE")return compression<.7&&rv>=1.25?(cl>rh?1:cl<rl?-1:0):0;
  return 0;
 }
 function sim(a,mode,begin,finish,capital){
   let cash=capital,pos=null,orders=[],curve=[],peak=capital,dd=0;
   function close(price,i,why){
      const fill=price*(1-pos.s*slip),gross=pos.s*(fill-pos.entry)*pos.q;
      const costs=fee*(pos.entry+fill)*pos.q+pos.q*pos.entry*funding*Math.ceil(Math.max(0,i-pos.i)*(options.barHours??1)/8);
      const pnl=gross-costs;
      cash+=pnl;orders.push({pnl,mode,regime:pos.regime,side:pos.s>0?"LONG":"SHORT",reason:why,t:a[i][0]});pos=null;
   }
   for(let i=begin;i<finish;i++){
     const b=a[i],f=features(a,i-1);
     if(!pos&&mode!=="CASH"){
       const s=signal(f,mode);
       if(s){const entry=b[1]*(1+s*slip),risk=Math.max(1.5*f.atr,entry*.003),q=Math.min(cash*.005/risk,cash/entry);if(q>0)pos={s,entry,q,i,regime:f.regime,stop:entry-s*risk,target:entry+s*(mode==="RANGE"?1.7:3)*risk,risk};}
     }
     if(pos){
       const {s,stop,target}=pos;const hitStop=s>0?b[3]<=stop:b[2]>=stop,hitTarget=s>0?b[2]>=target:b[3]<=target;
       if(hitStop)close(s>0?Math.min(stop,b[1]):Math.max(stop,b[1]),i,"STOP");
       else if(hitTarget)close(target,i,"TARGET");
       else if(i-pos.i>=24||i===finish-1)close(b[4],i,"TIME");
       else if(s*(b[4]-pos.entry)>pos.risk){
         const next=s>0?b[4]-2*f.atr:b[4]+2*f.atr;
         pos.stop=s>0?Math.max(pos.stop,next):Math.min(pos.stop,next);
       }
     }
     const equity=cash+(pos?pos.s*(b[4]-pos.entry)*pos.q-fee*(b[4]+pos.entry)*pos.q:0);
     peak=Math.max(peak,equity);dd=Math.max(dd,(peak-equity)/peak);curve.push({t:b[0],equity});
   }
   const gp=orders.reduce((a,t)=>a+Math.max(t.pnl,0),0),gl=orders.reduce((a,t)=>a+Math.max(-t.pnl,0),0);
   return {n:orders.length,w:orders.filter(t=>t.pnl>0).length,pnl:cash-capital,pf:gl?gp/gl:gp?null:0,dd,orders,curve};
 }
 const keys=Object.keys(input).filter(s=>input[s].length>=400),capital=1000/keys.length;
 if(!keys.length)throw Error("No eligible data");
 const report={nSymbols:keys.length,config:{fee,slip,funding,capitalPerSymbol:capital,riskFraction:.005,trainFraction:.6},symbols:{},totals:{},selected:[]};
 for(const mode of [...modes,"ADAPTIVE"])report.totals[mode]={n:0,w:0,pnl:0,gp:0,gl:0,byRegime:{},bySide:{},curveByTime:{}};
 const accumulate=(m,r)=>{const v=report.totals[m];v.n+=r.n;v.w+=r.w;v.pnl+=r.pnl;for(const x of r.orders){v.gp+=Math.max(x.pnl,0);v.gl+=Math.max(-x.pnl,0);for(const [k,g] of [["byRegime",x.regime],["bySide",x.side]]){const z=v[k][g]??={n:0,pnl:0,w:0};z.n++;z.pnl+=x.pnl;z.w+=x.pnl>0?1:0;}}for(const x of r.curve)v.curveByTime[x.t]=(v.curveByTime[x.t]||0)+x.equity;};
 for(const s of keys){
   const a=input[s],cut=Math.floor(a.length*.6),begin=49;
   const train=modes.map(m=>({mode:m,...sim(a,m,begin,cut,capital)}));
   const qualified=train.filter(x=>x.n>=8&&x.pnl>0&&x.pf!==null&&x.pf>=1.15).sort((x,y)=>y.pnl-x.pnl);
   const chosen=options.frozen?.[s]??qualified[0]?.mode??"CASH";
   const compact=x=>({n:x.n,w:x.w,pnl:x.pnl,pf:x.pf,dd:x.dd});
   const holdout={};
   for(const m of modes){const r=sim(a,m,cut,a.length,capital);holdout[m]=compact(r);accumulate(m,r);}
   const ad=sim(a,chosen,cut,a.length,capital);accumulate("ADAPTIVE",ad);
   report.selected.push({symbol:s,mode:chosen,train:chosen==="CASH"?null:compact(train.find(x=>x.mode===chosen)),test:compact(ad)});
   report.symbols[s]={bars:a.length,start:new Date(a[0][0]).toISOString(),split:new Date(a[cut][0]).toISOString(),end:new Date(a.at(-1)[0]+(options.barHours??1)*3600000).toISOString(),train:Object.fromEntries(train.map(x=>[x.mode,compact(x)])),holdout};
 }
 for(const v of Object.values(report.totals)){v.pf=v.gl?v.gp/v.gl:v.gp?null:0;let peak=1000,dd=0;const counts={};for(const s of keys){const a=input[s];for(const b of a.slice(Math.floor(a.length*.6)))counts[b[0]]=(counts[b[0]]||0)+1;}for(const [t,e] of Object.entries(v.curveByTime).sort((a,b)=>Number(a[0])-Number(b[0]))){if(counts[t]!==keys.length)continue;peak=Math.max(peak,e);dd=Math.max(dd,(peak-e)/peak);}v.dd=dd;delete v.curveByTime;}
 return report;
}
export { runResearch };
const end=Number(process.argv[2]||1796886000000);
const syms=["BTCUSDT","ETHUSDT","SOLUSDT","XRPUSDT","ZETAUSDT","EDENUSDT","FIGHTUSDT","POWERUSDT"];
const data={};
for(const s of syms){try{const u=`https://api.bitget.com/api/v2/mix/market/candles?symbol=${s}&granularity=1H&productType=USDT-FUTURES&limit=1000&endTime=${end}`;const r=await fetch(u);if(!r.ok)throw Error(String(r.status));const j=await r.json();const a=j.data.map(x=>x.map(Number)).filter(x=>x.length>=6&&x.every(Number.isFinite)&&x[0]+3600000<=end&&x[3]>0&&x[2]>=x[3]);const d=[...new Map(a.map(x=>[x[0],x])).values()].sort((a,b)=>a[0]-b[0]);if(d.length>=400&&d.slice(1).every((x,i)=>x[0]-d[i][0]===3600000))data[s]=d;else console.error(s,"insufficient or gapped");}catch(e){console.error(s,String(e));}}
const base=runResearch(data); const frozen=Object.fromEntries(base.selected.map(x=>[x.symbol,x.mode]));
console.log(JSON.stringify({base,stress:runResearch(data,{fee:.0006,slip:.0004,funding:.0002,frozen})},null,2));
