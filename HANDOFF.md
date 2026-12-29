# HANDOFF — social-drive-panel

**Last updated:** 2026-12-29 10:08:28 UTC | 2026-12-29 15:38:28 IST

Read `AGENTS.md` and `PROJECT_CONTEXT.md` before making changes. This repository is **PUBLIC** — never commit OAuth Client IDs, PATs, secrets, or personal Drive folder IDs.

## Current state

The zero-build static PWA is live on GitHub Pages and passed all local syntax, pure-helper, manifest, precache, secret-scan, and live HTTP checks. All four small alignment fixes (`footerCta`, single-newline hashtag separator, cleaned/truncated blank-title fallback, and `IG Done` badge parity) have been applied, the service worker cache was bumped to `social-drive-panel-shell-v3`, and continuity docs (`AGENTS.md`, `PROJECT_CONTEXT.md`, `HANDOFF.md`) have been added.

| Item | Status |
| --- | --- |
| Live URL | `https://22shaban.github.io/social-drive-panel/` (`status: "built"`, `https_enforced: true`, source `main` `/`) |
| Baseline commit | `cda41b3` on `main` (this commit adds fixes, `sw.js` `v3`, and continuity docs) |
| Service worker cache | `social-drive-panel-shell-v3` (bumped from `v2`) |
| JavaScript syntax (`node --check`) | **8/8 passed** (`sw.js` + all 7 `js/*.js` files) |
| Compose pure-helper checks | **Passed** (`buildDescriptionPreview`, `cleanFilenameToTitle`, `truncateTitle`, `buildSidecarPayload`) |
| `manifest.webmanifest` | **Valid JSON** |
| `sw.js` `APP_SHELL` precache paths | **16/16 present on disk** |
| Icons | SVG (`icon.svg`, 2,663 B) + PNG (`icon-192.png` 192x192, `icon-512.png` 512x512, `icon-maskable-512.png` 512x512) |
| Secret-pattern scan | **Clean** (only placeholder/validation references to `apps.googleusercontent.com`) |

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
4. Remaining minor notes (see `PROJECT_CONTEXT.md` section 6): `Upload & Trigger Publish Now` defaults to `max_videos=3` (Queue allows `1`–`10`, `js/github.js` allows `1`–`50`), Queue summarizes `.json` sidecars only (not legacy `.txt`), and `icons/icon-maskable-512.png` is byte-identical to `icons/icon-512.png` (no extra safe-zone padding).

## Quick checks (Windows PowerShell 5.1)

```powershell
# Syntax check all JS files
Get-ChildItem -Filter '*.js' -Recurse | Where-Object { $_.FullName -notmatch '\\\.git\\' } | ForEach-Object { node --check $_.FullName }

# Local preview server (do not use file://)
py -3.13 -m http.server 8000
```
