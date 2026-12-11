// Research-only BTC reversal guard for the BASIC EPDE paper ledger.
// V1 remains the default; V2 requires EPDE_BTC_GUARD_V2=1.
// Both versions fail closed to NO NEW EXIT on missing market observations.
const finite=(...xs)=>xs.every(Number.isFinite);
export function createBtcReversalGuard({version=1}={}){
  const pending=new Map();
  function reset(symbol){pending.delete(symbol);}
  function observe(symbol,side,openedAt,btc,atr,now,asset=null){
    if(!symbol||!finite(side,openedAt,now)||![-1,1].includes(side)||
       !btc||!finite(btc.ret,btc.imbalance,btc.price,atr)||btc.price<=0||atr<=0){
      reset(symbol);return {confirmed:false,reason:'BTC_DATA_UNAVAILABLE',version};
    }
    const threshold=version===2?Math.max(.002,.75*atr/btc.price):Math.max(.0015,.5*atr/btc.price);
    const alertThreshold=version===2?Math.max(.0015,.5*atr/btc.price):threshold;
    const adverseReturn=-side*btc.ret, adverseFlow=-side*btc.imbalance;
    const evidence={btcReturn:btc.ret,btcFlow:btc.imbalance,threshold,alertThreshold,version};
    if(version===2){
      if(adverseReturn<alertThreshold){
        reset(symbol);return {...evidence,confirmed:false,reason:'BTC_NO_ALERT'};
      }
      if(adverseReturn<threshold||adverseFlow<.12){
        reset(symbol);return {...evidence,confirmed:false,reason:'BTC_WARNING_ONLY'};
      }
      if(!asset||!finite(asset.price,asset.atr,asset.ret,asset.spot,asset.futures)||
         asset.price<=0||asset.atr<=0){
        reset(symbol);return {...evidence,confirmed:false,reason:'ALT_DATA_UNAVAILABLE'};
      }
      // Price, spot aggressors, and futures aggressors: require two of three.
      const priceAdverse=-side*asset.ret>=.3*asset.atr/asset.price;
      const spotAdverse=-side*asset.spot>=.10;
      const futuresAdverse=-side*asset.futures>=.10;
      const confirmations=Number(priceAdverse)+Number(spotAdverse)+Number(futuresAdverse);
      evidence.altConfirmation={priceAdverse,spotAdverse,futuresAdverse,count:confirmations};
      if(confirmations<2){
        reset(symbol);return {...evidence,confirmed:false,reason:'ALT_NOT_CONFIRMED'};
      }
    }else if(adverseReturn<threshold||adverseFlow<.08){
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
    const confirmed=next.samples>=3&&seconds>=15;
    return {...evidence,confirmed,
      reason:confirmed?'BTC_CONFIRMED_REVERSAL':'BTC_CONFIRMING',
      samples:next.samples,seconds};
  }
  return {observe,reset};
}
