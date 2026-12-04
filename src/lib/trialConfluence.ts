import type {ReversalBar} from "./reversalShadow.js";
export type TrialSide="LONG"|"SHORT";
const M=60_000;
// Explicit exchange-verified underlying; do not guess the underlying by trimming digits.
export function trialSpotSymbol(futuresSymbol:string){
  return futuresSymbol==="1000SHIBUSDT"?"SHIBUSDT":futuresSymbol==="1000SHIBUSDC"?"SHIBUSDC":futuresSymbol;
}
export function checkTrialConfluence(side:TrialSide, rows:ReversalBar[],now:number){
  const bars=rows.slice(-25), k=side==="LONG"?1:-1;
  const last=bars.at(-1);
  const sameBar=(b:ReversalBar,i:number)=>[b.openTime,b.closeTime,b.open,b.high,b.low,b.close,b.quoteVolume,b.takerBuyQuote].every(Number.isFinite)&&
    Math.min(b.open,b.high,b.low,b.close)>0&&b.high>=Math.max(b.open,b.close)&&b.low<=Math.min(b.open,b.close)&&
    b.quoteVolume>=0&&b.takerBuyQuote>=0&&b.takerBuyQuote<=b.quoteVolume&&b.closeTime-b.openTime===M-1&&b.closeTime<now&&
    (i===0||b.openTime-bars[i-1].openTime===M);
  if(bars.length!==25||!last||now-last.closeTime>90_000||!bars.every(sameBar)){
    return {allow:false,reason:"SPOT_STALE_OR_INCOMPLETE",grade:"UNKNOWN",asOf:last?.closeTime??null,level:null,cvdQuote:null,rvol:null,checks:null};
  }
  const history=bars.slice(0,20), recent=bars.slice(20);
  const top=(b:ReversalBar)=>k===1?b.high:-b.low;
  const low=(b:ReversalBar)=>k===1?b.low:-b.high;
  const close=(b:ReversalBar)=>k*b.close;
  const level=Math.max(...history.map(top));
  const typicalRange=history.reduce((s,b)=>s+b.high-b.low,0)/20;
  const vols=history.map(b=>b.quoteVolume).sort((a,b)=>a-b),med=(vols[9]+vols[10])/2;
  const firstBreak=recent.findIndex(b=>close(b)>level);
  const breakBar=firstBreak>=0?recent[firstBreak]:null;
  const retest=firstBreak>=0?recent.findIndex((b,i)=>i>firstBreak&&i<4&&low(b)<=level+0.15*typicalRange&&low(b)>=level-0.35*typicalRange&&close(b)>=level): -1;
  const structure=firstBreak>=0&&retest>=0&&recent.slice(firstBreak).every(b=>close(b)>=level)&&close(last)>close(recent[retest])&&close(last)>level;
  const volume=breakBar&&med>0?breakBar.quoteVolume/med:null;
  const cvdQ=recent.slice(-3).reduce((s,b)=>s+2*b.takerBuyQuote-b.quoteVolume,0);
  const totalQ=recent.slice(-3).reduce((s,b)=>s+b.quoteVolume,0);
  const checks={structure,executedSpotFlow:totalQ>0&&k*cvdQ/totalQ>=0.08,relativeVolume:volume!==null&&volume>=1.3,notOverextended:typicalRange>0&&close(last)-level<=1.5*typicalRange};
  if(!(med>0&&totalQ>0))return {allow:false,reason:"SPOT_INSUFFICIENT_TRADES",grade:"UNKNOWN",asOf:last.closeTime,level:k*level,cvdQuote:null,rvol:null,checks:null};
  const count=[checks.structure,checks.executedSpotFlow,checks.relativeVolume].filter(Boolean).length;
  const allow=count===3&&checks.notOverextended;
  const reason=allow?"CONTINUATION_CONFIRMED":!structure?"BREAK_RETEST_NOT_CONFIRMED":!checks.executedSpotFlow?"SPOT_FLOW_NOT_SUPPORTING":!checks.relativeVolume?"BREAK_VOLUME_NOT_SUPPORTING":"MOVE_OVEREXTENDED";
  return {allow,reason,grade:allow?"ALIGNED":count>=2?"MIXED":"WEAK",asOf:last.closeTime,level:k*level,cvdQuote:cvdQ,rvol:volume,checks};
}
