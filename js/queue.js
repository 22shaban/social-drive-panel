/**
 * Queue & History view controller for Social Drive Panel.
 *
 * Reads the five SocialAutoPost folders directly from Google Drive, pairs each
 * video with its JSON sidecar, and shows the poster's appProperties badges.
 * Destructive actions (delete, retry) always ask for confirmation first.
 * Workflow dispatch and recent runs require the optional GitHub PAT.
 */

import { connectGoogle, getAccessToken } from './auth.js';
import {
  FOLDER_MIME,
  isVideoName,
  getStem,
  locateFolders,
  listFolderItems,
  readTextFile,
  updateTextFile,
  uploadSidecar,
  deleteVideoWithSidecars,
  retryFailedItem,
} from './drive.js';
import {
  ALLOWED_ONLY,
  dispatchWorkflow,
  getWorkflowUrl,
  hasGithubPat,
  listWorkflowRuns,
} from './github.js';
import {
  loadQueueCache,
  loadSettings,
  saveQueueCache,
  normalizeHashtags,
  isGoogleConfigured,
  isValidRepo,
  isValidWorkflowFile,
} from './storage.js';

export const QUEUE_FOLDERS = Object.freeze(['post-all', 'youtube', 'instagram', 'posted', 'failed']);
export const TARGET_FOLDERS = Object.freeze(['post-all', 'youtube', 'instagram']);
export const MAX_WORKFLOW_VIDEOS = 10;

const SVG_NS = 'http://www.w3.org/2000/svg';
const STATUS_CLASSES = new Set([
  'success', 'failure', 'timed_out', 'startup_failure', 'in_progress', 'queued',
  'waiting', 'pending', 'requested', 'cancelled', 'skipped', 'neutral',
]);
const $ = (id) => document.getElementById(id);

/* -------------------------------------------------------------------------- */
/* Pure formatting + parsing helpers                                          */
/* -------------------------------------------------------------------------- */

export function formatSize(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const digits = size >= 100 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[unit]}`;
}

export function formatWhen(value) {
  const raw = String(value || '').trim();
  if (!raw) return 'Unknown time';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return 'Unknown time';
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function formatShortWhen(value) {
  const raw = String(value || '').trim();
  if (!raw) return '—';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

export function formatClock(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(date);
  } catch {
    return date.toLocaleTimeString();
  }
}

function prettyStatus(value) {
  const raw = String(value || 'unknown').replace(/_/g, ' ').trim();
  if (!raw) return 'Unknown';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * Summarise a sidecar JSON file for the queue card. Never throws.
 * @returns {{valid:boolean,title:string,earliestPublish:string,youtubePublishAt:string,error:string}}
 */
export function summarizeSidecar(rawText) {
  const empty = { valid: false, title: '', earliestPublish: '', youtubePublishAt: '', error: '' };
  let payload;
  try {
    payload = JSON.parse(String(rawText ?? '').replace(/^\uFEFF/, ''));
  } catch {
    return { ...empty, error: 'The .json file is not valid JSON.' };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ...empty, error: 'The .json file does not contain an object.' };
  }
  const title = typeof payload.title === 'string' ? payload.title.trim() : '';
  const earliest = typeof payload.earliest_publish_utc === 'string' ? payload.earliest_publish_utc.trim() : '';
  const yt = payload.youtube && typeof payload.youtube === 'object' && !Array.isArray(payload.youtube) ? payload.youtube : {};
  const youtubeAt = typeof yt.publish_at === 'string' ? yt.publish_at.trim() : '';
  return { valid: true, title, earliestPublish: earliest, youtubePublishAt: youtubeAt, error: '' };
}

const TXT_DIRECTIVE_RE = /^(PRIVACY|TAGS|CATEGORY_ID)\s*=/i;

/**
 * Summarise a legacy .txt sidecar (line 1 = title, rest = caption minus
 * trailing PRIVACY=/TAGS=/CATEGORY_ID= directives). Never throws.
 */
export function summarizeTextSidecar(rawText) {
  const normalized = String(rawText ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const title = (lines[0] || '').trim();
  const rest = lines.slice(1);
  // Strip trailing recognized directives (matching social-drive-poster).
  let end = rest.length;
  while (end > 0) {
    const line = rest[end - 1].trim();
    if (!line) {
      end -= 1;
      continue;
    }
    if (TXT_DIRECTIVE_RE.test(line)) {
      end -= 1;
      continue;
    }
    break;
  }
  const body = rest.slice(0, end).join(' ').replace(/\s+/g, ' ').trim();
  const preview = body.length > 140 ? `${body.slice(0, 137).trimEnd()}…` : body;
  return { valid: true, title, bodyPreview: preview, error: '' };
}

/* -------------------------------------------------------------------------- */
/* Module state + dependencies                                                */
/* -------------------------------------------------------------------------- */

let controller = null;
let deps = null;
let activeFilter = 'post-all';
let folders = null;
let itemsByFolder = emptyFolderMap();
let loadedOnce = false;
let lastLoadedAt = '';
let synced = false;
let loadError = '';
let loading = false;
let loadSequence = 0;
let queuedRefresh = null;
let runs = [];
let runsLoading = false;
let runsError = '';
let runsSequence = 0;
let workflowBusy = false;
let runsTimer = null;
let searchQuery = '';
const selectedIds = new Set();
let editingEntry = null;
let editingFolder = '';
let editingRawPayload = null;
let lastErrorCode = '';

function emptyFolderMap() {
  return { 'post-all': [], youtube: [], instagram: [], posted: [], failed: [] };
}

function normalizeDeps(options) {
  const source = options && typeof options === 'object' ? options : {};
  return {
    notify: typeof source.notify === 'function' ? source.notify : () => {},
    confirmAction: typeof source.confirmAction === 'function'
      ? source.confirmAction
      : ({ message }) => Promise.resolve(typeof globalThis.confirm === 'function' ? globalThis.confirm(message) : false),
    onNavigate: typeof source.onNavigate === 'function' ? source.onNavigate : () => {},
  };
}

function describeError(error) {
  if (error && typeof error.message === 'string' && error.message.trim()) return error.message.trim();
  return 'Something went wrong. Check your connection and try again.';
}

function requireToken() {
  const token = getAccessToken();
  if (!token) throw new Error('Google Drive session expired. Tap Reconnect Google, then try again.');
  return token;
}

/* -------------------------------------------------------------------------- */
/* DOM building helpers (all user/Drive text goes through textContent)        */
/* -------------------------------------------------------------------------- */

function make(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== '') node.textContent = text;
  return node;
}

function icon(name, className = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${name}`);
  svg.appendChild(use);
  return svg;
}

function openDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.showModal === 'function') {
    if (!dialog.open) dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
}

function closeDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.close === 'function') {
    if (dialog.open) dialog.close();
  } else {
    dialog.removeAttribute('open');
  }
}

function setButtonBusy(button, busy) {
  if (!button) return;
  button.disabled = Boolean(busy);
  button.classList.toggle('is-busy', Boolean(busy));
  button.setAttribute('aria-busy', busy ? 'true' : 'false');
}

/* -------------------------------------------------------------------------- */
/* Cache + Drive loading                                                      */
/* -------------------------------------------------------------------------- */

function readCache() {
  const cache = loadQueueCache();
  if (!cache || typeof cache !== 'object' || !cache.itemsByFolder || typeof cache.itemsByFolder !== 'object') return null;
  const next = emptyFolderMap();
  for (const folder of QUEUE_FOLDERS) {
    const list = Array.isArray(cache.itemsByFolder[folder]) ? cache.itemsByFolder[folder] : [];
    next[folder] = list.filter((entry) => entry && entry.file && typeof entry.file.id === 'string' && typeof entry.file.name === 'string');
  }
  const cachedFolders = cache.folders && typeof cache.folders === 'object' ? cache.folders : null;
  const usableFolders = cachedFolders && TARGET_FOLDERS.concat('posted', 'failed').every((key) => typeof cachedFolders[key]?.id === 'string');
  return {
    savedAt: typeof cache.savedAt === 'string' ? cache.savedAt : '',
    folders: usableFolders ? cachedFolders : null,
    itemsByFolder: next,
  };
}

function saveCache() {
  if (!loadedOnce) return;
  saveQueueCache({ savedAt: lastLoadedAt, folders, itemsByFolder });
}

async function mapLimit(list, limit, worker) {
  const results = new Array(list.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, list.length || 1)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      results[index] = await worker(list[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

async function buildFolderEntries(files, token) {
  const byName = new Map();
  for (const item of files) {
    if (item && typeof item.name === 'string') byName.set(item.name.toLowerCase(), item);
  }
  const videos = files
    .filter((item) => item && item.mimeType !== FOLDER_MIME && !item.trashed && isVideoName(item.name))
    .sort((a, b) => String(b.createdTime || '').localeCompare(String(a.createdTime || '')));

  return mapLimit(videos, 3, async (file) => {
    const stem = getStem(file.name).toLowerCase();
    const sidecarFile = byName.get(`${stem}.json`) || null;
    const textFile = byName.get(`${stem}.txt`) || null;
    const logFile = byName.get(`${file.name.toLowerCase()}.error.log`) || null;
    let sidecar = null;
    let textSidecar = null;
    if (sidecarFile) {
      try {
        const raw = await readTextFile(sidecarFile.id, { token });
        sidecar = { name: sidecarFile.name, ...summarizeSidecar(raw) };
      } catch (error) {
        sidecar = {
          name: sidecarFile.name,
          valid: false,
          title: '',
          earliestPublish: '',
          youtubePublishAt: '',
          error: describeError(error),
        };
      }
    } else if (textFile) {
      try {
        const raw = await readTextFile(textFile.id, { token });
        textSidecar = { name: textFile.name, ...summarizeTextSidecar(raw) };
      } catch (error) {
        textSidecar = {
          name: textFile.name,
          valid: false,
          title: '',
          bodyPreview: '',
          error: describeError(error),
        };
      }
    }
    return { file, sidecarFile, sidecar, textFile, textSidecar, logFile };
  });
}

/* -------------------------------------------------------------------------- */
/* Queue chrome: counts, setup notice, tabs, empty state                      */
/* -------------------------------------------------------------------------- */

export function entryMatchesQuery(entry, rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return true;
  const file = entry?.file || {};
  const props = file.appProperties && typeof file.appProperties === 'object' ? file.appProperties : {};
  const haystack = [
    file.name,
    entry?.sidecar?.title,
    entry?.textSidecar?.title,
    entry?.textSidecar?.bodyPreview,
    props.yt_video_id,
    props.ig_media_id,
  ].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(q);
}

export function isoToDatetimeLocal(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function datetimeLocalToUtcIso(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isSafeInstagramUrl(value) {
  const raw = String(value || '').trim();
  return raw.startsWith('https://www.instagram.com/') || raw.startsWith('https://instagram.com/');
}

function activeItems() {
  const all = Array.isArray(itemsByFolder[activeFilter]) ? itemsByFolder[activeFilter] : [];
  if (!searchQuery.trim()) return all;
  return all.filter((entry) => entryMatchesQuery(entry, searchQuery));
}

function updateBulkBar() {
  const bar = $('queueBulkBar');
  const count = $('bulkSelectedCount');
  const retrySelect = $('bulkRetryTarget');
  const keepLabel = $('bulkKeepLogLabel');
  const retryBtn = $('bulkRetryBtn');
  if (!bar) return;

  const isFailed = activeFilter === 'failed';
  const show = activeFilter !== 'posted' && selectedIds.size > 0;
  bar.hidden = !show;
  if (!show) return;
  if (count) count.textContent = `${selectedIds.size} selected`;
  if (retrySelect) retrySelect.hidden = !isFailed;
  if (keepLabel) keepLabel.hidden = !isFailed;
  if (retryBtn) retryBtn.hidden = !isFailed;
}

function clearSelection() {
  selectedIds.clear();
  updateBulkBar();
}

function updateSetupNotice() {
  const notice = $('queueSetupNotice');
  const text = $('queueSetupNoticeText');
  if (!notice || !text) return;
  const settings = loadSettings();
  const configured = isGoogleConfigured(settings);
  if (configured && getAccessToken()) {
    notice.hidden = true;
    return;
  }
  notice.hidden = false;
  if (!configured) {
    const missing = [];
    if (!settings.googleClientId) missing.push('Client ID');
    if (!settings.rootFolderId) missing.push('Folder ID');
    text.textContent = missing.length >= 2
      ? 'Set up Google & Drive in Settings'
      : `Add ${missing[0] || 'Google settings'} in Settings`;
  } else {
    text.textContent = 'Click refresh in the top bar to connect Google.';
  }
}

function updateQueueChrome() {
  const button = $('refreshQueueBtn');
  const updated = $('queueUpdatedAt');
  const list = $('queueList');
  if (button) {
    button.disabled = loading;
    button.classList.toggle('is-busy', loading);
    button.setAttribute('aria-busy', loading ? 'true' : 'false');
  }
  if (updated) {
    if (loading) updated.textContent = 'Refreshing…';
    else if (lastLoadedAt) updated.textContent = `${synced ? 'Synced' : 'Cached'} ${formatClock(lastLoadedAt)}`;
    else updated.textContent = '';
  }
  if (list) {
    list.classList.toggle('is-loading', loading);
    list.setAttribute('aria-busy', loading ? 'true' : 'false');
  }
  updateSetupNotice();
}

function renderCounts() {
  for (const node of document.querySelectorAll('[data-filter-count]')) {
    const key = node.dataset.filterCount;
    const count = QUEUE_FOLDERS.includes(key) && Array.isArray(itemsByFolder[key]) ? itemsByFolder[key].length : 0;
    node.textContent = loadedOnce || count > 0 ? String(count) : '–';
  }
}

function renderTabs() {
  for (const tab of document.querySelectorAll('.filter-tab[data-filter]')) {
    const selected = tab.dataset.filter === activeFilter;
    tab.classList.toggle('is-active', selected);
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
  }
}

/* -------------------------------------------------------------------------- */
/* Queue cards                                                                */
/* -------------------------------------------------------------------------- */

function renderBadges(entry) {
  const row = make('div', 'badge-row');
  const file = entry.file;
  const props = file.appProperties && typeof file.appProperties === 'object' ? file.appProperties : {};
  const ytDone = props.yt_done === 'true' || props.yt_done === true;
  const ytId = typeof props.yt_video_id === 'string' ? props.yt_video_id.trim() : '';
  const igDone = props.ig_done === 'true' || props.ig_done === true;
  const igId = typeof props.ig_media_id === 'string' ? props.ig_media_id.trim() : '';
  const igPermalink = typeof props.ig_permalink === 'string' ? props.ig_permalink.trim() : '';

  if (ytDone || ytId) {
    const badge = make('span', 'badge badge--ok');
    if (/^[A-Za-z0-9_-]{1,64}$/.test(ytId)) {
      const link = make('a', 'badge__link');
      link.href = `https://youtube.com/shorts/${encodeURIComponent(ytId)}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = `Open on YouTube (${ytId})`;
      link.append(icon('i-youtube', 'icon'), document.createTextNode('Open on YouTube'), icon('i-external', 'icon'));
      badge.appendChild(link);
    } else {
      badge.textContent = ytDone ? 'YT Done' : 'YouTube ID present';
    }
    row.appendChild(badge);
  }

  if (igDone || igId) {
    const badge = make('span', 'badge badge--ok');
    if (isSafeInstagramUrl(igPermalink)) {
      const link = make('a', 'badge__link');
      link.href = igPermalink;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = 'Open on Instagram';
      link.append(icon('i-instagram', 'icon'), document.createTextNode('Open on Instagram'), icon('i-external', 'icon'));
      badge.appendChild(link);
    } else if (igId) {
      const shortId = igId.length > 14 ? `${igId.slice(0, 12)}…` : igId;
      badge.title = `Instagram media ID: ${igId}`;
      badge.append(icon('i-instagram', 'icon'), document.createTextNode(`IG ${shortId}`));
      const copyBtn = make('button', 'badge__copy-btn');
      copyBtn.type = 'button';
      copyBtn.dataset.action = 'copy-ig-id';
      copyBtn.dataset.copyValue = igId;
      copyBtn.setAttribute('aria-label', `Copy Instagram media ID ${igId}`);
      copyBtn.title = 'Copy Instagram media ID';
      copyBtn.appendChild(icon('i-copy', 'icon'));
      badge.appendChild(copyBtn);
    } else {
      badge.textContent = 'IG Done';
    }
    row.appendChild(badge);
  }
  return row;
}

function renderSidecar(entry) {
  const box = make('div', 'sidecar-summary');
  const titleRow = make('div', 'sidecar-summary__title');
  const meta = make('div', 'sidecar-summary__meta');
  const { sidecarFile, sidecar, textFile, textSidecar } = entry;

  if (!sidecarFile || !sidecar) {
    if (textFile && textSidecar) {
      titleRow.append(icon('i-file'), make('span', '', textSidecar.title || 'Untitled clip'));
      meta.append(make('span', 'badge badge--folder', '.txt'), make('span', '', textFile.name));
      if (textSidecar.valid && textSidecar.bodyPreview) {
        meta.append(make('span', '', textSidecar.bodyPreview));
      } else if (textSidecar.error) {
        meta.append(make('span', '', textSidecar.error));
      }
      box.append(titleRow, meta);
      return box;
    }
    titleRow.append(icon('i-file'), make('span', '', 'No sidecar'));
    meta.append(make('span', '', 'Uses filename fallback'));
    box.append(titleRow, meta);
    return box;
  }

  if (!sidecar.valid) {
    titleRow.append(icon('i-file'), make('span', '', sidecar.title || 'Sidecar summary unavailable'));
    meta.append(make('span', '', sidecarFile.name));
    if (sidecar.error) meta.append(make('span', '', sidecar.error));
    box.append(titleRow, meta);
    return box;
  }

  titleRow.append(icon('i-file'), make('span', '', sidecar.title || 'Untitled clip'));
  meta.append(make('span', '', sidecarFile.name));
  if (sidecar.earliestPublish) meta.append(make('span', '', `Earliest publish: ${formatWhen(sidecar.earliestPublish)}`));
  if (sidecar.youtubePublishAt) meta.append(make('span', '', `YouTube publish_at: ${formatWhen(sidecar.youtubePublishAt)}`));
  if (!sidecar.earliestPublish && !sidecar.youtubePublishAt) meta.append(make('span', '', 'No publish schedule set'));
  box.append(titleRow, meta);
  return box;
}

function actionButton({ action, label, iconName, className = 'btn btn--secondary btn--small', folder, file }) {
  const button = make('button', className);
  button.type = 'button';
  button.dataset.action = action;
  button.dataset.folder = folder;
  button.dataset.id = file.id;
  if (iconName) button.appendChild(icon(iconName));
  button.appendChild(document.createTextNode(label));
  return button;
}

function renderRetryControls(entry, folder) {
  const file = entry.file;
  const row = make('div', 'inline-actions');

  const select = make('select', 'input select');
  select.dataset.role = 'retry-target';
  select.setAttribute('aria-label', `Retry target folder for ${file.name}`);
  select.style.maxWidth = '190px';
  for (const target of TARGET_FOLDERS) {
    const option = make('option', '', target === 'post-all' ? 'post-all · both' : target === 'youtube' ? 'youtube · Shorts' : 'instagram · Reels');
    option.value = target;
    select.appendChild(option);
  }

  const keepLabel = make('label', 'retry-checkbox');
  const checkbox = make('input');
  checkbox.type = 'checkbox';
  checkbox.checked = false;
  checkbox.dataset.role = 'keep-log';
  keepLabel.append(checkbox, document.createTextNode('Keep .error.log'));

  const button = actionButton({ action: 'retry', label: 'Move & retry', iconName: 'i-retry', folder, file });
  row.append(select, keepLabel, button);
  return row;
}

function iconActionButton({ action, ariaLabel, iconName, className = 'btn btn--ghost btn--icon', folder, file }) {
  const button = make('button', className);
  button.type = 'button';
  button.dataset.action = action;
  button.dataset.folder = folder;
  button.dataset.id = file.id;
  button.setAttribute('aria-label', ariaLabel);
  button.title = ariaLabel;
  button.appendChild(icon(iconName));
  return button;
}

function renderQueueItem(entry, folder) {
  const file = entry.file;
  const card = make('article', 'queue-item');
  card.dataset.id = file.id;
  card.dataset.folder = folder;

  const head = make('div', 'queue-item__head');
  if (folder !== 'posted') {
    const check = make('input', 'queue-item__select');
    check.type = 'checkbox';
    check.checked = selectedIds.has(file.id);
    check.dataset.role = 'select-item';
    check.dataset.id = file.id;
    check.setAttribute('aria-label', `Select ${file.name}`);
    head.appendChild(check);
  }
  const title = make('div', 'queue-item__title');
  const name = make('div', 'queue-item__name');
  name.append(icon(folder === 'failed' ? 'i-alert' : 'i-compose'), make('span', '', file.name));
  const folderBadge = make('span', 'badge badge--folder', folder);
  title.append(name, folderBadge);

  const sub = make('div', 'queue-item__sub');
  const when = make('time', '', formatShortWhen(file.createdTime));
  if (file.createdTime && !Number.isNaN(new Date(file.createdTime).getTime())) when.dateTime = file.createdTime;
  sub.append(when, make('span', '', formatSize(file.size)));

  const actions = make('div', 'queue-item__actions');
  if (TARGET_FOLDERS.includes(folder)) {
    actions.append(iconActionButton({
      action: 'edit',
      ariaLabel: `Edit sidecar for ${file.name}`,
      iconName: 'i-edit',
      className: 'btn btn--ghost btn--icon',
      folder,
      file,
    }));
  }
  if (folder === 'failed') {
    actions.append(iconActionButton({
      action: 'log',
      ariaLabel: `View error log for ${file.name}`,
      iconName: 'i-file',
      className: 'btn btn--secondary btn--icon',
      folder,
      file,
    }));
  }
  if (folder !== 'posted') {
    actions.append(iconActionButton({
      action: 'delete',
      ariaLabel: `Delete ${file.name}`,
      iconName: 'i-trash',
      className: 'btn btn--ghost btn--icon btn--danger-text',
      folder,
      file,
    }));
  }
  head.append(title, sub);
  if (actions.childElementCount) head.appendChild(actions);
  card.appendChild(head);

  const badges = renderBadges(entry);
  if (badges.childElementCount) card.appendChild(badges);
  card.appendChild(renderSidecar(entry));
  if (folder === 'failed') card.appendChild(renderRetryControls(entry, folder));
  return card;
}

function emptyCopy() {
  if (loading) return ['Loading queue…', 'Reading the five folders from Google Drive. This usually takes a few seconds.'];
  if (loadError) return ['Could not load the queue', loadError];
  const settings = loadSettings();
  if (!isGoogleConfigured(settings)) {
    return ['Set up Google & Drive', 'Add Client ID & Folder ID in Settings.'];
  }
  if (!getAccessToken()) {
    return ['Connect Google', 'Click refresh in the top bar to load the queue.'];
  }
  if (activeFilter === 'failed') return ['No failures', 'Nothing is waiting in failed/. Clips that fail to publish will appear here with their error log.'];
  if (activeFilter === 'posted') return ['No posted history yet', 'Published clips appear here after the poster moves them to posted/. They are kept for your records.'];
  return [`Nothing in ${activeFilter}/`, 'Upload a clip from Compose, or refresh after the poster runs.'];
}

function renderList() {
  const list = $('queueList');
  const empty = $('queueEmpty');
  if (!list || !empty) return;
  const items = activeItems();
  list.textContent = '';
  for (const entry of items) list.appendChild(renderQueueItem(entry, activeFilter));

  updateBulkBar();
  empty.hidden = items.length > 0;
  if (!items.length) {
    if (searchQuery.trim()) {
      $('queueEmptyTitle').textContent = 'No matching clips';
      $('queueEmptyText').textContent = `Nothing in ${activeFilter}/ matches “${searchQuery.trim()}”.`;
    } else {
      const [title, text] = emptyCopy();
      $('queueEmptyTitle').textContent = title;
      $('queueEmptyText').textContent = text;
    }
  }
}

function renderQueue() {
  renderTabs();
  renderCounts();
  renderList();
  updateQueueChrome();
}

/* -------------------------------------------------------------------------- */
/* Refreshing the Drive queue                                                 */
/* -------------------------------------------------------------------------- */

async function refreshQueue({ promptAuth = false, quiet = false } = {}) {
  if (loading) {
    queuedRefresh = {
      promptAuth: Boolean(queuedRefresh?.promptAuth || promptAuth),
      quiet: Boolean(queuedRefresh?.quiet && quiet),
    };
    return false;
  }

  const settings = loadSettings();
  if (hasGithubPat(settings) && !runsLoading) refreshWorkflowRuns({ quiet: true }).catch(() => {});

  if (!isGoogleConfigured(settings)) {
    loadError = '';
    updateQueueChrome();
    return false;
  }

  // Must happen synchronously in the click before any await so the popup is allowed.
  let tokenPromise = null;
  if (!getAccessToken() && promptAuth) {
    try {
      tokenPromise = connectGoogle(settings.googleClientId);
    } catch (error) {
      deps.notify(describeError(error), 'error');
      return false;
    }
  }
  if (!getAccessToken() && !tokenPromise) {
    updateQueueChrome();
    return false;
  }

  loading = true;
  loadError = '';
  const sequence = ++loadSequence;
  const quietMode = Boolean(quiet);
  updateQueueChrome();
  renderList();

  try {
    if (tokenPromise) await tokenPromise;
    const token = getAccessToken();
    if (!token) throw new Error('Google Drive session expired. Tap Reconnect Google, then refresh the queue.');

    const located = await locateFolders(settings.rootFolderId, { token });
    const lists = await Promise.all(QUEUE_FOLDERS.map((folder) => listFolderItems(located[folder].id, { token })));
    const next = emptyFolderMap();
    for (let index = 0; index < QUEUE_FOLDERS.length; index += 1) {
      next[QUEUE_FOLDERS[index]] = await buildFolderEntries(lists[index], token);
    }
    if (sequence !== loadSequence) return false;

    folders = located;
    itemsByFolder = next;
    loadedOnce = true;
    synced = true;
    lastLoadedAt = new Date().toISOString();
    loadError = '';
    lastErrorCode = '';
    saveCache();
    return true;
  } catch (error) {
    if (sequence !== loadSequence) return false;
    loadError = describeError(error);
    lastErrorCode = String(error?.code || 'queue_load_failed');
    if (!quietMode) deps.notify(loadError, 'error');
    return false;
  } finally {
    if (sequence === loadSequence) {
      loading = false;
      renderQueue();
      const pending = queuedRefresh;
      queuedRefresh = null;
      if (pending) refreshQueue(pending).catch(() => {});
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Item actions: delete, view error log, retry from failed/                   */
/* -------------------------------------------------------------------------- */

function findItem(folder, id) {
  const list = Array.isArray(itemsByFolder[folder]) ? itemsByFolder[folder] : [];
  return list.find((entry) => entry?.file?.id === id) || null;
}

function dropItem(folder, id) {
  const list = Array.isArray(itemsByFolder[folder]) ? itemsByFolder[folder] : [];
  itemsByFolder[folder] = list.filter((entry) => entry?.file?.id !== id);
  saveCache();
  renderQueue();
}

async function deleteQueueItem(entry, folder, button) {
  const file = entry.file;
  const ok = await deps.confirmAction({
    title: 'Delete queued video?',
    message: `“${file.name}” and its paired .json/.txt sidecars will be permanently deleted from ${folder}/ in Google Drive. This cannot be undone.`,
    confirmLabel: 'Delete video',
  });
  if (!ok) return;

  setButtonBusy(button, true);
  try {
    const token = requireToken();
    await deleteVideoWithSidecars(file, { token });
    dropItem(folder, file.id);
    deps.notify(`Deleted ${file.name} from ${folder}/.`, 'ok');
    await refreshQueue({ quiet: true });
  } catch (error) {
    deps.notify(describeError(error), 'error');
    setButtonBusy(button, false);
  }
}

async function retryQueueItem(entry, folder, card, button) {
  const file = entry.file;
  if (!folders?.['post-all'] || !folders?.youtube || !folders?.instagram || !folders?.failed) {
    deps.notify('Refresh the queue so the Drive folders are up to date, then try again.', 'error');
    return;
  }
  const select = card.querySelector('select[data-role="retry-target"]');
  const target = select && TARGET_FOLDERS.includes(select.value) ? select.value : '';
  if (!target) {
    deps.notify('Choose post-all, youtube, or instagram as the retry target.', 'error');
    return;
  }
  const keepCheckbox = card.querySelector('input[data-role="keep-log"]');
  const deleteLog = keepCheckbox ? !keepCheckbox.checked : true;

  const ok = await deps.confirmAction({
    title: 'Retry failed item?',
    message: `Move “${file.name}” and its .json/.txt sidecars from failed/ to ${target}/. ${deleteLog ? 'The matching .error.log in failed/ will be deleted.' : 'The matching .error.log will be kept in failed/.'} The next workflow run will pick it up.`,
    confirmLabel: 'Move & retry',
  });
  if (!ok) return;

  setButtonBusy(button, true);
  try {
    const token = requireToken();
    await retryFailedItem(file, folders, target, { token, deleteLog });
    dropItem('failed', file.id);
    deps.notify(`Moved ${file.name} to ${target}/. It will be retried on the next workflow run.`, 'ok');
    await refreshQueue({ quiet: true });
  } catch (error) {
    deps.notify(describeError(error), 'error');
    setButtonBusy(button, false);
  }
}

async function copyText(value, successMsg) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
    } else {
      const area = document.createElement('textarea');
      area.value = value;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    deps.notify(successMsg, 'ok');
  } catch {
    deps.notify('Could not copy to clipboard.', 'error');
  }
}

/* -------------------------------------------------------------------------- */
/* In-place .json sidecar editor (#7)                                         */
/* -------------------------------------------------------------------------- */

function defaultSidecarObject(videoName) {
  return {
    title: getStem(videoName).replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim(),
    description: '',
    hashtags: [],
    youtube: {
      privacy: 'public',
      category_id: '22',
      tags: [],
      publish_at: null,
      made_for_kids: false,
      has_paid_product_placement: false,
      contains_synthetic_media: false,
    },
    instagram: {
      media_type: 'REELS',
      share_to_feed: true,
      trial_reel: false,
      thumb_offset: null,
    },
    earliest_publish_utc: null,
  };
}

async function openSidecarEditor(entry, folder) {
  const dialog = $('sidecarDialog');
  const errNode = $('sidecarDialogError');
  const metaNode = $('sidecarDialogMeta');
  if (!dialog) return;

  editingEntry = entry;
  editingFolder = folder;
  editingRawPayload = defaultSidecarObject(entry.file.name);
  if (errNode) {
    errNode.hidden = true;
    errNode.textContent = '';
  }
  if (metaNode) {
    metaNode.textContent = entry.sidecarFile
      ? `Editing ${entry.sidecarFile.name} in ${folder}/`
      : `Creates new ${getStem(entry.file.name)}.json in ${folder}/`;
  }

  if (entry.sidecarFile?.id) {
    try {
      const token = requireToken();
      const rawText = await readTextFile(entry.sidecarFile.id, { token });
      const parsed = JSON.parse(String(rawText || '').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        editingRawPayload = {
          ...defaultSidecarObject(entry.file.name),
          ...parsed,
          youtube: {
            ...defaultSidecarObject(entry.file.name).youtube,
            ...(parsed.youtube && typeof parsed.youtube === 'object' ? parsed.youtube : {}),
          },
          instagram: {
            ...defaultSidecarObject(entry.file.name).instagram,
            ...(parsed.instagram && typeof parsed.instagram === 'object' ? parsed.instagram : {}),
          },
        };
      }
    } catch (error) {
      deps.notify(`Could not load sidecar JSON: ${describeError(error)}`, 'error');
      return;
    }
  }

  const yt = editingRawPayload.youtube || {};
  $('editSidecarTitle').value = typeof editingRawPayload.title === 'string' ? editingRawPayload.title : '';
  $('editSidecarDescription').value = typeof editingRawPayload.description === 'string' ? editingRawPayload.description : '';
  $('editSidecarHashtags').value = Array.isArray(editingRawPayload.hashtags) ? editingRawPayload.hashtags.join(', ') : '';
  $('editSidecarPrivacy').value = ['public', 'unlisted', 'private'].includes(yt.privacy) ? yt.privacy : 'public';
  $('editSidecarPublishAt').value = isoToDatetimeLocal(yt.publish_at);
  $('editSidecarEarliest').value = isoToDatetimeLocal(editingRawPayload.earliest_publish_utc);
  openDialog(dialog);
  $('editSidecarTitle').focus();
}

async function saveSidecarEditor(event) {
  event.preventDefault();
  if (!editingEntry || !editingRawPayload) return;
  const errNode = $('sidecarDialogError');
  const saveBtn = $('sidecarSaveBtn');
  if (errNode) {
    errNode.hidden = true;
    errNode.textContent = '';
  }

  const title = $('editSidecarTitle').value.trim();
  const description = $('editSidecarDescription').value.trim();
  const hashtags = normalizeHashtags($('editSidecarHashtags').value.split(/[\s,]+/));
  const privacy = ['public', 'unlisted', 'private'].includes($('editSidecarPrivacy').value)
    ? $('editSidecarPrivacy').value
    : 'public';
  const publishAt = datetimeLocalToUtcIso($('editSidecarPublishAt').value);
  const earliest = datetimeLocalToUtcIso($('editSidecarEarliest').value);

  const updated = {
    ...editingRawPayload,
    title,
    description,
    hashtags,
    youtube: {
      ...(editingRawPayload.youtube || {}),
      privacy,
      publish_at: publishAt,
    },
    earliest_publish_utc: earliest,
  };

  setButtonBusy(saveBtn, true);
  try {
    const token = requireToken();
    const jsonText = `${JSON.stringify(updated, null, 2)}\n`;
    if (editingEntry.sidecarFile?.id) {
      await updateTextFile(editingEntry.sidecarFile.id, jsonText, { options: { token } });
      editingEntry.sidecar = { name: editingEntry.sidecarFile.name, ...summarizeSidecar(jsonText) };
    } else {
      const parentId = (Array.isArray(editingEntry.file.parents) && editingEntry.file.parents[0]) || folders?.[editingFolder]?.id;
      if (!parentId) throw new Error(`Folder ID for ${editingFolder}/ is unknown. Refresh the queue first.`);
      const created = await uploadSidecar({
        videoName: editingEntry.file.name,
        parentId,
        sidecar: updated,
        options: { token },
      });
      editingEntry.sidecarFile = created.file;
      editingEntry.sidecar = { name: created.name, ...summarizeSidecar(jsonText) };
    }
    saveCache();
    renderList();
    closeDialog($('sidecarDialog'));
    deps.notify('Sidecar saved to Drive.', 'ok');
  } catch (error) {
    const message = describeError(error);
    if (errNode) {
      errNode.textContent = message;
      errNode.hidden = false;
    }
    deps.notify(message, 'error');
  } finally {
    setButtonBusy(saveBtn, false);
  }
}

/* -------------------------------------------------------------------------- */
/* Bulk actions (#10)                                                         */
/* -------------------------------------------------------------------------- */

async function handleBulkDelete() {
  const ids = Array.from(selectedIds);
  if (!ids.length) return;
  const folder = activeFilter;
  const ok = await deps.confirmAction({
    title: `Delete ${ids.length} item${ids.length === 1 ? '' : 's'}?`,
    message: `Selected videos and their paired sidecars will be permanently deleted from ${folder}/. This cannot be undone.`,
    confirmLabel: 'Delete selected',
  });
  if (!ok) return;

  const btn = $('bulkDeleteBtn');
  setButtonBusy(btn, true);
  let deletedCount = 0;
  try {
    const token = requireToken();
    for (const id of ids) {
      const entry = findItem(folder, id);
      if (!entry) continue;
      await deleteVideoWithSidecars(entry.file, { token });
      itemsByFolder[folder] = (itemsByFolder[folder] || []).filter((item) => item?.file?.id !== id);
      selectedIds.delete(id);
      deletedCount += 1;
    }
    saveCache();
    deps.notify(`Deleted ${deletedCount} item${deletedCount === 1 ? '' : 's'}.`, 'ok');
    renderQueue();
    await refreshQueue({ quiet: true });
  } catch (error) {
    deps.notify(describeError(error), 'error');
    renderQueue();
  } finally {
    setButtonBusy(btn, false);
  }
}

async function handleBulkRetry() {
  const ids = Array.from(selectedIds);
  if (!ids.length || activeFilter !== 'failed') return;
  if (!folders?.['post-all'] || !folders?.youtube || !folders?.instagram || !folders?.failed) {
    deps.notify('Refresh the queue so Drive folders are loaded first.', 'error');
    return;
  }
  const target = TARGET_FOLDERS.includes($('bulkRetryTarget')?.value) ? $('bulkRetryTarget').value : 'post-all';
  const keepLog = Boolean($('bulkKeepErrorLog')?.checked);
  const ok = await deps.confirmAction({
    title: `Retry ${ids.length} failed item${ids.length === 1 ? '' : 's'}?`,
    message: `Move selected items from failed/ to ${target}/. ${keepLog ? 'Error logs will be kept in failed/.' : 'Error logs will be deleted.'}`,
    confirmLabel: 'Retry selected',
  });
  if (!ok) return;

  const btn = $('bulkRetryBtn');
  setButtonBusy(btn, true);
  let retried = 0;
  try {
    const token = requireToken();
    for (const id of ids) {
      const entry = findItem('failed', id);
      if (!entry) continue;
      await retryFailedItem(entry.file, folders, target, { token, deleteLog: !keepLog });
      itemsByFolder.failed = (itemsByFolder.failed || []).filter((item) => item?.file?.id !== id);
      selectedIds.delete(id);
      retried += 1;
    }
    saveCache();
    deps.notify(`Moved ${retried} item${retried === 1 ? '' : 's'} to ${target}/.`, 'ok');
    renderQueue();
    await refreshQueue({ quiet: true });
  } catch (error) {
    deps.notify(describeError(error), 'error');
    renderQueue();
  } finally {
    setButtonBusy(btn, false);
  }
}

async function openErrorLog(entry) {
  const dialog = $('logDialog');
  const content = $('logDialogContent');
  const title = $('logDialogTitle');
  if (!dialog || !content || !title) return;

  const expectedName = `${entry.file.name}.error.log`;
  title.textContent = entry.logFile?.name || expectedName;
  if (!entry.logFile?.id) {
    content.textContent = `No ${expectedName} file was found in failed/ for this video. The poster may not have written a log, or it was already removed.`;
    openDialog(dialog);
    return;
  }

  content.textContent = 'Loading error log…';
  openDialog(dialog);
  try {
    const token = requireToken();
    const text = await readTextFile(entry.logFile.id, { token });
    content.textContent = String(text || '').trim() ? String(text) : '(The error log is empty.)';
  } catch (error) {
    const message = describeError(error);
    content.textContent = `Could not load the error log:\n${message}`;
    deps.notify(message, 'error');
  }
}

/* -------------------------------------------------------------------------- */
/* GitHub Actions: recent runs + dispatch                                     */
/* -------------------------------------------------------------------------- */

function workflowConfig(settings) {
  const hasPat = hasGithubPat(settings);
  const validRepo = isValidRepo(settings.githubRepo);
  const validWorkflow = isValidWorkflowFile(settings.workflowFile);
  return { hasPat, validRepo, validWorkflow, ready: hasPat && validRepo && validWorkflow };
}

function updateWorkflowChrome() {
  const badge = $('workflowPatStatus');
  const button = $('runWorkflowBtn');
  const link = $('workflowLink');
  if (!badge) return;
  const settings = loadSettings();
  const { hasPat, validRepo, validWorkflow, ready } = workflowConfig(settings);

  badge.classList.remove('badge--ok', 'badge--warn', 'badge--neutral', 'badge--danger');
  if (!hasPat) {
    badge.classList.add('badge--neutral');
    badge.textContent = 'No PAT';
  } else if (!validRepo || !validWorkflow) {
    badge.classList.add('badge--warn');
    badge.textContent = 'Check config';
  } else {
    badge.classList.add('badge--ok');
    badge.textContent = 'PAT ready';
  }

  if (button) {
    button.disabled = workflowBusy || !ready;
    button.classList.toggle('is-busy', workflowBusy);
    button.setAttribute('aria-busy', workflowBusy ? 'true' : 'false');
  }
  if (link) link.href = getWorkflowUrl(settings);
}

function showWorkflowMessage(message, tone = 'info') {
  const box = $('workflowMessage');
  if (!box) return;
  box.className = `banner banner--${tone}`;
  $('workflowMessageText').textContent = message;
  box.hidden = false;
}

function hideWorkflowMessage() {
  const box = $('workflowMessage');
  if (!box) return;
  box.hidden = true;
  const text = $('workflowMessageText');
  if (text) text.textContent = '';
}

function createRunItem(run) {
  const safeUrl = typeof run?.htmlUrl === 'string' && run.htmlUrl.startsWith('https://github.com/') ? run.htmlUrl : '';
  const card = make(safeUrl ? 'a' : 'div', 'run-item');
  if (safeUrl) {
    card.href = safeUrl;
    card.target = '_blank';
    card.rel = 'noopener noreferrer';
  }

  const main = make('div', 'run-item__main');
  const num = make('span', 'run-item__num', run?.runNumber !== null && run?.runNumber !== undefined ? `#${run.runNumber}` : '—');

  const rawKey = String(run?.conclusion || run?.status || 'neutral').toLowerCase();
  const statusKey = STATUS_CLASSES.has(rawKey) ? rawKey : 'neutral';
  const pill = make('span', `run-status run-status--${statusKey}`);
  pill.append(make('span', 'run-status__dot'), document.createTextNode(prettyStatus(run?.conclusion || run?.status)));

  const title = make('span', 'run-item__title', run?.displayTitle || 'Workflow run');
  const meta = make('span', 'run-item__meta', formatShortWhen(run?.createdAt || run?.updatedAt));

  main.append(num, pill, title, meta);
  card.appendChild(main);
  if (safeUrl) card.appendChild(icon('i-external', 'icon run-item__link-icon'));
  return card;
}

function renderRuns() {
  const list = $('workflowRuns');
  const empty = $('workflowRunsEmpty');
  if (!list || !empty) return;
  list.textContent = '';
  for (const run of runs) list.appendChild(createRunItem(run));

  const settings = loadSettings();
  const { hasPat, validRepo, validWorkflow, ready } = workflowConfig(settings);
  if (runsLoading) {
    empty.hidden = runs.length > 0;
    if (!runs.length) empty.textContent = 'Loading recent runs…';
    return;
  }
  if (!ready) {
    empty.hidden = false;
    empty.textContent = !hasPat
      ? 'Add PAT in Settings to view recent runs.'
      : !validRepo
        ? 'Fix repository in Settings (owner/repo).'
        : 'Fix workflow filename in Settings (e.g. publish.yml).';
    return;
  }
  if (!runs.length) {
    empty.hidden = false;
    empty.textContent = runsError ? `Could not load runs: ${runsError}` : 'No workflow runs yet. Use Run Workflow Now to start one.';
    return;
  }
  empty.hidden = true;
}

async function refreshWorkflowRuns({ quiet = false } = {}) {
  const settings = loadSettings();
  updateWorkflowChrome();
  const { ready } = workflowConfig(settings);
  if (!ready) {
    runsSequence += 1;
    runs = [];
    runsLoading = false;
    runsError = '';
    renderRuns();
    return false;
  }

  const sequence = ++runsSequence;
  runsLoading = true;
  runsError = '';
  if (!runs.length) renderRuns();
  try {
    const next = await listWorkflowRuns({ settings, perPage: 5 });
    if (sequence !== runsSequence) return false;
    runs = Array.isArray(next) ? next.slice(0, 5) : [];
    runsError = '';
    return true;
  } catch (error) {
    if (sequence !== runsSequence) return false;
    runsError = describeError(error);
    if (!quiet) deps.notify(runsError, 'error');
    return false;
  } finally {
    if (sequence === runsSequence) {
      runsLoading = false;
      renderRuns();
    }
  }
}

function scheduleRunsRefresh(delay = 3500) {
  if (runsTimer) clearTimeout(runsTimer);
  runsTimer = setTimeout(() => {
    runsTimer = null;
    refreshWorkflowRuns({ quiet: true }).catch(() => {});
  }, delay);
}

async function runWorkflowNow() {
  if (workflowBusy) return;
  const settings = loadSettings();
  const { hasPat, validRepo, validWorkflow } = workflowConfig(settings);
  if (!hasPat) {
    const message = 'Add a fine-grained GitHub PAT in Settings to run the workflow.';
    showWorkflowMessage(message, 'warn');
    deps.notify(message, 'error');
    return;
  }
  if (!validRepo || !validWorkflow) {
    const message = 'Fix the GitHub repository or workflow filename in Settings before running the workflow.';
    showWorkflowMessage(message, 'warn');
    deps.notify(message, 'error');
    return;
  }

  const onlyRaw = $('workflowOnly')?.value || 'all';
  const only = ALLOWED_ONLY.includes(onlyRaw) ? onlyRaw : 'all';
  const maxRaw = Number.parseInt(String($('workflowMaxVideos')?.value ?? ''), 10);
  if (!Number.isFinite(maxRaw) || maxRaw < 1 || maxRaw > MAX_WORKFLOW_VIDEOS) {
    const message = `Max videos must be a whole number from 1 to ${MAX_WORKFLOW_VIDEOS}.`;
    showWorkflowMessage(message, 'warn');
    deps.notify(message, 'error');
    $('workflowMaxVideos')?.focus();
    return;
  }
  const maxVideos = Math.min(maxRaw, MAX_WORKFLOW_VIDEOS);
  const dryRun = Boolean($('workflowDryRun')?.checked);

  if (!dryRun) {
    const ok = await deps.confirmAction({
      title: 'Publish for real?',
      message: `This dispatches ${settings.workflowFile} on ${settings.githubBranch || 'main'} with dry_run=false, only=${only}, max_videos=${maxVideos}. Eligible videos in Drive will be published to the selected platform(s).`,
      confirmLabel: 'Run for real',
    });
    if (!ok) return;
  }

  workflowBusy = true;
  updateWorkflowChrome();
  showWorkflowMessage(
    `Dispatching ${settings.workflowFile} · dry_run=${dryRun ? 'true' : 'false'}, only=${only}, max_videos=${maxVideos}…`,
    'info',
  );

  try {
    await dispatchWorkflow({ dryRun, maxVideos, only, settings });
    const message = `Workflow dispatched (dry_run=${dryRun ? 'true' : 'false'}, only=${only}, max_videos=${maxVideos}). GitHub may take a few seconds to list the new run.`;
    showWorkflowMessage(message, 'success');
    deps.notify('Workflow dispatched.', 'ok');
    scheduleRunsRefresh(3500);
  } catch (error) {
    const message = describeError(error);
    showWorkflowMessage(`Workflow was not dispatched: ${message}`, 'danger');
    deps.notify(message, 'error');
  } finally {
    workflowBusy = false;
    updateWorkflowChrome();
  }
}

/* -------------------------------------------------------------------------- */
/* Event handlers + init                                                      */
/* -------------------------------------------------------------------------- */

function setActiveFilter(filter) {
  if (!QUEUE_FOLDERS.includes(filter)) return;
  activeFilter = filter;
  clearSelection();
  renderTabs();
  renderList();
}

async function handleListClick(event) {
  const checkbox = event.target.closest('input[data-role="select-item"]');
  if (checkbox) {
    const id = checkbox.dataset.id;
    if (checkbox.checked) selectedIds.add(id);
    else selectedIds.delete(id);
    updateBulkBar();
    return;
  }

  const copyBtn = event.target.closest('button[data-action="copy-ig-id"]');
  if (copyBtn) {
    await copyText(copyBtn.dataset.copyValue || '', 'Copied IG media ID.');
    return;
  }

  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const folder = button.dataset.folder || activeFilter;
  const entry = findItem(folder, button.dataset.id);
  if (!entry) {
    deps.notify('That item is no longer in the loaded queue. Refresh and try again.', 'info');
    return;
  }
  const action = button.dataset.action;
  if (action === 'edit') {
    await openSidecarEditor(entry, folder);
  } else if (action === 'delete') {
    await deleteQueueItem(entry, folder, button);
  } else if (action === 'log') {
    await openErrorLog(entry);
  } else if (action === 'retry') {
    const card = button.closest('.queue-item');
    if (card) await retryQueueItem(entry, folder, card, button);
  }
}

/**
 * Initialise the Queue & History view.
 * @param {{notify?:Function,confirmAction?:Function,onNavigate?:Function}} [options]
 */
export function initQueue(options = {}) {
  if (controller) return controller;
  if (typeof document === 'undefined') throw new Error('initQueue() requires a browser document.');

  deps = normalizeDeps(options);
  if (isGoogleConfigured(loadSettings())) {
    const cache = readCache();
    if (cache) {
      folders = cache.folders;
      itemsByFolder = cache.itemsByFolder;
      loadedOnce = true;
      lastLoadedAt = cache.savedAt;
      synced = false;
    }
  }

  const tabs = document.querySelector('.filter-tabs');
  if (tabs) {
    tabs.addEventListener('click', (event) => {
      const tab = event.target.closest('.filter-tab[data-filter]');
      if (tab) setActiveFilter(tab.dataset.filter);
    });
    tabs.addEventListener('keydown', (event) => {
      const tab = event.target.closest('.filter-tab[data-filter]');
      if (!tab) return;
      const index = QUEUE_FOLDERS.indexOf(tab.dataset.filter);
      let next = index;
      if (event.key === 'ArrowRight') next = (index + 1) % QUEUE_FOLDERS.length;
      else if (event.key === 'ArrowLeft') next = (index - 1 + QUEUE_FOLDERS.length) % QUEUE_FOLDERS.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = QUEUE_FOLDERS.length - 1;
      else return;
      event.preventDefault();
      setActiveFilter(QUEUE_FOLDERS[next]);
      tabs.querySelector(`.filter-tab[data-filter="${QUEUE_FOLDERS[next]}"]`)?.focus();
    });
  }

  $('queueList')?.addEventListener('click', (event) => {
    handleListClick(event).catch((error) => deps.notify(describeError(error), 'error'));
  });
  $('refreshQueueBtn')?.addEventListener('click', () => {
    hideWorkflowMessage();
    refreshQueue({ promptAuth: true }).catch((error) => deps.notify(describeError(error), 'error'));
  });
  $('runWorkflowBtn')?.addEventListener('click', () => {
    runWorkflowNow().catch((error) => deps.notify(describeError(error), 'error'));
  });

  $('logDialogCloseBtn')?.addEventListener('click', () => closeDialog($('logDialog')));
  $('logDialog')?.addEventListener('click', (event) => {
    if (event.target === $('logDialog')) closeDialog($('logDialog'));
  });
  $('queueSearchInput')?.addEventListener('input', (event) => {
    searchQuery = String(event.target.value || '');
    renderList();
  });
  $('bulkClearBtn')?.addEventListener('click', () => {
    clearSelection();
    renderList();
  });
  $('bulkDeleteBtn')?.addEventListener('click', () => {
    handleBulkDelete().catch((error) => deps.notify(describeError(error), 'error'));
  });
  $('bulkRetryBtn')?.addEventListener('click', () => {
    handleBulkRetry().catch((error) => deps.notify(describeError(error), 'error'));
  });
  $('sidecarForm')?.addEventListener('submit', (event) => {
    saveSidecarEditor(event).catch((error) => deps.notify(describeError(error), 'error'));
  });
  for (const btn of document.querySelectorAll('#sidecarDialog [data-close-dialog]')) {
    btn.addEventListener('click', () => closeDialog($('sidecarDialog')));
  }
  $('sidecarDialog')?.addEventListener('click', (event) => {
    if (event.target === $('sidecarDialog')) closeDialog($('sidecarDialog'));
  });

  renderTabs();
  renderCounts();
  renderList();
  updateQueueChrome();
  updateWorkflowChrome();
  renderRuns();

  if (hasGithubPat(loadSettings())) {
    refreshWorkflowRuns({ quiet: true }).catch(() => {});
  }

  controller = {
    refresh(options = {}) {
      return refreshQueue(options);
    },
    reloadSettings() {
      loadSequence += 1;
      runsSequence += 1;
      if (runsTimer) {
        clearTimeout(runsTimer);
        runsTimer = null;
      }
      loading = false;
      runsLoading = false;
      queuedRefresh = null;
      folders = null;
      itemsByFolder = emptyFolderMap();
      loadedOnce = false;
      lastLoadedAt = '';
      synced = false;
      loadError = '';
      runs = [];
      runsError = '';
      saveQueueCache(null);
      hideWorkflowMessage();
      renderQueue();
      updateWorkflowChrome();
      renderRuns();
      if (hasGithubPat(loadSettings())) refreshWorkflowRuns({ quiet: true }).catch(() => {});
    },
    activate() {
      updateWorkflowChrome();
      updateSetupNotice();
      const settings = loadSettings();
      if (isGoogleConfigured(settings) && (getAccessToken() || loading)) {
        return refreshQueue({ quiet: true });
      }
      if (hasGithubPat(settings)) return refreshWorkflowRuns({ quiet: true });
      return Promise.resolve(false);
    },
    getActiveFilter() {
      return activeFilter;
    },
    isBusy() {
      return loading || workflowBusy;
    },
    getDiagnostics() {
      const folderCounts = {};
      for (const folder of QUEUE_FOLDERS) {
        folderCounts[folder] = Array.isArray(itemsByFolder[folder]) ? itemsByFolder[folder].length : 0;
      }
      return {
        folderCounts,
        lastErrorCode: lastErrorCode || '',
        recentRuns: runs.slice(0, 5).map((run) => ({
          runNumber: run?.runNumber ?? null,
          status: run?.status || '',
          conclusion: run?.conclusion || '',
          updatedAt: run?.updatedAt || run?.createdAt || '',
        })),
      };
    },
  };
  return controller;
}
