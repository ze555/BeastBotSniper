import express from "express";
import {sawRunArchives,sawRunArchive} from "./src/lib/sawStore.mjs";
import path from "node:path";
import {startSaw,stopSaw,sawStatus,sawConfig,sawTrades,authorizeSaw} from "./src/lib/sawRuntime.mjs";
import {initializePersistence,retireLegacyState,listPaperRuns,getPaperRun,replayEvents,closePersistence} from "./src/lib/durableStore.js";
async function main(){const app=express();app.use(express.json({limit:"32kb"}));app.use("/api",(_req,res,next)=>{res.setHeader("Cache-Control","no-store");next();});
 if(!await initializePersistence())throw Error("Persistent volume required");
 await retireLegacyState();await startSaw();
 app.get("/api/health",(_req,res)=>{const s=sawStatus();res.json({status:s.running?"ok":"error",strategy:"BEAST_SAW_PAPER",mode:"PAPER",legacyEnginesEnabled:false,engine:s.health,storage:s.storage});});
 app.get("/api/saw/status",(_req,res)=>res.json(sawStatus()));
 app.post("/api/saw/config",async(req,res)=>{if(!authorizeSaw(req))return res.status(403).json({error:"Admin authorization required"});try{res.json(await sawConfig(req.body||{}));}catch(e:any){res.status(400).json({error:String(e?.message||e)});}});
 app.get("/api/saw/trades",(req,res)=>res.json(sawTrades({wallet:String(req.query.wallet||""),status:req.query.status==="OPEN"?"OPEN":"CLOSED",search:String(req.query.search||"").slice(0,50),side:String(req.query.side||""),offset:Math.max(0,Math.floor(Number(req.query.offset)||0)),limit:Math.max(1,Math.min(200,Math.floor(Number(req.query.limit)||50)))})));
 app.get("/api/paper/runs",async(req,res)=>{try{res.json({runs:await listPaperRuns(Number(req.query.limit)||50,Number(req.query.offset)||0)});}catch(e:any){res.status(500).json({error:e.message});}});
 app.get("/api/paper/runs/:id",async(req,res)=>{try{const run=await getPaperRun(req.params.id);if(!run)return res.status(404).json({error:"Not found"});res.json(run);}catch(e:any){res.status(500).json({error:e.message});}});
 app.get("/api/paper/runs/:id/trades",async(req,res)=>{try{const run=await getPaperRun(req.params.id);if(!run)return res.status(404).json({error:"Not found"});res.json(await replayEvents({kind:"paper_trade_close",afterId:Math.max(Number(run.replayStartId)||0,Number(req.query.afterId)||0),throughId:Number(run.replayEndId)||0,limit:Math.max(1,Math.min(200,Number(req.query.limit)||100))}));}catch(e:any){res.status(500).json({error:e.message});}});
 app.get("/api/saw/archive",async(_req,res)=>{try{res.json({runs:await sawRunArchives()});}catch(e:any){res.status(500).json({error:e.message});}});
 app.get("/api/saw/archive/:id",async(req,res)=>{try{const a=await sawRunArchive(req.params.id);if(!a)return res.status(404).json({error:"Not found"});res.json(a);}catch(e:any){res.status(500).json({error:e.message});}});
 app.use("/api",(_req,res)=>res.status(404).json({error:"Unknown or retired API"}));
 if(process.env.NODE_ENV!=="production"){const {createServer}=await import("vite");const vite=await createServer({server:{middlewareMode:true},appType:"spa"});app.use(vite.middlewares);}else{const dist=path.join(process.cwd(),"dist");app.use(express.static(dist));app.get("*",(_req,res)=>res.sendFile(path.join(dist,"index.html")));}
 const server=app.listen(Number(process.env.PORT||3000),"0.0.0.0",()=>console.log("[SAW] Server ready; legacy engine removed"));
 let stopping=false;const shutdown=async()=>{if(stopping)return;stopping=true;server.close();try{await stopSaw();await closePersistence();process.exit(0);}catch(e){console.error(e);process.exit(1);}};process.once("SIGTERM",()=>void shutdown());process.once("SIGINT",()=>void shutdown());}
main().catch(e=>{console.error(e);process.exit(1);});
