import { createDecipheriv, createHash } from "node:crypto";

export const RECORD_VIEW_COMMAND = 1025;
export const RECORD_VIEW_STREAM_TYPE = 1;
export const DOWNLOAD_VIDEO_COMMAND = 1024;
export const DOWNLOAD_VIDEO_STREAM_TYPE = 3;

export interface RecordViewCommand {
  commandType: typeof RECORD_VIEW_COMMAND | typeof DOWNLOAD_VIDEO_COMMAND;
  strValue: string;
  strValueSub: string;
  channel: number;
}

export interface RecordingProbeResult {
  hasMp4Signature: boolean;
  exitCode: number | null;
  stderr: string;
  decodedFrames: number;
  decodedDurationSeconds: number;
}

export interface ExpectedRecordingShape {
  expectedFrames: number;
  expectedDurationSeconds: number;
}

export const RECORDING_TIMESTAMP_ERROR = "Decoded frames have out-of-order playback timestamps.";

export function getRecordingValidationError(
  probe: RecordingProbeResult,
  expected: ExpectedRecordingShape,
): string | null {
  if (!probe.hasMp4Signature) return "Downloaded file is not an MP4 container.";
  const diagnostics = probe.stderr.trim();
  if (probe.exitCode === 0 && diagnostics && diagnostics.split(/\r?\n/).every(line =>
    /^\[null @ [\da-fx]+\] Application provided invalid, non monotonically increasing dts to muxer in stream 0: -?\d+ >= -?\d+$/i.test(line.trim()))) {
    return RECORDING_TIMESTAMP_ERROR;
  }
  if (probe.exitCode !== 0 || probe.stderr.trim()) {
    return "Downloaded video could not be decoded cleanly.";
  }
  if (probe.decodedFrames <= 0) return "Downloaded MP4 contains no decodable video frames.";
  if (expected.expectedFrames > 0) {
    const minimumFrames = Math.ceil(expected.expectedFrames * 0.85);
    const maximumFrames = Math.ceil(expected.expectedFrames * 1.2);
    if (probe.decodedFrames < minimumFrames) {
      return `Downloaded recording is incomplete: decoded ${probe.decodedFrames} of ${expected.expectedFrames} expected frames.`;
    }
    if (probe.decodedFrames > maximumFrames) {
      return `Camera returned the wrong stream: decoded ${probe.decodedFrames} frames for a recording expected to contain ${expected.expectedFrames}.`;
    }
  } else if (
    expected.expectedDurationSeconds > 0
    && probe.decodedDurationSeconds < expected.expectedDurationSeconds * 0.8
  ) {
    return `Downloaded recording is incomplete: decoded ${probe.decodedDurationSeconds.toFixed(1)} of ${expected.expectedDurationSeconds.toFixed(1)} expected seconds.`;
  } else if (
    expected.expectedDurationSeconds > 0
    && probe.decodedDurationSeconds > expected.expectedDurationSeconds * 1.2 + 2
  ) {
    return `Camera returned the wrong stream: decoded ${probe.decodedDurationSeconds.toFixed(1)} seconds for a ${expected.expectedDurationSeconds.toFixed(1)} second recording.`;
  }
  return null;
}

export function hasMp4Signature(header: Uint8Array): boolean {
  return header.length >= 8
    && header[4] === 0x66
    && header[5] === 0x74
    && header[6] === 0x79
    && header[7] === 0x70;
}

export function parseRecordingProbeProgress(output: string): {
  decodedFrames: number;
  decodedDurationSeconds: number;
} {
  let decodedFrames = 0;
  let decodedDurationSeconds = 0;
  for (const line of output.split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator < 0) continue;
    const key = line.slice(0, separator);
    const value = Number(line.slice(separator + 1));
    if (!Number.isFinite(value)) continue;
    if (key === "frame") decodedFrames = Math.max(decodedFrames, value);
    if (key === "out_time_us") decodedDurationSeconds = Math.max(decodedDurationSeconds, value / 1_000_000);
  }
  return { decodedFrames, decodedDurationSeconds };
}

export function buildRecordingProbeArguments(file: string): string[] {
  return [
    "-hide_banner", "-nostdin", "-loglevel", "error", "-xerror", "-err_detect", "explode",
    "-i", file,
    "-map", "0:v:0", "-progress", "pipe:1", "-nostats", "-f", "null", "-",
  ];
}

/**
 * WSL can execute the Windows ffmpeg-static binary, but Windows FFmpeg cannot
 * open `/mnt/<drive>/...` arguments. Convert only that well-defined WSL mount
 * form when a Windows executable is being used; native Windows and Linux
 * server paths pass through unchanged.
 */
export function ffmpegFileArgument(
  executable: string,
  file: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32" || !executable.toLowerCase().endsWith(".exe")) return file;
  const match = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(file);
  if (!match) return file;
  return `${match[1].toUpperCase()}:\\${match[2].replaceAll("/", "\\")}`;
}

function buildStoredRecordingCommand(
  commandType: typeof RECORD_VIEW_COMMAND | typeof DOWNLOAD_VIDEO_COMMAND,
  storagePath: string,
  adminUserId: string,
  channel = 255,
): RecordViewCommand {
  if (!storagePath.startsWith("/mnt/sdcard/record/")) throw new Error("Recording storage path is invalid");
  if (!adminUserId) throw new Error("Camera account id is unavailable");
  return { commandType, strValue: storagePath, strValueSub: adminUserId, channel };
}

export function buildRecordViewCommand(storagePath: string, adminUserId: string, channel = 255): RecordViewCommand {
  return buildStoredRecordingCommand(RECORD_VIEW_COMMAND, storagePath, adminUserId, channel);
}

export function buildRecordDownloadCommand(storagePath: string, adminUserId: string, channel = 255): RecordViewCommand {
  return buildStoredRecordingCommand(DOWNLOAD_VIDEO_COMMAND, storagePath, adminUserId, channel);
}

function c220PpcsHardwareId(p2pDid: string): number {
  const hardwareId = p2pDid.split("-")[1] ?? "";
  if (!/^[0-9a-fA-F]{6}$/.test(hardwareId)) {
    throw new Error("Camera P2P hardware id is unavailable or unsupported");
  }
  const values = [0, 1, 3, 5].map((index) => Number.parseInt(hardwareId[index], 16));
  return values[0] + values[1] + values[2] + values[3] + (values[2] < 5 ? values[2] : 0);
}

/**
 * Derive the C220 cipher-id-0 history key used by Eufy's Android app.
 *
 * The camera returns playbackToken in the successful CMD_RECORD_VIEW reply.
 * gen_pic_code_v1 then combines it with the device serial and the six-digit
 * middle component of the P2P DID. The returned 16 bytes are ASCII hex digits,
 * exactly as passed to p2p_agent_aes_set_key by the official native player.
 */
export function deriveC220RecordingAesKey(
  deviceSerial: string,
  p2pDid: string,
  playbackToken: string,
): Buffer {
  if (!deviceSerial || !/^[0-9a-fA-F]$/.test(deviceSerial.at(-1) ?? "")) {
    throw new Error("Camera serial is unavailable or unsupported");
  }
  if (!/^\d{10}$/.test(playbackToken)) throw new Error("Camera playback token is invalid");

  const hardwareId = c220PpcsHardwareId(p2pDid);
  const finalNibble = Number.parseInt(deviceSerial.at(-1)!, 16);
  const serialOffset = (finalNibble + 10) % 10;
  const baseCode = `${deviceSerial.slice(serialOffset)}${hardwareId}`;
  const numericTokenSuffix = Number.parseInt(playbackToken.slice(2), 10);
  const randomSeedInput = `${1000 - hardwareId}${numericTokenSuffix}`;
  const randomSeed = createHash("md5").update(randomSeedInput).digest("hex").toUpperCase();
  const digest = createHash("sha256").update(`01${baseCode}${randomSeed}`).digest();
  const mixed = Buffer.from(digest);
  for (let index = 0; index < mixed.length; index += 1) {
    const current = digest[index];
    const next = index === 31 ? mixed[10] : digest[index + 1];
    if ((index & 1) === 0) {
      if (current < 125 || next <= 124) mixed[index] = (current + next) & 0xff;
    } else if (current > 126 || next >= 127) {
      mixed[index] = Math.abs(current - next);
    }
  }
  const checkCode = mixed.subarray(16).toString("hex").toUpperCase();
  return Buffer.from(checkCode.slice(0, 16), "ascii");
}

export function parseC220PlaybackToken(replyData: Uint8Array): string | null {
  if (replyData.byteLength < 14) return null;
  const data = Buffer.from(replyData.buffer, replyData.byteOffset, replyData.byteLength);
  if (data.readInt32LE(0) !== 0) return null;
  const token = data.subarray(4, 14).toString("ascii");
  return /^\d{10}$/.test(token) ? token : null;
}

export function decryptC220RecordingPrefix(encryptedPrefix: Uint8Array, key: Uint8Array): Buffer {
  if (encryptedPrefix.byteLength === 0 || encryptedPrefix.byteLength % 16 !== 0) {
    throw new Error("Encrypted recording prefix must contain complete AES blocks");
  }
  if (key.byteLength !== 16) throw new Error("Recording AES key must be 16 bytes");
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(encryptedPrefix), decipher.final()]);
}

export function buildRecordingMuxArguments(
  videoFile: string,
  audioFile: string,
  outFile: string,
  codec: "h264" | "h265",
  fps: number,
  hasAudio: boolean,
  rebuildTimestamps = false,
): string[] {
  const inputFormat = codec === "h265" ? "hevc" : "h264";
  const args = ["-y"];
  if (rebuildTimestamps) args.push("-loglevel", "error", "-xerror", "-err_detect", "explode");
  args.push("-f", inputFormat, "-r", String(fps > 0 ? fps : 15), "-i", videoFile);
  if (hasAudio) args.push("-f", "aac", "-i", audioFile);
  if (rebuildTimestamps) {
    args.push("-vf", `setpts=N/(${fps > 0 ? fps : 15}*TB)`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-bf", "0");
  } else args.push("-c:v", "copy");
  if (hasAudio) args.push("-c:a", "aac");
  args.push("-movflags", "+faststart", outFile);
  return args;
}

export function recordingMuxAudioAttempts(audioBytes: number): readonly boolean[] {
  return audioBytes > 1000 ? [true, false] : [false];
}
