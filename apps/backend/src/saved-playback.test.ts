import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { savedPlayback } from "./saved-playback.js";

test("saved-video HTTP: seek by suffix, clamp the end, reject unsatisfiable ranges, and save complete bytes", async (t) => {
  const express = (await import("express")).default;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"eufymea-playback-"));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const file = path.join(dir,"1.mp4");
  const bytes = Buffer.from("0123456789");
  await fs.writeFile(file,bytes);
  const app = express();
  app.set("env","test");
  app.get("/api/recordings/:recordId/play",savedPlayback(async id => id === 1 ? {
    downloaded_path:file,start_time:"2026-07-20T12:00:00Z",has_person:true,
  } : null));
  const server = app.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => new Promise<void>((resolve,reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api/recordings/1/play`;
  for (const [range,body,header] of [["bytes=-3","789","7-9"],["bytes=4-20","456789","4-9"],["bytes=1-2","12","1-2"]]) {
    const res = await fetch(url,{headers:{Range:range}});
    assert.equal(res.status,206);
    assert.equal(res.headers.get("content-range"),`bytes ${header}/10`);
    assert.equal(await res.text(),body);
  }
  const invalid = await fetch(url,{headers:{Range:"bytes=10-"}});
  assert.equal(invalid.status,416);
  assert.equal(invalid.headers.get("content-range"),"bytes */10");
  await invalid.arrayBuffer();
  const head = await fetch(url,{method:"HEAD"});
  assert.equal(head.status,200);
  assert.equal(head.headers.get("content-length"),"10");
  assert.equal(await head.text(),"");
  const save = await fetch(url+"?download=1");
  assert.match(save.headers.get("content-disposition") ?? "",/attachment;.*\.mp4/);
  assert.deepEqual(Buffer.from(await save.arrayBuffer()),bytes);
  await fs.unlink(file);
  const missing = await fetch(url+"?download=1");
  assert.equal(missing.status,404);
  assert.equal(missing.headers.get("content-disposition"), null);
  assert.equal((await missing.json()).error,"file_missing");
});
