import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import express, { type NextFunction, type Request, type Response } from "express";
import { WebSocketServer } from "ws";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { configurePhone, samePhoneOrigin } from "./phone-access.js";
import { bus } from "./events.js";
import { HOST, PORT, FRONTEND_DIR } from "./config.js";
import { hlsMimeType } from "./live-stream.js";
import { AppStore } from "./store.js";
import { savedPlayback } from "./saved-playback.js";
import { isValidDayKey, selectedDeleteIds } from "./recording-delete.js";
import { EufyRuntime } from "./eufy-runtime.js";
import { compatibilityRoutes } from "./compatibility-routes.js";
import { APP_DATA_DIR, HLS_VENDOR_FILE, PROJECT_ROOT } from "./app-paths.js";

if (!process.env.NODE_TEST_CONTEXT) dotenv.config({ path: path.join(PROJECT_ROOT, ".env") });
const runtime:EufyRuntime = new EufyRuntime(process.env.EUFYMEA_ALLOW_DELETE === "1",()=>compatibility.isActive());

const AUTH_DISABLED = process.env.EUFYMEA_DISABLE_AUTH !== "0";
if (AUTH_DISABLED && !["127.0.0.1","localhost","::1"].includes(HOST)) throw new Error("Unpaired HTTP access must stay on loopback. Use the paired HTTPS phone listener for Wi-Fi.");

interface SessionRequest extends Request {
  sessionToken?: string;
}

const app = express();
const store = new AppStore(path.join(APP_DATA_DIR, "app-state.json"));
const compatibility = compatibilityRoutes(()=>runtime.isLiveActive() || runtime.isSyncRunning() ||
  runtime.isDeleteDayRunning() || runtime.getClassificationState().running || store.isDownloadBusy());
app.use(compatibility.guard);
app.use(express.json({ limit: "512kb" }));

store.setDownloadRunner(async ({ recordingId, detection, targetPath, onProgress, signal }) => {
  const record = (await runtime.listCachedRecordings()).find((item) => item.record_id === Number(recordingId));
  if (!record || (detection !== "all" && record.human_detection !== detection)) {
    throw new Error("This recording no longer matches the original selection. Review it in the library before fetching.");
  }
  const result = await runtime.downloadRecordingToPath(Number(recordingId), targetPath, onProgress, signal);
  return { bytesDone: result.bytes, bytesTotal: result.bytes };
});

function requireSession(req: SessionRequest, res: Response, next: NextFunction): void {
  if (AUTH_DISABLED || res.locals.phonePaired === true) {
    req.sessionToken = "local-dev";
    next();
    return;
  }
  const token = req.header("X-Eufymea-Session") ?? (typeof req.query.session === "string" ? req.query.session : null);
  if (!token || !store.hasSession(token)) {
    res.status(401).json({ error: "Missing or invalid session" });
    return;
  }
  req.sessionToken = token;
  next();
}

function sendInternalError(res: Response, error: unknown): void {
  res.status(500).json({
    error: "internal_error",
    message: error instanceof Error ? error.message : String(error),
  });
}

// ── status ──
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, ts: new Date().toISOString(), runtime: runtime.getRuntimeInfo() });
});

app.get("/api/status", requireSession, (_req, res) => {
  res.json({
    runtime: runtime.getRuntimeInfo(),
    sync: runtime.getSyncState(),
    delete_day: runtime.getDeleteDayState(),
    classification: runtime.getClassificationState(),
    live: runtime.getLiveState(),
    controls: runtime.getCameraControls(),
    cache: runtime.getCacheStats(),
    downloads: store.getDownloads().filter((j) => j.status === "queued" || j.status === "running").length,
  });
});

// ── live camera ──
app.get("/api/live", requireSession, (_req, res) => {
  res.json({ live: runtime.getLiveState(), controls: runtime.getCameraControls() });
});

app.post("/api/live/start", requireSession, async (_req, res) => {
  if (store.isDownloadBusy()) {
    res.status(409).json({ message: "Finish or stop the downloads before starting live view." });
    return;
  }
  if (runtime.isSyncRunning()) {
    res.status(409).json({ error: "camera_busy_sync", message: "Stop the recording sync before starting live view." });
    return;
  }
  if (runtime.isDeleteDayRunning()) {
    res.status(409).json({ error: "camera_busy_delete", message: "Wait for the camera deletion to finish before starting live view." });
    return;
  }
  try {
    const live = await runtime.startLiveStream();
    res.status(live.phase === "error" ? 500 : 202).json({ live, controls: runtime.getCameraControls() });
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.get("/api/live/log", requireSession, (_req, res) => {
  const file = runtime.getLiveLogFile();
  if (!file) {
    res.status(404).type("text/plain").send("No live-stream diagnostics have been recorded yet.\n");
    return;
  }
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(file);
});

app.get("/api/sync/log", requireSession, (_req, res) => {
  const file = runtime.getSyncLogFile();
  if (!file) {
    res.status(404).type("text/plain").send("No recording-sync diagnostics have been recorded yet.\n");
    return;
  }
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(file);
});

app.get("/api/delete-day/log", requireSession, (_req, res) => {
  const file = runtime.getDeleteLogFile();
  if (!file) {
    res.status(404).type("text/plain").send("No camera-delete diagnostics have been recorded yet.\n");
    return;
  }
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(file);
});

app.post("/api/live/stop", requireSession, async (_req, res) => {
  try {
    res.json({ live: await runtime.stopLiveStream() });
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.get("/api/live/hls/:file", requireSession, (req, res) => {
  const file = runtime.getLiveHlsFile(String(req.params.file));
  if (!file) {
    res.status(404).json({ error: "live_segment_unavailable" });
    return;
  }
  res.setHeader("Content-Type", hlsMimeType(file));
  res.setHeader("Cache-Control", file.endsWith(".m3u8") ? "no-store" : "private, max-age=15");
  res.sendFile(file);
});

app.get("/api/live/audio.mp3", requireSession, (req, res) => {
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  const detach = runtime.addLiveAudioSink(res);
  if (!detach) {
    res.end();
    return;
  }
  req.on("close", detach);
});

app.post("/api/live/ptz", requireSession, async (req, res) => {
  try {
    await runtime.panTilt(req.body?.direction, req.body?.action);
    res.status(202).json({ sent: true });
  } catch (error) {
    res.status(400).json({ error: "ptz_failed", message: error instanceof Error ? error.message : String(error) });
  }
});

app.put("/api/live/settings/:name", requireSession, async (req, res) => {
  try {
    const setting = await runtime.setCameraSetting(req.params.name, req.body?.value);
    res.status(202).json({ sent: true, setting, controls: runtime.getCameraControls() });
  } catch (error) {
    res.status(400).json({ error: "setting_failed", message: error instanceof Error ? error.message : String(error) });
  }
});

app.post("/api/live/actions/:action", requireSession, async (req, res) => {
  try {
    await runtime.runCameraAction(req.params.action, req.body?.value);
    res.status(202).json({ sent: true });
  } catch (error) {
    res.status(400).json({ error: "action_failed", message: error instanceof Error ? error.message : String(error) });
  }
});

// ── recordings (cache-first: instant) ──
app.get("/api/recordings", requireSession, async (req, res) => {
  try {
    const humanOnly = req.query.human_only === "1" || req.query.human_only === "true";
    const recordings = await runtime.listCachedRecordings(humanOnly, req.query.analyze === "laptop" && !store.isDownloadBusy());
    res.json({
      recordings,
      count: recordings.length,
      cache: runtime.getCacheStats(),
      sync: runtime.getSyncState(),
      delete_day: runtime.getDeleteDayState(),
      classification: runtime.getClassificationState(),
    });
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.patch("/api/recordings/:recordId/star", requireSession, async (req, res) => {
  const recordId = Number(req.params.recordId);
  if (!Number.isSafeInteger(recordId) || recordId <= 0 || typeof req.body?.starred !== "boolean") {
    res.status(400).json({ error: "A valid record ID and boolean starred value are required" });
    return;
  }
  try {
    res.json({ recording: await runtime.setRecordingStar(recordId, req.body.starred) });
  } catch (error) {
    res.status(404).json({
      error: "recording_not_found",
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

// ── local person analysis (returns immediately; progress via SSE) ──
app.post("/api/classify", requireSession, async (req, res) => {
  try {
    const classification = await runtime.startPersonAnalysis(req.body?.force === true);
    res.status(classification.running ? 202 : 200).json({ classification });
  } catch (error) {
    sendInternalError(res, error);
  }
});

// ── sync (returns immediately; progress via SSE) ──
app.post("/api/sync", requireSession, (req, res) => {
  if (store.isDownloadBusy()) {
    res.status(409).json({ message: "Finish or stop the downloads before syncing." });
    return;
  }
  const daysBack = Number(req.body?.days_back ?? 3);
  const force = req.body?.force === true;
  const day = req.body?.day;
  if (day !== undefined && (typeof day !== "string" || !isValidDayKey(day))) {
    res.status(400).json({message:"Choose a valid camera day."});
    return;
  }
  if (runtime.isSyncRunning()) {
    res.status(409).json({ error: "sync_already_running", sync: runtime.getSyncState() });
    return;
  }
  if (runtime.isLiveActive()) {
    res.status(409).json({
      error: "camera_busy_live",
      message: "Stop live view before syncing recordings. The C220 cannot fetch its recording database while live view owns the P2P channel.",
    });
    return;
  }
  if (runtime.isDeleteDayRunning()) {
    res.status(409).json({
      error: "camera_busy_delete",
      message: "Wait for the camera deletion to finish before syncing recordings.",
    });
    return;
  }
  void runtime.syncRecordings({ daysBack: Number.isFinite(daysBack) ? daysBack : 3, force: !!day || force, day });
  res.status(202).json({ sync: runtime.getSyncState() });
});

app.post("/api/sync/stop", requireSession, (_req, res) => {
  runtime.requestSyncStop();
  res.json({ sync: runtime.getSyncState() });
});

// ── destructive camera recording actions ──
app.get("/api/recording-days/:day/delete-preview", requireSession, async (req, res) => {
  try {
    res.json({ preview: await runtime.getDeleteDayPreview(String(req.params.day)) });
  } catch (error) {
    res.status(400).json({
      error: "invalid_delete_day",
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

app.post("/api/recording-selection/preview", requireSession, async (req,res) => {
  try { res.json({preview:await runtime.getSelectionPreview(selectedDeleteIds(req.body?.record_ids))}); }
  catch(error) {res.status(400).json({message:error instanceof Error?error.message:String(error)});}
});
app.post("/api/recording-selection/delete", requireSession, async (req,res) => {
  try {
    const deletion=await runtime.startDeleteSelection(selectedDeleteIds(req.body?.record_ids),req.body?.confirmation,()=>store.isDownloadBusy());
    res.status(202).json({deletion});
  } catch(error) {res.status(409).json({message:error instanceof Error?error.message:String(error)});}
});

app.post("/api/recording-days/:day/selection-preview", requireSession, async (req, res) => {
  try {
    const ids = selectedDeleteIds(req.body?.record_ids);
    res.json({preview:await runtime.getDeleteDayPreview(String(req.params.day), ids)});
  } catch (error) { res.status(400).json({message:error instanceof Error ? error.message : String(error)}); }
});

app.post(["/api/recording-days/:day/delete","/api/recording-days/:day/selection-delete"], requireSession, async (req, res) => {
  if (store.isDownloadBusy()) {
    res.status(409).json({
      error: "camera_busy_download",
      message: "Finish or cancel active downloads before deleting recordings from the camera.",
    });
    return;
  }
  try {
    const scoped = req.path.replace(/\/$/,"").toLowerCase().endsWith("/selection-delete");
    if (!scoped && req.body?.record_ids !== undefined) throw new Error("Use selection review to delete specific recordings.");
    const deletion = await runtime.startDeleteDay(
      String(req.params.day),
      typeof req.body?.confirmation === "string" ? req.body.confirmation : "",
      () => store.isDownloadBusy(),
      scoped ? selectedDeleteIds(req.body?.record_ids) : undefined,
    );
    res.status(202).json({ deletion });
  } catch (error) {
    res.status(409).json({
      error: "delete_day_rejected",
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

// ── thumbnails (cached on disk after first fetch) ──
app.get("/api/recordings/:recordId/thumbnail", requireSession, async (req, res) => {
  try {
    const recordId = Number(req.params.recordId);
    if (!Number.isFinite(recordId)) {
      res.status(400).json({ error: "invalid record id" });
      return;
    }
    const result = await runtime.getRecordingThumbnail(recordId, () => store.isDownloadBusy());
    if (result === "busy") {
      res.setHeader("Retry-After", "120");
      res.status(429).json({ error: "camera_busy" });
      return;
    }
    if (!result) {
      res.status(404).json({ error: "thumbnail_unavailable" });
      return;
    }
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "max-age=31536000, immutable");
    res.sendFile(result.file);
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.get("/api/latest-thumbnail", requireSession, async (_req, res) => {
  try {
    const result = await runtime.getLatestThumbnail();
    if (!result) {
      res.status(502).json({ error: "Camera did not respond within 210 seconds." });
      return;
    }
    res.setHeader("Content-Type", "image/jpeg");
    res.send(result.jpeg);
  } catch (error) {
    sendInternalError(res, error);
  }
});

// ── downloads ──
app.post("/api/downloads", requireSession, async (req, res) => {
  if (runtime.isLiveActive() || runtime.isSyncRunning()) {
    res.status(409).json({ message: "Finish live view or sync before fetching recordings." });
    return;
  }
  const { record_ids, detection = "camera" } = req.body ?? {};
  if (!["all", "camera", "laptop"].includes(detection)) {
    res.status(400).json({ message: "Unknown recording detection filter." });
    return;
  }
  if (!Array.isArray(record_ids) || record_ids.length === 0) {
    res.status(400).json({ error: "record_ids[] is required" });
    return;
  }
  if (runtime.isDeleteDayRunning()) {
    res.status(409).json({ error: "camera_busy_delete", message: "Wait for the camera deletion to finish before downloading recordings." });
    return;
  }
  try {
    const targetDir = store.getSettings().download_path;
    const recordings = await runtime.listCachedRecordings(false);
    if (runtime.isSyncRunning() || runtime.isLiveActive() || runtime.isDeleteDayRunning()) {
      res.status(409).json({ message: "The camera became busy. Finish the current operation before fetching." });
      return;
    }
    if (record_ids.some((id) => !Number.isSafeInteger(Number(id)) || Number(id) <= 0
      || !recordings.some((record) => record.record_id === Number(id)))) {
      res.status(400).json({ message: "Select recordings from the current library before fetching." });
      return;
    }
    if (detection !== "all" && record_ids.some((id) =>
      !recordings.some((record) => record.record_id === Number(id) && record.human_detection === detection))) {
      res.status(409).json({ message: "The selection no longer matches the detection filter. Review the recordings before fetching." });
      return;
    }
    const jobs = await store.createDownloads(
      record_ids.map((id: number | string) => {
        const saved = recordings.find((record) => record.record_id === Number(id))?.downloaded_path;
        return { recordingId: String(Number(id)), detection, targetDir: saved ? path.dirname(saved) : targetDir };
      }),
    );
    res.status(202).json({ jobs });
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.get("/api/downloads", requireSession, (_req, res) => {
  res.json({ jobs: store.getDownloads() });
});

app.post("/api/downloads/stop-all", requireSession, (_req, res) => {
  try {
    store.stopAllDownloads();
    res.json({ jobs: store.getDownloads() });
  } catch (error) { sendInternalError(res, error); }
});

app.post("/api/downloads/:id/retry", requireSession, async (req, res) => {
  if (runtime.isDeleteDayRunning() || runtime.isLiveActive() || runtime.isSyncRunning()) {
    res.status(409).json({ message: "Finish the current camera operation before retrying a download." });
    return;
  }
  try { res.status(202).json({ jobs: await store.retryDownload(String(req.params.id)) }); }
  catch (error) { res.status(409).json({ message: error instanceof Error ? error.message : String(error) }); }
});

app.post("/api/downloads/:id/cancel", requireSession, (req, res) => {
  try {
    const job = store.cancelDownload(String(req.params.id));
    if (!job) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json({ job });
  } catch (error) { sendInternalError(res, error); }
});

// ── playback of downloaded files (range-capable) ──
app.get("/api/recordings/:recordId/play", requireSession, savedPlayback((id) => runtime.findSavedRecording(id)));

// ── settings ──
app.get("/api/settings", requireSession, (_req, res) => {
  res.json({ settings: store.getSettings() });
});

app.put("/api/settings", requireSession, (req, res) => {
  try { res.json({ settings: store.updateSettings(req.body ?? {}) }); }
  catch (error) { res.status(400).json({ message: error instanceof Error ? error.message : String(error) }); }
});

// ── SSE ──
app.get("/api/events", requireSession, (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  res.write(`event: hello\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
  const onEvent = (entry: unknown) => {
    res.write(`event: message\ndata: ${JSON.stringify(entry)}\n\n`);
  };
  bus.on("event", onEvent);
  const keepalive = setInterval(() => res.write(`: keepalive\n\n`), 25_000);
  req.on("close", () => {
    clearInterval(keepalive);
    bus.off("event", onEvent);
  });
});

app.get("/vendor/hls.min.js", (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.sendFile(HLS_VENDOR_FILE);
});

app.use(express.static(FRONTEND_DIR, {
  etag: false,
  lastModified: false,
  setHeaders: (res) => res.setHeader("Cache-Control", "no-store"),
}));
app.get("*", (_req, res) => {
  res.sendFile(path.join(FRONTEND_DIR, "index.html"));
});

const desktop = express();
let listeningPort = PORT;
desktop.use((req, res, next) => {
  const host = req.headers.host;
  if ((host !== `127.0.0.1:${listeningPort}` && host !== `localhost:${listeningPort}`) ||
      !samePhoneOrigin("http://" + host, req.method, req.headers)) {
    res.sendStatus(403);
    return;
  }
  res.set("Content-Security-Policy", "frame-ancestors 'none'");
  next();
});
const phone = configurePhone(desktop, app, path.join(APP_DATA_DIR,"phone-access"), PORT);
if (!phone) desktop.get("/phone-access",(_req,res)=>res.status(503).type("text").send("Phone access is not configured on this laptop. See the Wi-Fi phone access section of the project README."));
desktop.use("/api/compatibility",requireSession,compatibility.router);
desktop.use(app);
export const server = desktop.listen(PORT, HOST, () => {
  const address = server.address();
  if (address && typeof address !== "string") listeningPort = address.port;
  console.log(`Eufymea backend listening on http://${HOST}:${listeningPort}`);
});

// Browser microphone -> WebSocket chunks -> ffmpeg AAC/ADTS -> Eufy talkback.
// WebSockets are used only for upstream mic audio; live video remains ordinary
// authenticated HLS so browser refresh/reconnect behavior stays simple.
const talkbackWss = new WebSocketServer({ noServer: true });

talkbackWss.on("connection", (ws, request) => {
  const requestUrl = new URL(request.url ?? "/api/live/talkback", `http://${HOST}:${PORT}`);
  const format = requestUrl.searchParams.get("format") === "ogg" ? "ogg" : "webm";
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let closed = false;
  let session: Awaited<ReturnType<typeof runtime.openTalkback>> | null = null;

  const sendState = (state: string, message?: string) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: "status", state, message: message ?? "" }));
  };
  sendState("starting", "Opening camera talkback…");

  ws.on("message", (data, isBinary) => {
    if (!isBinary || closed) return;
    const chunk = Buffer.isBuffer(data)
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data as ArrayBuffer);
    if (session) {
      session.write(chunk);
      return;
    }
    pending.push(chunk);
    pendingBytes += chunk.length;
    if (pendingBytes > 4 * 1024 * 1024) {
      closed = true;
      ws.close(1009, "Talkback startup buffer exceeded");
    }
  });

  void runtime.openTalkback(format).then((opened) => {
    session = opened;
    if (closed) {
      void opened.close();
      return;
    }
    for (const chunk of pending) opened.write(chunk);
    pending.length = 0;
    pendingBytes = 0;
    sendState("ready", "Talkback connected");
  }).catch((error) => {
    sendState("error", error instanceof Error ? error.message : String(error));
    if (ws.readyState === 1) ws.close(1011, "Talkback failed");
  });

  const close = () => {
    if (closed) return;
    closed = true;
    pending.length = 0;
    void session?.close();
  };
  ws.on("close", close);
  ws.on("error", close);
});

function upgrade(request:IncomingMessage, socket:Duplex, head:Buffer, paired:boolean) {
  const requestUrl = new URL(request.url ?? "/", `http://${HOST}:${PORT}`);
  if (requestUrl.pathname !== "/api/live/talkback" || compatibility.isActive()) {
    socket.destroy();
    return;
  }
  const allowedOrigins = new Set([`http://${HOST}:${listeningPort}`, `http://localhost:${listeningPort}`]);
  const origin = request.headers.origin;
  if (!paired && (!origin || !allowedOrigins.has(origin))) {
    socket.destroy();
    return;
  }
  if (!paired && !AUTH_DISABLED) {
    const token = requestUrl.searchParams.get("session");
    if (!token || !store.hasSession(token)) {
      socket.destroy();
      return;
    }
  }
  talkbackWss.handleUpgrade(request, socket, head, (ws) => talkbackWss.emit("connection", ws, request));
}
server.on("upgrade",(req,socket,head)=>upgrade(req,socket,head,false));
phone?.server.on("upgrade",(req,socket,head)=>{
  if (!phone.acceptsUpgrade(req)) {socket.destroy();return;}
  upgrade(req,socket,head,true);
});

async function shutdown(): Promise<void> {
  phone?.server.close();
  phone?.disconnect();
  talkbackWss.close();
  await runtime.shutdown();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

function stopServer() {
    shutdown()
      .catch(() => { /* ignore */ })
      .finally(() => process.exit(0));
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, stopServer);
}
// Only the tray owns this private pipe. Closing an ordinary console's stdin must not stop the app.
if (process.argv.includes("--tray-owned")) {
  process.stdin.once("end", () => {
    for (const ws of talkbackWss.clients) ws.terminate();
    server.closeAllConnections();
    stopServer();
  });
  process.stdin.resume();
}
