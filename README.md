# Social Drive Panel

A private, card-free control panel for the `social-drive-poster` automation. It is a zero-build Progressive Web App (plain HTML, CSS and ES modules) that runs entirely in the browser and deploys straight from `main` on GitHub Pages.

**Live panel:** https://22shaban.github.io/social-drive-panel/

> **Public repo, zero secrets.** The repository contains no tokens, client secrets, OAuth credentials or personal Drive folder IDs. Everything sensitive is entered in the panel and stored only in that browser's `localStorage`.

## What it does

- **Compose** — pick or drop an MP4/MOV, see YouTube Shorts and Instagram Reel checks, capture the current preview frame as `thumb_offset`, edit the rich sidecar metadata, apply channel presets, then upload the video and its paired `.json` sidecar directly to Google Drive in 8 MiB chunks. With a GitHub PAT saved, one more button can dispatch the publish workflow right after the upload.
- **Queue** — browse `post-all/`, `youtube/`, `instagram/`, `posted/` and `failed/`, see paired sidecar summaries and `yt_done` / `ig_done` badges, view `.error.log` files, delete queued items with their sidecars, move failed items back to a queue folder, and run or monitor the latest five GitHub Actions runs.
- **Settings** — save Google/GitHub configuration, test both connections, export/import a JSON backup, install the app to a home screen, and clear all local data.

## Security model

| Item | Where it lives | Notes |
| --- | --- | --- |
| Google Web OAuth Client ID, Drive Root Folder ID, GitHub repo/workflow/branch | Browser `localStorage` | Not secret, but personal; never committed. |
| Google Drive access token | Memory only (`js/auth.js`) | Expires after about an hour. Requested only from a click (`Reconnect Google`, upload, or a connection test). Never written to storage or cached by the service worker. |
| Optional fine-grained GitHub PAT | Browser `localStorage` | Sent only to `api.github.com`. Omitted from JSON exports unless **Include GitHub PAT in export** is ticked. |
| Presets and queue cache | Browser `localStorage` | Queue cache holds Drive file metadata only. |

The service worker (`sw.js`) caches only same-origin static app-shell files. Cross-origin requests, requests with an `Authorization` header, and API responses are never intercepted. There is no backend, no analytics, and no third-party script other than Google Identity Services.

## 1. Publish with GitHub Pages

The repository is already set up to deploy from the root of `main`.

1. Open **Settings → Pages** in the repository.
2. Under **Build and deployment**, choose **Deploy from a branch**.
3. Select branch **`main`** and folder **`/ (root)`**, then save.
4. Wait for the Pages deployment to finish and open https://22shaban.github.io/social-drive-panel/.

No workflow or build step is needed. To update the panel later, push to `main`.

## 2. Create the Google OAuth Client ID

1. In [Google Cloud Console](https://console.cloud.google.com/), select or create a project and enable the **Google Drive API**.
2. Configure the OAuth consent screen (External is fine for a personal app; add your own Google account as a test user if the app is in testing mode).
3. Go to **Credentials → Create credentials → OAuth client ID** and choose **Web application**.
4. Under **Authorized JavaScript origins**, add both:
   - `https://22shaban.github.io`
   - `http://localhost:8000` (only needed for local testing)
5. Create the client and copy the **Client ID**. No client secret is needed or accepted by this panel.
6. In the panel, open **Settings**, paste the Client ID and your `SocialAutoPost` Drive Root Folder ID (the ID printed by `scripts/setup_drive_folders.py`), then **Save settings**.
7. Click **Test Drive connection** or **Reconnect Google** and approve the Drive scope (`https://www.googleapis.com/auth/drive`).

The root folder must contain the five subfolders `post-all/`, `youtube/`, `instagram/`, `posted/` and `failed/`.

## 3. Optional fine-grained GitHub PAT

The PAT is optional for uploading. It is required for **Upload & Trigger Publish Now**, **Run Workflow Now**, and the latest-five-runs list.

1. In GitHub, open **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Set **Repository access** to **Only select repositories** and choose **`social-drive-poster`**.
3. Under **Permissions → Repository permissions**, set **Actions** to **Read and write**. Leave the automatically included **Metadata** at **Read-only** and grant nothing else.
4. Generate the token, copy it, and paste it into **Settings → Fine-grained GitHub PAT**. Save settings and use **Test GitHub connection** to verify repository access and the workflow filename.

The PAT is stored in this browser only. For backups, it is excluded unless you explicitly tick the include-PAT checkbox.

## 4. Install on your phone

The panel must be opened from HTTPS (the GitHub Pages URL) for installation and offline support.

- **Android Chrome:** open the site, tap the **⋮** menu, then **Add to Home screen → Install**. If the browser offers it, the **Install Social Drive Panel** button in Settings also works.
- **iOS Safari:** open the site, tap **Share**, then **Add to Home Screen**.
- **Desktop Chrome / Edge:** use the install icon in the address bar, or the install button in Settings when available.

Settings and tokens are per browser and per device. Use **Export JSON / Import JSON** in Settings to move configuration to another device: leave the PAT unchecked for a safer export, then paste the PAT once on the new device.

## 5. Local testing

From the repository folder:

```powershell
py -3.13 -m http.server 8000
```

Open http://localhost:8000. Keep the server running while you test, and add `http://localhost:8000` to the OAuth client's authorized JavaScript origins. Do not open `index.html` directly with `file://`, because ES modules and OAuth origins require HTTP(S).

## Project layout

```text
index.html              App shell (Compose, Queue, Settings, dialogs)
styles.css              Responsive dark theme
manifest.webmanifest    PWA manifest
sw.js                   Offline app-shell service worker
offline.html            Offline fallback page
icons/                  SVG app icon + generated PNG icons
js/storage.js           localStorage settings, presets, backup
js/auth.js              Google Identity Services token flow (memory only)
js/drive.js             Drive REST helpers + resumable 8 MiB upload
js/github.js            GitHub Actions dispatch, runs, connection test
js/compose.js           Compose view controller
js/queue.js             Queue & history view controller
js/app.js               Bootstrap, navigation, settings, backup, install
```

## Troubleshooting

- **“Google rejected this Client ID” / origin mismatch** — confirm the Client ID is a **Web application** OAuth client and that `https://22shaban.github.io` is listed under authorized JavaScript origins (origins have no path and no trailing slash).
- **Popup blocked** — allow popups for the panel, then click **Reconnect Google** again.
- **Drive session expired** — click **Reconnect Google** in the top bar. Tokens last about an hour and are never persisted.
- **Queue will not load** — check the Drive Root Folder ID and make sure all five subfolders exist, then refresh.
- **Workflow button disabled** — save a valid repo, workflow filename, branch and PAT in Settings. For private repositories, confirm the fine-grained token includes that repository.
- **Workflow trigger returns 404/403** — verify the workflow file has a `workflow_dispatch` trigger, the branch name exists, and the PAT has **Actions: Read and write**.

## Clear local data

**Settings → Clear Local Data** removes the saved settings, GitHub PAT, presets and cached queue metadata from this browser, and clears the in-memory Google session. The starter preset returns on the next load. This cannot be undone; export a backup first if needed.
