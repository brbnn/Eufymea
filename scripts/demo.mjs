// Generate a self-contained, offline copy of the recording browser.
import {readFileSync, writeFileSync} from "node:fs";
import assert from "node:assert/strict";

const read = file => readFileSync(new URL("../apps/frontend/" + file, import.meta.url), "utf8");
const page = read("index.html")
  .replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'">`)
  .replace('<link rel="stylesheet" href="/styles.css" />', () => `<style>${read("styles.css")}
    #nav-live,#sync-btn,#empty-sync-btn,#storage-sync,#pair-phone-link,.library-settings,#selection-download {display:none!important}
  </style>`)
  .replace('<script src="/vendor/hls.min.js"></script>', "")
  .replace('<script src="/compatibility.js"></script>', "")
  .replace('<script src="/app.js"></script>', () => `<script>${read("app.js")}</script>`)
  .replace("<body>",'<body data-demo="true">')
  .replace("Indoor Cam C220","Sample library");
assert(!page.includes('src="/') && page.includes('data-demo="true"') && page.includes("renderRecordings();"));
writeFileSync(new URL("../demo.html",import.meta.url),page);
console.log("Open demo.html in your browser. No network or camera required.");
