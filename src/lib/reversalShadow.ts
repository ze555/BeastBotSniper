// Forward-only research. This module cannot open, close or mutate orders.
export type ReversalBar={openTime:number;closeTime:number;open:number;high:number;low:number;close:number;quoteVolume:number;takerBuyQuote:number};
const MIN=60_000;
const delta=(b:ReversalBar)=>2*b.takerBuyQuote-b.quoteVolume;
function fresh(a:ReversalBar[],now:number,n:number){
  const b=a.slice(-n);
  return b.length===n && b.every((x,i)=>[x.openTime,x.closeTime,x.open,x.high,x.low,x.close,x.quoteVolume,x.takerBuyQuote].every(Number.isFinite)&&
    x.openTime>=0&&[x.open,x.high,x.low,x.close].every(p=>p>0)&&x.high>=Math.max(x.open,x.close)&&x.low<=Math.min(x.open,x.close)&&x.high>=x.low&&
    x.closeTime-x.openTime===MIN-1&&x.closeTime<now&&(i===0||x.openTime-b[i-1].openTime===MIN)&&
    x.quoteVolume>0&&x.takerBuyQuote>=0&&x.takerBuyQuote<=x.quoteVolume)&&now-b[n-1].closeTime<=90_000;
}
export function readShortReversal(perp:ReversalBar[],spot:ReversalBar[],now:number){
  const barTime=perp.at(-1)?.closeTime??null;
  const out=(stage:string,reason:string,level:number|null=null)=>({stage,reason,level,barTime,spotTime:spot.at(-1)?.closeTime??null});
  if(!fresh(perp,now,14))return out("UNKNOWN","PERP_BARS_MISSING_OR_STALE");
  const b=perp.slice(-14),last=b[13];
  const pivotLow=(i:number)=>b[i].low<b[i-1].low&&b[i].low<b[i+1].low;
  const pivotHigh=(i:number)=>b[i].high>b[i-1].high&&b[i].high>b[i+1].high;
  const lows=b.map((_,i)=>i).filter(i=>i>0&&i<12&&pivotLow(i));
  const higher=lows.at(-1),lower=lows.at(-2);
  if(higher!==undefined&&lower!==undefined&&b[higher].low>b[lower].low&&b.slice(higher+1).every(x=>x.low>b[lower].low)){
    const mids=b.map((_,i)=>i).filter(i=>i>lower&&i<higher&&pivotHigh(i));
    if(mids.length){
      const level=Math.max(...mids.map(i=>b[i].high));
      const k=b.findIndex((x,i)=>i>higher&&x.close>level);
      if(k>=0&&k<13&&b.slice(k).every(x=>x.close>level)&&last.low<=level*1.001){
        if(!fresh(spot,now,3)||spot.at(-1)?.closeTime!==barTime)return out("UNKNOWN","MATCHED_SPOT_BARS_MISSING_OR_STALE",level);
        if(spot.slice(-3).reduce((sum,x)=>sum+delta(x),0)>0)return out("CONFIRMED","HIGHER_LOW_BREAK_RETEST_AND_EXECUTED_SPOT_BUYING",level);
        return out("WATCH","BREAK_RETEST_WITHOUT_SPOT_BUYING",level);
      }
      if(k===13)return out("WATCH","BREAK_WITHOUT_CLOSED_RETEST",level);
    }
  }
  const recent=b.slice(-3), prior=b.slice(-8,-3);
  const notMakingLow=Math.min(...recent.map(x=>x.low))>=Math.min(...prior.map(x=>x.low));
  const sellBars=recent.filter(x=>delta(x)<0).length;
  if(notMakingLow&&sellBars>=2&&recent.reduce((sum,x)=>sum+delta(x),0)<0)return out("WATCH","SELLING_WITHOUT_A_NEW_LOW");
  return out("WAIT","PATTERN_NOT_PRESENT");
}
export function shortShadowNet(entry:number,quantity:number,ask:number,fee:number,slippage:number){
  const execution=ask*(1+slippage);
  return {execution,net:(entry-execution)*quantity-(entry+execution)*quantity*fee};
}
