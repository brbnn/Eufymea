"use strict";

// ─── state ───
const state = {
  recordings: [],
  detection: ["all", "laptop", "camera"].includes(localStorage.getItem("eufymea_detection"))
    ? localStorage.getItem("eufymea_detection") : localStorage.getItem("eufymea_human_only") === "0" ? "all" : "camera",
  starredOnly: localStorage.getItem("eufymea_starred_only") === "1",
  savedOnly: localStorage.getItem("eufymea_saved_only") === "1",
  dayFilter: "",
  selected: new Set(),
  jobs: [],
  sync: null,
  syncRunning: false,
  syncStopping: false,
  deleteDay: null,
  classification: null,
  cache: null,
  live: null,
  controls: null,
  hls: null,
  liveMediaKey: null,
  liveMediaPendingKey: null,
  hlsRetryTimer: null,
  hlsRetryCount: 0,
  audioEnabled: false,
  talkSocket: null,
  mediaRecorder: null,
  micStream: null,
  talkbackSendChain: Promise.resolve(),
  lastLiveError: null,
  recordingDownloadReady: false,
  recordingDownloadBlocker: "Stored recording playback is not ready yet.",
  backendOnline: null,
  sseRetryTimer: null,
  eventSource: null,
  dismissedDeletion: null,
  deleteDialog: null,
};

const $ = (id) => document.getElementById(id);

// ─── api ───
async function api(path, opts = {}) {
  if (document.body.dataset.demo) {
    if (path.endsWith("/star")) return {recording: JSON.parse(opts.body)};
    if (path.startsWith("/api/recordings")) return {recordings: state.recordings};
    throw new Error("Camera actions are unavailable in this offline demo.");
  }
  let res;
  try {
    res = await fetch(path, {
      headers: { "Content-Type": "application/json" },
      ...opts,
    });
  } catch (error) {
    setBackendOnline(false);
    throw new Error("Cannot reach the app server. Check that it is running, then press Check again.", { cause: error });
  }
  setBackendOnline(true);
  if (!res.ok) {
    let detail = "";
    try {
      const payload = await res.json();
      detail = payload.message || payload.error || "";
    } catch { /* ignore */ }
    throw Object.assign(new Error(detail || `${res.status} ${res.statusText}`), {status:res.status});
  }
  return res.json();
}

function setBackendOnline(online) {
  state.backendOnline = online;
  const banner = $("connection-banner");
  if (banner) banner.hidden = online;
  if (!online) setStatusPill("offline", "Connection interrupted");
}

// ─── toasts ───
function toast(message, kind = "info", ms = 5000) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), ms);
}

// ─── status ───
function setStatusPill(state_, text) {
  $("status-pill").dataset.state = state_;
  $("status-text").textContent = text;
}

async function refreshStatus() {
  try {
    const s = await api("/api/status", {signal:AbortSignal.timeout(10000)});
    if (s.runtime?.connected && s.runtime?.p2p_address) {
      setStatusPill("online", "Camera connected");
    } else if (s.runtime?.connected) {
      setStatusPill("connecting", "Connecting to camera…");
    } else {
      setStatusPill("offline", "Camera idle");
    }
    state.recordingDownloadReady = s.runtime?.recording_download_ready === true;
    const locked = s.runtime?.deletion_enabled !== true;
    $("selection-delete").hidden = $("storage-review-btn").hidden = locked;
    $("cleanup-locked").hidden = !locked;
    state.recordingDownloadBlocker = s.runtime?.recording_download_blocker || "Stored recording playback is not ready yet.";
    updateSelectionBar();
    updateDeleteDayUI(s.delete_day);
    if (!s.delete_day?.running) updateSyncUI(s.sync);
    updateClassificationUI(s.classification, s.cache);
    updateLiveUI(s.live, s.controls);
    return s;
  } catch {
    setStatusPill("offline", "Backend unreachable");
    return null;
  }
}

// ─── live camera ───
function mb(bytes) {
  return bytes > 0 ? `${(bytes / 1048576).toFixed(1)} MB` : "";
}

function applyCameraControls(controls) {
  if (!controls) return;
  state.controls = controls;
  const isLive = state.live?.phase === "live";
  for (const button of document.querySelectorAll(".ptz-button")) {
    button.disabled = !isLive || !controls.capabilities?.ptz;
  }
  for (const button of document.querySelectorAll("[data-preset]")) {
    button.disabled = !isLive || !controls.capabilities?.presets;
  }
  const presetsSupported = !!controls.capabilities?.presets;
  $("preset-label").hidden = !presetsSupported;
  $("preset-row").hidden = !presetsSupported;
  $("calibrate-btn").disabled = !isLive || !controls.capabilities?.calibrate;
  $("talkback-btn").disabled = !isLive || !controls.capabilities?.talkback || !navigator.mediaDevices?.getUserMedia;

  const settingElements = {
    autoNightvision: $("live-night-vision"),
    motionTracking: $("live-motion-tracking"),
    speaker: $("live-speaker"),
    speakerVolume: $("live-speaker-volume"),
    statusLed: $("live-status-led"),
    videoStreamingQuality: $("live-quality"),
  };
  for (const [name, element] of Object.entries(settingElements)) {
    const info = controls.settings?.[name];
    element.disabled = !info?.supported;
    if (!info?.supported || info.value === null || document.activeElement === element) continue;
    if (element.type === "checkbox") element.checked = !!info.value;
    else element.value = String(info.value);
  }
  $("speaker-volume-value").textContent = $("live-speaker-volume").value;
}

function clearLiveRetry() {
  if (state.hlsRetryTimer) clearTimeout(state.hlsRetryTimer);
  state.hlsRetryTimer = null;
  state.hlsRetryCount = 0;
}

function detachLiveVideo(resetRetry = true) {
  if (resetRetry) clearLiveRetry();
  if (state.hls) {
    try { state.hls.destroy(); } catch { /* ignore */ }
    state.hls = null;
  }
  const video = $("live-video");
  video.onerror = null;
  video.onloadedmetadata = null;
  video.pause();
  video.removeAttribute("src");
  video.load();
  state.liveMediaKey = null;
  state.liveMediaPendingKey = null;
}

function detachLiveMedia() {
  detachLiveVideo();
  const audio = $("live-audio");
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
}

function scheduleLiveVideoRetry(live, reason) {
  const key = live?.started_at;
  if (!key || state.live?.started_at !== key || !state.live?.running || !state.live?.hls_ready) return;
  if (state.hlsRetryTimer) return;
  state.hlsRetryCount += 1;
  const delay = Math.min(4000, 400 * (2 ** Math.min(state.hlsRetryCount - 1, 4)));
  detachLiveVideo(false);
  state.hlsRetryTimer = setTimeout(() => {
    state.hlsRetryTimer = null;
    if (state.live?.started_at === key && state.live?.running && state.live?.hls_ready) {
      attachLiveMedia(state.live);
    }
  }, delay);
  if (state.hlsRetryCount === 1) {
    console.warn(`Live video attachment failed (${reason}); retrying automatically.`);
  }
}

function attachLiveMedia(live) {
  const key = live.started_at;
  if (!live.hls_ready || !key || state.liveMediaKey === key || state.liveMediaPendingKey === key || state.hlsRetryTimer) return;
  detachLiveVideo(false);
  state.liveMediaPendingKey = key;
  const video = $("live-video");
  const source = `/api/live/hls/index.m3u8?t=${encodeURIComponent(key)}`;
  if (window.Hls?.isSupported()) {
    const hls = new window.Hls({
      lowLatencyMode: true,
      liveSyncDurationCount: 1,
      liveMaxLatencyDurationCount: 3,
      maxLiveSyncPlaybackRate: 1.5,
      backBufferLength: 4,
      maxBufferLength: 4,
    });
    state.hls = hls;
    hls.on(window.Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(source));
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
      if (state.hls !== hls) return;
      state.liveMediaPendingKey = null;
      state.liveMediaKey = key;
      state.hlsRetryCount = 0;
      video.play().catch(() => {});
    });
    hls.on(window.Hls.Events.LEVEL_UPDATED, () => {
      const livePosition = hls.liveSyncPosition;
      if (Number.isFinite(livePosition) && livePosition - video.currentTime > 2.5) {
        video.currentTime = livePosition;
      }
    });
    hls.attachMedia(video);
    hls.on(window.Hls.Events.ERROR, (_event, data) => {
      if (!data?.fatal) return;
      scheduleLiveVideoRetry(live, data.details || data.type || "HLS error");
    });
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.onloadedmetadata = () => {
      state.liveMediaPendingKey = null;
      state.liveMediaKey = key;
      state.hlsRetryCount = 0;
      video.play().catch(() => {});
    };
    video.onerror = () => scheduleLiveVideoRetry(live, "native HLS error");
    video.src = source;
  } else {
    state.liveMediaPendingKey = null;
    toast("This browser cannot play the live HLS feed.", "error", 8000);
  }
}

function attachLiveAudio(live) {
  const audio = $("live-audio");
  if (!live.audio_ready || !state.audioEnabled) return;
  if (!audio.src) audio.src = `/api/live/audio.mp3?t=${Date.now()}`;
  audio.muted = false;
  audio.play().catch(() => {});
}

function updateLiveUI(live, controls = state.controls) {
  if (!live) return;
  const previousPhase = state.live?.phase;
  state.live = live;
  const phase = live.phase;
  const busy = phase === "waiting" || phase === "starting" || phase === "stopping";
  const active = phase === "live";
  const displayState = active ? "live" : busy ? "busy" : phase === "error" ? "error" : "idle";
  $("live-state").dataset.state = displayState;
  $("live-state-text").textContent = active ? "Live" : busy ? "Connecting" : phase === "error" ? "Error" : "Off";
  $("live-start-btn").hidden = live.running || busy;
  $("live-stop-btn").hidden = !live.running && !busy;
  $("live-stop-btn").disabled = phase === "stopping";
  $("live-placeholder").hidden = live.hls_ready || busy;
  $("live-overlay").hidden = !busy && !(active && !live.hls_ready);
  $("live-overlay-text").textContent = live.message || "Connecting to camera…";
  $("snapshot-btn").disabled = !live.hls_ready;
  $("fullscreen-btn").disabled = !live.hls_ready;
  $("live-audio-btn").disabled = !live.audio_ready;
  $("live-audio-btn").classList.toggle("active", state.audioEnabled && live.audio_ready);
  $("live-audio-btn").textContent = state.audioEnabled && live.audio_ready ? "🔊 Camera audio" : "🔇 Camera audio";

  const resolution = live.width && live.height ? `${live.width}×${live.height}${live.fps ? ` · ${live.fps} fps` : ""}` : "";
  $("live-resolution").hidden = !resolution || !active;
  $("live-resolution").textContent = resolution;
  const measures = [mb(live.video_bytes), live.audio_ready ? `audio ${mb(live.audio_bytes)}` : ""].filter(Boolean);
  $("live-metrics").textContent = measures.join(" · ");

  if (live.hls_ready) attachLiveMedia(live);
  if (live.audio_ready) attachLiveAudio(live);
  if ((phase === "idle" || phase === "error") && previousPhase && previousPhase !== phase) {
    detachLiveMedia();
    stopTalkbackUI();
  }
  if (phase === "error" && live.error && state.lastLiveError !== live.error) {
    state.lastLiveError = live.error;
    toast(`Live view failed: ${live.error}`, "error", 10000);
  }
  applyCameraControls(controls);
  updateCameraButtons();
}

async function startLiveView() {
  if (state.syncRunning) {
    toast("Stop the recording sync before starting live view.", "info", 6000);
    return;
  }
  try {
    const result = await api("/api/live/start", { method: "POST" });
    updateLiveUI(result.live, result.controls);
  } catch (e) {
    toast(`Could not start live view: ${e.message}`, "error", 9000);
    refreshStatus();
  }
}

async function stopLiveView() {
  try {
    const result = await api("/api/live/stop", { method: "POST" });
    updateLiveUI(result.live);
  } catch (e) {
    toast(`Could not stop live view: ${e.message}`, "error");
  }
}

function toggleLiveAudio() {
  state.audioEnabled = !state.audioEnabled;
  const audio = $("live-audio");
  if (state.audioEnabled) attachLiveAudio(state.live || {});
  else {
    audio.muted = true;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }
  updateLiveUI(state.live, state.controls);
}

async function sendPtz(direction, action) {
  try {
    await api("/api/live/ptz", {
      method: "POST",
      body: JSON.stringify({ direction, action }),
    });
  } catch (e) {
    toast(`Camera movement failed: ${e.message}`, "error");
  }
}

async function setCameraSetting(element) {
  const name = element.dataset.setting;
  const value = element.type === "checkbox" ? element.checked : Number(element.value);
  element.disabled = true;
  try {
    const result = await api(`/api/live/settings/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify({ value }),
    });
    applyCameraControls(result.controls);
    toast(`${element.closest("label")?.querySelector("span")?.textContent || name} sent to camera.`, "success", 2500);
  } catch (e) {
    toast(`Camera setting failed: ${e.message}`, "error");
    const result = await api("/api/live").catch(() => null);
    if (result) applyCameraControls(result.controls);
  } finally {
    const supported = state.controls?.settings?.[name]?.supported;
    element.disabled = !supported;
  }
}

async function runCameraAction(action, value) {
  try {
    await api(`/api/live/actions/${action}`, {
      method: "POST",
      body: JSON.stringify({ value }),
    });
  } catch (e) {
    toast(`Camera action failed: ${e.message}`, "error");
  }
}

function takeLiveSnapshot() {
  const video = $("live-video");
  if (!video.videoWidth || !video.videoHeight) return;
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  canvas.toBlob((blob) => {
    if (!blob) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `eufy_live_${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }, "image/jpeg", 0.92);
}

async function toggleTalkback() {
  if (state.mediaRecorder || state.talkSocket) {
    stopTalkbackUI();
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    const options = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus"];
    const mimeType = options.find((candidate) => window.MediaRecorder?.isTypeSupported(candidate));
    if (!mimeType) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error("This browser cannot provide WebM or Ogg microphone audio");
    }
    const format = mimeType.startsWith("audio/ogg") ? "ogg" : "webm";
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${protocol}//${location.host}/api/live/talkback?format=${format}`);
    const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32000 });
    state.micStream = stream;
    state.talkSocket = socket;
    state.mediaRecorder = recorder;
    state.talkbackSendChain = Promise.resolve();
    $("talkback-btn").classList.add("talking");
    $("talkback-btn").textContent = "Connecting mic…";

    recorder.ondataavailable = (event) => {
      if (!event.data?.size) return;
      state.talkbackSendChain = state.talkbackSendChain
        .then(() => event.data.arrayBuffer())
        .then((buffer) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(buffer);
        });
    };
    socket.onopen = () => recorder.start(250);
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        if (message.state === "ready") $("talkback-btn").textContent = "■ Stop talking";
        else if (message.state === "error") throw new Error(message.message || "Talkback failed");
      } catch (error) {
        if (error instanceof SyntaxError) return;
        toast(error.message, "error", 8000);
        stopTalkbackUI();
      }
    };
    socket.onerror = () => {
      toast("Talkback connection failed.", "error");
      stopTalkbackUI();
    };
    socket.onclose = () => {
      if (state.talkSocket === socket) stopTalkbackUI(false);
    };
  } catch (e) {
    toast(`Microphone unavailable: ${e.message}`, "error", 8000);
    stopTalkbackUI();
  }
}

function stopTalkbackUI(closeSocket = true) {
  const recorder = state.mediaRecorder;
  const socket = state.talkSocket;
  state.mediaRecorder = null;
  state.talkSocket = null;
  if (recorder?.state && recorder.state !== "inactive") {
    try { recorder.stop(); } catch { /* ignore */ }
  }
  state.micStream?.getTracks().forEach((track) => track.stop());
  state.micStream = null;
  const finish = () => {
    if (closeSocket && socket?.readyState === WebSocket.OPEN) socket.close(1000, "Talkback stopped");
  };
  void state.talkbackSendChain.finally(() => setTimeout(finish, 150));
  $("talkback-btn").classList.remove("talking");
  $("talkback-btn").textContent = "🎙 Talk";
}

function updateClassificationUI(classification, cache = state.cache) {
  if (classification) state.classification = classification;
  if (cache) {
    state.cache = cache;
    $("library-freshness").textContent = cache.last_complete_day_sync
      ? "Last checked " + new Date(cache.last_complete_day_sync).toLocaleString([], {month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"})
      : "No completed day sync on record";
  }
  const current = state.classification;
  const banner = $("classification-banner");
  const failed = current?.phase === "error";
  banner.hidden = !current?.running && !failed;
  banner.dataset.state = failed ? "error" : "running";
  $("classification-retry-btn").hidden = !failed;
  if (current?.running || failed) {
    $("classification-message").textContent = current.message || "Checking thumbnails for people…";
    $("classification-detail").textContent = failed
      ? (current.last_error
          ? `Local AI error: ${current.last_error}`
          : "Laptop analysis is unavailable. Camera tags are unaffected.")
      : `High-confidence local check · ${current.humans || 0} human · ${current.errors || 0} errors`;
    const pct = current.total > 0 ? Math.round((current.done / current.total) * 100) : 0;
    $("classification-progress").style.width = `${Math.max(current.done ? 4 : 0, pct)}%`;
  }
}

async function retryClassification() {
  try {
    const result = await api("/api/classify", { method: "POST", body: JSON.stringify({ force: false }) });
    updateClassificationUI(result.classification);
  } catch (e) {
    toast(`Could not start the human check: ${e.message}`, "error");
  }
}

// ─── sync ───
function updateSyncUI(sync) {
  const running = !!sync?.running;
  const stopping = running && sync?.phase === "stopping";
  state.sync = sync;
  state.syncRunning = running;
  state.syncStopping = stopping;
  const failed = sync?.phase === "error";
  $("sync-banner").hidden = !running && !failed;
  $("sync-stop-btn").hidden = !running;
  $("sync-progress").parentElement?.toggleAttribute("hidden", !running);
  if (failed) {
    $("sync-message").textContent = sync.message || "Could not check the camera.";
    $("sync-detail").textContent = "Showing previously indexed recordings. Use Sync to check again.";
  } else if (running) $("sync-detail").textContent = "New recordings appear as each page arrives.";
  $("sync-btn").classList.toggle("syncing", running);
  updateCameraButtons();
  $("sync-stop-btn").disabled = stopping;
  $("sync-stop-btn").textContent = stopping ? "Stopping…" : "Stop";
  if (running) {
    $("sync-message").textContent = sync.message || "Syncing…";
    const pct = sync.days_total > 0 ? Math.round((sync.days_done / sync.days_total) * 100) : 0;
    const fill = $("sync-progress");
    if (sync.days_done > 0) {
      fill.classList.remove("indeterminate");
      fill.style.width = `${Math.max(4, pct)}%`;
    } else {
      fill.classList.add("indeterminate");
    }
  }
}

async function startSync(day) {
  if (typeof day === "string" && !Object.hasOwn(state.cache || {}, "last_complete_day_sync")) {
    toast("Waiting for the updated backend. Day-specific sync was not started.", "info", 7000);
    return;
  }
  if (state.live?.running || ["waiting", "starting", "stopping"].includes(state.live?.phase)) {
    toast("Stop live view before syncing recordings. The camera cannot do both at once.", "info", 7000);
    return;
  }
  try {
    const result = await api("/api/sync", { method: "POST", body: JSON.stringify(typeof day === "string" ? {day} : { days_back: 3 }) });
    updateSyncUI(result.sync);
    toast("Checking the camera. Recordings appear as each page arrives.", "info", 4000);
  } catch (e) {
    if (String(e.message).includes("already")) toast("A sync is already running.", "info");
    else toast(`Could not start sync: ${e.message}`, "error");
  }
}

async function stopSync() {
  if (!state.syncRunning || state.syncStopping) return;
  updateSyncUI({ ...(state.sync || {}), running: true, phase: "stopping", message: "Stopping sync and releasing the camera…" });
  try {
    const result = await api("/api/sync/stop", { method: "POST" });
    updateSyncUI(result.sync);
  } catch (e) {
    toast(`Could not stop sync: ${e.message}`, "error", 8000);
    await refreshStatus();
  }
}

function updateDeleteDayUI(deletion) {
  if (!deletion) return;
  state.deleteDay = deletion;
  updateCameraButtons();

  const banner = $("delete-banner");
  if (deletion.phase === "idle") {
    banner.hidden = true;
    return;
  }
  banner.hidden = !deletion.running && state.dismissedDeletion === deletion.started_at;
  const terminal = !deletion.running;
  banner.dataset.state = deletion.phase === "done" ? "done" : terminal ? "error" : deletion.phase;
  $("delete-message").textContent = deletion.message || "Deleting recordings…";
  $("delete-detail").textContent = deletion.total > 0
    ? `${deletion.deleted} deleted · ${deletion.remaining} remaining${deletion.failed ? ` · ${deletion.failed} failed` : ""}`
    : "Waiting for the camera…";
  $("delete-dismiss-btn").hidden = !terminal;
  $("delete-check-day").hidden = !$("cleanup-locked").hidden || !deletion.day || !["partial","error"].includes(deletion.phase);
  if (deletion.phase === "error") $("delete-detail").textContent =
    `${deletion.deleted} confirmed deleted. Check the camera to resolve the remaining ${deletion.remaining}. No delete request will be resent.`;
  const fill = $("delete-progress");
  if (deletion.running && !deletion.deleted) $("delete-detail").textContent =
    deletion.phase === "connecting" ? "No delete request sent yet." : `${deletion.total} selected · waiting for SD-card verification`;
  if (deletion.phase === "connecting" || deletion.phase === "verifying" || deletion.total === 0) {
    fill.classList.add("indeterminate");
    fill.style.width = "";
  } else {
    fill.classList.remove("indeterminate");
    fill.style.width = `${Math.max(4, Math.round((deletion.processed / deletion.total) * 100))}%`;
  }
}

function closeDeleteDialog() {
  if (state.deleteDialog?.submitting) return;
  const trigger = state.deleteDialog?.trigger;
  state.deleteDialog = null;
  $("delete-dialog").hidden = true;
  $("delete-dialog-error").hidden = true;
  if (trigger) trigger.disabled = !!cameraBusyReason();
  trigger?.focus?.();
}

function showDeleteDialog(preview, trigger, ids) {
  state.deleteDialog = { preview, trigger, ids, submitting: false };
  const dateLabel=day=>new Date(day+"T12:00:00").toLocaleDateString(undefined,{year:"numeric",month:"short",day:"numeric"});
  $("delete-dialog-title").textContent = preview.days ? `Delete across ${preview.days.length} dates?` : dateLabel(preview.day);
  $("delete-dialog-description").textContent = `${preview.count} unstarred recordings to delete: ${preview.camera_humans} Human Local AI and ${preview.count-preview.camera_humans} other. ${ids ? "Only your selection is included." : "Library filters do not limit this cleanup."}`;
  $("delete-dialog-summary").innerHTML = [
    `<div><strong>${preview.count}</strong> recording${preview.count === 1 ? "" : "s"} removed from the camera SD card</div>`,
    `<div><strong>${preview.locally_saved}</strong> matching copies removed from Eufymea on your laptop</div>`,
    `<div><strong>${preview.starred_preserved}</strong> starred camera recordings kept · <strong>${preview.app_only_kept}</strong> app-only recordings left untouched</div>`,
  ].join("");
  if (preview.days) {
    const breakdown=document.createElement("div");
    breakdown.textContent=preview.days.map(d=>`${dateLabel(d.day)}: ${d.count} to delete`).join(" · ");
    $("delete-dialog-summary").appendChild(breakdown);
  }
  $("delete-dialog-error").hidden = true;
  $("delete-dialog-confirm").disabled = false;
  $("delete-dialog-confirm").textContent = `Delete ${preview.count} recordings`;
  $("delete-dialog-cancel").disabled = false;
  $("delete-dialog").hidden = false;
  $("delete-dialog-cancel").focus();
}

async function confirmDeleteDay() {
  const dialog = state.deleteDialog;
  if (!dialog || dialog.submitting) return;
  const confirm = $("delete-dialog-confirm");
  const cancel = $("delete-dialog-cancel");
  const error = $("delete-dialog-error");
  if (dialog.checkOnly) {
    confirm.disabled = true;
    const status = await refreshStatus();
    if (state.deleteDialog !== dialog) return;
    confirm.disabled = false;
    if (!status) { error.textContent = "Still disconnected. No new delete request was sent."; return; }
    if (status.delete_day?.confirmation === dialog.preview.confirmation && (dialog.preview.days || status.delete_day.day === dialog.preview.day)) {
      state.dismissedDeletion = null;
      closeDeleteDialog();
      updateDeleteDayUI(status.delete_day);
      void loadRecordings();
    } else {
      error.textContent = "No new deletion for this day is confirmed. Close this review and sync the day before reviewing again. No delete request was resent.";
    }
    return;
  }
  if (dialog.reviewAgain) {
    closeDeleteDialog();
    if (dialog.ids) await reviewSelectedDeletion();
    else await deleteRecordingDay(dialog.preview.day, dialog.trigger);
    return;
  }
  if (dialog.ids && (state.selected.size !== dialog.ids.length || dialog.ids.some(id=>!state.selected.has(id)))) {
    dialog.reviewAgain = true;
    confirm.textContent = "Refresh review";
    error.textContent = "Your selection changed. Review it again before deleting.";
    error.hidden = false;
    return;
  }
  dialog.submitting = true;
  confirm.disabled = true;
  cancel.disabled = true;
  confirm.textContent = "Starting…";
  error.hidden = true;
  try {
    const result = await api(dialog.preview.days ? "/api/recording-selection/delete" : `/api/recording-days/${encodeURIComponent(dialog.preview.day)}/${dialog.ids ? "selection-delete" : "delete"}`, {
      method: "POST",
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({ confirmation: dialog.preview.confirmation, record_ids:dialog.ids }),
    });
    state.deleteDialog = null;
    $("delete-dialog").hidden = true;
    if (dialog.ids) for (const id of dialog.ids) state.selected.delete(id);
    updateDeleteDayUI(result.deletion);
    renderRecordings();
  } catch (caught) {
    dialog.submitting = false;
    confirm.disabled = false;
    cancel.disabled = false;
    dialog.reviewAgain = caught.status === 409;
    dialog.checkOnly = !dialog.reviewAgain;
    confirm.textContent = dialog.reviewAgain ? "Refresh review" : "Check deletion status";
    error.textContent = dialog.reviewAgain ? caught.message : "The server did not confirm the request. Check its status before taking any other action.";
    error.hidden = false;
    confirm.focus();
  }
}

async function deleteRecordingDay(day, button) {
  if (state.deleteDay?.running) return;
  button.disabled = true;
  try {
    const { preview } = await api(`/api/recording-days/${encodeURIComponent(day)}/delete-preview`, {signal:AbortSignal.timeout(10000)});
    if (!$("storage-review").open || $("storage-day").value !== day) return;
    if (!Number.isInteger(preview.camera_humans) || !Number.isInteger(preview.app_only_kept)) throw new Error("The running server needs the storage-safety update. No deletion was sent.");
    if (!preview.cache_complete) {
      $("storage-note").textContent = `The index for ${day} is incomplete. Sync this day before deleting.`;
      $("storage-sync").hidden = false;
      return;
    }
    if (preview.count === 0) {
      if (preview.starred_preserved > 0) {
        $("storage-note").textContent = `Nothing to delete — all ${preview.starred_preserved} camera recordings are protected.`;
      } else {
        toast(`There are no cached camera recordings left for ${day}. Run Sync to reconcile the list after clearing the card.`, "info", 8000);
      }
      return;
    }
    showDeleteDialog(preview, button);
  } catch (error) {
    toast(`Delete could not start: ${error.message}`, "error", 9000);
  } finally {
    if (!state.deleteDialog) button.disabled = !!cameraBusyReason();
  }
}

// ─── recordings ───
let latestCatalogRequest = 0;
async function loadRecordings() {
  const request = ++latestCatalogRequest;
  try {
    const data = await api(state.detection === "laptop" ? "/api/recordings?analyze=laptop" : "/api/recordings");
    if (request !== latestCatalogRequest) return;
    state.recordings = data.recordings || [];
    if ($("storage-review").open) renderStorageDays();
    updateDeleteDayUI(data.delete_day);
    updateClassificationUI(data.classification, data.cache);
    renderRecordings();
    renderTray();
  } catch (e) {
    if (request === latestCatalogRequest) toast(`Failed to load recordings: ${e.message}`, "error");
  }
}

function storageDays() {
  const days = new Map();
  for (const r of state.recordings) {
    if (r.camera_available === false) continue;
    if (!days.has(r.day)) days.set(r.day, {total:0, starred:0});
    const counts = days.get(r.day);
    counts.total++;
    if (r.starred) counts.starred++;
  }
  return [...days].sort(([a],[b]) => a.localeCompare(b));
}

function renderStorageDays() {
  const select = $("storage-day"), previous = select.value;
  const days = storageDays();
  select.size = Math.min(5, Math.max(2,days.length+1));
  select.replaceChildren(new Option(days.length ? "Choose a day…" : "No SD recordings cached", ""));
  for (const [day, counts] of days) {
    select.add(new Option(`${day} · ${counts.total-counts.starred} unstarred · ${counts.starred} protected`, day));
  }
  select.value = previous || "";
  renderStorageClips();
  updateCameraButtons();
}

function renderStorageClips() {
  const day = $("storage-day").value, container = $("storage-clips");
  const rows = state.recordings.filter(r => r.day === day);
  const signature = JSON.stringify([day,rows.map(r => [r.record_id,r.starred,!!r.downloaded_path,r.camera_available,r.human_detection])]);
  if (container.dataset.signature === signature) return;
  const top = container.dataset.day === day ? container.scrollTop : 0;
  container.dataset.day = day;
  container.dataset.signature = signature;
  container.replaceChildren();
  $("storage-sync").hidden = !day;
  const allProtected = rows.length && rows.filter(r => r.camera_available !== false).every(r => r.starred);
  $("storage-note").textContent = allProtected ? "Nothing to delete — all indexed camera recordings are protected." : "";
  for (const r of rows) {
    const b = document.createElement("button");
    b.className = "storage-clip"; b.id = "storage-clip-"+r.record_id;
    b.textContent = [fmtTime(r.start_time), r.human_detection === "camera" ? "Human Local AI" : "Other", r.starred ? "★ Protected" : "", r.camera_available === false ? "App only · kept" : ""].filter(Boolean).join(" · ");
    b.onclick = () => openModal(r);
    container.appendChild(b);
  }
  container.scrollTop = top;
}

function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtDuration(sec) {
  if (!sec || sec <= 0) return "—";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `0:${String(s).padStart(2, "0")}`;
}

function dayLabel(day) {
  const calendarDay = (date) => [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const todayKey = calendarDay(today);
  const yesterdayKey = calendarDay(yesterday);
  if (day === todayKey) return "Today";
  if (day === yesterdayKey) return "Yesterday";
  return new Date(day + "T12:00:00Z").toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}

function renderRecordings() {
  $("reset-filters").hidden = state.detection === "camera" && !state.dayFilter && !state.savedOnly && !state.starredOnly;
  $("active-filters").textContent = [({camera:"Human Local AI",laptop:"Laptop AI",all:"All recordings"})[state.detection], state.starredOnly && "Starred", state.savedOnly && "Saved",state.dayFilter].filter(Boolean).join(" · ");
  const container = $("recordings");
  container.innerHTML = "";
  const selectable = state.recordings.filter((recording) =>
    (state.detection === "all" || recording.human_detection === state.detection)
    && (!state.starredOnly || recording.starred)
    && (!state.savedOnly || Boolean(recording.downloaded_path)));
  const visibleRecordings = selectable.filter(r=>!state.dayFilter || r.day===state.dayFilter);
  const selectableIds = new Set(selectable.map(r=>r.record_id));
  for (const id of state.selected) if (!selectableIds.has(id)) state.selected.delete(id);
  updateSelectionBar();
  $("library-count").textContent = `${visibleRecordings.length} shown · ${state.recordings.filter((r) => r.downloaded_path).length} saved in app`;
  $("empty-state").hidden = visibleRecordings.length > 0;
  if (visibleRecordings.length === 0) {
    if (state.savedOnly || state.dayFilter) {
      $("empty-title").textContent = "No recordings match these filters";
      $("empty-copy").textContent = "Choose All days or turn off Saved in app only to see other recordings. Detection and Starred only also apply.";
    } else if (state.starredOnly) {
      $("empty-title").textContent = "No starred recordings";
      $("empty-copy").textContent = "Turn off Starred only or use the star button on a recording you want to protect.";
    } else
    if (state.detection !== "all") {
      $("empty-title").textContent = state.detection === "camera" ? "No Human Local AI clips in this library" : "No laptop-only human detections";
      $("empty-copy").textContent = state.detection === "camera"
        ? "These are indexed results, not a live check. Sync to check for newer clips. Ordinary motion and laptop-only detections are excluded."
        : "This view shows thumbnail detections without a confirmed camera tag.";
    } else {
      $("empty-title").textContent = "No recordings indexed yet";
      $("empty-copy").textContent = "Press Sync from camera to check the SD card. Newest recordings appear first.";
    }
  }

  const byDay = new Map();
  for (const rec of visibleRecordings) {
    if (!byDay.has(rec.day)) byDay.set(rec.day, []);
    byDay.get(rec.day).push(rec);
  }

  for (const [day, recs] of byDay) {
    const group = document.createElement("section");
    group.className = "day-group";

    const header = document.createElement("div");
    header.className = "day-header";
    header.innerHTML = `<h2 class="day-title">${dayLabel(day)}</h2>
      <span class="day-count">${recs.length} recording${recs.length === 1 ? "" : "s"}</span>`;
    const selAll = document.createElement("button");
    selAll.className = "btn btn-ghost day-select-all";
    selAll.textContent = recs.every(r => state.selected.has(r.record_id)) ? "Deselect all" : "Select all";
    selAll.onclick = () => {
      const allSelected = recs.every((r) => state.selected.has(r.record_id));
      for (const r of recs) {
        if (allSelected) state.selected.delete(r.record_id);
        else state.selected.add(r.record_id);
      }
      renderRecordings();
      updateSelectionBar();
    };
    header.appendChild(selAll);
    group.appendChild(header);

    const grid = document.createElement("div");
    grid.className = "grid";
    for (const rec of recs) grid.appendChild(renderCard(rec));
    group.appendChild(grid);
    container.appendChild(group);
  }
}

function attachRecordingPreview(img, note, id, cached) {
  img.onload = () => { img.classList.add("loaded"); note.hidden = true; };
  if (document.body.dataset.demo) {
    const sky = ["#768db0","#304269","#edb584","#83bbca","#bddbe1","#92afbb"][id%6];
    const person = recById(id)?.human_detection ? `<g transform="translate(${110+id*5} 105)" fill="#18283b">
      <circle r="7"/><rect x="-9" y="8" width="18" height="26" rx="6" fill="${id%2?"#ef8254":"#477db3"}"/>
      <path d="M-5 33l-4 18m13-18 6 18" stroke="#18283b" stroke-width="6"/></g>` : "";
    img.src = "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">
      <path fill="${sky}" d="M0 0h320v180H0z"/>
      <circle fill="#fff5c8" cx="${60+id*7}" cy="38" r="16"/>
      <path fill="#435969" d="M0 89l67-42 94 51 84-60 75 55v87H0"/>
      <path fill="#537b6b" d="M0 99h320v81H0z"/>
      <path fill="#c6b8a7" d="M123 120h52l77 60H55z"/>
      <path fill="#f3d9b8" d="M93 71h120v55H93z"/>
      <path fill="#283f53" d="M76 78l77-51 76 51zM137 88h28v38h-28z"/>
      <path fill="#ffda86" d="M103 89h22v20h-22zM178 89h22v20h-22z"/>
      <path stroke="#354d41" stroke-width="8" d="M46 96v41m224-44v36"/>
      <g fill="#254e48"><circle cx="46" cy="85" r="32"/><circle cx="270" cy="72" r="40"/></g>
      ${person}</svg>`);
    note.hidden = true;
    return;
  }
  const url = `/api/recordings/${id}/thumbnail`;
  let failures = 0;
  const load = () => { img.src = failures ? url + "?retry=" + failures : url; };
  note.hidden = cached;
  note.textContent = "Loading preview…";
  img.onerror = () => {
    failures++;
    note.hidden = false;
    if (failures > 6) {
      note.textContent = "Preview unavailable · Retry";
      note.disabled = false;
      return;
    }
    note.textContent = "Waiting for preview…";
    setTimeout(() => { if (img.isConnected) load(); }, Math.min(12000, 600 * 2 ** failures) + Math.random() * 400);
  };
  note.disabled = true;
  note.onclick = e => { e.stopPropagation(); failures = 1; note.disabled = true; note.textContent = "Loading preview…"; load(); };
  load();
}

function renderCard(rec) {
  const card = document.createElement("article");
  card.className = "card" + (state.selected.has(rec.record_id) ? " selected" : "");
  card.dataset.recordId = rec.record_id;

  const thumb = document.createElement("div");
  thumb.className = "card-thumb";
  const img = document.createElement("img");
  img.loading = "lazy";
  img.alt = "";
  thumb.appendChild(img);
  const note = document.createElement("button");
  note.className = "thumb-loading";
  thumb.appendChild(note);
  attachRecordingPreview(img, note, rec.record_id, rec.thumb_cached);
  if (rec.human_detection && state.detection === "all") {
    const badge = document.createElement("span");
    badge.className = "badge person";
    badge.textContent = rec.human_detection === "camera" ? "Human · Camera AI" : "Human · Laptop AI";
    thumb.appendChild(badge);
  }
  if (rec.downloaded_path) {
    const badge = document.createElement("span");
    badge.className = "badge downloaded";
    badge.textContent = rec.camera_available === false ? "✓ Saved locally" : "✓ Saved";
    thumb.appendChild(badge);
  }
  const dur = document.createElement("span");
  dur.className = "duration-chip";
  dur.textContent = fmtDuration(rec.duration_seconds);
  thumb.appendChild(dur);

  const check = document.createElement("button");
  check.className = "card-check";
  check.textContent = "✓";
  check.setAttribute("aria-label", `Select recording at ${fmtTime(rec.start_time)}`);
  check.setAttribute("aria-pressed", String(state.selected.has(rec.record_id)));
  check.onclick = (e) => {
    e.stopPropagation();
    if (state.selected.has(rec.record_id)) state.selected.delete(rec.record_id);
    else state.selected.add(rec.record_id);
    card.classList.toggle("selected", state.selected.has(rec.record_id));
    check.setAttribute("aria-pressed", String(state.selected.has(rec.record_id)));
    const group = card.closest(".day-group");
    if (group) group.querySelector(".day-select-all").textContent = group.querySelector(".card:not(.selected)") ? "Select all" : "Deselect all";
    updateSelectionBar();
  };
  thumb.appendChild(check);
  card.appendChild(thumb);

  const body = document.createElement("div");
  body.className = "card-body";
  const view = document.createElement("button");
  view.className = "clip-open";
  view.id = "open-recording-"+rec.record_id;
  view.textContent = fmtTime(rec.start_time);
  view.setAttribute("aria-label", `Open recording at ${fmtTime(rec.start_time)}`);
  view.onclick = e => { e.stopPropagation(); openModal(rec); };
  body.appendChild(view);
  const star = document.createElement("button");
  star.className = `star-button${rec.starred ? " active" : ""}`;
  star.id = "protect-recording-"+rec.record_id;
  star.type = "button";
  star.setAttribute("aria-pressed", String(!!rec.starred));
  star.textContent = rec.starred ? "★" : "☆";
  star.setAttribute("aria-label", rec.starred ? "Remove deletion protection" : "Star and protect from deletion");
  star.title = rec.starred ? "Starred — protected from day deletion" : "Star this recording to protect it from day deletion";
  star.onclick = (event) => {
    event.stopPropagation();
    void setRecordingStar(rec, !rec.starred, star).then(saved => { if(saved) ($(star.id) || $("library-options").querySelector("summary")).focus({preventScroll:true}); });
  };
  body.appendChild(star);
  card.appendChild(body);

  card.onclick = () => openModal(rec);
  return card;
}

async function setRecordingStar(rec, starred, button) {
  if (button) button.disabled = true;
  try {
    const result = await api(`/api/recordings/${rec.record_id}/star`, {
      method: "PATCH",
      body: JSON.stringify({ starred }),
    });
    Object.assign(rec, result.recording);
    if ($("storage-review").open) renderStorageDays();
    renderRecordings();
    toast(starred ? "Recording starred and protected from day deletion." : "Star removed; this recording can now be deleted with its day.", "success", 6000);
    return true;
  } catch (error) {
    toast(`Could not update star: ${error.message}`, "error", 8000);
    if (button) button.disabled = false;
    return false;
  }
}

// ─── selection / batch download ───
function cameraBusyReason(allowFetchQueue = false) {
  if (state.live?.running || ["waiting", "starting", "stopping"].includes(state.live?.phase)) return "Stop live view first.";
  if (state.syncRunning) return "Wait for Sync to finish or press Stop.";
  if (state.deleteDay?.running) return "Wait for day deletion to finish.";
  if (!allowFetchQueue && state.jobs.some((j) => j.phase === "stopping")) return "Releasing the camera after Stop…";
  if (!allowFetchQueue && state.jobs.some((j) => j.status === "queued" || j.status === "running")) return "Finish or stop the fetch queue first.";
  return "";
}

function updateCameraButtons() {
  const reason = cameraBusyReason();
  const liveBlock = reason && reason !== "Stop live view first." ? reason : "";
  $("live-busy-note").hidden = !liveBlock;
  $("live-busy-note").textContent = liveBlock;
  const day = $("storage-day").value;
  $("storage-review-btn").disabled = !!reason || !day || !state.recordings.some(r => r.day === day && r.camera_available !== false && !r.starred);
  $("storage-review-btn").title = $("storage-sync").title = reason;
  $("storage-sync").disabled = !!reason || !day;
  $("delete-check-day").disabled = !!reason;
  $("delete-check-day").title = reason;
  for (const button of [$("sync-btn"), $("empty-sync-btn"), $("live-start-btn"), ...document.querySelectorAll(".day-delete")]) {
    button.disabled = !!reason;
    button.title = reason;
  }
  for (const button of document.querySelectorAll("[data-fetch-control]")) {
    const blocker = cameraBusyReason(true) || (state.recordingDownloadReady ? "" : state.recordingDownloadBlocker);
    button.disabled = !!blocker || button.dataset.pending === "true";
    button.title = blocker;
  }
  updateSelectionBar();
}

function updateSelectionBar() {
  const n = state.selected.size;
  $("selection-bar").hidden = n === 0;
  $("selection-count").textContent = `${n} selected`;
  document.body.classList.toggle("selecting", n > 0);
  const download = $("selection-download");
  download.disabled = n === 0 || !state.recordingDownloadReady || !!cameraBusyReason(true);
  download.title = cameraBusyReason(true) || (state.recordingDownloadReady ? "" : state.recordingDownloadBlocker);
  const rows = state.recordings.filter(r => state.selected.has(r.record_id));
  const dates = new Set(rows.map(r=>r.day)).size;
  if (dates>1) $("selection-count").textContent=`${n} selected · ${dates} dates`;
  const reason = !n ? "" :
    !rows.some(r => !r.starred && r.camera_available !== false) ? "Nothing to delete: starred and app-only clips are kept." : cameraBusyReason();
  $("selection-delete").disabled = !n || !!reason || !!state.selectionReviewPending;
  $("selection-note").textContent = reason;
  $("selection-note").hidden = !reason;
}

async function reviewSelectedDeletion() {
  const button = $("selection-delete");
  if (state.selectionReviewPending || !state.selected.size) return;
  const ids = [...state.selected], day = recById(ids[0])?.day;
  if (!day || ids.some(id => !recById(id))) return;
  const multiple = ids.some(id=>recById(id).day!==day);
  state.selectionReviewPending = true;
  button.disabled = true;
  button.textContent = "Checking…";
  try {
    const {preview} = await api(multiple ? "/api/recording-selection/preview" : `/api/recording-days/${encodeURIComponent(day)}/selection-preview`, {
      method:"POST", body:JSON.stringify({record_ids:ids}), signal:AbortSignal.timeout(10000)
    });
    if (state.selected.size !== ids.length || ids.some(id => !state.selected.has(id)) || document.body.dataset.view === "live") return;
    if (!preview.cache_complete) throw Error(`Sync ${preview.days?.filter(d=>d.count&&!d.complete).map(d=>d.day).join(", ") || day} in Manage storage before deleting. Your selection has been kept.`);
    if (!preview.count) throw Error("Nothing to delete. Starred and app-only recordings are kept.");
    showDeleteDialog(preview,button,ids);
  } catch (e) { toast(e.message,"error",8000); }
  finally { state.selectionReviewPending=false; button.textContent="Delete…"; updateSelectionBar(); }
}

async function downloadSelected() {
  const ids = Array.from(state.selected);
  if (ids.length === 0) return;
  if (!state.recordingDownloadReady) {
    toast(state.recordingDownloadBlocker, "error", 8000);
    return;
  }
  try {
    await api("/api/downloads", { method: "POST", body: JSON.stringify({ record_ids: ids, detection: state.detection }) });
    toast(`${ids.length} download${ids.length === 1 ? "" : "s"} queued. The camera sends one clip at a time; follow progress in Downloads.`, "success", 7000);
    state.selected.clear();
    updateSelectionBar();
    renderRecordings();
    refreshJobs();
  } catch (e) {
    toast(`Download failed to queue: ${e.message}`, "error");
  }
}

// ─── download tray ───
let jobsRequest = 0;
let jobsRefreshTimer = null;
async function refreshJobs() {
  const request = ++jobsRequest;
  try {
    const data = await api("/api/downloads");
    if (request !== jobsRequest) return;
    state.jobs = data.jobs || [];
    renderTray();
    updateCameraButtons();
  } catch { /* ignore */ }
}

function recById(id) {
  return state.recordings.find((r) => String(r.record_id) === String(id));
}

function recordingFileName(rec) {
  const stamp = new Date(rec.start_time).toISOString().replace(/[:T]/g, "-").slice(0, 19);
  return `eufy_${stamp}${rec.has_person ? "_person" : ""}.mp4`;
}

async function saveRecordingToLaptop(rec, button) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "Saving…";
  try {
    const url = `/api/recordings/${rec.record_id}/play?download=1`;
    if (typeof window.showSaveFilePicker === "function") {
      const handle = await window.showSaveFilePicker({
        suggestedName: recordingFileName(rec),
        types: [{ description: "MP4 video", accept: { "video/mp4": [".mp4"] } }],
      });
      const response = await fetch(url);
      if (!response.ok || !response.body) throw new Error(`Could not read the recording (${response.status})`);
      const writable = await handle.createWritable();
      await response.body.pipeTo(writable);
      toast("Recording saved to the folder you chose.", "success", 7000);
    } else {
      const link = document.createElement("a");
      link.href = url;
      link.download = recordingFileName(rec);
      document.body.appendChild(link);
      link.click();
      link.remove();
      toast("Your browser is saving the recording. Enable ‘Ask where to save’ in browser settings to choose a folder each time.", "info", 9000);
    }
  } catch (error) {
    if (error?.name !== "AbortError") toast(`Could not save recording: ${error.message}`, "error", 9000);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function fetchStatusText(job) {
  const size = job.bytes_done > 0 ? ` · ${mb(job.bytes_done)}` : "";
  if (job.phase === "stopping") return "Stopping · releasing the camera…";
  if (job.status === "running") return ({
    connecting: "Connecting to the camera…", waiting: "Waiting for the camera channel…",
    requesting: "Recording requested · waiting for first video data…",
    receiving: "Receiving video" + size, converting: "Creating MP4" + size,
    verifying: "Checking the entire video plays" + size,
  })[job.phase] || "Starting fetch…";
  return ({ queued: "Queued", completed: "Ready to watch" + size,
    failed: job.error_message || "Fetch failed", canceled: "Stopped" })[job.status] || "Unknown fetch state";
}

function renderTray() {
  const active = state.jobs.filter((j) => j.status === "queued" || j.status === "running");
  const running = state.jobs.filter((j) => j.status === "running" || j.phase === "stopping");
  const recent = [...running, ...state.jobs.filter((j) => !running.includes(j))].slice(0, 12);
  $("tray").hidden = state.jobs.length === 0;
  $("tray-summary").textContent = running.some((j) => j.phase === "stopping") ? "Releasing camera…" :
    active.length > 0 ? `${active.length} active` : "idle";
  $("downloads-stop-all").hidden = active.length === 0;

  const body = $("tray-body");
  body.innerHTML = "";
  for (const job of recent) {
    const rec = recById(job.recording_id);
    const el = document.createElement("div");
    el.className = "job";
    const title = rec ? `${dayLabel(rec.day)} ${fmtTime(rec.start_time)}` : `#${job.recording_id}`;
    el.innerHTML = `<div class="job-row">
        <span class="job-title">${title}</span>
        ${job.status === "queued" || job.status === "running"
          ? `<button class="job-cancel" title="Cancel">✕</button>`
          : `<span class="job-status ${job.status}">${job.status === "completed" ? "✓" : job.status === "failed" ? "!" : ""}</span>`}
      </div>
      <div class="job-status ${job.status}"></div>`;
    const statusLine = el.lastElementChild;
    statusLine.id = "fetch-status-" + job.id;
    statusLine.textContent = fetchStatusText(job);
    if (job.status === "running") {
      const track = document.createElement("div");
      track.className = "progress-track";
      track.innerHTML = `<div class="progress-fill indeterminate"></div>`;
      el.appendChild(track);
    }
    if (job.status === "completed" && rec?.downloaded_path) {
      const actions = document.createElement("div");
      actions.className = "job-actions";
      const watch = document.createElement("button");
      watch.className = "btn btn-primary";
      watch.textContent = "▶ Watch";
      watch.onclick = () => openModal(rec);
      const save = document.createElement("button");
      save.className = "btn";
      save.textContent = "Save to this device…";
      save.onclick = () => saveRecordingToLaptop(rec, save);
      actions.append(watch, save);
      el.appendChild(actions);
    }
    if (job.status === "failed" || (job.status === "canceled" && job.phase !== "stopping")) {
      const retry = document.createElement("button");
      retry.className = "btn";
      retry.dataset.fetchControl = "retry";
      retry.disabled = !!cameraBusyReason(true);
      retry.textContent = "Retry fetch";
      retry.onclick = async () => {
        retry.disabled = true;
        retry.dataset.pending = "true";
        try {
          await api(`/api/downloads/${job.id}/retry`, { method: "POST" });
          await refreshJobs();
        } catch (error) { toast(error.message, "error", 9000); }
        finally { delete retry.dataset.pending; updateCameraButtons(); }
      };
      el.appendChild(retry);
    }
    const cancelBtn = el.querySelector(".job-cancel");
    if (cancelBtn) cancelBtn.onclick = async () => {
      cancelBtn.disabled = true;
      cancelBtn.textContent = "…";
      try {
        await api(`/api/downloads/${job.id}/cancel`, { method: "POST" });
        await refreshJobs();
      } catch (e) {
        toast(`Could not cancel download: ${e.message}`, "error", 7000);
        cancelBtn.disabled = false;
        cancelBtn.textContent = "✕";
      }
    };
    body.appendChild(el);
  }
}

// ─── modal ───
function openModal(rec) {
  if ($("modal").hidden) state.viewerTrigger = document.activeElement?.id || "";
  const media = $("modal-media");
  media.innerHTML = "";
  if (rec.downloaded_path && rec.downloaded_path.toLowerCase().endsWith(".mp4")) {
    const video = document.createElement("video");
    video.src = `/api/recordings/${rec.record_id}/play`;
    video.controls = true;
    video.autoplay = true;
    media.appendChild(video);
  } else {
    const img = document.createElement("img");
    const note = document.createElement("button");
    note.className = "btn";
    media.append(img, note);
    attachRecordingPreview(img, note, rec.record_id, rec.thumb_cached);
  }

  $("modal-title").textContent = `${dayLabel(rec.day)} · ${fmtTime(rec.start_time)}`;
  $("modal-meta").innerHTML = [
    `⏱ ${fmtDuration(rec.duration_seconds)}`,
    `🎞 ${rec.frame_num} frames`,
    rec.human_detection === "camera" ? "Human · Camera AI" : rec.human_detection === "laptop" ? "Human · Laptop AI" : null,
    rec.downloaded_path ? `💾 Saved to disk` : `📷 On camera SD card`,
    rec.camera_available === false ? `Camera copy deleted` : null,
  ].filter(Boolean).map((s) => `<span>${s}</span>`).join("");

  const actions = $("modal-actions");
  actions.innerHTML = "";
  const star = document.createElement("button");
  star.className = rec.starred ? "btn star-action active" : "btn star-action";
  star.textContent = rec.starred ? "★ Starred · protected" : "☆ Star and protect";
  star.setAttribute("aria-pressed",String(rec.starred));
  star.onclick = async () => {
    if (await setRecordingStar(rec, !rec.starred, star)) {
      star.textContent = rec.starred ? "★ Starred · protected" : "☆ Star and protect";
      star.classList.toggle("active",rec.starred);
      star.setAttribute("aria-pressed",String(rec.starred));
    }
  };
  actions.appendChild(star);
  if (!rec.downloaded_path) {
    const dl = document.createElement("button");
    dl.className = "btn btn-primary";
    dl.textContent = "Fetch into app";
    dl.dataset.fetchControl = "detail";
    dl.disabled = !!cameraBusyReason(true);
    dl.title = cameraBusyReason(true);
    if (!state.recordingDownloadReady) {
      dl.textContent = "Download unavailable";
      dl.disabled = true;
      dl.title = state.recordingDownloadBlocker;
    }
    dl.onclick = async () => {
      dl.disabled = true;
      dl.dataset.pending = "true";
      try {
        await api("/api/downloads", { method: "POST", body: JSON.stringify({ record_ids: [rec.record_id], detection: state.detection }) });
        toast("Fetch queued. When it finishes, Watch and Save to this device will appear in Downloads.", "success", 8000);
        closeModal();
        refreshJobs();
      } catch (e) {
        toast(`Failed: ${e.message}`, "error");
      } finally { delete dl.dataset.pending; updateCameraButtons(); }
    };
    actions.appendChild(dl);
  } else {
    const open = document.createElement("a");
    open.className = "btn btn-primary";
    open.textContent = "▶ Watch in new tab";
    open.href = `/api/recordings/${rec.record_id}/play`;
    open.target = "_blank";
    actions.appendChild(open);
    const save = document.createElement("button");
    save.className = "btn";
    save.textContent = "Save to this device…";
    save.onclick = () => saveRecordingToLaptop(rec, save);
    actions.appendChild(save);
  }
  $("modal").hidden = false;
  $("modal-close").focus();
}

function closeModal() {
  $("modal").hidden = true;
  $("modal-media").innerHTML = "";
  if (state.viewerTrigger) $(state.viewerTrigger)?.focus({preventScroll:true});
}

// ─── SSE ───
function connectSSE() {
  state.eventSource?.close();
  if (state.sseRetryTimer) {
    clearTimeout(state.sseRetryTimer);
    state.sseRetryTimer = null;
  }
  const es = new EventSource("/api/events");
  state.eventSource = es;
  es.onopen = () => {
    if (state.eventSource !== es) return;
    setBackendOnline(true);
    void refreshStatus();
    void loadRecordings().then(refreshJobs);
  };
  es.addEventListener("message", (e) => {
    if (state.eventSource !== es) return;
    let entry;
    try { entry = JSON.parse(e.data); } catch { return; }
    const { event, payload } = entry;
    if (state.deleteDay?.running && (event === "sync.progress" || event === "sync.state_changed")) return;
    if (event === "sync.progress") {
      updateSyncUI(payload);
      if (payload?.phase === "database_warmup") refreshStatus();
    } else if (event === "sync.state_changed") {
      updateSyncUI(payload);
      if (!payload?.running) {
        $("sync-banner").hidden = true;
        $("sync-btn").classList.remove("syncing");
        if (payload?.phase === "done") {
          toast(`Sync complete — ${payload.new_recordings} new recording${payload.new_recordings === 1 ? "" : "s"}.`, "success");
        } else if (payload?.phase === "error") {
          toast(`Sync failed: ${payload.message}`, "error", 9000);
        } else if (payload?.phase === "canceled") {
          toast("Sync stopped. Recordings already added to the library were kept.", "info", 6000);
        }
        loadRecordings();
        refreshStatus();
      }
    } else if (event === "delete_day.progress") {
      updateDeleteDayUI(payload);
    } else if (event === "delete_day.state_changed") {
      updateDeleteDayUI(payload);
      updateSyncUI(state.sync);
      if (!payload?.running && payload?.phase !== "idle") {
        loadRecordings();
        if (payload.phase === "done") toast(payload.message, "success", 9000);
        else toast(payload.message || "Camera deletion stopped.", "error", 12000);
      }
    } else if (event === "classification.progress") {
      updateClassificationUI(payload);
    } else if (event === "classification.state_changed") {
      updateClassificationUI(payload);
      if (!payload?.running && payload?.phase === "done") loadRecordings();
    } else if (event === "person.confirmed") {
      loadRecordings();
    } else if (event === "recording.updated") {
      loadRecordings();
    } else if (event === "live.state_changed" || event === "live.progress") {
      updateLiveUI(payload, state.controls);
      if (event === "live.state_changed" && payload.phase === "starting") {
        api("/api/live").then(({controls}) => applyCameraControls(controls)).catch(() => {});
      }
    } else if (event === "camera.control_changed") {
      api("/api/live").then((result) => updateLiveUI(result.live, result.controls)).catch(() => {});
    } else if (event === "talkback.state_changed") {
      if (!payload?.active && (state.mediaRecorder || state.talkSocket)) stopTalkbackUI();
      if (payload?.error) toast(`Talkback stopped: ${payload.error}`, "error", 8000);
    } else if (event === "download.progress") {
      const job = state.jobs.find((item) => item.id === payload?.id);
      if (job?.status === "running") {
        Object.assign(job, payload);
        const line = $("fetch-status-" + job.id);
        if (line) line.textContent = fetchStatusText(job);
      }
    } else if (event === "download.state_changed") {
      if (payload?.status === "completed") {
        void loadRecordings().then(() => refreshJobs());
        toast("Recording is ready. Use Watch or Save to this device in Downloads.", "success", 9000);
      } else if (!jobsRefreshTimer) {
        jobsRefreshTimer = setTimeout(() => {
          jobsRefreshTimer = null;
          void refreshJobs();
        }, 100);
      }
    }
  });
  es.onerror = () => {
    if (state.eventSource !== es) return;
    es.close();
    setBackendOnline(false);
    if (!state.sseRetryTimer) {
      state.sseRetryTimer = setTimeout(() => {
        state.sseRetryTimer = null;
        connectSSE();
      }, 5000);
    }
  };
}

let libraryScroll = 0;
function showDestination(live) {
  const previous = document.body.dataset.view;
  const next = live ? "live" : "recordings";
  if (previous === next) return;
  if (previous === "recordings") libraryScroll = window.scrollY;
  if (previous === "live" && (state.micStream || state.talkSocket)) stopTalkbackUI();
  document.body.dataset.view = next;
  $("library-view").hidden = $("recording-controls").hidden = live;
  $("live-panel").hidden = !live;
  $("nav-live").ariaCurrent = live ? "page" : null;
  $("nav-recordings").ariaCurrent = live ? null : "page";
  if (previous || live) window.scrollTo(0, live ? 0 : libraryScroll);
}

// ─── wire up ───
const liveDestination = () => ["#live", "#live-panel"].includes(location.hash);
history.scrollRestoration = "manual";
showDestination(liveDestination());
window.addEventListener("popstate", () => showDestination(liveDestination()));
for (const link of [$("nav-recordings"), $("nav-live")]) {
  link.onclick = (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button > 0) return;
    event.preventDefault();
    const live = link === $("nav-live");
    if (document.body.dataset.view === (live ? "live" : "recordings")) return;
    history.pushState(null, "", link.hash);
    showDestination(live);
    if (live && !$("live-start-btn").hidden) {
      const reason = cameraBusyReason();
      if (reason) toast(reason, "info", 6000);
      else void startLiveView();
    }
  };
}
$("sync-btn").onclick = startSync;
$("empty-sync-btn").onclick = startSync;
$("sync-stop-btn").onclick = stopSync;
$("classification-retry-btn").onclick = retryClassification;
$("live-start-btn").onclick = startLiveView;
$("live-stop-btn").onclick = stopLiveView;
$("live-audio-btn").onclick = toggleLiveAudio;
$("talkback-btn").onclick = toggleTalkback;
$("snapshot-btn").onclick = takeLiveSnapshot;
$("fullscreen-btn").onclick = () => $("live-stage").requestFullscreen?.().catch(() => {});
for (const button of document.querySelectorAll(".ptz-button")) {
  let moving = false;
  const stop = () => {
    if (!moving) return;
    moving = false;
    void sendPtz(button.dataset.direction, "stop");
  };
  button.addEventListener("pointerdown", (event) => {
    if (button.disabled) return;
    event.preventDefault();
    moving = true;
    button.setPointerCapture?.(event.pointerId);
    void sendPtz(button.dataset.direction, "start");
  });
  button.addEventListener("pointerup", stop);
  button.addEventListener("pointercancel", stop);
  button.addEventListener("lostpointercapture", stop);
}
for (const button of document.querySelectorAll("[data-preset]")) {
  button.onclick = () => runCameraAction("preset", Number(button.dataset.preset));
}
$("calibrate-btn").onclick = () => {
  if (window.confirm("Calibrate the camera now? It will rotate through its full range.")) {
    void runCameraAction("calibrate");
  }
};
for (const element of document.querySelectorAll("[data-setting]")) {
  if (element.id === "live-speaker-volume") {
    element.addEventListener("input", () => { $("speaker-volume-value").textContent = element.value; });
  }
  element.addEventListener("change", () => setCameraSetting(element));
}
$("selection-clear").onclick = () => { state.selected.clear(); updateSelectionBar(); renderRecordings(); };
$("selection-download").onclick = downloadSelected;
$("selection-delete").onclick = reviewSelectedDeletion;
$("downloads-stop-all").onclick = async () => {
  $("downloads-stop-all").disabled = true;
  try {
    await api("/api/downloads/stop-all", { method: "POST" });
    await refreshJobs();
  } catch (error) { toast(`Could not stop fetches: ${error.message}`, "error", 9000); }
  finally { $("downloads-stop-all").disabled = false; }
};
$("saved-toggle").checked = state.savedOnly;
$("saved-toggle").onchange = () => {
  state.savedOnly = $("saved-toggle").checked;
  localStorage.setItem("eufymea_saved_only", state.savedOnly ? "1" : "0");
  renderRecordings();
};
$("day-filter").onchange = () => { state.dayFilter = $("day-filter").value; renderRecordings(); };
$("day-clear").onclick = () => { state.dayFilter = ""; $("day-filter").value = ""; renderRecordings(); };
$("reset-filters").onclick = () => {
  state.dayFilter = $("day-filter").value = "";
  state.detection = $("human-filter").value = "camera";
  state.savedOnly = $("saved-toggle").checked = state.starredOnly = $("starred-toggle").checked = false;
  for (const [k,v] of [["detection","camera"],["saved_only","0"],["starred_only","0"]]) localStorage.setItem("eufymea_"+k,v);
  renderRecordings();
  $("library-options").querySelector("summary").focus();
};
$("storage-review").ontoggle = () => { if ($("storage-review").open) renderStorageDays(); };
$("storage-day").onchange = () => { renderStorageClips(); updateCameraButtons(); };
$("storage-sync").onclick = () => { if ($("storage-day").value) void startSync($("storage-day").value); };
$("storage-review-btn").onclick = () => {
  if ($("storage-day").value) deleteRecordingDay($("storage-day").value, $("storage-review-btn"));
};
$("download-settings").onsubmit = async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  $("settings-result").textContent = "Saving…";
  try {
    const result = await api("/api/settings", { method: "PUT", body: JSON.stringify({ download_path: $("download-folder").value.trim() }) });
    $("download-folder").value = result.settings.download_path;
    $("settings-result").textContent = "Saved. New fetches will use this folder.";
  } catch (error) { $("settings-result").textContent = error.message; }
  finally { button.disabled = false; }
};
$("modal-close").onclick = closeModal;
$("modal").onclick = (e) => { if (e.target === $("modal")) closeModal(); };
$("delete-dialog-cancel").onclick = closeDeleteDialog;
$("delete-dialog-confirm").onclick = confirmDeleteDay;
$("delete-dialog").onclick = (e) => { if (e.target === $("delete-dialog")) closeDeleteDialog(); };
$("delete-dismiss-btn").onclick = () => {
  state.dismissedDeletion = state.deleteDay?.started_at;
  $("delete-banner").hidden = true;
};
$("delete-check-day").onclick = () => { if (state.deleteDay?.day && !cameraBusyReason()) void startSync(state.deleteDay.day); };
$("connection-retry-btn").onclick = async () => {
  $("connection-retry-btn").disabled = true;
  $("connection-retry-btn").textContent = "Checking…";
  const status = await refreshStatus();
  if (status) {
    await Promise.all([loadRecordings(), refreshJobs()]);
    connectSSE();
  }
  $("connection-retry-btn").disabled = false;
  $("connection-retry-btn").textContent = "Check again";
};
document.addEventListener("keydown", (e) => {
  const dialog = !$("delete-dialog").hidden ? $("delete-dialog") : !$("modal").hidden ? $("modal") : null;
  if (e.key === "Tab" && dialog) {
    const controls = [...dialog.querySelectorAll('button:not(:disabled), a[href], video[controls]')];
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (!first) { e.preventDefault(); return; }
    if (!dialog.contains(document.activeElement) || (e.shiftKey && document.activeElement === first)) {
      e.preventDefault(); (e.shiftKey ? last : first).focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault(); first.focus();
    }
  }
  if (e.key !== "Escape") return;
  if (!$("delete-dialog").hidden) closeDeleteDialog();
  else closeModal();
});

const humanFilter = $("human-filter");
humanFilter.value = state.detection;
humanFilter.onchange = () => {
  state.detection = humanFilter.value;
  localStorage.setItem("eufymea_detection", state.detection);
  renderRecordings();
  if (state.detection === "laptop") void loadRecordings();
};

const starredToggle = $("starred-toggle");
starredToggle.checked = state.starredOnly;
starredToggle.onchange = () => {
  state.starredOnly = starredToggle.checked;
  localStorage.setItem("eufymea_starred_only", state.starredOnly ? "1" : "0");
  renderRecordings();
};

// ─── boot ───
if (document.body.dataset.demo) {
  state.recordings = Array.from({length:18}, (_, i) => {
    const time = new Date();
    time.setDate(time.getDate() - Math.floor(i / 6));
    time.setHours(20 - i % 6 * 2, (i * 13 + 19) % 60, i * 7 % 60, 0);
    const day = new Date(+time - time.getTimezoneOffset() * 60000).toISOString().slice(0,10);
    return {
      record_id: i + 1, start_time: time.toISOString(), day, duration_seconds: 18 + i * 7 % 29,
      human_detection: ["camera","camera","laptop","camera",null,"camera"][i%6],
      thumb_cached: true, starred: i === 1 || i === 9, camera_available: true, downloaded_path: null
    };
  });
  state.recordingDownloadBlocker = "Preview only";
  setStatusPill("offline", "Offline demo");
  $("library-freshness").textContent = "Synthetic clips · Try filters and stars";
  renderRecordings();
} else {
$("pair-phone-link").hidden = !["localhost","127.0.0.1","[::1]"].includes(location.hostname);
if (new URLSearchParams(location.search).get("liveTiming") === "1") {
  import("./live-timing.mjs").then(({measureLiveTiming}) => measureLiveTiming());
}
applyCameraControls({ capabilities: {}, settings: {} });
api("/api/settings").then(({ settings }) => { $("download-folder").value = settings.download_path; })
  .catch((error) => { $("settings-result").textContent = error.message; });
loadRecordings();
refreshStatus();
refreshJobs();
connectSSE();
setInterval(refreshStatus, 30000);
}
