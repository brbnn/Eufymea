// The temporary issuer key is encrypted with a password held only in memory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {generateKeyPairSync, randomBytes, X509Certificate} from "node:crypto";
import {execFileSync} from "node:child_process";
import {isIPv4} from "node:net";

const ip=process.argv[2];
if (!isIPv4(ip ?? "") || !/^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip) ||
    !Object.values(os.networkInterfaces()).flat().some(i=>i?.address===ip && !i.internal)) throw Error("Pass this laptop's current private Wi-Fi IPv4 address.");
const data=fileURLToPath(new URL("../apps/backend/data/",import.meta.url));
fs.mkdirSync(data,{recursive:true});
const destination=path.join(data,"phone-access");
if(fs.existsSync(destination)) throw Error("Phone access already exists; existing keys were left untouched.");
const stage=fs.mkdtempSync(path.join(data,".phone-setup-"));
const gitSsl=path.join(process.env.ProgramFiles || "C:/Program Files","Git/mingw64/bin/openssl.exe");
const ssl=process.platform==="win32" && fs.existsSync(gitSsl) ? gitSsl : "openssl";
function run(args,input) {execFileSync(ssl,args,{cwd:stage,input,stdio:["pipe","pipe","pipe"]});}
function privateKey() {return generateKeyPairSync("ec",{namedCurve:"prime256v1"}).privateKey.export({format:"pem",type:"pkcs8"});}
try {
  const pass=randomBytes(32).toString("hex");
  fs.writeFileSync(path.join(stage,"issuer.enc"),generateKeyPairSync("ec",{namedCurve:"prime256v1"}).privateKey.export({format:"pem",type:"pkcs8",cipher:"aes-256-cbc",passphrase:pass}),{mode:0o600});
  run(["req","-new","-x509","-sha256","-days","366","-key","issuer.enc","-passin","stdin","-subj","/CN=Eufymea Phone Access CA",
    "-addext","basicConstraints=critical,CA:TRUE,pathlen:0","-addext","keyUsage=critical,keyCertSign,cRLSign",
    "-out","Eufymea-phone-CA.crt"],pass+"\n");
  fs.writeFileSync(path.join(stage,"server.key"),privateKey(),{mode:0o600});
  run(["req","-new","-key","server.key","-subj","/CN=Eufymea Wi-Fi","-out","leaf.csr"]);
  fs.writeFileSync(path.join(stage,"leaf.ext"),`basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:${ip}\n`);
  run(["x509","-req","-in","leaf.csr","-CA","Eufymea-phone-CA.crt","-CAkey","issuer.enc","-passin","stdin","-set_serial","0x"+randomBytes(16).toString("hex"),
    "-days","365","-sha256","-extfile","leaf.ext","-out","server.crt"],pass+"\n");
  fs.unlinkSync(path.join(stage,"issuer.enc"));
  run(["verify","-CAfile","Eufymea-phone-CA.crt","-verify_ip",ip,"-purpose","sslserver","server.crt"]);
  fs.unlinkSync(path.join(stage,"leaf.csr"));fs.unlinkSync(path.join(stage,"leaf.ext"));
  fs.writeFileSync(path.join(stage,"address"),ip);
  fs.renameSync(stage,destination);
  console.log("Wi-Fi URL: https://"+ip+":4174  |  Laptop setup: http://127.0.0.1:4173/phone-access");
  console.log("Public certificate SHA-256:",new X509Certificate(fs.readFileSync(path.join(destination,"Eufymea-phone-CA.crt"))).fingerprint256);
} finally {
  if(fs.existsSync(stage)) fs.rmSync(stage,{recursive:true,force:true});
}
