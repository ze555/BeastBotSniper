// BAIE V2 public data adapter. No account keys, private APIs or order placement.
import WebSocket from "ws";
import {frame} from "./baie-v2-decision.mjs";
const MIN=60000, intervals={h:["1H",60*MIN],m:["15m",15*MIN],f:["5m",5*MIN],e:["1m",MIN]};
export function createIntel(symbols){
 const frames={},books={},tickers={},oi={},tape={},attempts={};let socket=null,connected=false,lastMessage=0,reconnect=null,heartbeat=null,refreshing=false,bookBusy=false,stopped=false,backoff=1000;
 const empty=()=>({since:0,last:0,buckets:new Map(),ids:new Map()});
 for(const s of symbols){frames[s]={};oi[s]=[];tape[s]=empty();attempts[s]={};}
 function reset(){for(const s of symbols)tape[s]=empty();}
 function connect(){
  if(stopped||socket)return;
  const ws=new WebSocket("wss://ws.bitget.com/v2/ws/public",{handshakeTimeout:10000});socket=ws;
  ws.on("open",()=>{connected=true;lastMessage=Date.now();backoff=1000;reset();ws.send(JSON.stringify({op:"subscribe",args:symbols.map(instId=>({instType:"USDT-FUTURES",channel:"trade",instId}))}));});
  ws.on("message",buf=>{const now=Date.now();lastMessage=now;const raw=String(buf);if(raw==="pong")return;let j;try{j=JSON.parse(raw);}catch{return;}const s=j.arg?.instId;if(!symbols.includes(s))return;
   if(j.event==="subscribe"){if(!tape[s].since)tape[s].since=now;return;}
   if(j.event==="error"){console.error("[BAIE V2] WS subscribe",s,j.code);return;}
   if(j.arg?.channel!=="trade"||!Array.isArray(j.data))return;
   const t=tape[s];if(!t.since)t.since=now;
   // Ignore subscription snapshots: they precede verified continuous coverage.
   if(j.action!=="update")return;
   for(const x of j.data){const ts=Number(x.ts),px=Number(x.price),qty=Number(x.size),side=String(x.side).toLowerCase(),id=String(x.tradeId??"");
    if(!id||!Number.isFinite(ts)||ts<t.since||ts<now-90000||ts>now+2000||!Number.isFinite(px)||!Number.isFinite(qty)||px<=0||qty<=0||!["buy","sell"].includes(side)||t.ids.has(id))continue;
    t.ids.set(id,ts);t.last=Math.max(t.last,ts);
    const k=Math.floor(ts/1000)*1000,b=t.buckets.get(k)||{buy:0,sell:0,n:0};b[side]+=px*qty;b.n++;t.buckets.set(k,b);
   }
   if(t.ids.size>120000){tape[s]=empty();tape[s].since=now;}
  });
  ws.on("error",e=>{console.error("[BAIE V2] WS",e.message);});
  ws.on("close",()=>{if(socket!==ws)return;socket=null;connected=false;reset();if(!stopped){reconnect=setTimeout(connect,backoff);backoff=Math.min(backoff*2,30000);}});
 }
 function prune(now){for(const t of Object.values(tape)){for(const [k] of t.buckets)if(k<now-95000)t.buckets.delete(k);for(const [k,v] of t.ids)if(v<now-95000)t.ids.delete(k);}}
 function start(){connect();heartbeat=setInterval(()=>{const now=Date.now();prune(now);if(socket?.readyState===WebSocket.OPEN){if(now-lastMessage>45000){socket.terminate();return;}socket.send("ping");}},20000);}
 function stop(){stopped=true;clearTimeout(reconnect);clearInterval(heartbeat);if(socket)socket.terminate();}
 function flow(s,now){
  const t=tape[s];if(!connected||!t?.since)return null;
  const sum=(window)=>{let buy=0,sell=0,count=0;for(const [k,b] of t.buckets)if(k>=Math.ceil((now-window)/1000)*1000&&k<Math.floor(now/1000)*1000){buy+=b.buy;sell+=b.sell;count+=b.n;}return {delta:buy+sell?(buy-sell)/(buy+sell):null,notional:buy+sell,count,cvd:buy-sell};};
  const a=sum(30000),b=sum(60000);
  return {at:t.last,coverageMs:now-t.since,delta30:a.delta,delta60:b.delta,cvd60:b.cvd,notional:b.notional,count:b.count,source:"BITGET_WS_EXECUTED_TRADES"};
 }
 async function request(endpoint){const r=await fetch("https://api.bitget.com/api/v2/mix/market/"+endpoint,{signal:AbortSignal.timeout(8000)});if(!r.ok)throw Error("HTTP "+r.status);const j=await r.json();if(j.code!=="00000")throw Error("Bitget "+j.code);return j.data;}
 async function candles(s,k,now){const [g,ms]=intervals[k],boundary=Math.floor(now/ms)*ms;if(frames[s][k]?.t+ms===boundary)return;
  if(now-(attempts[s][k]||0)<15000)return;attempts[s][k]=now;
  const data=await request("candles?symbol="+s+"&granularity="+g+"&productType=USDT-FUTURES&limit=64");
  if(!Array.isArray(data))throw Error("candles invalid");
  const a=[...new Map(data.map(x=>x.map(Number)).filter(x=>x.length>=6&&x.slice(0,6).every(Number.isFinite)&&x[0]+ms<=now&&x[3]>0&&x[2]>=x[3]).map(x=>[x[0],x])).values()].sort((a,b)=>a[0]-b[0]);
  if(a.length<25||a.at(-1)[0]+ms!==boundary||!a.slice(1).every((x,i)=>x[0]-a[i][0]===ms))throw Error("missing/gapped closed bars");
  const f=frame(a);if(f)frames[s][k]=f;
 }
 async function refreshFrames(){if(refreshing)return;refreshing=true;try{for(const k of Object.keys(intervals)){const now=Date.now();await Promise.allSettled(symbols.map(s=>candles(s,k,now)));}}finally{refreshing=false;}}
 async function refreshBooks(){if(bookBusy)return;bookBusy=true;try{await Promise.allSettled(symbols.map(async s=>{
  const d=await request("merge-depth?symbol="+s+"&productType=USDT-FUTURES&limit=5"),at=Number(d.ts),bid=Number(d.bids?.[0]?.[0]),ask=Number(d.asks?.[0]?.[0]);
  const notional=a=>Array.isArray(a)?a.reduce((sum,x)=>sum+Number(x[0])*Number(x[1]),0):NaN;
  const b=notional(d.bids),a=notional(d.asks);if(![at,bid,ask,b,a].every(Number.isFinite)||bid<=0||ask<bid||Math.min(b,a)<=0)return;
  books[s]={at,bid:b,ask:a,imbalance:(b-a)/(b+a),spreadBps:(ask-bid)/((ask+bid)/2)*10000};
 }));}finally{bookBusy=false;}}
 function ingest(rows,now){for(const r of rows){if(!symbols.includes(r.symbol))continue;const ts=Number(r.ts),holding=Number(r.holdingAmount),funding=r.fundingRate==null?NaN:Number(r.fundingRate);
  if(!Number.isFinite(ts)||now-ts>30000||ts>now+2000||!Number.isFinite(holding)||holding<=0||!Number.isFinite(funding))continue;
  tickers[r.symbol]={ts,holding,funding};const a=oi[r.symbol];if(!a.length||ts-a.at(-1).ts>=15000)a.push({ts,holding});oi[r.symbol]=a.filter(v=>now-v.ts<900000);
 }}
 function validFrames(s,now){return Object.fromEntries(Object.entries(intervals).map(([k,[g,ms]])=>[k,frames[s]?.[k]?.t+ms===Math.floor(now/ms)*ms?frames[s][k]:null]));}
 function snapshot(s,now){const ticker=tickers[s],a=oi[s],old=a?.filter(v=>v.ts<=now-180000).at(-1);
  const oiChange=old&&ticker&&now-old.ts<=600000?(ticker.holding-old.holding)/old.holding:null;
  return {frames:validFrames(s,now),btc:validFrames("BTCUSDT",now),flow:flow(s,now),book:books[s]||null,ticker:ticker||null,oiChange};
 }
 function status(now){return {connected,source:"BITGET_WS_EXECUTED_TRADES",symbols:Object.fromEntries(symbols.map(s=>{const x=snapshot(s,now);return [s,{frames:Object.fromEntries(Object.entries(x.frames).map(([k,f])=>[k,!!f])),flow:x.flow,book:x.book,oiChange:x.oiChange,funding:x.ticker?.funding??null}];}))};}
 return {start,stop,refreshFrames,refreshBooks,ingest,snapshot,status};
}
