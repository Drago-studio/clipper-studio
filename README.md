# Clipper Studio

A local tool for capturing YouTube Live or Twitch streams and turning high-energy moments into vertical Shorts. It can search YouTube Live, make clips, and optionally publish them to YouTube and a Facebook Page on a schedule.

## Run it

Double-click `Start Clipper.cmd` (or run `node server.js` from this folder):

```powershell
node server.js
```

Then open `http://127.0.0.1:4173` in Chrome or Edge (`Start Clipper.cmd` starts everything hidden and opens the page automatically). `npm start` also works if npm is installed. Live-link capture requires `yt-dlp` installed and available in `PATH` (`pip install yt-dlp` if it is missing); set `YT_DLP_PATH` if its executable is elsewhere. YouTube may fetch yt-dlp's JavaScript helper from npm on first capture.

Clipper Studio also starts and stops Cloudflare Tunnel (`cloudflared`) automatically inside the same app—no second PowerShell window is required. Quick Tunnels (`trycloudflare.com`), Named Tunnels, and Tunnel Tokens can be configured in the **Cloudflare Tunnel (single app)** section; set `CLOUDFLARED_PATH` if `cloudflared.exe` is in a custom location.

On Windows, `start-clipper-hidden.ps1` launches the local server without a console window and avoids starting a second copy if the server is already listening. A shortcut to it in the current user's Startup folder starts Clipper at sign-in. Once autonomous mode has been enabled and saved in Clipper, its settings resume whenever the server launches.

## Capture a live stream

1. Paste a YouTube Live or Twitch channel link and choose **Capture live**. Clipper requests the available replay from the stream start, then continues recording live.
2. Choose **Stop & find clips** whenever you want to search the captured history. If the stream ends or reaches the 25 GB cap, Clipper finalizes and scans automatically.
3. Review the suggested moments, adjust the cut, and export a Short or ZIP.

Saved MP4, MOV, and WebM VODs are still supported, up to 25 GB; live captures have the same 25 GB cap. Twitch backfill depends on the channel's replay being available; without it, capture may begin at the available live point.

Every exported clip is capped at 30 seconds. The limit is enforced in the UI, export endpoints, and encoder.

## Run autonomously

1. In Google Cloud, enable **YouTube Data API v3**, create an API key, and create a Web application OAuth client with the exact redirect URI shown in Clipper's automation panel.
2. Paste the API key, OAuth client ID, and client secret into the panel. Save, then choose **Connect YouTube** and approve the upload permission.
3. Choose the search interval, capture length, clip length, upload count, and privacy level. Save and choose **Start autonomous mode**.

Clipper searches active YouTube Live results for `GTA`, ordered by concurrent viewers, and restricts discovery to streams marked Creative Commons. It captures a short window from the live point, ranks audio peaks and rising energy, creates portrait MP4 clips, adds source attribution, and uploads them through the connected account without subscriber notifications. It skips streams it already uploaded from and limits automated uploads to 90 attempts per Pacific calendar day. The server must stay running; enabled mode resumes when the app starts again. Settings, OAuth client credentials, and tokens are stored locally in `.clipper-data/autonomy.json` (ignored by Git). Keep that file private; set `CLIPPER_DATA_DIR` to use a different writable directory.

## Facebook Reels setup

Facebook publishing is optional and targets a Facebook Page. Meta's Reels Publishing API does not publish to personal profiles; Page Reels are public. Clipper uses the same vertical MP4 clip for YouTube and Facebook and keeps every clip at or below 30 seconds. Meta currently limits API-published Reels to 30 per Page in a moving 24-hour period, which Clipper also enforces locally.

1. Create a Meta developer app and add Facebook Login. While the app is in development mode, add your Facebook account as an app administrator, developer, or tester, and make sure that account has the Page's **Create content** task.
2. In the Meta app's Facebook Login settings, add the exact redirect URI shown in Clipper under **Valid OAuth Redirect URIs**.
3. Request `pages_show_list`, `pages_read_engagement`, and `pages_manage_posts` permissions. In Clipper, enter the Meta App ID and App Secret, save, choose **Connect Facebook Page**, grant access, and select the Page to publish to.
4. When autonomous mode runs, each completed clip will be uploaded to YouTube and published as a public Reel on the selected Facebook Page. Disconnect Facebook to stop Facebook publishing while leaving YouTube connected.

Meta may require App Review and Advanced Access for people outside the app's roles. Reels publishing requires a Page access token from a person with the Page's **CREATE_CONTENT** task. See Meta's [Reels Publishing API guide](https://developers.facebook.com/documentation/video-api/guides/reels-publishing) and [Page videos permissions](https://developers.facebook.com/docs/graph-api/reference/page/videos).

Autonomous picks are audio-based; Clipper does not recognize GTA events or understand spoken words. Creative Commons discovery and attribution do not replace checking that the stream and game content can be reused under their applicable terms.

The picker ranks loud bursts and rising audio across each clip. It also scores the first 3 seconds for an audio hook using a quick rise or a strong peak. It does not transcribe or understand spoken words, and it cannot recognize GTA events by meaning. Manual mode lets you preview each pick; autonomous mode publishes its top audio scores without review.

The server binds only to `127.0.0.1`. Captures and exports stay on this computer. Use streams you own or have permission to edit.
