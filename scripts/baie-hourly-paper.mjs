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
 const funding=p.entry*p.qty*(p.fundingCostRate??FUNDING)*Math.ceil(Math.max(0,now-p.openedAt)/(8*HOUR));
 const fees=(p.entry+fill)*p.qty*(p.feeRate??FEE);
 const pnl=p.side*(fill-p.entry)*p.qty-fees-funding;
 sleeve.cash+=pnl;sleeve.trades++;sleeve.wins+=pnl>0?1:0;sleeve.gp+=Math.max(pnl,0);sleeve.gl+=Math.max(-pnl,0);
 sleeve.history.push({mode:p.mode,side:p.side,openedAt:p.openedAt,closedAt:now,entry:p.entry,exit:fill,qty:p.qty,pnl,fees,funding,why,regime:p.regime,riskCash:p.risk*p.qty,engine:p.engine??"V1",entryReason:p.entryReason??null,score:p.score??null,mfeR:p.mfeR??null,maeR:p.maeR??null});sleeve.history=sleeve.history.slice(-200);sleeve.pos=null;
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
function portfolioSummary(state,quotes,now){const result={};for(const [mode,rows] of Object.entries(state.portfolios)){let cash=0,equity=0,open=0,n=0,w=0,gp=0,gl=0,staleOpen=0;const symbols={};for(const [s,x] of Object.entries(rows)){cash+=x.cash;n+=x.trades;w+=x.wins;gp+=x.gp;gl+=x.gl;let mtm=0;if(x.pos){open++;const q=quotes[s];if(!q||now-q.ts>30000){staleOpen++;}else{const p=x.pos,px=(p.side>0?q.bid:q.ask)*(1-p.side*SLIP);mtm=p.side*(px-p.entry)*p.qty-(px+p.entry)*p.qty*(p.feeRate??FEE)-p.entry*p.qty*(p.fundingCostRate??FUNDING)*Math.ceil((now-p.openedAt)/(8*HOUR));}}equity+=x.cash+mtm;symbols[s]={cash:x.cash,mode:x.mode,trades:x.trades,position:x.pos};}result[mode]={realizedBalance:cash,equity:staleOpen?null:equity,open,staleOpen,trades:n,wins:w,pf:gl?gp/gl:null,symbols};}return result;}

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
import {decide,checksV2,V2_VERSION} from "./baie-v2-decision.mjs";
import {createIntel} from "./baie-v2-intel.mjs";
import {createEPDE,epdeStore,binancePublic,WATCH} from "./epde-runtime.mjs";
import {createShadowExit} from "./epde-shadow-exit.mjs";
import {EPDE_HTML} from "./epde-ui.mjs";
import {createStream} from "./epde-stream.mjs";
import {coalesce,openInterestSampler} from "./epde-sampling.mjs";
let epde=null,epdeShort=null,epdeAI=null,epdeSigma=null,epdeInitError=null,shortError=null,aiError=null,sigmaError=null;
const epdeStreamMode=process.env.EPDE_STREAM!=="0";
const intel=createIntel(SYMBOLS);const decisions={};
const DIR=process.env.BAIE_PAPER_DIR||process.env.BEAST_PERSIST_DIR||"/data";
const FILE=path.join(DIR,"baie-hourly-paper-v1.json");
let state=null,quotes={},bars={},lastFetch=0,busy=false,error=null,lastSuccess=null,db=null,dbInfo=null,legacyInfo=null;
const validLedger=x=>x&&x.schema===1&&x.portfolios&&[...MODES,"ADAPTIVE"].every(m=>x.portfolios[m]&&SYMBOLS.every(s=>x.portfolios[m][s]&&Number.isFinite(x.portfolios[m][s].cash)));
function findSqlite(root){
 const matches=[];
 function scan(dir,depth){for(const e of fs.readdirSync(dir,{withFileTypes:true})){if(e.isSymbolicLink())continue;const p=path.join(dir,e.name);
 if(e.isDirectory()&&depth<3&&!e.name.startsWith(".")&&e.name!=="lost+found")scan(p,depth+1);
 else if(e.isFile()&&!/-(wal|shm|journal)$/.test(e.name)&&fs.statSync(p).size>=16){let fd;try{fd=fs.openSync(p,"r");const h=Buffer.alloc(16);fs.readSync(fd,h,0,16,0);if(h.toString("ascii")==="SQLite format 3\0")matches.push(p);}finally{if(fd!==undefined)fs.closeSync(fd);}}
 }}scan(root,0);return matches;
}
function selectDB(root,found,explicit){
 if(explicit){const resolved=path.resolve(root,explicit),relative=path.relative(root,resolved);if(relative.startsWith("..")||path.isAbsolute(relative)||!found.includes(resolved))throw Error("Explicit DB must identify an existing SQLite file inside persistent volume");return {file:resolved,reused:true};}
 if(found.length===1)return {file:found[0],reused:true};
 if(found.length>1)throw Error("Multiple SQLite files on original volume; set BAIE_SQLITE_PATH to exact existing file: "+found.map(f=>path.relative(root,f)).join(", "));
 return {file:path.join(root,"baie-hourly.sqlite"),reused:false};
}
const run=(sql,args=[])=>new Promise((resolve,reject)=>db.run(sql,args,function(e){if(e)reject(e);else resolve(this);}));
const one=(sql,args=[])=>new Promise((resolve,reject)=>db.get(sql,args,(e,x)=>e?reject(e):resolve(x)));
const all=(sql,args=[])=>new Promise((resolve,reject)=>db.all(sql,args,(e,x)=>e?reject(e):resolve(x)));
async function transaction(fn){await run("BEGIN IMMEDIATE");try{await fn();await run("COMMIT");}catch(e){try{await run("ROLLBACK");}catch{}throw e;}}
function snapshotFromEnvironment(){
 const n=Number(process.env.BAIE_LEGACY_SNAPSHOT_CHUNKS||0);if(!n)return null;
 if(!Number.isInteger(n)||n<1||n>200)throw Error("Invalid legacy archive chunk count");
 const parts=Array.from({length:n},(_,i)=>process.env["BAIE_LEGACY_SNAPSHOT_"+i]);if(parts.some(x=>typeof x!=="string"))throw Error("Missing legacy archive chunk");
 const x=JSON.parse(parts.join(""));if(!x.stats||!Array.isArray(x.active)||!Array.isArray(x.closed))throw Error("Legacy snapshot failed validation");return x;
}
function summarizeLegacy(x){return x?{capturedAt:x.capturedAt,balance:x.stats?.balance,initialBalance:x.stats?.initialBalance,openAtCutover:x.active.length,closedCaptured:x.closed.length,completeClosed:x.completeClosed===true,disposition:"ARCHIVED_NOT_MANAGED"}:null;}
async function persist(previous=null){
 if(!db)throw Error("SQLite unavailable");
 await transaction(async()=>{
  await run("INSERT INTO baie_hourly_state (id,payload,updated_at) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",[JSON.stringify(state),state.updatedAt??state.startedAt]);
  for(const [m,rows] of Object.entries(state.portfolios))for(const [s,x] of Object.entries(rows)){
   const old=previous?.portfolios?.[m]?.[s];
   if(old&&old.trades===x.trades)continue;
   for(const t of x.history)await run("INSERT OR IGNORE INTO baie_hourly_trades (portfolio,symbol,opened_at,closed_at,payload) VALUES (?,?,?,?,?)",[m,s,t.openedAt,t.closedAt,JSON.stringify(t)]);
  }
 });
}
async function load(){
 if(!fs.existsSync(DIR)||!fs.statSync(DIR).isDirectory())throw Error("Original persistent volume not mounted");
 const found=findSqlite(DIR),selected=selectDB(path.resolve(DIR),found.map(f=>path.resolve(f)),process.env.BAIE_SQLITE_PATH);
 const sqlite3=(await import("sqlite3")).default;db=await new Promise((resolve,reject)=>{const x=new sqlite3.Database(selected.file,selected.reused?sqlite3.OPEN_READWRITE:sqlite3.OPEN_READWRITE|sqlite3.OPEN_CREATE,e=>e?reject(e):resolve(x));});
 await run("PRAGMA busy_timeout=5000");
 const existing=await all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'baie_%'");
 await transaction(async()=>{
 await run("CREATE TABLE IF NOT EXISTS baie_hourly_state (id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL,updated_at INTEGER NOT NULL)");
 await run("CREATE TABLE IF NOT EXISTS baie_hourly_trades (portfolio TEXT NOT NULL,symbol TEXT NOT NULL,opened_at INTEGER NOT NULL,closed_at INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(portfolio,symbol,opened_at))");
 await run("CREATE TABLE IF NOT EXISTS baie_legacy_snapshot (id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL,captured_at TEXT NOT NULL)");
 const snapshot=snapshotFromEnvironment();
 if(snapshot)await run("INSERT OR IGNORE INTO baie_legacy_snapshot (id,payload,captured_at) VALUES (1,?,?)",[JSON.stringify(snapshot),snapshot.capturedAt]);
 });
 const legacy=await one("SELECT payload FROM baie_legacy_snapshot WHERE id=1");legacyInfo=legacy?summarizeLegacy(JSON.parse(legacy.payload)):null;
 const row=await one("SELECT payload FROM baie_hourly_state WHERE id=1");
 if(row){const x=JSON.parse(row.payload);if(!validLedger(x))throw Error("Existing SQLite ledger invalid; refusing to reset");state=x;}
 else if(fs.existsSync(FILE)){const x=JSON.parse(fs.readFileSync(FILE,"utf8"));if(!validLedger(x))throw Error("Existing JSON ledger invalid; refusing to reset");state=x;await persist();}
 else{state=makeState(Date.now());await persist();}
 dbInfo={engine:"SQLite",file:path.relative(DIR,selected.file),reusedExistingFile:selected.reused,existingLegacyTables:existing.length,volume:DIR};
 console.log("[BAIE] SQLite ready",JSON.stringify(dbInfo),"legacy",JSON.stringify(legacyInfo));
}
async function get(endpoint){const res=await fetch("https://api.bitget.com"+endpoint,{signal:AbortSignal.timeout(10000)});if(!res.ok)throw Error("Bitget HTTP "+res.status);const j=await res.json();if(j.code!=="00000"||!Array.isArray(j.data))throw Error("Bitget invalid data "+j.code);return j.data;}
async function refreshBars(now){const boundary=Math.floor(now/HOUR)*HOUR;if(lastFetch===boundary)return;const items=await Promise.allSettled(SYMBOLS.map(async s=>{const data=await get("/api/v2/mix/market/candles?symbol="+s+"&granularity=1H&productType=USDT-FUTURES&limit=100");const a=data.map(x=>x.map(Number)).filter(x=>x.length>=6&&x.every(Number.isFinite)&&x[0]+HOUR<=now&&x[3]>0&&x[2]>=x[3]);const d=[...new Map(a.map(x=>[x[0],x])).values()].sort((a,b)=>a[0]-b[0]);if(d.length<49||d.at(-1)[0]+HOUR!==boundary||!d.slice(1).every((x,i)=>x[0]-d[i][0]===HOUR))throw Error(s+" invalid/gapped candles");return [s,{t:boundary,f:features(d,d.length-1)}];}));bars=Object.fromEntries(items.filter(x=>x.status==="fulfilled").map(x=>x.value));if(Object.keys(bars).length===SYMBOLS.length)lastFetch=boundary;}

function adaptiveV2(s,x,now,q,market){
 const p=x.pos;
 if(p&&p.engine!=="V2"){stepSleeve(x,x.mode,bars[s]?.t===Math.floor(now/HOUR)*HOUR?bars[s]:null,q,now);return;}
 if(p){
  if(!q)return;
  const px=p.side>0?q.bid:q.ask,r=p.side*(px-p.entry)/p.risk;
  p.mfeR=Math.max(p.mfeR??0,r);p.maeR=Math.min(p.maeR??0,r);
  const flow=market.flow,f=market.frames.f,e=market.frames.e;
  if(p.side>0?px<=p.stop:px>=p.stop){closePos(x,q,now,"STOP");return;}
  if(p.side>0?px>=p.target:px<=p.target){closePos(x,q,now,"TARGET");return;}
  if(now-p.openedAt>=12*HOUR){closePos(x,q,now,"TIME");return;}
  if(now-p.openedAt>=300000&&r<.25&&flow&&now-flow.at<=10000&&flow.coverageMs>=60000&&Number.isFinite(flow.delta30)&&Number.isFinite(flow.delta60)&&p.side*flow.delta30<-.24&&p.side*flow.delta60<-.16&&e&&p.side*e.move<-.35&&f&&p.side*(f.cl-f.fast)<0){closePos(x,q,now,"FLOW_INVALIDATION");return;}
  if(r>=.9){const cost=(p.feeRate??FEE)*2+SLIP*2+(p.fundingCostRate??FUNDING)*Math.ceil(Math.max(0,now-p.openedAt)/(8*HOUR));const be=p.entry+p.side*p.entry*cost;const trail=r>=1.5&&f?px-p.side*Math.max(1.15*f.atr,p.risk*.65):be;const next=p.side>0?Math.max(be,trail):Math.min(be,trail);p.stop=p.side>0?Math.max(p.stop,next):Math.min(p.stop,next);}
  return;
 }
 const price=q?(q.ask+q.bid)/2:NaN;
 const d=decide({...market,price,now,history:x.history});decisions[s]={...d,at:now,frame:market.frames.e?.t??null};
 x.mode=d.side?d.mode:"CASH";
 if(!q||!d.side)return;
 const candle=market.frames.e;if(!candle||candle.t<=(x.lastV2EntryBar??0)||now-(candle.t+60000)>60000||now<candle.t+60000)return;
 const last=x.history.at(-1);if(last&&now-last.closedAt<300000)return;
 const all=Object.values(state.portfolios.ADAPTIVE),capital=all.reduce((a,v)=>a+v.cash,0),positions=all.filter(v=>v.pos).map(v=>v.pos);
 if(capital<=0||positions.length>=4)return;
 const riskUsed=positions.reduce((a,p)=>a+Math.max(0,p.side*(p.entry-p.stop))*p.qty,0);
 const notionalUsed=positions.reduce((a,p)=>a+p.entry*p.qty,0);
 if(positions.filter(p=>p.side===d.side).length>=3)return;
 const spread=(q.ask-q.bid)/price;if(spread>.002)return;
 const entry=(d.side>0?q.ask:q.bid)*(1+d.side*SLIP);
 if(Math.abs(entry-candle.cl)>d.stopDistance*.6)return;
 const risk=Math.max(d.stopDistance,entry*.0025);
 const riskBudget=Math.min(capital*d.riskFraction,Math.max(0,capital*.015-riskUsed));
 const fundingCostRate=Math.max(0,d.side*d.funding);
 const costPerUnit=entry*(.0012+.0004+spread+fundingCostRate);
 const qty=Math.min(riskBudget/(risk+costPerUnit),Math.max(0,capital-notionalUsed)/entry,capital*.30/entry,Math.max(0,x.cash)*2/entry,d.side>0?q.askSz:q.bidSz);
 if(!Number.isFinite(qty)||qty<=0||qty*entry<5||entry-d.side*risk<=0||entry+d.side*d.targetDistance<=0)return;
 x.lastV2EntryBar=candle.t;
 x.pos={engine:"V2",side:d.side,mode:d.mode,entry,risk,qty,openedAt:now,stop:entry-d.side*risk,target:entry+d.side*d.targetDistance,regime:d.regime,entryReason:d.reason,score:d.score,feeRate:.0006,fundingCostRate,mfeR:0,maeR:0,flowDelta:d.flowDelta,oiChange:d.oiChange,bookImbalance:d.bookImbalance};
}

async function tick(){if(busy||!state)return;busy=true;try{const now=Date.now();await refreshBars(now);const rows=await get("/api/v2/mix/market/tickers?productType=USDT-FUTURES");const qnow=Date.now();intel.ingest(rows,qnow);quotes={};for(const r of rows){if(SYMBOLS.includes(r.symbol)){const q=quoteFrom(r,qnow);if(q)quotes[r.symbol]=q;}}if(!Object.keys(quotes).length)throw Error("No fresh bid/ask");const before=JSON.stringify(state);try{for(const s of SYMBOLS){const q=quotes[s],bar=bars[s]?.t===Math.floor(qnow/HOUR)*HOUR?bars[s]:null;for(const m of MODES){const x=state.portfolios[m][s];stepSleeve(x,m,bar,q,qnow);}adaptiveV2(s,state.portfolios.ADAPTIVE[s],qnow,q,intel.snapshot(s,qnow));}state.updatedAt=qnow;await persist(JSON.parse(before));}catch(e){state=JSON.parse(before);throw e;}lastSuccess=qnow;error=null;}catch(e){error=String(e);console.error("[BAIE PAPER]",error);}finally{busy=false;}}

const DASHBOARD_HTML="<!doctype html>\n<html lang=\"ar\" dir=\"rtl\">\n<head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"theme-color\" content=\"#0b111c\"><title>BeastBotSniper | BAIE</title>\n<style>\n:root{color-scheme:dark;--bg:#0b111c;--panel:#121d2c;--border:#243347;--muted:#94a7bd;--fg:#edf4fb;--blue:#65b9ff;--green:#42d6a4;--red:#ff8291;--amber:#f7c66d}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 system-ui,-apple-system,\"Segoe UI\",Arial,sans-serif}button,select{font:inherit;color:inherit}button{cursor:pointer}header{border-bottom:1px solid var(--border);background:#101928}main,.header-inner{max-width:1440px;margin:auto;padding:20px 26px}.header-inner{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}.brand{display:flex;align-items:center;gap:14px;direction:ltr}.logo{width:46px;height:46px;border:1px solid #39769d;border-radius:13px;display:grid;place-items:center;background:#173b53;color:#9ddcff;font-size:22px;font-weight:800}.brand h1{margin:0;font-size:21px;letter-spacing:-.5px}.brand small{color:var(--muted)}.statusline{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.pill{border:1px solid var(--border);padding:5px 11px;border-radius:20px;font-size:12px;display:inline-flex;align-items:center;gap:7px}.dot{width:7px;height:7px;border-radius:50%;background:currentColor}.pos{color:var(--green)}.neg{color:var(--red)}.warn{color:var(--amber)}.muted{color:var(--muted)}.num{direction:ltr;unicode-bidi:isolate;font-variant-numeric:tabular-nums;display:inline-block;white-space:nowrap}.row{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}.sub{color:var(--muted);font-size:12px;margin:0}.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:18px 0}.panel,.kpi,.strategy{background:var(--panel);border:1px solid var(--border);border-radius:13px}.kpi{padding:15px}.kpi .value{font-size:26px;font-weight:750;letter-spacing:-.7px;margin:7px 0 0}.panel{padding:18px;margin:14px 0}.panel h2{font-size:16px;margin:0 0 4px}.section-title{margin:22px 0 9px}.section-title h2{font-size:16px;margin:0}.strategies{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}.strategy{text-align:right;padding:14px;min-width:0;position:relative}.strategy.active{border-color:#65b9ff;background:#14273b;box-shadow:inset 0 0 0 1px #65b9ff}.strategy strong{display:block;font-size:14px;direction:ltr;text-align:right}.strategy .value{font-size:20px;font-weight:700;margin:8px 0}.strategy .mini{display:flex;justify-content:space-between;gap:5px;font-size:11px;color:var(--muted);flex-wrap:wrap}.tabs{display:flex;gap:4px;overflow:auto;margin-top:20px;border-bottom:1px solid var(--border)}.tab{padding:11px 14px;background:transparent;border:0;border-bottom:2px solid transparent;white-space:nowrap;color:var(--muted)}.tab.active{border-color:var(--blue);color:var(--blue);font-weight:700}.view[hidden]{display:none}.table-wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;text-align:right;white-space:nowrap;font-size:13px}th{font-size:11px;font-weight:600;color:var(--muted);background:#101a28}td,th{padding:11px 10px;border-bottom:1px solid var(--border)}tbody tr:last-child td{border:0}tbody tr:hover{background:#162437}.empty{padding:28px 12px;color:var(--muted);text-align:center;white-space:normal}.tag{display:inline-block;font-size:11px;padding:3px 8px;border:1px solid var(--border);border-radius:6px;direction:ltr;unicode-bidi:isolate}.tag.long{background:#103529;color:var(--green);border-color:#215f4d}.tag.short{background:#3b202a;color:var(--red);border-color:#623344}.meta{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.meta div{padding:12px;background:#101a28;border-radius:8px;overflow-wrap:anywhere}.meta b{display:block;margin-top:4px}.notice{padding:12px 14px;margin:12px 0;background:#2a2519;border:1px solid #624e2b;border-radius:9px;color:var(--amber);white-space:normal}.notice[hidden]{display:none}.control{border:1px solid var(--border);background:#17283c;border-radius:8px;padding:8px 12px}.control:disabled{opacity:.4;cursor:default}.pagination{display:flex;gap:9px;align-items:center;margin-top:12px}.footer{padding:16px 0;color:var(--muted);font-size:12px}h2 .num{font-size:12px}.market-label{display:block}.small{font-size:11px}.direction{direction:ltr;display:inline-flex;gap:4px;align-items:center}\n@media(max-width:950px){.strategies{grid-template-columns:repeat(3,minmax(0,1fr))}.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:560px){main,.header-inner{padding:14px 12px}.brand h1{font-size:17px}.logo{width:39px;height:39px}.kpis{gap:8px}.kpi{padding:12px}.kpi .value{font-size:21px}.strategies{grid-template-columns:repeat(2,minmax(0,1fr))}.strategy{padding:12px}.strategy:last-child{grid-column:span 2}.panel{padding:12px}.meta{grid-template-columns:1fr 1fr}.tab{padding:10px 12px}td,th{padding:10px 8px}}\n</style></head>\n<body>\n<header><div class=\"header-inner\"><div class=\"brand\"><div class=\"logo\">B</div><div><h1>BeastBotSniper</h1><small>BAIE V2 · ADAPTIVE INTELLIGENCE</small></div></div><div class=\"statusline\"><span class=\"pill\" id=\"health\"><span class=\"dot\"></span><span>جاري الاتصال</span></span><span class=\"pill\">PAPER ONLY</span><span class=\"pill\">Bitget · 1H / 15m / 5m / 1m</span></div></div></header>\n<main>\n<div class=\"row\"><div><h2 style=\"margin:0;font-size:21px\">لوحة قيادة التداول</h2><p class=\"sub\">محافظ مستقلة · أسعار حقيقية · رأس مال افتراضي</p></div><div><button class=\"control\" id=\"refresh\">تحديث البيانات</button><p class=\"sub\" id=\"updated\">آخر تحديث —</p></div></div>\n<div class=\"notice\" id=\"warning\" hidden role=\"status\"></div>\n<div class=\"kpis\">\n<div class=\"kpi\"><p class=\"sub\">إجمالي الرصيد المحقق</p><div class=\"value num\" id=\"total\">—</div><p class=\"sub\">خمس محافظ افتراضية مستقلة</p></div>\n<div class=\"kpi\"><p class=\"sub\">إجمالي حقوق الملكية</p><div class=\"value num\" id=\"equity\">—</div><p class=\"sub\">يشمل الأرباح والخسائر العائمة</p></div>\n<div class=\"kpi\"><p class=\"sub\">صافي الربح المحقق</p><div class=\"value num\" id=\"profit\">—</div><p class=\"sub\">مقابل رأس مال افتراضي $5,000</p></div>\n<div class=\"kpi\"><p class=\"sub\">الصفقات المفتوحة / المغلقة</p><div class=\"value num\" id=\"counts\">—</div><p class=\"sub\" id=\"feed\">مصدر السوق —</p></div>\n</div>\n<div class=\"section-title row\"><h2>المحافظ والاستراتيجيات</h2><span class=\"sub\">اختر محفظة لعرض تفاصيلها</span></div><div class=\"strategies\" id=\"strategies\"></div>\n<div class=\"tabs\" role=\"tablist\"><button class=\"tab active\" data-view=\"market\" role=\"tab\" aria-selected=\"true\">العملات والمتابعة</button><button class=\"tab\" data-view=\"open\" role=\"tab\" aria-selected=\"false\">الصفقات المفتوحة</button><button class=\"tab\" data-view=\"closed\" role=\"tab\" aria-selected=\"false\">الصفقات المغلقة</button><button class=\"tab\" data-view=\"system\" role=\"tab\" aria-selected=\"false\">النظام والأرشيف</button></div>\n<section class=\"view panel\" id=\"view-market\"><div class=\"row\"><div><h2>مراقبة السوق · <span id=\"market-title\" dir=\"ltr\">ADAPTIVE</span></h2><p class=\"sub\">المحرك التكيفي V2: اتجاهات متعددة الأطر، تدفق صفقات حقيقي، OI وعمق السوق. المحافظ الأخرى مرجعية على الساعة.</p></div><span class=\"pill\" id=\"market-count\">—</span></div><div class=\"table-wrap\"><table><thead><tr><th>العملة</th><th>السعر الوسطي</th><th>السبريد</th><th>اتجاه السوق</th><th>الاستراتيجية</th><th>الإشارة</th><th>سبب القرار</th><th>تدفق 60ث</th><th>OI 3د</th><th>الرصيد</th><th>الصفقات المغلقة</th></tr></thead><tbody id=\"market-rows\"></tbody></table></div><p class=\"sub\">الإشارة فنية وليست ضماناً للدخول؛ التنفيذ مشروط بتوقيت الشمعة والسيولة والسبريد.</p></section>\n<section class=\"view panel\" id=\"view-open\" hidden><h2>الصفقات المفتوحة · <span id=\"open-title\" dir=\"ltr\">ADAPTIVE</span></h2><p class=\"sub\">صافي الربح العائم تقديري بعد الرسوم والتمويل والانزلاق.</p><div class=\"table-wrap\"><table><thead><tr><th>العملة</th><th>الاتجاه</th><th>الاستراتيجية</th><th>الدخول</th><th>السعر القابل للخروج</th><th>وقف الخسارة</th><th>الهدف</th><th>القيمة الاسمية</th><th>صافي عائم</th><th>وقت الدخول</th></tr></thead><tbody id=\"open-rows\"></tbody></table></div></section>\n<section class=\"view panel\" id=\"view-closed\" hidden><div class=\"row\"><div><h2>سجل الصفقات المغلقة · <span id=\"closed-title\" dir=\"ltr\">ADAPTIVE</span></h2><p class=\"sub\">الصفقات المحفوظة في SQLite، الأحدث أولاً.</p></div><span class=\"sub\" id=\"history-count\">—</span></div><div class=\"table-wrap\"><table><thead><tr><th>العملة</th><th>الاتجاه</th><th>الاستراتيجية</th><th>الدخول</th><th>الخروج</th><th>صافي الربح</th><th>الرسوم</th><th>التمويل التقديري</th><th>سبب الخروج</th><th>التوقيت</th></tr></thead><tbody id=\"closed-rows\"></tbody></table></div><div class=\"pagination\"><button class=\"control\" id=\"prev\">السابق</button><span class=\"sub\" id=\"page\">—</span><button class=\"control\" id=\"next\">التالي</button></div></section>\n<section class=\"view\" id=\"view-system\" hidden><div class=\"panel\"><h2>حالة التشغيل والتخزين</h2><div class=\"meta\" id=\"db-meta\"></div></div><div class=\"panel\"><h2>أرشيف النظام السابق</h2><p class=\"sub\">محفوظ بصورة مستقلة ولا يدخل في أرباح المحافظ الحالية.</p><div class=\"meta\" id=\"legacy-meta\"></div><p class=\"sub\" id=\"archive-note\"></p></div></section>\n<div class=\"footer\">BeastBotSniper / BAIE &nbsp;·&nbsp; التداول الورقي فقط &nbsp;·&nbsp; تحديث كل 15 ثانية &nbsp;·&nbsp; التوقيت: ليبيا (UTC+2)</div>\n</main>\n<script>\n\"use strict\";\nconst $=id=>document.getElementById(id), modes=[\"BREAKOUT\",\"PULLBACK\",\"RANGE\",\"SQUEEZE\",\"ADAPTIVE\"], labels={BREAKOUT:\"اختراق الاتجاه\",PULLBACK:\"التصحيحات\",RANGE:\"النطاق — بحثي\",SQUEEZE:\"انفجار الضغط\",ADAPTIVE:\"اختيار تكيفي\",CASH:\"انتظار نقدي\"};\nlet selected=\"ADAPTIVE\",view=\"market\",page=0,latest=null,loading=false,historyVersion=0;\nconst fmt=(n,d=2)=>typeof n===\"number\"&&Number.isFinite(n)?n.toLocaleString(\"en-US\",{minimumFractionDigits:d,maximumFractionDigits:d}):\"—\";\nconst money=n=>typeof n===\"number\"&&Number.isFinite(n)?\"$\"+fmt(n):\"—\";\nconst signed=n=>typeof n===\"number\"&&Number.isFinite(n)?(n>=0?\"+$\":\"−$\")+fmt(Math.abs(n)):\"—\";\nconst price=n=>typeof n===\"number\"&&Number.isFinite(n)?n.toLocaleString(\"en-US\",{maximumSignificantDigits:8}):\"—\";\nconst when=n=>n&&Number.isFinite(new Date(n).getTime())?new Date(n).toLocaleString(\"en-GB\",{timeZone:\"Africa/Tripoli\",day:\"2-digit\",month:\"2-digit\",hour:\"2-digit\",minute:\"2-digit\"}):\"—\";\nconst tone=n=>n>0?\"pos\":n<0?\"neg\":\"muted\";\nconst el=(tag,t,cls)=>{const x=document.createElement(tag);if(t!==undefined)x.textContent=t;if(cls)x.className=cls;return x;};\nfunction text(id,s,cls){const n=$(id);n.textContent=s;if(cls!==undefined)n.className=cls;}\nfunction cell(tr,val,cls){const x=el(\"td\",undefined,cls);if(val instanceof Node)x.append(val);else x.textContent=val??\"—\";tr.append(x);}\nfunction tag(s,cls){return el(\"span\",s,\"tag \"+(cls||\"\"));}\nfunction empty(id,n,msg){const tr=el(\"tr\"),td=el(\"td\",msg,\"empty\");td.colSpan=n;tr.append(td);$(id).replaceChildren(tr);}\nfunction choose(m){selected=m;page=0;render();if(view===\"closed\")void history();}\nfunction render(){\n if(!latest)return;\n const d=latest,p=d.portfolios||{},v=Object.values(p),available=v.length===5;\n const age=d.lastSuccess?Math.max(0,Date.now()-d.lastSuccess):Infinity,healthy=d.persistent&&!d.error&&age<60000;\n $(\"health\").className=\"pill \"+(healthy?\"pos\":\"warn\");$(\"health\").lastElementChild.textContent=healthy?\"النظام متصل\":\"تحتاج متابعة\";\n $(\"warning\").hidden=healthy;$(\"warning\").textContent=d.error||(!d.persistent?\"قاعدة البيانات غير متاحة.\":age>=60000?\"لم تصل بيانات سوق حديثة؛ لا تعتمد على الأسعار القديمة.\":\"\");\n text(\"updated\",\"آخر تحديث \"+when(d.lastSuccess));\n const balance=available?v.reduce((s,x)=>s+x.realizedBalance,0):null;\n const equity=available&&v.every(x=>Number.isFinite(x.equity))?v.reduce((s,x)=>s+x.equity,0):null;\n text(\"total\",money(balance));text(\"equity\",money(equity));text(\"profit\",balance===null?\"—\":signed(balance-5000),\"value num \"+tone(balance===null?0:balance-5000));\n text(\"counts\",available?v.reduce((s,x)=>s+x.open,0)+\" / \"+v.reduce((s,x)=>s+x.trades,0):\"—\");\n text(\"feed\",(d.quotes?.length??0)+\" / \"+(d.market?.length??7)+\" عملات بأسعار حديثة\");\n const grid=$(\"strategies\");grid.replaceChildren();\n for(const m of modes){const x=p[m],b=el(\"button\",undefined,\"strategy\"+(m===selected?\" active\":\"\"));b.type=\"button\";b.setAttribute(\"aria-pressed\",String(m===selected));b.append(el(\"strong\",m),el(\"span\",labels[m],\"sub\"),el(\"div\",money(x?.realizedBalance),\"value num\"),el(\"div\",x?signed(x.realizedBalance-1000):\"—\",\"num \"+tone((x?.realizedBalance??1000)-1000)));const mini=el(\"div\",undefined,\"mini\");mini.append(el(\"span\",\"مفتوح: \"+(x?.open??\"—\")),el(\"span\",\"PF: \"+fmt(x?.pf)),el(\"span\",\"نجاح: \"+(x?.trades?fmt(100*x.wins/x.trades,1)+\"%\":\"—\")));b.append(mini);b.addEventListener(\"click\",()=>choose(m));grid.append(b);}\n const x=p[selected];for(const id of [\"market-title\",\"open-title\",\"closed-title\"])text(id,selected);\n text(\"market-count\",(d.market?.length??0)+\" عملات\");\n const mr=$(\"market-rows\");mr.replaceChildren();\n for(const item of d.market||[]){const s=x?.symbols?.[item.symbol],m=s?.mode,decision=selected===\"ADAPTIVE\"?d.decisions?.[item.symbol]:null,signal=decision?(decision.side>0?\"LONG\":decision.side<0?\"SHORT\":\"WAIT\"):item.signals?.[m]||\"WAIT\",tr=el(\"tr\");cell(tr,item.symbol,\"num\");cell(tr,price(item.mid),\"num\");cell(tr,item.spreadBps===null?\"—\":fmt(item.spreadBps,2)+\" bps\",\"num\");cell(tr,tag(decision?.regime||item.regime||\"UNKNOWN\",(decision?.regime||item.regime)?.includes(\"UP\")?\"long\":(decision?.regime||item.regime)?.includes(\"DOWN\")?\"short\":\"\"));cell(tr,labels[m]||m||\"—\");cell(tr,tag(signal,signal===\"LONG\"?\"long\":signal===\"SHORT\"?\"short\":\"\"));const intel=d.intelligence?.symbols?.[item.symbol];cell(tr,selected===\"ADAPTIVE\"?({CANDLES_NOT_READY:\"تهيئة الشموع\",FLOW_WARMUP_OR_MISSING:\"تهيئة التدفق\",OI_FUNDING_WARMUP:\"تهيئة OI\",NO_REGIME_EDGE:\"لا فرصة مؤكدة\",BTC_CONFLICT:\"تعارض BTC\",AGGRESSOR_FLOW_CONFLICT:\"تعارض التدفق\",NO_EXECUTION_MOMENTUM:\"لا زخم تنفيذ\",STRUCTURE_FLOW_COST_ALIGNED:\"توافق الشروط\",INSUFFICIENT_NET_ROOM:\"عائد غير كافٍ\",BOOK_MISSING_OR_THIN:\"عمق ضعيف\",BOOK_OPPOSITION:\"تعارض العمق\",CHASE_RISK:\"دخول متأخر\"})[decision?.reason]||decision?.reason||\"تهيئة\":\"مرجعي\");cell(tr,Number.isFinite(intel?.flow?.delta60)?fmt(intel.flow.delta60*100,1)+\"%\":\"—\",\"num\");cell(tr,Number.isFinite(intel?.oiChange)?fmt(intel.oiChange*100,2)+\"%\":\"—\",\"num\");cell(tr,money(s?.cash),\"num\");cell(tr,s?.trades??\"—\",\"num\");mr.append(tr);}\n if(!mr.children.length)empty(\"market-rows\",11,\"بانتظار بيانات السوق.\");\n const op=$(\"open-rows\");op.replaceChildren();for(const [s,info] of Object.entries(x?.symbols||{})){const p=info.position;if(!p)continue;const live=d.market?.find(y=>y.symbol===s),exit=p.side>0?live?.bid:live?.ask,net=info.unrealizedPnl;const tr=el(\"tr\");cell(tr,s,\"num\");cell(tr,tag(p.side>0?\"LONG\":\"SHORT\",p.side>0?\"long\":\"short\"));cell(tr,p.mode);for(const n of [p.entry,exit,p.stop,p.target])cell(tr,price(n),\"num\");cell(tr,money(p.entry*p.qty),\"num\");cell(tr,signed(net),\"num \"+tone(net));cell(tr,when(p.openedAt),\"num\");op.append(tr);}\n if(!op.children.length)empty(\"open-rows\",10,x?\"لا توجد صفقات مفتوحة لهذه المحفظة.\":\"بيانات المحفظة غير متاحة.\");\n const meta=(id,items)=>{const e=$(id);e.replaceChildren();for(const [k,v] of items){const div=el(\"div\");div.append(el(\"span\",k,\"sub\"),el(\"b\",String(v??\"—\")));e.append(div);}};\n meta(\"db-meta\",[[\"الحالة\",d.persistent?\"متصل ومحفوظ\":\"غير متصل\"],[\"قاعدة البيانات\",d.database?.file],[\"نوع القاعدة\",d.database?.engine],[\"المصدر\",d.venue],[\"محرك Adaptive\",d.adaptiveVersion||\"V1\"],[\"اتصال تدفق الصفقات\",d.intelligence?.connected?\"متصل\":\"تهيئة / غير متصل\"],[\"آخر تحديث ناجح\",when(d.lastSuccess)],[\"بداية المحافظ\",when(d.startedAt)]]);\n const a=d.legacyArchive;meta(\"legacy-meta\",[[\"الرصيد السابق\",money(a?.balance)],[\"رأس المال السابق\",money(a?.initialBalance)],[\"صفقات مؤرشفة\",a?.closedCaptured],[\"صفقات مفتوحة عند النقل\",a?.openAtCutover],[\"تاريخ اللقطة\",when(a?.capturedAt)],[\"اكتمال اللقطة\",a?a.completeClosed?\"مكتملة\":\"جزئية\":\"غير متاحة\"]]);text(\"archive-note\",a?\"الصفقات المفتوحة وقت النقل محفوظة للأرشفة فقط ولا تتم إدارتها بواسطة المحرك الجديد.\":\"\");\n}\nasync function history(){const token=++historyVersion;try{const r=await fetch(\"/api/dashboard/trades?portfolio=\"+encodeURIComponent(selected)+\"&page=\"+page,{cache:\"no-store\"});if(!r.ok)throw Error(\"HTTP \"+r.status);const d=await r.json();if(token!==historyVersion)return;const body=$(\"closed-rows\");body.replaceChildren();for(const t of d.trades||[]){const tr=el(\"tr\");cell(tr,t.symbol,\"num\");cell(tr,tag(t.side>0?\"LONG\":\"SHORT\",t.side>0?\"long\":\"short\"));cell(tr,t.mode);cell(tr,price(t.entry),\"num\");cell(tr,price(t.exit),\"num\");cell(tr,signed(t.pnl),\"num \"+tone(t.pnl));cell(tr,money(t.fees),\"num\");cell(tr,money(t.funding),\"num\");cell(tr,({STOP:\"وقف الخسارة\",TARGET:\"تحقيق الهدف\",TIME:\"انتهاء المدة\",FLOW_INVALIDATION:\"انعكاس التدفق\"})[t.why]||t.why);cell(tr,when(t.closedAt),\"num\");body.append(tr);}if(!body.children.length)empty(\"closed-rows\",10,\"لا توجد صفقات مغلقة بعد.\");text(\"history-count\",\"عدد الصفقات: \"+d.total);text(\"page\",\"صفحة \"+(page+1)+\" / \"+Math.max(1,Math.ceil(d.total/d.limit)));$(\"prev\").disabled=page===0;$(\"next\").disabled=(page+1)*d.limit>=d.total;}catch(e){if(token===historyVersion)empty(\"closed-rows\",10,\"تعذر قراءة السجل: \"+e.message);}}\nasync function refresh(){if(loading)return;loading=true;$(\"refresh\").disabled=true;try{const r=await fetch(\"/api/dashboard\",{cache:\"no-store\"});if(!r.ok)throw Error(\"HTTP \"+r.status);latest=await r.json();render();if(view===\"closed\")void history();}catch(e){$(\"health\").className=\"pill warn\";$(\"health\").lastElementChild.textContent=\"انقطع الاتصال\";$(\"warning\").hidden=false;$(\"warning\").textContent=\"تعذر تحديث البيانات؛ القيم المعروضة قديمة. \"+e.message;}finally{loading=false;$(\"refresh\").disabled=false;}}\nfor(const b of document.querySelectorAll(\".tab\"))b.addEventListener(\"click\",()=>{view=b.dataset.view;for(const t of document.querySelectorAll(\".tab\")){t.classList.toggle(\"active\",t===b);t.setAttribute(\"aria-selected\",String(t===b));}for(const s of document.querySelectorAll(\".view\"))s.hidden=s.id!==\"view-\"+view;if(view===\"closed\")void history();});$(\"refresh\").addEventListener(\"click\",refresh);$(\"prev\").addEventListener(\"click\",()=>{if(page>0){page--;void history();}});$(\"next\").addEventListener(\"click\",()=>{page++;void history();});refresh();setInterval(refresh,15000);\n</script></body></html>";
function statusPayload(now=Date.now()){
 return {mode:"PAPER_ONLY",venue:"BITGET_USDT_FUTURES",timeframe:"1H",persistent:!!state&&!!dbInfo,database:dbInfo,legacyArchive:legacyInfo,startedAt:state?.startedAt,lastSuccess,error,quotes:Object.keys(quotes).filter(s=>now-quotes[s].ts<=30000),portfolios:state?portfolioSummary(state,quotes,now):null};
}
function dashboardPayload(now=Date.now()){
 const d=statusPayload(now);d.adaptiveVersion=V2_VERSION;d.intelligence=intel.status(now);d.decisions=decisions;
 d.market=SYMBOLS.map(symbol=>{const raw=quotes[symbol],q=raw&&now-raw.ts<=30000?raw:null,bar=bars[symbol]?.t===Math.floor(now/HOUR)*HOUR?bars[symbol]:null;const mid=q?(q.bid+q.ask)/2:null;
 return {symbol,bid:q?.bid??null,ask:q?.ask??null,mid,spreadBps:q?(q.ask-q.bid)/mid*10000:null,regime:bar?.f.regime??null,signals:Object.fromEntries([...MODES,"CASH"].map(m=>{const s=bar?signal(bar.f,m):0;return [m,s>0?"LONG":s<0?"SHORT":"WAIT"];}))};});
 if(d.portfolios)for(const x of Object.values(d.portfolios))for(const [s,v] of Object.entries(x.symbols)){const p=v.position,q=quotes[s];v.unrealizedPnl=null;if(p&&q&&now-q.ts<=30000){const px=(p.side>0?q.bid:q.ask)*(1-p.side*SLIP);v.unrealizedPnl=p.side*(px-p.entry)*p.qty-(px+p.entry)*p.qty*(p.feeRate??FEE)-p.entry*p.qty*(p.fundingCostRate??FUNDING)*Math.ceil(Math.max(0,now-p.openedAt)/(8*HOUR));}}
 return d;
}
function json(res,code,data){res.writeHead(code,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});res.end(JSON.stringify(data));}
async function serve(){
 try{await load();}catch(e){state=null;error=String(e);console.error("[BAIE PAPER]",error);}
 if(state&&dbInfo&&process.env.EPDE_ENABLED!=="0"){
   try {
     const sqlite3=(await import("sqlite3")).default;
     const connect=()=>new Promise((resolve,reject)=>{const x=new sqlite3.Database(path.resolve(DIR,dbInfo.file),sqlite3.OPEN_READWRITE,e=>e?reject(e):resolve(x));});
     const read=coalesce(binancePublic());
     const stream=epdeStreamMode?createStream(WATCH,read):null;
     const oiSampler=stream?openInterestSampler(WATCH,read):null;
     let sigma=null;
     if(stream)try{
       const sigmaDB=await connect();
       sigma=createShadowExit(epdeStore(sigmaDB,false,false,true),{read});
       await sigma.init();epdeSigma=sigma;
     }catch(e){sigmaError=e.message;console.error('[EPDE SIGMA]',e.message);}
     const epdeDB=await connect(), engine=createEPDE(epdeStore(epdeDB),{read,stream,oiSampler,shadow:sigma});
     try {await engine.init();}catch(e){epdeDB.close();throw e;}
     epde=engine;
     if(stream){
       try{
         const shortDB=await connect();
         const trial=createEPDE(epdeStore(shortDB,true),{read,stream,oiSampler,shortOnly:true});
         try{await trial.init();}catch(e){shortDB.close();throw e;}
         epdeShort=trial;
       }catch(e){shortError=e.message;console.error("[EPDE SHORT]",e.message);}
       if(process.env.EPDE_AI_ENABLED!=='0')try{const aiDB=await connect();const ai=createEPDE(epdeStore(aiDB,false,true),{read,stream,oiSampler,online:true});try{await ai.init();}catch(e){aiDB.close();throw e;}epdeAI=ai;}catch(e){aiError=e.message;console.error('[EPDE AI]',e.message);}
       stream.start();oiSampler.start();
     }
   }catch(e){epdeInitError=e.message;console.error("[EPDE] Initialization failed:",e.message);}
 }
 const server=http.createServer(async(req,res)=>{
  try{
   const u=new URL(req.url||"/","http://localhost"),p=u.pathname;
   if(req.method!=="GET"){json(res,405,{error:"METHOD_NOT_ALLOWED"});return;}
   if(p==="/epde"){
     res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"});res.end(EPDE_HTML);return;
   }
   if(p==="/api/epde/compare"){json(res,200,{engines:[epde,epdeShort,epdeAI,epdeSigma].map(e=>e?.status()??null),errors:[epdeInitError,shortError,aiError,sigmaError]});return;}
   if(p==="/api/epde"||p==="/api/epde/trades"||p==="/api/epde/coverage"){
     if(!epde){json(res,503,{error:process.env.EPDE_ENABLED==="0"?"EPDE_DISABLED":epdeInitError||"EPDE_STORAGE_UNAVAILABLE"});return;}
     const onlyShort=u.searchParams.get("engine")==="short";
     const onlyAI=u.searchParams.get("engine")==="ai";
     const onlySigma=u.searchParams.get("engine")==="sigma";
     const selected=onlySigma?epdeSigma:onlyAI?epdeAI:onlyShort?epdeShort:epde;
     if(!selected){json(res,503,{error:onlyAI?(aiError||"EPDE_AI_DISABLED"):onlySigma?(sigmaError||"EPDE_SIGMA_UNAVAILABLE"):(shortError||"EPDE_SHORT_DISABLED")});return;}
     if(p==="/api/epde"){json(res,200,selected.status());return;}
     if(p==="/api/epde/coverage"){const coverage=await epde.coverage();json(res,200,{...coverage,requestedDays:30,mode:"OBSERVED_PUBLIC_DATA_ONLY"});return;}
     const page=Number(u.searchParams.get("page")||0);
     if(!Number.isInteger(page)||page<0||page>100000){json(res,400,{error:"INVALID_PAGE"});return;}
     json(res,200,{page,total:selected.status().closed,trades:await selected.recent(page)});return;
   }
   if(p==="/api/status"||p==="/health"||p==="/api/health"){json(res,200,statusPayload());return;}
   if(p==="/api/dashboard"){json(res,200,dashboardPayload());return;}
   if(p==="/api/intelligence"){json(res,200,{version:V2_VERSION,feed:intel.status(Date.now()),decisions});return;}
   if(p==="/api/dashboard/trades"){
     if(!db||!state){json(res,503,{error:"LEDGER_UNAVAILABLE"});return;}
     const portfolio=u.searchParams.get("portfolio")||"ADAPTIVE",page=Number(u.searchParams.get("page")||0),limit=25;
     if(![...MODES,"ADAPTIVE"].includes(portfolio)||!Number.isInteger(page)||page<0||page>100000){json(res,400,{error:"INVALID_FILTER"});return;}
     const count=await one("SELECT COUNT(*) AS n FROM baie_hourly_trades WHERE portfolio=?",[portfolio]);
     const rows=await all("SELECT symbol,payload FROM baie_hourly_trades WHERE portfolio=? ORDER BY closed_at DESC, opened_at DESC LIMIT ? OFFSET ?",[portfolio,limit,page*limit]);
     json(res,200,{portfolio,page,limit,total:count.n,trades:rows.map(r=>({...JSON.parse(r.payload),symbol:r.symbol}))});return;
   }
   if(p.startsWith("/api/")){json(res,404,{error:"NOT_FOUND"});return;}
   if(p==="/favicon.ico"){res.writeHead(204);res.end();return;}
   res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"});res.end(DASHBOARD_HTML.replace("</header>","<p><a style=\"color:#9fd1ff\" href=\"/epde\">EPDE · محفظة ورقية مستقلة</a></p></header>"));
  }catch(e){console.error("[BAIE UI]",String(e));if(!res.headersSent)json(res,500,{error:"REQUEST_FAILED"});else res.end();}
 });
 server.listen(Number(process.env.PORT||8080),"0.0.0.0");if(state){intel.start();void intel.refreshFrames();void intel.refreshBooks();setInterval(()=>void intel.refreshFrames(),10000);setInterval(()=>void intel.refreshBooks(),8000);}void tick();setInterval(()=>void tick(),15000);if(epde){const poll=()=>{void epde.tick();if(epdeShort)void epdeShort.tick();if(epdeAI)void epdeAI.tick();};poll();setInterval(poll,epdeStreamMode?5000:10000);}
}
if(process.argv.includes("--test")){
 console.log(checks());console.log(checksV2());
 const testRoot=path.resolve("/tmp/baie-test");
 if(selectDB(testRoot,[path.join(testRoot,"existing.db")]).reused!==true)throw Error("Existing DB not reused");
 if(selectDB(testRoot,[]).reused!==false)throw Error("Empty-volume fallback wrong");
 let rejected=false;try{selectDB(testRoot,[path.join(testRoot,"a.db"),path.join(testRoot,"b.db")]);}catch{rejected=true;}if(!rejected)throw Error("Ambiguous DB not rejected");
 console.log("3 database selection assertions passed");
}else await serve();
