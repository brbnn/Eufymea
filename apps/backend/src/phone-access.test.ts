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

test("only a currently issued one-use code can pair; a second pairing replaces the first", () => {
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
    assert.ok(!pairing.authorized("__Host-eufymea=" + token));
    assert.ok(pairing.authorized("__Host-eufymea=" + second));
    pairing.revoke();
    assert.ok(!pairing.authorized("__Host-eufymea=" + second));
    const limited = pairing.issue();
    for (let i=0;i<5;i++) pairing.exchange("bad");
    assert.equal(pairing.exchange(limited), null);
  } finally { fs.rmSync(dir, {recursive:true,force:true}); }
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
