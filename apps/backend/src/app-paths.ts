import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..");
export const BACKEND_DIR = path.join(PROJECT_ROOT, "apps", "backend");
// Test workers must never reconcile a simulated camera against the user's library.
const storageRoot = process.env.NODE_TEST_CONTEXT
  ? fs.mkdtempSync(path.join(os.tmpdir(), "eufymea-test-storage-")) : BACKEND_DIR;
if (storageRoot !== BACKEND_DIR) process.once("exit", () => fs.rmSync(storageRoot, {recursive:true, force:true}));
export const APP_DATA_DIR = path.join(storageRoot, "data");
export const APP_DOWNLOADS_DIR = path.join(storageRoot, "downloads");
export const APP_MODELS_DIR = path.join(APP_DATA_DIR, "models");
export const HLS_VENDOR_FILE = path.join(PROJECT_ROOT, "node_modules", "hls.js", "dist", "hls.min.js");
