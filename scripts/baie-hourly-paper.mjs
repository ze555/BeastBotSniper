// BAIE isolated paper lab. Public data only; no trading credentials or order endpoints.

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

const SYMBOLS=["BTCUSDT","ETHUSDT","SOLUSDT","XRPUSDT","ZETAUSDT","FIGHTUSDT","POWERUSDT"];
const MODES=["BREAKOUT","PULLBACK","RANGE","SQUEEZE"];
const INITIAL={BTCUSDT:"BREAKOUT",ETHUSDT:"SQUEEZE",SOLUSDT:"CASH",XRPUSDT:"BREAKOUT",ZETAUSDT:"CASH",FIGHTUSDT:"CASH",POWERUSDT:"BREAKOUT"};
const FEE=.0004,SLIP=.0002,FUNDING=.0001,HOUR=3600000;
function makeState(now){return {schema:1,startedAt:now,updatedAt:null,portfolios:Object.fromEntries([...MODES,"ADAPTIVE"].map(m=>[m,Object.fromEntries(SYMBOLS.map(s=>[s,{cash:1000/SYMBOLS.length,pos:null,trades:0,wins:0,gp:0,gl:0,history:[],lastBar:0,mode:m==="ADAPTIVE"?INITIAL[s]:m,lastAllocation:now}]))]))};}
function quoteFrom(row,now){if(!row)return null;const bid=Number(row.bidPr),ask=Number(row.askPr),ts=Number(row.ts),bidSz=Number(row.bidSz),askSz=Number(row.askSz);if(![bid,ask,ts,bidSz,askSz].every(Number.isFinite)||bid<=0||ask<bid||bidSz<=0||askSz<=0||now-ts>30000||ts>now+2000)return null;return {bid,ask,bidSz,askSz,ts};}
function chooseMode(state,s,now){
 const a=state.portfolios.ADAPTIVE[s];
 if(a.pos||now-a.lastAllocation<7*24*HOUR)return a.mode;
 const candidates=MODES.filter(m=>m!=="RANGE").map(mode=>{const hist=state.portfolios[mode][s].history.slice(-60),gp=hist.reduce((v,t)=>v+Math.max(t.pnl,0),0),gl=hist.reduce((v,t)=>v+Math.max(-t.pnl,0),0);return {mode,n:hist.length,net:gp-gl,pf:gl?gp/gl:gp>0?Infinity:0};});
 if(candidates.some(x=>x.n>=30)){
   const eligible=candidates.filter(x=>x.n>=30&&x.net>0&&x.pf>=1.25).sort((x,y)=>y.net-x.net);
   a.mode=eligible[0]?.mode??"CASH";a.lastAllocation=now;
 }
 return a.mode;
}
function closePos(sleeve,q,now,why){
 const p=sleeve.pos,fill=(p.side>0?q.bid:q.ask)*(1-p.side*SLIP);
 const funding=p.entry*p.qty*FUNDING*Math.ceil(Math.max(0,now-p.openedAt)/(8*HOUR));
 const fees=(p.entry+fill)*p.qty*FEE;
 const pnl=p.side*(fill-p.entry)*p.qty-fees-funding;
 sleeve.cash+=pnl;sleeve.trades++;sleeve.wins+=pnl>0?1:0;sleeve.gp+=Math.max(pnl,0);sleeve.gl+=Math.max(-pnl,0);
 sleeve.history.push({mode:p.mode,side:p.side,openedAt:p.openedAt,closedAt:now,entry:p.entry,exit:fill,qty:p.qty,pnl,fees,funding,why,regime:p.regime});sleeve.history=sleeve.history.slice(-200);sleeve.pos=null;
}
function stepSleeve(sleeve,mode,bar,q,now){
 if(!q)return;
 const p=sleeve.pos;
 if(p){const px=p.side>0?q.bid:q.ask;
  if((p.side>0?px<=p.stop:px>=p.stop))closePos(sleeve,q,now,"STOP");
  else if((p.side>0?px>=p.target:px<=p.target))closePos(sleeve,q,now,"TARGET");
  else if(now-p.openedAt>=24*HOUR)closePos(sleeve,q,now,"TIME");
  else if(bar&&p.side*(px-p.entry)>p.risk){const n=px-p.side*2*bar.f.atr;p.stop=p.side>0?Math.max(p.stop,n):Math.min(p.stop,n);}
  if(bar&&bar.t>sleeve.lastBar)sleeve.lastBar=bar.t;
  return;
 }
 if(!bar||bar.t<=sleeve.lastBar)return;
 // Only an actionable newly closed candle; never backdate a live paper fill.
 sleeve.lastBar=bar.t;
 if(now-bar.t>180000||now<bar.t||mode==="CASH")return;
 const s=signal(bar.f,mode);if(!s||!Number.isFinite(bar.f.atr)||!(bar.f.atr>0))return;
 const mid=(q.bid+q.ask)/2,spread=(q.ask-q.bid)/mid;
 if(spread>.002)return;
 const entry=(s>0?q.ask:q.bid)*(1+s*SLIP),risk=Math.max(1.5*bar.f.atr,entry*.003);
 const qty=Math.min(sleeve.cash*.005/risk,sleeve.cash/entry,s>0?q.askSz:q.bidSz);
 if(!Number.isFinite(qty)||qty<=0||qty*entry<5||entry-s*risk<=0)return;
 sleeve.pos={side:s,mode,entry,risk,qty,openedAt:now,stop:entry-s*risk,target:entry+s*(mode==="RANGE"?1.7:3)*risk,regime:bar.f.regime};
}
function portfolioSummary(state,quotes,now){const result={};for(const [mode,rows] of Object.entries(state.portfolios)){let cash=0,equity=0,open=0,n=0,w=0,gp=0,gl=0,staleOpen=0;const symbols={};for(const [s,x] of Object.entries(rows)){cash+=x.cash;n+=x.trades;w+=x.wins;gp+=x.gp;gl+=x.gl;let mtm=0;if(x.pos){open++;const q=quotes[s];if(!q||now-q.ts>30000){staleOpen++;}else{const p=x.pos,px=(p.side>0?q.bid:q.ask)*(1-p.side*SLIP);mtm=p.side*(px-p.entry)*p.qty-(px+p.entry)*p.qty*FEE-p.entry*p.qty*FUNDING*Math.ceil((now-p.openedAt)/(8*HOUR));}}equity+=x.cash+mtm;symbols[s]={cash:x.cash,mode:x.mode,trades:x.trades,position:x.pos};}result[mode]={realizedBalance:cash,equity:staleOpen?null:equity,open,staleOpen,trades:n,wins:w,pf:gl?gp/gl:null,symbols};}return result;}

function checks(){
const t=1800000000000, st=makeState(t),q={bid:99.99,ask:100,bidSz:100,askSz:100,ts:t};
const bar={t,f:{atr:1,cl:100,hi:99,lo:80,regime:"UP",rv:2,prev:98,open:98}};
const x=st.portfolios.BREAKOUT.BTCUSDT;
if(quoteFrom({bidPr:1,askPr:2,bidSz:1,askSz:1,ts:t-31000},t)!==null)throw Error("stale quote accepted");
stepSleeve(x,"BREAKOUT",bar,q,t);if(!x.pos||x.pos.side!==1)throw Error("valid entry missing");
const oldStop=x.pos.stop;
stepSleeve(x,"BREAKOUT",{...bar,t:t+HOUR},{...q,bid:103,ask:103.01,ts:t+HOUR},t+HOUR);
if(!x.pos||x.pos.stop<=oldStop)throw Error("trail did not tighten");
stepSleeve(x,"BREAKOUT",null,{...q,bid:90,ask:90.01,ts:t+HOUR+1000},t+HOUR+1000);
if(x.pos||x.trades!==1||x.cash>=1000/7)throw Error("stop close/accounting");
const y=st.portfolios.BREAKOUT.ETHUSDT;
stepSleeve(y,"BREAKOUT",bar,q,t+190000);if(y.pos)throw Error("backdated fill");
if(chooseMode(st,"BTCUSDT",t+8*24*HOUR)!=="BREAKOUT")throw Error("allocation changed without evidence");
const z=st.portfolios.ADAPTIVE.BTCUSDT;st.portfolios.PULLBACK.BTCUSDT.history=Array.from({length:30},()=>({pnl:.5}));if(chooseMode(st,"BTCUSDT",t+8*24*HOUR)!=="PULLBACK")throw Error("allocation did not use observed history");
return "7 paper logic assertions passed";
}

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
const DIR=process.env.BAIE_PAPER_DIR||"/data";
const FILE=path.join(DIR,"baie-hourly-paper-v1.json");
let state=null,quotes={},bars={},lastFetch=0,busy=false,error=null,lastSuccess=null;
function persist(){const tmp=FILE+".tmp";fs.writeFileSync(tmp,JSON.stringify(state),{mode:0o600});fs.renameSync(tmp,FILE);}
function load(){if(!fs.existsSync(DIR))throw Error("Dedicated persistent volume not mounted");if(fs.existsSync(FILE)){const parsed=JSON.parse(fs.readFileSync(FILE,"utf8"));if(parsed.schema!==1||!parsed.portfolios||[...MODES,"ADAPTIVE"].some(m=>!parsed.portfolios[m]||SYMBOLS.some(s=>!parsed.portfolios[m][s])))throw Error("Paper ledger invalid; refusing to reset");state=parsed;}else{state=makeState(Date.now());persist();}}
async function get(endpoint){const res=await fetch("https://api.bitget.com"+endpoint,{signal:AbortSignal.timeout(10000)});if(!res.ok)throw Error("Bitget HTTP "+res.status);const j=await res.json();if(j.code!=="00000"||!Array.isArray(j.data))throw Error("Bitget invalid data "+j.code);return j.data;}
async function refreshBars(now){const boundary=Math.floor(now/HOUR)*HOUR;if(lastFetch===boundary)return;const items=await Promise.allSettled(SYMBOLS.map(async s=>{const data=await get("/api/v2/mix/market/candles?symbol="+s+"&granularity=1H&productType=USDT-FUTURES&limit=100");const a=data.map(x=>x.map(Number)).filter(x=>x.length>=6&&x.every(Number.isFinite)&&x[0]+HOUR<=now&&x[3]>0&&x[2]>=x[3]);const d=[...new Map(a.map(x=>[x[0],x])).values()].sort((a,b)=>a[0]-b[0]);if(d.length<49||d.at(-1)[0]+HOUR!==boundary||!d.slice(1).every((x,i)=>x[0]-d[i][0]===HOUR))throw Error(s+" invalid/gapped candles");return [s,{t:boundary,f:features(d,d.length-1)}];}));bars=Object.fromEntries(items.filter(x=>x.status==="fulfilled").map(x=>x.value));if(Object.keys(bars).length===SYMBOLS.length)lastFetch=boundary;}
async function tick(){if(busy||!state)return;busy=true;try{const now=Date.now();await refreshBars(now);const rows=await get("/api/v2/mix/market/tickers?productType=USDT-FUTURES");const qnow=Date.now();quotes={};for(const r of rows){if(SYMBOLS.includes(r.symbol)){const q=quoteFrom(r,qnow);if(q)quotes[r.symbol]=q;}}if(!Object.keys(quotes).length)throw Error("No fresh bid/ask");const before=JSON.stringify(state);try{for(const s of SYMBOLS){const q=quotes[s],bar=bars[s]?.t===Math.floor(qnow/HOUR)*HOUR?bars[s]:null;chooseMode(state,s,qnow);for(const m of [...MODES,"ADAPTIVE"]){const x=state.portfolios[m][s];stepSleeve(x,m==="ADAPTIVE"?x.mode:m,bar,q,qnow);}}state.updatedAt=qnow;persist();}catch(e){state=JSON.parse(before);throw e;}lastSuccess=qnow;error=null;}catch(e){error=String(e);console.error("[BAIE PAPER]",error);}finally{busy=false;}}
function serve(){try{load();}catch(e){error=String(e);console.error("[BAIE PAPER]",error);}const server=http.createServer((req,res)=>{const p=(req.url||"/").split("?")[0];if(req.method!=="GET"){res.writeHead(405);res.end();return;}if(p==="/api/status"||p==="/health"){res.writeHead(200,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify({mode:"PAPER_ONLY",venue:"BITGET_USDT_FUTURES",timeframe:"1H",persistent:!!state,startedAt:state?.startedAt,lastSuccess,error,quotes:Object.keys(quotes),portfolios:state?portfolioSummary(state,quotes,Date.now()):null}));return;}res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store"});res.end(`<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>BAIE Paper Lab</title><style>body{font-family:system-ui;background:#101824;color:#e5edf8;padding:24px}pre{white-space:pre-wrap;font-size:12px}h1{color:#67e8f9}table{border-collapse:collapse;width:100%}td,th{padding:10px;text-align:left;border-bottom:1px solid #334155}</style><h1>BAIE Hourly Paper Lab</h1><p>Bitget futures · virtual capital only · no exchange orders · separate portfolios</p><div id="status"></div><table><thead><tr><th>Strategy</th><th>Realized balance</th><th>Equity</th><th>Trades</th><th>Open</th><th>PF</th></tr></thead><tbody id="rows"></tbody></table><pre id="detail"></pre><script>async function refresh(){try{let r=await fetch('/api/status'),d=await r.json();document.getElementById('status').textContent=d.error||('Fresh quotes: '+d.quotes.length+' | Last update: '+(d.lastSuccess?new Date(d.lastSuccess).toISOString():'none'));let rows=document.getElementById('rows');rows.replaceChildren();for(let [k,v] of Object.entries(d.portfolios||{})){let tr=document.createElement('tr');for(let x of [k,v.realizedBalance.toFixed(2),v.equity===null?'STALE':v.equity.toFixed(2),v.trades,v.open,v.pf===null?'–':v.pf.toFixed(2)]){let td=document.createElement('td');td.textContent=x;tr.append(td)}rows.append(tr)}document.getElementById('detail').textContent=JSON.stringify(d.portfolios?.ADAPTIVE?.symbols||{},null,2)}catch(e){document.getElementById('status').textContent=String(e)}}refresh();setInterval(refresh,15000)</script></html>`);});server.listen(Number(process.env.PORT||8080),"0.0.0.0");void tick();setInterval(()=>void tick(),15000);}
if(process.argv.includes("--test"))console.log(checks());else serve();
