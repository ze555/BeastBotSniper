import WebSocket from 'ws';
const FUTURES='https://fapi.binance.com';
const S=1000, M=60*S;
const sum=a=>a.reduce((a,b)=>a+b,0);
const finite=(...xs)=>xs.every(Number.isFinite);
const levels=x=>Array.isArray(x)&&x.every(r=>Array.isArray(r)&&finite(+r[0],+r[1])&&+r[0]>0&&+r[1]>=0);
export class DepthBook {
  clear(){this.ready=false;this.seq=null;this.at=null;this.bids=new Map();this.asks=new Map();this.samples=[];}
  constructor(){this.clear();}
  seed(s){this.clear();if(!Number.isSafeInteger(s?.lastUpdateId)||!levels(s.bids)||!levels(s.asks))return false;
    this.seq=s.lastUpdateId;this.bids=new Map(s.bids.map(x=>x.map(Number)));this.asks=new Map(s.asks.map(x=>x.map(Number)));return true;}
  apply(d){
    if(this.seq===null||!Number.isSafeInteger(d.u)||!Number.isSafeInteger(d.U)||d.U>d.u||
       !Number.isFinite(d.T)||!levels(d.b)||!levels(d.a)){this.clear();return false;}
    if(d.u<this.seq||this.ready&&d.u===this.seq)return true;
    if(this.ready?d.pu!==this.seq:d.U>this.seq){this.clear();return false;}
    for(const [xs,map] of [[d.b,this.bids],[d.a,this.asks]])for(const [p,q] of xs){if(+q===0)map.delete(+p);else map.set(+p,+q);}
    if(this.bids.size>5000||this.asks.size>5000){this.clear();return false;}
    this.ready=true;this.seq=d.u;this.at=d.T;
    return true;
  }
  quote(now) {
    if(!this.ready||now-this.at>6*S||this.at>now+2*S)return null;
    const b=[...this.bids].sort((a,b)=>b[0]-a[0]).slice(0,5),a=[...this.asks].sort((a,b)=>a[0]-b[0]).slice(0,5);
    if(b.length<5||a.length<5||b[0][0]>=a[0][0])return null;
    const bidDepth=sum(b.map(([p,q])=>p*q)),askDepth=sum(a.map(([p,q])=>p*q));
    if(!this.samples.length||now-this.samples.at(-1).at>=950){
      this.samples.push({at:now,bidDepth,askDepth});this.samples=this.samples.slice(-32).filter(x=>now-x.at<=30*S);
    }
    const prev=this.samples.find(x=>now-x.at>=5*S);
    return {bid:b[0][0],ask:a[0][0],bidQty:b[0][1],askQty:a[0][1],at:this.at,
      book:(bidDepth-askDepth)/(bidDepth+askDepth),
      bidDepletion:prev?1-bidDepth/prev.bidDepth:null,askDepletion:prev?1-askDepth/prev.askDepth:null};
  }
}
export class FlowBuckets {
  constructor(since){this.since=since;this.id=-1;this.buckets=new Map();this.last=null;this.totalQty=0;this.totalNotional=0;}
  add(d,now){
    if(!Number.isSafeInteger(d.a)||d.a<=this.id||!finite(+d.p,+d.q,d.T)||!['boolean'].includes(typeof d.m)||+d.p<=0||+d.q<=0||now-d.T>2*M||d.T>now+2*S)return;
    this.id=d.a;
    this.totalQty+=+d.q;this.totalNotional+=+d.p*+d.q;
    const k=Math.floor(d.T/S),notional=+d.p*+d.q,r=this.buckets.get(k)??{q:0,net:0,first:+d.p,last:+d.p};
    this.buckets.set(k,{...r,q:r.q+notional,net:r.net+(d.m?-1:1)*notional,last:+d.p});
    this.last={at:d.T,price:+d.p};
    for(const n of this.buckets.keys())if(n<k-125)this.buckets.delete(n);
  }
  frame(now){
    if(now-this.since<2*M||!this.last||now-this.last.at>10*S)return null;
    const k=Math.floor(now/S), rows=[...this.buckets].sort((a,b)=>a[0]-b[0]),
      prev=rows.filter(([i])=>i>k-120&&i<=k-60).map(x=>x[1]),
      cur=rows.filter(([i])=>i>k-60&&i<=k).map(x=>x[1]);
    if(!prev.length||!cur.length)return null;
    const delta=sum(cur.map(x=>x.net)),previousDelta=sum(prev.map(x=>x.net));
    return {imbalance:delta/sum(cur.map(x=>x.q)),previous:previousDelta/sum(prev.map(x=>x.q)),
      delta,previousDelta,price:this.last.price,ret:this.last.price/cur[0].first-1,
      totals:{since:this.since,qty:this.totalQty,notional:this.totalNotional,at:this.last.at}};
  }
}
export function createStream(symbols,read,{WS=WebSocket,clock=Date.now}={}){
  const rows=Object.fromEntries(symbols.map(s=>[s,{book:new DepthBook(),buffer:[],rebuild:false,
    spot:null,futures:null,mark:null,liq:[],lastSeed:0,epoch:0}]));
  const sockets={},stats={}, byGroup={
    depth:['wss://fstream.binance.com/public/stream','depth@100ms'],
    usd:['wss://fstream.binance.com/market/stream','aggTrade','markPrice@1s','forceOrder'],
    spot:['wss://data-stream.binance.vision/stream','aggTrade'],
  };
  let running=false;
  async function seed(s,r){
    if(r.rebuild||clock()-r.lastSeed<5*S)return;
    r.lastSeed=clock();r.rebuild=true;const epoch=r.epoch;
    try{
      const x=await read(FUTURES,'/fapi/v1/depth',{symbol:s,limit:100});
      if(r.epoch!==epoch)return;
      if(!r.book.seed(x))throw Error('BAD_DEPTH_SNAPSHOT');
      for(const d of r.buffer)if(!r.book.apply(d)){r.epoch++;break;}
      r.buffer=[];
    }catch{if(r.epoch===epoch)r.book.clear();}finally{r.rebuild=false;}
  }
  function socket(group){
    if(!running)return;
    const [base,...types]=byGroup[group];
    const names=symbols.flatMap(s=>types.map(x=>s.toLowerCase()+'@'+x));
    const ws=new WS(base+'?streams='+names.join('/'),{handshakeTimeout:10*S,maxPayload:1_000_000,perMessageDeflate:false});
    sockets[group]=ws;
    const state=stats[group]={connected:false,last:null,retries:stats[group]?.retries??0,error:null};
    let lastPing=clock();
    const heart=setInterval(()=>{if(clock()-lastPing>45*S)ws.terminate();},10*S);
    heart.unref?.();
    ws.on('open',()=>{state.connected=true;state.retries=0;lastPing=clock();
      for(const r of Object.values(rows)){
        if(group==='spot')r.spot=new FlowBuckets(clock());
        if(group==='usd'){r.futures=new FlowBuckets(clock());r.liq=[];r.mark=null;}
      }
    });
    ws.on('ping',()=>{lastPing=clock();});
    ws.on('message',raw=>{
      lastPing=clock();
      let d;try{d=JSON.parse(String(raw)).data;}catch{return;}
      const s=d?.s??d?.o?.s,r=rows[s];if(!r)return;
      const now=clock();state.last=now;
      if(group==='depth'&&d.e==='depthUpdate'){
        if(r.book.seq!==null){if(!r.book.apply(d)){r.buffer=[d];r.epoch++;void seed(s,r);}}
        else {r.buffer.push(d);if(r.buffer.length>200){r.buffer.shift();}void seed(s,r);}
      }
      if(d.e==='aggTrade'&&(group==='spot'||group==='usd'))r[group==='spot'?'spot':'futures']?.add(d,now);
      if(group==='usd'&&d.e==='markPriceUpdate'&&finite(+d.r,+d.p,d.E)&&+d.p>0&&now-d.E<=20*S&&d.E<=now+2*S)
        r.mark={at:d.E,funding:+d.r,price:+d.p};
      if(group==='usd'&&d.e==='forceOrder'){
        const o=d.o;if(!o||!['BUY','SELL'].includes(o.S)||!finite(+o.ap,+o.z,o.T)||+o.ap<=0||+o.z<=0||now-o.T>M||o.T>now+2*S)return;
        const liq=r.liq.filter(x=>now-x.at<=M);
        if(!liq.some(x=>x.at===o.T&&x.side===o.S))liq.push({at:o.T,side:o.S,value:+o.ap*+o.z});
        r.liq=liq.slice(-120);
      }
    });
    ws.on('error',e=>{state.error=e.code??e.message;});
    ws.on('close',()=>{
      clearInterval(heart);state.connected=false;
      for(const r of Object.values(rows)){
        if(group==='depth'){r.book.clear();r.epoch++;r.buffer=[];}
        if(group==='usd'){r.futures=null;r.mark=null;r.liq=[];}
        if(group==='spot')r.spot=null;
      }
      if(running){const timer=setTimeout(()=>socket(group),Math.min(60*S,3*S*2**Math.min(5,state.retries++)));timer.unref?.();}
    });
  }
  return {start(){if(running)return;running=true;for(const s of Object.keys(byGroup))socket(s);},
    stop(){running=false;for(const x of Object.values(sockets))x.terminate();},
    status(){return structuredClone(stats);},
    symbol(s,now=clock()){
      const r=rows[s];if(!r)return null;
      const liquidationKnown=!!stats.usd?.connected&&now-(stats.usd.last??0)<20*S;
      const liq=r.liq.filter(x=>now-x.at<=M);
      return {quote:r.book.quote(now),spot:r.spot?.frame(now)??null,
        futures:r.futures?.frame(now)??null,mark:r.mark&&now-r.mark.at<12*S?r.mark:null,
        buyLiq:liquidationKnown?sum(liq.filter(x=>x.side==='BUY').map(x=>x.value)):null,
        sellLiq:liquidationKnown?sum(liq.filter(x=>x.side==='SELL').map(x=>x.value)):null};
    },
  };
}
