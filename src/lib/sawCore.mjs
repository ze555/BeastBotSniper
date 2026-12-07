export const profiles={"trend":{"risk":0.004,"leverage":4,"target":3,"hold":14400000},"breakout":{"risk":0.0035,"leverage":3,"target":3.5,"hold":7200000},"reversal":{"risk":0.0025,"leverage":2,"target":2.2,"hold":5400000},"range":{"risk":0.002,"leverage":2,"target":1.6,"hold":3600000}};
export function features(rows,now,interval=300000){
 if(!Array.isArray(rows)||rows.length<40)return null;
 const b=rows.slice(-40);
 if(b.some((x,i)=>!['open','high','low','close','quoteVolume','takerBuyQuote','closeTime'].every(k=>Number.isFinite(x[k]))||x.low<=0||x.high<Math.max(x.open,x.close)||x.low>Math.min(x.open,x.close)||x.open<=0||x.close<=0||x.quoteVolume<=0||x.takerBuyQuote<0||x.takerBuyQuote>x.quoteVolume||x.closeTime>=now||(i>0&&x.closeTime-b[i-1].closeTime!==interval))||now-b.at(-1).closeTime>interval+90000)return null;
 const last=b.at(-1), prior=b.slice(-21,-1), avg=x=>x.reduce((s,v)=>s+v,0)/x.length;
 const ema=(n)=>b.reduce((v,x,i)=>i?v+(x.close-v)*2/(n+1):x.close,0);
 const atr=avg(b.slice(-14).map((x,i)=>{const prev=b[b.length-15+i].close;return Math.max(x.high-x.low,Math.abs(x.high-prev),Math.abs(x.low-prev));}));
 if(!(atr>0))return null;
 const recent=b.slice(-3), vol=recent.reduce((s,x)=>s+x.quoteVolume,0);
 const flow=recent.reduce((s,x)=>s+2*x.takerBuyQuote-x.quoteVolume,0)/vol;
 const high=Math.max(...prior.map(x=>x.high)),low=Math.min(...prior.map(x=>x.low));
 const fast=ema(8),slow=ema(21),slope=(fast-slow)/atr,range=(high-low)/atr;
 const rvol=last.quoteVolume/avg(prior.map(x=>x.quoteVolume));
 return {at:last.closeTime,price:last.close,atr,flow,high,low,fast,slow,slope,range,rvol,previous:b.at(-2).close,priorLow:b.at(-2).low,priorHigh:b.at(-2).high,return3:(last.close/b.at(-4).close-1),position:(last.close-low)/(high-low||atr)};
}

export function regime(f){if(!f)return "UNKNOWN";if(Math.abs(f.return3)>0.035||f.atr/f.price>.025)return "SHOCK";if(f.slope>.65)return "UP";if(f.slope<-.65)return "DOWN";if(Math.abs(f.slope)<.35)return "RANGE";return "TRANSITION";}

export function candidates(f,slow,btc){
 if(!f||!slow||!btc||regime(btc)==="SHOCK"||regime(slow)==="SHOCK")return [];
 const out=[],macro=regime(btc),local=regime(slow);
 for(const sign of [1,-1]){
  const side=sign===1?"LONG":"SHORT", aligned=sign===1?"UP":"DOWN", adverse=sign===1?"DOWN":"UP";
  const boundary=sign===1?f.high:f.low, opposite=sign===1?f.low:f.high;
  const push=sign*(f.price-boundary)/f.atr;
  const turn=sign*(f.price-f.previous)/f.atr;
  const delta=sign*f.flow;
  const add=(kind,score)=>out.push({kind,side,sign,score,at:f.at,atr:f.atr,regime:local,macro,flow:f.flow});
  if(macro!==adverse&&local===aligned&&sign*f.slope>.4&&delta>.10&&turn>.10&&Math.abs(f.price-f.fast)<1.8*f.atr)add("trend",delta+Math.min(2,Math.abs(f.slope))*.15);
  if(macro!==adverse&&local!==adverse&&push>.10&&push<1.5&&f.rvol>1.4&&delta>.15)add("breakout",delta+Math.min(f.rvol,4)*.1);
  const touched=sign===1?f.priorLow<=opposite+.2*f.atr:f.priorHigh>=opposite-.2*f.atr;
  if(macro!==adverse&&touched&&turn>.35&&delta>.15&&sign*(f.price-opposite)>.15*f.atr&&Math.abs(f.price-opposite)<1.5*f.atr){
   if(local==="RANGE"&&macro==="RANGE"&&f.range>3)add("range",delta+turn*.1);
   else if(local==="TRANSITION"||local===aligned)add("reversal",delta+turn*.1);
  }
 }
 return out.sort((a,b)=>b.score-a.score);
}

export function newState(){return {version:1,paused:false,wallets:Object.entries(profiles).map(([id,p])=>({id,balance:1000,initial:1000,maxTrades:10,...p,dailyLimit:.035,maxDrawdown:.15,maxRisk:.025,day:"",dayStart:1000,peak:1000,positions:[],closed:[],lastSignals:{}})),events:[]};}

export function quoteValid(q,now){return !!q&&Number.isFinite(q.bid)&&Number.isFinite(q.ask)&&q.bid>0&&q.ask>=q.bid&&Number.isFinite(q.time)&&q.time<=now+1000&&now-q.time<=5000;}

export function costs(p,price){return (p.entry+price)*p.qty*p.fee;}

export function mark(p,q){const px=(p.sign===1?q.bid:q.ask)*(1-p.sign*p.slip);return p.sign*(px-p.entry)*p.qty-costs(p,px)+p.funding;}

export function walletEquity(w){return w.balance+w.positions.reduce((n,p)=>n+Math.min(0,p.pnl||0),0);}

export function invertSignal(s){
 if(!s||!["LONG","SHORT"].includes(s.side)||s.sign!==(s.side==="LONG"?1:-1)||s.executionMode==="INVERTED")return null;
 return {...s,originalSide:s.side,originalSign:s.sign,side:s.side==="LONG"?"SHORT":"LONG",sign:-s.sign,executionMode:"INVERTED"};
}

export function enter(w,s,symbol,q,now,evidence){
 const fee=.0004,slip=.0002;
 if(!s||s.kind!==w.id||!['LONG','SHORT'].includes(s.side)||s.sign!==(s.side==="LONG"?1:-1)||!quoteValid(q,now)||now-s.at>390000||s.at>=now||!Number.isFinite(s.atr)||s.atr<=0||w.positions.length>=w.maxTrades||w.positions.some(p=>p.symbol===symbol)||w.lastSignals[symbol]===s.at)return null;
 if(!evidence||!Number.isFinite(evidence.oiDelta)||!Number.isFinite(evidence.book)||!Number.isFinite(evidence.at)||now-evidence.at>30000||evidence.at>now+1000||(s.executionMode==="INVERTED"?s.originalSign:s.sign)*evidence.book<-.20)return null;
 if(s.executionMode==="INVERTED"&&(s.originalSign!==-s.sign||s.originalSide!==(s.sign===1?"SHORT":"LONG")))return null;
 const eq=walletEquity(w),date=new Date(now).toISOString().slice(0,10);
 if(w.day!==date){w.day=date;w.dayStart=eq;}
 w.peak=Math.max(w.peak,eq);
 if(eq<=0||eq<=w.dayStart*(1-w.dailyLimit)||eq<=w.peak*(1-w.maxDrawdown))return null;
 const mid=(q.ask+q.bid)/2,spread=(q.ask-q.bid)/mid,entry=(s.sign===1?q.ask:q.bid)*(1+s.sign*slip),dist=Math.max(s.atr*1.4,entry*.004);
 if(spread>.0015||dist/entry>.035||2*(fee+slip)+spread>dist/entry*.35)return null;
 const stop=entry-s.sign*dist;
 if(!(stop>0))return null;
 const riskPerUnit=dist+entry*(2*fee+2*slip+spread),remaining=eq*w.maxRisk-w.positions.reduce((n,p)=>n+p.risk,0);
 const leverage=Math.max(1,Math.min(w.leverage,Math.floor(.12/(dist/entry))));
 const reserved=w.positions.reduce((n,p)=>n+p.margin,0);
 const qty=Math.min(eq*w.risk/riskPerUnit,remaining/riskPerUnit,Math.max(0,eq*.85-reserved)*leverage/entry,eq*.5/entry);
 if(!(qty>0&&Number.isFinite(qty))||qty*entry<10)return null;
 const p={id:w.id+":"+symbol+":"+now,symbol,side:s.side,sign:s.sign,entry,qty,stop,dist,target:w.target,hold:w.hold,opened:now,peakR:0,pnl:0,risk:qty*riskPerUnit,margin:qty*entry/leverage,leverage,fee,slip,funding:0,fundingThrough:now,lastQuote:now,signal:s,evidence};
 w.positions.push(p);w.lastSignals[symbol]=s.at;return p;
}

export function protect(w,p,q,now,f,btc){
 if(!w.positions.includes(p)||!quoteValid(q,now)||q.time<p.lastQuote)return null;
 p.lastQuote=q.time;p.pnl=mark(p,q);
 const px=p.sign===1?q.bid:q.ask,r=p.sign*(px-p.entry)/p.dist;
 p.peakR=Math.max(p.peakR,r);
 let why=null;
 if(p.sign*(px-p.stop)<=0)why="STOP";
 else if(r>=p.target)why="TARGET";
 else if(now-p.opened>=p.hold)why="TIME";
 else if(f&&f.at>p.opened&&p.sign*f.flow<-.17&&p.sign*(f.price-f.previous)<-.3*f.atr&&(p.sign*f.slope<-.5||regime(btc)===(p.sign===1?"DOWN":"UP")||regime(btc)==="SHOCK"))why="CONFIRMED_REVERSAL";
 if(!why&&p.peakR>=1){const lock=Math.max((p.entry*2*(p.fee+p.slip))/p.dist+.05,p.peakR-1);const n=p.entry+p.sign*p.dist*lock;p.stop=p.sign===1?Math.max(p.stop,n):Math.min(p.stop,n);if(p.sign*(px-p.stop)<=0)why="TRAIL";}
 if(!why)return null;
 const closed={...p,exit:px*(1-p.sign*p.slip),closedAt:now,reason:why,net:p.pnl};w.balance+=p.pnl;w.positions=w.positions.filter(x=>x!==p);w.closed.push(closed);return closed;
}
