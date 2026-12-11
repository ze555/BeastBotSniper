import {newBrain,observeBrain,brainDecision,brainSummary} from './epde-online.mjs';
import {marketContext,learnDecision} from './epde-learning.mjs';
import {candleFrame, choosePressure, newLedger, stepLedger, validQuote, settlement} from './epde-paper.mjs';
import {deflateRawSync} from 'node:zlib';
import {PressureModel,positionLifecycle} from './epde-pressure.mjs';
import {createBtcReversalGuard} from './epde-btc-guard.mjs';
const F='https://fapi.binance.com', S='https://data-api.binance.vision';
export const WATCH=['BTCUSDT','ETHUSDT','SOLUSDT','XRPUSDT','BNBUSDT','DOGEUSDT','ADAUSDT','LINKUSDT','AVAXUSDT','LTCUSDT'];
const MIN=60_000, SETTINGS={fee:.0005,slip:.0002};
const n=Number;
const sum=a=>a.reduce((v,x)=>v+x,0);

export function binancePublic(fetcher=fetch) {
  const blockedUntil=new Map();
  return async (host,path,params={})=>{
    const now=Date.now();
    if((blockedUntil.get(host)??0)>now) throw Error('BINANCE_BACKOFF');
    const r=await fetcher(host+path+'?'+new URLSearchParams(params),{signal:AbortSignal.timeout(6500)});
    if(!r.ok) {
      if(r.status===418||r.status===429||r.status===451) {
        const s=Number(r.headers.get('retry-after'))||(r.status===451?300:120);
        blockedUntil.set(host,now+Math.max(s*1000,120_000));
      }
      throw Error('BINANCE_HTTP_'+r.status);
    }
    return r.json();
  };
}
export function parseDepth(x,now) {
  const bids=x?.bids,asks=x?.asks;
  if(!Array.isArray(bids)||!Array.isArray(asks)||bids.length<5||asks.length<5) return null;
  if([...bids.slice(0,5),...asks.slice(0,5)].some(r=>!Array.isArray(r)||!Number.isFinite(n(r[0]))||!Number.isFinite(n(r[1]))||n(r[0])<=0||n(r[1])<=0)) return null;
  const b=sum(bids.slice(0,5).map(r=>n(r[0])*n(r[1]))), a=sum(asks.slice(0,5).map(r=>n(r[0])*n(r[1])));
  const q={bid:n(bids[0][0]),ask:n(asks[0][0]),bidQty:n(bids[0][1]),askQty:n(asks[0][1]),at:n(x.T),book:(b-a)/(b+a)};
  return validQuote(q,now)?q:null;
}
function oiChange(rows,now) {
  if(!Array.isArray(rows)||rows.length<3) return null;
  const [a,b,c]=rows.slice(-3), t=n(c.timestamp);
  const vs=[a,b,c].map(x=>n(x.sumOpenInterest));
  if(!vs.every(x=>Number.isFinite(x)&&x>0)||!Number.isFinite(t)||now-t>12*MIN||t>now+2000||
    t-n(b.timestamp)!==5*MIN||n(b.timestamp)-n(a.timestamp)!==5*MIN) return null;
  return (vs[2]-vs[1])/vs[1]-.5*(vs[1]-vs[0])/vs[0];
}
export function epdeStore(db,shortOnly=false,online=false,shadow=false) {
  const stateTable=shadow?"baie_epde_sigma_state":online?"baie_epde_ai_state":shortOnly?"baie_epde_short_state":"baie_epde_state", tradesTable=shadow?"baie_epde_sigma_trades":online?"baie_epde_ai_trades":shortOnly?"baie_epde_short_trades":"baie_epde_trades";
  const run=(sql,args=[])=>new Promise((ok,no)=>{db.run(sql,args,e=>e?no(e):ok());});
  const get=(sql,args=[])=>new Promise((ok,no)=>{db.get(sql,args,(e,r)=>e?no(e):ok(r));});
  const all=(sql,args=[])=>new Promise((ok,no)=>{db.all(sql,args,(e,r)=>e?no(e):ok(r));});
  async function transaction(work) {
    await run('BEGIN IMMEDIATE');
    try {await work();await run('COMMIT');} catch(e){await run('ROLLBACK').catch(()=>{});throw e;}
  }
  return {
    async init(now){
      await run('PRAGMA busy_timeout=5000');
      await run(`CREATE TABLE IF NOT EXISTS ${stateTable} (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)`);
      await run(`CREATE TABLE IF NOT EXISTS ${tradesTable} (trade_id TEXT PRIMARY KEY, closed_at INTEGER NOT NULL, pending INTEGER NOT NULL, payload TEXT NOT NULL)`);
      await run(`CREATE INDEX IF NOT EXISTS ${tradesTable}_recent ON ${tradesTable}(closed_at DESC)`);
      if(!shortOnly&&!shadow)await run('CREATE TABLE IF NOT EXISTS baie_epde_observed (bucket INTEGER PRIMARY KEY, payload BLOB NOT NULL)');
      const initial=newLedger(now);
      await run(`INSERT OR IGNORE INTO ${stateTable} (id,payload) VALUES(1,?)`,[JSON.stringify(initial)]);
      const s=JSON.parse((await get(`SELECT payload FROM ${stateTable} WHERE id=1`)).payload);
      if(s.version!==1||![s.cash,s.startedAt,s.peakEquity,s.maxDrawdown,s.trades,s.wins,s.grossProfit,s.grossLoss].every(Number.isFinite)||!s.positions||!s.lastBar||!s.lastExit) throw Error('EPDE_INVALID_EXISTING_LEDGER');
      return s;
    },
    async save(state,trades=[]){
      await transaction(async()=>{
        await run(`UPDATE ${stateTable} SET payload=? WHERE id=1`,[JSON.stringify(state)]);
        for(const x of trades)
          await run(`INSERT INTO ${tradesTable} (trade_id,closed_at,pending,payload) VALUES(?,?,?,?) ON CONFLICT(trade_id) DO UPDATE SET pending=excluded.pending,payload=excluded.payload`,
            [x.symbol+':'+x.openedAt,x.closedAt,Number(x.fundingPending),JSON.stringify(x)]);
      });
    },
    async observe(bucket,rows){
      if(shortOnly||!rows.length)return;
      const payload=deflateRawSync(JSON.stringify(rows));
      // Bound observation storage to about 90 MiB of payload plus SQLite overhead.
      if(payload.length>2048)return;
      await run('INSERT OR IGNORE INTO baie_epde_observed VALUES (?,?)',[bucket,payload]);
      if(bucket%60===0)await run('DELETE FROM baie_epde_observed WHERE bucket < ?',[bucket-46_080]);
    },
    async coverage(){
      if(shortOnly||shadow)return null;
      return get('SELECT COUNT(*) AS minutes, MIN(bucket)*60000 AS firstAt, MAX(bucket)*60000 AS lastAt FROM baie_epde_observed');
    },
    async learningHistory(){return (await all(`SELECT payload FROM ${tradesTable} WHERE pending=0 ORDER BY closed_at DESC LIMIT 1000`)).map(x=>JSON.parse(x.payload));},
    async recent(page=0){return (await all(`SELECT payload FROM ${tradesTable} ORDER BY closed_at DESC,trade_id DESC LIMIT 25 OFFSET ?`,[page*25])).map(x=>JSON.parse(x.payload));},
    async pending(){return (await all(`SELECT payload FROM ${tradesTable} WHERE pending=1 ORDER BY closed_at LIMIT 10`)).map(x=>JSON.parse(x.payload));},
    async annotateBase(t){
      if(!shadow)return;
      const id=t.symbol+':'+t.openedAt;
      const row=await get(`SELECT payload FROM ${tradesTable} WHERE trade_id=?`,[id]);
      if(!row)return;
      const trade=JSON.parse(row.payload);
      trade.baselinePnl=t.fundingPending?null:t.pnl;trade.baselineReason=t.reason;
      await run(`UPDATE ${tradesTable} SET payload=? WHERE trade_id=?`,[JSON.stringify(trade),id]);
    },
  };
}
export function observedRow(symbol,quote,features,observedAt){
 if(!features||!validQuote(quote,observedAt))return null;
 const compact=x=>Object.fromEntries(Object.entries(x).map(([k,v])=>[k,
   Number.isFinite(v)&&Math.abs(v)<1e9?Number(v.toPrecision(9)):v]));
 return {source:'BINANCE_PUBLIC_EPDE_V2',symbol,at:observedAt,features:compact(features),quote:compact(quote)};
}
export function createEPDE(store,{read=binancePublic(),clock=Date.now,watch=WATCH,stream=null,oiSampler=null,shortOnly=false,online=false,shadow=null}={}) {
  let state=null,error=null,lastSuccess=null,lastCheck=null,working=false,pending=0;
  const btcV2Enabled=process.env.EPDE_BTC_GUARD_V2==='1'&&!shortOnly&&!online&&!!stream;
  const frames=new Map(), decisions={}, quotes={}, model=new PressureModel(), btcGuard=createBtcReversalGuard({version:btcV2Enabled?2:1});
  let learningHistory=[];const adaptive=!!stream&&!shortOnly&&!online&&process.env.EPDE_LEARNING!=='0';
  async function refreshLearning(){if(adaptive&&store.learningHistory)try{learningHistory=await store.learningHistory();}catch(e){learningHistory=[];console.error('[EPDE learning]',e.message);}}
  let active=new Set(), universeAt=0, lastRecorded=-1;
  async function universe(now){
    if(now-universeAt<60*MIN&&universeAt) return;
    const [f,s]=await Promise.all([read(F,'/fapi/v1/exchangeInfo'),read(S,'/api/v3/exchangeInfo',{symbols:JSON.stringify([...new Set([...watch,'BTCUSDT','ETHUSDT'])])})]);
    const spot=new Set(s.symbols.filter(x=>x.status==='TRADING'&&x.isSpotTradingAllowed).map(x=>x.symbol));
    active=new Set(f.symbols.filter(x=>x.status==='TRADING'&&x.contractType==='PERPETUAL'&&x.quoteAsset==='USDT'&&spot.has(x.symbol)).map(x=>x.symbol));
    universeAt=now;
  }
  async function frame(symbol,now){
    const key=Math.floor(now/MIN)*MIN, previous=frames.get(symbol);
    if(previous?.key===key) return previous.val;
    const [f,s,o,p]=await Promise.all([
      read(F,'/fapi/v1/klines',{symbol,interval:'1m',limit:32}),
      stream?null:read(S,'/api/v3/klines',{symbol,interval:'1m',limit:32}),
      stream?null:read(F,'/futures/data/openInterestHist',{symbol,period:'5m',limit:3}),
      stream?null:read(F,'/fapi/v1/premiumIndex',{symbol}),
    ]);
    if(stream){
      const fFrame=candleFrame(f,clock());
      if(fFrame?.at!==key)return null;
      const val={f:fFrame};
      frames.set(symbol,{key,val});return val;
    }
    const ff=candleFrame(f,clock()), ss=candleFrame(s,clock());
    const oi=oiChange(o,clock()), pt=n(p.time), rate=n(p.lastFundingRate);
    const val=ff?.at===key&&ss?.at===key&&Number.isFinite(oi)&&Number.isFinite(rate)&&Number.isFinite(pt)&&clock()-pt<2*MIN&&pt<=clock()+2000?
      {f:ff,s:ss,oi,rate}:null;
    if(val) frames.set(symbol,{key,val});
    return val;
  }
  async function funding(symbol,from,to) {
    if(from>=to) return [];
    // Funding history can post after the hour; do not report a final net close
    // immediately after a possible funding boundary if the position crossed it.
    const hour=Math.floor(to/(60*MIN))*60*MIN;
    if(from<hour&&clock()-hour<2*MIN)throw Error('FUNDING_SETTLEMENT_PENDING');
    const rows=await read(F,'/fapi/v1/fundingRate',{symbol,startTime:from+1,endTime:to,limit:1000});
    if(!Array.isArray(rows)||rows.length>=1000||rows.some(x=>x.symbol!==symbol)) throw Error('FUNDING_HISTORY_UNAVAILABLE');
    return rows;
  }
  async function tick(){
    if(working||!state) return;
    working=true;
    const now=clock();
    try {
      const enabled=await universe(now).then(()=>true,e=>{error=e.message;return false;});
      const source=new Set([...watch,'BTCUSDT','ETHUSDT']);
      const toQuote=[...new Set([...watch.filter(x=>enabled&&active.has(x)),...Object.keys(state.positions)])];
      const [pulled, signals, waiting]=await Promise.all([
        Promise.allSettled(toQuote.map(async symbol=>{
          const q=stream?.symbol(symbol,clock())?.quote;
          if(q)return [symbol,q];
          // REST quotes may protect an existing position but cannot trigger entries.
          if(stream&&!state.positions[symbol])return [symbol,null];
          return [symbol,parseDepth(await read(F,'/fapi/v1/depth',{symbol,limit:5}),clock())];
        })),
        Promise.allSettled([...source].filter(s=>enabled&&active.has(s)).map(async symbol=>[symbol,await frame(symbol,now)])),
        store.pending(),
      ]);
      const f=Object.fromEntries(signals.filter(x=>x.status==='fulfilled'&&x.value[1]).map(x=>x.value));
      const fresh=Object.fromEntries(pulled.filter(x=>x.status==='fulfilled'&&x.value[1]).map(x=>x.value));
      for(const k of Object.keys(quotes))delete quotes[k];
      Object.assign(quotes,fresh);
      const entryAllowed=enabled&&!!f.BTCUSDT&&!!f.ETHUSDT&&waiting.length===0;
      let next=state;
      const brain=online?structuredClone(state.brain??newBrain()):null;let brainChanged=false;
      const changed=[],shadowOpened=[];
      for(const t of waiting) {
        const rows=await funding(t.symbol,t.fundingCursor??t.openedAt,t.closedAt).catch(()=>null);
        const funded=settlement(t,rows,t.closedAt);
        if(!funded)continue;
        const pnl=t.pnlBeforeFunding-funded.paid, gp=x=>Math.max(x,0), gl=x=>Math.max(-x,0);
        next={...next,cash:next.cash+pnl-t.pnl,wins:next.wins+Number(pnl>0)-Number(t.pnl>0),
          grossProfit:next.grossProfit+gp(pnl)-gp(t.pnl),grossLoss:next.grossLoss+gl(pnl)-gl(t.pnl)};
        changed.push({...t,funding:funded.paid,pnl,fundingPending:false});
      }
      const order=[...new Set([...Object.keys(state.positions),...watch])];
      let completeFrames=0;const captured=[];const bucket=Math.floor(clock()/MIN);
      const frameAt=Math.floor(clock()/5000)*5000;
      const btc=stream?.symbol('BTCUSDT',clock())?.futures;const eth=stream?.symbol('ETHUSDT',clock())?.futures;
      for(const symbol of order){
        const c=f[symbol], q=fresh[symbol], p=next.positions[symbol];
        const barAt=stream?frameAt:c?.f.at;
        if(q)q.barAt=barAt;
        const live=stream?.symbol(symbol,clock()), oi=oiSampler?.quote(symbol,clock());
        const features=!stream&&c&&q&&f.BTCUSDT&&f.ETHUSDT ? {
          compression:c.f.compression,oiChange:c.oi,spot:c.s.flow,spotPrevious:c.s.previous,
          futures:c.f.flow,futuresPrevious:c.f.previous,rvol:c.f.rvol,atr:c.f.atr,
          high:c.f.high,low:c.f.low,close:c.f.close,book:q.book,strength:c.f.ret-(f.BTCUSDT.f.ret+f.ETHUSDT.f.ret)/2,
          returnBtc:f.BTCUSDT.f.ret,returnEth:f.ETHUSDT.f.ret,funding:c.rate,
        }:null;
        const ls=live?.spot, lf=live?.futures;
        const liveFeatures=stream&&live?.quote&&c&&ls&&lf&&live.mark&&oi&&btc&&eth?{
          at:frameAt,barAt,price:lf.price,high:c.f.high,low:c.f.low,atr:c.f.atr,
          oi:oi.change,oiAcceleration:oi.accel,spot:ls.imbalance,previousSpot:ls.previous,
          futures:lf.imbalance,previousFutures:lf.previous,rvol:c.f.rvol,compression:c.f.compression,
          bidDepletion:live.quote.bidDepletion,askDepletion:live.quote.askDepletion,
          strength:lf.ret-(btc.ret+eth.ret)/2,ret:lf.ret,btc:btc.ret,eth:eth.ret,funding:live.mark.funding,
          buyLiq:live.buyLiq,sellLiq:live.sellLiq
        }:null;
        if(features||liveFeatures)completeFrames++;
        if(stream&&!shortOnly&&!online&&liveFeatures&&bucket!==lastRecorded){
          const row=observedRow(symbol,live.quote,liveFeatures,clock());
          if(row)captured.push(row);
        }
        if(brain&&liveFeatures&&q&&enabled)brainChanged=observeBrain(brain,symbol,liveFeatures,q,clock())||brainChanged;
        const signal=online?brainDecision(brain,liveFeatures,q,barAt,p,{ensemble:process.env.EPDE_AI_ENSEMBLE!=='0'}):stream?{...model.examine(symbol,liveFeatures),barAt,flow:ls&&lf?{spot:ls.imbalance,futures:lf.imbalance}:null}:
          {...choosePressure(features),barAt,flow:c?{spot:c.s.flow,futures:c.f.flow}:null};
        if(p&&stream)signal.lifecycle=positionLifecycle(p.side,liveFeatures);
        // Basic EPDE only: confirm BTC's adverse 60-second move continuously
        // before closing an existing altcoin position. Never auto-flip.
        if(p&&stream&&!shortOnly&&!online&&symbol!=='BTCUSDT'){
          signal.btcReversal=btcGuard.observe(symbol,p.side,p.openedAt,btc,f.BTCUSDT?.f.atr,clock(),
            {price:lf?.price,atr:c?.f?.atr,ret:lf?.ret,spot:ls?.imbalance,futures:lf?.imbalance});
          if(btcV2Enabled)signal.protectProfit=true;
        }
        if(p && validQuote(q,clock())) {
          const px=(p.side>0?q.bid:q.ask)*(1-p.side*SETTINGS.slip);
          // Funding does not gate protective exits. If settlement cannot be read,
          // mark the close provisional and reconcile later, without inventing a rate.
          if(p.side*(px-p.stop)<=0||signal.btcReversal?.confirmed||clock()-p.openedAt>=4*60*MIN||signal.side===-p.side||signal.learnedExit||
             (p.side*(px-p.entry)/p.risk>=.35&&p.side*signal.flow?.spot<-.08&&p.side*signal.flow?.futures<-.10)) {
            q.settlements=await funding(symbol,p.fundingCursor,clock()).catch(()=>null);
          }
        }
        const context=marketContext(liveFeatures,signal);
        const learning=adaptive?learnDecision(learningHistory,context,clock()):null;
        if(!p&&signal.phase==='TRIGGERED'&&context){signal.learningContext=context;if(learning)signal.riskScale=(signal.riskScale??1)*learning.riskMultiplier;}
        const mayEnter=entryAllowed&&!changed.some(x=>x.fundingPending)&&(!shortOnly||signal.side<0);
        const result=stepLedger(next,symbol,q,p||mayEnter?signal:null,clock(),SETTINGS);
        next=result.state;
        if(!p&&result.reason==='PAPER_OPEN'&&next.positions[symbol]&&!shortOnly&&!online)
          shadowOpened.push(next.positions[symbol]);
        if(result.closed)changed.push(result.closed);
        if(!next.positions[symbol])btcGuard.reset(symbol);
        decisions[symbol]={phase:signal.phase,direction:signal.side>0?'LONG':signal.side<0?'SHORT':null,
          score:signal.score,signalReason:signal.reason,action:!p&&shortOnly&&signal.side>0?'SHORT_ONLY_ACCOUNT':!p&&!mayEnter&&signal.side?'WAIT_FOR_DATA_OR_FUNDING':result.reason,
          projections:signal.projections??null,ready:signal.ready??null,expert:signal.expert??null,expertWeights:signal.expertWeights??null,regimeAffinity:signal.regimeAffinity??null,reference:signal.reference??null,learning,learningContext:context,lifecycle:signal.lifecycle??null,btcReversal:signal.btcReversal??null,barAt:barAt??null,longScore:signal.longScore??null,shortScore:signal.shortScore??null,kind:signal.kind??null,samples:signal.samples??null,
          spot:ls?.imbalance??c?.s?.flow??null,futures:lf?.imbalance??c?.f?.flow??null,oiAcceleration:oi?.accel??c?.oi??null,
          rvol:c?.f.rvol??null,book:q?.book??null};
      }
      pending=waiting.length-changed.filter(x=>!x.fundingPending&&waiting.some(w=>w.symbol===x.symbol&&w.openedAt===x.openedAt)).length+
        changed.filter(x=>x.fundingPending).length;
      const eq=markEquity(next,fresh,clock());
      if(eq!==null&&!pending){
        const peak=Math.max(next.peakEquity,eq), maxDrawdown=Math.max(next.maxDrawdown,peak-eq);
        if(peak!==next.peakEquity||maxDrawdown!==next.maxDrawdown)next={...next,peakEquity:peak,maxDrawdown};
      }
      if(brainChanged)next={...next,brain};
      if(next!==state) {await store.save(next,changed);state=next;if(changed.some(t=>!t.fundingPending))await refreshLearning();}
      if(shadow&&!shortOnly&&!online){
        try{await shadow.tick({now:clock(),entries:shadowOpened,baseClosed:changed,quotes:fresh,stream});}
        catch(e){console.error('[EPDE SIGMA SHADOW]',e.message);}
      }
      if(captured.length&&store.observe){
        try{await store.observe(bucket,captured);lastRecorded=bucket;}
        catch(e){console.error('[EPDE] Research snapshot not stored:',e.message);}
      }
      lastCheck=clock();
      if(completeFrames){lastSuccess=lastCheck;error=null;}
      else if(enabled)error=signals.find(x=>x.status==='rejected')?.reason?.message ??
        pulled.find(x=>x.status==='rejected')?.reason?.message??'WAITING_FOR_COMPLETE_BINANCE_FRAMES';
    } catch(e){lastCheck=clock();error=e.message;} finally{working=false;}
  }
  function status(){
    const now=clock();
    const lifecycles=Object.fromEntries(Object.entries(state?.positions??{}).map(([symbol,p])=>{
      const flow=decisions[symbol];return [symbol,flow?.lifecycle??(!Number.isFinite(flow?.spot)||!Number.isFinite(flow?.futures)?'DATA_UNAVAILABLE':p.side*flow.spot<0&&p.side*flow.futures<0?'EXHAUSTION':'EXTENDING')];
    }));
    return {engine:online?'ADAPTIVE_AI':shortOnly?'EPDE_SHORT':'EPDE',version:stream?2:1,feed:stream?'STREAM_AND_REST':'REST',streams:stream?.status()??null,mode:'PAPER_ONLY',venue:'BINANCE_USDM_AND_SPOT_PUBLIC',
      phase:!state?'STORAGE_UNAVAILABLE':error||!lastSuccess||now-lastSuccess>90_000?'WAITING':'SCANNING',
      onlineLearning:online?brainSummary(state?.brain??newBrain()):null,learning:{enabled:adaptive,settledSamples:learningHistory.filter(t=>t.learningContext&&t.fundingPending===false).length,policy:'CHRONOLOGICAL_DEFENSIVE_RISK_V1'},error,lastCheck,lastSuccess,watch,activeSymbols:watch.filter(x=>active.has(x)),freshQuotes:watch.filter(x=>validQuote(quotes[x],now)),decisions,
      startingBalance:1000,realizedBalance:state?.cash??null,netPnl:state?state.cash-1000:null,
      equityBeforeUnsettledFunding:state?markEquity(state,quotes,now):null,fundingPending:pending,
      closed:state?.trades??0,wins:state?.wins??0,profitFactor:state?.grossLoss?state.grossProfit/state.grossLoss:null,
      approximateMaxDrawdown:state?.maxDrawdown??null,
      positions:Object.values(state?.positions??{}).map(p=>({...p,lifecycle:lifecycles[p.symbol]})),feeAssumption:SETTINGS.fee,slippageAssumption:SETTINGS.slip,
      startedAt:state?.startedAt??null,leverage:10,maxOpen:10};
  }
  return {coverage:()=>store.coverage?.(),async init(){state=await store.init(clock());pending=(await store.pending()).length;await refreshLearning();},tick,status,recent:page=>store.recent(page)};
}
function markEquity(s,quotes,now){
  const positions=Object.values(s.positions);
  if(positions.some(p=>!validQuote(quotes[p.symbol],now))) return null;
  return s.cash+sum(positions.map(p=>{
    const q=quotes[p.symbol], px=(p.side>0?q.bid:q.ask)*(1-p.side*SETTINGS.slip);
    return (p.side*(px-p.entry)-(px+p.entry)*SETTINGS.fee)*p.qty-(p.fundingPaid??0);
  }));
}
