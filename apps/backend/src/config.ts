import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_DOWNLOADS_DIR } from "./app-paths.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const HOST = "127.0.0.1";
export const PORT = Number(process.env.PORT ?? 4173);
export const FRONTEND_DIR = path.resolve(__dirname, "../../frontend");

export const DEFAULT_SETTINGS = {
  download_path: APP_DOWNLOADS_DIR,
  // The C220 streams one recording at a time; parallel jobs would just stack up
  // behind the camera mutex holding 7-minute timeouts each.
  max_parallel_downloads: 1,
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
};
