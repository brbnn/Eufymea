import assert from "node:assert/strict";
import test from "node:test";
import { configuredCamera, discoverCamera, normalizeCameraSetting, normalizePreset, ptzDirectionValue } from "./camera-controls.js";

test("discovery requires both the configured camera and its own station; list order is irrelevant", () => {
  const camera = (id: string, station: string) => ({ getSerial: () => id, getStationSerial: () => station });
  const other = camera("other", "other-station");
  const expected = camera("wanted", "paired");
  const paired = { getSerial: () => "paired" };
  const wrong = { getSerial: () => "other-station" };
  assert.equal(configuredCamera("wanted", [other], [paired, wrong]), null);
  assert.equal(configuredCamera("wanted", [other, expected], [wrong]), null);
  assert.deepEqual(configuredCamera("wanted", [other, expected], [wrong, paired]), {device: expected, station: paired});
});

test("maps the four PTZ directions to the upstream enum values", () => {
  assert.equal(ptzDirectionValue("left"), 1);
  assert.equal(ptzDirectionValue("right"), 2);
  assert.equal(ptzDirectionValue("up"), 3);
  assert.equal(ptzDirectionValue("down"), 4);
  assert.throws(() => ptzDirectionValue("around"), /direction must be one of/);
});

test("Stop and the discovery deadline both interrupt an unresolved SDK inventory read", async () => {
  const client = { getDevices: () => new Promise<never[]>(() => {}), getStations: async () => [] };
  const stop = new AbortController();
  const pending = discoverCamera(client, "wanted", stop.signal);
  stop.abort(new Error("Owner stopped fetch"));
  await assert.rejects(pending, /Owner stopped fetch/);
  await assert.rejects(discoverCamera(client, "wanted", undefined, 15), /discovery deadline/);
});

test("validates boolean and bounded numeric camera settings", () => {
  assert.deepEqual(normalizeCameraSetting("motionTracking", true), {
    name: "motionTracking",
    value: true,
  });
  assert.deepEqual(normalizeCameraSetting("speakerVolume", 75), {
    name: "speakerVolume",
    value: 75,
  });
  assert.deepEqual(normalizeCameraSetting("videoStreamingQuality", 3), {
    name: "videoStreamingQuality",
    value: 3,
  });
  assert.throws(() => normalizeCameraSetting("speakerVolume", 101), /0 to 100/);
  assert.throws(() => normalizeCameraSetting("autoNightvision", 1), /true or false/);
  assert.throws(() => normalizeCameraSetting("unknown", true), /unsupported/);
});

test("normalizes user-facing preset numbers", () => {
  assert.equal(normalizePreset(1), 0);
  assert.equal(normalizePreset(4), 3);
  assert.throws(() => normalizePreset(0), /1 to 4/);
});
