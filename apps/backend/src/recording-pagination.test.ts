import assert from "node:assert/strict";
import test from "node:test";
import { compactCameraTime, nextRecordingCursor } from "./recording-pagination.js";

test("formats the C220 timestamp cursor in camera-local wall-clock time", () => {
  assert.equal(compactCameraTime(new Date(2026, 6, 14, 16, 30, 41)), "20260714163041");
});

test("uses the oldest recording on the page", () => {
  assert.equal(nextRecordingCursor([
    { history: { start_time: new Date(2026, 6, 17, 22, 10, 0) } },
    { history: { start_time: new Date(2026, 6, 17, 21, 2, 3) } },
    { history: { start_time: new Date(2026, 6, 17, 21, 40, 0) } },
  ], "0"), "20260717210203");
});

test("stops when the cursor cannot advance", () => {
  assert.equal(nextRecordingCursor([
    { history: { start_time: "2026-07-17 21:02:03" } },
  ], "20260717210203"), null);
});
