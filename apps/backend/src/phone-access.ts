import { createHash, randomBytes, randomInt, timingSafeEqual, X509Certificate } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import path from "node:path";
import { isIPv4, type Socket } from "node:net";
import express, { type Express, type Response } from "express";

const cookie = "__Host-eufymea";
const remember = (res:Response, token:string) => res.cookie(cookie,token,{
  path:"/", secure:true, httpOnly:true, sameSite:"strict", maxAge:400*86400_000
});
const hash = (value:string) => createHash("sha256").update(value).digest("hex");
export class PhonePairing {
  private challenge: {code:string; until:number; attempts:number} | null = null;
  private file: string;
  private digests: Set<string>;
  constructor(dir:string) {
    this.file = path.join(dir,"paired.sha256");
    // The previous single-digest file is already a valid one-line list.
    const saved = fs.existsSync(this.file) ? fs.readFileSync(this.file,"utf8") : "";
    this.digests = new Set(saved.split(/\r?\n/).filter(s => /^[a-f0-9]{64}$/.test(s)));
  }
  issue() {
    const code = String(randomInt(100_000_000)).padStart(8,"0");
    this.challenge = {code, until:Date.now()+600_000, attempts:5};
    return code;
  }
  exchange(code:unknown) {
    const c = this.challenge;
    if (!c || Date.now() >= c.until || c.attempts <= 0) return null;
    c.attempts--;
    if (typeof code !== "string" || !/^\d{8}$/.test(code) || !timingSafeEqual(Buffer.from(code),Buffer.from(c.code))) return null;
    this.challenge = null;
    const token = randomBytes(32).toString("hex");
    const digest = hash(token);
    fs.writeFileSync(this.file + ".tmp",[...this.digests,digest].join("\n"),{mode:0o600});
    fs.renameSync(this.file + ".tmp",this.file);
    this.digests.add(digest);
    return token;
  }
  authorized(header = "", renew?:Response) {
    const token = header.split(";").map(s=>s.trim()).find(s=>s.startsWith(cookie+"="))?.slice(cookie.length+1);
    if (!token || !/^[a-f0-9]{64}$/.test(token) || !this.digests.has(hash(token))) return false;
    if (renew) remember(renew,token);
    return true;
  }
  revoke() { this.challenge = null; fs.rmSync(this.file,{force:true}); this.digests.clear(); }
}

export function samePhoneOrigin(origin:string, method:string, headers:IncomingHttpHeaders) {
  if (headers.host !== new URL(origin).host || (headers.origin && headers.origin !== origin)) return false;
  if (headers["sec-fetch-site"] === "cross-site" && headers["sec-fetch-mode"] !== "navigate") return false;
  return ["GET","HEAD"].includes(method) || headers.origin === origin;
}

export function page(res:Response,title:string,body:string) {
  res.set({"Cache-Control":"no-store","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'","Referrer-Policy":"same-origin"});
  res.type("html").send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>body{font:18px/1.5 system-ui;max-width:38em;margin:8vh auto;padding:0 1em;color:#e8eef5;background:#141a22}input,button{font:inherit;padding:.5em}a{color:#8ac8ff}code{font-size:1.2em}</style><h1>${title}</h1>${body}`);
}

export function configurePhone(desktop:Express, shared:Express, dir:string, desktopPort:number) {
  const config = path.join(dir,"address");
  if (desktopPort !== 4173 || !fs.existsSync(config)) return null;
  const ip = fs.readFileSync(config,"utf8").trim();
  if (!isIPv4(ip) || !/^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)) throw Error("Phone access requires a private IPv4 address");
  const origin = `https://${ip}:4174`;
  const ca = path.join(dir,"Eufymea-phone-CA.crt");
  const cert = fs.readFileSync(path.join(dir,"server.crt"));
  if (!new X509Certificate(cert).checkIP(ip)) throw Error("Phone TLS certificate does not match the Wi-Fi address");
  const pairing = new PhonePairing(dir);
  const phone = express();
  const server = https.createServer({cert,key:fs.readFileSync(path.join(dir,"server.key")),minVersion:"TLSv1.2"},phone);
  const sockets = new Set<Socket>();
  server.on("secureConnection",s=>{sockets.add(s);s.once("close",()=>sockets.delete(s));});
  const disconnect = (except?:Socket) => { for (const s of sockets) if (s !== except) s.destroy(); };
  const login = '<p>On your laptop, open Eufymea → Pair a phone → Get pairing code. Enter that code below.</p><form method="post" action="/phone/pair"><label>Pairing code <input name="code" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="one-time-code" required></label> <button>Pair this phone</button></form>';
  phone.use((req,res,next)=>{
    if (!samePhoneOrigin(origin,req.method,req.headers)) { res.sendStatus(403); return; }
    res.set({"Referrer-Policy":"same-origin","X-Frame-Options":"DENY","Cache-Control":"private, no-store"});
    next();
  });
  phone.post("/phone/pair",express.urlencoded({extended:false,limit:"1kb"}),(req,res)=>{
    const token = pairing.exchange(req.body?.code);
    if (!token) { page(res.status(403),"Pairing code not accepted","<p>Get a new code on the laptop, then try again.</p>"+login); return; }
    remember(res,token);
    res.redirect(303,"/");
  });
  phone.use((req,res,next)=>{
    const renew = req.method === "GET" && (req.path === "/" || req.path === "/api/status");
    if (pairing.authorized(req.headers.cookie,renew ? res : undefined)) {res.locals.phonePaired = true; next();return;}
    if (req.method === "GET" && req.path === "/") {page(res,"Pair your phone with Eufymea",login);return;}
    res.sendStatus(401);
  });
  phone.use(shared);

  desktop.use("/phone-access",(req,res,next)=>{
    const host=req.headers.host;
    if (!["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") ||
        ![`127.0.0.1:${desktopPort}`,`localhost:${desktopPort}`].includes(host ?? "") ||
        !samePhoneOrigin("http://"+host,req.method,req.headers)) {res.sendStatus(403);return;}
    next();
  });
  const controls = '<form method="post" action="/phone-access/code"><button>Get pairing code</button></form><p><a href="/">Back to recordings</a></p><p>Adding a browser keeps existing pairings. If a device is lost, disconnect all browsers and pair your trusted ones again.</p><form method="post" action="/phone-access/revoke"><button>Disconnect all paired browsers</button></form>';
  const instructions = `<p>1. <a href="/phone-access/certificate">Download the public Eufymea certificate</a> and transfer it to your phone. On Android, install it under <strong>Settings → Security → Install a certificate → CA certificate</strong>. Do not bypass Chrome’s certificate warning.</p><p>2. On the same Wi-Fi, open <strong>${origin}</strong> in your phone browser.</p><p>3. Get a code here and enter it on the phone. Pairing grants full camera and deletion controls.</p>`;
  desktop.get("/phone-access",(_req,res)=>page(res,"Pair a phone",instructions+controls));
  desktop.get("/phone-access/certificate",(_req,res)=>res.download(ca));
  desktop.post("/phone-access/code",(_req,res)=>page(res,"Phone pairing code",`<p><code>${pairing.issue()}</code> · valid for ten minutes, one use.</p>`+instructions+controls));
  desktop.post("/phone-access/revoke",(_req,res)=>{pairing.revoke();disconnect();page(res,"All paired browsers disconnected",controls);});
  server.on("error",(e:Error)=>console.error("Phone listener unavailable:",e.message));
  server.listen(4174,ip,()=>console.log("Paired phone access:",origin));
  return {server, acceptsUpgrade:(req:IncomingMessage)=>req.headers.origin === origin && samePhoneOrigin(origin,"GET",req.headers) && pairing.authorized(req.headers.cookie), disconnect};
}
