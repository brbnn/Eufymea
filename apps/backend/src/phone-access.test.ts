import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { once } from "node:events";
import { PhonePairing, samePhoneOrigin, page } from "./phone-access.js";

test("pairing HTML preserves same-origin form POSTs without sharing a cross-site referrer", async () => {
  const app = express();
  app.get("/", (_req, res) => page(res, "Pair", '<form method="post"></form>'));
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const r = await fetch(`http://127.0.0.1:${addr.port}/`);
    assert.equal(r.headers.get("referrer-policy"), "same-origin");
    assert.match(await r.text(), /<form method="post"/);
  } finally { server.close(); server.closeAllConnections(); }
});

test("one-use pairings survive adding another browser and restarting until explicitly revoked", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eufymea-pair-test-"));
  try {
    const pairing = new PhonePairing(dir);
    assert.equal(pairing.exchange("00000000"), null);
    const first = pairing.issue();
    const token = pairing.exchange(first)!;
    assert.ok(token);
    assert.equal(pairing.exchange(first), null);
    assert.ok(new PhonePairing(dir).authorized("__Host-eufymea=" + token));
    const second = pairing.exchange(pairing.issue())!;
    assert.ok(pairing.authorized("__Host-eufymea=" + token));
    const restarted = new PhonePairing(dir);
    for (const id of [token,second]) {
      assert.ok(restarted.authorized("__Host-eufymea=" + id));
      assert.ok(!fs.readFileSync(path.join(dir,"paired.sha256"),"utf8").includes(id));
    }
    assert.ok(pairing.authorized("__Host-eufymea=" + second));
    pairing.revoke();
    assert.ok(!new PhonePairing(dir).authorized("__Host-eufymea=" + token));
    assert.ok(!pairing.authorized("__Host-eufymea=" + second));
    const limited = pairing.issue();
    for (let i=0;i<5;i++) pairing.exchange("bad");
    assert.equal(pairing.exchange(limited), null);
  } finally { fs.rmSync(dir, {recursive:true,force:true}); }
});

test("a valid dashboard visit renews a secure credential, never an unknown or revoked cookie", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eufymea-renew-test-"));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const pairing = new PhonePairing(dir);
  const token = pairing.exchange(pairing.issue())!;
  const app = express();
  app.get("/", (req,res) => res.sendStatus(pairing.authorized(req.headers.cookie,res) ? 200 : 401));
  const server = app.listen(0,"127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server,"listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const visit = (value:string) => fetch("http://127.0.0.1:"+addr.port+"/",{headers:{cookie:"__Host-eufymea="+value}});
  const response = await visit(token);
  const renewed = response.headers.get("set-cookie") ?? "";
  assert.ok(renewed.startsWith("__Host-eufymea="+token+";"));
  for (const field of ["Max-Age=34560000","Path=/","HttpOnly","Secure","SameSite=Strict"]) assert.ok(renewed.includes(field));
  assert.equal((await visit("0".repeat(64))).headers.get("set-cookie"),null);
  pairing.revoke();
  assert.equal((await visit(token)).headers.get("set-cookie"),null);
});

test("phone origin checks reject a foreign Host, cross-site forms and originless writes", () => {
  const origin="https://192.168.1.2:4174", host="192.168.1.2:4174";
  assert.ok(samePhoneOrigin(origin, "GET", {host}));
  assert.ok(samePhoneOrigin(origin, "POST", {host,origin}));
  assert.ok(!samePhoneOrigin(origin, "POST", {host}));
  assert.ok(!samePhoneOrigin(origin, "POST", {host,origin:"null"}));
  assert.ok(!samePhoneOrigin(origin, "POST", {host,origin:"https://other.invalid"}));
  assert.ok(!samePhoneOrigin(origin, "GET", {host:"other.invalid"}));
});
