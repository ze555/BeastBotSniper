export const EPDE_HTML=String.raw`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BeastBot EPDE | ورقي</title>
<style>
:root{color-scheme:dark}body{font:16px system-ui,sans-serif;background:#091321;color:#ebf2ff;max-width:1150px;margin:auto;padding:22px}a{color:#91cbff}h1{margin-bottom:4px}.sub{color:#a6b9ce}section{background:#132238;border:1px solid #244260;border-radius:12px;margin:16px 0;padding:14px}dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px}dt,th{color:#a6b9ce}dd{margin:5px 0;font-size:19px}.scroll{overflow:auto}table{width:100%;border-collapse:collapse;white-space:nowrap}td,th{text-align:right;padding:8px;border-bottom:1px solid #29425c}bdi{font-variant-numeric:tabular-nums}button{padding:6px 12px;margin:6px}
</style><header><a href="/">← محافظ BAIE</a><h1>EPDE | كشف الضغط المبكر</h1><p class="sub">تداول ورقي ببيانات Binance العامة، بدون أوامر حقيقية. درجة الإشارة ليست احتمال ربح.</p><p><a href="/epde">EPDE LONG + SHORT</a> · <a href="/epde?engine=short">محفظة EPDE SHORT</a> · <a href="/epde?engine=ai">Adaptive AI</a> · <a href="/epde?engine=sigma">EPDE Sigma Shadow (نفس الدخول)</a></p><p id="health" aria-live="polite">جاري التحميل…</p></header>
<section><h2>مقارنة المحركات الأربعة</h2><p class="sub">تواريخ البداية مختلفة؛ الربح التراكمي ليس اختباراً زمنياً متطابقاً.</p><div class="scroll"><table><thead><tr><th>المحرك</th><th>البداية</th><th>صافي المحقق</th><th>القيمة</th><th>الصفقات</th><th>النجاح</th><th>PF</th><th>الهبوط</th><th>حالة السوق</th></tr></thead><tbody id="comparison"></tbody></table></div><p id="matched" class="sub">المحرك الرابع يقارن الصفقات ذات الدخول المتطابق؛ يبدأ بالمراكز الجديدة فقط.</p><p id="brain" class="sub"></p><div class="scroll"><table><thead><tr><th>النموذج</th><th>عينات 5د</th><th>عينات 15د</th><th>صافي تقييم LONG 15د (bps)</th><th>صافي تقييم SHORT 15د (bps)</th><th>جاهزية</th></tr></thead><tbody id="experts"></tbody></table></div></section><section><h2>المحفظة المستقلة</h2><dl id="stats"></dl><p class="sub">رصيد البداية 1,000 USDT. إعداد المحاكاة: رافعة 10x، حتى 10 صفقات، ورسوم/انزلاق تقديريان. لا يشمل التنفيذ المحاكى ملء الأوامر أو تصفية المنصة الفعلية.</p></section>
<section><h2>قرارات المسح</h2><div class="scroll"><table><thead><tr><th>العملة</th><th>المرحلة</th><th>الاتجاه</th><th>LONG</th><th>SHORT</th><th>نوع الحركة</th><th>القرار</th><th>تدفق Spot</th><th>تدفق Futures</th><th>تسارع OI</th><th>الحجم النسبي</th><th>AI LONG 15د (bps)</th><th>AI SHORT 15د (bps)</th><th>النموذج المختار</th></tr></thead><tbody id="signals"></tbody></table></div></section>
<section><h2>الصفقات المفتوحة</h2><div class="scroll"><table><thead><tr><th>العملة</th><th>الاتجاه</th><th>الدخول</th><th>الوقف</th><th>الهامش</th><th>الموجة</th><th>الوقت</th></tr></thead><tbody id="positions"></tbody></table></div></section>
<section><h2>سجل الصفقات المغلقة</h2><div class="scroll"><table><thead><tr><th>العملة</th><th>الاتجاه</th><th>الدخول</th><th>الخروج</th><th>الصافي</th><th>الرسوم</th><th>التمويل</th><th>السبب</th><th>الوقت</th></tr></thead><tbody id="closed"></tbody></table></div><button id="prev">السابق</button><span id="page"></span><button id="next">التالي</button></section>
<script>
const $=k=>document.getElementById(k);
const fmt=(v,d=2)=>Number.isFinite(v)?v.toLocaleString('en-US',{maximumFractionDigits:d}):'—';
const pct=v=>Number.isFinite(v)?fmt(v*100)+'%':'—';
const time=v=>Number.isFinite(v)?new Date(v).toLocaleString('ar-LY',{timeZone:'Africa/Tripoli'}):'—';
const phase={WARMING:'معايرة',WATCH:'مراقبة',FORMING:'تشكّل',PRESSURE:'ضغط',TRIGGERED:'إشارة دخول',DATA_UNAVAILABLE:'بيانات غير مكتملة'};
const reasons={SHORT_ONLY_ACCOUNT:'محفظة شورت فقط',NO_RECENT_COMPRESSION:'لا انضغاط قريب',OI_NOT_EXPANDING:'تسارع OI غير كافٍ',SPOT_FUTURES_NOT_ALIGNED:'اختلاف تدفق السبوت والعقود',PRICE_NOT_TRIGGERED:'السعر لم يكسر المستوى',REGIME_OR_FUNDING_CONFLICT:'تعارض السوق أو التمويل',WEAK_PARTICIPATION:'مشاركة ضعيفة',PAPER_OPEN:'فتح ورقي',STALE_OR_ALREADY_REVIEWED:'إشارة سبق تقييمها',WIDE_SPREAD:'فرق سعر مرتفع',CHASE_RISK:'السعر تجاوز منطقة الدخول',COST_OR_VOLATILITY:'التكلفة أو التذبذب خارج الحدود',CAPITAL_OR_DEPTH_LIMIT:'الهامش أو السيولة لا يكفيان',POSITION_LIMIT:'حد الصفقات',WAIT_FOR_DATA_OR_FUNDING:'انتظار البيانات أو التمويل',QUOTE_UNAVAILABLE:'تسعير غير متاح',MISSING_OR_STALE_INPUT:'بيانات ناقصة أو قديمة',MANAGING:'متابعة الصفقة',WAITING:'انتظار',STOP:'وقف الخسارة',TRAIL_STOP:'وقف متحرك',FLOW_REVERSAL:'انعكاس التدفق',TIME_LIMIT:'انتهت مدة الصفقة',SHADOW_HARD_STOP:'وقف أمان أصلي',SHADOW_TIME_LIMIT:'انتهاء مدة المقارنة',SIGMA_EMERGENCY_EXIT:'تراجع معياري حاد',SYSTEMIC_AVWAP_EXIT:'هبوط سوقي مؤكد وVWAP',SYSTEMIC_PROTECT_THIRD:'حماية ثلث الربح',IDIOSYNCRATIC_HALF:'خروج نصف بسبب حركة خاصة'};
function grid(id,rows,width){
 const body=$(id);body.replaceChildren();
 if(!rows.length){const td=body.insertRow().insertCell();td.colSpan=width;td.textContent='لا توجد سجلات بعد';}
 for(const row of rows){const tr=body.insertRow();for(const v of row){const td=tr.insertCell(), b=document.createElement('bdi');b.textContent=v??'—';td.append(b);}}
}
const engine=new URLSearchParams(location.search).get('engine'),short=engine==='short',ai=engine==='ai',sigma=engine==='sigma',suffix=short?'engine=short':ai?'engine=ai':sigma?'engine=sigma':'';
let page=0,busy=false;
async function refresh(){
 if(busy)return;busy=true;
 try{
 const a=await fetch('/api/epde'+(suffix?'?'+suffix:''),{cache:'no-store'}),d=await a.json();if(!a.ok)throw Error(d.error||'HTTP '+a.status);
 $('health').textContent=(d.phase==='SCANNING'?'المسح شغّال':'بانتظار بيانات كافية')+' | '+(d.feed||'')+' | آخر بيانات مكتملة: '+time(d.lastSuccess)+(d.error?' | '+d.error:'')+(d.fundingPending?' | الإغلاقات والأرقام مؤقتة لحين تسوية التمويل':'');
 const comp=await fetch('/api/epde/compare',{cache:'no-store'}).then(r=>r.json());
 grid('comparison',(comp.engines||[]).map((e,i)=>e?[e.engine,time(e.startedAt),fmt(e.netPnl),fmt(e.equityBeforeUnsettledFunding),e.closed,e.closed?pct(e.wins/e.closed):'—',fmt(e.profitFactor),fmt(e.approximateMaxDrawdown),e.phase]:[['EPDE','SHORT','Adaptive AI','EPDE Sigma Shadow'][i],'—','—','—','—','—','—','—',comp.errors?.[i]||'غير متاح']),9);
 const sigmaStatus=comp.engines?.[3];
 $('matched').textContent=sigmaStatus?'Sigma Shadow | أزواج مكتملة ومتطابقة: '+fmt(sigmaStatus.matchedCount,0)+' | صافي الأصل: '+fmt(sigmaStatus.matchedBaselineNet)+' USDT | صافي سيجما: '+fmt(sigmaStatus.matchedShadowNet)+' USDT | الفرق: '+fmt(sigmaStatus.matchedDifference)+' USDT | تمويل معلّق: '+fmt(sigmaStatus.fundingPending,0):'محرك Sigma Shadow غير متاح';
 const b=comp.engines?.[2]?.onlineLearning;$('brain').textContent=b?'AI: فرص مرصودة '+b.observed+' | عينات 5د '+b.horizons[5].long.n+' | 15د '+b.horizons[15].long.n+' | جاهزية '+(b.horizons[5].long.ready&&b.horizons[15].long.ready?'LONG ':'')+(b.horizons[5].short.ready&&b.horizons[15].short.ready?'SHORT':''):'AI: غير متاح';
 grid('experts',Object.entries(b?.experts||{}).map(([k,v])=>[k,v[5].long.n,v[15].long.n,fmt(v[15].long.evalMean),fmt(v[15].short.evalMean),(v[5].long.ready&&v[15].long.ready?'LONG ':'')+(v[5].short.ready&&v[15].short.ready?'SHORT':'')||'تعلم']),6);
 $('stats').replaceChildren();
 for(const [title,v] of [['الرصيد المحقق',fmt(d.realizedBalance)],['صافي المحقق',fmt(d.netPnl)],['القيمة التقديرية قبل أي تمويل غير مسوّى',fmt(d.equityBeforeUnsettledFunding)],['مفتوحة / مغلقة',d.positions.length+' / '+d.closed],['ربحية/خسارة إجمالية (PF)',fmt(d.profitFactor)],['أكبر هبوط تقديري',fmt(d.approximateMaxDrawdown)],['تسعير حديث',d.freshQuotes.length+' / '+d.watch.length]]){
  const el=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=title;dd.textContent=v;el.append(dt,dd);$('stats').append(el);}
 grid('signals',d.watch.map(s=>{const x=d.decisions[s]||{};return [s,phase[x.phase]||x.phase,x.direction,x.longScore??(x.direction==='LONG'?x.score:null),x.shortScore??(x.direction==='SHORT'?x.score:null),x.kind,reasons[x.action]||x.action,pct(x.spot),pct(x.futures),pct(x.oiAcceleration),fmt(x.rvol),fmt(x.projections?.[15]?.long),fmt(x.projections?.[15]?.short),x.expert];}),14);
 grid('positions',d.positions.map(p=>[p.symbol,p.side>0?'LONG':'SHORT',fmt(p.entry,8),fmt(p.stop,8),fmt(p.margin),p.lifecycle,time(p.openedAt)]),7);
 const cur=page,r=await fetch('/api/epde/trades?page='+cur+(suffix?'&'+suffix:''),{cache:'no-store'});if(!r.ok)throw Error('تعذر تحميل سجل الصفقات');
 const h=await r.json();
 if(cur===page){grid('closed',h.trades.map(p=>[p.symbol,p.side>0?'LONG':'SHORT',fmt(p.entry,8),fmt(p.exit,8),fmt(p.pnl)+(p.fundingPending?' (مؤقت)':''),fmt(p.fees),fmt(p.funding),reasons[p.reason]||p.reason,time(p.closedAt)]),9);
 $('page').textContent=(page+1)+' / '+Math.max(1,Math.ceil(h.total/25));$('prev').disabled=page<=0;$('next').disabled=(page+1)*25>=h.total;}
 }catch(e){$('health').textContent='تعذر التحديث · '+e.message;}finally{busy=false;}
}
$('prev').onclick=()=>{if(!busy&&page>0){page--;void refresh();}};$('next').onclick=()=>{if(!busy){page++;void refresh();}};void refresh();setInterval(refresh,12000);
</script></html>`;
