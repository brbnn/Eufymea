import { createHash } from "node:crypto";
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

export const DATABASE_DELETE_OUTER_COMMAND = 1350;
export const DATABASE_COMMAND = 1306;
export const DATABASE_DELETE_COMMAND = 10001;

export function isValidDayKey(day: string): boolean {
  if (!DAY_KEY.test(day)) return false;
  const parsed = new Date(`${day}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

export function selectedDeleteIds(value: unknown): Set<number> {
  if (!Array.isArray(value) || !value.length || value.length > 2000 ||
      value.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(value).size !== value.length) {
    throw new Error("Choose 1–2,000 distinct recordings.");
  }
  return new Set(value);
}

export function deleteDayConfirmation(day: string, records: Array<{ record_id: number; starred?: boolean; downloaded_path?: string | null; storage_path?: string; start_time?: string; cameraHuman?: boolean }>, syncedAt: string | null, selected?: Set<number>): string {
  return createHash("sha256").update(JSON.stringify([day, syncedAt,
    [...records].sort((a,b) => a.record_id - b.record_id).map(r =>
      [r.record_id, !!r.starred, r.downloaded_path ?? null, r.storage_path, r.start_time, !!r.cameraHuman]),
    selected ? [...selected].sort((a,b) => a-b) : null,
  ])).digest("hex");
}

export function buildDatabaseDeletePayload(
  adminUserId: string,
  recordIds: number[],
  transaction = Date.now(),
): Record<string, unknown> {
  return {
    account_id: adminUserId,
    cmd: DATABASE_COMMAND,
    mChannel: 0,
    mValue3: 0,
    payload: {
      cmd: DATABASE_DELETE_COMMAND,
      payload: recordIds.map((id) => ({ id })),
      table: "history_record_info",
      transaction: String(transaction),
    },
  };
}

/**
 * The library declares failed_delete as an array, but some firmware versions
 * serialize empty arrays as the string "[]". A malformed response returns null
 * so callers fail closed instead of treating an unknown result as success.
 */
export function normalizeFailedDeleteIds(value: unknown): number[] | null {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(candidate)) return null;

  const ids: number[] = [];
  for (const entry of candidate) {
    const raw = typeof entry === "object" && entry !== null && "id" in entry
      ? (entry as { id: unknown }).id
      : entry;
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    ids.push(id);
  }
  return [...new Set(ids)];
}
