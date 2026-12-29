# HANDOFF — social-drive-panel

**Last updated:** 2026-12-29 19:16:39 UTC | 2026-12-30 00:46:39 IST

Read `AGENTS.md` and `PROJECT_CONTEXT.md` before making changes. This repository is **PUBLIC** — never commit OAuth Client IDs, PATs, secrets, or personal Drive folder IDs.

## Current state

Phase 2 polishments (#1, #2, #3, #8, #9), Phase 3 Queue & Diagnostics features (#7, #10, #16, #17), and **Phase 4 Compose power features (#5, #6, #13 frontend, #14)** are **implemented and verified** on top of `8c4c139` (`main`). All JS syntax, manifest, precache, pure-helper, secret-scan, and Playwright checks passed. Changes are **uncommitted awaiting user review before commit/push**.

| Item | Status |
| --- | --- |
| Live URL | `https://22shaban.github.io/social-drive-panel/` (`status: "built"`, `https_enforced: true`, source `main` `/`) |
| Working tree | **Uncommitted** Phase 2 + Phase 3 + Phase 4 changes on top of `8c4c139` (`main`) — awaiting review before commit/push |
| Service worker cache | `social-drive-panel-shell-v9` (bumped from `v8`; keeps `skipWaiting()` + live update banner) |
| Theme default & key | `light` (`#f6f6f4`), persisted in `localStorage` key `sdp.theme.v1` (applied early in `<head>` to prevent flashing) |
| Compose draft key | `sdp.composeDraft.v1` (debounced 300ms auto-save; restored on reload; cleared on Clear button or upload success) |
| JavaScript syntax (`node --check`) | **8/8 passed** (`sw.js` + all 7 `js/*.js` files) |
| Pure helper assertions (`node`) | **Passed** (Phase 2 + Phase 3 + Phase 4 helpers) |
| `manifest.webmanifest` | **Valid JSON** (`#f6f6f4` theme/background) |
| `sw.js` `APP_SHELL` precache paths | **16/16 present on disk** |
| Icons | SVG (`icon.svg`) + PNG (`icon-192.png` 192x192, `icon-512.png` 512x512 unchanged, `icon-maskable-512.png` **regenerated 512x512** with 76% centered safe-zone padding) |
| Secret-pattern scan | **Clean** (0 matches across repo text files) |

## Phase 4 Compose power features completed (2026-12-29 / 2026-12-30 IST)

- **#5 Batch / multi-clip upload (`index.html`, `styles.css`, `js/compose.js`):** enabled `multiple` on `#videoInput` (up to `MAX_BATCH_CLIPS = 5`), added `#batchStrip` queue strip with lazy canvas thumbnails, filename, semantic status pills (`Pending`, `Uploading`, `Done`, `Failed`, `Cancelled`), remove button, and **Apply preset to all** (`#batchApplyPresetBtn`). Clicking a clip switches the active form/preview; uploads run sequentially sharing reserved filenames across folders with `#batchProgressText` (`Clip i of N`) + per-file resumable progress bar. Single `dispatchWorkflow` call after batch completion when **Publish** is clicked (`only: 'all'` for mixed targets, `max_videos: max(3, uploadedCount)`).
- **#14 Auto-stagger scheduling (`index.html`, `styles.css`, `js/compose.js`):** added `#staggerBar` inside `#batchStrip` (`Start time` + `3h / 6h / 12h / 24h` interval + **Apply**) and exported `computeStaggerTimes()` / `toDatetimeLocalValue()` to populate each clip's `earliest_publish_utc` sequentially.
- **#6 Live side-by-side platform preview (`index.html`, `styles.css`, `js/compose.js`):** added `#previewBtn` and `#previewDialog` rendering **YouTube Shorts** (title truncated at 100 chars via `truncateTitle`, full description + all hashtags) and **Instagram Reels** (caption + first 5 hashtags, ` …more` + `Below fold` divider via `splitInstagramFold()`). All preview text uses `textContent`; inline whitespace inside `#previewDialog`'s `.preview-body` line was fixed after Playwright visual inspection.
- **#13 Captured cover frame upload `<stem>.jpg` (`js/drive.js`, `js/compose.js`, `index.html`, `styles.css`):** added `coverBaseName()` and `uploadCoverImage()` (`sdp_cover: 'true'`) in `js/drive.js`. `#captureFrameBtn` exports the paused video frame as a JPEG Blob (capped at 1920px max edge), displays `#coverPreviewThumb`, enables **`Upload cover (.jpg)`** (`#uploadCoverToggle`), and uploads `<final_video_stem>.jpg` alongside the video + sidecar (non-fatal warning if cover fails after video + sidecar succeed).
- **`sw.js`, `PROJECT_CONTEXT.md`:** bumped `CACHE_NAME` to `social-drive-panel-shell-v9` and documented `uploadCoverImage`, `sdp_cover`, batch upload, auto-stagger, and preview modal.
- **Playwright MCP verification (`localhost:8000`):** 0 console errors, `swCaches: ["social-drive-panel-shell-v9"]`, Light (`rgb(246, 246, 244)`) + Dark (`rgb(9, 9, 11)`), `desktopOverflowLight: false` (`1280×800`), `mobileOverflowLight: false` (`390×844`). Confirmed 3-clip batch strip, stagger (`10:00`, `16:00`, `22:00`), YT title truncation (`96` chars ending in `...`, 7 hashtags), and IG fold (`Opening hook line right here.`, `#five` included, `#six`/`#seven` excluded).

## Phase 3 Queue & Diagnostics completed (2026-12-29 / 2026-12-30 IST)

- **#7 Edit queued `.json` sidecars in-place (`js/drive.js`, `js/queue.js`, `index.html`):** added `updateTextFile()` (`PATCH ...?uploadType=media`) in `js/drive.js` and `#sidecarDialog` modal (`title`, `description`, `hashtags`, `youtube.privacy`, `youtube.publish_at`, `earliest_publish_utc`) triggered via Edit (pencil) icon action on `post-all`, `youtube`, and `instagram` items. Preserves all other sidecar fields when updating; creates a new `<stem>.json` if missing.
- **#10 Bulk Queue actions + `Keep .error.log` toggle (`js/queue.js`, `index.html`, `styles.css`):** added row selection checkboxes (hidden on `posted/`), compact `#queueBulkBar` with **Retry selected** (on `failed/` with target selector + `Keep .error.log`), **Delete selected**, and confirm prompts. Switched per-item failed retry checkbox to **`Keep .error.log`** (unchecked by default -> passes `deleteLog: true`, matching `retryFailedItem` default).
- **#16 Posted-history archive links + search (`js/queue.js`, `index.html`, `styles.css`):** YouTube badges link directly to `https://youtube.com/shorts/<yt_video_id>` (**Open on YouTube**). Instagram badges link to validated `ig_permalink` (**Open on Instagram**) when available, or display the compact `ig_media_id` chip with a **Copy** button. Added `#queueSearchInput` filtering across filename, sidecar title/caption, `yt_video_id`, and `ig_media_id`.
- **#17 Sanitized diagnostics bundle (`js/app.js`, `js/queue.js`, `index.html`):** added **Copy diagnostics** (`#copyDiagnosticsBtn`) in **Settings → Backup & Data** exporting a sanitized JSON snapshot (SW version, theme, preset count, `hasGithubPat` boolean, `driveConfigured`/`driveConnected` booleans, folder counts, non-sensitive `lastErrorCode`, last 5 run status/conclusion/timestamp only — zero tokens, Client IDs, PATs, or folder IDs).
- **`sw.js`, `PROJECT_CONTEXT.md`:** bumped `CACHE_NAME` to `social-drive-panel-shell-v8` and updated module/retry docs.
- **Playwright MCP smoke check (`localhost:8000`):** 0 console errors, active `social-drive-panel-shell-v8` cache, `#queueSearchInput` and `#copyDiagnosticsBtn` visible, `desktopOverflow: false` (`1280×800`), `mobileOverflow: false` (`390×844`).

## Phase 2 polishments completed (2026-12-29 / 2026-12-30 IST)

- **#1 Live SW update banner (`index.html`, `js/app.js`, `styles.css`):** added slim dismissible `#updateBanner` (`"Update available"` + **`Reload`** + dismiss X) wired to `reg.waiting`, `updatefound`, and `controllerchange` (only when a controller already existed so first-ever install doesn't trigger a false banner).
- **#2 Legacy `.txt` sidecar preview in Queue (`js/queue.js`):** added `summarizeTextSidecar()` (strips BOM, normalizes CRLF, strips trailing `PRIVACY=`/`TAGS=`/`CATEGORY_ID=`, extracts line 1 title + caption body preview) and renders paired `.txt` sidecars via `textContent` with a `.txt` badge when `.json` is absent.
- **#3 Maskable icon safe-zone padding (`icons/icon-maskable-512.png`):** regenerated at exact `512×512` (140,801 B, distinct SHA-256 `DD6DD60B...`) via Playwright Chromium SVG rendering with full-bleed background and the central mark scaled to **76%** centered inside the 80% safe circle. `icon-192.png` and `icon-512.png` left untouched.
- **#8 Auto-save Compose drafts (`js/storage.js`, `js/compose.js`, `index.html`, `styles.css`):** added `sdp.composeDraft.v1` with debounced 300ms saves across Title, Description, Hashtags, Target, and options. Restores on reload with a subtle `#draftBanner` (`"Draft restored"` + Clear icon button); clears automatically on successful upload or Clear click. Included in `clearAllLocalData()`.
- **#9 Preset management polish (`js/storage.js`, `js/compose.js`, `index.html`, `styles.css`):** added backward-compatible `isDefault` and `defaultScheduleTime` (`HH:MM` local) fields, plus `setDefaultPreset`, `renamePreset`, `duplicatePreset`, and `nextOccurrenceDatetimeLocal` helpers. Added Rename (pencil), Duplicate (copy), and Default (star, filled amber when active) icon buttons to the preset bar, `★` prefix in `#presetSelect`, optional **Default schedule time** input inside `#presetDialog`, and auto-apply of the default preset when no draft exists.
- **`sw.js`, `PROJECT_CONTEXT.md`:** bumped `CACHE_NAME` to `social-drive-panel-shell-v7`, documented `sdp.composeDraft.v1` and preset fields, and removed resolved alignment notes #2 and #3.
- **Playwright MCP verification (`localhost:8000`):** 0 console errors/warnings; confirmed `social-drive-panel-shell-v7` cache active, Light (`rgb(246, 246, 244)`) and Dark (`rgb(9, 9, 11)`) themes, draft save/reload restore/clear, star default preset + duplicate preset, and zero horizontal overflow on mobile (`390×844`) and desktop (`1280×800`).

## Light mode + icon-driven redesign completed (2026-12-29)

- **`styles.css` — off-white light default + dark alternate:** `:root` defaults to `--bg: #f6f6f4`, `--surface: #ffffff`, `--surface-2: #efefe9`, `--border: #e4e4e0`, `--border-strong: #d4d4d0`, `--text: #18181b`, `--muted: #6b6b70`, solid `#18181b`/`#fafafa` primary buttons, `#ffffff` + `#d4d4d0` secondary buttons, and crisp light status colors (`#16a34a`, `#d97706`, `#dc2626`). `:root[data-theme="dark"]` preserves the flat `#09090b` dark theme.
- **`index.html` & `js/app.js` — theme toggle & top bar:** added `#themeToggleBtn` (Sun/Moon icon swap via CSS) persisted under `sdp.theme.v1`, plus an early `<head>` script to prevent flash of wrong theme. Shortened session badge text (`Connected · 59m`, `Expiring · 4m`, `Expired`, `Disconnected`) and converted `#reconnectBtn` to a compact refresh icon button (preserving `#reconnectBtnText` as `.visually-hidden`). Converted `#togglePatBtn` to an eye / eye-off icon toggle (`data-visible`).
- **`index.html` & `js/compose.js` — icon-driven controls & trimmed copy:** added 15 outline SVG symbols (`i-sun`, `i-moon`, `i-layers`, `i-youtube`, `i-instagram`, `i-calendar`, `i-tag`, `i-bookmark`, `i-rocket`, `i-eye`, `i-eye-off`, `i-github`, `i-google`, `i-archive`, `i-frame`). Target control shows `All` / `YT` / `IG` with icons (values `post-all`/`youtube`/`instagram` unchanged). Added icons to spec pills (`Short OK` / `Reel OK`), collapsed `<details>` headers (`YouTube`, `Instagram`, `Schedule`), preset buttons (`Apply`, bookmark icon `Save`, trash icon `Delete`), upload buttons (`Upload` cloud icon, `Publish` rocket icon), and Settings headings (`Google`, `GitHub`, `Backup & Data`, `Install`). Trimmed helper prose across Compose, Queue, and Settings.
- **`sw.js`, `js/app.js` — stale-cache root-cause fix (`v6`):** Playwright confirmed `#themeToggleBtn` and `#setupNudgeText` already worked on a clean cache (`rgb(246, 246, 244)` <-> `rgb(9, 9, 11)`, Sun/Moon swap, persistence across reload). The stale-behavior report came from an older active service worker (`v3`/`v4`) serving cache-first `js/app.js` and `styles.css` against newer `index.html` because `sw.js` did not call `self.skipWaiting()` on install. Bumped `CACHE_NAME` to `social-drive-panel-shell-v6`, added `await self.skipWaiting()` in `install`, and called `reg.update()` after registration in `js/app.js`.
- **`styles.css` — mobile & Settings polish spotted by Playwright:** switched `.upload-dock` to `position: static` on mobile (`< 960px`) so it no longer floats over Hashtags (stays `sticky; bottom: 0` on desktop), added bottom padding on `.app-main`, added divider/spacing under Settings heading, and set `#installAppBtn { align-self: flex-start }`.
- **`js/queue.js` — trimmed remaining notice copy:** shortened `updateSetupNotice`, `emptyCopy`, and `renderRuns` fallback messages (`Set up Google & Drive in Settings`, `Add PAT in Settings to view recent runs.`).
- **Playwright MCP verification (`localhost:8000`):** zero console errors/warnings; confirmed Light default (`rgb(246, 246, 244)`), Dark toggle (`data-theme="dark"`, `rgb(9, 9, 11)`, Sun icon, `meta[name="theme-color"]="#09090b"`), Dark persistence on reload via `sdp.theme.v1`, clean toggle back to Light, active `social-drive-panel-shell-v6` cache, and zero horizontal overflow on desktop (`1280×800`) and mobile (`390×844`) across Compose, Queue, and Settings.

## Drift fixes completed (2026-12-29)

- **`js/compose.js` — preset `footerCta` applied visibly:** applying a preset appends a non-empty `footerCta` to `#descriptionInput` separated by `\n\n` (or sets it directly when empty) if not already present, and updates live counters/warnings. Never appended silently at upload time.
- **`js/compose.js` — hashtag separator parity:** `buildDescriptionPreview` now joins base text and the first hashtag with `\n` (single newline), matching `src/metadata.py` (`_append_hashtags`).
- **`js/compose.js` — blank-title fallback parity:** added `cleanFilenameToTitle` and code-point-safe `truncateTitle`; when Title is blank, `buildSidecarPayload` strips the extension, replaces `._-` runs with spaces, collapses whitespace, and truncates cleanly to <= 100 chars.
- **`js/queue.js` — `IG Done` badge parity:** renders `IG Done` when `ig_done === 'true' || Boolean(ig_media_id)` (matching `yt_done || yt_video_id` and poster's `is_platform_done`).
- **`sw.js` — cache bump:** incremented `CACHE_NAME` from `social-drive-panel-shell-v2` to `social-drive-panel-shell-v3` so installed PWAs fetch the updated modules.

## Live verification results (2026-12-29)

- **GitHub Pages API (`gh api repos/22shaban/social-drive-panel/pages`):** `status: "built"`, `public: true`, `https_enforced: true`, `source: { branch: "main", path: "/" }`, `html_url: "https://22shaban.github.io/social-drive-panel/"`.
- **Live HTTP HEAD checks:**
  - `200` `https://22shaban.github.io/social-drive-panel/`
  - `200` `https://22shaban.github.io/social-drive-panel/manifest.webmanifest`
  - `200` `https://22shaban.github.io/social-drive-panel/sw.js`
  - `200` `https://22shaban.github.io/social-drive-panel/offline.html`
  - `200` `https://22shaban.github.io/social-drive-panel/icons/icon.svg`
  - `200` `https://22shaban.github.io/social-drive-panel/icons/icon-192.png`
  - `200` `https://22shaban.github.io/social-drive-panel/icons/icon-512.png`
  - `200` `https://22shaban.github.io/social-drive-panel/icons/icon-maskable-512.png`
- **iOS Home Screen / PNG icon check:** PNG icons **exist** (`192x192` and `512x512`), and `index.html` links `<link rel="apple-touch-icon" href="./icons/icon-192.png">`. Note: `icon-maskable-512.png` is currently byte-identical to `icon-512.png` (no extra safe-zone padding).
- **Backend dry-run (`22shaban/social-drive-poster`):** `publish.yml` run `52497293626` (`dry_run=true`, `max_videos=3`, `only=all`) passed (`exit_code=0`, `scanned=0 selected=0`, separate `YOUTUBE_REFRESH_TOKEN` confirmed).

## Operational reminders

- **Google OAuth session (memory only):** the Google Drive access token lives only in memory (~1h expiry; never stored in `localStorage` or cached by `sw.js`). Tap **Reconnect Google** when it expires.
- **GitHub PAT backups:** JSON exports exclude `githubPat` unless **Include GitHub PAT in export** is explicitly checked. Importing a backup without a PAT preserves any PAT already stored in that browser.
- **Retry behavior (`js/drive.js`):** `retryFailedItem` defaults to `deleteLog: true`. Uncheck **Delete .error.log after moving** in the Queue UI if you want to preserve `.error.log` when debugging retries.
- **Meta Unified Login (`EAA...`) token rotation:** `social-drive-poster` uses `EAA...` tokens routed to `graph.facebook.com`. `scripts/refresh_ig_token.py` cannot auto-refresh `EAA...` tokens — plan manual regeneration + updating the `IG_ACCESS_TOKEN` GitHub Secret roughly every 60 days (**next due around late February 2027**).

## Remaining manual checks

1. Confirm fine-grained GitHub PAT dispatch (`dry_run=true`) and latest-5-runs loading directly from the browser UI.
2. Run the first real **Compose** upload with a rich `.json` sidecar (and verify `social-drive-poster` picks it up cleanly).
3. Test mobile JSON backup import (keeping PAT unchecked in export) and Add to Home Screen installation on Android/iOS.
4. Test a real cover-frame capture + upload (`<stem>.jpg`) and 2–3 clip batch upload against a real Google Drive account (synthetic files verified UI/stagger/preview only).
5. Remaining minor note: `Upload & Trigger Publish Now` defaults to `max_videos=3` for 1–3 clips (scales to `max(3, uploadedCount)` for batches; Queue allows `1`–`10`, `js/github.js` allows `1`–`50`).

## Quick checks (Windows PowerShell 5.1)

```powershell
# Syntax check all JS files
Get-ChildItem -Filter '*.js' -Recurse | Where-Object { $_.FullName -notmatch '\\\.git\\' } | ForEach-Object { node --check $_.FullName }

# Local preview server (do not use file://)
py -3.13 -m http.server 8000
```
