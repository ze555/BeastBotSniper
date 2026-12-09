// BAIE V1 experimental paper-trading decision router. No calibrated probability claim.
type Candle = { open:number; high:number; low:number; close:number; volume?:number; quoteVolume?:number };
type Flow = {source:string; observedAt:number; tradeCount:number; buyQuote:number; sellQuote:number; buyQuote1m?:number; sellQuote1m?:number; priceChange30sPct?:number|null};
type Book = {source:string; observedAt:number; bidNotional:number; askNotional:number; spreadBps:number};
export interface AdaptiveSnapshot {timestamp:number; price:number; candles:Candle[]; futuresFlow:Flow|null; orderBook:Book|null; btcChange?:number|null}
export function adaptiveDecision(input: AdaptiveSnapshot): any {
  const wait=(reason: string)=>({side:"WAIT",mode:"DEFENSE",regime:"UNKNOWN",risk:0,stopDistance:0,reason});
  const {timestamp:now,price,candles:c,futuresFlow:f,orderBook:b}=input;
  const finite=Number.isFinite;
  if(!finite(now)||!finite(price)||price<=0||!Array.isArray(c)||c.length<24||c.slice(-24).some(x=>![x.high,x.low,x.close,x.open].every(finite)||x.low<=0||x.high<x.low)) return wait("INVALID_CANDLES");
  if(!f||f.source!=="BINANCE_AGG_TRADES"||!finite(f.observedAt)||f.observedAt>now+2000||now-f.observedAt>30000||!finite(f.tradeCount)||f.tradeCount<5||![f.buyQuote,f.sellQuote,f.buyQuote1m,f.sellQuote1m,f.priceChange30sPct].every(finite)||Math.min(f.buyQuote,f.sellQuote,f.buyQuote1m!,f.sellQuote1m!)<0) return wait("STALE_OR_MISSING_FLOW");
  if(!b||b.source!=="BINANCE_DEPTH"||!finite(b.observedAt)||b.observedAt>now+2000||now-b.observedAt>8000||![b.bidNotional,b.askNotional,b.spreadBps].every(finite)||Math.min(b.bidNotional,b.askNotional)<3000||b.spreadBps<0||b.spreadBps>20) return wait("UNEXECUTABLE_BOOK");
  const prev=c.slice(-21,-1), last=c[c.length-1];
  const median=(a: number[])=>{const s=[...a].sort((x,y)=>x-y);return s[Math.floor(s.length/2)];};
  const atr=median(prev.map((x,i)=>Math.max(x.high-x.low,i?Math.abs(x.high-prev[i-1].close):0,i?Math.abs(x.low-prev[i-1].close):0)));
  if(!(atr>0))return wait("DEAD_VOLATILITY");
  const cost=price*(0.0008+0.0004+b.spreadBps/10000);
  if(atr<cost*1.25)return wait("COST_EXCEEDS_VOLATILITY");
  const sum=f.buyQuote+f.sellQuote,sum1=f.buyQuote1m!+f.sellQuote1m!;
  if(sum<3000||sum1<=0)return wait("THIN_EXECUTED_FLOW");
  const d=(f.buyQuote-f.sellQuote)/sum,d1=(f.buyQuote1m!-f.sellQuote1m!)/sum1;
  const s=d>0?1:-1;
  if(Math.abs(d)<.16||s*d1<.08||s*f.priceChange30sPct!<=0)return wait("UNCONFIRMED_FLOW");
  const path=prev.slice(1).reduce((a,x,i)=>a+Math.abs(x.close-prev[i].close),0);
  const displacement=prev[prev.length-1].close-prev[0].close,er=Math.abs(displacement)/Math.max(path,1e-12);
  const hi=Math.max(...prev.map(x=>x.high)),lo=Math.min(...prev.map(x=>x.low)),width=hi-lo;
  const pos=(price-lo)/Math.max(width,1e-12),move=(price-prev[prev.length-1].close)/atr;
  const recent=prev.slice(-6),rh=Math.max(...recent.map(x=>x.high)),rl=Math.min(...recent.map(x=>x.low));
  const trend=er>=.42&&Math.abs(displacement)>=2*atr;
  const breakout=(s>0?price>rh:price<rl)&&s*move>=.2&&Math.abs(d)>=.25;
  const compressed=median(recent.map(x=>x.high-x.low))<.72*atr;
  let mode="",regime=trend?(displacement>0?"TREND_UP":"TREND_DOWN"):"RANGE";
  let targetDistance=0,stopDistance=0,risk=.003;
  if(breakout&&s*move<=2.2&&(compressed||Math.abs(d)>=.4)){
    mode=compressed?"SQUEEZE":"EXPANSION";regime=s>0?"EXPANSION_UP":"EXPANSION_DOWN";stopDistance=Math.max(1.2*atr,cost*2);targetDistance=2.2*stopDistance;risk=.004;
  } else if(trend&&s*displacement>0&&s*move>=-.2&&s*move<=1.6){
    mode="TREND";stopDistance=Math.max(1.4*atr,cost*2);targetDistance=2*stopDistance;risk=.0035;
  } else if(!trend&&width>=4*atr&&((s>0&&pos<=.30)||(s<0&&pos>=.70))&&s*(last.close-last.open)>0){
    mode="RANGE_REVERSAL";stopDistance=Math.max(atr,s>0?price-lo:hi-price,cost*2);targetDistance=s>0?(lo+width*.65)-price:price-(lo+width*.35);risk=.0025;
  } else return wait("NO_REGIME_EDGE");
  if(targetDistance<1.4*stopDistance||targetDistance<3*cost||stopDistance>price*.06)return wait("INSUFFICIENT_NET_ROOM");
  if(finite(input.btcChange)&&s*input.btcChange!<-.008)risk*=.5;
  return {side:s>0?"LONG":"SHORT",mode,regime,risk,stopDistance,targetDistance,reason:"REGIME_FLOW_COST_ALIGNED",er,flow:d,cost};
}
