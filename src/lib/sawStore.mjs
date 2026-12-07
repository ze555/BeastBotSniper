import fs from "node:fs";
import path from "node:path";
import sqlite3 from "sqlite3";
let db=null,queue=Promise.resolve(),fingerprints=new Map();
export const storage={kind:"SQLite",ready:false,lastSavedAt:null,lastError:null,open:0,closed:0,source:null};
const exec=(q)=>new Promise((ok,no)=>db.exec(q,e=>e?no(e):ok()));
const run=(q,p=[])=>new Promise((ok,no)=>db.run(q,p,e=>e?no(e):ok()));
const all=(q,p=[])=>new Promise((ok,no)=>db.all(q,p,(e,r)=>e?no(e):ok(r)));
function validate(s){if(s?.version!==1||!Array.isArray(s.wallets)||s.wallets.length!==4||new Set(s.wallets.map(w=>w.id)).size!==4||!s.wallets.every(w=>["trend","breakout","reversal","range"].includes(w.id)&&Number.isFinite(w.balance)&&Array.isArray(w.positions)&&Array.isArray(w.closed)&&[...w.positions,...w.closed].every(p=>typeof p.id==="string"&&Number.isFinite(p.qty))))throw Error("Invalid SAW ledger");return s;}
export async function openSawStore(dir,fresh){fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,"saw-paper.sqlite");
 db=await new Promise((ok,no)=>{const x=new sqlite3.Database(file,e=>e?no(e):ok(x));});
 await exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS saw_state(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL,updated_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS saw_trades(id TEXT PRIMARY KEY,wallet TEXT NOT NULL,status TEXT NOT NULL,symbol TEXT NOT NULL,side TEXT NOT NULL,opened INTEGER NOT NULL,closed_at INTEGER,net REAL,payload TEXT NOT NULL); CREATE INDEX IF NOT EXISTS saw_wallet_status ON saw_trades(wallet,status,opened); CREATE INDEX IF NOT EXISTS saw_closed_at ON saw_trades(closed_at);");
 const rows=await all("SELECT payload,updated_at FROM saw_state WHERE id=1");let s;
 if(rows.length){s=JSON.parse(rows[0].payload);for(const w of s.wallets){w.positions=[];w.closed=[];}for(const row of await all("SELECT * FROM saw_trades ORDER BY COALESCE(closed_at,opened),id")){const w=s.wallets.find(x=>x.id===row.wallet);if(!w)throw Error("Unknown wallet in SQLite");const p=JSON.parse(row.payload);if(p.id!==row.id||!["OPEN","CLOSED"].includes(row.status))throw Error("Invalid trade in SQLite");w[row.status==="OPEN"?"positions":"closed"].push(p);fingerprints.set(p.id,row.status+row.payload);}storage.source="SQLITE_RESTORE";storage.lastSavedAt=rows[0].updated_at;}
 else{const existing=await all("SELECT COUNT(*) AS n FROM saw_trades");if(existing[0].n)throw Error("Missing wallet state with existing trades");const json=path.join(dir,"saw-paper-v1.json");s=fs.existsSync(json)?JSON.parse(fs.readFileSync(json,"utf8")):fresh;storage.source=fs.existsSync(json)?"JSON_MIGRATION":"NEW_LEDGER";}
 validate(s);await saveSawStore(s);storage.ready=true;return s;}
export function saveSawStore(s){const snapshot=structuredClone(validate(s));const work=queue.then(async()=>{const changes=[];const seen=new Set();for(const w of snapshot.wallets){for(const [status,items] of [["OPEN",w.positions],["CLOSED",w.closed]])for(const p of items){if(seen.has(p.id))throw Error("Duplicate trade ID");seen.add(p.id);const payload=JSON.stringify(p),sig=status+payload;if(fingerprints.get(p.id)!==sig)changes.push({w:w.id,status,p,payload,sig});}}const header={...snapshot,wallets:snapshot.wallets.map(({positions,closed,...w})=>w)};const now=Date.now();
 await exec("BEGIN IMMEDIATE");try{for(const c of changes)await run("INSERT INTO saw_trades(id,wallet,status,symbol,side,opened,closed_at,net,payload) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,closed_at=excluded.closed_at,net=excluded.net,payload=excluded.payload",[c.p.id,c.w,c.status,c.p.symbol,c.p.side,c.p.opened,c.p.closedAt??null,c.p.net??null,c.payload]);await run("INSERT INTO saw_state(id,payload,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",[JSON.stringify(header),now]);await exec("COMMIT");}catch(e){await exec("ROLLBACK").catch(()=>{});throw e;}for(const c of changes)fingerprints.set(c.p.id,c.sig);storage.lastSavedAt=now;storage.lastError=null;storage.open=snapshot.wallets.reduce((n,w)=>n+w.positions.length,0);storage.closed=snapshot.wallets.reduce((n,w)=>n+w.closed.length,0);});
 queue=work.catch(e=>{storage.lastError=String(e?.message||e);});return work;}
export async function flushSawStore(){await queue;if(storage.lastError)throw Error(storage.lastError);}
export async function closeSawStore(){await flushSawStore();await new Promise((ok,no)=>db.close(e=>e?no(e):ok()));db=null;fingerprints=new Map();storage.ready=false;}

/** One-time atomic PAPER reset. The previous run includes open positions as
 * unfinished snapshots, not invented closing fills. The archive key prevents
 * repeated resets on later restarts. Must run before scanner startup. */
export async function resetSawOnce(id,old,fresh){
 await flushSawStore();
 await exec("CREATE TABLE IF NOT EXISTS saw_run_archive(id TEXT PRIMARY KEY,archived_at INTEGER NOT NULL,payload TEXT NOT NULL)");
 const existing=await all("SELECT id FROM saw_run_archive WHERE id=?",[id]);if(existing.length)return old;
 const previous=structuredClone(validate(old)),next=structuredClone(validate(fresh));
 for(const w of next.wallets){const p=previous.wallets.find(x=>x.id===w.id);for(const k of ["maxTrades","risk","leverage","target","hold","dailyLimit","maxDrawdown","maxRisk"])w[k]=p[k];}
 const now=Date.now();next.runId=id;next.runStartedAt=now;
 const header={...next,wallets:next.wallets.map(({positions,closed,...w})=>w)};
 await exec("BEGIN IMMEDIATE");
 try{await run("INSERT INTO saw_run_archive(id,archived_at,payload) VALUES(?,?,?)",[id,now,JSON.stringify(previous)]);await run("DELETE FROM saw_trades");await run("UPDATE saw_state SET payload=?,updated_at=? WHERE id=1",[JSON.stringify(header),now]);await exec("COMMIT");}catch(e){await exec("ROLLBACK").catch(()=>{});throw e;}
 fingerprints.clear();storage.open=0;storage.closed=0;storage.lastSavedAt=now;storage.source="ARCHIVED_RESET";storage.lastError=null;console.log("[SAW] Archived previous PAPER run; reset four wallets to $1000, run="+id);return next;
}
export async function sawRunArchives(){await flushSawStore();await exec("CREATE TABLE IF NOT EXISTS saw_run_archive(id TEXT PRIMARY KEY,archived_at INTEGER NOT NULL,payload TEXT NOT NULL)");return (await all("SELECT id,archived_at,payload FROM saw_run_archive ORDER BY archived_at DESC")).map(r=>{const s=JSON.parse(r.payload);return {id:r.id,archivedAt:r.archived_at,runId:s.runId||null,wallets:s.wallets.map(w=>({id:w.id,balance:w.balance,open:w.positions.length,closed:w.closed.length}))};});}
export async function sawRunArchive(id){await flushSawStore();const rows=await all("SELECT archived_at,payload FROM saw_run_archive WHERE id=?",[id]);return rows.length?{archivedAt:rows[0].archived_at,...JSON.parse(rows[0].payload)}:null;}
