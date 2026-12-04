import {FLOW_VALID_MS,flowCostGate,flowExitPlan,FLOW_REVISION,type FlowSignal} from "./flowDivergence.js";
import {markTrade,validQuote,type Quote} from "./tradingIntegrity.js";

export type SpotObservation={allow:boolean|null;reason:string};
export type AdvisoryTrade={
  symbol:string; strategyRevision:string; direction:"LONG"|"SHORT"; entrySignalTime:number; entryTime:string;
  entry:number;sl:number;initialSlDist:number;targetR:number;maxHoldMs:number;pos:number;initialPos:number;
  pnl:number;currentPrice:number;entryFeeRate:number;entrySlippageRate:number;spot:SpotObservation;
  lastQuoteTime?:number;lastFlowCheckAt?:number;lastMarketDecisionAt?:number;exitTime?:string;exitReason?:string;finalPnl?:number;totalFees?:number;
};
type Bounds={fee:number;slip:number;maxOpen:number;dailyCapFraction:number;riskFraction:number;haltProfit:number|null;haltLoss:number|null};
const day=(now:number)=>new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Tripoli"}).format(now);
const asset=(symbol:string)=>symbol.replace(/(?:USDT|USDC)$/,"");
const limits=500;
export function newAdvisoryBook(startingBalance:number,now=Date.now()){
  return {mode:"PAPER_ONLY" as const,startedAt:new Date(now).toISOString(),startingBalance,balance:startingBalance,
    timeDay:day(now),dailyPnL:0,realizedNet:0,totalFees:0,countClosed:0,totalOpened:0,
    open:[] as AdvisoryTrade[],closed:[] as AdvisoryTrade[],lastHour:0,seen:[] as string[],
    rejections:{} as Record<string,number>};
}
export type AdvisoryBook=ReturnType<typeof newAdvisoryBook>;
export function advisoryAcceptSignal(b:AdvisoryBook,symbol:string,signal:FlowSignal,now=Date.now()){
  if(!(signal.signalCloseTime<now&&now-signal.signalCloseTime<=FLOW_VALID_MS))return false;
  if(b.lastHour!==signal.signalCloseTime){b.lastHour=signal.signalCloseTime;b.seen=[];}
  if(b.seen.includes(symbol))return false;
  b.seen.push(symbol);return true;
}
export function advisoryReject(b:AdvisoryBook,reason:string){b.rejections[reason]=(b.rejections[reason]??0)+1;}
export function advisoryEnter(b:AdvisoryBook,symbol:string,signal:FlowSignal,quote:Quote,spot:SpotObservation,c:Bounds,now=Date.now()){
  const fail=(reason:string)=>{advisoryReject(b,reason);return null;};
  if(!(signal.signalCloseTime<now&&now-signal.signalCloseTime<=FLOW_VALID_MS))return fail("SIGNAL_EXPIRED");
  if(!validQuote(quote,now)||now-quote.time>3000)return fail("QUOTE_STALE_OR_INVALID");
  if(b.open.some(t=>asset(t.symbol)===asset(symbol)))return fail("UNDERLYING_ALREADY_OPEN");
  if(b.open.length>=c.maxOpen)return fail("MAX_CONCURRENT");
  if(b.timeDay!==day(now)){b.timeDay=day(now);b.dailyPnL=0;}
  const unrealized=b.open.reduce((a,t)=>a+t.pnl,0);
  const dailyCap=b.startingBalance*c.dailyCapFraction;
  if(b.dailyPnL+unrealized<=-dailyCap)return fail("DAILY_LOSS_LIMIT");
  if(c.haltProfit!==null&&b.realizedNet+unrealized>=c.haltProfit)return fail("ACCOUNT_PROFIT_HALT");
  if(c.haltLoss!==null&&b.realizedNet+unrealized<=-c.haltLoss)return fail("ACCOUNT_LOSS_HALT");
  const openRisk=b.open.reduce((a,t)=>a+Math.max(0,(t.direction==="LONG"?t.entry-t.sl:t.sl-t.entry)*t.pos)+t.entry*t.pos*2*(c.fee+c.slip),0);
  const dollars=Math.min(b.balance*c.riskFraction,Math.max(0,dailyCap+Math.min(0,b.dailyPnL)-openRisk));
  if(dollars<b.startingBalance*.003)return fail("INSUFFICIENT_RISK_BUDGET");
  const s=signal.side==="LONG"?1:-1,raw=s===1?quote.ask:quote.bid,dist=signal.atr14*signal.stopAtr;
  const spread=(quote.ask-quote.bid)/((quote.ask+quote.bid)/2);
  if(!flowCostGate(raw,dist,spread,c.fee,c.slip))return fail("FLOW_COST_OR_RISK");
  const e=raw*(1+s*c.slip),{stop,target,targetR}=flowExitPlan(e,dist,signal.side);
  const pos=Math.min(dollars/(dist+e*2*(c.fee+c.slip)),b.balance*1.5/e);
  if(!(stop>0&&target>0&&pos>0&&Number.isFinite(pos)))return fail("INVALID_POSITION");
  const t:AdvisoryTrade={symbol,strategyRevision:FLOW_REVISION,direction:signal.side,entrySignalTime:signal.signalCloseTime,entryTime:new Date(now).toISOString(),
    entry:e,sl:stop,initialSlDist:dist,targetR,maxHoldMs:signal.maxHoldMs,pos,initialPos:pos,currentPrice:e,pnl:0,
    entryFeeRate:c.fee,entrySlippageRate:c.slip,spot:{...spot}};
  b.open.push(t);b.totalOpened++;return t;
}
export function advisoryClose(b:AdvisoryBook,t:AdvisoryTrade,reason:string,now=Date.now()){
  const index=b.open.indexOf(t);if(index<0||t.exitTime||!(t.currentPrice>0))return false;
  const s=t.direction==="LONG"?1:-1;
  const exit=t.currentPrice*(1-s*t.entrySlippageRate);
  const fees=(t.entry+exit)*t.pos*t.entryFeeRate;
  const net=s*(exit-t.entry)*t.pos-fees;
  t.exitTime=new Date(now).toISOString();t.exitReason=reason;t.finalPnl=net;t.pnl=net;t.totalFees=fees;t.pos=0;
  if(b.timeDay!==day(now)){b.timeDay=day(now);b.dailyPnL=0;}
  b.balance+=net;b.dailyPnL+=net;b.realizedNet+=net;b.totalFees+=fees;b.countClosed++;
  b.open.splice(index,1);b.closed.unshift(t);if(b.closed.length>limits)b.closed.length=limits;return true;
}
export function advisoryProtect(b:AdvisoryBook,t:AdvisoryTrade,q:Quote,now=Date.now()){
  if(!validQuote(q,now)||!b.open.includes(t)||q.time<(t.lastQuoteTime??0))return;
  t.lastQuoteTime=q.time;
  const s=t.direction==="LONG"?1:-1,p=s===1?q.bid:q.ask;
  if(markTrade(t,p,t.entryFeeRate,t.entrySlippageRate)){advisoryClose(b,t,"ADAPTIVE Stop Loss",now);return;}
  if(s*(p-t.entry)>=t.targetR*t.initialSlDist){advisoryClose(b,t,"ADAPTIVE Regime Target",now);return;}
  if(now-Date.parse(t.entryTime)>=t.maxHoldMs)advisoryClose(b,t,"ADAPTIVE Time Exit",now);
}
