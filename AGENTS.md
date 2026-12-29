# AGENTS.md — AI Coding Agent Onboarding

Read this first, then read **`PROJECT_CONTEXT.md`** (module map and backend contract) and **`HANDOFF.md`** (current state) before editing anything.

## Before you edit

1. Read `PROJECT_CONTEXT.md` and `HANDOFF.md`.
2. Check `git status` and `git log -5 --oneline` so you do not overwrite uncommitted work.
3. Preserve the zero-build architecture: plain HTML, CSS, and vanilla JavaScript ES modules — no bundler, no npm dependencies, no backend.

## Repo purpose

`social-drive-panel` is a **public**, zero-build static PWA control panel for the private `22shaban/social-drive-poster` automation, hosted on GitHub Pages at `https://22shaban.github.io/social-drive-panel/`.

It lets you compose video posts with rich `.json` sidecars, upload directly to Google Drive in 8 MiB resumable chunks, browse/manage the five Drive queue folders, inspect `.error.log` files, retry failed items, and optionally trigger/monitor `publish.yml` via GitHub Actions.

## Public repo secret rules (non-negotiable)

- This repository is **PUBLIC**. Never commit, print, echo, log, or paste:
  - Google OAuth Client IDs (even though web client IDs are non-secret, they are personal identifiers)
  - Google client secrets, access tokens, or refresh tokens
  - GitHub PATs (`ghp_...`, `github_pat_...`)
  - Meta/Instagram tokens (`IG...`, `EAA...`) or B2/R2 keys
  - Personal Google Drive folder IDs
- All user configuration lives solely in that browser's `localStorage`; the Google OAuth access token lives solely in memory (`js/auth.js`).
- Only use clearly fake placeholders (e.g. `your-web-client-id.apps.googleusercontent.com`) in code, docs, and examples.
- Before committing, run a secret-pattern scan and check `git status` / staged diffs.

## Core invariants

- **Service worker (`sw.js`):** cache only same-origin `GET` requests for static app-shell files listed in `APP_SHELL`. Never intercept cross-origin requests, `Authorization` headers, or `Range` requests. Bump `CACHE_NAME` when cached shell files change, and keep `APP_SHELL` in sync with actual files on disk.
- **Auth (`js/auth.js`):** call `connectGoogle(...)` synchronously inside user click handlers so browsers allow the popup. Never persist the access token to `localStorage`, `sessionStorage`, cookies, IndexedDB, or Cache Storage.
- **Backups (`js/storage.js`):** exclude `githubPat` from exported JSON backups unless the user explicitly ticks **Include GitHub PAT in export**. Never wipe an existing local PAT when importing a backup that omits it.
- **XSS safety:** render all Drive filenames, sidecar fields, error logs, and GitHub run titles via `textContent`, never `innerHTML`.
- **Backend contract:** keep folder names, `.json` sidecar keys, `appProperties` keys, error log naming, and `publish.yml` dispatch inputs aligned with `22shaban/social-drive-poster` (see `PROJECT_CONTEXT.md`).

## Verification commands (Windows PowerShell 5.1)

Run all of these before finishing any edit:

```powershell
# Syntax check every JS file (including sw.js)
Get-ChildItem -Filter '*.js' -Recurse | Where-Object { $_.FullName -notmatch '\\\.git\\' } | ForEach-Object { node --check $_.FullName; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }

# Validate manifest JSON
node -e "const fs=require('fs'); JSON.parse(fs.readFileSync('manifest.webmanifest','utf8')); console.log('manifest OK')"

# Verify every sw.js APP_SHELL path exists on disk
node -e "const fs=require('fs'); const sw=fs.readFileSync('sw.js','utf8'); const m=sw.match(/APP_SHELL\s*=\s*\[([\s\S]*?)\]/); for (const [,p] of m[1].matchAll(/'([^']+)'/g)) { const t = p === './' ? 'index.html' : p.replace(/^\.\//,''); if (!fs.existsSync(t)) { console.error('MISSING', t); process.exit(1); } console.log('OK', t); }"

# Local preview (must use HTTP, not file://)
py -3.13 -m http.server 8000
```

## Before ending a session

1. Run the `node --check`, manifest JSON, `APP_SHELL` existence, and secret-pattern checks.
2. Update **`HANDOFF.md`** with:
   - current date/time in dual UTC + IST format (IST = UTC+05:30, no DST),
   - what changed/completed,
   - verified check results,
   - remaining manual checks/notes,
   - commit hash and push status if committing/pushing.
3. Update **`PROJECT_CONTEXT.md`** if you changed module responsibilities, `localStorage` keys, or the contract with `social-drive-poster`.
4. Confirm `git status` is clean or document uncommitted work in `HANDOFF.md`.
