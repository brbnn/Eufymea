import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

export interface LiveMediaMetadata {
  videoCodec: number;
  videoFPS: number;
  videoWidth: number;
  videoHeight: number;
  audioCodec: number;
}

export interface LivePipelineUpdate {
  hls_ready?: boolean;
  audio_ready?: boolean;
  video_bytes?: number;
  audio_bytes?: number;
  ffmpeg_error?: string | null;
}

export interface AudioSink {
  destroyed?: boolean;
  write(chunk: Buffer): boolean;
  end?(): void;
  once?(event: string, listener: () => void): unknown;
}

export function isSafeHlsFile(file: string): boolean {
  return file === "index.m3u8" || /^segment_\d{6}\.ts$/.test(file);
}

export function hlsMimeType(file: string): string {
  return file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t";
}

export function playableHlsSegment(
  playlist: string,
  sizeOf: (file: string) => number | null,
): string | null {
  let hasDuration = false;
  for (const rawLine of playlist.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("#EXTINF:")) {
      hasDuration = true;
      continue;
    }
    if (!line || line.startsWith("#")) continue;
    if (hasDuration && isSafeHlsFile(line) && line !== "index.m3u8" && (sizeOf(line) ?? 0) > 0) {
      return line;
    }
    hasDuration = false;
  }
  return null;
}

export function buildHlsArguments(metadata: LiveMediaMetadata, liveDir: string): string[] {
  const inputFormat = metadata.videoCodec === 1 ? "hevc" : "h264";
  const fps = Number.isFinite(metadata.videoFPS) && metadata.videoFPS > 0 ? metadata.videoFPS : 15;
  const segmentSeconds = 0.6;
  const keyframeInterval = Math.max(1, Math.ceil(fps * segmentSeconds));
  const playlist = path.join(liveDir, "index.m3u8");
  const segmentPattern = path.join(liveDir, "segment_%06d.ts");

  return [
    "-hide_banner", "-loglevel", "warning",
    // The input format and frame rate are known. Keep the first IDR instead
    // of discarding it during probing and waiting for the next four-second GOP.
    "-probesize", "32", "-analyzeduration", "1",
    "-fflags", "+genpts", "-flags", "low_delay",
    "-f", inputFormat, "-r", String(fps), "-i", "pipe:0",
    "-map", "0:v:0", "-an",
    // The C220's source H264 has four-second GOPs. Copying it made every HLS
    // segment four seconds long and left PTZ feedback 8-20 seconds behind.
    "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-crf", "26",
    "-g", String(keyframeInterval), "-keyint_min", String(keyframeInterval), "-sc_threshold", "0",
    "-flush_packets", "1",
    "-f", "hls",
    "-hls_time", String(segmentSeconds),
    "-hls_list_size", "7",
    "-hls_delete_threshold", "2",
    "-hls_flags", "delete_segments+omit_endlist+independent_segments+program_date_time+temp_file",
    "-hls_segment_filename", segmentPattern,
    playlist,
  ];
}

export function buildAudioArguments(): string[] {
  return [
    "-hide_banner", "-loglevel", "warning",
    "-fflags", "+genpts+nobuffer", "-flags", "low_delay",
    "-f", "aac", "-i", "pipe:0",
    "-vn", "-ac", "1", "-ar", "16000",
    "-c:a", "libmp3lame", "-b:a", "64k",
    "-f", "mp3", "pipe:1",
  ];
}

export function buildTalkbackArguments(inputFormat: "webm" | "ogg"): string[] {
  return [
    "-hide_banner", "-loglevel", "warning",
    "-fflags", "+genpts+nobuffer", "-flags", "low_delay",
    "-f", inputFormat, "-i", "pipe:0",
    "-vn", "-ac", "1", "-ar", "16000",
    "-c:a", "aac", "-profile:a", "aac_low", "-b:a", "20k",
    "-f", "adts", "pipe:1",
  ];
}

export class LiveMediaPipeline {
  private videoProcess: any = null;
  private audioProcess: any = null;
  private videoStream: any = null;
  private audioStream: any = null;
  private playlistTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private audioSinks = new Set<AudioSink>();

  constructor(
    private readonly ffmpeg: string,
    readonly liveDir: string,
    private readonly onUpdate: (update: LivePipelineUpdate) => void,
    private readonly onDiagnostic: (message: string) => void = () => {},
  ) {}

  async start(metadata: LiveMediaMetadata, videoStream: any, audioStream: any): Promise<void> {
    await fsp.rm(this.liveDir, { recursive: true, force: true });
    await fsp.mkdir(this.liveDir, { recursive: true });
    this.stopping = false;
    this.videoStream = videoStream;
    this.audioStream = audioStream;
    this.onDiagnostic(`Starting live pipeline: codec=${metadata.videoCodec === 1 ? "h265" : "h264"} fps=${metadata.videoFPS || "unknown"} size=${metadata.videoWidth || "?"}x${metadata.videoHeight || "?"}`);

    let videoBytes = 0;
    let videoError = "";
    const videoProcess = spawn(this.ffmpeg, buildHlsArguments(metadata, this.liveDir), {
      stdio: ["pipe", "ignore", "pipe"],
    });
    this.videoProcess = videoProcess;
    videoProcess.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      videoError = (videoError + text).slice(-4000);
      this.onDiagnostic(`[ffmpeg video] ${text.trim()}`);
    });
    videoProcess.on("error", (error: Error) => {
      this.onDiagnostic(`[ffmpeg video error] ${error.message}`);
      if (!this.stopping) this.onUpdate({ ffmpeg_error: `Live video encoder failed: ${error.message}` });
    });
    videoProcess.stdin?.on("error", (error: Error) => {
      if (!this.stopping && error.message !== "write EPIPE") {
        this.onUpdate({ ffmpeg_error: `Live video input failed: ${error.message}` });
      }
    });
    videoProcess.on("exit", (code: number | null) => {
      this.onDiagnostic(`Live video encoder exited with code ${code}`);
      if (!this.stopping && code !== 0) {
        this.onUpdate({ ffmpeg_error: videoError.trim() || `Live video encoder exited with code ${code}` });
      }
    });
    videoStream.on("data", (chunk: Buffer) => {
      videoBytes += chunk.length;
      this.onUpdate({ video_bytes: videoBytes });
    });
    videoStream.pipe(videoProcess.stdin);

    this.playlistTimer = setInterval(() => {
      const playlist = path.join(this.liveDir, "index.m3u8");
      let readySegment: string | null = null;
      try {
        const text = fs.readFileSync(playlist, "utf8");
        readySegment = playableHlsSegment(text, (file) => {
          try { return fs.statSync(path.join(this.liveDir, file)).size; } catch { return null; }
        });
      } catch { /* playlist not complete yet */ }
      if (readySegment) {
        if (this.playlistTimer) clearInterval(this.playlistTimer);
        this.playlistTimer = null;
        this.onDiagnostic(`Browser playlist ready with ${readySegment}`);
        this.onUpdate({ hls_ready: true });
      }
    }, 250);

    // Audio is deliberately transcoded independently. Some Eufy models advertise
    // audio but never send it; a combined ffmpeg process would block live video.
    if (metadata.audioCodec > 0 && audioStream) {
      let audioBytes = 0;
      let audioError = "";
      const audioProcess = spawn(this.ffmpeg, buildAudioArguments(), {
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.audioProcess = audioProcess;
      audioProcess.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        audioError = (audioError + text).slice(-4000);
        this.onDiagnostic(`[ffmpeg audio] ${text.trim()}`);
      });
      audioProcess.on("error", () => {
        // Video remains useful if this camera's advertised audio is not decodable.
      });
      audioProcess.stdin?.on("error", () => {
        // Audio is optional and must never take down live video.
      });
      audioProcess.on("exit", (code: number | null) => {
        this.onDiagnostic(`Live audio encoder exited with code ${code}`);
        if (!this.stopping && code !== 0 && audioError.trim()) {
          this.onUpdate({ audio_ready: false });
        }
      });
      audioProcess.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.length === 0) return;
        audioBytes += chunk.length;
        this.onUpdate({ audio_ready: true, audio_bytes: audioBytes });
        for (const sink of this.audioSinks) {
          if (sink.destroyed) this.audioSinks.delete(sink);
          else sink.write(chunk);
        }
      });
      audioStream.pipe(audioProcess.stdin);
    }
  }

  addAudioSink(sink: AudioSink): () => void {
    this.audioSinks.add(sink);
    return () => this.audioSinks.delete(sink);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.playlistTimer) clearInterval(this.playlistTimer);
    this.playlistTimer = null;
    try { this.videoStream?.unpipe?.(this.videoProcess?.stdin); } catch { /* noop */ }
    try { this.audioStream?.unpipe?.(this.audioProcess?.stdin); } catch { /* noop */ }
    try { this.videoProcess?.stdin?.end?.(); } catch { /* noop */ }
    try { this.audioProcess?.stdin?.end?.(); } catch { /* noop */ }
    try { this.videoProcess?.kill?.("SIGTERM"); } catch { /* noop */ }
    try { this.audioProcess?.kill?.("SIGTERM"); } catch { /* noop */ }
    for (const sink of this.audioSinks) {
      try { sink.end?.(); } catch { /* noop */ }
    }
    this.audioSinks.clear();
    this.videoProcess = null;
    this.audioProcess = null;
    this.videoStream = null;
    this.audioStream = null;
  }
}

export interface TalkbackEncoder {
  write(chunk: Buffer): void;
  close(): Promise<void>;
}

export function createTalkbackEncoder(
  ffmpeg: string,
  inputFormat: "webm" | "ogg",
  target: NodeJS.WritableStream,
  onError: (message: string) => void,
): TalkbackEncoder {
  const process = spawn(ffmpeg, buildTalkbackArguments(inputFormat), {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let closed = false;
  let stderr = "";
  process.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4000);
  });
  process.stdout?.pipe(target, { end: false });
  process.on("error", (error: Error) => onError(error.message));
  process.on("exit", (code: number | null) => {
    if (!closed && code !== 0) onError(stderr.trim() || `Talkback encoder exited with code ${code}`);
  });

  return {
    write(chunk: Buffer): void {
      if (!closed && chunk.length > 0 && process.stdin?.writable) process.stdin.write(chunk);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try { process.stdin?.end(); } catch { /* noop */ }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try { process.kill("SIGTERM"); } catch { /* noop */ }
          resolve();
        }, 1500);
        process.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}
