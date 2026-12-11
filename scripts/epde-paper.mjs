// Independent simulation only. No credentials, account endpoints, or order routing.
const MIN = 60_000;
const LEVERAGE = 10, MAX_OPEN = 10, START = 1000;
const mean = xs => xs.reduce((a,b)=>a+b,0)/xs.length;
const median = xs => [...xs].sort((a,b)=>a-b)[Math.floor(xs.length/2)];
const total = xs => xs.reduce((a,b)=>a+b,0);
const finite = (...ns) => ns.every(Number.isFinite);
const clamp = (n,a,b) => Math.max(a,Math.min(b,n));

export function candleFrame(raw, now) {
  if (!Array.isArray(raw)) return null;
  const end = Math.floor(now/MIN)*MIN;
  const rows=raw.filter(x=>Array.isArray(x)&&Number(x[6])<end).map(x=>x.slice(0,11).map(Number)).slice(-30);
  if(rows.length!==30 || rows.at(-1)[6]+1!==end || rows.some((r,i)=>
    !finite(...r)||r.length<11||r[0]+MIN-1!==r[6]||(i>0&&r[0]-rows[i-1][0]!==MIN)||
    !(r[3]>0&&r[2]>=Math.max(r[1],r[4])&&r[3]<=Math.min(r[1],r[4])&&r[7]>0&&r[10]>=0&&r[10]<=r[7]))) return null;
  const last=rows.at(-1), prior=rows.slice(0,-1);
  const ranges=rows.slice(1).map((r,i)=>Math.max(r[2]-r[3],Math.abs(r[2]-rows[i][4]),Math.abs(r[3]-rows[i][4])));
  const historic=median(ranges.slice(0,-6));
  if (!(historic>0)) return null;
  // (Taker buy quote minus taker sell quote) / executed quote turnover.
  const imbalance=rs=>total(rs.map(r=>2*r[10]-r[7]))/total(rs.map(r=>r[7]));
  return {at:end,close:last[4],flow:imbalance(rows.slice(-2)),previous:imbalance(rows.slice(-4,-2)),
    compression:median(ranges.slice(-6,-1))/historic,atr:mean(ranges.slice(-20)),
    rvol:last[7]/median(prior.slice(-20).map(r=>r[7])),
    high:Math.max(...prior.slice(-5).map(r=>r[2])),low:Math.min(...prior.slice(-5).map(r=>r[3])),
    ret:last[4]/rows.at(-6)[4]-1};
}

export function choosePressure(f) {
  const empty=(phase,reason,score=0)=>({phase,side:0,reason,score});
  if(!f||!finite(f.oiChange,f.compression,f.atr,f.rvol,f.spot,f.spotPrevious,f.futures,
    f.futuresPrevious,f.high,f.low,f.close,f.book,f.strength,f.returnBtc,f.returnEth,f.funding)||f.atr<=0)
    return empty('DATA_UNAVAILABLE','MISSING_OR_STALE_INPUT');
  const side=Math.sign(f.futures);
  if(f.compression>1.05) return empty('WATCH','NO_RECENT_COMPRESSION');
  if(f.oiChange<.0004) return empty('FORMING','OI_NOT_EXPANDING');
  if(!side||side*f.futures<.09||side*f.spot<.06) return empty('FORMING','SPOT_FUTURES_NOT_ALIGNED');
  if((side*f.returnBtc<-.004&&side*f.returnEth<-.004)||side*f.funding>.001)
    return empty('FORMING','REGIME_OR_FUNDING_CONFLICT');
  const accel=side*((f.futures-f.futuresPrevious)+(f.spot-f.spotPrevious))/2;
  const score=Math.round(40+15*clamp(side*f.futures/.25,0,1)+15*clamp(side*f.spot/.2,0,1)+
    10*clamp(accel/.2,0,1)+10*clamp((f.rvol-1)/.6,0,1)+
    5*clamp(side*f.book/.3,0,1)+5*clamp(side*f.strength/.003,0,1));
  const level=side>0?f.high:f.low;
  if(side*(f.close-level)<=0) return empty('PRESSURE','PRICE_NOT_TRIGGERED',score);
  if(f.rvol<1.1||accel<.015||side*f.book<-.3||score<64)
    return empty('PRESSURE','WEAK_PARTICIPATION',score);
  return {phase:'TRIGGERED',side,score,level,atr:f.atr,reason:'PRICE_SPOT_FUTURES_ALIGNED'};
}
export function validQuote(q,now) {
  return !!q&&finite(now,q.at,q.bid,q.ask,q.bidQty,q.askQty)&&q.bid>0&&q.ask>=q.bid&&
    q.bidQty>0&&q.askQty>0&&now-q.at<=20_000&&q.at<=now+2000;
}
export function newLedger(now) {
  return {version:1,startedAt:now,cash:START,positions:{},lastBar:{},lastExit:{},trades:0,
    wins:0,grossProfit:0,grossLoss:0,peakEquity:START,maxDrawdown:0};
}

export function settlement(p, rows, now) {
  if (!Array.isArray(rows)) return null;
  let paid=p.fundingPaid??0, cursor=p.fundingCursor??p.openedAt;
  const times=new Set();
  for(const r of rows) {
    const t=Number(r.fundingTime), rate=Number(r.fundingRate), mark=Number(r.markPrice);
    if(!finite(t,rate,mark)||mark<=0) return null;
    if(t<=cursor || t>now || times.has(t)) continue;
    paid+=p.side*p.qty*mark*rate;times.add(t);
  }
  return {paid, cursor:Math.max(cursor,...times)};
}

export function stepLedger(original,symbol,q,signal,now,{fee,slip}) {
  const answer=(reason,state=original,closed=null)=>({reason,state,closed});
  if(!validQuote(q,now)) return answer('QUOTE_UNAVAILABLE');
  const p=original.positions[symbol];
  if(p) {
    const next={...p};
    const px=(p.side>0?q.bid:q.ask)*(1-p.side*slip);
    const funding=settlement(p,q.settlements,now);
    if(funding){next.fundingPaid=funding.paid;next.fundingCursor=funding.cursor;}
    const r=p.side*(px-p.entry)/p.risk;
    next.mfeR=Math.max(p.mfeR,r);next.maeR=Math.min(p.maeR,r);
    const opposing=signal?.phase==='TRIGGERED'&&signal.side===-p.side;
    const weak=signal?.flow&&p.side*signal.flow.spot<-.08&&p.side*signal.flow.futures<-.10;
    const feeCost=(p.entry+px)*p.qty*fee;
    const pnlBeforeFunding=p.side*(px-p.entry)*p.qty-feeCost;
    const netR=(pnlBeforeFunding-(next.fundingPaid??0))/(p.qty*p.risk);
    if(signal?.protectProfit&&Number.isFinite(netR))
      next.peakNetR=Math.max(p.peakNetR??0,netR);
    const protectCrossed=p.side*(px-p.stop)<=0;
    let reason=protectCrossed?(p.stop===p.initialStop?'STOP':'TRAIL_STOP'):
      now-p.openedAt>=4*60*MIN?'TIME_LIMIT':
      signal?.btcReversal?.confirmed?'BTC_REGIME_REVERSAL':
      signal?.learnedExit?'AI_EDGE_DECAY':opposing||(weak&&signal?.barAt>p.openedAt&&r>=.35)?'FLOW_REVERSAL':null;
    // V2-only fee/funding-aware profit lock; legacy and other ledgers are unchanged.
    if(!reason&&signal?.protectProfit&&next.peakNetR>=.5&&Number.isFinite(next.peakNetR)){
      const targetR=next.peakNetR>=1?Math.max(.1,next.peakNetR-.4):.1;
      // Solve net P&L after both execution fees and accrued funding for the exit price.
      const lockPx=(p.entry*(p.side+fee)+(next.fundingPaid??0)/p.qty+
        targetR*p.risk)/(p.side-fee);
      if(Number.isFinite(lockPx)&&lockPx>0){
        if(p.side*(px-lockPx)<=0&&next.peakNetR>=1){
          reason='PROFIT_PROTECTION';
        }else if(p.side*(px-lockPx)>0){
          next.stop=p.side>0?Math.max(p.stop,lockPx):Math.min(p.stop,lockPx);
        }
      }
    }
    if(!reason&&(r>=.85||r>.45&&(weak||signal?.lifecycle==='EXHAUSTION'))) {
      const base=p.entry+p.side*(p.entry*2*fee+Math.max(0,next.fundingPaid??0)/p.qty);
      const trail=px-p.side*(signal?.lifecycle==='EXHAUSTION'?.5:.75)*p.risk;
      next.stop=p.side>0?Math.max(p.stop,base,trail):Math.min(p.stop,base,trail);
    }
    if(!reason) {
      if(JSON.stringify(p)===JSON.stringify(next)) return answer('MANAGING');
      return answer('MANAGING',{...original,positions:{...original.positions,[symbol]:next}});
    }
    const positions={...original.positions};delete positions[symbol];
    const pnl=pnlBeforeFunding-(next.fundingPaid??0);
    const closed={symbol,side:p.side,openedAt:p.openedAt,closedAt:now,entry:p.entry,exit:px,
      qty:p.qty,fees:feeCost,funding:next.fundingPaid??0,fundingPending:!funding,pnlBeforeFunding,pnl,
      mfeR:next.mfeR,maeR:next.maeR,reason,score:p.score,btcReversalEvidence:reason==='BTC_REGIME_REVERSAL'?signal?.btcReversal:null,fundingCursor:next.fundingCursor,learningContext:p.learningContext??null,initialRiskCash:p.risk*p.qty};
    return answer(reason,{...original,positions,cash:original.cash+pnl,
      lastExit:{...original.lastExit,[symbol]:now},trades:original.trades+1,
      wins:original.wins+Number(pnl>0),grossProfit:original.grossProfit+Math.max(pnl,0),
      grossLoss:original.grossLoss+Math.max(-pnl,0)},closed);
  }
  if(!signal?.side || signal.phase!=='TRIGGERED') return answer(signal?.reason??'WAITING');
  if(!finite(q.barAt,signal.atr,signal.level)||q.barAt<=0||signal.atr<=0||
    q.barAt<=Math.max(original.lastBar[symbol]??0,original.lastExit[symbol]??0)||
    now-q.barAt>80_000||now<q.barAt) return answer('STALE_OR_ALREADY_REVIEWED');
  const state={...original,lastBar:{...original.lastBar,[symbol]:q.barAt}};
  const {side}=signal;
  const positions=Object.values(state.positions);
  if(positions.length>=MAX_OPEN) return answer('POSITION_LIMIT',state);
  const mid=(q.bid+q.ask)/2;
  if((q.ask-q.bid)/mid>.0015) return answer('WIDE_SPREAD',state);
  const entry=(side>0?q.ask:q.bid)*(1+side*slip);
  if(side*(entry-signal.level)>1.2*signal.atr||side*(entry-signal.level)<-.2*signal.atr)
    return answer('CHASE_RISK',state);
  const risk=Math.max(signal.atr*1.3,entry*.0025);
  const cost=entry*(2*fee+2*slip)+(q.ask-q.bid);
  if(risk<cost*1.5||risk/entry>.025) return answer('COST_OR_VOLATILITY',state);
  const available=state.cash-total(positions.map(x=>x.margin));
  const budget=Math.min(state.cash*.005*(signal.riskScale??1),state.cash*.025-total(positions.map(x=>x.qty*(x.risk+x.entry*(2*fee+slip)))));
  const qty=Math.min(budget/(risk+cost),available*.95*LEVERAGE/entry,state.cash*.12*LEVERAGE/entry,
    (side>0?q.askQty:q.bidQty)*.2);
  if(!finite(qty)||qty<=0||qty*entry<10) return answer('CAPITAL_OR_DEPTH_LIMIT',state);
  const stop=entry-side*risk;
  const position={symbol,side,entry,qty,margin:entry*qty/LEVERAGE,openedAt:now,score:signal.score,
    risk,stop,initialStop:stop,learningContext:signal.learningContext??null,fundingPaid:0,fundingCursor:now,mfeR:0,maeR:0};
  return answer('PAPER_OPEN',{...state,positions:{...state.positions,[symbol]:position}});
}
