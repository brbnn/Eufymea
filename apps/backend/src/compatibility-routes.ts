import express, { type RequestHandler } from "express";
import { raceWithAbort } from "./operation-control.js";
import { discover } from "./compatibility.js";

export function compatibilityRoutes(busy:()=>boolean, find = discover) {
  const router = express.Router();
  let active = false;
  let competing = 0;
  let session: { owner:string; until:number; list:Awaited<ReturnType<typeof discover>> } | undefined;
  let expiry:NodeJS.Timeout;
  const clear = () => { clearTimeout(expiry); session = undefined; };
  const guard:RequestHandler = (req,res,next) => {
    const path = req.path.toLowerCase();
    if (!path.startsWith("/api/") || (req.method === "GET" && !path.includes("thumbnail") &&
        req.query.analyze !== "laptop")) return next();
    if (active) {
      res.status(409).json({error:"busy",message:"Finish the camera check first."});
      return;
    }
    competing++;
    res.once("close",()=>{ competing--; });
    next();
  };
  router.use((req,res,next)=>{
    res.set("Cache-Control","no-store");
    if (req.method !== "POST") return res.sendStatus(405);
    if (!["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "") ||
        req.headers.origin !== "http://"+req.headers.host || req.originalUrl.includes("?")) return res.sendStatus(403);
    next();
  });
  router.post("/",express.json({limit:"1kb"}),async (req,res)=>{
    const {action,choice} = req.body ?? {};
    const owner = (req as typeof req & {sessionToken?:string}).sessionToken || "";
    const keys = Object.keys(req.body ?? {}).sort().join(",");
    if (action === "discover" ? keys !== "action" :
        !["check","close"].includes(action) || keys !== "action,choice" || typeof choice !== "string") {
      return res.status(400).json({error:"invalid"});
    }
    if (active) return res.status(409).json({error:"busy"});
    if (action !== "discover") {
      if (!session || session.owner !== owner || Date.now() >= session.until ||
          !session.list.cameras.some(c=>c.choice === choice && (action === "close" || c.topology === "standalone"))) {
        return res.status(410).json({error:"expired"});
      }
      if (action === "close") { clear(); return res.sendStatus(204); }
    }
    if (competing || busy()) return res.status(409).json({error:"busy"});
    const selected = session;
    clear();
    active = true;
    const controller = new AbortController();
    const limit = action === "check" && selected ? Math.min(90000,selected.until-Date.now()) : 90000;
    const timer = setTimeout(()=>controller.abort(),limit);
    res.once("close",()=>{ if (!res.writableFinished) controller.abort(); });
    const signal = controller.signal;
    try {
      if (action === "check" && selected) {
        const outcome = await raceWithAbort(selected.list.check(choice,signal),signal);
        return res.json({outcome});
      }
      const list = await raceWithAbort(find(signal),signal);
      signal.throwIfAborted();
      if (list.cameras.length) {
        session = {owner,until:Date.now()+300000,list};
        expiry = setTimeout(clear,300000);
        expiry.unref();
      }
      res.json({cameras:list.cameras});
    } catch (error) {
      if (res.destroyed) return;
      if (signal.aborted) return res.status(504).json({error:"timeout"});
      if (error instanceof Error && error.message === "credentials") return res.status(400).json({error:"credentials"});
      res.status(422).json({error:action === "discover" ? "auth" : "offline"});
    } finally {
      clearTimeout(timer);
      active = false;
    }
  });
  router.use(((_err,_req,res,_next)=>{res.status(400).json({error:"invalid"});}) as express.ErrorRequestHandler);
  return {router,guard,isActive:():boolean=>active};
}
