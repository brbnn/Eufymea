import assert from "node:assert/strict";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { APP_DATA_DIR } from "./app-paths.js";

test("clean desktop starts isolated and refuses unapproved cleanup", async t => {
  assert.ok(process.env.NODE_TEST_CONTEXT);
  assert.equal(path.dirname(path.dirname(APP_DATA_DIR)), os.tmpdir());
  for (const key of Object.keys(process.env)) if (key.startsWith("EUFY")) delete process.env[key];
  process.env.PORT = "0";
  const { server } = await import("./server.js");
  t.after(() => { server.close(); server.closeAllConnections(); });
  if (!server.listening) await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  assert.equal(addr.address, "127.0.0.1");
  assert.ok(![4173,4174].includes(addr.port));
  const base = `http://127.0.0.1:${addr.port}`;
  const read = (route:string) => fetch(base+route);
  assert.match(await (await read("/")).text(), /<title>Eufymea/);
  assert.deepEqual((await (await read("/api/recordings")).json()).recordings, []);
  assert.equal((await (await read("/api/status")).json()).runtime.deletion_enabled, false);
  assert.equal((await read("/phone-access")).status,503);
  const post = (route:string, origin:string) => fetch(base+route,{
    method:"POST", headers:{origin,"content-type":"application/json"},
    body:route.endsWith("01-02/delete") ? "{}" : '{"record_ids":[1]}'
  });
  const routes = ["/api/recording-selection/delete","/api/recording-days/2025-01-02/delete",
    "/api/recording-days/2025-01-02/selection-delete"];
  assert.equal((await post(routes[0],"https://example.invalid")).status,403);
  for (const route of routes) {
    const response = await post(route,base);
    assert.equal(response.status,409);
    assert.match((await response.json()).message,/Deletion disabled/);
  }
});
