import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import {
  buildAudioArguments,
  buildHlsArguments,
  buildTalkbackArguments,
  hlsMimeType,
  isSafeHlsFile,
  playableHlsSegment,
} from "./live-stream.js";

test("only permits the generated HLS playlist and segment names", () => {
  assert.equal(isSafeHlsFile("index.m3u8"), true);
  assert.equal(isSafeHlsFile("segment_000001.ts"), true);
  assert.equal(isSafeHlsFile("../recordings-cache.json"), false);
  assert.equal(isSafeHlsFile("segment_1.ts"), false);
  assert.equal(hlsMimeType("index.m3u8"), "application/vnd.apple.mpegurl");
  assert.equal(hlsMimeType("segment_000001.ts"), "video/mp2t");
});

test("publishes 600 ms independently decodable H264 segments without audio coupling", () => {
  const dir = path.resolve("/tmp/eufymea-live-test");
  const args = buildHlsArguments({
    videoCodec: 0,
    videoFPS: 15,
    videoWidth: 1920,
    videoHeight: 1080,
    audioCodec: 2,
  }, dir);
  assert.ok(args.includes("h264"));
  assert.ok(args.includes("libx264"));
  assert.equal(args[args.indexOf("-g") + 1], "9");
  assert.equal(args[args.indexOf("-hls_time") + 1], "0.6");
  assert.ok(args.some((arg) => arg.includes("temp_file")));
  assert.ok(args.includes("-an"));
  assert.ok(args.includes(path.join(dir, "index.m3u8")));
});

test("does not declare HLS ready until a listed media segment is non-empty", () => {
  const playlist = "#EXTM3U\n#EXTINF:1.0,\nsegment_000001.ts\n";
  assert.equal(playableHlsSegment(playlist, () => 0), null);
  assert.equal(playableHlsSegment(playlist, (file) => file === "segment_000001.ts" ? 123 : null), "segment_000001.ts");
  assert.equal(playableHlsSegment("#EXTM3U\nsegment_000001.ts\n", () => 123), null);
});

test("live playback publishes from the first camera GOP without waiting for another keyframe or EOF", async () => {
  const ffmpeg: string = createRequire(import.meta.url)("ffmpeg-static");
  const input = execFileSync(ffmpeg, ["-v","error","-f","lavfi","-i","testsrc2=size=128x96:rate=15","-frames:v","40",
    "-c:v","libx264","-threads","1","-g","60","-bf","0","-sc_threshold","0","-f","h264","pipe:1"]);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eufymea-first-gop-"));
  const live = spawn(ffmpeg, buildHlsArguments({videoCodec:0,videoFPS:15,videoWidth:128,videoHeight:96,audioCodec:0},dir),
    {stdio:["pipe","ignore","ignore"]});
  const closed = once(live, "close");
  try {
    live.stdin.write(input);
    const deadline = Date.now() + 1800;
    do {
      try { if ((await fs.stat(path.join(dir,"segment_000000.ts"))).size > 0) return; } catch { /* not published yet */ }
      await new Promise(resolve => setTimeout(resolve,30));
    } while (Date.now() < deadline);
    assert.fail("First IDR and 39 following frames were delivered, but no browser segment was published");
  } finally { live.kill(); await closed; await fs.rm(dir,{recursive:true,force:true}); }
});

test("builds independent MP3 camera audio and AAC talkback pipelines", () => {
  const audio = buildAudioArguments();
  assert.ok(audio.includes("libmp3lame"));
  assert.ok(audio.includes("16000"));
  const talkback = buildTalkbackArguments("webm");
  assert.ok(talkback.includes("webm"));
  assert.ok(talkback.includes("adts"));
  assert.ok(talkback.includes("aac_low"));
});
