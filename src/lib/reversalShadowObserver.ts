import axios from "axios";
import {readReversal,trialNet,type ReversalBar} from "./reversalShadow.js";
type Trade={symbol:string;direction:string;entryTime:string;entry:number;pos:number;exitTime?:string;finalPnl?:number;strategyRevision:string;realizedPnl?:number};
type State={symbol:string;entryTime:string;last:ReturnType<typeof readReversal>|null;peakNet:number;shadow?:{time:number;net:number;peakNet:number;reason:string};baseline?:number;baselineAt?:string};
const records=new Map<string,State>(), advisoryRecords=new Map<string,State>(), attempted=new Map<string,number>();
const startedAt=new Date().toISOString();
export const reversalTrialEnabled=process.env.BEAST_REVERSAL_TRIAL==="1";
let spotBackoffUntil=0;
const key=(t:Trade)=>t.symbol+":"+t.entryTime;
export function completeShadowPair(t:Trade){
  const r=records.get(key(t));
  if(r&&Number.isFinite(t.finalPnl)){r.baseline=t.finalPnl;r.baselineAt=t.exitTime;}
}
export async function observeTrialReversal(t:Trade,bars:ReversalBar[],q:{ask:number;bid:number;time:number},fee:number,slip:number,lane:"strict"|"advisory"="strict"){
  const now=Date.now(), id=key(t), ledger=lane==="strict"?records:advisoryRecords;
  if(!reversalTrialEnabled||(t.direction!=="SHORT"&&t.direction!=="LONG")||t.exitTime||!(t.pos>0)||(lane==="strict"&&Date.parse(t.entryTime)<Date.parse(startedAt))||!Number.isFinite(Date.parse(t.entryTime)))return;
  if(!(bars.at(-1)?.closeTime!>Date.parse(t.entryTime)))return;
  const side=t.direction, quote=side==="LONG"?q.bid:q.ask;
  if(![quote,q.time,t.entry,t.pos,fee,slip].every(Number.isFinite)||quote<=0||q.time>now+1000||now-q.time>5000)return;
  const mark=trialNet(side,t.entry,t.pos,quote,fee,slip).net+(t.realizedPnl||0);
  let r=ledger.get(id);
  if(!r){r={symbol:t.symbol,entryTime:t.entryTime,last:null,peakNet:mark};ledger.set(id,r);if(ledger.size>500)ledger.delete(ledger.keys().next().value!);}
  r.peakNet=Math.max(r.peakNet,mark);
  if(r.shadow)return;
  const preliminary=readReversal(side,bars,[],now);
  r.last=preliminary;
  if(preliminary.stage==="WATCH"&&["SELLING_WITHOUT_A_NEW_LOW","BUYING_WITHOUT_A_NEW_HIGH"].includes(preliminary.reason)&&mark>0){
    r.shadow={time:now,net:mark,peakNet:r.peakNet,reason:preliminary.reason};
    return side==="SHORT"?"TRIAL Profit Protection: Selling Without New Low":"TRIAL Profit Protection: Buying Without New High";
  }
  if(preliminary.reason!=="MATCHED_SPOT_BARS_MISSING_OR_STALE"||now<spotBackoffUntil)return;
  const attemptKey=lane==="strict"?t.symbol:lane+":"+t.symbol;
  if(now-(attempted.get(attemptKey)??0)<55_000)return;
  attempted.set(attemptKey,now);
  if(attempted.size>150)attempted.delete(attempted.keys().next().value!);
  try{
    const response=await axios.get("https://data-api.binance.vision/api/v3/klines",{params:{symbol:t.symbol,interval:"1m",limit:5},timeout:1600});
    const stamp=Date.now();
    if(t.exitTime||!Array.isArray(response.data))return;
    const spot:ReversalBar[]=response.data.map((k:any)=>({openTime:Number(k[0]),closeTime:Number(k[6]),open:Number(k[1]),high:Number(k[2]),low:Number(k[3]),close:Number(k[4]),quoteVolume:Number(k[7]),takerBuyQuote:Number(k[10])})).filter((b:ReversalBar)=>b.closeTime<stamp);
    // Spot confirmation is diagnostic only. Never flip the live PAPER position.
    r.last=readReversal(side,bars,spot,stamp);
    if(r.last.stage==="CONFIRMED"&&stamp-q.time<=5000){
      r.shadow={time:stamp,net:mark,peakNet:r.peakNet,reason:r.last.reason};
      return side==="SHORT"?"TRIAL Confirmed Spot Reversal":"TRIAL Confirmed Bearish Spot Reversal";
    }
  }catch(e:any){
    if([418,429].includes(Number(e?.response?.status)))spotBackoffUntil=Date.now()+Math.max(60,Number(e?.response?.headers?.["retry-after"])||0)*1000;
    r.last={...preliminary,reason:"SPOT_UNAVAILABLE"};
  }
}
export function shadowSnapshot(){
  return {mode:"PAPER_TRIAL",enabled:reversalTrialEnabled,durability:"diagnostics in memory; trades use the service ledger",startedAt,
    sample:"LONG and SHORT exits in this trial service. Compare with the separate main service over a shared time window; funding excluded in both baseline and trial ledger.",
    observed:records.size,signals:[...records.values()].filter(r=>r.shadow).length,latest:[...records.values()].slice(-75)};
}
