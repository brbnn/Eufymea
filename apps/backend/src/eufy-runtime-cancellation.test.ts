import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { EufyRuntime } from "./eufy-runtime.js";
import { abortableDelay } from "./operation-control.js";
import { bus } from "./events.js";
import { APP_DATA_DIR, APP_DOWNLOADS_DIR, BACKEND_DIR } from "./app-paths.js";

if ([APP_DATA_DIR,APP_DOWNLOADS_DIR].some(dir => dir.startsWith(BACKEND_DIR+path.sep))) {
  throw new Error("Refusing to register camera simulations with production storage. Run with node --test.");
}

test("runtime test workers cannot open the production index or downloads", () => {
  for (const dir of [APP_DATA_DIR,APP_DOWNLOADS_DIR]) {
    assert.ok(!dir.startsWith(BACKEND_DIR+path.sep));
    assert.equal(path.dirname(path.dirname(dir)), os.tmpdir());
  }
});

const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "eufymea-runtime-test-"));
test.after(() => fs.rm(fixtureDir, { recursive: true, force: true }));

function testRuntime(): EufyRuntime {
  const runtime = new EufyRuntime(true);
  Object.assign(runtime, {
    writeSyncDiagnostic() {}, writeLiveDiagnostic() {}, writeDeleteDiagnostic() {},
    thumbFile: (id: number) => path.join(fixtureDir, `${id}.jpg`),
  });
  return runtime;
}

async function waitForPhase(runtime: EufyRuntime, phase: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (runtime.getSyncState().phase === phase) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Sync did not enter ${phase}`);
}

async function waitForDeleteTerminal(runtime: EufyRuntime): Promise<void> {
  // Deleting a 100-record test batch also removes 100 possible thumbnail paths.
  // NTFS-backed WSL workspaces can legitimately take over one second for those
  // fail-safe file checks even though no camera wait is involved.
  const deadline = Date.now() + 5_000;
  while (runtime.getDeleteDayState().running && Date.now() < deadline) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (runtime.getDeleteDayState().running) throw new Error("Delete day did not finish");
}

function cachedRecording(recordId: number, day: string, downloadedPath: string | null = null): any {
  return {
    record_id: recordId,
    start_time: `${day}T12:00:00.000Z`,
    end_time: `${day}T12:00:10.000Z`,
    duration_seconds: 10,
    storage_path: `/mnt/sdcard/record/${recordId}`,
    thumb_path: `/mnt/sdcard/record/${recordId}.jpg`,
    trigger_type: 2,
    frame_num: 150,
    video_type: 0,
    detection_types: [],
    has_person: false,
    person_status: "unknown",
    person_source: null,
    person_confidence: null,
    person_checked_at: null,
    person_model: null,
    day,
    thumb_cached: false,
    downloaded_path: downloadedPath,
    camera_available: true,
    camera_deleted_at: null,
    starred: false,
    starred_at: null,
  };
}

test("live controls use a connected camera while recording operations wait for its SD index", async () => {
  const runtime = testRuntime() as any;
  const controller = new AbortController();
  let release!: () => void;
  const indexReady = new Promise<void>((done) => { release = done; });
  let issued = 0;
  Object.assign(runtime, {
    client: {}, targetDevice: { hasCommand: () => true },
    targetStation: { isConnected: () => true, panAndTilt: () => { issued++; } },
    liveState: { phase: "live" }, connectInFlight: Promise.resolve(), indexReady,
  });
  let recordingReady = false;
  const recording = runtime.ensureConnected(controller.signal).then(() => { recordingReady = true; });
  try {
    await runtime.panTilt("left", "stop");
    assert.equal(issued, 1);
    assert.equal(recordingReady, false, "recording operations still need SD readiness");
  } finally { release(); await recording; }
  assert.equal(recordingReady, true);
});

test("a late SDK initialization after Stop closes its client without starting a connection", async (t) => {
  const { EufySecurity } = await import("eufy-security-client");
  const runtime = testRuntime() as any;
  runtime.loadCache = async () => {};
  runtime.requiredEnvMissing = () => [];
  let release!: () => void, entered!: () => void;
  const initialized = new Promise<void>((done) => { release = done; });
  const enteredInit = new Promise<void>((done) => { entered = done; });
  let connects = 0, closes = 0;
  t.mock.method(EufySecurity, "initialize", async () => {
    entered(); await initialized;
    return Object.assign(new EventEmitter(), { connect() { connects++; }, close() { closes++; } });
  });
  const controller = new AbortController();
  const attempt = runtime.ensureConnected(controller.signal, false);
  await enteredInit;
  controller.abort();
  await assert.rejects(attempt);
  release();
  await new Promise<void>((done) => setImmediate(done));
  assert.deepEqual({connects, closes}, {connects: 0, closes: 1});
});

test("SDK discovery and the explicit camera connect both request the configured LAN route", async (t) => {
  const { EufySecurity, P2PConnectionType } = await import("eufy-security-client");
  const runtime = testRuntime() as any;
  const abort = new AbortController();
  const previous = [process.env.EUFY_DEVICE_ID, process.env.EUFY_CAMERA_LAN_IP];
  process.env.EUFY_DEVICE_ID = "test-camera";
  process.env.EUFY_CAMERA_LAN_IP = "192.168.1.7";
  runtime.loadCache = async () => {};
  runtime.requiredEnvMissing = () => [];
  const station = Object.assign(new EventEmitter(), { getSerial: () => "test-camera" });
  let initial: any, explicit: unknown;
  t.mock.method(EufySecurity, "initialize", async (options: any) => {
    initial = options;
    return Object.assign(new EventEmitter(), {
      connect() {}, getStations: () => [station],
      getDevices: () => [{ getSerial: station.getSerial, getStationSerial: station.getSerial }],
      connectToStation(_id: string, route: unknown) { explicit = route; abort.abort(); },
    });
  });
  try {
    await assert.rejects(runtime.ensureConnected(abort.signal));
    assert.equal(initial.p2pConnectionSetup, P2PConnectionType.ONLY_LOCAL);
    assert.equal(initial.persistentDir, APP_DATA_DIR);
    assert.equal(initial.stationIPAddresses?.["test-camera"], "192.168.1.7");
    assert.equal(explicit, P2PConnectionType.ONLY_LOCAL);
  } finally {
    for (const [i, key] of ["EUFY_DEVICE_ID", "EUFY_CAMERA_LAN_IP"].entries()) {
      if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
    }
  }
});

test("live setup returns as soon as the configured LAN station is actually connected", async (t) => {
  const { EufySecurity } = await import("eufy-security-client");
  const runtime = testRuntime() as any;
  const ip = process.env.EUFY_CAMERA_LAN_IP;
  process.env.EUFY_CAMERA_LAN_IP = "192.168.1.7";
  const savedId = process.env.EUFY_DEVICE_ID;
  const id = "test-camera";
  process.env.EUFY_DEVICE_ID = id;
  runtime.loadCache = async () => {};
  runtime.requiredEnvMissing = () => [];
  runtime.applyP2PSettings = () => {};
  let connected = false, indexReads = 0;
  const station = Object.assign(new EventEmitter(), { getSerial: () => id, isConnected: () => connected,
    databaseQueryLatestInfo() { indexReads++; },
    p2pSession: { connectAddress: {host: "192.168.1.7"} } });
  t.mock.method(EufySecurity, "initialize", async () => Object.assign(new EventEmitter(), {
    connect(this: EventEmitter) { this.emit("station added", station); }, getStations: () => [station], getDevices: () => [{ getSerial: () => id, getStationSerial: () => id }],
    connectToStation() { setTimeout(() => { connected = true; station.databaseQueryLatestInfo(); }, 25); },
  }));
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 900);
  try {
    await runtime.ensureConnected(controller.signal, false);
    assert.equal(connected, true);
    assert.equal(indexReads, 0, "automatic SD query must not get ahead of live video");
    const recording = runtime.ensureConnected(controller.signal, true);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(indexReads, 1, "the first recording operation must explicitly request the deferred index");
    assert.ok(runtime.indexReady, "the recording operation must still wait for the SD response");
    runtime.endIndexWait();
    await recording;
  } finally {
    clearTimeout(deadline);
    runtime.endIndexWait?.();
    if (savedId === undefined) delete process.env.EUFY_DEVICE_ID; else process.env.EUFY_DEVICE_ID = savedId;
    if (ip === undefined) delete process.env.EUFY_CAMERA_LAN_IP; else process.env.EUFY_CAMERA_LAN_IP = ip;
  }
});

test("connection progress belongs to the active Sync and survives a status refresh", () => {
  const runtime = testRuntime();
  const internal = runtime as any;
  const owner = new AbortController();
  const observed: unknown[] = [];
  const listen = ({ event, payload }: any) => { if (event === "sync.progress") observed.push(payload); };
  bus.on("event", listen);
  try {
    internal.reportSyncProgress(undefined, "connecting", "unrelated fetch");
    internal.syncAbortController = owner;
    internal.syncState.running = true;
    internal.reportSyncProgress(new AbortController().signal, "connecting", "unrelated operation");
    internal.reportSyncProgress(owner.signal, "warmup", "Waiting for the camera");
    owner.abort();
    internal.reportSyncProgress(owner.signal, "connecting", "late event");
    assert.equal(runtime.getSyncState().phase, "warmup");
    assert.equal(runtime.getSyncState().message, "Waiting for the camera");
    assert.deepEqual(observed, [runtime.getSyncState()]);
  } finally { bus.off("event", listen); }
});

test("sync Stop aborts connection setup and publishes a terminal canceled state", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.loadCache = async () => {};
  internals.ensureConnected = async (signal: AbortSignal) => abortableDelay(60_000, signal);

  const running = runtime.syncRecordings({ daysBack: 1 });
  await waitForPhase(runtime, "starting");
  const started = Date.now();
  assert.equal(runtime.requestSyncStop(), true);
  assert.equal(runtime.getSyncState().phase, "stopping");

  const result = await running;
  assert.equal(result.phase, "canceled");
  assert.equal(runtime.getSyncState().running, false);
  assert.ok(Date.now() - started < 1_000);
});

test("sync Stop interrupts an active page wait and leaves that day incomplete", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.loadCache = async () => {};
  internals.saveCache = async () => {};
  internals.ensureConnected = async () => {};
  internals.warmupRecordingDatabase = async () => {};
  internals.invalidateConnection = () => {};
  let queryStarted!: () => void;
  const querying = new Promise<void>((resolve) => { queryStarted = resolve; });
  internals.queryDay = async (
    _day: Date,
    _table: string,
    _cursor: string,
    _count: number,
    signal: AbortSignal,
  ) => {
    queryStarted();
    return abortableDelay(60_000, signal).then(() => []);
  };

  const running = runtime.syncRecordings({ daysBack: 1, force: true });
  await querying;
  const interruptedDay = runtime.getSyncState().day;
  assert.ok(interruptedDay);
  runtime.requestSyncStop();

  const result = await running;
  assert.equal(result.phase, "canceled");
  assert.equal(internals.cache.days[interruptedDay].complete, false);
  assert.equal(result.days_done, 0);
});

test("Sync requests one database warmup and publishes each saved page before completion", async () => {
  const runtime = testRuntime() as any;
  const events: string[] = [];
  runtime.ensureConnected = async (_signal: AbortSignal, needsSdkIndex = true) => { if (needsSdkIndex) events.push("SDK scan"); };
  runtime.warmupRecordingDatabase = async () => events.push("database ready");
  runtime.saveCache = async () => {};
  runtime.queryDay = async (date: Date) => {
    const day = [date.getFullYear(), String(date.getMonth()+1).padStart(2,"0"), String(date.getDate()).padStart(2,"0")].join("-");
    return [cachedRecording(42, day)];
  };
  runtime.normalizeRecord = (record: unknown) => record;
  const listen = ({event}: any) => { if (event === "recording.updated") events.push("page available"); };
  bus.on("event", listen);
  try {
    assert.equal((await runtime.syncRecordings({daysBack:1})).phase, "done");
    assert.deepEqual(events, ["database ready", "page available"]);
  } finally { bus.off("event", listen); }
});

test("a successful direct camera page is available without an index scan, but cannot remove a missing clip unverified", async () => {
  for (const missing of [false, true]) {
    const runtime = testRuntime() as any;
    runtime.ensureConnected = runtime.loadCache = runtime.saveCache = async () => {};
    runtime.targetStation = { isConnected: () => true };
    const now = new Date();
    const day = [now.getFullYear(), String(now.getMonth()+1).padStart(2,"0"), String(now.getDate()).padStart(2,"0")].join("-");
    const a = cachedRecording(1, day), b = cachedRecording(2, day);
    if (missing) runtime.cache.recordings["2"] = b;
    const events: string[] = [];
    runtime.queryDayOnce = async () => { events.push("direct"); return [a]; };
    runtime.normalizeRecord = (x: unknown) => x;
    runtime.warmupRecordingDatabase = async () => { events.push("verify"); };
    runtime.queryDay = async () => { events.push("reread"); return [a, b]; };
    const result = await runtime.syncRecordings({daysBack:1});
    assert.equal(result.phase, "done");
    assert.deepEqual(events, missing ? ["direct","verify","reread"] : ["direct"]);
    assert.equal(!!runtime.cache.recordings["2"], missing);
  }
});

test("one complete SDK reply resolves the page immediately; malformed or unsuccessful replies are not empty inventories", async () => {
  const runtime = testRuntime() as any;
  const station = Object.assign(new EventEmitter(), { rawStation:{member:{admin_user_id:"test"}},
    p2pSession:{sendCommandWithStringPayload() {}} });
  runtime.targetStation = station;
  for (const [code, data, expected] of [[0, [{record_id: 1}], [{record_id: 1}]], [1, [], null], [0, {}, null]]) {
    const page = runtime.queryDayOnce(new Date(), "history_record_info", "0", 20, 1, 150);
    station.emit("database query local", station, code, data);
    assert.deepEqual(await page, expected);
  }
});

test("sync refuses to pretend it is fetching while live view owns the camera", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.liveState.running = true;
  internals.ensureConnected = async () => {
    throw new Error("must not connect");
  };

  const result = await runtime.syncRecordings({ daysBack: 3, force: true });
  assert.equal(result.running, false);
  assert.equal(result.phase, "blocked");
  assert.match(result.message, /Stop live view/);
});

test("stopping live during connection releases the camera without sending a stop to another session", async () => {
  const runtime = testRuntime() as any;
  let release!: () => void;
  const waiting = new Promise<void>((done) => { release = done; });
  let detached = false;
  let sent = 0;
  runtime.targetStation = { p2pSession: { sendCommandWithInt() { sent++; } } };
  runtime.targetDevice = {};
  runtime.ensureConnected = async (signal?: AbortSignal) => {
    if (!signal) return waiting;
    await new Promise<void>((done, fail) => {
      signal.addEventListener("abort", () => { detached = true; fail(signal.reason); }, {once: true});
      void waiting.then(done);
    });
  };
  try {
    await runtime.startLiveStream();
    await new Promise<void>((done) => setImmediate(done));
    await runtime.stopLiveStream();
    await new Promise<void>((done) => setImmediate(done));
    assert.equal(detached, true);
    assert.equal(runtime.getLiveState().phase, "idle");
    assert.equal(runtime.isLiveActive(), false);
    assert.equal(sent, 0);
  } finally { release(); await runtime.liveInFlight; }
});

test("live view refuses to queue behind an active recording sync", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.syncState.running = true;
  await assert.rejects(runtime.startLiveStream(), /Stop the recording sync/);
  assert.equal(runtime.getLiveState().phase, "idle");
});

test("delete day requires a complete cache and exact destructive confirmation", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.loadCache = async () => {};
  internals.cache.recordings["101"] = cachedRecording(101, "2026-07-20");
  internals.cache.days["2026-07-20"] = { synced_at: new Date().toISOString(), complete: false };

  await assert.rejects(
    runtime.startDeleteDay("2026-07-20", "DELETE 2026-07-20"),
    /Sync 2026-07-20 completely/,
  );
  internals.cache.days["2026-07-20"].complete = true;
  await assert.rejects(runtime.startDeleteDay("2026-07-20", "yes"), /changed/);
  assert.equal(runtime.getDeleteDayState().phase, "idle");
});

test("confirmed delete day removes camera rows and their local downloaded files", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const day = "2026-07-20";
  internals.loadCache = async () => {};
  internals.saveCache = async () => {};
  internals.ensureConnected = async () => {};
  const onCard = new Set([101,102]);
  internals.checkDeleteInventory = async () => new Set(onCard);
  internals.deleteDatabaseRecordsOnce = async ([id]: number[]) => { onCard.delete(id); return { returnCode: 0, failedIds: [] }; };
  internals.cache.recordings["101"] = cachedRecording(101, day);
  const downloadedFile = path.join(fixtureDir, "102.mp4");
  await fs.writeFile(downloadedFile, "local recording");
  internals.cache.recordings["102"] = cachedRecording(102, day, downloadedFile);
  internals.cache.days[day] = { synced_at: new Date().toISOString(), complete: true };

  await runtime.startDeleteDay(day, (await runtime.getDeleteDayPreview(day)).confirmation);
  await waitForDeleteTerminal(runtime);

  assert.equal(runtime.getDeleteDayState().phase, "done");
  assert.equal(runtime.getDeleteDayState().deleted, 2);
  assert.equal(internals.cache.recordings["101"], undefined);
  assert.equal(internals.cache.recordings["102"], undefined);
  await assert.rejects(fs.stat(downloadedFile), /ENOENT/);
});

test("starred recordings are excluded from destructive day deletion", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const day = "2026-07-20";
  internals.loadCache = async () => {};
  internals.saveCache = async () => {};
  internals.ensureConnected = async () => {};
  let sentIds: number[] = [];
  internals.checkDeleteInventory = async () => new Set([202]);
  internals.deleteDatabaseRecordsOnce = async (ids: number[]) => {
    sentIds = ids;
    return { returnCode: 0, failedIds: [] };
  };
  internals.cache.recordings["201"] = cachedRecording(201, day);
  internals.cache.recordings["202"] = { ...cachedRecording(202, day), starred: true, starred_at: new Date().toISOString() };
  internals.cache.days[day] = { synced_at: new Date().toISOString(), complete: true };

  const preview = await runtime.getDeleteDayPreview(day);
  assert.equal(preview.count, 1);
  assert.equal(preview.starred_preserved, 1);
  await runtime.startDeleteDay(day, (await runtime.getDeleteDayPreview(day)).confirmation);
  await waitForDeleteTerminal(runtime);

  assert.deepEqual(sentIds, [201]);
  assert.equal(internals.cache.pending_delete, undefined);
  assert.equal(internals.cache.recordings["201"], undefined);
  assert.equal(internals.cache.recordings["202"].starred, true);
  assert.equal(internals.cache.recordings["202"].camera_available, true);
});

test("a changed day invalidates its preview even when the record count stays the same", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.loadCache = async () => {};
  const day = "2026-07-20";
  internals.cache.recordings["101"] = cachedRecording(101, day);
  internals.cache.days[day] = { synced_at: "sync", complete: true };
  const preview = await runtime.getDeleteDayPreview(day);
  delete internals.cache.recordings["101"];
  internals.cache.recordings["102"] = cachedRecording(102, day);
  await assert.rejects(runtime.startDeleteDay(day, preview.confirmation), /changed/);
  assert.equal(runtime.isDeleteDayRunning(), false);
});

test("new or replaced app copies invalidate approval; protected and app-only files are explicitly excluded", async () => {
  const runtime = testRuntime(), x = runtime as any, day = "2026-07-20";
  x.loadCache = async () => {};
  const r = cachedRecording(1,day);
  x.cache.recordings = {1:r,2:{...cachedRecording(2,day),trigger_type:4},3:{...cachedRecording(3,day),starred:true},
    4:{...cachedRecording(4,day,"local-only.mp4"),camera_available:false}};
  x.cache.days[day] = {synced_at:"sync",complete:true};
  let preview = await runtime.getDeleteDayPreview(day);
  assert.deepEqual([preview.count,preview.camera_humans,preview.starred_preserved,preview.app_only_kept,preview.locally_saved],[2,1,1,1,0]);
  for (const file of ["first.mp4","replacement.mp4"]) {
    r.downloaded_path = file;
    await assert.rejects(runtime.startDeleteDay(day,preview.confirmation), /changed/);
    preview = await runtime.getDeleteDayPreview(day);
  }
  x.saveCache = async () => { throw Error("disk full"); };
  await assert.rejects(runtime.setRecordingStar(1,true), /disk full/);
  assert.equal(r.starred,false);
});

test("recovery keeps app copies absent from a current or legacy approval", async () => {
  const runtime = testRuntime() as any, day="2026-07-20";
  runtime.saveCache = async () => {};
  for (const files of [undefined,{"55":null},{"55":"another.mp4"}]) {
    const file = path.join(fixtureDir,"unapproved-55.mp4");
    await fs.writeFile(file,"kept");
    runtime.cache.recordings["55"]=cachedRecording(55,day,file);
    runtime.cache.pending_delete={day,record_ids:[55],approved_files:files};
    await runtime.markCameraRecordsDeleted([55]);
    assert.equal(await fs.readFile(file,"utf8"),"kept");
    assert.equal(runtime.cache.recordings["55"].camera_available,false);
  }
});

test("unknown camera deletion result requires reconciliation and does not claim nothing was deleted", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const day = "2026-07-20";
  internals.loadCache = async () => {};
  internals.saveCache = async () => {};
  internals.ensureConnected = async () => {};
  internals.deleteDatabaseRecordsOnce = async () => { throw new Error("response lost"); };
  internals.cache.recordings["101"] = cachedRecording(101, day);
  internals.cache.days[day] = { synced_at: "sync", complete: true };
  await runtime.startDeleteDay(day, (await runtime.getDeleteDayPreview(day)).confirmation);
  await waitForDeleteTerminal(runtime);
  assert.match(runtime.getDeleteDayState().message, /could not be confirmed/);
  assert.equal(internals.cache.days[day].complete, false);
  assert.ok(internals.cache.recordings["101"]);
});

test("an existing saved recording is reused without contacting the camera or rewriting it", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eufymea-reuse-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "101.mp4");
  await fs.writeFile(file, "previously validated recording");
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.loadCache = async () => {};
  internals.ensureConnected = async () => { throw new Error("must not connect"); };
  internals.cache.recordings["101"] = cachedRecording(101, "2026-07-20", file);
  internals.cache.recordings["101"].camera_available = false;
  const result = await runtime.downloadRecordingToPath(101, file);
  assert.equal(result.file, file);
  assert.equal(await fs.readFile(file, "utf8"), "previously validated recording");
});

test("only validated output is published, and cleanup never removes another file at the destination", async (t) => {
  for (const scenario of ["decode failure","late collision","metadata failure","success"]) {
    await t.test(scenario,async () => {
      const dir = await fs.mkdtemp(path.join(fixtureDir, "transfer-"));
      const output = path.join(dir, "101.mp4");
      const runtime = testRuntime();
      const internals = runtime as any;
      internals.cache.recordings["101"] = cachedRecording(101,"2026-07-20");
      internals.cache.recordings["101"].storage_path = "/mnt/sdcard/record/eventrecord/2026-07-20/12/101";
      internals.loadCache = internals.ensureConnected = async () => {};
      internals.applyP2PSettings = () => {};
      const station = new EventEmitter();
      const session = new EventEmitter();
      Object.assign(session, {sendCommandWithString() {
        session.emit("livestream started",0,{videoFPS:15},Readable.from([Buffer.from("fake stream")]),null);
      }});
      Object.assign(station,{p2pSession:session,rawStation:{member:{admin_user_id:"fixture"}}});
      internals.targetStation = station;
      internals.targetDevice = {getChannel:() => 0};
      internals.tryMux = async (_video: string,_audio: string, staged: string) => {
        assert.notEqual(staged,output);
        await fs.writeFile(staged,"fixture MP4");
        return "video-only";
      };
      internals.validateRecordingFile = async (staged: string) => {
        assert.equal(await fs.readFile(staged,"utf8"),"fixture MP4");
        await assert.rejects(fs.stat(output),/ENOENT/);
        if (scenario === "late collision") await fs.writeFile(output,"belongs to someone else");
        return scenario === "decode failure" ? "invalid recording" : null;
      };
      internals.saveCache = async () => { if (scenario === "metadata failure") throw Error("disk full"); };
      const transfer = runtime.downloadRecordingToPath(101,output);
      if (scenario === "success") assert.equal((await transfer).file,output);
      else await assert.rejects(transfer, scenario === "late collision" ? /EEXIST/ : scenario === "decode failure" ? /invalid recording/ : /Verified MP4 saved at/);
      if (scenario !== "decode failure") assert.equal(await fs.readFile(output,"utf8"),scenario === "late collision" ? "belongs to someone else" : "fixture MP4");
      assert.deepEqual(await fs.readdir(dir),scenario === "decode failure" ? [] : ["101.mp4"]);
    });
  }
});

test("a synthetic H264 camera stream becomes a saved MP4 through the real mux and full-decode path", async (t) => {
  const runtime = testRuntime();
  const internals = runtime as any;
  // Keep the media on the workspace volume so Windows FFmpeg can also read it from WSL.
  const dir = await fs.mkdtemp(path.resolve(".eufymea-media-test-"));
  t.after(() => fs.rm(dir, {recursive:true,force:true}));
  const diagnostics: string[] = [];
  internals.writeLiveDiagnostic = (message: string) => diagnostics.push(message);
  const output = path.join(dir,"101.mp4");
  const ffmpeg = await internals.ffmpegPath();
  assert.ok(ffmpeg,"FFmpeg must be installed to validate saved video");
  const { stdout:stream } = await promisify(execFile)(ffmpeg,["-nostdin","-v","error","-f","lavfi","-i","color=c=blue:s=64x64:r=15:d=2",
    "-c:v","libx264","-f","h264","pipe:1"],{encoding:"buffer", timeout:15000, windowsHide:true});
  internals.cache.recordings["101"] = { ...cachedRecording(101,"2026-07-20"), frame_num:30, duration_seconds:2,
    storage_path:"/mnt/sdcard/record/eventrecord/2026-07-20/12/101" };
  internals.loadCache = internals.ensureConnected = internals.saveCache = async () => {};
  internals.applyP2PSettings = () => {};
  const session = new EventEmitter();
  Object.assign(session,{sendCommandWithString() {
    session.emit("livestream started",0,{videoFPS:15},Readable.from([stream]),null);
  }});
  internals.targetStation = Object.assign(new EventEmitter(),{p2pSession:session,rawStation:{member:{admin_user_id:"fixture"}}});
  internals.targetDevice = {getChannel:() => 0};
  const phases: string[] = [];
  const result = await runtime.downloadRecordingToPath(101,output,(_,__,phase) => phases.push(phase ?? "receiving"))
    .catch((error) => { throw new Error(`${error.message}: ${diagnostics.filter(line => line.includes("FFmpeg")).join("; ")}`); });
  assert.equal(result.file,output);
  assert.equal(internals.cache.recordings["101"].downloaded_path,output);
  assert.equal((await fs.readFile(output)).subarray(4,8).toString(),"ftyp");
  assert.deepEqual(phases.slice(0,6),["connecting","waiting","requesting","receiving","converting","verifying"]);
  assert.ok(phases.length === 6 || (phases.length === 8 && phases.slice(6).join() === "converting,verifying"));
  assert.deepEqual(await fs.readdir(dir),["101.mp4"]);
});

test("deletion persists its exact recovery set before connecting, and blocks another delete after a lost response", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const day = "2026-07-20";
  let snapshot: any;
  internals.loadCache = async () => {};
  internals.saveCache = async () => { snapshot = JSON.parse(JSON.stringify(internals.cache)); };
  internals.cache.recordings["101"] = cachedRecording(101, day);
  internals.cache.days[day] = { synced_at: "sync", complete: true };
  internals.ensureConnected = async () => {
    assert.deepEqual(snapshot.pending_delete.record_ids, [101]);
    assert.equal(snapshot.days[day].complete, false);
  };
  internals.deleteDatabaseRecordsOnce = async () => { throw new Error("lost response"); };
  await runtime.startDeleteDay(day, (await runtime.getDeleteDayPreview(day)).confirmation);
  await waitForDeleteTerminal(runtime);
  assert.deepEqual(snapshot.pending_delete.record_ids, [101]);
  internals.cache.days[day].complete = true;
  await assert.rejects(runtime.startDeleteDay(day, (await runtime.getDeleteDayPreview(day)).confirmation), /reconcile/);
});

test("a failed recovery-state write sends no camera command", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const day = "2026-07-20";
  let connected = false;
  internals.loadCache = async () => {};
  internals.saveCache = async () => { throw new Error("disk full"); };
  internals.ensureConnected = async () => { connected = true; };
  internals.cache.recordings["101"] = cachedRecording(101, day);
  internals.cache.days[day] = { synced_at: "sync", complete: true };
  await assert.rejects(runtime.startDeleteDay(day, (await runtime.getDeleteDayPreview(day)).confirmation), /disk full/);
  assert.equal(connected, false);
  assert.equal(runtime.isDeleteDayRunning(), false);
  assert.match(runtime.getDeleteDayState().message, /no camera command was sent/);
});

test("deletion checks ownership after cache loading and before any destructive operation", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  let finish!: () => void;
  internals.loadCache = () => new Promise<void>((resolve) => { finish = resolve; });
  let busy = false;
  const deleting = runtime.startDeleteDay("2026-07-20", "stale", () => busy);
  busy = true;
  finish();
  await assert.rejects(deleting, /stop fetches/);
  assert.equal(internals.cache.pending_delete, undefined);
  assert.equal(runtime.isDeleteDayRunning(), false);
});

test("restart recovery syncs an older pending day without resending deletes and preserves starred and unrelated files", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eufymea-delete-recovery-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const runtime = testRuntime();
  const internals = runtime as any;
  const day = "2026-07-20";
  for (const id of [101, 102, 103]) {
    const file = path.join(dir, `${id}.mp4`);
    await fs.writeFile(file, "saved video");
    internals.cache.recordings[String(id)] = cachedRecording(id, day, file);
  }
  internals.cache.recordings["102"].starred = true;
  internals.cache.pending_delete = { day, record_ids: [101, 102, 104], started_at: new Date().toISOString(),
    approved_files: {101:path.join(dir,"101.mp4"),102:path.join(dir,"102.mp4"),104:null} };
  internals.cache = JSON.parse(JSON.stringify(internals.cache));
  internals.restorePendingDeletion();
  assert.equal(internals.cache.days[day].complete, false);
  assert.match(runtime.getDeleteDayState().message, /interrupted/);
  internals.loadCache = async () => {};
  internals.saveCache = async () => {};
  internals.ensureConnected = async () => {};
  internals.warmupRecordingDatabase = async () => {};
  internals.thumbFile = (id: number) => path.join(dir, `${id}.jpg`);
  internals.deleteDatabaseRecordsOnce = async () => { assert.fail("recovery must not resend delete"); };
  const queried: string[] = [];
  internals.queryDay = async (date: Date) => {
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    queried.push(key);
    return key === day ? [cachedRecording(104, day)] : [];
  };
  internals.normalizeRecord = (record: any) => record;
  const result = await runtime.syncRecordings({ daysBack: 1 });
  assert.equal(result.phase, "done");
  assert.equal(result.days_total, 2);
  assert.equal(queried[0], day);
  assert.equal(internals.cache.pending_delete, undefined);
  await assert.rejects(fs.stat(path.join(dir, "101.mp4")), /ENOENT/);
  assert.equal(await fs.readFile(path.join(dir, "102.mp4"), "utf8"), "saved video");
  assert.equal(await fs.readFile(path.join(dir, "103.mp4"), "utf8"), "saved video");
  assert.equal(internals.cache.recordings["102"].camera_available, false);
  assert.equal(runtime.getDeleteDayState().remaining, 1);
  assert.equal(runtime.getDeleteDayState().phase, "partial");
});

test("syncing one chosen day cannot reconcile another day's pending cleanup", async () => {
  const runtime = testRuntime() as any, dates:string[]=[];
  runtime.cache.pending_delete = {day:"2026-07-20",record_ids:[99],started_at:new Date().toISOString()};
  runtime.ensureConnected=runtime.loadCache=runtime.saveCache=runtime.warmupRecordingDatabase=async()=>{};
  runtime.queryDay=async(date:Date)=>{dates.push(date.toLocaleDateString("en-CA"));return []};
  runtime.markCameraRecordsDeleted=async()=>assert.fail("unrelated day cleanup");
  const result=await runtime.syncRecordings({day:"2026-07-19",force:true});
  assert.equal(result.phase,"done"); assert.equal(result.days_total,1);
  assert.deepEqual(dates,["2026-07-19"]); assert.equal(runtime.cache.pending_delete.day,"2026-07-20");
});

test("recovery retains its journal after cleanup or persistence failure and can be retried", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const pending = { day: "2026-07-20", record_ids: [101], started_at: new Date().toISOString() };
  internals.cache.pending_delete = pending;
  internals.markCameraRecordsDeleted = async () => { throw new Error("file locked"); };
  await assert.rejects(internals.reconcilePendingDeletion(pending.day, new Set()), /file locked/);
  assert.equal(internals.cache.pending_delete, pending);
  internals.markCameraRecordsDeleted = async () => {};
  internals.saveCache = async () => { throw new Error("disk full"); };
  await assert.rejects(internals.reconcilePendingDeletion(pending.day, new Set()), /disk full/);
  assert.equal(internals.cache.pending_delete, pending);
  internals.saveCache = async () => {};
  await internals.reconcilePendingDeletion(pending.day, new Set());
  assert.equal(internals.cache.pending_delete, undefined);
});

test("an invalid camera page cannot authorize recovery cleanup", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const day = "2026-07-20";
  internals.cache.pending_delete = { day, record_ids: [101], started_at: new Date().toISOString() };
  internals.loadCache = async () => {};
  internals.saveCache = async () => {};
  internals.ensureConnected = async () => {};
  internals.warmupRecordingDatabase = async () => {};
  internals.queryDay = async () => [{ invalid: true }];
  internals.normalizeRecord = () => null;
  internals.markCameraRecordsDeleted = async () => { assert.fail("incomplete page must not trigger cleanup"); };
  const result = await runtime.syncRecordings({ daysBack: 1 });
  assert.equal(result.phase, "error");
  assert.match(result.message, /invalid or wrong-day/);
  assert.ok(internals.cache.pending_delete);
  assert.equal(internals.cache.days[day].complete, false);
});

test("corrupt recovery data fails closed instead of discarding deletion state", () => {
  const internals = testRuntime() as any;
  for (const pending of [null, { day: "2026-02-30", record_ids: [101] },
    { day: "2026-07-20", record_ids: [101, 101], started_at: new Date().toISOString() }]) {
    internals.cache.pending_delete = pending;
    assert.throws(() => internals.restorePendingDeletion(), /Invalid pending deletion/);
  }
});

test("cache loading restores deletion recovery and refuses corrupt JSON on every retry", async (t) => {
  const day = "2026-07-20";
  let contents = JSON.stringify({ version: 5, days: {}, recordings: {}, person_events: [],
    pending_delete: { day, record_ids: [101], started_at: new Date().toISOString() } });
  t.mock.method(fs, "readFile", async () => contents);
  t.mock.method(fs, "mkdir", async () => undefined);
  const runtime = testRuntime();
  await (runtime as any).loadCache();
  assert.equal(runtime.getDeleteDayState().day, day);
  assert.equal(runtime.getDeleteDayState().phase, "error");
  assert.equal((runtime as any).cache.days[day].complete, false);
  contents = "{broken json";
  const broken = testRuntime() as any;
  await assert.rejects(broken.loadCache(), SyntaxError);
  await assert.rejects(broken.loadCache(), SyntaxError);
  assert.equal(broken.cacheLoaded, false);
});

test("protection cannot change while recovery is removing approved local files", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.loadCache = async () => {};
  internals.syncState.running = true;
  internals.cache.pending_delete = { day: "2026-07-20", record_ids: [101], started_at: new Date().toISOString() };
  internals.cache.recordings["101"] = cachedRecording(101, "2026-07-20");
  await assert.rejects(runtime.setRecordingStar(101, true), /recovery/);
});

test("strict camera library needs raw metadata or a recording-ID-matched Eufy human push", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.loadCache = async () => {};
  internals.analysisCandidates = () => [];
  for (const id of [1, 2, 3, 4, 5, 6]) {
    internals.cache.recordings[id] = { ...cachedRecording(id, "2026-07-20"), trigger_type: 2,
      has_person: id !== 6, person_source: id === 4 ? "local_model" : "camera_metadata" };
  }
  internals.cache.recordings[1].trigger_type = 4;
  internals.cache.recordings[5].detection_types = [4];
  internals.cache.person_events = [2, 3].map((id) => ({
    matched_record_id: id, evidence: { source: "eufy_push", status: "human" },
    file_path: id === 2 ? "/record/2.jpg" : null,
  }));
  const strict = await runtime.listCachedRecordings(true);
  assert.deepEqual(strict.map((r) => r.record_id).sort(), [1, 2, 5]);
  const all = await runtime.listCachedRecordings();
  assert.equal(all.find((r) => r.record_id === 4)?.human_detection, "laptop");
  assert.equal(all.find((r) => r.record_id === 3)?.human_detection, null);
  assert.equal(all.find((r) => r.record_id === 6)?.human_detection, null);
});

test("catalogue, play and fetch reads never start the laptop detector; the laptop view can request it", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.loadCache = async () => {};
  let starts = 0;
  internals.analysisCandidates = () => [cachedRecording(1,"2026-07-20")];
  internals.startPersonAnalysis = () => { starts++; };
  await runtime.listCachedRecordings();
  await runtime.listCachedRecordings(true);
  assert.equal(starts, 0);
  await runtime.listCachedRecordings(false, true);
  assert.equal(starts, 1);
  internals.classificationState.phase = "error";
  await runtime.listCachedRecordings(false, true);
  assert.equal(starts, 1);
});

test("busy camera still serves cached thumbnails; a missing thumbnail cannot start or queue competing camera work", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const file = path.join(fixtureDir,"thumbnail-guard.jpg");
  internals.thumbFile = () => file;
  internals.loadCache = async () => {};
  internals.ensureConnected = async () => { throw Error("unexpected camera connection"); };
  internals.cache.recordings["4"] = cachedRecording(4,"2026-07-20");
  assert.equal(await runtime.getRecordingThumbnail(4,() => true),"busy");
  internals.syncState.running = true;
  assert.equal(await runtime.getRecordingThumbnail(4),"busy");
  internals.syncState.running = false;
  let busy = false;
  internals.ensureConnected = async () => { busy = true; };
  assert.equal(await runtime.getRecordingThumbnail(4,() => busy),"busy");
  await fs.writeFile(file,"cached thumbnail");
  assert.deepEqual(await runtime.getRecordingThumbnail(4,() => true),{file});
});

test("star state persists independently of camera person evidence", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  internals.loadCache = async () => {};
  internals.saveCache = async () => {};
  internals.cache.recordings["303"] = cachedRecording(303, "2026-07-20");

  const starred = await runtime.setRecordingStar(303, true);
  assert.equal(starred.starred, true);
  assert.ok(starred.starred_at);
  const unstarred = await runtime.setRecordingStar(303, false);
  assert.equal(unstarred.starred, false);
  assert.equal(unstarred.starred_at, null);
});

test("delete checks the first ID on the card before sending the rest, even after an acknowledgement", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const day = "2026-07-20";
  const commands: number[][] = [];
  internals.loadCache = async () => {};
  internals.saveCache = async () => {};
  internals.ensureConnected = async () => {};
  internals.warmupRecordingDatabase = async () => {};
  internals.queryDay = async () => [cachedRecording(1, day), cachedRecording(2, day)];
  internals.normalizeRecord = (record:any) => record;
  internals.deleteDatabaseRecordsOnce = async (ids:number[]) => {
    commands.push([...ids]);
    return { returnCode: 0, failedIds: [] };
  };
  for (let id = 1; id <= 2; id++) internals.cache.recordings[String(id)] = cachedRecording(id, day);
  internals.cache.days[day] = { synced_at: new Date().toISOString(), complete: true };

  await runtime.startDeleteDay(day, (await runtime.getDeleteDayPreview(day)).confirmation);
  await waitForDeleteTerminal(runtime);

  assert.deepEqual(commands, [[1]]);
  assert.equal(runtime.getDeleteDayState().phase, "partial");
  assert.equal(runtime.getDeleteDayState().deleted, 0);
  assert.equal(runtime.getDeleteDayState().remaining, 2);
  assert.ok(internals.cache.recordings["1"]);
  assert.ok(internals.cache.recordings["2"]);
});

test("lost delete reply checks the card and continues only for untouched approved IDs", async () => {
  const runtime = testRuntime(), x = runtime as any, day = "2026-07-20";
  const onCard = new Set([1,2,3]), sent:number[][] = [];
  x.loadCache = x.saveCache = x.ensureConnected = async () => {};
  let warmups = 0;
  x.targetStation = { isConnected: () => true };
  x.warmupRecordingDatabase = async () => { warmups++; x.warmupDone = true; };
  x.normalizeRecord = (r:any) => r;
  x.queryDay = async () => [...onCard].map(id=>cachedRecording(id, day));
  x.deleteDatabaseRecordsOnce = async (ids:number[]) => {
    sent.push([...ids]); onCard.delete(ids[0]); throw Error("reply lost");
  };
  for (const id of onCard) x.cache.recordings[id] = cachedRecording(id,day);
  x.cache.recordings[3].starred = true;
  x.cache.days[day] = {synced_at:"test",complete:true};
  await runtime.startDeleteDay(day,(await runtime.getDeleteDayPreview(day)).confirmation);
  await waitForDeleteTerminal(runtime);
  assert.deepEqual(sent,[[1],[2]]);
  assert.equal(runtime.getDeleteDayState().deleted,2);
  assert.equal(runtime.getDeleteDayState().phase,"done");
  assert.ok(x.cache.recordings[3].starred);
  assert.equal(warmups,1);
});

test("C220 bare receipt wakes verification only for the outstanding delete transaction", async () => {
  const x = testRuntime() as any, station = new EventEmitter() as any;
  x.targetStation = station; x.applyP2PSettings = () => {};
  station.rawStation={member:{admin_user_id:"fixture"}};
  let transaction = "";
  station.p2pSession={sendCommandWithStringPayload:(c:any)=>{transaction=JSON.parse(c.value).payload.transaction;}};
  const work=x.deleteDatabaseRecordsOnce([1],150);
  const log=(tx:string)=>x.createProtocolLogger().debug("Handle DATA CONTROL - CMD_DATABASE :", {
    payload:JSON.stringify({transaction:tx,mIntRet:0})
  });
  log("wrong");
  assert.equal(station.listenerCount("database delete"),1);
  log(transaction);
  await assert.rejects(work,/receipt without deletion confirmation/);
  assert.equal(station.listenerCount("database delete"),0);
});

test("a warm read missing any bystander requires a fresh full verification", async () => {
  const x = testRuntime() as any, day = "2026-07-20", reads:boolean[]=[];
  x.scanRecordings=async (_opts:unknown, inspect:(ids:Set<number>)=>void, warm:boolean)=>{
    reads.push(warm); inspect(warm ? new Set([3]) : new Set([1,2,3]));
    return {phase:"done"};
  };
  assert.deepEqual(await x.checkDeleteInventory(day,new Set([1,2,3]),1),new Set([1,2,3]));
  assert.deepEqual(reads,[true,false]);
});

test("a complete sync reconciles recordings removed through the mobile app", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const day = "2026-07-20";
  internals.cache.recordings["101"] = cachedRecording(101, day);
  internals.cache.recordings["102"] = cachedRecording(102, day, "/tmp/102.mp4");

  internals.reconcileCompletedDay(day, new Set());

  assert.equal(internals.cache.recordings["101"], undefined);
  assert.equal(internals.cache.recordings["102"].camera_available, false);
  assert.ok(internals.cache.recordings["102"].camera_deleted_at);
});

test("human analysis fetches a missing thumbnail without needing the all-recordings grid", async () => {
  const runtime = testRuntime();
  const internals = runtime as any;
  const thumbnailFile = path.join(fixtureDir, "person-analysis.jpg");
  internals.loadCache = async () => {};
  internals.saveCache = async () => {};
  internals.ensureConnected = async () => {};
  internals.thumbFile = () => thumbnailFile;
  internals.downloadImageOnce = async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  internals.personDetector = {
    classify: async () => ({
      status: "human",
      source: "local_model",
      confidence: 0.97,
      checked_at: new Date().toISOString(),
      model: "test consensus",
    }),
  };
  internals.cache.recordings["789"] = {
    record_id: 789,
    start_time: new Date().toISOString(),
    end_time: new Date().toISOString(),
    duration_seconds: 10,
    storage_path: "/mnt/sdcard/record/789",
    thumb_path: "/mnt/sdcard/record/789.jpg",
    trigger_type: 2,
    frame_num: 150,
    video_type: 0,
    detection_types: [],
    has_person: false,
    person_status: "unknown",
    person_source: null,
    person_confidence: null,
    person_checked_at: null,
    person_model: null,
    day: "2026-07-20",
    thumb_cached: false,
    downloaded_path: null,
  };

  await runtime.startPersonAnalysis(false);
  const deadline = Date.now() + 1_000;
  while (runtime.getClassificationState().running && Date.now() < deadline) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  assert.equal(internals.cache.recordings["789"].thumb_cached, true);
  assert.equal(internals.cache.recordings["789"].person_status, "human");
  assert.equal((await fs.readFile(thumbnailFile)).length, 4);
  await fs.rm(thumbnailFile, { force: true });
});
