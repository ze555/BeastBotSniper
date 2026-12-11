// Bounded, chronological adaptive risk policy for PAPER EPDE only.
export function marketContext(f,signal){
  if(!f||!Number.isFinite(f.btc)||!Number.isFinite(f.eth)||![1,-1].includes(signal?.side)||!["BULL_EXPANSION","BEAR_EXPANSION","SHORT_SQUEEZE","LONG_LIQUIDATION"].includes(signal.kind))return null;
  const regime=f.btc>.001&&f.eth>.001?"UP":f.btc<-.001&&f.eth<-.001?"DOWN":"MIXED";
  return `${signal.side===1?"LONG":"SHORT"}:${signal.kind}:${regime}`;
}
export function learnDecision(history,key,now){
  const neutral={mode:"BASELINE",riskMultiplier:1,train:0,validation:0,reason:"INSUFFICIENT_SETTLED_EVIDENCE"};
  if(!key)return neutral;
  const unique=new Map();
  for(const t of history??[]){
    if(t.learningContext!==key||t.fundingPending!==false||!Number.isFinite(t.pnl)||!Number.isFinite(t.initialRiskCash)||t.initialRiskCash<=0||!Number.isFinite(t.openedAt)||!Number.isFinite(t.closedAt)||t.openedAt>=t.closedAt||t.closedAt>=now||t.closedAt<now-90*86400000)continue;
    unique.set(`${t.symbol}:${t.openedAt}`,t);
  }
  const rows=[...unique.values()].sort((a,b)=>a.closedAt-b.closedAt);
  if(rows.length<45)return {...neutral,train:rows.length};
  const hold=rows.slice(-Math.max(15,Math.floor(rows.length*.3)));
  const cutoff=Math.min(...hold.map(t=>t.openedAt));
  const train=rows.slice(0,rows.length-hold.length).filter(t=>t.closedAt<cutoff);
  const stats=xs=>{
    const buckets=new Map();
    for(const t of xs){const d=Math.floor(t.closedAt/86400000);const a=buckets.get(d)??[];a.push(t.pnl/t.initialRiskCash);buckets.set(d,a);}
    const means=[...buckets.values()].map(a=>a.reduce((s,x)=>s+x,0)/a.length);
    const avg=means.length?means.reduce((s,x)=>s+x,0)/means.length:0;
    const se=means.length>1?Math.sqrt(means.reduce((s,x)=>s+(x-avg)**2,0)/(means.length-1)/means.length):Infinity;
    return {days:means.length,meanR:avg,upper:avg+2*se};
  };
  const a=stats(train),b=stats(hold);
  const info={train:train.length,validation:hold.length,trainDays:a.days,validationDays:b.days,trainMeanR:a.meanR,validationMeanR:b.meanR};
  if(train.length<30||hold.length<15||a.days<5||b.days<3)return {...neutral,...info};
  if(a.upper<-.10&&b.upper<-.10)return {...info,mode:"DEFENSIVE",riskMultiplier:.5,reason:"NEGATIVE_NET_R_CONFIRMED_IN_CHRONOLOGICAL_HOLDOUT"};
  return {...neutral,...info,reason:"NO_CONFIRMED_NEGATIVE_EDGE"};
}
