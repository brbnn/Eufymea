# Troubleshooting

| Symptom | First check |
|---|---|
| Install failed | Use Node 22.12+ and npm in a writable local folder. Run `npm.cmd ci` with dev dependencies. Check the FFmpeg download and the patch-package success line. Do not ignore a failed patch. |
| Dashboard unavailable | Start with `npm.cmd start` from the extracted project. Check the terminal. Don't launch a second copy, kill unrelated Node processes or change the host to a public address. |
| Camera idle | Normal before the first Sync or Live request. Sync is separate from fetching a video. |
| Missing settings or camera not found | Check the .env filename, country registered with Eufy, serial, camera IP and network isolation. Restart after edits. Account verification or CAPTCHA can prevent discovery. Stop repeated retries; this preview has no challenge UI. |
| Only a few clips | Clear filters and compare a known date. Look for an incomplete sync. Sync checks recent days; changing a library filter doesn't query a new day. |
| No human results | Try All recordings. Ordinary motion isn't a camera human tag. Laptop AI uses a separate filter and can require a substantial model download. |
| Stalled thumbnails or fetch | Stop Live, let the current camera operation finish, then retry one clip. Use Stop before retrying. Do not rename a raw capture to .mp4. |
| Missing recording after a fetch | Check Downloads and Download settings on the PC. Fetch into app and Save to this device are two distinct actions. |
| Cleanup unavailable | Deletion defaults off. A protected clip, incomplete day, changed selection or active job also blocks cleanup. Never unstar an important clip to test it. |
| Interrupted cleanup | Inspect the camera in its own app. With cleanup enabled, sync the affected day to reconcile existing approval. Never resubmit just because the browser disconnected. |
| Phone cannot reach the PC | Use the HTTPS URL displayed on the PC, not localhost. Check Wi-Fi, PC sleep, certificate trust, reserved address and firewall. Never expose the dashboard to the internet. |
| Pairing asks again | The cookie lasts up to 30 days; a different profile or host can lose access. Check the original browser first. A successful new pairing replaces the old one. |
| Forbidden generating a code | Open http://127.0.0.1:4173/phone-access on the PC directly. Use a fresh page. The Wi-Fi listener can't issue codes. |
| Code rejected | Only the newest code works. It expires on use, after ten minutes, five failed attempts or a server restart. Never post a code in a bug report. |

To report a problem, include the app version, device model, firmware, OS,
storage type and a short description of the step that failed. Do not attach
raw logs, packet captures, .env, persistent.json, recordings or pairing files.
