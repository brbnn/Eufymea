import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRecordViewCommand,
  buildRecordDownloadCommand,
  DOWNLOAD_VIDEO_COMMAND,
  DOWNLOAD_VIDEO_STREAM_TYPE,
  buildRecordingMuxArguments,
  ffmpegFileArgument,
  recordingMuxAudioAttempts,
  RECORD_VIEW_COMMAND,
  RECORD_VIEW_STREAM_TYPE,
} from "./recording-download.js";
import * as recordingDownload from "./recording-download.js";

test("timestamp repair only applies to timestamp-only output, never a decoder error or failed probe", () => {
  const warning = "[null @ 00000123] Application provided invalid, non monotonically increasing dts to muxer in stream 0: 27 >= 23";
  const probe = {exitCode:0, stderr:warning, hasMp4Signature:true, decodedFrames:30, decodedDurationSeconds:2};
  const expected = {expectedFrames:30, expectedDurationSeconds:2};
  assert.equal(recordingDownload.getRecordingValidationError(probe,expected),recordingDownload.RECORDING_TIMESTAMP_ERROR);
  for (const invalid of [{...probe,exitCode:1},{...probe,stderr:warning+"\ncorrupt video frame"}]) {
    assert.equal(recordingDownload.getRecordingValidationError(invalid,expected),"Downloaded video could not be decoded cleanly.");
  }
  const args = buildRecordingMuxArguments("input","audio","output","h264",15,false,true);
  assert.ok(args.includes("-xerror") && args.includes("explode") && args.includes("setpts=N/(15*TB)"));
});

test("builds the official RECORD_VIEW command on broadcast channel 255", () => {
    const command = buildRecordViewCommand(
      "/mnt/sdcard/record/eventrecord/2026-07-17/22/1700000000000",
      "admin-id",
    );
    assert.deepEqual(command, {
      commandType: 1025,
      strValue: "/mnt/sdcard/record/eventrecord/2026-07-17/22/1700000000000",
      strValueSub: "admin-id",
      channel: 255,
    });
    assert.equal(RECORD_VIEW_COMMAND, 1025);
    assert.equal(RECORD_VIEW_STREAM_TYPE, 1);
    assert.notEqual(RECORD_VIEW_COMMAND, DOWNLOAD_VIDEO_COMMAND);
});

test("builds the official DOWNLOAD_VIDEO command without changing the camera path", () => {
  const command = buildRecordDownloadCommand(
    "/mnt/sdcard/record/eventrecord/2026-07-17/22/1700000000000",
    "admin-id",
  );
  assert.deepEqual(command, {
    commandType: 1024,
    strValue: "/mnt/sdcard/record/eventrecord/2026-07-17/22/1700000000000",
    strValueSub: "admin-id",
    channel: 255,
  });
  assert.equal(DOWNLOAD_VIDEO_COMMAND, 1024);
  assert.equal(DOWNLOAD_VIDEO_STREAM_TYPE, 3);
});

test("rejects paths outside the camera recording directory", () => {
  assert.throws(() => buildRecordViewCommand("C:/temp/file", "admin-id"), /storage path/i);
});

test("muxes extensionless raw recordings with an explicit codec format", () => {
  const h264 = buildRecordingMuxArguments("clip.video.partial", "clip.audio.partial", "clip.mp4", "h264", 15, false);
  assert.deepEqual(h264.slice(0, 8), ["-y", "-f", "h264", "-r", "15", "-i", "clip.video.partial", "-c:v"]);
  assert.ok(h264.includes("+faststart"));
  const h265 = buildRecordingMuxArguments("v", "a", "out", "h265", 20, true);
  assert.equal(h265[2], "hevc");
  assert.ok(h265.includes("aac"));
});

test("converts WSL file arguments for the Windows ffmpeg fallback", () => {
  assert.equal(
    ffmpegFileArgument(
      "/workspace/node_modules/ffmpeg-static/ffmpeg.exe",
      "/mnt/c/Users/Example/Videos/Eufymea/downloads/clip.mp4",
      "linux",
    ),
    "C:\\Users\\Example\\Videos\\Eufymea\\downloads\\clip.mp4",
  );
  assert.equal(ffmpegFileArgument("/usr/bin/ffmpeg", "/mnt/c/clip.mp4", "linux"), "/mnt/c/clip.mp4");
  assert.equal(ffmpegFileArgument("C:\\ffmpeg.exe", "C:\\clip.mp4", "win32"), "C:\\clip.mp4");
});

test("retries a failed audio mux as a playable video-only MP4", () => {
  assert.deepEqual(recordingMuxAudioAttempts(50_000), [true, false]);
  assert.deepEqual(recordingMuxAudioAttempts(0), [false]);
});

test("rejects a raw elementary stream even when it was renamed to mp4", () => {
  const validate = (recordingDownload as any).getRecordingValidationError;
  assert.equal(typeof validate, "function");
  assert.match(validate({
    hasMp4Signature: false,
    exitCode: 0,
    stderr: "",
    decodedFrames: 314,
    decodedDurationSeconds: 20,
  }, { expectedFrames: 314, expectedDurationSeconds: 20 }), /not an MP4 container/i);
});

test("rejects decoder corruption even when ffmpeg exits successfully", () => {
  const validate = (recordingDownload as any).getRecordingValidationError;
  assert.match(validate({
    hasMp4Signature: true,
    exitCode: 0,
    stderr: "corrupt decoded frame\nError processing packet in decoder",
    decodedFrames: 189,
    decodedDurationSeconds: 12.5,
  }, { expectedFrames: 314, expectedDurationSeconds: 20 }), /could not be decoded cleanly/i);
});

test("rejects a clean but substantially truncated recording", () => {
  const validate = (recordingDownload as any).getRecordingValidationError;
  assert.match(validate({
    hasMp4Signature: true,
    exitCode: 0,
    stderr: "",
    decodedFrames: 189,
    decodedDurationSeconds: 12.5,
  }, { expectedFrames: 314, expectedDurationSeconds: 20 }), /incomplete.*189.*314/i);
});

test("rejects a clean live stream that is much longer than the selected recording", () => {
  const validate = (recordingDownload as any).getRecordingValidationError;
  assert.match(validate({
    hasMp4Signature: true,
    exitCode: 0,
    stderr: "",
    decodedFrames: 5601,
    decodedDurationSeconds: 373.4,
  }, { expectedFrames: 289, expectedDurationSeconds: 19 }), /wrong stream.*5601.*289/i);
});

test("accepts a clean MP4 containing the expected recording", () => {
  const validate = (recordingDownload as any).getRecordingValidationError;
  assert.equal(validate({
    hasMp4Signature: true,
    exitCode: 0,
    stderr: "",
    decodedFrames: 310,
    decodedDurationSeconds: 20.1,
  }, { expectedFrames: 314, expectedDurationSeconds: 21 }), null);
});

test("recognizes the MP4 ftyp box and rejects Annex-B H264 bytes", () => {
  const hasSignature = (recordingDownload as any).hasMp4Signature;
  assert.equal(typeof hasSignature, "function");
  assert.equal(hasSignature(Buffer.from("000000206674797069736f6d", "hex")), true);
  assert.equal(hasSignature(Buffer.from("00000001674d00298d8d403c", "hex")), false);
});

test("parses the final decoded frame and duration from ffmpeg progress", () => {
  const parseProgress = (recordingDownload as any).parseRecordingProbeProgress;
  assert.equal(typeof parseProgress, "function");
  assert.deepEqual(parseProgress([
    "frame=120",
    "out_time_us=8000000",
    "progress=continue",
    "frame=189",
    "out_time_us=12533333",
    "progress=end",
  ].join("\n")), { decodedFrames: 189, decodedDurationSeconds: 12.533333 });
});

test("builds a full-decode ffmpeg probe with machine-readable progress", () => {
  const buildProbe = (recordingDownload as any).buildRecordingProbeArguments;
  assert.equal(typeof buildProbe, "function");
  const args = buildProbe("clip.mp4");
  assert.deepEqual(args.slice(0, 8), ["-hide_banner", "-nostdin", "-loglevel", "error", "-xerror", "-err_detect", "explode", "-i"]);
  assert.ok(args.includes("pipe:1"));
  assert.deepEqual(args.slice(-3), ["-f", "null", "-"]);
});
