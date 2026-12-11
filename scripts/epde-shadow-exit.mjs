// Matched-entry shadow paper book: mirrors actual basic-EPDE entries, changes EXIT ONLY.
// Uses actual Binance USDM trade flow, bid/ask and 24h history; no fabricated observations.
import {validQuote} from './epde-paper.mjs';
const F='https://fapi.binance.com', MIN=60_000, Q=15*MIN, FEE=.0005, SLIP=.0002;
const finite=(...v)=>v.every(Number.isFinite);
const sum=a=>a.reduce((v,x)=>v+x,0);
const entryId=(s,p)=>s+':'+p.openedAt;
export function rollingModel(alt,btc,now){
  // 97 aligned, contiguous COMPLETED 15m closes -> 96 returns -> 24h.
  const align=a=>new Map(a.map(x=>[x.at,x.close]));
  const a=align(alt??[]),b=align(btc??[]);
  const ks=[...a.keys()].filter(t=>b.has(t)&&t<=now).sort((x,y)=>x-y).slice(-97);
  if(ks.length!==97||now-ks.at(-1)>20*MIN||ks.some((t,i)=>i&&t-ks[i-1]!==Q))return null;
  const ra=[],rb=[];
  for(let i=1;i<ks.length;i++){
    const aa=a.get(ks[i]),ap=a.get(ks[i-1]),bb=b.get(ks[i]),bp=b.get(ks[i-1]);
    if(!finite(aa,ap,bb,bp)||Math.min(aa,ap,bb,bp)<=0)return null;
    ra.push(Math.log(aa/ap));rb.push(Math.log(bb/bp));
  }
  const ma=sum(ra)/ra.length,mb=sum(rb)/rb.length;
  const av=sum(ra.map(x=>(x-ma)**2))/(ra.length-1);
  const bv=sum(rb.map(x=>(x-mb)**2))/(rb.length-1);
  const cov=sum(ra.map((x,i)=>(x-ma)*(rb[i]-mb)))/(ra.length-1);
  if(!(av>0&&bv>0))return null;
  return {sigma15:Math.sqrt(av),beta:cov/bv,at:ks.at(-1),samples:ra.length,source:'BINANCE_USDM_CLOSED_15M'};
}
export function marketDecision(p,alt,btc,model,now){
  if(!p||!model||!finite(alt?.price,btc?.price,model.sigma15,model.beta,now)||
     alt.price<=0||btc.price<=0||model.sigma15<=0)return {reason:'DATA_UNAVAILABLE'};
  // For shorts the favorable extremum is the lowest price; for longs highest.
  const favorable=finite(p.extreme,p.btcAtExtreme,p.extremeAt)&&(p.side>0?alt.price>p.extreme:alt.price<p.extreme);
  if(favorable){p.extreme=alt.price;p.extremeAt=now;p.btcAtExtreme=btc.price;}
  if(!finite(p.extreme,p.extremeAt,p.btcAtExtreme)||p.extreme<=0||p.btcAtExtreme<=0)return {reason:'ANCHOR_UNAVAILABLE'};
  const drawdown=p.side*(p.extreme-alt.price)/p.extreme;
  const btcMove=p.side*(p.btcAtExtreme-btc.price)/p.btcAtExtreme;
  const elapsed=(now-p.extremeAt)/MIN;
  if(elapsed<1)return {reason:'MINIMUM_ONE_MINUTE_AFTER_EXTREME',drawdown,elapsed};
  const sigmaH=model.sigma15*Math.sqrt(elapsed/15);
  if(!(sigmaH>0)||drawdown<=0)return {reason:'NO_ADVERSE_DRAWDOWN',drawdown,elapsed};
  const z=drawdown/sigmaH,S=model.beta*btcMove/drawdown;
  const cumulative=alt.totals,anchor=p.flowAnchor;
  const avwap=anchor&&cumulative&&anchor.since===cumulative.since&&
    finite(anchor.qty,anchor.notional,cumulative.qty,cumulative.notional)&&
    cumulative.qty>anchor.qty&&cumulative.notional>anchor.notional&&
    cumulative.at>=now-10_000?
    (cumulative.notional-anchor.notional)/(cumulative.qty-anchor.qty):null;
  return {reason:'OBSERVED',z,S,drawdown,btcMove,sigmaH,elapsed,beta:model.beta,sigma15:model.sigma15,
    avwap,volumeSinceEntry:cumulative&&anchor?cumulative.qty-anchor.qty:null,
    vwapOpposing:Number.isFinite(avwap)&&(p.side>0?alt.price<avwap:alt.price>avwap)};
}
export function chooseExit(p,metrics,netPricePnl,now,quote){
  if(!validQuote(quote,now))return {reason:'QUOTE_UNAVAILABLE',fraction:0};
  const px=(p.side>0?quote.bid:quote.ask)*(1-p.side*SLIP);
  if(p.side*(px-p.stop)<=0)return {reason:'SHADOW_HARD_STOP',fraction:1};
  if(now-p.openedAt>=4*60*MIN)return {reason:'SHADOW_TIME_LIMIT',fraction:1};
  if(!metrics||metrics.reason!=='OBSERVED')return {reason:metrics?.reason??'DATA_UNAVAILABLE',fraction:0};
  if(metrics.z>=2)return {reason:'SIGMA_EMERGENCY_EXIT',fraction:1};
  // Partial protection only after net profit including modeled round-trip fees/slippage.
  const net=netPricePnl??p.side*(px-p.entry)*p.remainingQty-(p.entry+px)*p.remainingQty*FEE;
  if(metrics.z>=1.2&&metrics.S>=.6&&metrics.vwapOpposing)
    return {reason:'SYSTEMIC_AVWAP_EXIT',fraction:1};
  if(!(net>0))return {reason:'NO_NET_PROFIT_FOR_PARTIAL',fraction:0};
  if(metrics.z>=1.2&&metrics.S<.3&&!p.halfTaken)return {reason:'IDIOSYNCRATIC_HALF',fraction:.5};
  if(metrics.z>=.6&&metrics.z<1.2&&metrics.S>=.6&&!p.thirdTaken)return {reason:'SYSTEMIC_PROTECT_THIRD',fraction:1/3};
  return {reason:'HOLD',fraction:0};
}
function fillPrice(p,q){return (p.side>0?q.bid:q.ask)*(1-p.side*SLIP);}
function feeAndPnL(p,qty,px){const fees=(p.entry+px)*qty*FEE;return {fees,pre:p.side*(px-p.entry)*qty-fees};}
function remainderAt(p,at){return Math.max(0,p.initialQty-sum((p.fills??p.exitSlices??[]).filter(x=>x.at<at).map(x=>x.qty)));}
export function fundingFromActualEvents(p,rows,closedAt){
  if(!Array.isArray(rows)||rows.length>=1000)return null;
  let total=0;const seen=new Set();
  for(const x of rows){
    const t=Number(x.fundingTime),rate=Number(x.fundingRate),mark=Number(x.markPrice);
    if(!finite(t,rate,mark)||mark<=0||t>closedAt||t<p.openedAt||seen.has(t))return null;
    seen.add(t);total+=p.side*remainderAt(p,t)*mark*rate;
  }
  return total;
}
export function createShadowExit(store,{read,clock=Date.now}={}){
  let state=null,lastCheck=null,lastSuccess=null,error=null,activeStats={};
  const pendingTried=new Map(),candles=new Map(),lastModels=new Map();
  async function history(symbol,now){
    const key=Math.floor(now/Q)*Q,old=candles.get(symbol);
    if(old?.key===key)return old.data;
    const raw=await read(F,'/fapi/v1/klines',{symbol,interval:'15m',limit:101});
    if(!Array.isArray(raw))throw Error('HISTORY_NOT_ARRAY');
    const rows=raw.filter(x=>Array.isArray(x)&&Number(x[6])<now&&
      Number.isFinite(Number(x[4]))&&Number(x[4])>0).map(x=>({at:Number(x[6])+1,close:Number(x[4])}));
    if(rows.length<97)throw Error('INSUFFICIENT_24H_HISTORY');
    candles.set(symbol,{key,data:rows});return rows;
  }
  async function settle(trade,now){
    // Exchange funding marks/rates must be fetched; pending remains visibly provisional.
    const rows=await read(F,'/fapi/v1/fundingRate',{symbol:trade.symbol,startTime:trade.openedAt+1,endTime:trade.closedAt,limit:1000});
    const funding=fundingFromActualEvents(trade,rows,trade.closedAt);
    if(funding===null)return null;
    return {...trade,funding,fundingPending:false,pnl:trade.pnlBeforeFunding-funding};
  }
  async function init(){state=await store.init(clock());}
  async function tick({now,entries=[],baseClosed=[],quotes={},stream}){
    if(!state)return;
    lastCheck=now;
    try{
      let next=structuredClone(state),saved=[];
      // Base source references are informative; neither base execution nor its stops are modified.
      for(const t of baseClosed){const id=entryId(t.symbol,t);next.baseResults??={};next.baseResults[id]={pnl:t.fundingPending?null:t.pnl,closedAt:t.closedAt,reason:t.reason};}
      if(next.baseResults&&Object.keys(next.baseResults).length>300){
        for(const k of Object.keys(next.baseResults).slice(0,Object.keys(next.baseResults).length-300))delete next.baseResults[k];
      }
      const btc=stream?.symbol('BTCUSDT',now)?.futures;
      // Replay exact entry price/quantity/time from committed basic EPDE ledger.
      for(const p of entries){const key=entryId(p.symbol,p);if(next.positions[key])continue;
        const f=stream?.symbol(p.symbol,now)?.futures;
        const initial={...p,initialQty:p.qty,remainingQty:p.qty,extreme:f?.price??null,extremeAt:f?.price?now:null,
          btcAtExtreme:btc?.price??null,flowAnchor:f?.totals??null,fills:[],thirdTaken:false,halfTaken:false,
          sourceEntryId:key,openedAt:p.openedAt};
        next.positions[key]=initial;
      }
      const completed=[];
      for(const [key,p] of Object.entries(next.positions)){
        const q=quotes[p.symbol];if(!validQuote(q,now))continue;
        const alt=stream?.symbol(p.symbol,now)?.futures;
        let model=null,metrics={reason:'DATA_UNAVAILABLE'};
        if(alt&&btc){
          try{const [a,b]=await Promise.all([history(p.symbol,now),history('BTCUSDT',now)]);
            model=rollingModel(a,b,now);if(model)lastModels.set(p.symbol,model);
            metrics=marketDecision(p,alt,btc,model,now);
          }catch(e){metrics={reason:'MARKET_HISTORY_UNAVAILABLE',detail:e.message};}
        }
        const px=fillPrice(p,q);
        const unrealized=p.side*(px-p.entry)*p.remainingQty-(p.entry+px)*p.remainingQty*FEE;
        const decision=chooseExit(p,metrics,unrealized,now,q);
        activeStats[key]={symbol:p.symbol,decision:decision.reason,metrics};
        if(!decision.fraction)continue;
        // One-time thirds/halves are of CURRENT remaining quantity; never repeated.
        const portion=decision.fraction===1?p.remainingQty:
          p.remainingQty*decision.fraction;
        if(!(portion>0))continue;
        const {pre,fees}=feeAndPnL(p,portion,px);
        p.fills.push({qty:portion,at:now,price:px,reason:decision.reason,pnlBeforeFunding:pre,fees});
        p.remainingQty=Math.max(0,p.remainingQty-portion);
        next.cash+=pre; // explicitly BEFORE unverified exchange funding
        if(decision.reason==='SYSTEMIC_PROTECT_THIRD'){
          p.thirdTaken=true;
          // Fee-aware stop, ignores unverified funding, never loosens old stop.
          const beExecuted=p.entry*(p.side+FEE)/(p.side-FEE);
          const breakeven=beExecuted/(1-p.side*SLIP);
          p.stop=p.side>0?Math.max(p.stop,breakeven):Math.min(p.stop,breakeven);
        }
        if(decision.reason==='IDIOSYNCRATIC_HALF')p.halfTaken=true;
        if(p.remainingQty>p.initialQty*1e-9)continue;
        const t={symbol:p.symbol,side:p.side,openedAt:p.openedAt,closedAt:now,entry:p.entry,initialQty:p.initialQty,
          exit:px,qty:p.initialQty,fees:sum(p.fills.map(x=>x.fees)),pnlBeforeFunding:sum(p.fills.map(x=>x.pnlBeforeFunding)),
          pnl:null,funding:null,fundingPending:true,reason:decision.reason,exitSlices:p.fills,
          matchedBaseEntry:key,baselinePnl:next.baseResults?.[key]?.pnl??null,baselineReason:next.baseResults?.[key]?.reason??null,
          peakToTrough:metrics,score:p.score,initialRiskCash:p.risk*p.initialQty};
        next.pendingFund??={};next.pendingFund[key]=t;
        completed.push(t);delete next.positions[key];delete activeStats[key];
      }
      // Only COMPLETE, actual exchange funding history can produce finalized performance.
      for(const [key,t] of Object.entries(next.pendingFund??{}).slice(0,4)){
        if(now-(pendingTried.get(key)??0)<60_000)continue;
        pendingTried.set(key,now);
        try{const settled=await settle(t,now);if(!settled)continue;
          next.cash-=settled.funding;
          next.wins+=Number(settled.pnl>0);next.trades++;
          next.grossProfit+=Math.max(0,settled.pnl);next.grossLoss+=Math.max(0,-settled.pnl);
          saved.push(settled);delete next.pendingFund[key];pendingTried.delete(key);
          next.shadowResults??={};next.shadowResults[key]={pnl:settled.pnl};
        }catch(e){error='FUNDING_PENDING: '+e.message;}
      }
      next.matchedIds??={};
      for(const [id,alt] of Object.entries(next.shadowResults??{})){
        const base=next.baseResults?.[id];
        if(!base||!finite(alt.pnl,base.pnl)||next.matchedIds[id])continue;
        next.matchedIds[id]=1;next.matchedCount=(next.matchedCount??0)+1;
        next.matchedShadowNet=(next.matchedShadowNet??0)+alt.pnl;
        next.matchedBaselineNet=(next.matchedBaselineNet??0)+base.pnl;
        delete next.shadowResults[id];
      }
      const open=Object.values(next.positions);
      if(open.every(p=>validQuote(quotes[p.symbol],now))&&!Object.keys(next.pendingFund??{}).length){
        const eq=next.cash+sum(open.map(p=>feeAndPnL(p,p.remainingQty,fillPrice(p,quotes[p.symbol])).pre));
        next.peakEquity=Math.max(next.peakEquity,eq);next.maxDrawdown=Math.max(next.maxDrawdown,next.peakEquity-eq);
      }
      if(JSON.stringify(next)!==JSON.stringify(state)||saved.length){
        await store.save(next,[...completed,...saved]);state=next;
      }
      for(const t of baseClosed)if(store.annotateBase)await store.annotateBase(t);
      lastSuccess=now;
      if(!Object.keys(next.pendingFund??{}).length)error=null;
    }catch(e){error=e.message;}
  }
  function status(){
    const count=Object.keys(state?.pendingFund??{}).length;
    return {engine:'EPDE_SIGMA_SHADOW',mode:'PAPER_ONLY',venue:'BINANCE_USDM_PUBLIC',phase:!state?'WAITING':error?'WAITING':'SCANNING',
      startedAt:state?.startedAt??null,lastCheck,lastSuccess,error,
      startingBalance:1000,realizedBalance:count||Object.values(state?.positions??{}).some(p=>p.fills?.length)?null:state?.cash??null,
      provisionalBalanceBeforeFunding:state?.cash??null,netPnl:count?null:(state?.cash??1000)-1000,
      equityBeforeUnsettledFunding:null,fundingPending:count,closed:(state?.trades??0)+count,wins:state?.wins??0,
      profitFactor:state?.grossLoss?state.grossProfit/state.grossLoss:null,
      approximateMaxDrawdown:state?.maxDrawdown??null,positions:Object.values(state?.positions??{}),
      activeModels:Object.fromEntries(lastModels),activeSignals:activeStats,
      matchedCount:state?.matchedCount??0,matchedShadowNet:state?.matchedShadowNet??0,
      matchedBaselineNet:state?.matchedBaselineNet??0,matchedDifference:(state?.matchedShadowNet??0)-(state?.matchedBaselineNet??0),
      watch:[],freshQuotes:[],decisions:{},feed:'STREAM_AND_REST',
      sourcePolicy:'MIRROR_BASIC_EPDE_ACTUAL_PAPER_ENTRIES',exitPolicy:'SIGMA15_BETA_BTC_AVWAP_ANCHORED',
      feeAssumption:FEE,slippageAssumption:SLIP,notes:'No fake market inputs. Only finalized funding histories enter realized PnL.'};
  }
  return {init,tick,status,recent:page=>store.recent(page)};
}
