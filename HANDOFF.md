# HANDOFF — social-drive-panel

**Last updated:** 2026-12-29 10:57:18 UTC | 2026-12-29 16:27:18 IST

Read `AGENTS.md` and `PROJECT_CONTEXT.md` before making changes. This repository is **PUBLIC** — never commit OAuth Client IDs, PATs, secrets, or personal Drive folder IDs.

## Current state

The zero-build static PWA now defaults to a warm **off-white Light theme** (`#f6f6f4`) with a persistent Sun/Moon toggle to the flat dark theme (`#09090b`) via `sdp.theme.v1`, plus an icon-driven UI with trimmed text across Compose, Queue, and Settings. All 191 original DOM IDs, `localStorage` keys, form names, data attributes, and module exports are preserved. Changes are **uncommitted pending user review**.

| Item | Status |
| --- | --- |
| Live URL | `https://22shaban.github.io/social-drive-panel/` (`status: "built"`, `https_enforced: true`, source `main` `/`) |
| Working tree | Uncommitted light-mode & icon-driven redesign on top of `be1ced6` (`main`) — awaiting review before commit/push |
| Service worker cache | `social-drive-panel-shell-v6` (bumped from `v5`; now calls `skipWaiting()` on install) |
| Theme default & key | `light` (`#f6f6f4`), persisted in `localStorage` key `sdp.theme.v1` (applied early in `<head>` to prevent flashing) |
| JavaScript syntax (`node --check`) | **8/8 passed** (`sw.js` + all 7 `js/*.js` files) |
| DOM ID preservation | **191/191 original IDs preserved** (+16 new: `themeToggleBtn` and 15 inline SVG sprite symbols; 0 dupes, 0 missing) |
| `manifest.webmanifest` | **Valid JSON** (`#f6f6f4` theme/background) |
| `sw.js` `APP_SHELL` precache paths | **16/16 present on disk** |
| Icons | SVG (`icon.svg`, 2,663 B) + PNG (`icon-192.png` 192x192, `icon-512.png` 512x512, `icon-maskable-512.png` 512x512) |
| Secret-pattern scan | **Clean** (0 matches across repo text files) |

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
4. Remaining minor notes (see `PROJECT_CONTEXT.md` section 6): `Upload & Trigger Publish Now` defaults to `max_videos=3` (Queue allows `1`–`10`, `js/github.js` allows `1`–`50`), Queue summarizes `.json` sidecars only (not legacy `.txt`), and `icons/icon-maskable-512.png` is byte-identical to `icons/icon-512.png` (no extra safe-zone padding).

## Quick checks (Windows PowerShell 5.1)

```powershell
# Syntax check all JS files
Get-ChildItem -Filter '*.js' -Recurse | Where-Object { $_.FullName -notmatch '\\\.git\\' } | ForEach-Object { node --check $_.FullName }

# Local preview server (do not use file://)
py -3.13 -m http.server 8000
```
