/** Experimental PAPER-only short engine. No mutation of legacy LONG predicates. */
import type {StrongFlowBar} from "./strongFlowStrategy.js";
import type {FlowSignal} from "./flowDivergence.js";
export const HYBRID_SHORT_REVISION="BEAST_HYBRID_SHORT_15M_V1_PAPER";
export const QUARTER=900_000, HYBRID_VALID_MS=300_000;
export const closedQuarter=(now:number)=>Math.floor(now/QUARTER)*QUARTER-1;
export type ShortMode="TREND"|"PULLBACK";
export type ShortSignal=FlowSignal&{hybridMode:ShortMode;btc4h:number;btc24h:number;cooldownMs:number};
function metrics(rows:StrongFlowBar[],end:number){
  if(rows.length<97||rows.at(-1)?.closeTime!==end)return null;
  if(!rows.every((b,i)=>[b.openTime,b.closeTime,b.open,b.high,b.low,b.close,b.quoteVolume,b.takerBuyQuote].every(Number.isFinite)&&b.openTime%QUARTER===0&&b.closeTime===b.openTime+QUARTER-1&&b.low>0&&b.open>0&&b.close>0&&b.high>=Math.max(b.open,b.close)&&b.low<=Math.min(b.open,b.close)&&b.quoteVolume>=0&&b.takerBuyQuote>=0&&b.takerBuyQuote<=b.quoteVolume&&(!i||b.openTime-rows[i-1].openTime===QUARTER)))return null;
  const b=rows.at(-1)!,p=rows.at(-2)!;
  let ema=rows[0].close;
  for(const x of rows.slice(1))ema+=(2/25)*(x.close-ema);
  let atr=0;
  for(let i=rows.length-14;i<rows.length;i++){const x=rows[i],prev=rows[i-1].close;atr+=Math.max(x.high-x.low,Math.abs(x.high-prev),Math.abs(x.low-prev));}
  atr/=14;
  const avg=rows.slice(-21,-1).reduce((n,x)=>n+x.quoteVolume,0)/20;
  if(!(atr>0&&avg>0&&b.quoteVolume>0&&b.high>b.low))return null;
  return {b,p,ema,atr,rv:b.quoteVolume/avg,r4:b.close/rows.at(-17)!.close-1,r24:b.close/rows.at(-97)!.close-1,loc:(b.close-b.low)/(b.high-b.low)};
}
export function classifyShortMarket(rows:StrongFlowBar[],end:number){
  const m=metrics(rows,end);
  if(!m)return {mode:null,reason:"SHORT_BTC_DATA_UNAVAILABLE",btc4h:null,btc24h:null} as const;
  // Avoid 24h range (absolute return <=1%) and bullish regimes; require actual 4h decline.
  if(!(m.r24<-.01&&m.r4<-.01&&m.b.close<m.ema))return {mode:null,reason:Math.abs(m.r24)<=.01?"SHORT_RANGE_BLOCK":"SHORT_BEAR_NOT_CONFIRMED",btc4h:m.r4,btc24h:m.r24} as const;
  // 3% four-hour BTC decline is an explicit experimental routing threshold.
  const mode:ShortMode=m.r4<=-.03?"TREND":"PULLBACK";
  return {mode,reason:"SHORT_"+mode,btc4h:m.r4,btc24h:m.r24};
}
export function evaluateHybridShort(rows:StrongFlowBar[],btc:StrongFlowBar[],now:number):ShortSignal|null{
  const end=closedQuarter(now);
  if(now-end>HYBRID_VALID_MS)return null;
  const market=classifyShortMarket(btc,end),m=metrics(rows,end);
  if(!market.mode||!m||!(m.b.close<m.ema&&m.r4<0))return null;
  const {b,p,ema,atr,rv,loc}=m;
  const trend=b.close<Math.min(...rows.slice(-9,-1).map(z=>z.low))&&rv>=1.2&&loc<.4&&b.high-b.low<=3*atr;
  const pullback=(p.close>rows.at(-4)!.close||rows.at(-3)!.close>rows.at(-5)!.close)&&b.close<p.low&&b.close<b.open&&loc<.5&&rv>=.9&&ema-b.close<3*atr;
  if(!(market.mode==="TREND"?trend:pullback))return null;
  const flow=(n:number)=>{const a=rows.slice(-n),q=a.reduce((s,x)=>s+x.quoteVolume,0);return q>0?2*a.reduce((s,x)=>s+x.takerBuyQuote,0)/q-1:NaN;};
  const delta=2*b.takerBuyQuote/b.quoteVolume-1;
  return {side:"SHORT",signalOpenTime:b.openTime,signalCloseTime:b.closeTime,signalClose:b.close,atr14:atr,rvol:rv,delta,flow5:NaN,flow15:flow(1),trend15:b.close/p.close-1,trend60:b.close/rows.at(-5)!.close-1,regime:"TREND_DOWN",setupType:market.mode==="TREND"?"VOLATILITY_BREAKOUT":"TREND_PULLBACK",phase:market.mode==="TREND"?"COLLAPSE_DOWN":"TREND_DOWN_CONTINUATION",stopAtr:3,targetR:4,maxHoldMs:12*3600000,flowRank:NaN,flow3h:flow(12),ema12:NaN,relativeVolume:rv,hybridMode:market.mode,btc4h:market.btc4h,btc24h:market.btc24h,cooldownMs:2*3600000,evidence:{closeQuality:1-loc,flow3:flow(12),flow5:NaN,flow15:flow(1),trend15:b.close/p.close-1,trend60:b.close/rows.at(-5)!.close-1,rvol:rv,priorImpulsePct:m.r4,reason:"HYBRID_SHORT_"+market.mode}};
}
export function hybridTrailStop(entry:number,dist:number,close:number,stop:number){
  if(![entry,dist,close,stop].every(Number.isFinite)||!(entry>0&&dist>0&&close>0&&stop>0))return stop;
  const gain=(entry-close)/dist;
  let next=stop;
  if(gain>=1.5)next=Math.min(next,entry-.25*dist);
  if(gain>=2.5)next=Math.min(next,close+1.25*dist);
  return next>0?next:stop;
}
