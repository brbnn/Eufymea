import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppStore } from "./store.js";
import { bus } from "./events.js";

test("download jobs describe the full media decode verification", async () => {
  const store = new AppStore();
  store.setDownloadRunner(async () => new Promise(() => {}));
  const [job] = await store.createDownloads([{ recordingId: "123", targetDir: os.tmpdir() }]);
  assert.equal(job.verification_method, "media_decode");
});

test("canceling a running download aborts the actual runner", async () => {
  const store = new AppStore();
  let runnerStarted!: () => void;
  const started = new Promise<void>((resolve) => { runnerStarted = resolve; });
  let runnerAborted!: () => void;
  const aborted = new Promise<void>((resolve) => { runnerAborted = resolve; });
  store.setDownloadRunner(async ({ signal }) => {
    runnerStarted();
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => {
        runnerAborted();
        reject(signal.reason);
      }, { once: true });
    });
  });

  const [job] = await store.createDownloads([{ recordingId: "456", targetDir: os.tmpdir() }]);
  await started;
  const canceled = store.cancelDownload(job.id);
  await aborted;
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(canceled?.status, "canceled");
  assert.equal(store.getDownloads()[0]?.status, "canceled");
});

test("restart preserves settings/history and exposes interrupted jobs without running them", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eufymea-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "state.json");
  const first = new AppStore(stateFile);
  first.updateSettings({ download_path: dir, timezone: "UTC" });
  first.setDownloadRunner(async () => new Promise(() => {}));
  await first.createDownloads([{ recordingId: "1", targetDir: dir }, { recordingId: "2", targetDir: dir }]);
  const restarted = new AppStore(stateFile);
  assert.equal(restarted.getSettings().download_path, dir);
  assert.equal(restarted.getDownloads().length, 2);
  assert.ok(restarted.getDownloads().every((job) => job.status === "failed" && job.error_message?.includes("Interrupted")));
});

test("duplicate clicks share one active job and one validated local copy", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eufymea-dedupe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new AppStore(path.join(dir, "state.json"));
  let finish!: () => void;
  let calls = 0;
  store.setDownloadRunner(async ({ targetPath }) => {
    calls++;
    await new Promise<void>((resolve) => { finish = resolve; });
    fs.writeFileSync(targetPath, "test runner verified bytes");
    return { bytesDone: 26, bytesTotal: 26 };
  });
  const input = [{ recordingId: "123", targetDir: dir }];
  const [first] = await store.createDownloads(input);
  const [duplicate] = await store.createDownloads(input);
  assert.equal(first.id, duplicate.id);
  assert.equal(calls, 1);
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  const restarted = new AppStore(path.join(dir, "state.json"));
  assert.equal(restarted.getDownloads()[0].status, "completed");
  const [saved] = await restarted.createDownloads(input);
  assert.equal(saved.id, first.id);
  assert.equal(restarted.getDownloads().length, 1);
});

test("unsafe IDs and unsupported concurrency are rejected before queue mutation", async () => {
  const store = new AppStore();
  await assert.rejects(store.createDownloads([{ recordingId: "../escape", targetDir: os.tmpdir() }]), /Invalid recording ID/);
  assert.equal(store.getDownloads().length, 0);
  assert.throws(() => store.updateSettings({ max_parallel_downloads: 8 }), /one download/);
  assert.throws(() => store.updateSettings({ download_path: "relative" }), /absolute path/);
});

test("failed jobs can be retried and missing files never recover as completed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eufymea-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const first = new AppStore(file);
  first.setDownloadRunner(async () => { throw new Error("camera offline"); });
  const [job] = await first.createDownloads([{ recordingId: "7", targetDir: dir }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(first.getDownloads()[0].status, "failed");
  first.setDownloadRunner(async () => ({ bytesDone: 1, bytesTotal: 1 }));
  await first.retryDownload(job.id);
  await new Promise((resolve) => setImmediate(resolve));
  const restarted = new AppStore(file);
  assert.ok(restarted.getDownloads().some((item) => item.error_message?.includes("missing")));
});

test("corrupt durable state is reported instead of silently resetting history", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eufymea-corrupt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, "broken");
  assert.throws(() => new AppStore(file));
  assert.equal(fs.readFileSync(file, "utf8"), "broken");
});

test("retry after restart keeps the original filter; legacy jobs default to camera tags", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eufymea-filter-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const store = new AppStore(file);
  store.setDownloadRunner(async () => { throw new Error("interrupted"); });
  const jobs = await store.createDownloads([{ recordingId:"1", targetDir:dir, detection:"laptop" }, { recordingId:"2", targetDir:dir }]);
  await new Promise(resolve => setImmediate(resolve));
  const saved = JSON.parse(fs.readFileSync(file,"utf8"));
  delete saved.downloads[1].detection;
  fs.writeFileSync(file,JSON.stringify(saved));
  const restored = new AppStore(file);
  const attempted: string[] = [];
  restored.setDownloadRunner(async ({ detection }) => { attempted.push(detection); throw new Error("test only"); });
  for (const job of jobs) await restored.retryDownload(job.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(attempted, ["laptop", "camera"]);
});

test("persistence failure cannot launch camera work or leave an accepted job", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eufymea-write-failure-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const blocker = path.join(dir, "file");
  fs.writeFileSync(blocker, "not a folder");
  const store = new AppStore(path.join(blocker, "state.json"));
  let calls = 0;
  store.setDownloadRunner(async () => { calls++; return { bytesDone: 1, bytesTotal: 1 }; });
  await assert.rejects(store.createDownloads([{ recordingId: "1", targetDir: dir }]));
  assert.equal(calls, 0);
  assert.equal(store.getDownloads().length, 0);
});

test("cancellation retains camera ownership until the runner actually releases it", async () => {
  const store = new AppStore();
  let release!: () => void;
  store.setDownloadRunner(async () => {
    await new Promise<void>((resolve) => { release = resolve; });
    return { bytesDone: 1, bytesTotal: 1 };
  });
  const [job] = await store.createDownloads([{ recordingId: "9", targetDir: os.tmpdir() }]);
  store.cancelDownload(job.id);
  assert.equal(store.isDownloadBusy(), true);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.isDownloadBusy(), false);
});

test("batch Stop aborts once, cancels queued jobs, and reports stopping until cleanup finishes", async () => {
  const store = new AppStore();
  let release!: () => void;
  let calls = 0;
  let aborted = 0;
  store.setDownloadRunner(async ({ signal }) => {
    calls++;
    signal.addEventListener("abort", () => { aborted++; }, { once: true });
    await new Promise<void>((resolve) => { release = resolve; });
    throw signal.reason;
  });
  const jobs = await store.createDownloads(["4","5","6"].map((recordingId) => ({ recordingId, targetDir: os.tmpdir() })));
  store.stopAllDownloads();
  store.stopAllDownloads();
  assert.equal(aborted, 1);
  assert.ok(store.getDownloads().every(j => j.status === "canceled"));
  assert.equal(store.getDownloads().filter(j => j.phase === "stopping").length, 1);
  await assert.rejects(store.retryDownload(jobs[0].id), /released/);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(store.isDownloadBusy(), false);
  assert.ok(store.getDownloads().every(j => !j.phase));
});

test("capture bursts update bytes without flooding events; new phases publish immediately", async (t) => {
  t.mock.method(Date, "now", () => 1000);
  const phases: string[] = [];
  const listener = (message: any) => { if (message.event === "download.progress") phases.push(message.payload.phase); };
  bus.on("event", listener);
  t.after(() => { bus.off("event", listener); });
  const store = new AppStore();
  store.setDownloadRunner(async ({onProgress}) => {
    onProgress(0,null,"requesting");
    for (let n = 1; n <= 500; n++) onProgress(n,null);
    assert.equal(store.getDownloads()[0].bytes_done, 500);
    onProgress(500,500,"converting");
    onProgress(500,500,"verifying");
    return {bytesDone:500,bytesTotal:500};
  });
  await store.createDownloads([{recordingId:"7",targetDir:os.tmpdir()}]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(phases, ["requesting","receiving","converting","verifying"]);
  assert.equal(store.getDownloads()[0].status, "completed");
});
