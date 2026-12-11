import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import {binancePublic, createEPDE, epdeStore, parseDepth} from './epde-runtime.mjs';
import {newLedger, settlement} from './epde-paper.mjs';
const NOW=1_800_000_000_000;
test('one SQLite file: restart preserves both BAIE and EPDE, trade closes stay separate', async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'epde-test-'));
 const open=()=>new sqlite3.Database(path.join(dir,'shared.sqlite'));
 const close=db=>new Promise((ok,no)=>db.close(e=>e?no(e):ok()));
 const exec=(db,sql)=>new Promise((ok,no)=>db.exec(sql,e=>e?no(e):ok()));
 const get=(db,sql)=>new Promise((ok,no)=>db.get(sql,(e,x)=>e?no(e):ok(x)));
 let db;
 try {
   db=open();
   await exec(db,"CREATE TABLE baie_hourly_state(id INTEGER,payload TEXT);INSERT INTO baie_hourly_state VALUES(1,'preserve me');");
   let store=epdeStore(db), state=await store.init(NOW);
   assert.equal(state.cash,1000);
   state={...state,cash:998,trades:1};
   const trade={symbol:'BTCUSDT',openedAt:NOW,closedAt:NOW+60_000,pnl:-2,fundingPending:true};
   await store.save(state,[trade]);
   await close(db);db=null;
   db=open();store=epdeStore(db);
   assert.deepEqual(await store.init(NOW+100_000),state);
   assert.equal((await get(db,'SELECT payload FROM baie_hourly_state')).payload,'preserve me');
   assert.deepEqual(await store.pending(),[trade]);
   await store.save({...state,cash:997},[{...trade,pnl:-3,fundingPending:false}]);
   assert.equal((await store.recent()).length,1);
   assert.equal((await store.recent())[0].pnl,-3);
   assert.deepEqual(await store.pending(),[]);
   const short=epdeStore(db,true);assert.equal((await short.init(NOW+200_000)).cash,1000);
   assert.equal((await store.init(NOW+200_000)).cash,997);
 } finally {if(db)await close(db);await rm(dir,{recursive:true,force:true});}
});
test('funding signs are correct and repeat timestamps are not applied twice',()=>{
 const r={fundingTime:NOW+5000,fundingRate:'0.001',markPrice:'100'};
 const t={qty:2,side:1,openedAt:NOW};
 assert.deepEqual(settlement(t,[r,r],NOW+6000),{paid:.2,cursor:NOW+5000});
 assert.equal(settlement({...t,side:-1},[r],NOW+6000).paid,-.2);
 assert.equal(settlement({...t,fundingCursor:NOW+5000,fundingPaid:.2},[r],NOW+6000).paid,.2);
 assert.equal(settlement(t,null,NOW+6000),null);
});
test('invalid market data produce no paper fills; health is explicit', async()=>{
 let state;
 const engine=createEPDE({init:async()=>newLedger(NOW),pending:async()=>[],save:async s=>{state=s;}},
   {read:async()=>{throw Error('BINANCE_HTTP_451');},clock:()=>NOW,watch:['BTCUSDT']});
 await engine.init();await engine.tick();
 assert.equal(engine.status().phase,'WAITING');
 assert.equal(engine.status().error,'BINANCE_HTTP_451');
 assert.equal(engine.status().positions.length,0);
 assert.equal(state,undefined);
});
test('rate-limited venue backs off and stale depth cannot be executed',async()=>{
 let requests=0;
 const read=binancePublic(async()=>{requests++;return new Response(null,{status:429,headers:{'retry-after':'10'}});});
 await assert.rejects(read('https://fapi.binance.com','/public'),/429/);
 await assert.rejects(read('https://fapi.binance.com','/public'),/BACKOFF/);
 assert.equal(requests,1);
 const x={T:NOW,bids:Array(5).fill(['99','1']),asks:Array(5).fill(['100','1'])};
 assert.ok(parseDepth(x,NOW));
 assert.equal(parseDepth(x,NOW+20_001),null);
});
