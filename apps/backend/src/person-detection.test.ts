import assert from "node:assert/strict";
import test from "node:test";
import {
  choosePersonEvidence,
  createConsensusPipeline,
  evidenceFromCameraMetadata,
  evidenceFromDetections,
  personEventFromPushMessage,
  findRecordingForPersonEvent,
  LocalPersonDetector,
  type PersonEvidence,
} from "./person-detection.js";

test("camera metadata only confirms explicit person code 4", () => {
  assert.equal(evidenceFromCameraMetadata([4], 2).status, "human");
  assert.equal(evidenceFromCameraMetadata([], 4).status, "human");
  assert.equal(evidenceFromCameraMetadata([], 2).status, "unknown");
});

test("only this camera's FACE_DETECTION push becomes exact human evidence", () => {
  const person = personEventFromPushMessage({
    device_sn: "CAMERA-1",
    event_type: 3102,
    event_time: 1_784_300_000,
    file_path: "/record/1784300000000.jpg",
  }, "CAMERA-1");
  assert.equal(person?.evidence.status, "human");
  assert.equal(person?.evidence.source, "eufy_push");

  assert.equal(personEventFromPushMessage({
    device_sn: "CAMERA-1", event_type: 3101, event_time: 1_784_300_000,
  }, "CAMERA-1"), null);
  assert.equal(personEventFromPushMessage({
    device_sn: "OTHER", event_type: 3102, event_time: 1_784_300_000,
  }, "CAMERA-1"), null);
});

test("high-confidence person detection is classified as human", () => {
  const evidence = evidenceFromDetections([
    { label: "person", score: 0.91 },
    { label: "dog", score: 0.98 },
  ]);

  assert.equal(evidence.status, "human");
  assert.equal(evidence.source, "local_model");
  assert.equal(evidence.confidence, 0.91);
});

test("low-confidence person detection is excluded from humans-only results", () => {
  const evidence = evidenceFromDetections([
    { label: "person", score: 0.69 },
    { label: "potted plant", score: 0.99 },
  ]);

  assert.equal(evidence.status, "not_human");
  assert.equal(evidence.confidence, 0.69);
});

test("camera push evidence cannot be overwritten by local model evidence", () => {
  const exact: PersonEvidence = {
    status: "human",
    source: "eufy_push",
    confidence: 1,
    checked_at: "2026-07-17T10:00:00.000Z",
    model: null,
  };
  const local: PersonEvidence = {
    status: "not_human",
    source: "local_model",
    confidence: 0,
    checked_at: "2026-07-17T10:01:00.000Z",
    model: "Xenova/detr-resnet-50",
  };

  assert.deepEqual(choosePersonEvidence(exact, local), exact);
});

test("push file path matches its exact recording id before timestamp proximity", () => {
  const recordings = [
    { record_id: 1784300000000, start_time: "2026-07-17T14:00:00.000Z" },
    { record_id: 1784300005000, start_time: "2026-07-17T14:00:05.000Z" },
  ];

  const match = findRecordingForPersonEvent(recordings, {
    event_time: Date.parse("2026-07-17T14:00:04.000Z"),
    file_path: "/mnt/sdcard/record/eventrecord/2026-07-17/15/1784300000000.jpg",
  });

  assert.equal(match?.record_id, 1784300000000);
});

test("push timestamp correlation is bounded to avoid tagging nearby motion clips", () => {
  const recordings = [
    { record_id: 1, start_time: "2026-07-17T14:00:00.000Z" },
    { record_id: 2, start_time: "2026-07-17T14:01:00.000Z" },
  ];

  assert.equal(
    findRecordingForPersonEvent(recordings, {
      event_time: Date.parse("2026-07-17T14:00:12.000Z"),
      file_path: null,
    })?.record_id,
    1,
  );
  assert.equal(
    findRecordingForPersonEvent(recordings, {
      event_time: Date.parse("2026-07-17T14:00:31.000Z"),
      file_path: null,
    }),
    null,
  );
});

test("local detector loads its pipeline once and applies the strict person threshold", async () => {
  let loads = 0;
  const detector = new LocalPersonDetector(async () => {
    loads++;
    return async (imagePath: string) => imagePath.endsWith("human.jpg")
      ? [{ label: "person", score: 0.88 }]
      : [{ label: "person", score: 0.2 }, { label: "potted plant", score: 0.99 }];
  });

  assert.equal((await detector.classify("/tmp/human.jpg")).status, "human");
  assert.equal((await detector.classify("/tmp/leaves.jpg")).status, "not_human");
  assert.equal(loads, 1);
});

test("a failed model load can be retried", async () => {
  let loads = 0;
  const detector = new LocalPersonDetector(async () => {
    loads++;
    if (loads === 1) throw new Error("temporary download failure");
    return async () => [{ label: "person", score: 0.9 }];
  });

  await assert.rejects(() => detector.classify("/tmp/human.jpg"));
  assert.equal((await detector.classify("/tmp/human.jpg")).status, "human");
  assert.equal(loads, 2);
});

test("local human classification requires two-model agreement", async () => {
  let confirmations = 0;
  const primary = async (imagePath: string) => [{
    label: "person",
    score: imagePath.endsWith("maybe.jpg") ? 0.95 : 0.6,
  }];
  const consensus = createConsensusPipeline(primary, async () => {
    confirmations++;
    return async () => [{ label: "person", score: 0.7 }];
  });

  assert.equal(evidenceFromDetections(await consensus("/tmp/maybe.jpg")).status, "not_human");
  assert.equal(evidenceFromDetections(await consensus("/tmp/leaves.jpg")).status, "not_human");
  assert.equal(confirmations, 1, "low-scoring primary detections should not load the confirmer");
});

test("two high-confidence models confirm a human using the lower score", async () => {
  const consensus = createConsensusPipeline(
    async () => [{ label: "person", score: 0.94 }],
    async () => async () => [{ label: "person", score: 0.87 }],
  );
  const evidence = evidenceFromDetections(await consensus("/tmp/human.jpg"));
  assert.equal(evidence.status, "human");
  assert.equal(evidence.confidence, 0.87);
});
