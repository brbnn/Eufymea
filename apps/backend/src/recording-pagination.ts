export function compactCameraTime(value: Date): string | null {
  if (!Number.isFinite(value.getTime())) return null;
  const pad = (part: number) => String(part).padStart(2, "0");
  // QUERY_LOCAL returns timestamps with no offset. eufy-security-client parses
  // them as local Date values, and the camera expects that same wall-clock time
  // back as the next-page cursor (verified in the C220 packet capture).
  return `${value.getFullYear()}${pad(value.getMonth() + 1)}${pad(value.getDate())}${pad(value.getHours())}${pad(value.getMinutes())}${pad(value.getSeconds())}`;
}

export function nextRecordingCursor(
  records: Array<{ history?: { start_time?: Date | string | number } }>,
  currentCursor: string,
): string | null {
  let oldest = Number.POSITIVE_INFINITY;
  for (const record of records) {
    const raw = record.history?.start_time;
    const time = raw instanceof Date ? raw.getTime() : new Date(raw ?? Number.NaN).getTime();
    if (Number.isFinite(time) && time < oldest) oldest = time;
  }
  if (!Number.isFinite(oldest)) return null;
  const cursor = compactCameraTime(new Date(oldest));
  return cursor && cursor !== currentCursor ? cursor : null;
}
