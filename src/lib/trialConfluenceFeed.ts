import axios from "axios";
import {checkTrialConfluence,trialSpotSymbol,type TrialSide} from "./trialConfluence.js";
import type {ReversalBar} from "./reversalShadow.js";
export const confluenceTrialEnabled=process.env.BEAST_REVERSAL_TRIAL==="1";
const stats:Record<string,number>={};
const recent:Array<{symbol:string;side:TrialSide;reason:string;grade?:string;at:number}>=[];
let hits:number[]=[], paused=0;
const report=(symbol:string,side:TrialSide,reason:string,grade?:string)=>{
  stats[reason]=(stats[reason]??0)+1;recent.push({symbol,side,reason,grade,at:Date.now()});if(recent.length>80)recent.shift();
};
export async function assessTrialEntry(symbol:string,side:TrialSide){
  if(!confluenceTrialEnabled)return {allow:true,reason:"DISABLED"};
  const now=Date.now();hits=hits.filter(t=>now-t<60_000);
  if(now<paused||hits.length>=12){report(symbol,side,"SPOT_BUDGET_WAIT","UNKNOWN");return {allow:false,reason:"SPOT_BUDGET_WAIT"};}
  hits.push(now);
  const spotSymbol=trialSpotSymbol(symbol);
  try{
    const r=await axios.get("https://data-api.binance.vision/api/v3/klines",{params:{symbol:spotSymbol,interval:"1m",limit:27},timeout:2200,maxRedirects:0,maxContentLength:100_000});
    if(!Array.isArray(r.data))throw new Error("Malformed spot data");
    const stamp=Date.now();
    const bars:ReversalBar[]=r.data.map((k:any)=>({openTime:+k[0],closeTime:+k[6],open:+k[1],high:+k[2],low:+k[3],close:+k[4],quoteVolume:+k[7],takerBuyQuote:+k[10]})).filter((b:ReversalBar)=>b.closeTime<stamp);
    const ev=checkTrialConfluence(side,bars,stamp);report(symbol,side,ev.reason,ev.grade);return {...ev,spotSymbol};
  }catch(e:any){
    if([418,429].includes(Number(e?.response?.status)))paused=Date.now()+Math.max(60,Number(e?.response?.headers?.["retry-after"])||0)*1000;
    const reason=Number(e?.response?.data?.code)===-1121?"SPOT_PAIR_NOT_LISTED":"SPOT_SOURCE_UNAVAILABLE";
    report(symbol,side,reason,"UNKNOWN");return {allow:false,reason};
  }
}
export function trialConfluenceStatus(){return {enabled:confluenceTrialEnabled,policy:"SPOT_CONTINUATION_V1",grade:"evidence grade; not a probability",counters:stats,recent,mandatorySource:"BINANCE_SPOT_CLOSED_1M"};}
