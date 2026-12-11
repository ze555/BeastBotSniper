const F='https://fapi.binance.com';
export function coalesce(read,clock=Date.now){
 const cache=new Map();
 return (host,path,params={})=>{
  const now=clock(), key=host+path+JSON.stringify(params);
  for(const [k,v] of cache)if(v.until<=now)cache.delete(k);
  if(cache.has(key))return cache.get(key).request;
  const request=Promise.resolve().then(()=>read(host,path,params));
  cache.set(key,{request,until:now+1800});return request;
 };
}
export function openInterestSampler(symbols,read,clock=Date.now) {
 const history=new Map();let timer=null,busy=false,i=0;
 async function sample(){
  if(busy)return;
  busy=true;
  const symbol=symbols[i++%symbols.length];
  try{
   const x=await read(F,'/fapi/v1/openInterest',{symbol});
   const now=clock(),t=+x.time,v=+x.openInterest;
   if(x.symbol!==symbol||!Number.isFinite(t)||!Number.isFinite(v)||v<=0||now-t>6000||t>now+2000)return;
   const a=history.get(symbol)??[];
   if(!a.length||t>a.at(-1).t)history.set(symbol,[...a,{t,v}].slice(-3));
  }catch{}finally{busy=false;}
 }
 return {start(){if(!timer){void sample();timer=setInterval(()=>void sample(),5000);timer.unref?.();}},
  stop(){clearInterval(timer);timer=null;}, quote(symbol,now=clock()){
   const a=history.get(symbol);if(a?.length!==3||now-a[2].t>90_000||a[2].t-a[1].t>110_000||a[1].t-a[0].t>110_000)return null;
   const cur=a[2].v/a[1].v-1,prev=a[1].v/a[0].v-1;
   return {at:a[2].t,change:cur,accel:cur-prev*.5};
  }};
}
