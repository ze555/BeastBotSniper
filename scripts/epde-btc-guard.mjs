// BTC 60-second rolling reversal guard. Applies to the basic EPDE ledger only.
// Thresholds are conservative research parameters, NOT backtested optimal values.
const finite=(...xs)=>xs.every(Number.isFinite);
export function createBtcReversalGuard(){
  const pending=new Map();
  function reset(symbol){pending.delete(symbol);}
  function observe(symbol,side,openedAt,btc,atr,now){
    if(!symbol||!finite(side,openedAt,now)||![-1,1].includes(side)||
       !btc||!finite(btc.ret,btc.imbalance,btc.price,atr)||btc.price<=0||atr<=0){
      reset(symbol);return {confirmed:false,reason:'BTC_DATA_UNAVAILABLE'};
    }
    // 15bps minimum or half of the preceding 1m BTC ATR, whichever is greater.
    const threshold=Math.max(.0015,.5*atr/btc.price);
    const adverseReturn=side*btc.ret;
    const adverseFlow=side*btc.imbalance;
    const evidence={btcReturn:btc.ret,btcFlow:btc.imbalance,threshold};
    if(adverseReturn>-threshold||adverseFlow>-.08){
      reset(symbol);return {...evidence,confirmed:false,reason:'BTC_NOT_CONFIRMED'};
    }
    const previous=pending.get(symbol);
    if(!previous||previous.openedAt!==openedAt||now<=previous.lastAt||now-previous.lastAt>12_000){
      pending.set(symbol,{openedAt,firstAt:now,lastAt:now,samples:1});
      return {...evidence,confirmed:false,reason:'BTC_CONFIRMING',samples:1,seconds:0};
    }
    const next={...previous,lastAt:now,samples:previous.samples+1};
    pending.set(symbol,next);
    const seconds=(now-next.firstAt)/1000;
    return {...evidence,confirmed:next.samples>=3&&seconds>=15,
      reason:next.samples>=3&&seconds>=15?'BTC_CONFIRMED_REVERSAL':'BTC_CONFIRMING',
      samples:next.samples,seconds};
  }
  return {observe,reset};
}
