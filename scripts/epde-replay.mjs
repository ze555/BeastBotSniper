import {stepLedger,newLedger,validQuote} from './epde-paper.mjs';
import {PressureModel,positionLifecycle} from './epde-pressure.mjs';
const DAY=86_400_000;
const round=n=>Math.round(n*100)/100;
export function replayObserved(rows,{days=30}={}){
 if(!Number.isInteger(days)||days<30||days>90)throw Error('expected 30 to 90 days');
 const r=rows.filter(x=>x?.source==='BINANCE_PUBLIC_EPDE_V2'&&Number.isFinite(x.at)&&x.symbol&&x.features)
   .sort((a,b)=>a.at-b.at||a.symbol.localeCompare(b.symbol));
 const end=r.at(-1)?.at??0,start=end-days*DAY;
 const sample=r.filter(x=>x.at>=start);
 const availableDays=(end-(sample[0]?.at??end))/DAY;
 const intervals=new Set(sample.map(x=>Math.floor(x.at/60_000)));
 // Intraday windows are not treated as consecutive verified observations.
 if(availableDays<days-1/1440||intervals.size<days*1440*.9)
   return {status:'INSUFFICIENT_OBSERVED_HISTORY',requestedDays:days,availableDays:round(availableDays),coverage:intervals.size/(days*1440),observations:sample.length};
 const model=new PressureModel(), out=[],shorts=[];
 let full=newLedger(start),short=newLedger(start);
 for(const x of sample){
   if(!validQuote(x.quote,x.at))continue;
   const verdict=model.examine(x.symbol,x.features);
   const q={...x.quote,barAt:x.at,settlements:x.settlements};
   const fSig=full.positions[x.symbol]?{...verdict,lifecycle:positionLifecycle(full.positions[x.symbol].side,x.features)}:verdict;
   const sSig=short.positions[x.symbol]?{...verdict,lifecycle:positionLifecycle(short.positions[x.symbol].side,x.features)}:verdict.side>0?null:verdict;
   const a=stepLedger(full,x.symbol,q,fSig,x.at,{fee:.0005,slip:.0002});full=a.state;if(a.closed)out.push(a.closed);
   const b=stepLedger(short,x.symbol,q,sSig,x.at,{fee:.0005,slip:.0002});short=b.state;if(b.closed)shorts.push(b.closed);
 }
 const summarize=(xs,l)=>{
   let peak=1000,cash=1000,dd=0;
   for(const x of xs){cash+=x.pnl;peak=Math.max(peak,cash);dd=Math.max(dd,peak-cash);}
   return {closed:xs.length,open:Object.keys(l.positions).length,netBeforeUnsettledFunding:round(l.cash-1000),
     unsettled:xs.filter(x=>x.fundingPending).length,realizedDrawdown:round(dd),profitFactor:l.grossLoss?l.grossProfit/l.grossLoss:null};
 };
 return {status:'OBSERVED_SNAPSHOT_REPLAY',coverage:intervals.size/(days*1440),resolution:'Observed snapshots; missing funding flagged; not tick-equivalent',epde:summarize(out,full),short:summarize(shorts,short)};
}

if(process.argv[1]&&import.meta.url===(await import('node:url')).pathToFileURL(process.argv[1]).href){
 const [file,d='30']=process.argv.slice(2),days=Number(d);
 if(!file||!Number.isInteger(days)||days<30||days>90) {
   console.error('Usage: node scripts/epde-replay.mjs path-to-sqlite.db 30');process.exitCode=2;
 }else{
   const sqlite3=(await import('sqlite3')).default,{inflateRawSync}=await import('node:zlib');
   const db=await new Promise((ok,no)=>{const x=new sqlite3.Database(file,sqlite3.OPEN_READONLY,e=>e?no(e):ok(x));});
   const get=(s,p=[])=>new Promise((ok,no)=>db.get(s,p,(e,x)=>e?no(e):ok(x)));
   const all=(s,p=[])=>new Promise((ok,no)=>db.all(s,p,(e,x)=>e?no(e):ok(x)));
   try{
     const w=await get('SELECT MAX(bucket) AS last FROM baie_epde_observed');
     const x=await get('SELECT COUNT(*) AS n, MIN(bucket) AS first FROM baie_epde_observed WHERE bucket>=?',[w.last-days*1440]);
     if(!x.n||w.last-x.first<days*1440-1||x.n<days*1440*.9){
       console.log(JSON.stringify({status:'INSUFFICIENT_OBSERVED_HISTORY',requestedDays:days,
       availableDays:x.n?round((w.last-x.first)/1440):0,observedMinutes:x.n,coverage:x.n/(days*1440)},null,2));
     }else{
       const rows=await all('SELECT payload FROM baie_epde_observed WHERE bucket>=? ORDER BY bucket',[w.last-days*1440]);
       console.log(JSON.stringify(replayObserved(rows.flatMap(x=>JSON.parse(inflateRawSync(x.payload))),{days}),null,2));
     }
   }finally{await new Promise(ok=>db.close(ok));}
 }
}
