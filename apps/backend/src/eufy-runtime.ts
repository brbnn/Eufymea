import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { Camera, DownloadPhase } from "@eufymea/types";
import { bus } from "./events.js";
import {
  normalizeCameraSetting,
  discoverCamera,
  normalizePreset,
  ptzDirectionValue,
  type CameraSettingName,
} from "./camera-controls.js";
import {
  createTalkbackEncoder,
  isSafeHlsFile,
  LiveMediaPipeline,
  type AudioSink,
  type LiveMediaMetadata,
  type TalkbackEncoder,
} from "./live-stream.js";
import {
  choosePersonEvidence,
  evidenceFromCameraMetadata,
  findRecordingForPersonEvent,
  recordIdFromPath,
  isCameraPersonTag,
  LocalPersonDetector,
  personEventFromPushMessage,
  unknownPersonEvidence,
  type ConfirmedPersonEvent,
  type PersonEvidence,
  type PersonSource,
  type PersonStatus,
} from "./person-detection.js";
import { nextRecordingCursor } from "./recording-pagination.js";
import {
  buildRecordingDatabaseLatestPayload,
  buildRecordingDatabasePagePayload,
  RECORDING_DATABASE_OUTER_COMMAND,
} from "./recording-query.js";
import { summarizeDatabaseProtocolLog } from "./sync-protocol-diagnostics.js";
import {
  AbortableMutex,
  OperationCanceledError,
  abortableDelay,
  isOperationCanceled,
  raceWithAbort,
  throwIfAborted,
} from "./operation-control.js";
import {
  buildRecordingProbeArguments,
  buildRecordingMuxArguments,
  buildRecordViewCommand,
  decryptC220RecordingPrefix,
  deriveC220RecordingAesKey,
  ffmpegFileArgument,
  getRecordingValidationError,
  RECORDING_TIMESTAMP_ERROR,
  hasMp4Signature,
  parseC220PlaybackToken,
  parseRecordingProbeProgress,
  recordingMuxAudioAttempts,
  RECORD_VIEW_COMMAND,
  RECORD_VIEW_STREAM_TYPE,
} from "./recording-download.js";
import {
  buildDatabaseDeletePayload,
  DATABASE_DELETE_OUTER_COMMAND,
  deleteDayConfirmation,
  isValidDayKey,
  normalizeFailedDeleteIds,
} from "./recording-delete.js";
import { APP_DATA_DIR, APP_DOWNLOADS_DIR } from "./app-paths.js";

// ─────────────────────────────────────────────────────────────────────────────
// C220 observations on one standalone camera:
//  - Keep the patched 3.7.2 client until a replacement is verified on hardware.
//  - All DB queries go out as CMD 1350 wrapping cmd 1306 wrapping cmd 10017.
//  - The camera ONLY answers single-day date ranges (start_date=D, end_date=D+1).
//  - A LATEST_INFO exchange must complete on the session before CMD 1350 works.
//  - C220 crop rows omit event_time; the persistent library patch uses start_time.
//  - Serialize camera operations; some replies can take minutes.
//  - MAX_STREAM_DATA_WAIT defaults to 5s in the lib — must be raised or the lib
//    auto-cancels downloads before the slow camera starts streaming.
// ─────────────────────────────────────────────────────────────────────────────

interface Credentials {
  email: string;
  password: string;
  country: string;
  language: string;
  trustedDeviceName: string;
}

export interface CachedRecording {
  record_id: number;
  start_time: string; // ISO
  end_time: string; // ISO
  duration_seconds: number;
  storage_path: string;
  thumb_path: string;
  trigger_type: number;
  frame_num: number;
  video_type: number;
  detection_types: number[]; // from record_crop_picture_info when available
  has_person: boolean;
  person_status: PersonStatus;
  person_source: PersonSource;
  person_confidence: number | null;
  person_checked_at: string | null;
  person_model: string | null;
  day: string; // YYYY-MM-DD (local camera day, derived from start_time)
  thumb_cached: boolean;
  downloaded_path: string | null;
  camera_available: boolean;
  camera_deleted_at: string | null;
  starred: boolean;
  starred_at: string | null;
}

interface CachedPersonEvent extends ConfirmedPersonEvent {
  received_at: string;
  matched_record_id: number | null;
}

interface RecordingCacheFile {
  version: 5;
  updated_at: string | null;
  days: Record<string, { synced_at: string; complete: boolean }>;
  recordings: Record<string, CachedRecording>;
  person_events: CachedPersonEvent[];
  pending_delete?: { day: string; record_ids: number[]; started_at: string; confirmation?:string; approved_files?: Record<string, string | null>; selection?: SelectionProgress };
}

export interface SyncProgress {
  running: boolean;
  phase: string;
  message: string;
  day: string | null;
  days_done: number;
  days_total: number;
  new_recordings: number;
  started_at: string | null;
}

export interface ClassificationProgress {
  running: boolean;
  phase: string;
  message: string;
  done: number;
  total: number;
  humans: number;
  errors: number;
  last_error: string | null;
  started_at: string | null;
}

export interface LiveStreamState {
  running: boolean;
  phase: "idle" | "waiting" | "starting" | "live" | "stopping" | "error";
  message: string;
  started_at: string | null;
  hls_ready: boolean;
  audio_ready: boolean;
  talkback: boolean;
  video_codec: "h264" | "h265" | null;
  audio_codec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  video_bytes: number;
  audio_bytes: number;
  error: string | null;
}

interface SelectionProgress {
  total:number; completed:number; confirmation:string; started_at:string; days:number;
  index:number; day:string; token:string;
}

export interface DeleteDayPreview {
  camera_humans: number;
  app_only_kept: number;
  day: string;
  count: number;
  locally_saved: number;
  starred_preserved: number;
  cache_complete: boolean;
  synced_at: string | null;
  confirmation: string;
}

export interface DeleteDayProgress {
  confirmation?: string;
  running: boolean;
  phase: "idle" | "connecting" | "deleting" | "verifying" | "done" | "partial" | "error";
  message: string;
  day: string | null;
  total: number;
  processed: number;
  deleted: number;
  failed: number;
  remaining: number;
  started_at: string | null;
  error: string | null;
}

function readEnv(name: string): string {
  return process.env[name]?.trim() ?? "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ymd(d: Date): string {
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function ymdCompact(d: Date): string {
  return ymd(d).replace(/-/g, "");
}

const DATA_DIR = APP_DATA_DIR;
const CACHE_FILE = path.join(DATA_DIR, "recordings-cache.json");
const THUMBS_DIR = path.join(DATA_DIR, "thumbs");
const LIVE_DIR = path.join(DATA_DIR, "live");
const LIVE_LOG_FILE = path.join(DATA_DIR, "logs", "live.log");
const SYNC_LOG_FILE = path.join(DATA_DIR, "logs", "sync.log");
const DELETE_LOG_FILE = path.join(DATA_DIR, "logs", "delete.log");
const DOWNLOADS_DIR = APP_DOWNLOADS_DIR;

export class EufyRuntime {
  constructor(private readonly allowDeletion = false, private readonly checkingCamera?:()=>boolean) {}
  private client: any = null;
  private targetDevice: any = null;
  private targetStation: any = null;
  private connectInFlight: Promise<void> | null = null;
  private indexReady: Promise<void> | null = null;
  private endIndexWait: (() => void) | null = null;
  private discoveredDevices: any[] = [];
  private warmupDone = false;

  private cameraMutex = new AbortableMutex();
  private cacheWriteMutex = new AbortableMutex();
  private cache: RecordingCacheFile = {
    version: 5, updated_at: null, days: {}, recordings: {}, person_events: [],
  };
  private cacheLoaded = false;
  private savingStar = false;
  private cacheLoadInFlight: Promise<void> | null = null;
  private personDetector = new LocalPersonDetector();
  private classificationInFlight: Promise<void> | null = null;
  private classificationRerunRequested = false;
  private classificationState: ClassificationProgress = {
    running: false, phase: "idle", message: "", done: 0, total: 0,
    humans: 0, errors: 0, last_error: null, started_at: null,
  };

  private liveState: LiveStreamState = {
    running: false,
    phase: "idle",
    message: "Live camera is off.",
    started_at: null,
    hls_ready: false,
    audio_ready: false,
    talkback: false,
    video_codec: null,
    audio_codec: null,
    width: null,
    height: null,
    fps: null,
    video_bytes: 0,
    audio_bytes: 0,
    error: null,
  };
  private livePipeline: LiveMediaPipeline | null = null;
  private liveInFlight: Promise<void> | null = null;
  private liveConnectAbort: AbortController | null = null;
  private liveStopRequested = false;
  private liveForceEnd: (() => void) | null = null;
  private liveLastProgressAt = 0;
  private liveDiagnosticWrite: Promise<void> = Promise.resolve();
  private syncDiagnosticWrite: Promise<void> = Promise.resolve();
  private onDeleteReceipt?: (transaction: string) => void;
  private deleteDiagnosticWrite: Promise<void> = Promise.resolve();
  private recordingMediaDiagnosticsActive = false;
  private recordingMediaDiagnosticCounts = { video: 0, audio: 0 };
  private recordingMediaExpectedChannel: number | null = null;
  private recordingMediaIgnoredLiveFrames = 0;
  private recordingMediaKeyRejected = false;
  private recordingMediaAesKey: Buffer | null = null;
  private talkbackEncoder: TalkbackEncoder | null = null;
  private talkbackCloseInFlight: Promise<void> | null = null;

  private syncAbortController: AbortController | null = null;
  private syncState: SyncProgress = {
    running: false, phase: "idle", message: "", day: null,
    days_done: 0, days_total: 0, new_recordings: 0, started_at: null,
  };
  private deleteDayState: DeleteDayProgress = {
    running: false, phase: "idle", message: "", day: null,
    total: 0, processed: 0, deleted: 0, failed: 0, remaining: 0,
    started_at: null, error: null,
  };

  // ── cache ──
  private evidenceFor(record: Partial<CachedRecording>): PersonEvidence {
    if (record.person_status && record.person_source) {
      return {
        status: record.person_status,
        source: record.person_source,
        confidence: record.person_confidence ?? null,
        checked_at: record.person_checked_at ?? null,
        model: record.person_model ?? null,
      };
    }
    return unknownPersonEvidence();
  }

  private applyEvidence(record: CachedRecording, evidence: PersonEvidence): void {
    record.person_status = evidence.status;
    record.person_source = evidence.source;
    record.person_confidence = evidence.confidence;
    record.person_checked_at = evidence.checked_at;
    record.person_model = evidence.model;
    record.has_person = evidence.status === "human";
  }

  private migrateRecording(raw: any): CachedRecording {
    const record = raw as CachedRecording;
    record.camera_available = record.camera_available !== false;
    record.camera_deleted_at = record.camera_deleted_at ?? null;
    record.starred = record.starred === true;
    record.starred_at = record.starred ? (record.starred_at ?? null) : null;
    let evidence = this.evidenceFor(record);
    const metadata = evidenceFromCameraMetadata(
      Array.isArray(record.detection_types) ? record.detection_types : [],
      Number(record.trigger_type ?? 0),
    );
    evidence = choosePersonEvidence(evidence, metadata);
    if (record.has_person && evidence.status === "unknown") {
      evidence = {
        status: "human", source: "camera_metadata", confidence: 1,
        checked_at: null, model: null,
      };
    }
    this.applyEvidence(record, evidence);
    return record;
  }

  private async loadCache(): Promise<void> {
    if (this.cacheLoaded) return;
    if (!this.cacheLoadInFlight) {
      this.cacheLoadInFlight = this.readCache().finally(() => { this.cacheLoadInFlight = null; });
    }
    await this.cacheLoadInFlight;
  }

  private async readCache(): Promise<void> {
    try {
      const raw = await fsp.readFile(CACHE_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed?.version === 1 || parsed?.version === 2 || parsed?.version === 3 || parsed?.version === 4 || parsed?.version === 5) {
        const days = parsed.days ?? {};
        // Cache v1/v2 could mark a day complete after the first 20-record page:
        // its next cursor was formatted in UTC instead of camera-local time.
        if (parsed.version < 3) {
          for (const value of Object.values(days) as Array<{ complete?: boolean }>) value.complete = false;
        }
        this.cache = {
          version: 5,
          updated_at: parsed.updated_at ?? null,
          days,
          recordings: parsed.recordings ?? {},
          person_events: Array.isArray(parsed.person_events) ? parsed.person_events : [],
          pending_delete: parsed.pending_delete,
        };
      } else {
        throw new Error("Unsupported recording cache version; existing recordings were not overwritten");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.restorePendingDeletion();
    await fsp.mkdir(THUMBS_DIR, { recursive: true });
    await fsp.mkdir(DOWNLOADS_DIR, { recursive: true });
    // Reconcile downloaded/thumb flags with what's actually on disk
    for (const [key, raw] of Object.entries(this.cache.recordings)) {
      const rec = this.migrateRecording(raw);
      this.cache.recordings[key] = rec;
      rec.thumb_cached = fs.existsSync(this.thumbFile(rec.record_id));
      if (rec.downloaded_path && !fs.existsSync(rec.downloaded_path)) rec.downloaded_path = null;
      if (rec.camera_available === false && !rec.downloaded_path) delete this.cache.recordings[key];
    }
    this.reconcilePersonEvents();
    this.cacheLoaded = true;
  }

  private restorePendingDeletion(): void {
    const pending = this.cache.pending_delete;
    if (pending === undefined) return;
    if (!pending || !isValidDayKey(pending.day) || !Array.isArray(pending.record_ids)
      || pending.record_ids.length === 0
      || pending.record_ids.some((id) => !Number.isSafeInteger(id) || id <= 0
        || (this.cache.recordings[String(id)] && this.cache.recordings[String(id)].day !== pending.day))
      || new Set(pending.record_ids).size !== pending.record_ids.length
      || typeof pending.started_at !== "string" || !Number.isFinite(Date.parse(pending.started_at))) {
      throw new Error("Invalid pending deletion in recording cache; recovery requires the original intact cache");
    }
    this.cache.days[pending.day] = { synced_at: pending.started_at, complete: false };
    this.deleteDayState = {
      running: false, phase: "error", day: pending.day, confirmation:pending.confirmation, total: pending.record_ids.length,
      processed: 0, deleted: 0, failed: 0, remaining: pending.record_ids.length,
      started_at: pending.started_at, error: "Deletion was interrupted",
      message: `Deletion for ${pending.day} was interrupted. Run Sync to check the camera and finish confirmed local cleanup; no delete command will be resent.`,
    };
    if (pending.selection) this.reportInterruptedSelection(pending.selection);
    if (!this.allowDeletion) this.deleteDayState.message =
      "Interrupted cleanup is paused. Deletion is disabled; Sync will not remove local files.";
  }

  private reportInterruptedSelection(job:SelectionProgress):void {
    const s=this.deleteDayState, deleted=job.completed+s.deleted;
    this.deleteDayState={...s, started_at:job.started_at, confirmation:job.confirmation, total:job.total,
      deleted,remaining:job.total-deleted,processed:deleted,phase:deleted===job.total?"done":s.phase==="error"?"error":"partial",
      message:`Interrupted selection: ${deleted} of ${job.total} verified deleted. ${s.message} Later dates were not started.`};
  }

  private async saveCache(): Promise<void> {
    await this.cacheWriteMutex.run("saveCache", async () => {
      this.cache.updated_at = new Date().toISOString();
      await fsp.mkdir(DATA_DIR, { recursive: true });
      const tmp = CACHE_FILE + ".tmp";
      await fsp.writeFile(tmp, JSON.stringify(this.cache), "utf8");
      await fsp.rename(tmp, CACHE_FILE);
    });
  }

  private reconcilePersonEvents(): boolean {
    let changed = false;
    for (const event of this.cache.person_events) {
      if (event.matched_record_id !== null) continue;
      const record = findRecordingForPersonEvent(Object.values(this.cache.recordings), event);
      if (!record) continue;
      this.applyEvidence(record, choosePersonEvidence(this.evidenceFor(record), event.evidence));
      event.matched_record_id = record.record_id;
      changed = true;
    }
    return changed;
  }

  private async handlePushMessage(message: any): Promise<void> {
    const event = personEventFromPushMessage(message, readEnv("EUFY_DEVICE_ID"));
    if (!event) return;
    await this.loadCache();
    const duplicate = this.cache.person_events.some((cached) =>
      cached.event_time === event.event_time && cached.file_path === event.file_path,
    );
    if (!duplicate) {
      this.cache.person_events.push({
        ...event,
        received_at: new Date().toISOString(),
        matched_record_id: null,
      });
      this.cache.person_events = this.cache.person_events.slice(-500);
    }
    const matched = this.reconcilePersonEvents();
    await this.saveCache();
    bus.publish("person.confirmed", {
      source: "eufy_push",
      matched,
      event_time: event.event_time,
    });
  }

  private thumbFile(recordId: number): string {
    return path.join(THUMBS_DIR, `${recordId}.jpg`);
  }

  // ── connection ──
  getRuntimeInfo(): any {
    const p2p = this.targetStation?.p2pSession;
    const recordingDownloadReady = this.recordingPlaybackReady();
    return {
      connected: !!this.client && !!this.targetStation,
      deletion_enabled: this.allowDeletion,
      p2p_address: p2p?.connectAddress?.host ?? null,
      warmup_done: this.warmupDone,
      device_id: this.targetDevice?.getSerial?.() ?? null,
      recording_download_ready: recordingDownloadReady,
      recording_download_blocker: recordingDownloadReady
        ? null
        : "Stored recording download is unavailable for this camera.",
    };
  }

  getSyncState(): SyncProgress { return { ...this.syncState }; }
  private reportSyncProgress(signal: AbortSignal | undefined, phase: string, message: string): void {
    if (!signal || signal.aborted || this.syncAbortController?.signal !== signal || !this.syncState.running) return;
    Object.assign(this.syncState, { phase, message });
    bus.publish("sync.progress", this.getSyncState());
  }
  getClassificationState(): ClassificationProgress { return { ...this.classificationState }; }
  getLiveState(): LiveStreamState { return { ...this.liveState }; }
  private selectionJob?: SelectionProgress;
  getDeleteDayState(): DeleteDayProgress {
    const s = this.deleteDayState, job = this.selectionJob;
    if (!job) return {...s};
    const active = s.confirmation === job.token && s.day === job.day;
    const deleted = job.completed + (active ? s.deleted : 0);
    return {...s, running:true, day:job.day, started_at:job.started_at, confirmation:job.confirmation,
      phase:active && s.running ? s.phase : "connecting", total:job.total, deleted, remaining:job.total-deleted,
      processed:job.completed+(active ? s.processed : 0), failed:active ? s.failed : 0, error:null,
      message:`Day ${job.index} of ${job.days} · ${job.day}: ${active && s.running ? s.message : "Preparing selected recordings…"}`};
  }
  isSyncRunning(): boolean { return this.syncState.running; }
  isLiveActive(): boolean { return this.liveState.running || this.liveInFlight !== null; }
  isDeleteDayRunning(): boolean { return !!this.selectionJob || this.deleteDayState.running; }
  getLiveLogFile(): string | null { return fs.existsSync(LIVE_LOG_FILE) ? LIVE_LOG_FILE : null; }
  getSyncLogFile(): string | null { return fs.existsSync(SYNC_LOG_FILE) ? SYNC_LOG_FILE : null; }
  getDeleteLogFile(): string | null { return fs.existsSync(DELETE_LOG_FILE) ? DELETE_LOG_FILE : null; }
  requestSyncStop(): boolean {
    if (!this.syncState.running || !this.syncAbortController) return false;
    if (!this.syncAbortController.signal.aborted) {
      this.syncState.phase = "stopping";
      this.syncState.message = "Stopping sync and releasing the camera…";
      bus.publish("sync.progress", { ...this.syncState });
      this.syncAbortController.abort(new OperationCanceledError("Sync stopped"));
    }
    return true;
  }

  private invalidateConnection(): void {
    this.endIndexWait?.();
    this.endIndexWait = null;
    this.indexReady = null;
    const station = this.targetStation;
    const client = this.client;
    this.client = null;
    this.targetDevice = null;
    this.targetStation = null;
    this.discoveredDevices = [];
    this.warmupDone = false;
    try { station?.close?.(); } catch { /* socket is already closing */ }
    if (client) void Promise.resolve(client.close?.()).catch(() => { /* reconnects on demand */ });
  }

  private requiredEnvMissing(): string[] {
    const required = ["EUFY_EMAIL", "EUFY_PASSWORD", "EUFY_COUNTRY", "EUFY_LANGUAGE", "EUFY_TRUSTED_DEVICE_NAME", "EUFY_DEVICE_ID"];
    return required.filter((key) => !readEnv(key));
  }

  private libMod: any = null;

  private applyP2PSettings(): void {
    const station = this.targetStation;
    if (!station) return;
    const p2p = station.p2pSession;
    try {
      if (this.libMod?.P2PConnectionType) station.setConnectionType(this.libMod.P2PConnectionType.ONLY_LOCAL);
    } catch { /* noop */ }
    if (p2p) {
      const preferred = readEnv("EUFY_CAMERA_LAN_IP");
      if (preferred) p2p.preferredIPAddress = preferred;
      p2p.MAX_COMMAND_RESULT_WAIT = 300_000;
      p2p.MAX_EXPECTED_SEQNO_WAIT = 300_000;
      p2p.MAX_COMMAND_QUEUE_TIMEOUT = 600_000;
      p2p.MAX_STREAM_DATA_WAIT = 180_000; // default 5s cancels downloads before the C220 responds
      if (!p2p.__eufymeaRecordingDiagnostics && typeof p2p.handleDataBinaryAndVideo === "function") {
        p2p.__eufymeaRecordingDiagnostics = true;
        const originalHandleData = p2p.handleData;
        if (typeof originalHandleData === "function") {
          p2p.handleData = (message: any) => {
            if (
              this.recordingMediaDiagnosticsActive
              && Number(message?.commandId) === RECORD_VIEW_COMMAND
              && Number(message?.type) === 1
              && Buffer.isBuffer(message?.data)
            ) {
              const playbackToken = parseC220PlaybackToken(message.data);
              if (playbackToken) {
                try {
                  const deviceSerial = this.targetDevice?.getSerial?.() ?? "";
                  const p2pDid = station.rawStation?.p2p_did ?? "";
                  this.recordingMediaAesKey = deriveC220RecordingAesKey(deviceSerial, p2pDid, playbackToken);
                  // The C220 marks this response as signed even though its
                  // return code and token are already plaintext. Prevent the
                  // generic v3.7.2 response path from AES-transforming them.
                  message.signCode = 0;
                  this.writeLiveDiagnostic("Derived the C220 cipher-id-0 history key from the camera playback token");
                } catch (error) {
                  this.recordingMediaKeyRejected = true;
                  this.writeLiveDiagnostic(`Could not derive the C220 history key: ${error instanceof Error ? error.message : String(error)}`);
                }
              }
            }
            return originalHandleData.call(p2p, message);
          };
        }
        const originalHandleMedia = p2p.handleDataBinaryAndVideo;
        p2p.handleDataBinaryAndVideo = (message: any) => {
          const command = Number(message?.commandId);
          const kind = command === 1300 ? "video" : command === 1301 ? "audio" : null;
          if (
            this.recordingMediaDiagnosticsActive
            && kind
            && this.recordingMediaExpectedChannel !== null
            && Number(message?.channel) !== this.recordingMediaExpectedChannel
          ) {
            this.recordingMediaIgnoredLiveFrames += 1;
            if (this.recordingMediaIgnoredLiveFrames <= 3) {
              this.writeLiveDiagnostic(
                `Ignoring ${kind} frame from live channel ${String(message?.channel)} while waiting for stored-recording channel ${this.recordingMediaExpectedChannel}`,
              );
            }
            return;
          }
          const recordingFrameWasSigned = kind === "video" && Number(message?.signCode) > 0;
          if (this.recordingMediaDiagnosticsActive && recordingFrameWasSigned) {
            if (!Buffer.isBuffer(message?.data) || message.data.length < 150 || !this.recordingMediaAesKey) {
              this.recordingMediaKeyRejected = true;
              this.writeLiveDiagnostic("Stored recording keyframe arrived before a usable playback key");
              return;
            }
            try {
              const clearPrefix = decryptC220RecordingPrefix(
                message.data.subarray(22, 150),
                this.recordingMediaAesKey,
              );
              const hasAnnexB = clearPrefix.subarray(0, 4).equals(Buffer.from([0, 0, 0, 1]))
                || clearPrefix.subarray(0, 3).equals(Buffer.from([0, 0, 1]));
              if (!hasAnnexB) throw new Error("derived key did not produce an H264/H265 Annex-B keyframe");
              clearPrefix.copy(message.data, 22);
              // The library treats signCode as an RSA envelope. Cipher-id-0
              // history frames instead contain an AES-encrypted media prefix,
              // which is now plaintext in-place and must follow its normal path.
              message.signCode = 0;
            } catch (error) {
              this.recordingMediaKeyRejected = true;
              this.writeLiveDiagnostic(`Stored recording keyframe decryption failed: ${error instanceof Error ? error.message : String(error)}`);
              return;
            }
          }
          const state = p2p.currentMessageState?.[message?.dataType];
          const invalidBefore = state?.invalidStream === true;
          let diagnosticCount = 0;
          if (this.recordingMediaDiagnosticsActive && kind) {
            diagnosticCount = ++this.recordingMediaDiagnosticCounts[kind];
            if (diagnosticCount <= 3) {
              const payloadOffset = 22;
              const payloadHead = Buffer.isBuffer(message?.data)
                ? message.data.subarray(payloadOffset, payloadOffset + 16).toString("hex")
                : "?";
              this.writeLiveDiagnostic(
                `Recording raw ${kind} frame #${diagnosticCount} channel=${String(message?.channel)} data_type=${String(message?.dataType)} sign_code=${String(message?.signCode)} key_flag=${Buffer.isBuffer(message?.data) && message.data.length > 4 ? message.data[4] : "?"} bytes=${Buffer.isBuffer(message?.data) ? message.data.length : "?"} payload_head=${payloadHead}`,
              );
            }
          }
          try {
            return originalHandleMedia.call(p2p, message);
          } finally {
            if (this.recordingMediaDiagnosticsActive && kind === "video" && diagnosticCount > 0 && diagnosticCount <= 3) {
              this.writeLiveDiagnostic(
                `Recording parsed video frame #${diagnosticCount} first_video=${String(state?.p2pStreamFirstVideoDataReceived)} first_iframe=${String(state?.receivedFirstIFrame)} buffered=${String(state?.preFrameVideoData?.length ?? "?")} invalid=${String(state?.invalidStream)}`,
              );
            }
            if (
              this.recordingMediaDiagnosticsActive
              && kind === "video"
              && diagnosticCount === 1
              && recordingFrameWasSigned
              && Buffer.isBuffer(message?.data)
              && message.data[4] === 1
              && state?.receivedFirstIFrame !== true
            ) {
              this.recordingMediaKeyRejected = true;
              this.writeLiveDiagnostic("Stored-recording channel-101 media key did not decode the first I-frame");
            }
            if (this.recordingMediaDiagnosticsActive && kind === "video" && !invalidBefore && state?.invalidStream === true) {
              this.writeLiveDiagnostic("Recording video stream became invalid while the first video frame was being decoded");
            }
          }
        };
      }
    }
  }

  private watchRecordingIndex(station: any, signal?: AbortSignal): void {
    // WARMUP LISTENER FIRST: connect auto-fires LATEST_INFO (station.js:1171); the C220
    // ignores CMD 1350 until that exchange completes, so the listener must exist pre-connect.
    const warmupPromise = new Promise<boolean>((resolve, reject) => {
      let settled = false;
      let readyTimer: NodeJS.Timeout | null = null;
      let retryTimer: NodeJS.Timeout | null = null;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let readyReceived = false;
      const cleanup = () => {
        if (readyTimer) clearTimeout(readyTimer);
        if (retryTimer) clearTimeout(retryTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        signal?.removeEventListener("abort", onAbort);
        try { station.off("database query latest", onLatest); } catch { /* noop */ }
      };
      const finish = (ready: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ready);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new OperationCanceledError("Sync stopped during camera warmup"));
      };
      const onLatest = (_st: any, _ret: number, data: any[]) => {
        if (settled || readyReceived || !Array.isArray(data) || data.length === 0) return;
        readyReceived = true;
        readyTimer = setTimeout(() => finish(true), 3000);
      };
      this.endIndexWait = () => finish(false);
      station.on("database query latest", onLatest);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      retryTimer = setTimeout(() => {
        if (!settled) { try { station.databaseQueryLatestInfo(); } catch { /* noop */ } }
      }, 15_000);
      timeoutTimer = setTimeout(() => finish(false), 200_000);
    });
    // The SD index gates recording commands, not live video or its controls.
    this.indexReady = warmupPromise.then((ready) => {
      if (this.targetStation === station) this.warmupDone = ready;
    }).finally(() => {
      if (this.targetStation === station) { this.indexReady = null; this.endIndexWait = null; }
    });
    void this.indexReady.catch(() => { /* connection owner handles cancellation */ });
  }

  private async ensureConnected(signal?: AbortSignal, needsIndex = true): Promise<void> {
    await this.connectCamera(signal, needsIndex);
    if (needsIndex && !this.warmupDone && !this.indexReady && this.targetStation) {
      this.watchRecordingIndex(this.targetStation, signal);
      try { this.targetStation.databaseQueryLatestInfo(); } catch { /* watcher retries */ }
    }
    if (needsIndex && this.indexReady) {
      this.reportSyncProgress(signal, "warmup", "Waiting for the camera’s recording index…");
      await raceWithAbort(this.indexReady, signal);
    }
  }

  private async connectCamera(signal: AbortSignal | undefined, needsIndex: boolean): Promise<void> {
    throwIfAborted(signal);
    if (this.connectInFlight) return raceWithAbort(this.connectInFlight, signal);
    if (this.client && this.targetStation && (this.warmupDone || this.indexReady
      || this.targetStation.isConnected?.())) return;
    if (this.client || this.targetStation) this.invalidateConnection();

    let initializingClient: any = null;

    this.connectInFlight = (async () => {
      await this.loadCache();
      throwIfAborted(signal);
      const missing = this.requiredEnvMissing();
      if (missing.length > 0) throw new Error(`Missing environment variables: ${missing.join(", ")}`);

      this.reportSyncProgress(signal, "connecting", "Connecting to Eufy cloud…");
      const lib = await import("eufy-security-client");
      throwIfAborted(signal);
      this.libMod = lib;
      const credentials: Credentials = {
        email: readEnv("EUFY_EMAIL"), password: readEnv("EUFY_PASSWORD"),
        country: readEnv("EUFY_COUNTRY"), language: readEnv("EUFY_LANGUAGE"),
        trustedDeviceName: readEnv("EUFY_TRUSTED_DEVICE_NAME"),
      };
      const targetId = readEnv("EUFY_DEVICE_ID");
      const lanIp = readEnv("EUFY_CAMERA_LAN_IP");
      const localRoute = (lib as any).P2PConnectionType.ONLY_LOCAL;
      fs.mkdirSync(APP_DATA_DIR, {recursive:true, mode:0o700});
      const client = await (lib as any).EufySecurity.initialize({
        persistentDir: APP_DATA_DIR,
        username: credentials.email, email: credentials.email, password: credentials.password,
        country: credentials.country, language: credentials.language, trustedDeviceName: credentials.trustedDeviceName,
        p2pConnectionSetup: localRoute,
        stationIPAddresses: lanIp ? { [targetId]: lanIp } : undefined,
        // Node 18.19.1+ disables RSA_PKCS1_PADDING private decryption. The
        // library's embedded implementation is its supported cross-version
        // path and is required for C220 livestream/recording media keys.
        enableEmbeddedPKCS1Support: true,
        logging: { categories: [{ category: "p2p", level: (lib as any).LogLevel.Debug }] },
      }, this.createProtocolLogger());
      if (signal?.aborted) {
        await client.close();
        throwIfAborted(signal);
      }
      initializingClient = client;
      if (!needsIndex) client.on("station added", (station: any) => {
        if (station.getSerial?.() !== targetId || typeof station.databaseQueryLatestInfo !== "function") return;
        // The SDK's automatic SD scan takes ~37 s on the C220 and blocks later media commands.
        const query = station.databaseQueryLatestInfo;
        station.databaseQueryLatestInfo = (...args: unknown[]) => {
          if (station !== this.targetStation || !(this.indexReady || this.warmupDone)) return;
          station.databaseQueryLatestInfo = query;
          return query.apply(station, args);
        };
      });
      client.on("push message", (message: any) => {
        void this.handlePushMessage(message).catch(() => { /* classification remains available */ });
      });
      try { await raceWithAbort(Promise.resolve(client.connect()), signal); } catch (error) {
        if (isOperationCanceled(error)) throw error;
        // Hydration below decides whether a non-cancellation connection error is fatal.
      }

      // Wait for device hydration
      this.reportSyncProgress(signal, "discovering", "Looking for the configured camera…");
      const { device, station } = await discoverCamera<any, any>(client, targetId, signal);
      throwIfAborted(signal);

      this.client = client;
      this.targetDevice = device;
      this.targetStation = station;
      this.discoveredDevices = [device];

      const p2p = station.p2pSession;
      const stationSerial = station.getSerial();

      if (needsIndex) this.watchRecordingIndex(station, signal);

      this.applyP2PSettings();
      this.reportSyncProgress(signal, "connecting_station", "Connecting to the camera…");
      try { await raceWithAbort(Promise.resolve(client.connectToStation(stationSerial, localRoute)), signal); } catch (error) {
        if (isOperationCanceled(error)) throw error;
        // The LAN-direct retry loop below handles an ordinary connection failure.
      }
      const waitForRoute = async (ms: number) => {
        if (needsIndex || !lanIp) return abortableDelay(ms, signal);
        const deadline = Date.now() + ms;
        while (Date.now() < deadline && !(station.isConnected?.() && p2p?.connectAddress?.host === lanIp)) {
          await abortableDelay(Math.min(100, deadline - Date.now()), signal);
        }
      };
      await waitForRoute(5000);
      this.applyP2PSettings();

      // The C220 ignores CMD 1350 over relay — force LAN-direct.
      let attempts = 0;
      while (lanIp && p2p?.connectAddress?.host && p2p.connectAddress.host !== lanIp && attempts < 8) {
        attempts++;
        this.reportSyncProgress(signal, "lan_retry", `Trying a direct camera connection (attempt ${attempts}/8)…`);
        try { station.close?.(); } catch { /* noop */ }
        await abortableDelay(2000, signal);
        this.applyP2PSettings();
        try { await raceWithAbort(Promise.resolve(client.connectToStation(stationSerial, localRoute)), signal); } catch (error) {
          if (isOperationCanceled(error)) throw error;
        }
        await waitForRoute(4000);
      }
      this.applyP2PSettings();
    })();

    try {
      await raceWithAbort(this.connectInFlight, signal);
    } catch (e) {
      if (initializingClient && initializingClient !== this.client) {
        void Promise.resolve(initializingClient.close?.()).catch(() => { /* failed attempt */ });
      }
      this.invalidateConnection();
      throw e;
    } finally {
      this.connectInFlight = null;
    }
  }

  async listDevices(): Promise<Camera[]> {
    await this.ensureConnected();
    return this.discoveredDevices.map((device) => ({
      id: device.getSerial?.() ?? "",
      model: device.getModel?.() ?? "",
      name: device.getName?.() ?? "",
      status: device.isOnline?.() === false ? "offline" : "online",
    }));
  }

  // ── live camera ──
  private writeLiveDiagnostic(message: string): void {
    const cleaned = message.trim();
    if (!cleaned) return;
    const entry = `${new Date().toISOString()} ${cleaned}\n`;
    this.liveDiagnosticWrite = this.liveDiagnosticWrite.then(async () => {
      await fsp.mkdir(path.dirname(LIVE_LOG_FILE), { recursive: true });
      try {
        const stat = await fsp.stat(LIVE_LOG_FILE);
        if (stat.size > 2 * 1024 * 1024) {
          const content = await fsp.readFile(LIVE_LOG_FILE);
          await fsp.writeFile(LIVE_LOG_FILE, content.subarray(Math.max(0, content.length - 1024 * 1024)));
        }
      } catch { /* first log entry */ }
      await fsp.appendFile(LIVE_LOG_FILE, entry, "utf8");
    }).catch(() => { /* diagnostics must never stop the camera */ });
  }

  private writeSyncDiagnostic(message: string): void {
    const cleaned = message.trim();
    if (!cleaned) return;
    const entry = `${new Date().toISOString()} ${cleaned}\n`;
    this.syncDiagnosticWrite = this.syncDiagnosticWrite.then(async () => {
      await fsp.mkdir(path.dirname(SYNC_LOG_FILE), { recursive: true });
      try {
        const stat = await fsp.stat(SYNC_LOG_FILE);
        if (stat.size > 2 * 1024 * 1024) {
          const content = await fsp.readFile(SYNC_LOG_FILE);
          await fsp.writeFile(SYNC_LOG_FILE, content.subarray(Math.max(0, content.length - 1024 * 1024)));
        }
      } catch { /* first log entry */ }
      await fsp.appendFile(SYNC_LOG_FILE, entry, "utf8");
    }).catch(() => { /* diagnostics must never stop Sync */ });
  }

  private writeDeleteDiagnostic(message: string): void {
    const cleaned = message.trim();
    if (!cleaned) return;
    const entry = `${new Date().toISOString()} ${cleaned}\n`;
    this.deleteDiagnosticWrite = this.deleteDiagnosticWrite.then(async () => {
      await fsp.mkdir(path.dirname(DELETE_LOG_FILE), { recursive: true });
      try {
        const stat = await fsp.stat(DELETE_LOG_FILE);
        if (stat.size > 2 * 1024 * 1024) {
          const content = await fsp.readFile(DELETE_LOG_FILE);
          await fsp.writeFile(DELETE_LOG_FILE, content.subarray(Math.max(0, content.length - 1024 * 1024)));
        }
      } catch { /* first log entry */ }
      await fsp.appendFile(DELETE_LOG_FILE, entry, "utf8");
    }).catch(() => { /* diagnostics must never stop deletion */ });
  }

  private createProtocolLogger(): Record<string, (message: unknown, ...args: unknown[]) => void> {
    const record = (message: unknown, ...args: unknown[]) => {
      if (this.checkingCamera?.()) return;
      if (typeof message === "string" && message.endsWith("Sending p2p command...") && ["waiting", "starting"].includes(this.liveState.phase)) {
        const entry = args[0] as {commandType?: number; retries?: number} | null;
        if (Number.isInteger(entry?.commandType)) this.writeLiveDiagnostic(`SDK sent command=${entry?.commandType} retry=${entry?.retries ?? 0}`);
      }
      const summary = summarizeDatabaseProtocolLog(message, args, this.onDeleteReceipt);
      if (summary) this.writeSyncDiagnostic(summary);
    };
    return {
      trace: () => { /* filtered: database Debug entries are sufficient */ },
      debug: record,
      info: record,
      warn: record,
      error: record,
      fatal: record,
    };
  }

  private p2pQueueSummary(): string {
    const p2p = this.targetStation?.p2pSession as any;
    const states = p2p?.messageStates instanceof Map ? Array.from(p2p.messageStates.values()) as any[] : [];
    const unacknowledged = states.filter((state) => state?.acknowledged === false).length;
    return `queued=${Array.isArray(p2p?.sendQueue) ? p2p.sendQueue.length : "?"} outstanding=${states.length} unacknowledged=${unacknowledged}`;
  }

  private publishLiveState(event: "live.state_changed" | "live.progress" = "live.state_changed"): void {
    bus.publish(event, this.getLiveState());
  }

  private handleLivePipelineUpdate(update: {
    hls_ready?: boolean;
    audio_ready?: boolean;
    video_bytes?: number;
    audio_bytes?: number;
    ffmpeg_error?: string | null;
  }): void {
    if (typeof update.hls_ready === "boolean") this.liveState.hls_ready = update.hls_ready;
    if (typeof update.audio_ready === "boolean") this.liveState.audio_ready = update.audio_ready;
    if (typeof update.video_bytes === "number") this.liveState.video_bytes = update.video_bytes;
    if (typeof update.audio_bytes === "number") this.liveState.audio_bytes = update.audio_bytes;
    if (update.hls_ready) this.liveState.message = "Live video ready.";
    if (update.ffmpeg_error) {
      this.liveState.running = false;
      this.liveState.phase = "error";
      this.liveState.error = update.ffmpeg_error;
      this.liveState.message = update.ffmpeg_error;
      this.publishLiveState();
      this.liveForceEnd?.();
      return;
    }
    const significant = update.hls_ready !== undefined || update.audio_ready !== undefined;
    if (significant || Date.now() - this.liveLastProgressAt >= 1000) {
      this.liveLastProgressAt = Date.now();
      this.publishLiveState("live.progress");
    }
  }

  getCameraControls(): any {
    const device = this.targetDevice;
    const deviceType = (() => {
      try { return Number(device?.getDeviceType?.()); } catch { return NaN; }
    })();
    const hasCommand = (name: string) => {
      try { return !!device?.hasCommand?.(name); } catch { return false; }
    };
    const property = (name: string) => {
      try {
        if (!device?.hasProperty?.(name)) return { supported: false, value: null };
        return { supported: true, value: device.getPropertyValue?.(name) ?? null };
      } catch { return { supported: false, value: null }; }
    };
    return {
      capabilities: {
        livestream: hasCommand("deviceStartLivestream"),
        ptz: hasCommand("devicePanAndTilt"),
        talkback: hasCommand("deviceStartTalkback"),
        calibrate: hasCommand("deviceCalibrate"),
        // v3.7.2 advertises this command for the C220 (10008), but its
        // Station.presetPosition branch sends no P2P command for that model.
        presets: deviceType !== 10008 && hasCommand("devicePresetPosition"),
      },
      settings: {
        autoNightvision: property("autoNightvision"),
        motionTracking: property("motionTracking"),
        speaker: property("speaker"),
        speakerVolume: property("speakerVolume"),
        statusLed: property("statusLed"),
        videoStreamingQuality: property("videoStreamingQuality"),
      },
    };
  }

  async startLiveStream(): Promise<LiveStreamState> {
    if (this.liveInFlight || this.liveState.running) return this.getLiveState();
    if (this.syncState.running) throw new Error("Stop the recording sync before starting live view");
    if (this.isDeleteDayRunning()) throw new Error("Wait for the camera deletion to finish before starting live view");
    this.liveStopRequested = false;
    this.liveState = {
      running: true,
      phase: "waiting",
      message: "Waiting for the camera connection…",
      started_at: new Date().toISOString(),
      hls_ready: false,
      audio_ready: false,
      talkback: false,
      video_codec: null,
      audio_codec: null,
      width: null,
      height: null,
      fps: null,
      video_bytes: 0,
      audio_bytes: 0,
      error: null,
    };
    this.writeLiveDiagnostic(`--- Live session ${this.liveState.started_at} requested ---`);
    this.publishLiveState();
    const connecting = new AbortController();
    this.liveConnectAbort = connecting;
    this.liveInFlight = this.cameraMutex.run("livestream", () => this.runLiveStream(connecting.signal), connecting.signal)
      .catch((error) => {
        this.liveState.running = false;
        this.liveState.error = connecting.signal.aborted ? null : error instanceof Error ? error.message : String(error);
        this.liveState.phase = connecting.signal.aborted ? "idle" : "error";
        this.liveState.message = this.liveState.error ?? "Live camera is off.";
        this.publishLiveState();
      })
      .finally(() => {
        this.liveConnectAbort = null;
        this.liveInFlight = null;
      });
    return this.getLiveState();
  }

  private async runLiveStream(signal: AbortSignal): Promise<void> {
    await this.ensureConnected(signal, false);
    if (this.liveStopRequested) {
      this.liveState = { ...this.liveState, running: false, phase: "idle", message: "Live camera is off." };
      this.publishLiveState();
      return;
    }
    const ffmpeg = await this.ffmpegPath();
    throwIfAborted(signal);
    if (!ffmpeg) throw new Error("ffmpeg is not available; live browser video cannot be created");
    const station = this.targetStation;
    const device = this.targetDevice;
    const p2p = station?.p2pSession;
    if (!station || !device || !p2p) throw new Error("Camera P2P session is unavailable");
    if (!device.hasCommand?.("deviceStartLivestream")) throw new Error("The connected camera did not advertise livestream support");

    this.liveState.phase = "starting";
    this.liveState.message = "Requesting the live feed from the C220…";
    this.publishLiveState();
    this.applyP2PSettings();
    const pipeline = new LiveMediaPipeline(
      ffmpeg,
      LIVE_DIR,
      (update) => this.handleLivePipelineUpdate(update),
      (message) => this.writeLiveDiagnostic(message),
    );
    this.livePipeline = pipeline;

    let started = false;
    let ended = false;
    let startTimer: NodeJS.Timeout | null = null;
    let pipelineStartPromise: Promise<void> | null = null;
    const finish = () => {
      if (ended) return;
      ended = true;
      if (startTimer) clearTimeout(startTimer);
      this.liveForceEnd = null;
      lifecycleResolve?.();
    };
    let lifecycleResolve: (() => void) | null = null;

    const onStarted = (channel: number, metadata: LiveMediaMetadata, videoStream: any, audioStream: any) => {
      if (channel !== device.getChannel?.()) return;
      if (started) return;
      started = true;
      this.writeLiveDiagnostic(`Camera stream started; ${this.p2pQueueSummary()}`);
      if (startTimer) clearTimeout(startTimer);
      pipelineStartPromise = pipeline.start(metadata, videoStream, audioStream).then(() => {
        if (this.liveStopRequested) {
          try { station.stopLivestream(device); } catch { finish(); }
          return;
        }
        this.liveState.running = true;
        this.liveState.phase = "live";
        this.liveState.message = "Live feed received; preparing browser video…";
        this.liveState.video_codec = metadata.videoCodec === 1 ? "h265" : "h264";
        this.liveState.audio_codec = metadata.audioCodec;
        this.liveState.width = metadata.videoWidth || null;
        this.liveState.height = metadata.videoHeight || null;
        this.liveState.fps = metadata.videoFPS || null;
        this.publishLiveState();
      }).catch((error) => {
        this.liveState.running = false;
        this.liveState.phase = "error";
        this.liveState.error = error instanceof Error ? error.message : String(error);
        this.liveState.message = this.liveState.error;
        this.publishLiveState();
        finish();
      });
    };
    const onStopped = (channel: number) => {
      if (channel === device.getChannel?.()) {
        this.writeLiveDiagnostic("Camera stream stopped");
        finish();
      }
    };
    const onError = (channel: number, error: Error) => {
      if (channel !== device.getChannel?.()) return;
      this.liveState.running = false;
      this.liveState.phase = "error";
      this.liveState.error = error?.message ?? String(error);
      this.writeLiveDiagnostic(`[camera livestream error] ${this.liveState.error}`);
      this.liveState.message = `Camera livestream error: ${this.liveState.error}`;
      this.publishLiveState();
      finish();
    };
    p2p.on("livestream started", onStarted);
    p2p.on("livestream stopped", onStopped);
    p2p.on("livestream error", onError);

    try {
      await new Promise<void>((resolve) => {
        lifecycleResolve = resolve;
        this.liveForceEnd = finish;
        startTimer = setTimeout(() => {
          if (!started) {
            this.liveState.running = false;
            this.liveState.phase = "error";
            this.liveState.error = "Camera did not start the live feed within four minutes";
            this.liveState.message = this.liveState.error;
            this.publishLiveState();
          }
          finish();
        }, 240_000);
        try {
          this.writeLiveDiagnostic(`Requesting live media; ${this.p2pQueueSummary()}`);
          station.startLivestream(device, this.libMod?.VideoCodec?.H264 ?? 0);
        } catch (error) {
          this.liveState.running = false;
          this.liveState.phase = "error";
          this.liveState.error = error instanceof Error ? error.message : String(error);
          this.liveState.message = this.liveState.error;
          this.publishLiveState();
          finish();
        }
      });
    } finally {
      try { p2p.off("livestream started", onStarted); } catch { /* noop */ }
      try { p2p.off("livestream stopped", onStopped); } catch { /* noop */ }
      try { p2p.off("livestream error", onError); } catch { /* noop */ }
      try { await pipelineStartPromise; } catch { /* state already reports the error */ }
      await this.closeTalkback();
      await pipeline.stop();
      this.livePipeline = null;
      try { if (station.isLiveStreaming?.(device)) station.stopLivestream(device); } catch { /* noop */ }
      if (this.getLiveState().phase !== "error") {
        this.liveState.running = false;
        this.liveState.phase = "idle";
        this.liveState.message = "Live camera is off.";
        this.liveState.hls_ready = false;
        this.liveState.audio_ready = false;
        this.liveState.talkback = false;
        this.publishLiveState();
      }
    }
  }

  async stopLiveStream(): Promise<LiveStreamState> {
    if ((!this.liveInFlight && !this.liveState.running) || this.liveState.phase === "stopping") return this.getLiveState();
    const waiting = this.liveState.phase === "waiting";
    const forceEnd = this.liveForceEnd;
    this.liveStopRequested = true;
    this.liveState.phase = "stopping";
    this.liveState.message = "Stopping live camera…";
    this.publishLiveState();
    if (waiting) {
      this.liveConnectAbort?.abort(new OperationCanceledError("Live camera stopped"));
      return this.getLiveState();
    }
    await this.closeTalkback();
    try {
      if (this.targetStation?.isLiveStreaming?.(this.targetDevice)) {
        this.targetStation.stopLivestream(this.targetDevice);
      } else if (this.targetStation?.p2pSession && this.targetDevice) {
        const channel = this.targetDevice.getChannel?.() ?? 0;
        this.targetStation.p2pSession.sendCommandWithInt(
          { commandType: 1004, value: channel, channel },
          { command: { name: "eufymea.stopLivestream" } },
        );
      }
    } catch { /* force cleanup below */ }
    if (forceEnd) setTimeout(forceEnd, 12_000).unref();
    return this.getLiveState();
  }

  getLiveHlsFile(file: string): string | null {
    if (!this.liveState.running || !this.liveState.hls_ready || !isSafeHlsFile(file)) return null;
    const candidate = path.join(LIVE_DIR, file);
    return fs.existsSync(candidate) ? candidate : null;
  }

  addLiveAudioSink(sink: AudioSink): (() => void) | null {
    if (!this.liveState.running || !this.livePipeline) return null;
    return this.livePipeline.addAudioSink(sink);
  }

  async panTilt(direction: unknown, action: unknown): Promise<void> {
    if (this.liveState.phase !== "live") throw new Error("Start the live camera before using PTZ");
    await this.ensureConnected(undefined, false);
    if (!this.targetDevice?.hasCommand?.("devicePanAndTilt")) throw new Error("PTZ is not supported by this camera");
    const directionValue = ptzDirectionValue(direction);
    const command = action === "stop" ? 0 : action === "start" ? 1 : null;
    if (command === null) throw new Error("action must be start or stop");
    this.writeLiveDiagnostic(`PTZ ${String(direction)} ${String(action)} enqueue; ${this.p2pQueueSummary()}`);
    this.targetStation.panAndTilt(this.targetDevice, directionValue, command);
    this.writeLiveDiagnostic(`PTZ ${String(direction)} ${String(action)} enqueued; ${this.p2pQueueSummary()}`);
    bus.publish("camera.control_changed", { control: "ptz", direction, action });
  }

  async setCameraSetting(name: unknown, value: unknown): Promise<{ name: CameraSettingName; value: boolean | number }> {
    await this.ensureConnected(undefined, false);
    const setting = normalizeCameraSetting(name, value);
    if (!this.targetDevice?.hasProperty?.(setting.name)) throw new Error(`${setting.name} is not supported by this camera`);
    const station = this.targetStation;
    const device = this.targetDevice;
    switch (setting.name) {
      case "autoNightvision": station.setAutoNightVision(device, setting.value); break;
      case "motionTracking": station.setMotionTracking(device, setting.value); break;
      case "speaker": station.enableSpeaker(device, setting.value); break;
      case "speakerVolume": station.setSpeakerVolume(device, setting.value); break;
      case "statusLed": station.setStatusLed(device, setting.value); break;
      case "videoStreamingQuality": station.setVideoStreamingQuality(device, setting.value); break;
    }
    bus.publish("camera.control_changed", { control: setting.name, value: setting.value });
    return setting;
  }

  async runCameraAction(action: unknown, value?: unknown): Promise<void> {
    await this.ensureConnected(undefined, false);
    if (action === "preset") {
      if (Number(this.targetDevice?.getDeviceType?.()) === 10008) {
        throw new Error("Saved positions are disabled because the upstream C220 command is not implemented");
      }
      if (!this.targetDevice?.hasCommand?.("devicePresetPosition")) throw new Error("Presets are not supported by this camera");
      this.targetStation.presetPosition(this.targetDevice, normalizePreset(value));
    } else if (action === "calibrate") {
      if (!this.targetDevice?.hasCommand?.("deviceCalibrate")) throw new Error("Calibration is not supported by this camera");
      this.targetStation.calibrate(this.targetDevice);
    } else {
      throw new Error("action must be preset or calibrate");
    }
    bus.publish("camera.control_changed", { control: action, value: value ?? null });
  }

  async openTalkback(inputFormat: "webm" | "ogg"): Promise<TalkbackEncoder> {
    if (this.liveState.phase !== "live") throw new Error("Start the live camera before using talkback");
    if (this.talkbackEncoder) throw new Error("Talkback is already active");
    await this.ensureConnected(undefined, false);
    if (!this.targetDevice?.hasCommand?.("deviceStartTalkback")) throw new Error("Talkback is not supported by this camera");
    const ffmpeg = await this.ffmpegPath();
    if (!ffmpeg) throw new Error("ffmpeg is not available for talkback audio");
    const p2p = this.targetStation.p2pSession;
    const device = this.targetDevice;
    const station = this.targetStation;

    const target = await new Promise<NodeJS.WritableStream>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error, stream?: NodeJS.WritableStream) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { p2p.off("talkback started", onStarted); } catch { /* noop */ }
        try { p2p.off("talkback error", onError); } catch { /* noop */ }
        if (error || !stream) reject(error ?? new Error("Talkback stream did not open"));
        else resolve(stream);
      };
      const onStarted = (channel: number, stream: NodeJS.WritableStream) => {
        if (channel === device.getChannel?.()) done(undefined, stream);
      };
      const onError = (channel: number, error: Error) => {
        if (channel === device.getChannel?.()) done(error);
      };
      const timer = setTimeout(() => done(new Error("Camera did not open talkback within 90 seconds")), 90_000);
      p2p.on("talkback started", onStarted);
      p2p.on("talkback error", onError);
      try { station.startTalkback(device); } catch (error) {
        done(error instanceof Error ? error : new Error(String(error)));
      }
    });

    const encoder = createTalkbackEncoder(ffmpeg, inputFormat, target, (message) => {
      bus.publish("talkback.state_changed", { active: false, error: message });
      void this.closeTalkback();
    });
    this.talkbackEncoder = encoder;
    this.liveState.talkback = true;
    this.publishLiveState();
    bus.publish("talkback.state_changed", { active: true, error: null });
    return {
      write: (chunk: Buffer) => encoder.write(chunk),
      close: () => this.closeTalkback(),
    };
  }

  async closeTalkback(): Promise<void> {
    if (this.talkbackCloseInFlight) return this.talkbackCloseInFlight;
    const encoder = this.talkbackEncoder;
    if (!encoder && !this.liveState.talkback) return;
    this.talkbackEncoder = null;
    this.talkbackCloseInFlight = (async () => {
      try { await encoder?.close(); } catch { /* noop */ }
      try {
        if (this.targetStation?.isTalkbackOngoing?.(this.targetDevice)) {
          this.targetStation.stopTalkback(this.targetDevice);
        }
      } catch { /* noop */ }
      this.liveState.talkback = false;
      this.publishLiveState();
      bus.publish("talkback.state_changed", { active: false, error: null });
    })().finally(() => { this.talkbackCloseInFlight = null; });
    return this.talkbackCloseInFlight;
  }

  // ── DB query (CMD 1350) — always a single-day window ──
  private async warmupRecordingDatabase(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const station = this.targetStation;
    const p2p = station?.p2pSession;
    const adminUserId = station?.rawStation?.member?.admin_user_id;
    if (!station || !p2p || !adminUserId) throw new Error("Camera recording database session is unavailable");

    const attempts = 2;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      throwIfAborted(signal);
      const transaction = `${Date.now()}`;
      const startedAt = Date.now();
      const answered = await new Promise<boolean>((resolve, reject) => {
        let settled = false;
        let timeoutTimer: NodeJS.Timeout | null = null;
        const cleanup = () => {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          signal?.removeEventListener("abort", onAbort);
          try { station.off("database query latest", onLatest); } catch { /* noop */ }
          try { station.off("command result", onCommandResult); } catch { /* noop */ }
        };
        const done = (result: boolean, error?: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error) reject(error);
          else resolve(result);
        };
        const onAbort = () => done(false, new OperationCanceledError("Sync stopped during recording-database warmup"));
        const onCommandResult = (_st: any, result: any) => {
          if (result?.customData?.command?.name !== "eufymea.databaseWarmup") return;
          this.writeSyncDiagnostic(
            `database warmup ack attempt=${attempt}/${attempts} transaction=${transaction} return_code=${String(result?.return_code)} ${this.p2pQueueSummary()}`,
          );
          if (Number(result?.return_code) !== 0) done(false);
        };
        const onLatest = (_st: any, returnCode: number, data: any[]) => {
          const eventCount = Array.isArray(data) && data.length > 0 ? data[0]?.event_count : null;
          this.writeSyncDiagnostic(
            `database warmup response attempt=${attempt}/${attempts} transaction=${transaction} return_code=${returnCode} event_count=${String(eventCount)} elapsed_ms=${Date.now() - startedAt} ${this.p2pQueueSummary()}`,
          );
          if (returnCode === 0 && Array.isArray(data) && data.length > 0) done(true);
        };
        station.on("database query latest", onLatest);
        station.on("command result", onCommandResult);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        this.writeSyncDiagnostic(
          `database warmup send attempt=${attempt}/${attempts} transaction=${transaction} outer=${RECORDING_DATABASE_OUTER_COMMAND} ${this.p2pQueueSummary()}`,
        );
        try {
          p2p.sendCommandWithStringPayload(
            {
              commandType: RECORDING_DATABASE_OUTER_COMMAND,
              value: JSON.stringify(buildRecordingDatabaseLatestPayload(adminUserId, transaction)),
              channel: 0,
            },
            { command: { name: "eufymea.databaseWarmup", value: { transaction } } },
          );
        } catch (error) {
          this.writeSyncDiagnostic(`database warmup send threw attempt=${attempt}/${attempts}: ${error instanceof Error ? error.message : String(error)}`);
          done(false);
          return;
        }
        timeoutTimer = setTimeout(() => {
          this.writeSyncDiagnostic(
            `database warmup timeout attempt=${attempt}/${attempts} transaction=${transaction} elapsed_ms=${Date.now() - startedAt} ${this.p2pQueueSummary()}`,
          );
          done(false);
        }, 110_000);
      });
      if (answered) { this.warmupDone = true; return; }
      if (attempt < attempts) await abortableDelay(8_000, signal);
    }
    throw new Error("Camera did not answer the recording-database warmup sent with the mobile-app protocol. Sync was not started.");
  }

  // The camera silently drops some QUERY_LOCAL requests; retry with fresh transactions.
  private async queryDay(
    dayStart: Date,
    table: string,
    cursor: string,
    count: number,
    signal?: AbortSignal,
  ): Promise<any[]> {
    const attempts = 4;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      throwIfAborted(signal);
      const result = await this.queryDayOnce(
        dayStart,
        table,
        cursor,
        count,
        attempt,
        attempt === 1 ? 100_000 : 140_000,
        signal,
      );
      if (result !== null) return result;
      if (attempt < attempts) {
        this.reportSyncProgress(signal, "query_retry",
          `Camera didn't answer page ${cursor === "0" ? 1 : "after " + cursor} — retrying (${attempt + 1}/${attempts})…`);
        await abortableDelay(8000, signal);
      }
    }
    throw new Error(`Camera did not answer recording page ${cursor === "0" ? 1 : `after ${cursor}`} after ${attempts} attempts. The day was not marked complete; Sync can resume safely.`);
  }

  private async queryDayOnce(
    dayStart: Date,
    table: string,
    cursor: string,
    count: number,
    attempt: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<any[] | null> {
    throwIfAborted(signal);
    const station = this.targetStation;
    const p2p = station.p2pSession;
    const adminUserId = station.rawStation?.member?.admin_user_id;
    if (!p2p || !adminUserId) return null;
    const next = new Date(dayStart);
    next.setDate(next.getDate() + 1);
    const transaction = `${Date.now()}`;
    const payload = buildRecordingDatabasePagePayload({
      accountId: adminUserId,
      table,
      count,
      startDate: ymdCompact(dayStart),
      endDate: ymdCompact(next),
      cursor,
      transaction,
    });
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      let settled = false;
      let timeoutTimer: NodeJS.Timeout | null = null;
      const cleanup = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        signal?.removeEventListener("abort", onAbort);
        try { station.off("database query local", onLocal); } catch { /* noop */ }
        try { station.off("command result", onCommandResult); } catch { /* noop */ }
      };
      const done = (recs: any[] | null, error?: Error) => {
        if (settled) return; settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(recs);
      };
      const onAbort = () => done(null, new OperationCanceledError("Sync stopped during recording-page fetch"));
      const onLocal = (_st: any, _ret: number, data: any[]) => {
        this.writeSyncDiagnostic(
          `page response attempt=${attempt}/4 day=${ymd(dayStart)} cursor=${cursor} transaction=${transaction} return_code=${_ret} records=${Array.isArray(data) ? data.length : "invalid"} elapsed_ms=${Date.now() - startedAt} ${this.p2pQueueSummary()}`,
        );
        if (Number(_ret) !== 0 || !Array.isArray(data)) { done(null); return; }
        // The SDK emits one parsed result after joining the history and picture tables.
        done(data);
      };
      const onCommandResult = (_st: any, result: any) => {
        if (result?.customData?.command?.name !== "eufymea.queryDay") return;
        if (result?.customData?.command?.value?.transaction !== transaction) return;
        this.writeSyncDiagnostic(
          `page ack attempt=${attempt}/4 day=${ymd(dayStart)} cursor=${cursor} transaction=${transaction} return_code=${String(result?.return_code)} ${this.p2pQueueSummary()}`,
        );
        if (Number(result?.return_code) !== 0) done(null);
      };
      station.on("database query local", onLocal);
      station.on("command result", onCommandResult);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      this.writeSyncDiagnostic(
        `page send attempt=${attempt}/4 day=${ymd(dayStart)} cursor=${cursor} transaction=${transaction} outer=${RECORDING_DATABASE_OUTER_COMMAND} ${this.p2pQueueSummary()}`,
      );
      try {
        p2p.sendCommandWithStringPayload(
          { commandType: RECORDING_DATABASE_OUTER_COMMAND, value: JSON.stringify(payload), channel: 0 },
          { command: { name: "eufymea.queryDay", value: { transaction } } },
        );
      } catch (error) {
        this.writeSyncDiagnostic(`page send threw attempt=${attempt}/4 transaction=${transaction}: ${error instanceof Error ? error.message : String(error)}`);
        done(null);
        return;
      }
      timeoutTimer = setTimeout(() => {
        this.writeSyncDiagnostic(
          `page timeout attempt=${attempt}/4 day=${ymd(dayStart)} cursor=${cursor} transaction=${transaction} elapsed_ms=${Date.now() - startedAt} ${this.p2pQueueSummary()}`,
        );
        done(null);
      }, timeoutMs);
    });
  }

  private normalizeRecord(r: any): CachedRecording | null {
    const h = r.history;
    if (!h || !r.record_id) return null;
    const startMs = h.start_time instanceof Date ? h.start_time.getTime() : new Date(h.start_time).getTime();
    const endMs = h.end_time instanceof Date ? h.end_time.getTime() : new Date(h.end_time).getTime();
    if (!Number.isFinite(startMs)) return null;
    const detectionTypes: number[] = Array.isArray(r.picture)
      ? r.picture.map((p: any) => Number(p?.detection_type)).filter((n: number) => Number.isFinite(n))
      : [];
    const existing = this.cache.recordings[String(r.record_id)];
    const metadataEvidence = evidenceFromCameraMetadata(detectionTypes, Number(h.trigger_type ?? 0));
    const personEvidence = choosePersonEvidence(
      existing ? this.evidenceFor(existing) : unknownPersonEvidence(),
      metadataEvidence,
    );
    return {
      record_id: r.record_id,
      start_time: new Date(startMs).toISOString(),
      end_time: Number.isFinite(endMs) ? new Date(endMs).toISOString() : new Date(startMs).toISOString(),
      duration_seconds: Number.isFinite(endMs) ? Math.max(0, Math.round((endMs - startMs) / 1000)) : 0,
      storage_path: h.storage_path ?? "",
      thumb_path: h.thumb_path ?? "",
      trigger_type: h.trigger_type ?? 0,
      frame_num: h.frame_num ?? 0,
      video_type: h.video_type ?? 0,
      detection_types: detectionTypes.length ? detectionTypes : (existing?.detection_types ?? []),
      has_person: personEvidence.status === "human",
      person_status: personEvidence.status,
      person_source: personEvidence.source,
      person_confidence: personEvidence.confidence,
      person_checked_at: personEvidence.checked_at,
      person_model: personEvidence.model,
      day: ymd(new Date(startMs)),
      thumb_cached: existing?.thumb_cached ?? false,
      downloaded_path: existing?.downloaded_path ?? null,
      camera_available: true,
      camera_deleted_at: null,
      starred: existing?.starred === true,
      starred_at: existing?.starred_at ?? null,
    };
  }

  private reconcileCompletedDay(day: string, seenRecordIds: Set<number>): void {
    const removedAt = new Date().toISOString();
    for (const [key, record] of Object.entries(this.cache.recordings)) {
      if (record.day !== day || record.camera_available === false || seenRecordIds.has(record.record_id)) continue;
      if (record.downloaded_path) {
        record.camera_available = false;
        record.camera_deleted_at = removedAt;
      } else {
        delete this.cache.recordings[key];
      }
    }
  }

  private async reconcilePendingDeletion(day: string, seenRecordIds: Set<number>): Promise<void> {
    if (!this.allowDeletion) return;
    const pending = this.cache.pending_delete;
    if (!pending || pending.day !== day) return;
    const absentIds = pending.record_ids.filter((id) => !seenRecordIds.has(id));
    await this.markCameraRecordsDeleted(absentIds);
    delete this.cache.pending_delete;
    try {
      await this.saveCache();
    } catch (error) {
      this.cache.pending_delete = pending;
      throw error;
    }
    const remaining = pending.record_ids.length - absentIds.length;
    this.deleteDayState = {
      running: false, phase: remaining ? "partial" : "done", day, confirmation:pending.confirmation,
      total: pending.record_ids.length, processed: pending.record_ids.length,
      deleted: absentIds.length, failed: 0, remaining, started_at: pending.started_at, error: null,
      message: remaining === pending.record_ids.length
        ? `Nothing deleted. Checked the SD card: all ${remaining} selected recordings are still there. No local copies were removed.`
        : `Checked the SD card: ${absentIds.length} of ${pending.record_ids.length} selected recordings are gone. ${remaining} remain. Matching approved local copies were removed; starred copies were kept.`,
    };
    if (pending.selection && !this.selectionJob) this.reportInterruptedSelection(pending.selection);
    bus.publish("delete_day.state_changed", this.getDeleteDayState());
  }

  /**
   * Sync recordings for the last `daysBack` days (default 3), day by day, newest first.
   * Cache-aware: days already marked complete are skipped unless `force`.
   */
  async syncRecordings(opts: { daysBack?: number; force?: boolean; day?: string } = {}): Promise<SyncProgress> {
    return this.scanRecordings(opts);
  }

  private async scanRecordings(opts: { daysBack?: number; force?: boolean; day?: string }, inspect?: (ids: Set<number>) => void, reuseWarmIndex = false): Promise<SyncProgress> {
    if (opts.day !== undefined && !isValidDayKey(opts.day)) throw new Error("Invalid camera day");
    const daysBack = opts.day ? 1 : Math.max(1, Math.min(30, opts.daysBack ?? 3));
    if (this.syncState.running) return this.getSyncState();
    if (this.isLiveActive()) {
      return {
        running: false, phase: "blocked",
        message: "Stop live view before syncing recordings; the C220 has one P2P camera channel.",
        day: null, days_done: 0, days_total: daysBack, new_recordings: 0, started_at: null,
      };
    }
    if (this.isDeleteDayRunning() && !inspect) {
      return {
        running: false, phase: "blocked",
        message: "Wait for the camera deletion to finish before syncing recordings.",
        day: null, days_done: 0, days_total: daysBack, new_recordings: 0, started_at: null,
      };
    }
    const controller = new AbortController();
    const signal = controller.signal;
    this.syncAbortController = controller;
    this.syncState = {
      running: true, phase: "starting", message: "Starting sync...", day: null,
      days_done: 0, days_total: daysBack, new_recordings: 0, started_at: new Date().toISOString(),
    };
    bus.publish("sync.state_changed", { status: "started", ...this.syncState });
    this.writeSyncDiagnostic(`sync start days_back=${daysBack} force=${opts.force === true}`);

    try {
      await this.ensureConnected(signal, false);
      throwIfAborted(signal);
      await this.loadCache();

      const dayDates = opts.day ? [new Date(opts.day + "T00:00:00")] : Array.from({ length: daysBack }, (_, i) => {
        const dayDate = new Date();
        dayDate.setHours(0, 0, 0, 0);
        dayDate.setDate(dayDate.getDate() - i);
        return dayDate;
      });
      const pendingDay = this.cache.pending_delete?.day;
      if (!opts.day && pendingDay && !dayDates.some((date) => ymd(date) === pendingDay)) {
        dayDates.unshift(new Date(`${pendingDay}T00:00:00`));
      }
      this.syncState.days_total = dayDates.length;
      let verifiedIndex = !!inspect && reuseWarmIndex && this.warmupDone && !!this.targetStation?.isConnected?.(), requireVerifiedRead = false;
      for (let dayIndex = 0; dayIndex < dayDates.length; dayIndex++) {
        const dayDate = dayDates[dayIndex];
        throwIfAborted(signal);
        const dayKey = ymd(dayDate);
        const isToday = dayKey === ymd(new Date());
        const dayMeta = this.cache.days[dayKey];
        if (!opts.force && !isToday && dayMeta?.complete && dayKey !== pendingDay) {
          this.syncState.days_done++;
          continue;
        }

        this.syncState.phase = "querying";
        this.syncState.day = dayKey;
        this.syncState.message = `Checking recordings for ${dayKey}…`;
        bus.publish("sync.progress", { ...this.syncState });
        if (!inspect) {
          this.cache.days[dayKey] = { synced_at: new Date().toISOString(), complete: false };
          await this.saveCache();
        }

        let cursor = "0";
        let pages = 0;
        let loadedForDay = 0;
        let reachedEnd = false;
        const seenRecordIds = new Set<number>();
        const seenCursors = new Set<string>();
        let usingDirect = false;
        while (pages < 100) {
          throwIfAborted(signal);
          if (seenCursors.has(cursor)) {
            throw new Error(`Camera repeated pagination cursor ${cursor}; ${dayKey} was not marked complete.`);
          }
          seenCursors.add(cursor);
          pages++;
          this.syncState.message = `${dayKey}: fetching page ${pages} (${loadedForDay} recording${loadedForDay === 1 ? "" : "s"} loaded from this day)…`;
          bus.publish("sync.progress", { ...this.syncState });
          const records = await this.cameraMutex.run("queryDay", async () => {
            try {
              if (pages === 1 && !verifiedIndex && !requireVerifiedRead && !opts.force && !pendingDay && this.targetStation?.isConnected?.()) {
                const first = await this.queryDayOnce(dayDate, "history_record_info", cursor, 20, 1, 8_000, signal);
                if (first?.length) { usingDirect = true; return first; }
              }
              if (!usingDirect && !verifiedIndex) {
                this.reportSyncProgress(signal, "database_warmup", "Checking the camera’s recording index…");
                await this.warmupRecordingDatabase(signal);
                verifiedIndex = true;
                this.syncState.phase = "querying";
              }
              return await this.queryDay(dayDate, "history_record_info", cursor, 20, signal);
            } catch (error) {
              if (isOperationCanceled(error)) this.invalidateConnection();
              throw error;
            }
          }, signal);
          throwIfAborted(signal);
          if (records.length === 0) {
            reachedEnd = true;
            break;
          }
          // Cursor protocol (from PCAP): next page passes the OLDEST record's
          // start_time as compact "YYYYMMDDHHmmss"; empty payload = done.
          let oldestMs = Number.POSITIVE_INFINITY;
          for (const raw of records) {
            const rec = this.normalizeRecord(raw);
            if (!rec || rec.day !== dayKey || !Number.isSafeInteger(rec.record_id) || rec.record_id <= 0) {
              throw new Error(`Camera returned an invalid or wrong-day recording for ${dayKey}; no deletion reconciliation was performed.`);
            }
            const key = String(rec.record_id);
            seenRecordIds.add(rec.record_id);
            if (!inspect) {
              if (!this.cache.recordings[key]) this.syncState.new_recordings++;
              this.cache.recordings[key] = rec;
            }
            const ms = new Date(rec.start_time).getTime();
            if (ms < oldestMs) oldestMs = ms;
          }
          loadedForDay += records.length;
          if (usingDirect) this.warmupDone = true;
          if (!inspect) {
            this.reconcilePersonEvents();
            await this.saveCache();
          }
          throwIfAborted(signal);
          if (!inspect) bus.publish("recording.updated", { day: dayKey, page: pages });
          this.syncState.message = `${dayKey}: ${loadedForDay} recording${loadedForDay === 1 ? "" : "s"} loaded across ${pages} page${pages === 1 ? "" : "s"}; ${this.syncState.new_recordings} new.`;
          bus.publish("sync.progress", { ...this.syncState });
          if (records.length < 20) {
            reachedEnd = true;
            break;
          }
          if (!Number.isFinite(oldestMs)) {
            throw new Error(`Camera returned recordings without usable timestamps for ${dayKey}; the day was not marked complete.`);
          }
          const nextCursor = nextRecordingCursor(records, cursor);
          if (!nextCursor) {
            throw new Error(`Camera returned a full page but no advancing pagination cursor for ${dayKey}; the day was not marked complete.`);
          }
          cursor = nextCursor;
        }

        if (!reachedEnd) {
          throw new Error(`${dayKey} exceeded the 2,000-record safety limit; the day was not marked complete.`);
        }

        throwIfAborted(signal);
        if (usingDirect && Object.values(this.cache.recordings).some(r =>
          r.day === dayKey && r.camera_available !== false && !seenRecordIds.has(r.record_id))) {
          // A fast read may add clips, but cannot retire an absent clip without a verified reread.
          requireVerifiedRead = true;
          dayIndex--;
          continue;
        }
        if (inspect) inspect(seenRecordIds);
        else {
          await this.reconcilePendingDeletion(dayKey, seenRecordIds);
          this.reconcileCompletedDay(dayKey, seenRecordIds);
          this.cache.days[dayKey] = { synced_at: new Date().toISOString(), complete: true };
          await this.saveCache();
        }
        this.syncState.days_done++;
        bus.publish("sync.progress", { ...this.syncState });
      }

      this.syncState.phase = "done";
      this.syncState.message = `Sync complete. ${this.syncState.new_recordings} new recordings.`;
      this.writeSyncDiagnostic(`sync done days_done=${this.syncState.days_done}/${this.syncState.days_total} new_recordings=${this.syncState.new_recordings}`);
      return this.getSyncState();
    } catch (e) {
      if (isOperationCanceled(e)) {
        this.syncState.phase = "canceled";
        this.syncState.message = `Sync stopped. ${this.syncState.new_recordings} new recordings cached; the current day will resume next time.`;
      } else {
        this.syncState.phase = "error";
        this.syncState.message = e instanceof Error ? e.message : String(e);
      }
      this.writeSyncDiagnostic(`sync terminal phase=${this.syncState.phase} message=${this.syncState.message}`);
      return this.getSyncState();
    } finally {
      this.syncState.running = false;
      if (this.syncAbortController === controller) this.syncAbortController = null;
      bus.publish("sync.state_changed", { status: this.syncState.phase, ...this.syncState });
    }
  }

  // ── delete a camera day ──
  async getDeleteDayPreview(day: string, selected?: Set<number>): Promise<DeleteDayPreview> {
    if (!isValidDayKey(day)) throw new Error("Day must be a real date in YYYY-MM-DD format");
    await this.loadCache();
    return this.deletePreviewFromCache(day, selected);
  }

  private deletePreviewFromCache(day: string, selected?: Set<number>): DeleteDayPreview {
    const pushIds = this.cameraHumanPushIds();
    const scope = Object.values(this.cache.recordings).filter(r => r.day === day && (!selected || selected.has(r.record_id)));
    if (selected && scope.length !== selected.size) throw new Error("The selection changed or includes another day. Review the selected clips again.");
    const cameraRecords = scope.filter(r => r.camera_available !== false)
      .map(r => ({ ...r, cameraHuman: isCameraPersonTag(r.detection_types ?? [], Number(r.trigger_type)) || pushIds.has(r.record_id) }));
    const records = cameraRecords.filter((record) => !record.starred);
    const dayMeta = this.cache.days[day];
    return {
      day,
      camera_humans: records.filter(r => r.cameraHuman).length,
      app_only_kept: scope.filter(r => r.camera_available === false && r.downloaded_path).length,
      count: records.length,
      locally_saved: records.filter((record) => Boolean(record.downloaded_path)).length,
      starred_preserved: cameraRecords.length - records.length,
      cache_complete: dayMeta?.complete === true,
      synced_at: dayMeta?.synced_at ?? null,
      confirmation: deleteDayConfirmation(day, cameraRecords, dayMeta?.synced_at ?? null, selected),
    };
  }

  async startDeleteDay(day: string, confirmation: string, downloadsBusy?: () => boolean, selected?: Set<number>): Promise<DeleteDayProgress> {
    if (!isValidDayKey(day)) throw new Error("Day must be a real date in YYYY-MM-DD format");
    await this.loadCache();
    this.assertDeleteAvailable(downloadsBusy);
    const run = await this.prepareDeleteDay(day,confirmation,selected);
    void run();
    return this.getDeleteDayState();
  }

  private assertDeleteAvailable(downloadsBusy?: () => boolean): void {
    if (!this.allowDeletion) throw new Error("Deletion disabled. Set EUFYMEA_ALLOW_DELETE=1 in .env and restart to enable it.");
    if (downloadsBusy?.()) throw new Error("Finish or stop fetches before deleting recordings");
    if (this.savingStar) throw new Error("Wait for the protection change to finish, then refresh the review.");
    if (this.isDeleteDayRunning()) throw new Error("A recording deletion is already running");
    if (this.syncState.running) throw new Error("Stop the recording sync before deleting a day");
    if (this.isLiveActive()) throw new Error("Stop live view before deleting recordings from the camera");
  }

  private selectionReview(ids:Set<number>) {
    const grouped = new Map<string,Set<number>>();
    for (const id of ids) {
      const day = this.cache.recordings[String(id)]?.day;
      if (!day || !isValidDayKey(day)) throw new Error("A selected recording is no longer available. Review the selection again.");
      if (!grouped.has(day)) grouped.set(day,new Set());
      grouped.get(day)!.add(id);
    }
    if (!grouped.size) throw new Error("No recordings selected");
    const groups = [...grouped.keys()].sort().map(day => {
      const selected=grouped.get(day)!;
      return {day,selected,preview:this.deletePreviewFromCache(day,selected)};
    });
    const confirmation=createHash("sha256").update(JSON.stringify(groups.map(g=>g.preview.confirmation))).digest("hex");
    const sum=(field:"count"|"locally_saved"|"app_only_kept"|"camera_humans"|"starred_preserved")=>groups.reduce((n,g)=>n+g.preview[field],0);
    const preview={confirmation,days:groups.map(g=>({day:g.day,count:g.preview.count,complete:g.preview.cache_complete})),
      count:sum("count"), locally_saved:sum("locally_saved"),app_only_kept:sum("app_only_kept"),
      camera_humans:sum("camera_humans"),starred_preserved:sum("starred_preserved"),
      cache_complete:groups.every(g=>!g.preview.count||g.preview.cache_complete)};
    return {preview,groups};
  }

  async getSelectionPreview(ids:Set<number>) {
    await this.loadCache();
    return this.selectionReview(ids).preview;
  }

  async startDeleteSelection(ids:Set<number>,confirmation:string,downloadsBusy?:()=>boolean):Promise<DeleteDayProgress> {
    await this.loadCache();
    this.assertDeleteAvailable(downloadsBusy);
    const review=this.selectionReview(ids), p=review.preview, groups=review.groups.filter(g=>g.preview.count);
    if (p.confirmation!==confirmation) throw new Error("Selection or protection changed. Review it again.");
    if (!p.cache_complete || !groups.length) throw new Error("Nothing deletable or a selected date needs a complete sync.");
    const job:SelectionProgress={total:p.count,completed:0,confirmation,started_at:new Date().toISOString(),
      days:groups.length,index:1,day:groups[0].day,token:groups[0].preview.confirmation};
    this.selectionJob=job;
    let first:()=>Promise<void>;
    try { first=await this.prepareDeleteDay(job.day,job.token,groups[0].selected); }
    catch(error) { this.selectionJob=undefined; bus.publish("delete_day.state_changed",this.getDeleteDayState()); throw error; }
    const execute=async () => {
      let problem:string|null=null;
      let verified=0;
      try {
        for (const [i,g] of groups.entries()) {
          job.index=i+1; job.day=g.day; job.token=g.preview.confirmation;
          const run=i===0 ? first : await this.prepareDeleteDay(g.day,job.token,g.selected);
          await run();
          verified+=this.deleteDayState.deleted;
          if (this.deleteDayState.phase!=="done") {problem=this.deleteDayState.message;break;}
          job.completed=verified;
        }
      } catch(error) {problem=error instanceof Error?error.message:String(error);}
      finally {
        this.selectionJob=undefined;
        this.deleteDayState={...this.deleteDayState,running:false,day:job.day,started_at:job.started_at,confirmation,
          phase:problem ? (verified?"partial":"error") : "done",error:problem,total:job.total,deleted:verified,
          remaining:job.total-verified,processed:verified,
          message:problem ? `Stopped at ${job.day}. ${verified} of ${job.total} verified deleted. Later dates were not started. ${problem}`
            : `Verified on the SD card: ${verified} selected recordings deleted across ${groups.length} date${groups.length===1?"":"s"}.`};
        bus.publish("delete_day.state_changed",this.getDeleteDayState());
      }
    };
    void execute();
    return this.getDeleteDayState();
  }

  private async prepareDeleteDay(day:string, confirmation:string, selected?:Set<number>):Promise<()=>Promise<void>> {
    const preview = this.deletePreviewFromCache(day, selected);
    if (this.cache.pending_delete) throw new Error(`Run Sync to reconcile the interrupted deletion for ${this.cache.pending_delete.day} before deleting again`);
    if (!preview.cache_complete) {
      throw new Error(`Sync ${day} completely before deleting it; the app will not delete a partial list`);
    }
    if (preview.count === 0) {
      throw new Error(preview.starred_preserved > 0
        ? `Every cached camera recording for ${day} is starred; nothing will be deleted`
        : `No camera recordings are cached for ${day}`);
    }
    if (confirmation !== preview.confirmation) {
      throw new Error("The day or its protected recordings changed. Close this dialog and review Delete day again.");
    }

    this.deleteDayState = {
      running: true,
      phase: "connecting",
      message: `Connecting to delete ${preview.count} unstarred recording${preview.count === 1 ? "" : "s"} from ${day}…`,
      confirmation,
      day,
      total: preview.count,
      processed: 0,
      deleted: 0,
      failed: 0,
      remaining: preview.count,
      started_at: new Date().toISOString(),
      error: null,
    };
    this.writeDeleteDiagnostic(
      `delete accepted day=${day} total=${preview.count} local_files=${preview.locally_saved} starred_preserved=${preview.starred_preserved}`,
    );
    bus.publish("delete_day.state_changed", this.getDeleteDayState());
    const confirmedIds = Object.values(this.cache.recordings)
      .filter((record) => record.day === day && record.camera_available !== false && !record.starred && (!selected || selected.has(record.record_id)))
      .map((record) => record.record_id).sort((a, b) => a - b);
    this.cache.pending_delete = { day, record_ids: confirmedIds, confirmation, started_at: this.deleteDayState.started_at!,
      selection:this.selectionJob ? {...this.selectionJob} : undefined,
      approved_files: Object.fromEntries(confirmedIds.map(id => [id, this.cache.recordings[String(id)].downloaded_path ?? null])) };
    this.cache.days[day] = { synced_at: preview.synced_at!, complete: false };
    try {
      await this.saveCache();
    } catch (error) {
      delete this.cache.pending_delete;
      this.deleteDayState.running = false;
      this.deleteDayState.phase = "error";
      this.deleteDayState.error = error instanceof Error ? error.message : String(error);
      this.deleteDayState.message = `Could not save deletion recovery state; no camera command was sent. ${this.deleteDayState.error}`;
      bus.publish("delete_day.state_changed", this.getDeleteDayState());
      throw error;
    }
    return () => this.runDeleteDay(day, confirmedIds, selected);
  }

  private publishDeleteDayProgress(message: string): void {
    this.deleteDayState.message = message;
    bus.publish("delete_day.progress", this.getDeleteDayState());
  }

  private async deleteDatabaseRecordsOnce(
    recordIds: number[],
    timeoutMs = 30_000,
  ): Promise<{ returnCode: number; failedIds: number[] }> {
    const station = this.targetStation;
    const p2p = station?.p2pSession;
    const adminUserId = station?.rawStation?.member?.admin_user_id;
    if (!station || !p2p || !adminUserId) throw new Error("Camera database session is unavailable");
    this.applyP2PSettings();

    const transaction = Date.now();
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        try { station.off("database delete", onDelete); } catch { /* noop */ }
        this.onDeleteReceipt = undefined;
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onDelete = (_station: unknown, returnCode: number, rawFailedIds: unknown) => {
        if (settled) return;
        const failedIds = normalizeFailedDeleteIds(rawFailedIds);
        if (failedIds === null) {
          fail(new Error("Camera returned a malformed database-delete result; no success was assumed"));
          return;
        }
        const requested = new Set(recordIds);
        if (failedIds.some((id) => !requested.has(id))) {
          fail(new Error("Camera reported an unknown failed recording ID; no success was assumed"));
          return;
        }
        settled = true;
        cleanup();
        resolve({ returnCode: Number(returnCode), failedIds });
      };

      station.on("database delete", onDelete);
      this.onDeleteReceipt = tx => {
        if (tx === String(transaction)) fail(new Error("Camera returned a receipt without deletion confirmation"));
      };
      try {
        p2p.sendCommandWithStringPayload(
          {
            commandType: DATABASE_DELETE_OUTER_COMMAND,
            value: JSON.stringify(buildDatabaseDeletePayload(adminUserId, recordIds, transaction)),
            channel: 0,
          },
          { command: { name: "eufymea.deleteRecordings", value: recordIds } },
        );
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (settled) return;
      timer = setTimeout(
        () => fail(new Error("No delete confirmation from the camera within 30 seconds")),
        timeoutMs,
      );
    });
  }

  private async markCameraRecordsDeleted(recordIds: number[]): Promise<void> {
    const deletedAt = new Date().toISOString();
    const cleanupFailures: string[] = [];
    for (const recordId of recordIds) {
      const key = String(recordId);
      const record = this.cache.recordings[key];
      if (!record) continue;
      record.camera_available = false;
      record.camera_deleted_at = deletedAt;
      if (record.starred) continue;
      const approved = this.cache.pending_delete?.approved_files;
      if (record.downloaded_path && approved?.[key] !== record.downloaded_path) continue;
      try {
        const localFiles = [record.downloaded_path, this.thumbFile(recordId)].filter(
          (file): file is string => typeof file === "string" && file.length > 0,
        );
        await Promise.all(localFiles.map((file) => fsp.rm(file, { force: true })));
        delete this.cache.recordings[key];
      } catch (error) {
        cleanupFailures.push(`${recordId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await this.saveCache();
    if (cleanupFailures.length > 0) {
      throw new Error(`Camera deletion succeeded, but local cleanup failed for ${cleanupFailures.join("; ")}`);
    }
  }

  private async runDeleteDay(day: string, confirmedIds: number[], selected?: Set<number>): Promise<void> {
    try {
      this.writeDeleteDiagnostic(`connecting day=${day}`);
      await this.ensureConnected(undefined, false);
      this.writeDeleteDiagnostic(`connected day=${day}`);
      const records = Object.values(this.cache.recordings)
        .filter((record) => record.day === day && record.camera_available !== false && !record.starred && (!selected || selected.has(record.record_id)))
        .sort((a, b) => a.record_id - b.record_id);
      const ids = records.map((record) => record.record_id);
      if (ids.length !== confirmedIds.length || ids.some((id, index) => id !== confirmedIds[index])) {
        throw new Error("The cached day changed after confirmation; sync and confirm the deletion again");
      }

      let verified: Set<number> | undefined;
      let needsFinalCheck = true;
      for (const [index, id] of ids.entries()) {
        if (verified && !verified.has(id)) continue;
        this.deleteDayState.phase = "deleting";
        this.publishDeleteDayProgress(`Requesting deletion of recording ${index + 1} of ${ids.length}…`);
        this.writeDeleteDiagnostic(`single delete day=${day} index=${index + 1}/${ids.length}`);
        needsFinalCheck = true;
        let acknowledged = false;
        let rejected = false;
        try {
          const result = await this.cameraMutex.run("delete-day", () => this.deleteDatabaseRecordsOnce([id]));
          acknowledged = result.returnCode === 0 && result.failedIds.length === 0;
          rejected = !acknowledged;
        } catch (error) {
          this.writeDeleteDiagnostic(`no confirmation: ${error instanceof Error ? error.message : String(error)}`);
        }
        this.deleteDayState.processed = index + 1;
        // Check the first command before proceeding, any uncertain result, and the final outcome.
        if (!acknowledged || index === 0) {
          verified = await this.checkDeleteInventory(day, verified, id);
          needsFinalCheck = false;
          this.deleteDayState.deleted = ids.filter(target => !verified!.has(target)).length;
          this.deleteDayState.remaining = ids.length - this.deleteDayState.deleted;
          if (rejected || verified.has(id)) break;
        }
      }
      await this.reconcilePendingDeletion(day, needsFinalCheck || !verified ? await this.checkDeleteInventory(day) : verified);
    } catch (error) {
      this.cache.days[day] = { synced_at: new Date().toISOString(), complete: false };
      await this.saveCache().catch(() => { /* preserve the original error */ });
      this.deleteDayState.phase = this.deleteDayState.deleted > 0 ? "partial" : "error";
      this.deleteDayState.error = error instanceof Error ? error.message : String(error);
      this.deleteDayState.message = this.deleteDayState.deleted > 0
        ? `${this.deleteDayState.deleted} deleted, then stopped: ${this.deleteDayState.error}. Run Sync before retrying.`
        : `Deletion could not be confirmed: ${this.deleteDayState.error}. Run Sync before retrying.`;
    } finally {
      this.deleteDayState.running = false;
      this.writeDeleteDiagnostic(
        `delete terminal day=${day} phase=${this.deleteDayState.phase} deleted=${this.deleteDayState.deleted} failed=${this.deleteDayState.failed} remaining=${this.deleteDayState.remaining} message=${this.deleteDayState.message}`,
      );
      bus.publish("delete_day.state_changed", this.getDeleteDayState());
    }
  }

  private async checkDeleteInventory(day: string, previous?: Set<number>, target?: number): Promise<Set<number>> {
    this.deleteDayState.phase = "verifying";
    this.publishDeleteDayProgress("Checking which selected recordings are still on the SD card…");
    let seen: Set<number> | undefined;
    const read = async (reuseWarmIndex: boolean) => {
      seen = undefined;
      const scan = await this.scanRecordings({ day, force: true }, ids => { seen = ids; }, reuseWarmIndex);
      if (scan.phase !== "done" || !seen) throw new Error(`Could not verify the SD card: ${scan.message}`);
      return seen as Set<number>;
    };
    if (previous && previous.size > 1 && target !== undefined && previous.has(target)) {
      const current = await read(true);
      // Only trust the warm comparison if every other previously seen recording is still accounted for.
      if (!current.has(target) && [...previous].every(id => id === target || current.has(id))) return current;
    }
    return read(false);
  }

  private analysisCandidates(force: boolean): CachedRecording[] {
    return Object.values(this.cache.recordings).filter((record) => {
      if (record.person_source === "eufy_push" || record.person_source === "camera_metadata") return false;
      if (!force && record.person_status !== "unknown") return false;
      return fs.existsSync(this.thumbFile(record.record_id))
        || (record.camera_available !== false && Boolean(record.thumb_path));
    });
  }

  async startPersonAnalysis(force = false): Promise<ClassificationProgress> {
    await this.loadCache();
    if (this.classificationInFlight) {
      this.classificationRerunRequested = true;
      return this.getClassificationState();
    }

    const candidates = this.analysisCandidates(force);
    const humans = Object.values(this.cache.recordings).filter((record) => record.has_person).length;
    if (candidates.length === 0) {
      this.classificationState = {
        running: false,
        phase: "done",
        message: "All cached thumbnails have been checked for people.",
        done: 0,
        total: 0,
        humans,
        errors: 0,
        last_error: null,
        started_at: null,
      };
      return this.getClassificationState();
    }

    this.classificationState = {
      running: true,
      phase: "loading_model",
      message: "Loading the local person detector…",
      done: 0,
      total: candidates.length,
      humans,
      errors: 0,
      last_error: null,
      started_at: new Date().toISOString(),
    };
    bus.publish("classification.state_changed", this.getClassificationState());

    this.classificationInFlight = this.runPersonAnalysis(candidates)
      .catch(() => {
        this.classificationState.running = false;
        this.classificationState.phase = "error";
        this.classificationState.message = this.classificationState.last_error
          ? `Local person analysis failed: ${this.classificationState.last_error}`
          : "Local person analysis stopped unexpectedly. Unchecked clips remain excluded.";
        bus.publish("classification.state_changed", this.getClassificationState());
      })
      .finally(() => {
        this.classificationInFlight = null;
        const rerun = this.classificationRerunRequested;
        this.classificationRerunRequested = false;
        if (rerun) void this.startPersonAnalysis(false);
      });
    return this.getClassificationState();
  }

  private async runPersonAnalysis(candidates: CachedRecording[]): Promise<void> {
    let consecutiveErrors = 0;
    for (const record of candidates) {
      try {
        const thumbnailFile = this.thumbFile(record.record_id);
        if (!fs.existsSync(thumbnailFile)) {
          this.classificationState.phase = "fetching_thumbnail";
          this.classificationState.message = `Fetching thumbnail for human check: ${this.classificationState.done + 1}/${this.classificationState.total}`;
          bus.publish("classification.progress", this.getClassificationState());
          await this.ensureConnected();
          const jpeg = await this.cameraMutex.run(
            "person-thumbnail",
            () => this.downloadImageOnce(record.thumb_path),
          );
          if (!jpeg) throw new Error(`Camera did not provide thumbnail for recording ${record.record_id}`);
          await fsp.writeFile(thumbnailFile, jpeg);
          record.thumb_cached = true;
          await this.saveCache();
        }
        this.classificationState.phase = "analyzing";
        const evidence = await this.personDetector.classify(thumbnailFile);
        this.applyEvidence(record, choosePersonEvidence(this.evidenceFor(record), evidence));
        consecutiveErrors = 0;
      } catch (error) {
        this.classificationState.errors++;
        this.classificationState.last_error = error instanceof Error ? error.message : String(error);
        consecutiveErrors++;
      }
      this.classificationState.done++;
      this.classificationState.humans = Object.values(this.cache.recordings)
        .filter((item) => item.has_person).length;
      this.classificationState.message = `Checking thumbnails for people: ${this.classificationState.done}/${this.classificationState.total}`;
      if (this.classificationState.done % 5 === 0) await this.saveCache();
      bus.publish("classification.progress", this.getClassificationState());

      // A failed model load makes every subsequent call fail identically. Stop
      // early and leave the remaining records unknown so they can be retried.
      if (consecutiveErrors >= 3) break;
    }

    await this.saveCache();
    const incomplete = this.classificationState.done < this.classificationState.total;
    this.classificationState.running = false;
    this.classificationState.phase = incomplete ? "error" : "done";
    this.classificationState.message = incomplete
      ? `Local person detector could not continue: ${this.classificationState.last_error ?? "unknown error"}. The unchecked clips remain excluded from Humans only.`
      : `Human check complete: ${this.classificationState.humans} confirmed.`;
    bus.publish("classification.state_changed", this.getClassificationState());
  }

  /** Ordinary catalogue reads must not start camera or model work. */
  async listCachedRecordings(humanOnly = false, analyzeThumbnails = false) {
    await this.loadCache();
    if (analyzeThumbnails && !this.isLiveActive() && !this.syncState.running && !this.isDeleteDayRunning()
      && !this.classificationInFlight && this.classificationState.phase !== "error" && this.analysisCandidates(false).length > 0) {
      void this.startPersonAnalysis(false);
    }
    const exactPushIds = this.cameraHumanPushIds();
    let recs = Object.values(this.cache.recordings).map((record) => {
      const cameraTag = isCameraPersonTag(record.detection_types ?? [], Number(record.trigger_type)) || exactPushIds.has(record.record_id);
      const human_detection = cameraTag ? "camera" : record.has_person === true && record.person_source === "local_model" ? "laptop" : null;
      return { ...record, human_detection };
    });
    if (humanOnly) recs = recs.filter((r) => r.human_detection === "camera");
    recs.sort((a, b) => (a.start_time < b.start_time ? 1 : -1));
    return recs;
  }

  private cameraHumanPushIds() {
    return new Set(this.cache.person_events
      .filter(event => event.evidence?.source === "eufy_push" && event.evidence.status === "human"
        && event.matched_record_id !== null && recordIdFromPath(event.file_path) === event.matched_record_id)
      .map(event => event.matched_record_id));
  }

  async findSavedRecording(id: number): Promise<CachedRecording | null> {
    await this.loadCache();
    const record = this.cache.recordings[String(id)];
    return record?.downloaded_path ? { ...record } : null;
  }

  async setRecordingStar(recordId: number, starred: boolean): Promise<CachedRecording> {
    await this.loadCache();
    if (this.isDeleteDayRunning()) throw new Error("Wait for deletion to finish before changing protection");
    if (this.savingStar) throw new Error("Another protection change is being saved. Try again when it finishes.");
    if (this.syncState.running && this.cache.pending_delete) throw new Error("Wait for deletion recovery to finish before changing protection");
    const record = this.cache.recordings[String(recordId)];
    if (!record) throw new Error(`Recording ${recordId} is not in the cache`);
    const previous = {starred:record.starred, starred_at:record.starred_at};
    this.savingStar = true;
    try {
      record.starred = starred;
      record.starred_at = starred ? (record.starred_at ?? new Date().toISOString()) : null;
      await this.saveCache();
    } catch (error) {
      Object.assign(record, previous);
      throw error;
    } finally { this.savingStar = false; }
    bus.publish("recording.updated", { record_id: recordId, starred });
    return { ...record };
  }

  getCacheStats(): {
    recordings: number;
    days: number;
    thumbnails: number;
    humans: number;
    checked_non_human: number;
    unchecked: number;
    updated_at: string | null;
    last_complete_day_sync: string | null;
  } {
    const records = Object.values(this.cache.recordings);
    return {
      recordings: records.length,
      days: Object.keys(this.cache.days).length,
      thumbnails: records.filter((record) => record.thumb_cached).length,
      humans: records.filter((record) => record.person_status === "human").length,
      checked_non_human: records.filter((record) => record.person_status === "not_human").length,
      unchecked: records.filter((record) => record.person_status === "unknown").length,
      updated_at: this.cache.updated_at,
      last_complete_day_sync: Object.values(this.cache.days).filter(d => d.complete).map(d => d.synced_at).sort().at(-1) ?? null,
    };
  }

  // ── thumbnails ──
  private thumbWaiters = 0;

  async getRecordingThumbnail(recordId: number, downloadBusy: () => boolean = () => false): Promise<{ file: string } | "busy" | null> {
    await this.loadCache();
    const rec = this.cache.recordings[String(recordId)];
    const file = this.thumbFile(recordId);
    if (fs.existsSync(file)) return { file };
    if (!rec?.thumb_path || rec.camera_available === false) return null;
    const busy = () => downloadBusy() || this.isLiveActive() || this.syncState.running || this.isDeleteDayRunning();
    if (busy()) return "busy";

    // Cap camera-bound fetches: each takes 60-150s; a page of uncached thumbs
    // must not build an hours-long queue. The client just shows a placeholder.
    if (this.thumbWaiters >= 3) return "busy";
    this.thumbWaiters++;
    try {
      await this.ensureConnected();
      if (busy()) return "busy";
      const jpeg = await this.cameraMutex.run("thumb", () => this.downloadImageOnce(rec.thumb_path));
      if (!jpeg) return null;
      await fsp.writeFile(file, jpeg);
      rec.thumb_cached = true;
      await this.saveCache();
      return { file };
    } finally {
      this.thumbWaiters--;
    }
  }

  private downloadImageOnce(thumbPath: string): Promise<Buffer | null> {
    const station = this.targetStation;
    return new Promise((resolve) => {
      let settled = false;
      const done = (buf: Buffer | null) => {
        if (settled) return; settled = true;
        try { station.off("image download", onImg); } catch { /* noop */ }
        resolve(buf);
      };
      // Accept any image event: requests are serialized by the camera mutex,
      // so the next image to arrive is ours.
      const onImg = (_st: any, _file: string, image: Buffer) => {
        if (Buffer.isBuffer(image) && image.length > 0) done(image);
      };
      station.on("image download", onImg);
      try { station.downloadImage(thumbPath); } catch { done(null); }
      setTimeout(() => done(null), 150_000);
    });
  }

  async getLatestThumbnail(): Promise<{ jpeg: Buffer; path: string; eventCount: number } | null> {
    await this.ensureConnected();
    const station = this.targetStation;
    if (!station) return null;
    return this.cameraMutex.run("latest-thumb", () => new Promise((resolve) => {
      let settled = false;
      const done = (r: { jpeg: Buffer; path: string; eventCount: number } | null) => {
        if (settled) return; settled = true;
        try { station.off("image download", onImg); } catch { /* noop */ }
        try { station.off("database query latest", onLatest); } catch { /* noop */ }
        resolve(r);
      };
      let latestPath: string | null = null;
      let eventCount = 0;
      const onLatest = (_st: any, _ret: number, data: any[]) => {
        if (Array.isArray(data) && data.length > 0) {
          latestPath = data[0].crop_local_path ?? data[0].crop_cloud_path ?? null;
          eventCount = data[0].event_count ?? 0;
          if (!latestPath) done(null);
        }
      };
      const onImg = (_st: any, _file: string, image: Buffer) => {
        if (Buffer.isBuffer(image) && image.length > 0 && latestPath) {
          done({ jpeg: image, path: latestPath, eventCount });
        }
      };
      station.on("database query latest", onLatest);
      station.on("image download", onImg);
      try { station.databaseQueryLatestInfo(); } catch { done(null); }
      setTimeout(() => done(null), 210_000);
    }));
  }

  // ── video download ──
  private recordingPlaybackNotReadyError(): Error {
    return new Error("Stored recording download is unavailable for this camera. No file was created.");
  }

  private recordingPlaybackReady(): boolean {
    return true;
  }

  /**
   * Stored-media capture using the official C220 RECORD_VIEW contract. The
   * camera's cipher-id-0 keyframe prefixes are decrypted in applyP2PSettings;
   * the resulting MP4 still has to pass the full decode acceptance probe.
   */
  async downloadRecordingToPath(
    recordId: number,
    targetPath: string,
    onProgress?: (bytesDone: number, bytesTotal: number | null, phase?: DownloadPhase) => void,
    signal?: AbortSignal,
  ): Promise<{ bytes: number; file: string }> {
    throwIfAborted(signal);
    await this.loadCache();
    const rec = this.cache.recordings[String(recordId)];
    if (!rec?.storage_path) throw new Error(`Recording ${recordId} not in cache (run a sync first)`);
    if (rec.downloaded_path && path.resolve(rec.downloaded_path) === path.resolve(targetPath)
      && fs.existsSync(rec.downloaded_path)) {
      const saved = await fsp.stat(rec.downloaded_path);
      if (saved.isFile() && saved.size > 0) return { bytes: saved.size, file: rec.downloaded_path };
    }
    if (rec.camera_available === false) throw new Error(`Recording ${recordId} is no longer on the camera`);
    if (this.isDeleteDayRunning()) throw new Error("Wait for the camera deletion to finish before downloading recordings");
    // Keep the readiness guard explicit so a future camera-specific regression
    // can disable downloads before opening a P2P session.
    if (!this.recordingPlaybackReady()) throw this.recordingPlaybackNotReadyError();
    const destination = path.dirname(targetPath);
    await fsp.mkdir(destination, { recursive: true });
    if (fs.existsSync(targetPath)) throw new Error(`A file already exists at ${targetPath}; it was preserved. To fetch another copy, change the download folder and select the recording in the library.`);
    onProgress?.(0, null, "connecting");
    await this.ensureConnected(signal);
    throwIfAborted(signal);

    onProgress?.(0, null, "waiting");
    return this.cameraMutex.run("download", async () => {
      throwIfAborted(signal);
      const station = this.targetStation;
      const p2p = station.p2pSession;
      const adminUserId = station.rawStation?.member?.admin_user_id;
      this.applyP2PSettings();

      const scratch = await fsp.mkdtemp(path.join(destination, ".eufymea-fetch-"));
      const rawVideo = path.join(scratch, "video.partial");
      const rawAudio = path.join(scratch, "audio.partial");
      const candidate = path.join(scratch, "candidate.mp4");
      const vidWs = fs.createWriteStream(rawVideo);
      const audWs = fs.createWriteStream(rawAudio);

      let videoBytes = 0;
      let metadata: any = null;
      let failureReason = "";
      let captureFilesClosed = false;
      const requestStartedAt = Date.now();
      this.recordingMediaDiagnosticCounts = { video: 0, audio: 0 };
      this.recordingMediaExpectedChannel = 101;
      this.recordingMediaIgnoredLiveFrames = 0;
      this.recordingMediaKeyRejected = false;
      this.recordingMediaAesKey = null;
      this.recordingMediaDiagnosticsActive = true;
      this.writeLiveDiagnostic(`Recording ${recordId} media capture started; ${this.p2pQueueSummary()}`);
      const closeCaptureFiles = async () => {
        if (captureFilesClosed) return;
        captureFilesClosed = true;
        await Promise.all([
          new Promise<void>((resolve) => vidWs.end(() => resolve())),
          new Promise<void>((resolve) => audWs.end(() => resolve())),
        ]);
      };

      try {
        const captured = await new Promise<boolean>((resolve) => {
        let settled = false;
        let attached = false;
        let idleTimer: NodeJS.Timeout | null = null;
        let startTimer: NodeJS.Timeout | null = null;
        let hardTimer: NodeJS.Timeout | null = null;
        let fallbackPoll: NodeJS.Timeout | null = null;
        let attachedVideoStream: any = null;
        let attachedAudioStream: any = null;
        let onVideoData: ((chunk: Buffer) => void) | null = null;
        let onAudioData: ((chunk: Buffer) => void) | null = null;
        const finish = (ok: boolean, reason = "") => {
          if (settled) return; settled = true;
          if (idleTimer) clearTimeout(idleTimer);
          if (startTimer) clearTimeout(startTimer);
          if (hardTimer) clearTimeout(hardTimer);
          if (reason) failureReason = reason;
          try { p2p.off("livestream started", onStart); } catch { /* noop */ }
          try { p2p.off("livestream stopped", onFinish); } catch { /* noop */ }
          try { p2p.off("livestream error", onError); } catch { /* noop */ }
          try { station.off("command result", onCommandResult); } catch { /* noop */ }
          if (attachedVideoStream && onVideoData) attachedVideoStream.off?.("data", onVideoData);
          if (attachedAudioStream && onAudioData) attachedAudioStream.off?.("data", onAudioData);
          signal?.removeEventListener("abort", onAbort);
          if (fallbackPoll) clearInterval(fallbackPoll);
          resolve(ok);
        };
        const onAbort = () => {
          try { p2p.endStream?.(RECORD_VIEW_STREAM_TYPE, true); } catch { /* stream may not have started */ }
          finish(false, "Download canceled");
        };
        const bumpIdle = () => {
          if (videoBytes === 0) return;
          if (startTimer) { clearTimeout(startTimer); startTimer = null; }
          // Finish when recording data stops flowing; the camera does not always
          // send an explicit stream-finished event for RECORD_VIEW.
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => finish(videoBytes > 0), 30_000);
        };
        const attach = (videoStream: any, audioStream: any) => {
          if (attached) return; attached = true;
          attachedVideoStream = videoStream;
          attachedAudioStream = audioStream;
          onVideoData = (c: Buffer) => {
            if (!Buffer.isBuffer(c) || c.length === 0) return;
            videoBytes += c.length;
            vidWs.write(c);
            onProgress?.(videoBytes, null);
            bumpIdle();
          };
          onAudioData = (c: Buffer) => { audWs.write(c); bumpIdle(); };
          videoStream?.on("data", onVideoData);
          audioStream?.on("data", onAudioData);
          videoStream?.on("end", () => finish(videoBytes > 0));
          videoStream?.on("error", (error: Error) => finish(false, `Recording stream failed: ${error.message}`));
        };
        const onStart = (channel: number, meta: any, videoStream: any, audioStream: any) => {
          if (channel !== this.targetDevice?.getChannel?.()) return;
          metadata = meta;
          attach(videoStream, audioStream);
        };
        const onFinish = (channel: number) => {
          // Stored-recording frames can be returned on broadcast channel 255 even
          // though RECORD_VIEW was sent to device channel 0. The camera mutex
          // guarantees this is the only active media stream.
          finish(
            videoBytes > 0,
            videoBytes > 0 ? "" : `Camera ended recording stream channel ${channel} before sending video data.`,
          );
        };
        const onError = (channel: number, error: Error) => {
          finish(false, `Camera recording stream error on channel ${channel}: ${error?.message ?? String(error)}`);
        };
        const onCommandResult = (_station: any, result: any) => {
          if (Number(result?.command_type) !== RECORD_VIEW_COMMAND) return;
          const returnCode = Number(result?.return_code);
          this.writeLiveDiagnostic(`Recording RECORD_VIEW ACK return_code=${returnCode}`);
          if (returnCode !== 0) finish(false, `Camera rejected RECORD_VIEW (code ${result.return_code}).`);
        };
        p2p.on("livestream started", onStart);
        p2p.on("livestream stopped", onFinish);
        p2p.on("livestream error", onError);
        station.on("command result", onCommandResult);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        vidWs.on("error", (error) => finish(false, `Could not write recording video: ${error.message}`));
        audWs.on("error", (error) => finish(false, `Could not write recording audio: ${error.message}`));
        // Fallback for a missed event: RECORD_VIEW is carried on VIDEO (type 1).
        fallbackPoll = setInterval(() => {
          if (this.recordingMediaKeyRejected) {
            finish(false, "The C220 channel-101 media key could not decode this stored clip.");
            return;
          }
          const ms = p2p.currentMessageState?.[RECORD_VIEW_STREAM_TYPE];
          if (ms?.invalidStream) {
            finish(false, "Camera sent an encrypted recording stream that this P2P session could not decrypt.");
            return;
          }
          if (!attached && ms?.p2pStreaming && ms?.p2pStreamNotStarted === false && ms?.videoStream) {
            metadata = ms.p2pStreamMetadata;
            attach(ms.videoStream, ms.audioStream);
          }
        }, 2000);

        onProgress?.(0, null, "requesting");
        try {
          p2p.sendCommandWithString(
            buildRecordViewCommand(rec.storage_path, adminUserId),
            { command: { name: "eufymea.recordView" } },
          );
        } catch (error) {
          finish(false, `Could not request recording playback: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!settled) {
          startTimer = setTimeout(() => finish(
            false,
            "Camera did not start the recording stream within 3 minutes 30 seconds.",
          ), 210_000);
          const hardTimeoutMs = Math.max(480_000, Math.min(1_800_000, (rec.duration_seconds + 240) * 1000));
          hardTimer = setTimeout(() => finish(
            videoBytes > 0,
            videoBytes > 0 ? "" : `Camera sent no recording data within ${Math.round(hardTimeoutMs / 60_000)} minutes.`,
          ), hardTimeoutMs);
        }
        });
        throwIfAborted(signal);

        try {
          const videoState = p2p.currentMessageState?.[RECORD_VIEW_STREAM_TYPE];
          if (videoState?.p2pStreaming) p2p.endStream?.(RECORD_VIEW_STREAM_TYPE, true);
        } catch { /* stream already ended */ }

        await closeCaptureFiles();
        throwIfAborted(signal);

        if (!captured || videoBytes === 0) {
          const elapsedSeconds = Math.max(1, Math.round((Date.now() - requestStartedAt) / 1000));
          throw new Error(failureReason || `Camera did not stream video data after ${elapsedSeconds} seconds.`);
        }

        // A download is only successful after FFmpeg creates and fully decodes a
        // complete MP4. Raw elementary streams are internal capture files, never
        // user-facing fallbacks.
        const codec = metadata?.videoCodec === 1 ? "h265" : "h264"; // VideoCodec enum: 0=H264,1=H265
        onProgress?.(videoBytes, videoBytes, "converting");
        const muxResult = await this.tryMux(rawVideo, rawAudio, candidate, codec, metadata?.videoFPS ?? 15, signal);
        if (!muxResult) throw new Error("Camera stream could not be converted to MP4.");
        onProgress?.(videoBytes, videoBytes, "verifying");
        let validationError = await this.validateRecordingFile(candidate, rec.frame_num, rec.duration_seconds, signal);
        if (validationError === RECORDING_TIMESTAMP_ERROR) {
          this.writeLiveDiagnostic("Rebuilding playback timestamps from the original recording frames");
          onProgress?.(videoBytes, videoBytes, "converting");
          const rebuilt = await this.tryMux(rawVideo, rawAudio, candidate, codec, metadata?.videoFPS ?? 15, signal, true);
          if (!rebuilt) throw new Error("Could not rebuild playback timestamps; the recording was not saved.");
          onProgress?.(videoBytes, videoBytes, "verifying");
          validationError = await this.validateRecordingFile(candidate, rec.frame_num, rec.duration_seconds, signal);
        }
        if (validationError) throw new Error(validationError);
        throwIfAborted(signal);
        // Another program may have created the destination during capture.
        await fsp.copyFile(candidate, targetPath, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
        rec.downloaded_path = targetPath;
        try { await this.saveCache(); } catch (error) {
          throw new Error(`Verified MP4 saved at ${targetPath}, but the library could not be updated: ${error instanceof Error ? error.message : String(error)}`);
        }
        return { bytes: videoBytes, file: targetPath };
      } finally {
        this.recordingMediaDiagnosticsActive = false;
        this.recordingMediaExpectedChannel = null;
        this.recordingMediaAesKey = null;
        this.writeLiveDiagnostic(
          `Recording ${recordId} media capture ended video_frames=${this.recordingMediaDiagnosticCounts.video} audio_frames=${this.recordingMediaDiagnosticCounts.audio} ignored_live_frames=${this.recordingMediaIgnoredLiveFrames} video_bytes=${videoBytes}`,
        );
        try { await closeCaptureFiles(); } catch { /* cleanup continues */ }
        await Promise.all([
          fsp.rm(rawVideo, { force: true }),
          fsp.rm(rawAudio, { force: true }),
          fsp.rm(candidate, { force: true }),
        ]);
        await fsp.rmdir(scratch);
      }
    }, signal);
  }

  private async ffmpegPath(): Promise<string | null> {
    try {
      const mod: any = await import("ffmpeg-static");
      const configured = (mod?.default ?? mod) || null;
      if (configured && fs.existsSync(configured)) return configured;
      // The shared Windows/WSL checkout contains ffmpeg.exe. ffmpeg-static
      // resolves the extension from the current Node platform, so WSL needs
      // this explicit fallback while the user's Windows server does not.
      if (configured && fs.existsSync(`${configured}.exe`)) return `${configured}.exe`;
      return null;
    } catch { return null; }
  }

  private async tryMux(
    videoFile: string,
    audioFile: string,
    outFile: string,
    codec: string,
    fps: number,
    signal?: AbortSignal,
    rebuildTimestamps = false,
  ): Promise<"with-audio" | "video-only" | null> {
    throwIfAborted(signal);
    const ffmpeg = await this.ffmpegPath();
    if (!ffmpeg) return null;
    const audioSize = fs.existsSync(audioFile) ? (await fsp.stat(audioFile)).size : 0;
    for (const withAudio of recordingMuxAudioAttempts(audioSize)) {
      throwIfAborted(signal);
      await fsp.rm(outFile, { force: true });
      throwIfAborted(signal);
      const args = buildRecordingMuxArguments(
        ffmpegFileArgument(ffmpeg, videoFile),
        ffmpegFileArgument(ffmpeg, audioFile),
        ffmpegFileArgument(ffmpeg, outFile),
        codec === "h265" ? "h265" : "h264",
        fps,
        withAudio,
        rebuildTimestamps,
      );
      const result = await new Promise<{ ok: boolean; stderr: string }>((resolve) => {
        const proc = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
        let settled = false;
        let stderr = "";
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve({ ok, stderr });
        };
        const onAbort = () => {
          try { proc.kill("SIGTERM"); } catch { /* already exited */ }
        };
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-16_384);
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        proc.on("close", (code) => finish(code === 0 && fs.existsSync(outFile)));
        proc.on("error", (error) => {
          stderr = `${stderr}\n${error.message}`.slice(-16_384);
        });
      });
      throwIfAborted(signal);
      if (result.ok && !(rebuildTimestamps && result.stderr.trim())) {
        if (!withAudio && audioSize > 1000) {
          this.writeLiveDiagnostic("Recording audio mux was rejected; retained a fully validated video-only MP4");
        }
        return withAudio ? "with-audio" : "video-only";
      }
      const detail = result.stderr.trim().split(/\r?\n/).slice(-8).join(" | ");
      this.writeLiveDiagnostic(
        `Recording FFmpeg ${withAudio ? "audio/video" : "video-only"} mux failed${detail ? `: ${detail}` : " without diagnostic output"}`,
      );
    }
    return null;
  }

  private async validateRecordingFile(
    file: string,
    expectedFrames: number,
    expectedDurationSeconds: number,
    signal?: AbortSignal,
  ): Promise<string | null> {
    throwIfAborted(signal);
    const handle = await fsp.open(file, "r");
    const header = Buffer.alloc(12);
    try {
      await handle.read(header, 0, header.length, 0);
    } finally {
      await handle.close();
    }

    const ffmpeg = await this.ffmpegPath();
    if (!ffmpeg) return "Downloaded video could not be checked because FFmpeg is unavailable.";
    throwIfAborted(signal);
    const probe = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve) => {
      const proc = spawn(
        ffmpeg,
        buildRecordingProbeArguments(ffmpegFileArgument(ffmpeg, file)),
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (result: { exitCode: number | null; stdout: string; stderr: string }) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => {
        try { proc.kill("SIGTERM"); } catch { /* already exited */ }
      };
      const append = (current: string, chunk: Buffer) => (current + chunk.toString("utf8")).slice(-131_072);
      proc.stdout.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
      proc.stderr.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
      signal?.addEventListener("abort", onAbort, { once: true });
      proc.on("close", (code) => finish({ exitCode: code, stdout, stderr }));
      proc.on("error", (error) => { stderr = `${stderr}\n${error.message}`; });
    });
    throwIfAborted(signal);
    const progress = parseRecordingProbeProgress(probe.stdout);
    if (probe.exitCode !== 0 || probe.stderr.trim()) {
      this.writeLiveDiagnostic(`Recording MP4 verification failed (FFmpeg ${probe.exitCode ?? "no exit code"}): ${probe.stderr.trim().slice(-1200) || "no decoder detail"}`);
    }
    return getRecordingValidationError({
      hasMp4Signature: hasMp4Signature(header),
      exitCode: probe.exitCode,
      stderr: probe.stderr,
      ...progress,
    }, { expectedFrames, expectedDurationSeconds });
  }

  // ── misc ──
  async shutdown(): Promise<void> {
    this.endIndexWait?.();
    await this.stopLiveStream();
    this.liveForceEnd?.();
    try { await this.liveInFlight; } catch { /* noop */ }
    try { if (this.client) await this.client.close(); } catch { /* noop */ }
    await Promise.allSettled([this.liveDiagnosticWrite, this.syncDiagnosticWrite, this.deleteDiagnosticWrite]);
    this.client = null;
    this.targetDevice = null;
    this.targetStation = null;
    this.warmupDone = false;
  }
}
