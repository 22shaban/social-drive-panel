# Project Context — social-drive-panel

Single source of truth for architecture, browser storage, auth model, and the integration contract with `22shaban/social-drive-poster`. Read this before changing code.

## 1. Purpose & hosting

- **Public GitHub repo:** `22shaban/social-drive-panel` (deploys directly from `main` branch, root `/`).
- **Live URL:** `https://22shaban.github.io/social-drive-panel/` (HTTPS enforced).
- **Stack:** zero-build static HTML, CSS, and vanilla JavaScript ES modules — no bundler, no npm runtime deps, no backend server.
- **PWA:** installable via `manifest.webmanifest` (includes SVG + `192x192` PNG + `512x512` PNG + `512x512` maskable PNG) and offline app-shell caching via `sw.js` (`offline.html` fallback).
- **Zero secrets in repo:** all personal identifiers and optional tokens live solely in the user's browser.

## 2. Module map

| Path | Responsibility |
| --- | --- |
| `index.html` | App shell for Compose, Queue, Settings views, inline SVG icon sprite, dialogs (`presetDialog`, `confirmDialog`, `logDialog`, `sidecarDialog`, `previewDialog`), Google Identity Services script tag. |
| `styles.css` | Off-white light default theme + flat dark alternate (`[data-theme="dark"]`), mobile bottom nav, desktop sidebar, accessible switches/dialogs/badges. |
| `manifest.webmanifest` | PWA metadata, icons (`icon.svg`, `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`), shortcuts (`./#compose`, `./#queue`). |
| `sw.js` | Offline app-shell service worker (`CACHE_PREFIX = 'social-drive-panel-shell-'`, `CACHE_NAME = '...v9'`). Calls `skipWaiting()` on install and caches only same-origin GETs in `APP_SHELL`; ignores cross-origin, `Authorization`, and `Range` requests. |
| `offline.html` | Offline navigation fallback page. |
| `icons/` | App icons: `icon.svg`, `icon-192.png` (192x192), `icon-512.png` (512x512), `icon-maskable-512.png` (512x512 with 76% centered safe-zone padding). `index.html` sets `apple-touch-icon` to `icons/icon-192.png`. |
| `js/storage.js` | `localStorage` persistence for settings, presets (`isDefault`, `defaultScheduleTime`), Compose drafts (`sdp.composeDraft.v1`), and queue metadata cache; validation helpers; hashtag/tag normalization; JSON backup export/import; wipe local data. |
| `js/auth.js` | Google Identity Services (GIS) OAuth2 token client. Access token held strictly in module memory (~1h expiry), click-initiated only, countdown ticker, 401 expiry helper. |
| `js/drive.js` | Google Drive v3 REST helpers: folder discovery, pagination, collision-safe filenames, 8 MiB resumable chunked uploads (`308` resume + retry), sidecar upload, `uploadCoverImage` (`<stem>.jpg`), text read, `updateTextFile` in-place JSON updates, move, delete video + paired sidecars/logs, `retryFailedItem`. |
| `js/github.js` | Optional GitHub Actions REST client (`api.github.com`, API version `2022-11-28`): connection test, `workflow_dispatch` with stringified inputs, latest 5 runs list. |
| `js/compose.js` | Compose view controller: 1–5 clip batch queue strip + thumbnails, MP4/MOV preview + metadata analysis (YouTube Shorts & Instagram Reels checks), cover frame capture (`thumb_offset` ms + optional `<stem>.jpg` upload), auto-stagger scheduling (`3h`/`6h`/`12h`/`24h`), live side-by-side platform preview modal, target folder selection, rich `.json` sidecar form + counters, presets, sequential upload + sidecar recovery + single workflow trigger. |
| `js/queue.js` | Queue & History view controller: cached + live 5-folder view, search/filter, bulk Retry/Delete + `Keep .error.log` toggle, in-place `.json` sidecar editor modal, `.json` + legacy `.txt` summaries, `posted/` Shorts/Instagram links + ID copy, `.error.log` modal, Run Workflow Now + latest 5 runs, sanitized `getDiagnostics()`. |
| `js/app.js` | App bootstrap, hash routing (`#compose`, `#queue`, `#settings`), session badge, Settings form + connection tests, backup export/import, Clear Local Data, install prompt, service worker registration. |

## 3. Contract with `22shaban/social-drive-poster`

All publishing credentials and execution live in the private backend repository `22shaban/social-drive-poster`. This panel interacts with it only through Google Drive and GitHub Actions REST APIs.

### Drive folder structure

Under the user-configured `SocialAutoPost` root folder ID (`GOOGLE_DRIVE_ROOT_FOLDER_ID` in poster):

| Folder | Role |
| --- | --- |
| `post-all` | Queue target for YouTube + Instagram |
| `youtube` | Queue target for YouTube only |
| `instagram` | Queue target for Instagram only |
| `posted` | Destination after all original targets succeed |
| `failed` | Destination for permanent failures (with `<video.name>.error.log`) |

### Rich `.json` sidecar schema

Uploaded alongside `<stem>.mp4`/`.mov` as `<stem>.json` (UTF-8 JSON):

```json
{
  "title": "Optional YouTube title (<= 100 chars)",
  "description": "Base YouTube description and Instagram caption",
  "hashtags": ["gta6", "rockstar"],
  "youtube": {
    "privacy": "public",
    "category_id": "22",
    "tags": ["tag1", "two words"],
    "publish_at": null,
    "made_for_kids": false,
    "has_paid_product_placement": false,
    "contains_synthetic_media": false
  },
  "instagram": {
    "media_type": "REELS",
    "share_to_feed": true,
    "trial_reel": false,
    "thumb_offset": null
  },
  "earliest_publish_utc": null
}
```

- Hashtags strip leading `#`, remove whitespace, dedupe case-insensitively. Poster appends all hashtags to YouTube description (<= 5,000 chars), merges `youtube.tags` + hashtags within ~500 chars, and appends at most the first **5** hashtags to Instagram caption (<= 2,200 chars).
- Timestamps (`youtube.publish_at`, `earliest_publish_utc`) are converted from device-local `datetime-local` input to UTC ISO-8601 `...Z`.
- For `STORIES`, `share_to_feed`, `trial_reel`, and `thumb_offset` remain in the JSON but are ignored by the poster.

### Drive `appProperties` keys

| Key | Written by | Purpose |
| --- | --- | --- |
| `yt_done` | poster | `"true"` once YouTube upload succeeded |
| `yt_video_id` | poster | YouTube video ID (`https://youtu.be/<id>`) |
| `ig_done` | poster | `"true"` once Instagram publish succeeded |
| `ig_media_id` | poster | Instagram media ID |
| `ig_permalink` | poster (optional) | Direct Instagram permalink URL when present (Queue validates `https://instagram.com/` or `https://www.instagram.com/`) |
| `sdp_uploaded_at` | panel | Upload timestamp (informational) |
| `sdp_target_folder` | panel | Folder selected at upload time (informational) |
| `sdp_sidecar` | panel | `"true"` marker on panel-uploaded sidecar JSON files |
| `sdp_cover` | panel | `"true"` marker on panel-uploaded cover frame `<stem>.jpg` files |

### Error log naming & retry behavior

- Error logs in `failed/` are named `<full video filename>.error.log` (e.g. `clip01.mp4.error.log`).
- `retryFailedItem` in `js/drive.js` moves the video and its paired `.json`/`.txt` sidecars back to `post-all/`, `youtube/`, or `instagram/`. It defaults to **`deleteLog: true`** (the Queue UI exposes an unchecked-by-default **Keep .error.log** checkbox that passes `deleteLog: false` when ticked).

### GitHub Actions workflow dispatch (`publish.yml`)

- Endpoint: `POST /repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches`
- Inputs (all sent as strings, per GitHub REST API requirement for `workflow_dispatch`):
  - `dry_run`: `"true"` or `"false"` (Queue defaults to `true`; Compose **Upload & Trigger Publish Now** sends `"false"`)
  - `max_videos`: positive integer string (Compose sends `max(3, uploadedCount)`; Queue accepts `1`–`10`; `js/github.js` clamps `1`–`50`)
  - `only`: `"all"`, `"youtube"`, or `"instagram"` (Compose maps `post-all` -> `all`, `youtube` -> `youtube`, `instagram` -> `instagram`, or `"all"` for mixed-target batches)
- Recent runs: `GET /repos/{owner}/{repo}/actions/workflows/{workflow}/runs?per_page=5`

## 4. `localStorage` keys & backup format

| Key | Contents |
| --- | --- |
| `sdp.settings.v1` | `{ googleClientId, rootFolderId, githubRepo, workflowFile, githubBranch, githubPat }` (defaults: `22shaban/social-drive-poster`, `publish.yml`, `main`) |
| `sdp.presets.v1` | Array of channel presets (supports optional `isDefault` boolean and `defaultScheduleTime` `HH:MM` local; first run seeds one fictional `GTA 6 Clips` starter preset) |
| `sdp.queue-cache.v1` | Non-sensitive Drive folder map and item metadata cache for fast Queue paint |
| `sdp.composeDraft.v1` | Debounced auto-saved Compose draft (`title`, `description`, `hashtags`, `targetFolder`, options); cleared on Clear click or successful upload |
| `sdp.theme.v1` | UI theme preference: `"light"` (default, off-white `#f6f6f4`) or `"dark"` (`#09090b`) |

- Export format: `{ format: "social-drive-panel-backup", version: 1, exportedAt, includesGithubPat, settings, presets }`.
- `githubPat` is **excluded** from exports unless the user explicitly ticks **Include GitHub PAT in export**.
- Importing a backup without `githubPat` preserves the PAT already stored in that browser.

## 5. Auth & token security model

### Google Identity Services (GIS) OAuth

- OAuth Client type: **Web application** (no client secret used or accepted).
- Authorized JavaScript origins: `https://22shaban.github.io` (and `http://localhost:8000` for local testing).
- Scope requested: `https://www.googleapis.com/auth/drive`.
- Access token lives **only in memory** inside `js/auth.js` (~1 hour lifetime). Never stored in `localStorage`/`sessionStorage`/cookies/IndexedDB, never cached by `sw.js`. Users click **Reconnect Google** (or trigger a Drive action) to refresh synchronously from a user gesture.

### Optional fine-grained GitHub PAT

- Required only for **Upload & Trigger Publish Now**, **Run Workflow Now**, and the latest-5-runs list (Drive uploads work without it).
- Recommended scope: **Only select repositories** -> `22shaban/social-drive-poster`; **Repository permissions** -> **Actions: Read and write** (plus automatic **Metadata: Read-only**). Nothing else.
- Sent exclusively to `https://api.github.com` in the `Authorization: Bearer` header; never logged.

## 6. Known minor alignment notes

Tracked here for future polish (none block current usage):

1. **Compose `max_videos=3` trigger default:** **Upload & Trigger Publish Now** in `js/compose.js` dispatches `max_videos=3`, while the Queue form allows `1`–`10` and `js/github.js` allows `1`–`50`.
