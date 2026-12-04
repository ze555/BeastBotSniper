import {useEffect,useState} from "react";
type Row={symbol:string;direction:string;entryTime:string;exitTime?:string;exitReason?:string;pnl:number;spot:{allow:boolean|null;reason:string}};
type Book={enabled?:boolean;startingBalance:number;balance:number;realizedNet:number;unrealizedNet:number;open:Row[];closed:Row[];countClosed:number;totalOpened:number};
const asUsd=(n:number)=>new Intl.NumberFormat("en",{style:"currency",currency:"USD"}).format(n);
export function AdvisoryPaperPanel(){
  const [book,setBook]=useState<Book|null>(null);
  useEffect(()=>{
    let keep=true;
    const refresh=async()=>{
      try{const r=await fetch("/api/paper/spot-advisory");if(!r.ok)return;
        const b=await r.json();if(keep&&b.enabled!==false&&Array.isArray(b.open))setBook(b);
      }catch{/* Keep the last verified snapshot while the service is reconnecting. */}
    };
    void refresh();const timer=setInterval(()=>void refresh(),12000);
    return()=>{keep=false;clearInterval(timer);};
  },[]);
  if(!book)return null;
  const rows=[...book.open,...book.closed.slice(0,12)];
  return <section className="rounded-xl border border-sky-700/50 bg-slate-900 p-4 space-y-3">
    <div>
      <h2 className="text-sky-300 font-bold">المسار الورقي الموازي</h2>
      <p className="text-xs text-slate-400">دفتر مستقل. السبوت للتسجيل فقط ولا يمنع الدخول. الأرقام لا تمثّل تداولاً حقيقياً.</p>
    </div>
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
      <span>الرصيد: <b dir="ltr">{asUsd(book.balance)}</b></span>
      <span>المحقّق بعد الرسوم: <b dir="ltr">{asUsd(book.realizedNet)}</b></span>
      <span>العائم: <b dir="ltr">{asUsd(book.unrealizedNet)}</b></span>
      <span>مفتوحة: <b>{book.open.length}</b></span><span>مغلقة: <b>{book.countClosed}</b></span>
    </div>
    {rows.length===0?<p className="text-xs text-slate-400">لم تُفتح صفقة بعد. ينتظر المسار إشارة ساعة وسعر تنفيذ صالحاً.</p>:
      <ul className="divide-y divide-slate-800 text-sm">
      {rows.map(t=><li key={t.symbol+t.entryTime} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
        <strong dir="ltr">{t.symbol} {t.direction}</strong>
        <span>{t.exitTime?"مغلقة":"مفتوحة"}</span><span dir="ltr">{asUsd(t.pnl)}</span>
        <span title={t.spot.reason} className="text-slate-400 text-xs">{t.spot.allow===true?"السبوت أكّد":t.spot.allow===false?"السبوت لم يؤكد":"لم يُفحص السبوت"}</span>
      </li>)}
      </ul>}
  </section>;
}
