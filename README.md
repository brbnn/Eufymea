# Eufymea

Find the person at the door without scrolling through a day of moving leaves.
Eufymea runs on a Windows PC. Browse recordings there or on a paired phone
on your home Wi-Fi.

**Tested hardware: one standalone Eufy Indoor Cam C220 with a microSD card.**
For other Eufy cameras this repository is a **starting point**. You may need
to adapt the code for your model, firmware or storage setup. Start with the
[Camera Compatibility Wizard](#camera-compatibility-wizard) before trying to sync.

**Community preview · unofficial · one camera per installation.** No camera
firmware changes, RTSP server or cloud recording subscription required.
A Eufy account and internet access for authentication **are** required.
Not affiliated with or endorsed by Eufy or Anker.

![Desktop recording browser with sample illustrations](docs/desktop.png)

[Phone layout](docs/phone.png) · [Compatibility](#compatibility) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Architecture](docs/ARCHITECTURE.md)

## Try it without a camera

From the extracted folder, run `node scripts/demo.mjs`, then open **demo.html**.
No npm install, login or server required. It uses the real library interface
with illustrated examples. Try **Filters → All recordings** (18 instead of 12),
star a clip, or select across dates. Stars reset on reload. Video, live view,
downloads, pairing and cleanup are not simulated.

## Set up the app

1. Use a private, writable folder on a trusted PC. Install [Node.js](https://nodejs.org/)
   (22.12 or newer; tested with Node 24 on Windows). Set up the camera and
   SD recording in the vendor app first. Put the PC and camera on the same LAN.
2. Open PowerShell in this folder. Run the following **once** on a fresh copy:

   ```powershell
   npm.cmd ci
   Copy-Item .env.example .env
   notepad .env
   ```

3. Enter your Eufy email, password, account country (two letters, e.g. GB),
   language and a trusted device name. **For the wizard, leave both camera
   fields blank.** For the C220 recording browser, enter the camera serial
   number as `EUFY_DEVICE_ID`. Quote passwords containing # or spaces. For
   `EUFY_CAMERA_LAN_IP`, use the **camera's** private IPv4 address from
   your router; leave blank to try automatic discovery. Save as `.env`,
   not `.env.txt`. Don't change the deletion setting to get started.
4. Run `npm.cmd start` and open [the dashboard](http://127.0.0.1:4173/).
   Choose **Check a camera** for the wizard, or **Sync** for a configured
   C220. The first connection may take a few minutes. The default
   filter shows camera-confirmed human events, not general motion.
5. Click a clip to inspect it. Fetch it to save a validated MP4 on the PC.
   Use **Save to this device** for a separate copy. **Download settings**
   changes the PC folder for future fetches. Stop live view before syncing.

Close the server with Ctrl+C. For later runs, you can also double-click
`Start-Eufymea.cmd`. The PC must be awake and the server running to use the
dashboard, **not** for the camera to keep recording to its card.

## Camera Compatibility Wizard

On the **PC**, open **Recordings → Check a camera → Find cameras**. Discovery
contacts Eufy using your account. Choose a standalone camera and press
**Run read-only check**. No serial number needed. A linked HomeBase camera
or unclear ownership is intentionally blocked.

The wizard checks local connectivity, microSD status and a recording index
reply from that camera. It doesn't fetch clips, move the camera, change
settings or switch the recording library. **Confirmed** means only that the
index responded, even if it had zero recordings. **Unconfirmed** means there
wasn't enough evidence. Neither result establishes playback or deletion support.
The wizard itself was tested with synthetic devices, not physical hardware.

For another model, use a separate checkout and leave deletion **off**.
Start with [the architecture](docs/ARCHITECTURE.md) and
[camera checks](apps/backend/src/compatibility.ts). Verify discovery, event
fields, thumbnails and playback independently using synthetic fixtures.
Don't bypass identity or storage checks to force a match.

## Compatibility

| Setup | Evidence |
|---|---|
| Standalone Indoor Cam C220, one 4.x firmware build, microSD | Original installation: sync, human tags, thumbnails, MP4 fetch/playback, live view, pan/tilt and reviewed deletion. Community copy tested with fixtures, not a second camera. |
| Windows PC, modern Chromium browser | Primary target. No signed installer. |
| Android Chrome on home Wi-Fi | Optional HTTPS access. Each paired browser keeps its own credential. |
| HomeBase, other models/firmware, iOS, macOS, Linux, Pi | Unverified. Do not enable cleanup on untested equipment. |

Two-factor and CAPTCHA challenges are not handled by this preview's UI.
If sign-in stalls, stop and see [troubleshooting](docs/TROUBLESHOOTING.md).
Do not turn off account protection. Do not reuse the installation for another
camera or account: give each its own folder, state and downloads.

## Storage and deletion

**Deletion is off by default.** Starred clips are excluded from Eufymea
cleanup. A star does not prevent the camera overwriting its own SD card.
Export important footage separately. Test playback before relying on an export.

To opt in on a verified camera, stop the server, set
`EUFYMEA_ALLOW_DELETE=1` in `.env` and restart. This also enables cleanup
for the paired browser. Test first with disposable recordings.

- Select clips across dates to review **only those clips**.
- **Manage storage → Review cleanup** includes the whole chosen camera day,
  even motion hidden by the current filters. Check the counts before confirming.
- Cleanup targets both camera entries and reviewed managed PC copies. Separate
  exports are not included. It cannot be undone. An interrupted job may have
  partially completed. Check status and sync the affected day; do not blindly retry.
  Disabling deletion also pauses pending local cleanup.

## Optional phone access

On a trusted network, reserve the **PC's** Wi-Fi IPv4 address. With OpenSSL
available (Git for Windows includes it), run `node scripts/enable-phone.mjs PC_IP`
once, replacing PC_IP with that address. Restart Eufymea. On the PC, open
[Pair a phone](http://127.0.0.1:4173/phone-access).

This requires trusting your installation's own CA on Android. Skip phone access
if you aren't comfortable adding a CA. Transfer only the public certificate
over a trusted channel, verify its fingerprint, and follow the setup page.
Never share private keys, ignore certificate warnings or forward ports.
Use the HTTPS address shown there on Wi-Fi. Generate one fresh code **on the PC**
and enter it on the phone (one use, ten minutes). Pairing another browser
doesn't disconnect existing ones. Each has full library and camera access.
The PC remembers pairings until revoked. Opening the dashboard renews the
secure cookie for up to 400 days. A separate app profile, cleared site data,
address change or browser expiry can require a fresh code. If a device is
lost, use **Disconnect all paired browsers** on the PC and pair trusted ones again.

## Privacy and contributing

Local video storage does not mean fully offline. The client contacts Eufy for
account, device and notification services. Optional laptop classification
downloads models from Hugging Face on first use. Dependencies include FFmpeg,
which is fetched during installation. The local dashboard trusts users of your
PC. Keep the installation private: credentials in `.env`, account tokens,
thumbnails, pairing keys and logs in `apps/backend/data/`, and recordings
in `apps/backend/downloads/` or your chosen folder are **not a public backup**.
Never share a copy of your working directory.

**Reporting is optional.** Choose **Preview report** and check the exact text
before copying. By default only three fixed messages are possible. No names,
serials, firmware, paths, network details, recording counts or logs are included.
You can opt in to a fixed model family label. This can make the report more
identifiable. The app does not submit reports.

Clipboard history may sync. A public GitHub issue identifies your posting
account. If that is a concern, don't post. Otherwise use the
[compatibility template](.github/ISSUE_TEMPLATE/compatibility.md) and paste
only the generated text. No screenshots, logs or additional details.
Read [AGENTS.md](AGENTS.md) before adapting this project with coding agents.

## Licence

Eufymea is free software licensed under the [GNU General Public License,
version 3 only](LICENSE) (`GPL-3.0-only`). It comes without warranty.
See [third-party notices](THIRD_PARTY.md) for components with their own licences.
