/**
 * Google Drive v3 helpers for Social Drive Panel.
 *
 * - The OAuth access token is read from js/auth.js memory (or an explicit
 *   per-call `token` option for tests); it is never stored by this module.
 * - Videos are uploaded directly from the browser with a Drive resumable
 *   session in 8 MiB chunks. HTTP 308 responses resume from the committed byte.
 * - A 401 asks the caller to reconnect Google via markTokenExpired().
 */

import { getAccessToken, markTokenExpired } from './auth.js';

export const DRIVE_API = 'https://www.googleapis.com/drive/v3';
export const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
export const FOLDER_NAMES = Object.freeze(['post-all', 'youtube', 'instagram', 'posted', 'failed']);
export const CHUNK_SIZE = 8 * 1024 * 1024;
export const FOLDER_MIME = 'application/vnd.google-apps.folder';

const FILE_FIELDS = 'id,name,mimeType,size,createdTime,modifiedTime,parents,webViewLink,trashed,appProperties';
const MAX_RETRIES = 4;
const RETRY_BASE_MS = 900;
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const VIDEO_EXTENSIONS = ['.mp4', '.mov'];
const SIDECAR_ROLE = 'sdp_sidecar';
const COVER_ROLE = 'sdp_cover';

export class DriveError extends Error {
  constructor(message, { status = 0, code = 'drive_error', details = null } = {}) {
    super(message);
    this.name = 'DriveError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/* -------------------------------------------------------------------------- */
/* Small pure helpers                                                         */
/* -------------------------------------------------------------------------- */

export function escapeQueryValue(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function getExtension(name) {
  const clean = String(name ?? '');
  const dot = clean.lastIndexOf('.');
  return dot > 0 && dot < clean.length - 1 ? clean.slice(dot) : '';
}

export function getStem(name) {
  const clean = String(name ?? '');
  const ext = getExtension(clean);
  return ext ? clean.slice(0, -ext.length) : clean;
}

/** Sanitize a Drive filename while preserving its extension. */
export function sanitizeFilename(name, fallback = 'video') {
  const raw = String(name ?? '').replace(/\\/g, '/');
  const base = raw.slice(raw.lastIndexOf('/') + 1).trim();
  const extMatch = base.match(/(\.[A-Za-z0-9]{1,10})$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : '';
  let stem = (ext ? base.slice(0, -ext.length) : base)
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!stem) stem = fallback;
  const maxStem = 180 - ext.length;
  stem = stem.slice(0, maxStem).replace(/[.\s]+$/g, '') || fallback;
  return `${stem}${ext}`;
}

/** Add a short numeric suffix before the extension: clip.mp4 -> clip-2.mp4. */
export function addNameSuffix(name, suffix) {
  const ext = getExtension(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  return `${stem}-${suffix}${ext}`;
}

/** Sidecar base name for a video: "clip.mp4" -> "clip.json". */
export function sidecarBaseName(videoName) {
  const safe = sanitizeFilename(videoName, 'video');
  return `${getStem(safe)}.json`;
}

/** Cover frame JPEG base name for a video: "clip.mp4" -> "clip.jpg". */
export function coverBaseName(videoName) {
  const safe = sanitizeFilename(videoName, 'video');
  return `${getStem(safe)}.jpg`;
}

export function isVideoName(name) {
  const lower = String(name ?? '').toLowerCase();
  return VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function isTransientStatus(status) {
  return TRANSIENT_STATUS.has(status);
}

function driveMessageFromBody(body, fallback) {
  try {
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    const message = parsed?.error?.message || parsed?.error_description || parsed?.message;
    return message ? String(message) : fallback;
  } catch {
    return fallback;
  }
}

function driveReasonFromBody(body) {
  try {
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    return String(parsed?.error?.errors?.[0]?.reason || parsed?.error?.status || '');
  } catch {
    return '';
  }
}

function authHeaders(options, extra = {}) {
  const token = options.token || getAccessToken();
  if (!token) {
    throw new DriveError('Connect Google Drive first, then try again.', { status: 401, code: 'not_authenticated' });
  }
  return { Authorization: `Bearer ${token}`, ...extra };
}

function handleUnauthorized(status) {
  if (status === 401) markTokenExpired();
}

function abortError() {
  return new DriveError('Upload cancelled.', { status: 0, code: 'cancelled' });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function retryDelay(attempt, response) {
  const retryAfter = Number(response?.headers?.get?.('retry-after'));
  const base = Number.isFinite(retryAfter) && retryAfter > 0
    ? Math.min(retryAfter * 1000, 15000)
    : RETRY_BASE_MS * 2 ** attempt;
  return base + Math.floor(Math.random() * 350);
}

/* -------------------------------------------------------------------------- */
/* Core REST helpers                                                          */
/* -------------------------------------------------------------------------- */

async function parseResponse(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function driveFetch(url, { method = 'GET', headers = {}, body, signal, options, retry = true } = {}) {
  let attempt = 0;
  for (;;) {
    if (signal?.aborted) throw abortError();
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: authHeaders(options, headers),
        body,
        signal,
        cache: 'no-store',
      });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw abortError();
      if (!retry || attempt >= MAX_RETRIES) {
        throw new DriveError('Could not reach Google Drive. Check your connection and try again.', { code: 'network_error', details: error });
      }
      await sleep(RETRY_BASE_MS * 2 ** attempt + Math.random() * 300, signal);
      attempt += 1;
      continue;
    }

    if (response.ok) return parseResponse(response);
    handleUnauthorized(response.status);
    const text = await response.text();
    const reason = driveReasonFromBody(text);
    if (retry && (isTransientStatus(response.status) || (response.status === 403 && reason === 'rateLimitExceeded')) && attempt < MAX_RETRIES) {
      await sleep(retryDelay(attempt, response), signal);
      attempt += 1;
      continue;
    }
    throw toDriveError(response.status, text, { reason });
  }
}

function toDriveError(status, body, extra = {}) {
  const reason = extra.reason || driveReasonFromBody(body);
  const fallback = `Google Drive request failed (HTTP ${status}).`;
  const detail = driveMessageFromBody(body, fallback);
  let message = detail;
  if (status === 401) message = 'Google Drive session expired. Tap Reconnect Google, then try again.';
  else if (status === 403 && reason === 'storageQuotaExceeded') message = 'Google Drive storage is full. Free some space or use another account.';
  else if (status === 403 && reason === 'insufficientFilePermissions') message = 'This Google account does not have permission to change that Drive item.';
  else if (status === 404) message = 'That Drive item was not found. It may have been moved, deleted, or belong to another account.';
  else if (status === 429) message = 'Google Drive is rate-limiting requests. Wait a moment and try again.';
  return new DriveError(message, { status, code: status === 401 ? 'auth_expired' : reason || 'drive_error', details: body });
}

function listUrl(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) search.set(key, String(value));
  }
  return `${DRIVE_API}/files?${search.toString()}`;
}

/* -------------------------------------------------------------------------- */
/* Folder discovery and listing                                               */
/* -------------------------------------------------------------------------- */

/** List children of a folder. `name` adds an exact-name filter. */
export async function listChildren(folderId, { name = '', includeTrashed = false, orderBy = 'createdTime desc', options = {} } = {}) {
  const parent = escapeQueryValue(folderId);
  const clauses = [`'${parent}' in parents`];
  if (!includeTrashed) clauses.push('trashed = false');
  if (name) clauses.push(`name = '${escapeQueryValue(name)}'`);
  const items = [];
  let pageToken = '';
  do {
    const data = await driveFetch(
      listUrl({
        q: clauses.join(' and '),
        fields: `nextPageToken, files(${FILE_FIELDS})`,
        pageSize: 1000,
        pageToken: pageToken || undefined,
        orderBy: orderBy || undefined,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      }),
      { options, signal: options.signal },
    );
    if (Array.isArray(data?.files)) items.push(...data.files);
    pageToken = data?.nextPageToken || '';
  } while (pageToken);
  return items;
}

/** All non-trashed files and folders directly inside a folder. */
export function listFolderItems(folderId, options = {}) {
  return listChildren(folderId, { options });
}

/** Locate the five queue folders under the configured SocialAutoPost root. */
export async function locateFolders(rootFolderId, options = {}) {
  const rootId = String(rootFolderId || '').trim();
  if (!rootId) throw new DriveError('Add your Drive Root Folder ID in Settings first.', { code: 'missing_root' });
  const children = await listChildren(rootId, { options });
  const folders = {};
  for (const item of children) {
    if (item.mimeType === FOLDER_MIME && FOLDER_NAMES.includes(item.name)) folders[item.name] = item;
  }
  const missing = FOLDER_NAMES.filter((name) => !folders[name]);
  if (missing.length) {
    throw new DriveError(
      `The root folder is missing: ${missing.join(', ')}. Run scripts/setup_drive_folders.py in the poster repo or check that you pasted the SocialAutoPost folder ID.`,
      { code: 'missing_folders', details: { missing, folders } },
    );
  }
  return folders;
}

/** Verify the root folder and all five subfolders (used by "Test Drive connection"). */
export async function testConnection(rootFolderId, options = {}) {
  const data = await driveFetch(
    `${DRIVE_API}/files/${encodeURIComponent(rootFolderId)}?fields=${encodeURIComponent(`id,name,mimeType,trashed,${FILE_FIELDS}`)}&supportsAllDrives=true`,
    { options, signal: options.signal },
  );
  if (data.mimeType !== FOLDER_MIME) {
    throw new DriveError('That Drive ID is not a folder. Paste the SocialAutoPost folder ID in Settings.', { code: 'not_a_folder' });
  }
  if (data.trashed) throw new DriveError('That Drive folder is in the trash. Restore it or paste another folder ID.', { code: 'root_trashed' });
  const folders = await locateFolders(rootFolderId, options);
  return { root: data, folders };
}

/* -------------------------------------------------------------------------- */
/* Collision-safe names                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Return a name that does not collide inside folderId.
 * `reserved` lets callers reserve names before an upload starts.
 */
export async function pickUniqueName(folderId, desiredName, { reserved = null, options = {} } = {}) {
  const safe = sanitizeFilename(desiredName, 'video');
  const taken = (candidate) => Boolean(reserved && (reserved.has(candidate) || reserved.has(candidate.toLowerCase())));
  const remember = (candidate) => reserved && reserved.add(candidate.toLowerCase());

  if (!taken(safe)) {
    const matches = await listChildren(folderId, { name: safe, options });
    if (!matches.some((item) => item.name === safe)) {
      remember(safe);
      return safe;
    }
  }
  for (let index = 2; index < 10000; index += 1) {
    const candidate = addNameSuffix(safe, index === 2 ? shortSuffix() : index);
    if (taken(candidate)) continue;
    const matches = await listChildren(folderId, { name: candidate, options });
    if (!matches.some((item) => item.name === candidate)) {
      remember(candidate);
      return candidate;
    }
  }
  throw new DriveError('Could not find an unused filename in that Drive folder.', { code: 'name_collision' });
}

function shortSuffix() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const random = Math.random().toString(36).slice(2, 5).toUpperCase();
  return `${stamp}-${random}`;
}

/* -------------------------------------------------------------------------- */
/* Resumable chunked upload                                                   */
/* -------------------------------------------------------------------------- */

function parseCommittedOffset(rangeHeader, fallback) {
  if (!rangeHeader) return fallback;
  const match = /bytes=(\d+)-(\d+)/i.exec(String(rangeHeader));
  if (!match) return fallback;
  return Number(match[2]) + 1;
}

function putChunk({ location, blob, start, end, total, mimeType, options, onChunkProgress, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', location, true);
    xhr.setRequestHeader('Authorization', `Bearer ${options.token || getAccessToken() || ''}`);
    xhr.setRequestHeader('Content-Type', mimeType || 'application/octet-stream');
    xhr.setRequestHeader('Content-Range', `bytes ${start}-${end - 1}/${total}`);

    const onAbort = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onChunkProgress(Math.min(event.loaded, end - start));
    };
    xhr.onload = () => {
      cleanup();
      resolve({
        status: xhr.status,
        range: xhr.getResponseHeader('Range') || xhr.getResponseHeader('range'),
        retryAfter: xhr.getResponseHeader('Retry-After'),
        text: xhr.responseText || '',
      });
    };
    xhr.onerror = () => {
      cleanup();
      reject(new DriveError('Network error while uploading to Google Drive.', { code: 'network_error' }));
    };
    xhr.onabort = () => {
      cleanup();
      reject(abortError());
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(new DriveError('The upload chunk timed out.', { code: 'timeout' }));
    };
    xhr.send(blob);
  });
}

/**
 * Upload one File/Blob through a Drive v3 resumable session.
 *
 * @param {object} params
 * @param {Blob} params.file
 * @param {string} params.name - Final Drive filename.
 * @param {string} params.parentId - Destination folder ID.
 * @param {string} [params.mimeType]
 * @param {Record<string,string>} [params.appProperties]
 * @param {(p:{loaded:number,total:number,percent:number,speedMBps:number})=>void} [params.onProgress]
 * @param {AbortSignal} [params.signal]
 * @param {{token?:string, signal?:AbortSignal}} [params.options]
 * @returns {Promise<object>} Drive file resource.
 */
export async function uploadResumable({
  file,
  name,
  parentId,
  mimeType = '',
  appProperties = {},
  onProgress = () => {},
  signal = undefined,
  options = {},
} = {}) {
  if (!(file instanceof Blob)) throw new DriveError('No file was provided for upload.', { code: 'invalid_file' });
  if (!parentId) throw new DriveError('The destination Drive folder is unknown.', { code: 'missing_parent' });
  const total = file.size;
  if (total <= 0) throw new DriveError('Cannot upload an empty file.', { code: 'empty_file' });
  const contentType = mimeType || file.type || 'application/octet-stream';
  const safeName = sanitizeFilename(name || file.name || 'video.mp4', 'video');
  const cleanProps = {};
  for (const [key, value] of Object.entries(appProperties || {})) {
    if (value !== undefined && value !== null) cleanProps[key] = String(value);
  }

  const startUrl = `${DRIVE_UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent('id,name,mimeType,size,parents,webViewLink,appProperties')}`;
  let session = null;
  let startAttempt = 0;
  for (;;) {
    if (signal?.aborted) throw abortError();
    let response;
    try {
      response = await fetch(startUrl, {
        method: 'POST',
        headers: authHeaders(options, {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': contentType,
          'X-Upload-Content-Length': String(total),
        }),
        body: JSON.stringify({
          name: safeName,
          parents: [parentId],
          mimeType: contentType,
          ...(Object.keys(cleanProps).length ? { appProperties: cleanProps } : {}),
        }),
        signal,
        cache: 'no-store',
      });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw abortError();
      if (startAttempt >= MAX_RETRIES) throw new DriveError('Could not start the Drive upload. Check your connection and try again.', { code: 'network_error' });
      await sleep(RETRY_BASE_MS * 2 ** startAttempt + Math.random() * 300, signal);
      startAttempt += 1;
      continue;
    }
    if (response.ok) {
      session = response.headers.get('location') || response.headers.get('Location');
      if (!session) throw new DriveError('Google Drive did not return a resumable upload URL. Try again.', { code: 'missing_session' });
      break;
    }
    handleUnauthorized(response.status);
    const body = await response.text();
    const reason = driveReasonFromBody(body);
    if ((isTransientStatus(response.status) || (response.status === 403 && reason === 'rateLimitExceeded')) && startAttempt < MAX_RETRIES) {
      const wait = Number(response.headers.get('retry-after'));
      const delay = Number.isFinite(wait) && wait > 0 ? Math.min(wait * 1000, 15000) : RETRY_BASE_MS * 2 ** startAttempt;
      await sleep(delay + Math.random() * 350, signal);
      startAttempt += 1;
      continue;
    }
    throw toDriveError(response.status, body, { reason });
  }

  let offset = 0;
  let retries = 0;
  let chunkLoaded = 0;
  const startedAt = performance.now();

  const emit = () => {
    const loaded = Math.min(total, offset + chunkLoaded);
    const elapsedSeconds = Math.max((performance.now() - startedAt) / 1000, 0.001);
    onProgress({
      loaded,
      total,
      percent: total ? Math.min(100, (loaded / total) * 100) : 0,
      speedMBps: loaded / elapsedSeconds / (1024 * 1024),
    });
  };
  emit();

  while (offset < total) {
    if (signal?.aborted) throw abortError();
    const end = Math.min(total, offset + CHUNK_SIZE);
    const blob = file.slice(offset, end);
    chunkLoaded = 0;

    let result = null;
    try {
      result = await putChunk({
        location: session,
        blob,
        start: offset,
        end,
        total,
        mimeType: contentType,
        options,
        onChunkProgress: (loaded) => {
          chunkLoaded = loaded;
          emit();
        },
        signal,
      });
    } catch (error) {
      if (error?.code === 'cancelled') throw error;
      if (retries >= MAX_RETRIES) throw error;
      retries += 1;
      chunkLoaded = 0;
      await sleep(RETRY_BASE_MS * 2 ** (retries - 1) + Math.random() * 350, signal);
      continue;
    }

    if (result.status === 200 || result.status === 201) {
      let resource = null;
      try {
        resource = JSON.parse(result.text || '{}');
      } catch {
        resource = null;
      }
      chunkLoaded = end - offset;
      offset = total;
      emit();
      if (!resource || !resource.id) {
        throw new DriveError('Drive finished the upload but did not return the file. Refresh the queue to check whether it arrived.', { code: 'missing_resource' });
      }
      return resource;
    }

    if (result.status === 308) {
      const committed = parseCommittedOffset(result.range, offset);
      if (committed > offset) {
        offset = Math.min(total, committed);
        chunkLoaded = 0;
        retries = 0;
        emit();
        continue;
      }
      if (retries >= MAX_RETRIES) {
        throw new DriveError('Google Drive did not accept the next upload chunk. Wait a moment and try again.', { code: 'upload_stalled', status: 308 });
      }
      retries += 1;
      chunkLoaded = 0;
      await sleep(RETRY_BASE_MS * 2 ** (retries - 1) + Math.random() * 350, signal);
      continue;
    }

    if (result.status === 401) {
      markTokenExpired();
      throw toDriveError(401, result.text);
    }

    if ((isTransientStatus(result.status) || result.status === 403) && retries < MAX_RETRIES) {
      const reason = driveReasonFromBody(result.text);
      if (isTransientStatus(result.status) || reason === 'rateLimitExceeded') {
        retries += 1;
        chunkLoaded = 0;
        const after = Number(result.retryAfter);
        const delay = Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 15000) : RETRY_BASE_MS * 2 ** (retries - 1);
        await sleep(delay + Math.random() * 350, signal);
        continue;
      }
    }
    throw toDriveError(result.status, result.text);
  }

  throw new DriveError('The Drive upload ended without a file resource. Refresh the queue to check whether it arrived.', { code: 'missing_resource' });
}

/* -------------------------------------------------------------------------- */
/* Sidecars, reading, deleting, moving                                        */
/* -------------------------------------------------------------------------- */

/**
 * Upload "<video stem>.json" into the same folder, suffixing the stem on collision.
 * Returns { file, name }.
 */
export async function uploadSidecar({ videoName, parentId, sidecar, appProperties = {}, onProgress = () => {}, signal = undefined, options = {}, reserved = null } = {}) {
  if (!sidecar || typeof sidecar !== 'object') throw new DriveError('No sidecar metadata was provided.', { code: 'invalid_sidecar' });
  const desired = sidecarBaseName(videoName);
  const unique = await pickUniqueName(parentId, desired, { reserved, options });
  const blob = new Blob([`${JSON.stringify(sidecar, null, 2)}\n`], { type: 'application/json' });
  const file = await uploadResumable({
    file: blob,
    name: unique,
    parentId,
    mimeType: 'application/json',
    appProperties: { ...appProperties, [SIDECAR_ROLE]: 'true' },
    onProgress,
    signal,
    options,
  });
  return { file, name: unique };
}

/**
 * Upload "<video stem>.jpg" into the same folder as the video (matching the backend cover sidecar contract).
 * Returns { file, name }.
 */
export async function uploadCoverImage({ videoName, parentId, blob, appProperties = {}, onProgress = () => {}, signal = undefined, options = {}, reserved = null } = {}) {
  if (!(blob instanceof Blob) || blob.size <= 0) {
    throw new DriveError('No captured cover image was provided.', { code: 'invalid_cover' });
  }
  const desired = coverBaseName(videoName);
  const unique = await pickUniqueName(parentId, desired, { reserved, options });
  const file = await uploadResumable({
    file: blob,
    name: unique,
    parentId,
    mimeType: 'image/jpeg',
    appProperties: { ...appProperties, [COVER_ROLE]: 'true' },
    onProgress,
    signal,
    options,
  });
  return { file, name: unique };
}

/** Update the contents of an existing text/JSON file in place. */
export async function updateTextFile(fileId, content, { mimeType = 'application/json', options = {} } = {}) {
  if (!fileId) throw new DriveError('No Drive file ID was provided.', { code: 'missing_file' });
  const body = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`;
  const url = `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(fileId)}?uploadType=media&supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`;
  return driveFetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': `${mimeType}; charset=UTF-8` },
    body,
    options,
    signal: options.signal,
  });
}

/** Read a text file (JSON sidecar, .txt sidecar, or .error.log) as UTF-8. */
export async function readTextFile(fileId, options = {}) {
  let attempt = 0;
  for (;;) {
    if (options.signal?.aborted) throw abortError();
    let response;
    try {
      response = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, {
        headers: authHeaders(options),
        signal: options.signal,
        cache: 'no-store',
      });
    } catch (error) {
      if (options.signal?.aborted || error?.name === 'AbortError') throw abortError();
      if (attempt >= MAX_RETRIES) throw new DriveError('Could not read the file from Google Drive. Check your connection.', { code: 'network_error' });
      await sleep(RETRY_BASE_MS * 2 ** attempt, options.signal);
      attempt += 1;
      continue;
    }
    if (response.ok) return response.text();
    handleUnauthorized(response.status);
    const body = await response.text();
    if (isTransientStatus(response.status) && attempt < MAX_RETRIES) {
      await sleep(RETRY_BASE_MS * 2 ** attempt, options.signal);
      attempt += 1;
      continue;
    }
    throw toDriveError(response.status, body);
  }
}

/** Fetch metadata for one file. */
export async function getFileMetadata(fileId, options = {}) {
  return driveFetch(
    `${DRIVE_API}/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(FILE_FIELDS)}&supportsAllDrives=true`,
    { options, signal: options.signal },
  );
}

/** Permanently delete one Drive file. */
export async function deleteFile(fileId, options = {}) {
  await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, {
    method: 'DELETE',
    options,
    signal: options.signal,
  });
  return true;
}

/** Move one file to another folder. */
export async function moveFile(fileId, addParents, removeParents, options = {}) {
  const search = new URLSearchParams({ addParents, removeParents, supportsAllDrives: 'true', fields: FILE_FIELDS });
  return driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?${search.toString()}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({}),
    options,
    signal: options.signal,
  });
}

/** Names of files in the same folder that belong to a video. */
export function pairedNamesFor(videoName) {
  const safe = sanitizeFilename(videoName, 'video');
  const stem = getStem(safe);
  return [safe, `${stem}.json`, `${stem}.txt`, `${safe}.error.log`].map((name) => name.toLowerCase());
}

/**
 * Delete a video plus its paired .json/.txt sidecars and matching error log.
 * Returns the deleted Drive file IDs.
 */
export async function deleteVideoWithSidecars(file, options = {}) {
  if (!file?.id) throw new DriveError('No Drive file was selected.', { code: 'missing_file' });
  const parentId = Array.isArray(file.parents) ? file.parents[0] : '';
  const targets = [file];
  if (parentId) {
    const wanted = new Set(pairedNamesFor(file.name));
    const siblings = await listChildren(parentId, { options });
    for (const item of siblings) {
      if (item.id !== file.id && wanted.has(String(item.name).toLowerCase())) targets.push(item);
    }
  }
  const deleted = [];
  for (const item of targets) {
    await deleteFile(item.id, options);
    deleted.push(item.id);
  }
  return deleted;
}

/**
 * Move a failed video (and its sidecars) back into a queue folder.
 * Returns { video, moved, targetFolder, removedLogs }.
 */
export async function retryFailedItem(file, folders, targetFolder, options = {}) {
  if (!FOLDER_NAMES.slice(0, 3).includes(targetFolder)) {
    throw new DriveError('Choose post-all, youtube, or instagram as the retry target.', { code: 'invalid_target' });
  }
  const target = folders?.[targetFolder];
  if (!target?.id) throw new DriveError(`The ${targetFolder}/ folder was not found in Drive.`, { code: 'missing_target' });
  if (!file?.id) throw new DriveError('No failed item was selected.', { code: 'missing_file' });
  const fromId = Array.isArray(file.parents) ? file.parents[0] : folders?.failed?.id;
  if (!fromId) throw new DriveError('The failed item has no parent folder.', { code: 'missing_parent' });

  // deleteLog defaults to true (backward compatible); pass deleteLog: false to keep the log in failed/.
  const { deleteLog = true, ...driveOptions } = options && typeof options === 'object' ? options : {};
  const stemLower = getStem(file.name).toLowerCase();
  const wantedSidecars = new Set([`${stemLower}.json`, `${stemLower}.txt`]);
  const logNames = new Set([`${String(file.name).toLowerCase()}.error.log`]);
  const siblings = await listChildren(fromId, { options: driveOptions });
  const sidecars = siblings.filter((item) => item.id !== file.id && wantedSidecars.has(String(item.name).toLowerCase()));
  const logs = siblings.filter((item) => logNames.has(String(item.name).toLowerCase()));

  const video = await moveFile(file.id, target.id, fromId, driveOptions);
  const moved = [video.id];
  for (const item of sidecars) {
    await moveFile(item.id, target.id, fromId, driveOptions);
    moved.push(item.id);
  }
  const removedLogs = [];
  if (deleteLog) {
    for (const item of logs) {
      try {
        await deleteFile(item.id, driveOptions);
        removedLogs.push(item.id);
      } catch {
        // A stale log in failed/ must not block a successful retry.
      }
    }
  }
  return { video, moved, targetFolder, removedLogs, logsKept: deleteLog ? 0 : logs.length };
}
