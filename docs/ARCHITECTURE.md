# How Eufymea works

The PC serves the dashboard and communicates with one standalone camera.
Browsers never need the Eufy password. Authentication and device discovery
use Eufy services; the session requests a direct LAN connection to the camera.
This is not a generic RTSP player, a hosted service or an offline firmware mod.

| Start here | Responsibility |
|---|---|
| `apps/backend/src/server.ts` | Loopback HTTP, API, server-sent events, talkback socket and optional phone listener |
| `phone-access.ts` | Separate HTTPS listener, browser pairing, origin policy and revocation |
| `eufy-runtime.ts` | Camera discovery, serialised sessions, catalogue, saved files, live and cleanup coordination |
| `recording-query.ts`, `recording-pagination.ts` | Single-day queries and advancing pages without stopping at the first 20 |
| `person-detection.ts` | Camera evidence and separate, optional local inference |
| `store.ts`, `recording-download.ts`, `saved-playback.ts` | Download jobs, media validation and ranged playback |
| `recording-delete.ts` | Review identity, exact selection and input checks |
| `live-stream.ts`, `camera-controls.ts` | Live media pipeline, discovery and control validation |
| `apps/frontend/` | Shared web interface. No frontend build or CDN required |

### Following a recording

1. Library reads use the local catalogue. Sync explicitly requests camera
   inventory. A page is not proof of a complete day. Stop preserves progress.
2. The camera filter accepts a camera person tag or matching Eufy person
   notification. A laptop estimate alone never qualifies. All recordings
   includes ordinary motion. The camera owner's detection settings still apply.
3. Fetch streams one clip at a time. FFmpeg packages and checks playback;
   some recordings may have video without audio. Streaming isn't an export.
4. Cleanup reviews bind IDs, protected status and managed file identities.
   The job records approval before issuing a camera command. A receipt is not
   proof of removal. Recheck inventory before local cleanup. Never infer
   reclaimed SD space from a smaller event count.

### Extending it

Start with read-only discovery, then a single known day and thumbnail.
Verify IDs, local dates, duplicates, empty results and more than 20 clips.
Treat live, pan/tilt, saved media and deletion as separate capabilities.
Do not assume a camera and HomeBase have the same station identifier or
commands. Test with synthetic fixtures first. A working live stream says
nothing about access to stored recordings.

The project pins the client and applies a small patch at install. Keep a
hardware baseline before changing either. An upstream device listing alone
isn't evidence this app supports a device.
