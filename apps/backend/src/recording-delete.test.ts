import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDatabaseDeletePayload,
  DATABASE_DELETE_COMMAND,
  deleteDayConfirmation,
  isValidDayKey,
  normalizeFailedDeleteIds,
} from "./recording-delete.js";

test("validates real calendar day keys and builds an exact confirmation", () => {
  assert.equal(isValidDayKey("2026-07-20"), true);
  assert.equal(isValidDayKey("2026-02-30"), false);
  assert.equal(isValidDayKey("20-07-2026"), false);
  const token = deleteDayConfirmation("2026-07-20", [{ record_id: 1 }, { record_id: 2 }], "sync1");
  assert.equal(token, deleteDayConfirmation("2026-07-20", [{ record_id: 2 }, { record_id: 1 }], "sync1"));
  assert.notEqual(token, deleteDayConfirmation("2026-07-20", [{ record_id: 1 }, { record_id: 3 }], "sync1"));
  assert.notEqual(token, deleteDayConfirmation("2026-07-20", [{ record_id: 1, starred: true }, { record_id: 2 }], "sync1"));
  assert.notEqual(token, deleteDayConfirmation("2026-07-20", [{ record_id: 1 }, { record_id: 2 }], "sync2"));
});

test("builds the C220 database-delete payload without using the format command", () => {
  const payload = buildDatabaseDeletePayload("admin-1", [123, 456], 999) as any;
  assert.equal(payload.cmd, 1306);
  assert.equal(payload.payload.cmd, DATABASE_DELETE_COMMAND);
  assert.notEqual(payload.payload.cmd, 1029);
  assert.equal(payload.payload.table, "history_record_info");
  assert.equal(payload.payload.transaction, "999");
  assert.deepEqual(payload.payload.payload, [{ id: 123 }, { id: 456 }]);
});

test("normalizes failed IDs but rejects a malformed delete response", () => {
  assert.deepEqual(normalizeFailedDeleteIds([]), []);
  assert.deepEqual(normalizeFailedDeleteIds("[]"), []);
  assert.deepEqual(normalizeFailedDeleteIds([{ id: "123" }, 456, { id: 123 }]), [123, 456]);
  assert.equal(normalizeFailedDeleteIds(undefined), null);
  assert.equal(normalizeFailedDeleteIds([{ nope: 123 }]), null);
});
