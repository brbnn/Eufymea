import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { DetectionFilter, DownloadJob, DownloadPhase, Settings } from "@eufymea/types";
import { DEFAULT_SETTINGS } from "./config.js";
import { bus } from "./events.js";
import { OperationCanceledError } from "./operation-control.js";

interface CreateDownloadInput {
  recordingId: string;
  targetDir: string;
  detection?: DetectionFilter;
}

interface DownloadRunnerInput {
  recordingId: string;
  detection: DetectionFilter;
  targetPath: string;
  onProgress: (bytesDone: number, bytesTotal: number | null, phase?: DownloadPhase) => void;
  signal: AbortSignal;
}

interface DownloadRunnerResult {
  bytesDone: number;
  bytesTotal: number | null;
}

type DownloadRunner = (input: DownloadRunnerInput) => Promise<DownloadRunnerResult>;

export class AppStore {
  private readonly sessions = new Set<string>();
  private readonly challenges = new Set<string>();
  private readonly downloads = new Map<string, DownloadJob>();
  private readonly downloadControllers = new Map<string, AbortController>();
  private settings: Settings = { ...DEFAULT_SETTINGS };
  private activeCount = 0;
  private downloadRunner: DownloadRunner = async () => { throw new Error("Camera download runner is not configured"); };
  private readonly stateFile: string | null;

  constructor(stateFile: string | null = null) {
    this.stateFile = stateFile;
    if (!stateFile || !fs.existsSync(stateFile)) return;
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (saved.version !== 1 || !Array.isArray(saved.downloads)) throw new Error("Invalid app state; preserve the file for recovery");
    this.settings = this.validateSettings(saved.settings);
    for (const job of saved.downloads) {
      if (!job || typeof job.id !== "string" || !/^\d+$/.test(job.recording_id)
        || !Number.isSafeInteger(Number(job.recording_id)) || Number(job.recording_id) <= 0
        || typeof job.target_path !== "string" || !path.isAbsolute(job.target_path)
        || !["queued", "running", "completed", "failed", "canceled"].includes(job.status)) {
        throw new Error("Invalid saved download job; preserve app state for recovery");
      }
      job.detection ??= "camera";
      if (!["all", "camera", "laptop"].includes(job.detection)) throw new Error("Invalid saved detection filter");
      if (job.status === "running" || job.status === "queued") {
        job.status = "failed";
        job.verification_result = "unknown";
        job.error_message = "Interrupted when the app stopped. Retry to fetch this recording again.";
        job.updated_at = new Date().toISOString();
      } else if (job.status === "completed" && !fs.existsSync(job.target_path)) {
        job.status = "failed";
        job.verification_result = "unknown";
        job.error_message = "The saved file is missing. Retry if the recording is still on the camera.";
      }
      this.downloads.set(job.id, job);
      delete job.phase;
    }
    this.persist();
  }

  private persist(): void {
    if (!this.stateFile) return;
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const temporary = this.stateFile + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, settings: this.settings, downloads: [...this.downloads.values()] }));
    fs.renameSync(temporary, this.stateFile);
  }

  private validateSettings(next: Partial<Settings>): Settings {
    if (!next || typeof next !== "object") throw new Error("Settings must be an object");
    const directory = next.download_path ?? this.settings.download_path;
    const timezone = next.timezone ?? this.settings.timezone;
    if (typeof directory !== "string" || !path.isAbsolute(directory)) throw new Error("Download folder must be an absolute path");
    if (typeof timezone !== "string") throw new Error("Invalid timezone");
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    if (next.max_parallel_downloads !== undefined && next.max_parallel_downloads !== 1) throw new Error("The C220 supports one download at a time");
    return { download_path: path.resolve(directory), timezone, max_parallel_downloads: 1 };
  }

  setDownloadRunner(runner: DownloadRunner): void {
    this.downloadRunner = runner;
  }

  createSession(): string {
    const token = randomUUID();
    this.sessions.add(token);
    return token;
  }

  hasSession(token: string): boolean {
    return this.sessions.has(token);
  }

  deleteSession(token: string): void {
    this.sessions.delete(token);
  }

  createChallenge(): { challengeId: string; challengeType: string } {
    const challengeId = randomUUID();
    this.challenges.add(challengeId);
    return { challengeId, challengeType: "email_otp" };
  }

  resolveChallenge(challengeId: string): boolean {
    if (!this.challenges.has(challengeId)) {
      return false;
    }
    this.challenges.delete(challengeId);
    return true;
  }

  getSettings(): Settings {
    return { ...this.settings };
  }

  updateSettings(next: Partial<Settings>): Settings {
    const previous = this.settings;
    this.settings = this.validateSettings(next);
    try { this.persist(); } catch (error) { this.settings = previous; throw error; }
    return this.getSettings();
  }

  getDownloads(): DownloadJob[] {
    return Array.from(this.downloads.values(), (job) => ({ ...job })).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  isDownloadBusy(): boolean {
    return this.activeCount > 0 || [...this.downloads.values()].some((job) => job.status === "queued");
  }

  async createDownloads(input: CreateDownloadInput[]): Promise<DownloadJob[]> {
    for (const item of input) {
      if (!/^\d+$/.test(item.recordingId) || !Number.isSafeInteger(Number(item.recordingId)) || Number(item.recordingId) <= 0) throw new Error("Invalid recording ID");
      if (!path.isAbsolute(item.targetDir)) throw new Error("Download folder must be an absolute path");
    }
    const now = new Date().toISOString();
    const added: string[] = [];
    const jobs: DownloadJob[] = input.map((item) => {
      const existing = [...this.downloads.values()].find((job) => job.recording_id === item.recordingId
        && (["queued", "running"].includes(job.status) || (job.status === "completed" && fs.existsSync(job.target_path))));
      if (existing) return existing;
      const id = randomUUID();
      const targetPath = path.resolve(item.targetDir, `${item.recordingId}.mp4`);
      const job: DownloadJob = {
        id,
        recording_id: item.recordingId,
        detection: item.detection ?? "camera",
        target_path: targetPath,
        status: "queued",
        bytes_total: null,
        bytes_done: 0,
        verification_method: "media_decode",
        verification_result: "unknown",
        error_message: null,
        created_at: now,
        updated_at: now,
      };
      this.downloads.set(id, job);
      added.push(id);
      return job;
    });
    try { this.persist(); } catch (error) { added.forEach((id) => this.downloads.delete(id)); throw error; }
    for (const id of added) bus.publish("download.state_changed", this.downloads.get(id));
    this.maybeStartQueue();
    return jobs;
  }

  async retryDownload(id: string): Promise<DownloadJob[]> {
    const job = this.downloads.get(id);
    if (!job) throw new Error("Download not found");
    if (job.phase === "stopping") throw new Error("Wait for the camera to be released before retrying");
    if (!["failed", "canceled"].includes(job.status)) throw new Error("Only failed or canceled downloads can be retried");
    return this.createDownloads([{ recordingId: job.recording_id, targetDir: path.dirname(job.target_path), detection: job.detection }]);
  }

  cancelDownload(id: string): DownloadJob | null {
    const job = this.downloads.get(id);
    if (!job) return null;
    if (this.stopJob(job)) {
      this.persist();
      bus.publish("download.state_changed", job);
    }
    return job;
  }

  stopAllDownloads(): void {
    let changed = false;
    for (const job of this.downloads.values()) if (this.stopJob(job)) changed = true;
    if (changed) {
      this.persist();
      bus.publish("download.state_changed", { stopped_all: true });
    }
  }

  private stopJob(job: DownloadJob): boolean {
    if (job.status !== "queued" && job.status !== "running") return false;
    if (job.status === "running") job.phase = "stopping";
    job.status = "canceled";
    job.updated_at = new Date().toISOString();
    this.downloadControllers.get(job.id)?.abort(new OperationCanceledError("Download canceled"));
    return true;
  }

  private maybeStartQueue(): void {
    const limit = this.settings.max_parallel_downloads;
    if (this.activeCount >= limit) {
      return;
    }

    const queued = [...this.downloads.values()].filter((job) => job.status === "queued");
    for (const job of queued) {
      if (this.activeCount >= limit) {
        break;
      }
      void this.runDownload(job.id).catch((error) => console.error("Download state could not be saved:", error));
    }
  }

  private async runDownload(id: string): Promise<void> {
    const job = this.downloads.get(id);
    if (!job || job.status !== "queued") {
      return;
    }

    job.status = "running";
    job.updated_at = new Date().toISOString();
    this.downloads.set(id, job);
    bus.publish("download.state_changed", job);

    this.activeCount += 1;
    const controller = new AbortController();
    this.downloadControllers.set(id, controller);
    let lastProgressAt = 0;

    try {
      this.persist();
      const result = await this.downloadRunner({
        recordingId: job.recording_id,
        detection: job.detection,
        targetPath: job.target_path,
        onProgress: (bytesDone, bytesTotal, phase = "receiving") => {
          const current = this.downloads.get(id);
          if (!current || current.status !== "running") {
            return;
          }
          const changed = current.phase !== phase;
          current.phase = phase;
          current.bytes_done = bytesDone;
          current.bytes_total = bytesTotal;
          current.updated_at = new Date().toISOString();
          this.downloads.set(id, current);
          if (changed || Date.now() - lastProgressAt >= 500) {
            lastProgressAt = Date.now();
            bus.publish("download.progress", { ...current });
          }
        },
        signal: controller.signal,
      });

      const current = this.downloads.get(id);
      if (!current) {
        return;
      }
      if (current.status === "canceled") {
        return;
      }

      current.bytes_done = result.bytesDone;
      current.bytes_total = result.bytesTotal ?? result.bytesDone;
      current.status = "completed";
      delete current.phase;
      current.verification_result = "passed";
      current.error_message = null;
      current.updated_at = new Date().toISOString();
      this.downloads.set(id, current);
      this.persist();
      bus.publish("download.state_changed", current);
    } catch (error) {
      const current = this.downloads.get(id);
      if (!current) {
        return;
      }
      if (current.status !== "canceled") {
        current.status = "failed";
        delete current.phase;
        current.verification_result = "failed";
        current.error_message = error instanceof Error ? error.message : String(error);
        current.updated_at = new Date().toISOString();
        this.downloads.set(id, current);
        this.persist();
        bus.publish("download.state_changed", current);
      }
    } finally {
      this.downloadControllers.delete(id);
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (job.phase === "stopping") {
        delete job.phase;
        job.updated_at = new Date().toISOString();
        bus.publish("download.state_changed", job);
      }
      this.maybeStartQueue();
    }
  }
}
