import test from "node:test";
import assert from "node:assert/strict";
import { summarizeDatabaseProtocolLog } from "./sync-protocol-diagnostics.js";

test("summarizes database responses without retaining sensitive payload fields", () => {
  const payload = JSON.stringify({
    cmd: "10017",
    mIntRet: 0,
    transaction: "1784620000000",
    account_id: "sensitive-account",
    data: [{ payload: [{ storage_path: "/mnt/sdcard/private/video.dat" }] }],
  });
  const summary = summarizeDatabaseProtocolLog(
    "[p2p] Handle DATA CONTROL - CMD_DATABASE :",
    [{ stationSN: "camera-serial", payload }],
  );

  assert.match(
    summary ?? "",
    /^protocol database receive cmd=10017 return_code=0 transaction=1784620000000 data_type=array data_entries=1 tables=unknown\(rows=1,invalid_dates=none\) payload_bytes=\d+$/,
  );
  assert.doesNotMatch(summary ?? "", /sensitive-account|sdcard|camera-serial/);
});

test("ignores unrelated P2P logging", () => {
  assert.equal(summarizeDatabaseProtocolLog("Handle DATA CONTROL - CMD_PING", [{}]), null);
  assert.equal(summarizeDatabaseProtocolLog("Handle DATA BINARY - CMD_DATABASE_IMAGE", [{}]), null);
});

test("records malformed database payload arrival without copying its contents", () => {
  const summary = summarizeDatabaseProtocolLog(
    "Handle DATA CONTROL - CMD_DATABASE :",
    [{ payload: "not-json-private-data" }],
  );
  assert.equal(summary, "protocol database receive cmd=unparseable payload_bytes=21");
  assert.doesNotMatch(summary ?? "", /private-data/);
});

test("reports missing date fields by table without retaining row contents", () => {
  const payload = JSON.stringify({
    cmd: "10017",
    mIntRet: 0,
    data: [
      { table_name: "history_record_info", payload: [{ start_time: "2026-07-21 10:00:00" }, { end_time: "2026-07-21 10:02:00" }] },
      { table_name: "record_crop_picture_info", payload: [{ event_time: "2026-07-21 10:00:00" }] },
    ],
  });
  const summary = summarizeDatabaseProtocolLog("Handle DATA CONTROL - CMD_DATABASE :", [{ payload }]);
  assert.match(summary ?? "", /history_record_info\(rows=2,invalid_dates=start_time:1\+end_time:1\)/);
  assert.match(summary ?? "", /record_crop_picture_info\(rows=1,invalid_dates=start_time:1\)/);
});
