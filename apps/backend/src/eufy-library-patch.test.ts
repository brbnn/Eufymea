import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const installedSession = path.join(root, "node_modules", "eufy-security-client", "build", "p2p", "session.js");
const persistentPatch = path.join(root, "patches", "eufy-security-client+3.7.2.patch");

test("installed Eufy parser accepts crop rows that omit event_time", () => {
  const source = fs.readFileSync(installedSession, "utf8");
  assert.match(source, /event_time: parse\(tableRecord\.event_time \?\? tableRecord\.start_time/);
  assert.match(source, /const __dbCmd = Number\(databaseResponse\.cmd\)/);
});

test("Eufy parser fixes are persisted through patch-package", () => {
  const patch = fs.readFileSync(persistentPatch, "utf8");
  assert.match(patch, /event_time: parse\(tableRecord\.event_time \?\? tableRecord\.start_time/);
  assert.match(patch, /const __dbCmd = Number\(databaseResponse\.cmd\)/);
});
