import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRecordingDatabaseLatestPayload,
  buildRecordingDatabasePagePayload,
  RECORDING_DATABASE_OUTER_COMMAND,
} from "./recording-query.js";

test("recording database warm-up uses a synthetic CMD 1350 payload", () => {
  assert.equal(RECORDING_DATABASE_OUTER_COMMAND, 1350);
  assert.deepEqual(buildRecordingDatabaseLatestPayload("account", "100000000000001"), {
    account_id: "account",
    cmd: 1306,
    mChannel: 0,
    mValue3: 0,
    payload: {
      cmd: 10013,
      table: "history_record_info",
      transaction: "100000000000001",
    },
  });
});

test("recording page query uses a synthetic single-day payload", () => {
  assert.deepEqual(buildRecordingDatabasePagePayload({
    accountId: "account",
    table: "history_record_info",
    count: 20,
    startDate: "20000101",
    endDate: "20000102",
    cursor: "0",
    transaction: "1000000000002",
  }), {
    account_id: "account",
    cmd: 1306,
    mChannel: 0,
    mValue3: 0,
    payload: {
      table: "history_record_info",
      cmd: 10017,
      payload: {
        count: 20,
        start_date: "20000101",
        end_date: "20000102",
        start_time: "0",
        event_type: 0,
        ai_type: 0,
        storage_cloud: -1,
        trigger_type: 0,
        detection_type: 0,
        flag: 0,
      },
      transaction: "1000000000002",
    },
  });
});
