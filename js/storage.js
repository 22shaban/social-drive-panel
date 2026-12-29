/**
 * Local-only configuration and preset storage.
 *
 * Everything in this module lives in the browser's localStorage. No value is
 * ever sent anywhere by this file. The optional GitHub PAT is treated as
 * sensitive: it is omitted from backups unless the caller explicitly includes it.
 */

export const STORAGE_KEYS = Object.freeze({
  settings: 'sdp.settings.v1',
  presets: 'sdp.presets.v1',
  queueCache: 'sdp.queue-cache.v1',
  composeDraft: 'sdp.composeDraft.v1',
});

export const BACKUP_FORMAT = 'social-drive-panel-backup';
export const BACKUP_VERSION = 1;

export const DEFAULT_SETTINGS = Object.freeze({
  googleClientId: '',
  rootFolderId: '',
  githubRepo: '22shaban/social-drive-poster',
  workflowFile: 'publish.yml',
  githubBranch: 'main',
  githubPat: '',
});

export const PRESET_OPTION_DEFAULTS = Object.freeze({
  folder: 'post-all',
  hashtags: [],
  tags: [],
  categoryId: '22',
  privacy: 'public',
  footerCta: '',
  madeForKids: false,
  hasPaidProductPlacement: false,
  containsSyntheticMedia: false,
  mediaType: 'REELS',
  shareToFeed: true,
  trialReel: false,
  isDefault: false,
  defaultScheduleTime: '',
});

const SCHEDULE_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function normalizeScheduleTime(value) {
  const raw = text(value).trim();
  return SCHEDULE_TIME_RE.test(raw) ? raw : '';
}

const FOLDERS = new Set(['post-all', 'youtube', 'instagram']);
const PRIVACY = new Set(['public', 'unlisted', 'private']);
const MEDIA_TYPES = new Set(['REELS', 'STORIES']);
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function getStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readJson(key, fallback) {
  const storage = getStorage();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  const storage = getStorage();
  if (!storage) {
    throw new Error('Browser storage is unavailable. Disable private browsing or allow site data, then try again.');
  }
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch (error) {
    const quota = error && (error.name === 'QuotaExceededError' || error.code === 22);
    throw new Error(
      quota
        ? 'Browser storage is full. Remove some local data and try again.'
        : 'Could not save to browser storage. Allow site data for this page and try again.',
    );
  }
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function cleanLine(value) {
  return text(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/** Strip leading '#', remove whitespace, trim, and dedupe case-insensitively. */
export function normalizeHashtags(values) {
  const source = Array.isArray(values) ? values : [];
  const seen = new Set();
  const result = [];
  for (const raw of source) {
    const value = text(raw).trim().replace(/^#+/, '').replace(/\s+/g, '');
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

/** Trim, drop blanks, and dedupe tags case-insensitively (order preserved). */
export function normalizeTags(values) {
  const source = Array.isArray(values) ? values : [];
  const seen = new Set();
  const result = [];
  for (const raw of source) {
    const value = text(raw).replace(/\s+/g, ' ').trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

function normalizeCategoryId(value, fallback = '22') {
  const raw = String(value ?? '').trim();
  if (/^\d+$/.test(raw) && Number(raw) > 0) return String(Number(raw));
  return fallback;
}

/** Merge unknown input with safe defaults. Never includes a PAT from anywhere but the input. */
export function sanitizeSettings(input) {
  const source = input && typeof input === 'object' ? input : {};
  const repo = cleanLine(source.githubRepo) || DEFAULT_SETTINGS.githubRepo;
  return {
    googleClientId: cleanLine(source.googleClientId),
    rootFolderId: cleanLine(source.rootFolderId),
    githubRepo: repo.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, ''),
    workflowFile: cleanLine(source.workflowFile) || DEFAULT_SETTINGS.workflowFile,
    githubBranch: cleanLine(source.githubBranch) || DEFAULT_SETTINGS.githubBranch,
    githubPat: cleanLine(source.githubPat),
  };
}

export function loadSettings() {
  const raw = readJson(STORAGE_KEYS.settings, null);
  return sanitizeSettings(raw);
}

export function saveSettings(partial) {
  const current = loadSettings();
  const merged = sanitizeSettings({ ...current, ...(partial && typeof partial === 'object' ? partial : {}) });
  writeJson(STORAGE_KEYS.settings, merged);
  return merged;
}

export function isGoogleConfigured(settings) {
  const s = sanitizeSettings(settings);
  return Boolean(s.googleClientId && s.rootFolderId);
}

export function isValidRepo(value) {
  return REPO_RE.test(text(value).trim());
}

export function isValidWorkflowFile(value) {
  return /^[A-Za-z0-9_.-]+\.ya?ml$/i.test(text(value).trim());
}

/** GitHub client IDs end with .apps.googleusercontent.com; we only trim, never guess. */
export function looksLikeGoogleClientId(value) {
  return /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/i.test(text(value).trim());
}

/** The starter preset uses only fictional/example values (no channel IDs, no secrets). */
export function createStarterPreset() {
  return {
    id: 'preset-gta-6-clips',
    name: 'GTA 6 Clips',
    folder: 'youtube',
    hashtags: ['gta6', 'gta6clips', 'rockstargames', 'gaming', 'shorts'],
    tags: ['GTA 6', 'GTA 6 clips', 'Rockstar Games', 'gaming shorts'],
    categoryId: '20',
    privacy: 'public',
    footerCta: 'Follow for more GTA 6 clips! 🎮',
    madeForKids: false,
    hasPaidProductPlacement: false,
    containsSyntheticMedia: false,
    mediaType: 'REELS',
    shareToFeed: true,
    trialReel: false,
    isDefault: false,
    defaultScheduleTime: '',
  };
}

function sanitizePreset(input, fallbackId = '') {
  const source = input && typeof input === 'object' ? input : {};
  return {
    id: cleanLine(source.id) || fallbackId || makePresetId(),
    name: cleanLine(source.name).slice(0, 48) || 'Untitled preset',
    folder: FOLDERS.has(source.folder) ? source.folder : PRESET_OPTION_DEFAULTS.folder,
    hashtags: normalizeHashtags(source.hashtags),
    tags: normalizeTags(source.tags),
    categoryId: normalizeCategoryId(source.categoryId),
    privacy: PRIVACY.has(source.privacy) ? source.privacy : PRESET_OPTION_DEFAULTS.privacy,
    footerCta: text(source.footerCta).replace(/\r\n?/g, '\n').trim(),
    madeForKids: bool(source.madeForKids, false),
    hasPaidProductPlacement: bool(source.hasPaidProductPlacement, false),
    containsSyntheticMedia: bool(source.containsSyntheticMedia, false),
    mediaType: MEDIA_TYPES.has(String(source.mediaType || '').toUpperCase())
      ? String(source.mediaType).toUpperCase()
      : PRESET_OPTION_DEFAULTS.mediaType,
    shareToFeed: bool(source.shareToFeed, true),
    trialReel: bool(source.trialReel, false),
    isDefault: bool(source.isDefault, false),
    defaultScheduleTime: normalizeScheduleTime(source.defaultScheduleTime),
  };
}

export function makePresetId() {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `preset-${cryptoObj.randomUUID()}`;
  }
  return `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createPreset(input) {
  return sanitizePreset(input, makePresetId());
}

/**
 * First run (key absent) yields the starter preset. If the user later deletes
 * every preset, an empty array is stored and returned as-is.
 */
export function loadPresets() {
  const raw = readJson(STORAGE_KEYS.presets, null);
  if (raw === null) {
    return [createStarterPreset()];
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => item && typeof item === 'object').map((item, index) => sanitizePreset(item, `preset-${index}`));
}

export function savePresets(presets) {
  const clean = (Array.isArray(presets) ? presets : [])
    .filter((item) => item && typeof item === 'object')
    .map((item) => sanitizePreset(item));
  writeJson(STORAGE_KEYS.presets, clean);
  return clean;
}

export function upsertPreset(presets, input) {
  const list = Array.isArray(presets) ? presets.slice() : [];
  const clean = sanitizePreset(input);
  const index = list.findIndex((item) => item && item.id === clean.id);
  if (index >= 0) list[index] = clean;
  else list.push(clean);
  return list;
}

export function deletePreset(presets, id) {
  return (Array.isArray(presets) ? presets : []).filter((item) => item && item.id !== id);
}

/** Mark one preset as default (or clear all when id is empty/null). */
export function setDefaultPreset(presets, id) {
  const targetId = cleanLine(id);
  return (Array.isArray(presets) ? presets : [])
    .filter((item) => item && typeof item === 'object')
    .map((item) => sanitizePreset({ ...item, isDefault: Boolean(targetId && item.id === targetId) }));
}

/** Rename a preset in place without altering its options or default flag. */
export function renamePreset(presets, id, newName) {
  const cleanName = cleanLine(newName).slice(0, 48);
  if (!cleanName) throw new Error('Give this preset a name.');
  return (Array.isArray(presets) ? presets : []).map((item) =>
    item && item.id === id ? sanitizePreset({ ...item, name: cleanName }) : item,
  );
}

/** Duplicate an existing preset with a new ID and isDefault=false. */
export function duplicatePreset(presets, id) {
  const list = Array.isArray(presets) ? presets.slice() : [];
  const source = list.find((item) => item && item.id === id);
  if (!source) return { presets: list, created: null };
  const suffix = ' (copy)';
  const baseName = cleanLine(source.name).slice(0, Math.max(1, 48 - suffix.length));
  const created = sanitizePreset(
    { ...source, id: makePresetId(), name: `${baseName}${suffix}`, isDefault: false },
  );
  const index = list.findIndex((item) => item && item.id === id);
  list.splice(index + 1, 0, created);
  return { presets: list, created };
}

/* -------------------------------------------------------------------------- */
/* Compose draft auto-save (sdp.composeDraft.v1)                              */
/* -------------------------------------------------------------------------- */

export function sanitizeComposeDraft(input) {
  const source = input && typeof input === 'object' ? input : {};
  return {
    targetFolder: FOLDERS.has(source.targetFolder) ? source.targetFolder : 'post-all',
    title: text(source.title),
    description: text(source.description),
    hashtags: normalizeHashtags(source.hashtags),
    tags: text(source.tags),
    ytPrivacy: PRIVACY.has(source.ytPrivacy) ? source.ytPrivacy : 'public',
    ytCategory: normalizeCategoryId(source.ytCategory),
    ytPublishAt: text(source.ytPublishAt),
    madeForKids: bool(source.madeForKids, false),
    paidPlacement: bool(source.paidPlacement, false),
    syntheticMedia: bool(source.syntheticMedia, false),
    igMediaType: MEDIA_TYPES.has(String(source.igMediaType || '').toUpperCase())
      ? String(source.igMediaType).toUpperCase()
      : 'REELS',
    igShareToFeed: bool(source.igShareToFeed, true),
    igTrialReel: bool(source.igTrialReel, false),
    thumbOffset: text(source.thumbOffset),
    earliestPublish: text(source.earliestPublish),
    activeFooterCta: text(source.activeFooterCta),
    updatedAt: text(source.updatedAt),
  };
}

export function isComposeDraftEmpty(draft) {
  if (!draft || typeof draft !== 'object') return true;
  return !(
    text(draft.title).trim() ||
    text(draft.description).trim() ||
    (Array.isArray(draft.hashtags) && draft.hashtags.length > 0) ||
    text(draft.tags).trim() ||
    text(draft.ytPublishAt).trim() ||
    text(draft.thumbOffset).trim() ||
    text(draft.earliestPublish).trim() ||
    draft.targetFolder !== 'post-all' ||
    draft.ytPrivacy !== 'public' ||
    String(draft.ytCategory || '22') !== '22' ||
    draft.madeForKids === true ||
    draft.paidPlacement === true ||
    draft.syntheticMedia === true ||
    draft.igMediaType !== 'REELS' ||
    draft.igShareToFeed === false ||
    draft.igTrialReel === true
  );
}

export function loadComposeDraft() {
  const raw = readJson(STORAGE_KEYS.composeDraft, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clean = sanitizeComposeDraft(raw);
  return isComposeDraftEmpty(clean) ? null : clean;
}

export function saveComposeDraft(draft) {
  const clean = sanitizeComposeDraft({ ...draft, updatedAt: new Date().toISOString() });
  if (isComposeDraftEmpty(clean)) {
    clearComposeDraft();
    return null;
  }
  try {
    writeJson(STORAGE_KEYS.composeDraft, clean);
    return clean;
  } catch {
    return null;
  }
}

export function clearComposeDraft() {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEYS.composeDraft);
  } catch {
    // Ignore storage removal errors.
  }
}

/** Remove the optional GitHub Actions run cache (non-sensitive) if present. */
export function loadQueueCache() {
  const raw = readJson(STORAGE_KEYS.queueCache, null);
  return raw && typeof raw === 'object' ? raw : null;
}

export function saveQueueCache(value) {
  try {
    writeJson(STORAGE_KEYS.queueCache, value);
  } catch {
    // A cache write failure must never break the queue UI.
  }
}

/**
 * Build a portable backup. The PAT is excluded unless includePat === true.
 */
export function createBackup(settingsInput, presetsInput, { includePat = false } = {}) {
  const settings = sanitizeSettings(settingsInput);
  const presets = (Array.isArray(presetsInput) ? presetsInput : []).map((item) => sanitizePreset(item));
  const exportedSettings = { ...settings };
  if (!includePat) delete exportedSettings.githubPat;

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    includesGithubPat: Boolean(includePat && settings.githubPat),
    settings: exportedSettings,
    presets,
  };
}

/**
 * Parse an exported backup (or a loose settings object) without touching storage.
 * A missing githubPat never clears the PAT already stored in this browser.
 */
export function parseBackup(rawText) {
  let payload;
  try {
    payload = JSON.parse(String(rawText ?? '').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('That file is not valid JSON.');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('That backup must be a JSON object.');
  }

  const isBackup = payload.format === BACKUP_FORMAT;
  const rawSettings = isBackup ? payload.settings : payload;
  if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) {
    throw new Error('The backup is missing its settings object.');
  }
  if (!isBackup && !('googleClientId' in rawSettings) && !('rootFolderId' in rawSettings) && !('githubRepo' in rawSettings)) {
    throw new Error('This does not look like a Social Drive Panel backup.');
  }

  const patProvided = typeof rawSettings.githubPat === 'string' && rawSettings.githubPat.trim().length > 0;
  const settings = sanitizeSettings(rawSettings);

  let presets = null;
  if (Array.isArray(payload.presets)) {
    presets = payload.presets
      .filter((item) => item && typeof item === 'object')
      .map((item) => sanitizePreset(item));
  } else if (!isBackup) {
    presets = null;
  }

  const repoLooksValid = isValidRepo(settings.githubRepo);
  if (!repoLooksValid) {
    throw new Error('The backup has an invalid GitHub repository. Use the owner/repo format.');
  }

  return {
    settings,
    presets,
    includesPat: patProvided,
  };
}

/**
 * Import a backup into localStorage.
 * - If the backup has no PAT, the existing local PAT is preserved.
 * - If the backup has a PAT, it replaces the local PAT (only when present in the file).
 * - Presets are replaced when the backup contains a presets array; otherwise kept.
 */
export function importBackup(rawText) {
  const current = loadSettings();
  const currentPresets = loadPresets();
  const parsed = parseBackup(rawText);

  const nextSettingsInput = { ...current, ...parsed.settings };
  if (!parsed.includesPat) nextSettingsInput.githubPat = current.githubPat;
  const settings = sanitizeSettings(nextSettingsInput);
  writeJson(STORAGE_KEYS.settings, settings);

  let presets = currentPresets;
  if (Array.isArray(parsed.presets)) {
    presets = parsed.presets;
    writeJson(STORAGE_KEYS.presets, presets);
  }

  return { settings, presets, importedPat: parsed.includesPat };
}

/** Wipe every localStorage key owned by the app. The starter preset returns on next load. */
export function clearAllLocalData() {
  const storage = getStorage();
  if (!storage) return;
  for (const key of Object.values(STORAGE_KEYS)) {
    try {
      storage.removeItem(key);
    } catch {
      // Best effort: keep clearing the remaining keys.
    }
  }
}
