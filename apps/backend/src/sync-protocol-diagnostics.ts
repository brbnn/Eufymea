function singleLine(value: unknown, limit = 240): string {
  return String(value ?? "unknown").replace(/\s+/g, " ").trim().slice(0, limit);
}

function dataSummary(data: unknown): string {
  if (Array.isArray(data)) return `data_type=array data_entries=${data.length}`;
  if (typeof data === "string") return `data_type=string data_bytes=${Buffer.byteLength(data)}`;
  if (data === null) return "data_type=null";
  return `data_type=${typeof data}`;
}

function tableSchemaSummary(data: unknown): string {
  if (!Array.isArray(data)) return "tables=unavailable";
  const summaries = data.map((entry) => {
    if (entry === null || typeof entry !== "object") return "unknown(rows=invalid)";
    const block = entry as Record<string, unknown>;
    const table = singleLine(block.table_name ?? "unknown", 80);
    const rows = Array.isArray(block.payload) ? block.payload : [];
    const requiredDates = table === "history_record_info"
      ? ["start_time", "end_time"]
      : table === "record_crop_picture_info"
        ? ["event_time", "start_time"]
        : [];
    const invalid = requiredDates
      .map((field) => {
        const count = rows.filter((row) => {
          if (row === null || typeof row !== "object") return true;
          const value = (row as Record<string, unknown>)[field];
          return typeof value !== "string" || value.length === 0;
        }).length;
        return count > 0 ? `${field}:${count}` : null;
      })
      .filter((value): value is string => value !== null);
    return `${table}(rows=${rows.length},invalid_dates=${invalid.length > 0 ? invalid.join("+") : "none"})`;
  });
  return `tables=${summaries.join(";") || "empty"}`;
}

/**
 * Reduce the upstream P2P logger's CMD_DATABASE entry to non-sensitive protocol
 * facts. Full payloads can contain account IDs and recording paths, so they are
 * deliberately never returned from here.
 */
export function summarizeDatabaseProtocolLog(message: unknown, args: unknown[], bareReceipt?: (transaction: string) => void): string | null {
  const text = String(message ?? "");
  if (!/CMD_DATABASE(?:\s*:|\s+-\s+Error)/.test(text)) return null;

  const details = args.find((arg) => arg !== null && typeof arg === "object") as Record<string, unknown> | undefined;
  const payload = details?.payload;
  if (typeof payload === "string") {
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (parsed.cmd == null && parsed.data === undefined &&
        (typeof parsed.transaction === "string" || Number.isSafeInteger(parsed.transaction)) &&
        (parsed.mIntRet === 0 || parsed.mIntRet === "0")) bareReceipt?.(String(parsed.transaction));
      return [
        "protocol database receive",
        `cmd=${singleLine(parsed.cmd)}`,
        `return_code=${singleLine(parsed.mIntRet)}`,
        `transaction=${singleLine(parsed.transaction ?? "none")}`,
        dataSummary(parsed.data),
        tableSchemaSummary(parsed.data),
        `payload_bytes=${Buffer.byteLength(payload)}`,
      ].join(" ");
    } catch {
      return `protocol database receive cmd=unparseable payload_bytes=${Buffer.byteLength(payload)}`;
    }
  }

  if (text.includes("- Error")) {
    const error = details?.error as Record<string, unknown> | undefined;
    const stackHead = typeof error?.stacktrace === "string" ? error.stacktrace.split("\n").slice(0, 3).join(" | ") : "unavailable";
    return `protocol database parser_error error=${singleLine(error?.message ?? "unknown")} stack=${singleLine(stackHead, 500)}`;
  }

  return "protocol database receive cmd=unknown payload_bytes=unknown";
}
