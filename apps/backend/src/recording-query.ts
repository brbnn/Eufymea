export const RECORDING_DATABASE_OUTER_COMMAND = 1350;
export const RECORDING_DATABASE_WRAPPER_COMMAND = 1306;
export const RECORDING_DATABASE_LATEST_COMMAND = 10013;
export const RECORDING_DATABASE_QUERY_COMMAND = 10017;

export function buildRecordingDatabaseLatestPayload(accountId: string, transaction: string): object {
  return {
    account_id: accountId,
    cmd: RECORDING_DATABASE_WRAPPER_COMMAND,
    mChannel: 0,
    mValue3: 0,
    payload: {
      cmd: RECORDING_DATABASE_LATEST_COMMAND,
      table: "history_record_info",
      transaction,
    },
  };
}

export function buildRecordingDatabasePagePayload(input: {
  accountId: string;
  table: string;
  count: number;
  startDate: string;
  endDate: string;
  cursor: string;
  transaction: string;
}): object {
  return {
    account_id: input.accountId,
    cmd: RECORDING_DATABASE_WRAPPER_COMMAND,
    mChannel: 0,
    mValue3: 0,
    payload: {
      table: input.table,
      cmd: RECORDING_DATABASE_QUERY_COMMAND,
      payload: {
        count: input.count,
        start_date: input.startDate,
        end_date: input.endDate,
        start_time: input.cursor,
        event_type: 0,
        ai_type: 0,
        storage_cloud: -1,
        trigger_type: 0,
        detection_type: 0,
        flag: 0,
      },
      transaction: input.transaction,
    },
  };
}
