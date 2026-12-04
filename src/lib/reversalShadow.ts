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
type Side="LONG"|"SHORT";
export function readReversal(side:Side,perp:ReversalBar[],spot:ReversalBar[],now:number){
  const short=side==="SHORT";
  // Express the target move in a common coordinate. Real quote volumes remain untouched.
  const hi=(x:ReversalBar)=>short?x.high:-x.low;
  const lo=(x:ReversalBar)=>short?x.low:-x.high;
  const close=(x:ReversalBar)=>short?x.close:-x.close;
  const signedDelta=(x:ReversalBar)=>short?delta(x):-delta(x);
  const barTime=perp.at(-1)?.closeTime??null;
  const out=(stage:string,reason:string,level:number|null=null)=>({stage,reason,level:level===null?null:short?level:-level,barTime,spotTime:spot.at(-1)?.closeTime??null});
  if(!fresh(perp,now,14))return out("UNKNOWN","PERP_BARS_MISSING_OR_STALE");
  const b=perp.slice(-14),last=b[13];
  const pivotLow=(i:number)=>lo(b[i])<lo(b[i-1])&&lo(b[i])<lo(b[i+1]);
  const pivotHigh=(i:number)=>hi(b[i])>hi(b[i-1])&&hi(b[i])>hi(b[i+1]);
  const lows=b.map((_,i)=>i).filter(i=>i>0&&i<12&&pivotLow(i));
  const higher=lows.at(-1),lower=lows.at(-2);
  if(higher!==undefined&&lower!==undefined&&lo(b[higher])>lo(b[lower])&&b.slice(higher+1).every(x=>lo(x)>lo(b[lower]))){
    const mids=b.map((_,i)=>i).filter(i=>i>lower&&i<higher&&pivotHigh(i));
    if(mids.length){
      const level=Math.max(...mids.map(i=>hi(b[i])));
      const k=b.findIndex((x,i)=>i>higher&&close(x)>level);
      if(k>=0&&k<13&&b.slice(k).every(x=>close(x)>level)&&lo(last)<=level+Math.abs(level)*0.001){
        if(!fresh(spot,now,3)||spot.at(-1)?.closeTime!==barTime)return out("UNKNOWN","MATCHED_SPOT_BARS_MISSING_OR_STALE",level);
        if(spot.slice(-3).reduce((sum,x)=>sum+signedDelta(x),0)>0)return out("CONFIRMED",short?"HIGHER_LOW_BREAK_RETEST_AND_EXECUTED_SPOT_BUYING":"LOWER_HIGH_BREAK_RETEST_AND_EXECUTED_SPOT_SELLING",level);
        return out("WATCH",short?"BREAK_RETEST_WITHOUT_SPOT_BUYING":"BREAK_RETEST_WITHOUT_SPOT_SELLING",level);
      }
      if(k===13)return out("WATCH","BREAK_WITHOUT_CLOSED_RETEST",level);
    }
  }
  const recent=b.slice(-3), prior=b.slice(-8,-3);
  const notMakingLow=Math.min(...recent.map(lo))>=Math.min(...prior.map(lo));
  const sellBars=recent.filter(x=>signedDelta(x)<0).length;
  if(notMakingLow&&sellBars>=2&&recent.reduce((sum,x)=>sum+signedDelta(x),0)<0)return out("WATCH",short?"SELLING_WITHOUT_A_NEW_LOW":"BUYING_WITHOUT_A_NEW_HIGH");
  return out("WAIT","PATTERN_NOT_PRESENT");
}
export function readShortReversal(perp:ReversalBar[],spot:ReversalBar[],now:number){
  return readReversal("SHORT",perp,spot,now);
}
export function trialNet(side:Side,entry:number,quantity:number,quote:number,fee:number,slippage:number){
  const sign=side==="LONG"?1:-1;
  const execution=quote*(1-sign*slippage);
  return {execution,net:sign*(execution-entry)*quantity-(entry+execution)*quantity*fee};
}
export function shortShadowNet(entry:number,quantity:number,ask:number,fee:number,slippage:number){
  const execution=ask*(1+slippage);
  return {execution,net:(entry-execution)*quantity-(entry+execution)*quantity*fee};
}
