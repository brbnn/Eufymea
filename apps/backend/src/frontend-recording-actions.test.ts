import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { pathToFileURL } from "node:url";

const frontendDir = path.resolve(process.cwd(), "apps", "frontend");
const appSource = fs.readFileSync(path.join(frontendDir, "app.js"), "utf8");
const htmlSource = fs.readFileSync(path.join(frontendDir, "index.html"), "utf8");
const stylesSource = fs.readFileSync(path.join(frontendDir, "styles.css"), "utf8");

test("a failed thumbnail retries without refreshing and ignores cards that have been removed", () => {
  const h = browserHarness();
  const img = Object.assign(h.element("image"), { isConnected:true });
  const note = h.element("note");
  Object.assign(h.context, {img,note});
  assert.equal(h.run("typeof attachRecordingPreview"), "function");
  h.run("attachRecordingPreview(img, note, 42, false)");
  img.onerror();
  assert.equal(h.timers.size, 1);
  const firstUrl = img.src;
  [...h.timers.values()][0]();
  assert.notEqual(img.src, firstUrl);
  img.onload();
  assert.equal(note.hidden, true);
  h.run("attachRecordingPreview(img, note, 43, false)");
  img.onerror();
  img.isConnected = false;
  const lastUrl = img.src;
  [...h.timers.values()].at(-1)!();
  assert.equal(img.src, lastUrl);
});

test("live timing distinguishes a camera shift on either axis from an unchanged scene", async () => {
  const {sceneShift} = await import(pathToFileURL(path.join(frontendDir, "live-timing.mjs")).href);
  const frame = Uint8Array.from({ length:144*84 }, (_, i) => ((i * 43) ^ (i >> 5) ^ (i * i >> 3)) & 255);
  for (const vertical of [false,true]) {
    assert.equal(sceneShift(frame, frame, vertical), 0);
    for (const d of [-4, 5]) {
      const after = frame.map((_, i) => frame[i - d * (vertical ? 144 : 1)] ?? 0);
      assert.equal(sceneShift(frame, after, vertical), d);
    }
  }
});

test("the library opens first and downloads stay in page flow above the recordings", () => {
  const camera = htmlSource.indexOf('id="live-panel"');
  const downloads = htmlSource.indexOf('id="tray"');
  const library = htmlSource.indexOf('aria-label="Recording library"');
  const cards = htmlSource.indexOf('id="recordings"');
  assert.ok(library >= 0 && library < downloads && downloads < cards && cards < camera);
  for (const rule of stylesSource.matchAll(/\.tray\s*\{([^}]+)\}/g)) {
    assert.doesNotMatch(rule[1], /position:\s*(fixed|absolute|sticky)/);
  }
});

test("switching to Live and back preserves the library's filters and reading position", () => {
  const h = browserHarness();
  const win = {scrollY: 0, scrollTo(_x: number, y: number) { this.scrollY = y; }};
  h.context.window = win;
  h.run("showDestination(false)");
  assert.equal(h.element("library-view").hidden, false);
  assert.equal(h.element("live-panel").hidden, true);
  h.element("day-filter").value = "2026-12-01";
  win.scrollY = 4800;
  h.run("showDestination(true)");
  assert.equal(win.scrollY, 0);
  assert.equal(h.element("live-panel").hidden, false);
  assert.equal(h.element("recording-controls").hidden, true);
  assert.equal(h.element("nav-live").ariaCurrent, "page");
  h.run("showDestination(false)");
  assert.equal(win.scrollY, 4800);
  assert.equal(h.element("nav-recordings").ariaCurrent, "page");
  assert.equal(h.element("day-filter").value, "2026-12-01");
});

test("storage review lists older SD days even when motion is hidden, excluding local-only clips", () => {
  const h = browserHarness();
  h.run('state.recordings = [{day:"2026-12-01",human_detection:"camera",starred:true},{day:"2026-11-28"},{day:"2026-11-28",starred:true},{day:"2026-11-20",camera_available:false}]');
  assert.equal(h.run('JSON.stringify(storageDays())'), JSON.stringify([["2026-11-28",{total:2,starred:1}],["2026-12-01",{total:1,starred:1}]]));
});

test("day deletion uses an accessible two-step dialog instead of typed confirmation", () => {
  assert.doesNotMatch(appSource, /window\.prompt/);
  assert.match(htmlSource, /id="delete-dialog"/);
  assert.match(htmlSource, /role="alertdialog"/);
  assert.match(htmlSource, /id="delete-dialog-confirm">Delete recordings/);
  assert.match(stylesSource, /\.confirm-dialog \.delete-warning \{[^}]*font-size: 17px/s);
});

test("a stopped backend is visible instead of leaving apparently frozen controls", () => {
  assert.match(htmlSource, /id="connection-banner" role="alert"/);
  assert.match(htmlSource, /Connection interrupted/);
  assert.match(appSource, /setBackendOnline\(false\)/);
  assert.match(appSource, /es\.onerror = \(\) =>/);
});

test("an ambiguous deletion response can only check status, never submit again", async () => {
  const h=browserHarness();
  h.run('let posts=0, checks=0; api=async()=>{posts++;throw Error("disconnected")}; refreshStatus=async()=>{checks++;return {delete_day:{day:"2026-12-01",confirmation:"someone-else"}}}; state.deleteDialog={preview:{day:"2026-12-01",confirmation:"approved"},submitting:false}');
  await h.run('confirmDeleteDay()');
  assert.equal(h.element("delete-dialog-confirm").textContent,"Check deletion status");
  await h.run('confirmDeleteDay()'); await h.run('confirmDeleteDay()');
  assert.equal(h.run('posts'),1); assert.equal(h.run('checks'),2);
  assert.equal(h.run('state.deleteDialog.checkOnly'),true);
});

test("selection confirmation posts only reviewed IDs; a changed selection cannot submit", async () => {
  const h=browserHarness();
  h.run('let calls=[]; api=async(url,opts)=>{calls.push([url,JSON.parse(opts.body)]);return {deletion:{}}}; updateDeleteDayUI=renderRecordings=()=>{}; state.selected=new Set([1,2]); state.deleteDialog={ids:[1,3],preview:{day:"2026-12-02",confirmation:"example"}}');
  await h.run("confirmDeleteDay()");
  assert.equal(h.run("calls.length"),0);
  h.run('state.deleteDialog={ids:[1,2],preview:{day:"2026-12-02",confirmation:"reviewed"}}');
  await h.run("confirmDeleteDay()");
  assert.equal(h.run("JSON.stringify(calls)"),JSON.stringify([["/api/recording-days/2026-12-02/selection-delete",{confirmation:"reviewed",record_ids:[1,2]}]]));
});

function browserHarness() {
  const elements = new Map<string, any>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, {
      hidden: true, disabled: false, dataset: {}, style: {}, textContent: "",
      classList: { add() {}, remove() {}, toggle() {} },
      appendChild() {},
      focus() { this.focused = true; },
    });
    return elements.get(id);
  };
  const sources: any[] = [];
  const timers = new Map<number, () => void>();
  const context = vm.createContext({
    AbortSignal,
    localStorage: { getItem: () => null },
    document: { body: element("body"), getElementById: element, querySelectorAll: () => [], createElement: () => element(String(Math.random())) },
    EventSource: class {
      closed = false;
      constructor() { sources.push(this); }
      close() { this.closed = true; }
      onmessage?: (event: {data:string}) => void;
      addEventListener(name: string, cb: (event: {data:string}) => void) { if (name === "message") this.onmessage = cb; }
    },
    setTimeout: (fn: () => void) => { const id = timers.size + 1; timers.set(id, fn); return id; },
    clearTimeout: (id: number) => timers.delete(id),
  });
  vm.runInContext(appSource.split("// ─── wire up ───")[0], context);
  return { context, element, sources, timers, run: (code: string) => vm.runInContext(code, context) };
}

test("card verification during deletion does not toast or reload the library for every clip", () => {
  const h=browserHarness();
  h.run('let notices=0; state.deleteDay={running:true}; updateSyncUI=toast=loadRecordings=refreshStatus=()=>{notices++}; connectSSE()');
  for (const event of ["sync.progress","sync.state_changed"])
    h.sources[0].onmessage({data:JSON.stringify({event,payload:{running:false,phase:"done"}})});
  assert.equal(h.run("notices"),0);
});

test("canceling deletion restores the original button without submitting", () => {
  const h = browserHarness();
  const trigger = h.element("trigger");
  trigger.disabled = true;
  h.context.trigger = trigger;
  h.run('state.deleteDialog = { trigger, submitting: false }; closeDeleteDialog();');
  assert.equal(trigger.disabled, false);
  assert.equal(trigger.focused, true);
  assert.equal(h.element("delete-dialog").hidden, true);
});

test("reconnect keeps one event source, ignores stale errors and refreshes missed work", async () => {
  const h = browserHarness();
  h.run('let refreshes = []; refreshStatus = async () => refreshes.push("status"); loadRecordings = async () => refreshes.push("recordings"); refreshJobs = async () => refreshes.push("jobs"); connectSSE(); connectSSE();');
  assert.equal(h.sources[0].closed, true);
  h.sources[0].onerror();
  assert.equal(h.timers.size, 0);
  h.sources[1].onerror();
  assert.equal(h.timers.size, 1);
  h.run("connectSSE()");
  assert.equal(h.timers.size, 0);
  h.sources[2].onopen();
  await Promise.resolve();
  assert.equal(h.run('refreshes.join(",")'), "status,recordings,jobs");
  assert.equal(h.element("connection-banner").hidden, true);
});

test("human filter does not discard downloaded records needed by tray actions", async () => {
  const h = browserHarness();
  h.run('api = async (url) => { if (url !== "/api/recordings") throw Error("Unexpected filtered request"); return {recordings: [{record_id: 1, has_person: false, downloaded_path: "clip.mp4"}]}; }; updateDeleteDayUI = () => {}; updateClassificationUI = () => {}; renderRecordings = () => {}; renderTray = () => {};');
  await h.run("loadRecordings()");
  assert.equal(h.run("recById(1).downloaded_path"), "clip.mp4");
  assert.equal(h.run("state.detection"), "camera");
});

test("a slow old catalog response cannot overwrite a newer page of recordings", async () => {
  const h = browserHarness();
  h.run('const pending=[]; api=() => new Promise(resolve=>pending.push(resolve)); updateDeleteDayUI=updateClassificationUI=renderRecordings=renderTray=()=>{};');
  const old = h.run("loadRecordings()"), fresh = h.run("loadRecordings()");
  h.run('pending[1]({recordings:[{record_id:2}]})'); await fresh;
  h.run('pending[0]({recordings:[]})'); await old;
  assert.equal(h.run('state.recordings[0]?.record_id'), 2);
});

test("dismissed deletion stays dismissed across polls but a new operation is visible", () => {
  const h = browserHarness();
  h.run('state.dismissedDeletion = "old"; updateDeleteDayUI({phase:"done", running:false, started_at:"old", total:1, processed:1});');
  assert.equal(h.element("delete-banner").hidden, true);
  h.run('updateDeleteDayUI({phase:"connecting", running:true, started_at:"new", total:1, processed:0});');
  assert.equal(h.element("delete-banner").hidden, false);
});

test("library filters compose and hidden motion clips leave the fetch selection", () => {
  const h = browserHarness();
  h.run('updateSelectionBar = () => {}; let shown = []; renderCard = (r) => { shown.push(r.record_id); return {}; }; state.recordings = [{record_id:1,day:"2026-11-28",human_detection:"camera",starred:true,downloaded_path:"saved.mp4"},{record_id:2,day:"2026-11-28",human_detection:"laptop",starred:true,downloaded_path:"laptop.mp4"},{record_id:3,day:"2026-11-27",human_detection:"camera",starred:true},{record_id:4,day:"2026-11-28",human_detection:"camera",starred:false,downloaded_path:"other.mp4"}]; state.selected = new Set([1,2,3,4]); state.savedOnly = true; state.starredOnly = true; state.dayFilter = "2026-11-28"; renderRecordings();');
  assert.equal(h.run('shown.join(",")'), "1");
  assert.equal(h.run('[...state.selected].join(",")'), "1");
  assert.equal(h.run("state.recordings.length"), 4);
  h.run('state.detection = "laptop"; shown = []; renderRecordings();');
  assert.equal(h.run('shown.join(",")'), "2");
  assert.equal(h.run("state.selected.size"), 0);
});

test("changing the day filter preserves intentional selections from other dates", () => {
  const h=browserHarness();
  h.run('updateSelectionBar=()=>{}; renderCard=()=>({}); state.recordings=[{record_id:1,day:"2026-11-28",human_detection:"camera"},{record_id:2,day:"2026-11-29",human_detection:"camera"}]; state.selected=new Set([1]); state.dayFilter="2026-11-29"; renderRecordings(); state.selected.add(2); state.dayFilter="2026-11-28"; renderRecordings();');
  assert.equal(h.run('[...state.selected].join(",")'),"1,2");
});

test("completed recordings expose both playback and folder-aware laptop saving", () => {
  assert.match(appSource, /showSaveFilePicker/);
  assert.match(appSource, /Watch/);
  assert.match(appSource, /Save to this device/);
  assert.match(appSource, /Recording is ready/);
});

test("fetch phases distinguish waiting, bytes, MP4 validation and cleanup; Stop cannot falsely re-enable Sync", () => {
  const h = browserHarness();
  h.run('state.jobs = [{id:"a", status:"canceled", phase:"stopping"}]; updateSyncUI(null)');
  assert.equal(h.element("sync-btn").disabled, true);
  assert.equal(h.element("live-start-btn").disabled, true);
  assert.match(h.run("fetchStatusText(state.jobs[0])"), /releasing/);
  for (const [phase, label] of [["requesting", "first video data"], ["receiving", "Receiving"], ["converting", "Creating MP4"], ["verifying", "entire video"]]) {
    assert.match(h.run(`fetchStatusText({status:"running", phase:"${phase}", bytes_done:1048576})`), new RegExp(label));
  }
  h.run('delete state.jobs[0].phase; updateCameraButtons()');
  assert.equal(h.element("sync-btn").disabled, false);
});

test("live progress updates text in place and batch queue events share one refresh", () => {
  const h = browserHarness();
  h.run('let refreshes = 0; refreshJobs = () => { refreshes++; }; state.jobs = [{id:"abc",status:"running"}]; connectSSE()');
  const message = (event: string, payload: any) => h.sources[0].onmessage({data: JSON.stringify({event,payload})});
  message("download.progress", {id:"abc",status:"running",phase:"verifying",bytes_done:1048576});
  assert.match(h.element("fetch-status-abc").textContent, /entire video/);
  assert.equal(h.run("refreshes"), 0);
  for (let i=0; i<30; i++) message("download.state_changed", {status:"queued"});
  assert.equal(h.timers.size, 1);
  for (const callback of h.timers.values()) callback();
  assert.equal(h.run("refreshes"), 1);
});

test("cold-start capabilities reach the controls without waiting for a status poll", async () => {
  const h = browserHarness();
  h.run('updateLiveUI = () => {}; api = async () => ({controls:{capabilities:{ptz:true}}}); applyCameraControls = c => { state.controls=c }; connectSSE()');
  h.sources[0].onmessage({data:JSON.stringify({event:"live.state_changed",payload:{phase:"starting"}})});
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(h.run("state.controls?.capabilities?.ptz"), true);
});
