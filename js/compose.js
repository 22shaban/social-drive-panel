/**
 * Compose view controller for Social Drive Panel.
 *
 * Owns: local video preview + metadata, YouTube/Instagram eligibility badges,
 * cover-frame timestamp capture, target folder choice, the rich JSON sidecar
 * form, channel presets, and the direct Drive upload / optional workflow trigger.
 *
 * Pure helpers are exported for testing; initCompose() wires the DOM in index.html.
 */

import { connectGoogle, getAccessToken, getSessionState } from './auth.js';
import { locateFolders, pickUniqueName, uploadResumable, uploadSidecar, uploadCoverImage, sidecarBaseName, coverBaseName } from './drive.js';
import { dispatchWorkflow, hasGithubPat } from './github.js';
import {
  loadPresets,
  savePresets,
  upsertPreset,
  deletePreset,
  setDefaultPreset,
  renamePreset,
  duplicatePreset,
  normalizeHashtags,
  normalizeTags,
  normalizeScheduleTime,
  loadComposeDraft,
  saveComposeDraft,
  clearComposeDraft,
  loadSettings,
  isValidRepo,
  isValidWorkflowFile,
} from './storage.js';

export const TITLE_LIMIT = 100;
export const IG_CAPTION_LIMIT = 2200;
export const YT_DESCRIPTION_LIMIT = 5000;
export const TAG_BUDGET = 500;
export const IG_MAX_HASHTAGS_IN_CAPTION = 5;
export const IG_FOLD_LIMIT = 125;
export const MAX_BATCH_CLIPS = 5;
export const IG_MAX_BYTES = 300 * 1024 * 1024;
export const YT_SHORT_MAX_SECONDS = 180;
export const IG_MIN_SECONDS = 3;
export const IG_MAX_SECONDS = 900;

export const TARGET_HINTS = Object.freeze({
  'post-all': 'post-all/ · YT + IG',
  youtube: 'youtube/ · YT',
  instagram: 'instagram/ · IG',
});

export const DISPATCH_ONLY_BY_FOLDER = Object.freeze({
  'post-all': 'all',
  youtube: 'youtube',
  instagram: 'instagram',
});

/* -------------------------------------------------------------------------- */
/* Pure formatting + media analysis                                           */
/* -------------------------------------------------------------------------- */

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 100 ? size.toFixed(0) : size >= 10 ? size.toFixed(1) : size.toFixed(2)} ${units[unit]}`;
}

export function formatDuration(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  if (total < 60) return `${total < 10 ? total.toFixed(1) : Math.round(total)}s`;
  const whole = Math.round(total);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  if (mins < 60) return `${mins}:${String(secs).padStart(2, '0')}`;
  const hours = Math.floor(mins / 60);
  return `${hours}:${String(mins % 60).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function gcd(a, b) {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

/** Human-friendly aspect label from pixel dimensions, e.g. 1080x1920 -> "9:16". */
export function aspectRatioLabel(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 || h <= 0) return '—';
  const ratio = w / h;
  const common = [
    [9 / 16, '9:16'],
    [1, '1:1'],
    [16 / 9, '16:9'],
    [4 / 5, '4:5'],
    [4 / 3, '4:3'],
    [3 / 4, '3:4'],
    [2 / 3, '2:3'],
    [3 / 2, '3:2'],
    [21 / 9, '21:9'],
  ];
  for (const [value, label] of common) {
    if (Math.abs(ratio - value) <= 0.012) return label;
  }
  const divisor = gcd(w, h);
  return `${Math.round(w / divisor)}:${Math.round(h / divisor)}`;
}

export function isReelFormat(fileName, mimeType = '') {
  const lower = String(fileName || '').toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  return lower.endsWith('.mp4') || lower.endsWith('.mov') || mime === 'video/mp4' || mime === 'video/quicktime';
}

/**
 * Classify a clip against YouTube Shorts and Instagram Reels rules.
 * @param {{name:string,size:number,type?:string,duration:number,width:number,height:number}} meta
 */
export function analyzeVideoMetadata(meta) {
  const name = String(meta?.name || '');
  const size = Number(meta?.size) || 0;
  const duration = Number(meta?.duration) || 0;
  const width = Number(meta?.width) || 0;
  const height = Number(meta?.height) || 0;
  const aspect = aspectRatioLabel(width, height);
  const numericRatio = width > 0 && height > 0 ? width / height : 0;
  const verticalOrSquare = Math.abs(numericRatio - 9 / 16) <= 0.025 || Math.abs(numericRatio - 1) <= 0.025;
  const withinShortDuration = duration > 0 && duration <= YT_SHORT_MAX_SECONDS + 0.05;

  const ytReasons = [];
  if (!verticalOrSquare) ytReasons.push(`${aspect} aspect (needs 9:16 or 1:1)`);
  if (!withinShortDuration) ytReasons.push(`${formatDuration(duration)} duration (limit 180s)`);
  const ytEligible = ytReasons.length === 0;
  const youtube = {
    eligible: ytEligible,
    title: ytEligible ? 'Short OK' : 'Regular',
    detail: ytEligible
      ? `${aspect} · ${formatDuration(duration)}`
      : ytReasons.join('; '),
    tone: ytEligible ? 'ok' : 'warn',
  };

  const igReasons = [];
  if (!isReelFormat(name, meta?.type)) igReasons.push('MP4/MOV only');
  if (size > IG_MAX_BYTES) igReasons.push(`${formatBytes(size)} > 300 MB`);
  if (duration < IG_MIN_SECONDS) igReasons.push(`${formatDuration(duration)} < 3s`);
  if (duration > IG_MAX_SECONDS) igReasons.push(`${formatDuration(duration)} > 15m`);
  const igOk = igReasons.length === 0;
  const instagram = {
    eligible: igOk,
    title: igOk ? 'Reel OK' : 'Check specs',
    detail: igOk
      ? `${formatBytes(size)} · ${formatDuration(duration)}`
      : igReasons.join('; '),
    tone: igOk ? 'ok' : 'warn',
  };

  return {
    duration,
    width,
    height,
    size,
    aspect,
    youtube,
    instagram,
  };
}

/* -------------------------------------------------------------------------- */
/* Sidecar + caption helpers                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Approximate the poster's YouTube tags budget:
 * each tag costs len(tag), plus 2 if it contains a space (quotes), plus commas.
 */
export function computeTagBudget(tags) {
  const list = normalizeTags(tags);
  return list.reduce((sum, tag) => sum + tag.length + (/\s/.test(tag) ? 2 : 0), 0) + Math.max(0, list.length - 1);
}

/** Tags that fit in the 500-character budget when user tags and hashtags are merged. */
export function selectTagsWithinBudget(tags, hashtags, budget = TAG_BUDGET) {
  const merged = normalizeTags([...(Array.isArray(tags) ? tags : []), ...(Array.isArray(hashtags) ? hashtags : [])]);
  const kept = [];
  let used = 0;
  for (const tag of merged) {
    const cost = tag.length + (/\s/.test(tag) ? 2 : 0) + (kept.length ? 1 : 0);
    if (used + cost > budget) break;
    kept.push(tag);
    used += cost;
  }
  return { merged, kept, used, fits: kept.length === merged.length };
}

/** Caption as the poster builds it: base text plus appended hashtags (single newline). */
export function buildDescriptionPreview(base, hashtags) {
  const text = String(base ?? '').trim();
  const tags = (Array.isArray(hashtags) ? hashtags : []).map((tag) => `#${String(tag).replace(/^#+/, '')}`);
  const suffix = tags.join(' ');
  if (text && suffix) return `${text}\n${suffix}`;
  return text || suffix;
}

/** Mirror poster's clean_filename_to_title(): strip extension, replace ._- runs, collapse whitespace. */
export function cleanFilenameToTitle(filename) {
  const raw = String(filename ?? '').replace(/\\/g, '/');
  const base = raw.slice(raw.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 && dot < base.length - 1 ? base.slice(0, dot) : base;
  return stem.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Untitled';
}

/** Mirror poster's truncate_title(): code-point safe <= limit chars, preferring a word boundary. */
export function truncateTitle(title, limit = TITLE_LIMIT) {
  const cleaned = String(title ?? '').replace(/\s+/g, ' ').trim() || 'Untitled';
  if (limit <= 0) return '';
  const chars = Array.from(cleaned);
  if (chars.length <= limit) return cleaned;
  const ellipsis = '...';
  if (limit <= ellipsis.length) return chars.slice(0, limit).join('');
  const budget = limit - ellipsis.length;
  let candidate = chars.slice(0, budget).join('');
  if (chars.length > budget && chars[budget] !== ' ' && candidate.includes(' ')) {
    const lastSpace = candidate.lastIndexOf(' ');
    if (lastSpace >= Math.floor(budget / 2)) {
      candidate = candidate.slice(0, lastSpace);
    }
  }
  candidate = candidate.replace(/[ .,;:\-_([{"']+$/, '');
  if (!candidate) candidate = chars.slice(0, budget).join('').trimEnd();
  return `${candidate}${ellipsis}`;
}

/** Convert a datetime-local value (device local timezone) to UTC ISO-8601, or null. */
export function datetimeLocalToUtcIso(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Format a Date as a local datetime-local input value (YYYY-MM-DDTHH:MM). */
export function toDatetimeLocalValue(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Return `count` sequential local datetime-local strings starting at `startValue`
 * (or now + 1h rounded up to 15 min if empty/invalid), spaced by `intervalHours`.
 */
export function computeStaggerTimes(startValue, intervalHours, count, now = new Date()) {
  const total = Math.max(0, Math.floor(Number(count) || 0));
  if (!total) return [];
  const stepHours = Number(intervalHours);
  const hours = Number.isFinite(stepHours) && stepHours > 0 ? stepHours : 6;
  let start = startValue ? new Date(String(startValue).trim()) : null;
  if (!start || Number.isNaN(start.getTime())) {
    start = new Date(now.getTime() + 60 * 60 * 1000);
    const rem = start.getMinutes() % 15;
    if (rem) start.setMinutes(start.getMinutes() + (15 - rem));
    start.setSeconds(0, 0);
  }
  const results = [];
  for (let i = 0; i < total; i += 1) {
    results.push(toDatetimeLocalValue(new Date(start.getTime() + i * hours * 3600 * 1000)));
  }
  return results;
}

/**
 * Split an Instagram caption at the approximate Reels "... more" fold line
 * (first newline if within foldLimit, otherwise foldLimit code points).
 */
export function splitInstagramFold(caption, foldLimit = IG_FOLD_LIMIT) {
  const text = String(caption ?? '');
  if (!text) return { visible: '', rest: '', hasMore: false };
  const limit = Math.max(1, Math.floor(Number(foldLimit) || IG_FOLD_LIMIT));
  const chars = Array.from(text);
  const firstNewline = chars.indexOf('\n');
  if (firstNewline >= 0 && firstNewline <= limit) {
    const visible = chars.slice(0, firstNewline).join('').trimEnd();
    const rest = chars.slice(firstNewline + 1).join('').replace(/^\n+/, '');
    return { visible, rest, hasMore: rest.length > 0 };
  }
  if (chars.length <= limit) return { visible: text, rest: '', hasMore: false };
  let cut = limit;
  const slice = chars.slice(0, limit).join('');
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace >= Math.floor(limit * 0.6)) cut = lastSpace;
  const visible = chars.slice(0, cut).join('').trimEnd();
  const rest = chars.slice(cut).join('').trimStart();
  return { visible, rest, hasMore: rest.length > 0 };
}

/** Return the next local datetime-local string (YYYY-MM-DDTHH:MM) for an HH:MM time. */
export function nextOccurrenceDatetimeLocal(hhmm, now = new Date()) {
  const normalized = normalizeScheduleTime(hhmm);
  if (!normalized) return '';
  const [hours, minutes] = normalized.split(':').map((n) => Number.parseInt(n, 10));
  const target = new Date(now.getTime());
  target.setSeconds(0, 0);
  target.setHours(hours, minutes, 0, 0);
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return toDatetimeLocalValue(target);
}

export function parseTagsInput(value) {
  return normalizeTags(String(value ?? '').split(','));
}

function cleanText(value) {
  return String(value ?? '').trim();
}

function parseThumbOffset(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const number = Number(raw);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.round(number);
}

/**
 * Build the exact rich JSON sidecar consumed by social-drive-poster.
 * @param {object} state Plain form values (see getFormState()).
 */
export function buildSidecarPayload(state = {}) {
  const hashtags = normalizeHashtags(state.hashtags);
  const tags = normalizeTags(state.tags);
  const rawTitle = cleanText(state.title);
  const fallbackTitle = truncateTitle(cleanFilenameToTitle(cleanText(state.videoName)), TITLE_LIMIT);
  const mediaType = String(state.igMediaType || '').toUpperCase() === 'STORIES' ? 'STORIES' : 'REELS';

  return {
    title: rawTitle || fallbackTitle,
    description: String(state.description ?? '').trim(),
    hashtags,
    youtube: {
      privacy: ['public', 'unlisted', 'private'].includes(state.ytPrivacy) ? state.ytPrivacy : 'public',
      category_id: String(state.ytCategory || '22'),
      tags,
      publish_at: datetimeLocalToUtcIso(state.ytPublishAt),
      made_for_kids: Boolean(state.madeForKids),
      has_paid_product_placement: Boolean(state.paidPlacement),
      contains_synthetic_media: Boolean(state.syntheticMedia),
    },
    instagram: {
      media_type: mediaType,
      share_to_feed: Boolean(state.igShareToFeed),
      trial_reel: Boolean(state.igTrialReel),
      thumb_offset: parseThumbOffset(state.thumbOffset),
    },
    earliest_publish_utc: datetimeLocalToUtcIso(state.earliestPublish),
  };
}

/* -------------------------------------------------------------------------- */
/* DOM controller                                                             */
/* -------------------------------------------------------------------------- */

let controller = null;
let deps = null;
let videoFile = null;
let videoUrl = '';
let videoMeta = null;
let loadSequence = 0;
let uploading = false;
let abortController = null;
let pendingSidecar = null;
let readyOverride = '';
let activeFooterCta = '';
let presets = [];
let hashtags = [];
let dragDepth = 0;
let draftSaveTimer = null;
let presetDialogMode = 'save';
let presetDialogTargetId = '';
let clips = [];
let activeClipId = '';
let nextClipSeq = 1;
const DRAFT_DEBOUNCE_MS = 300;

const $ = (id) => document.getElementById(id);

function normalizeDeps(options) {
  const source = options && typeof options === 'object' ? options : {};
  return {
    onUploaded: typeof source.onUploaded === 'function' ? source.onUploaded : () => {},
    onUploadStateChange: typeof source.onUploadStateChange === 'function' ? source.onUploadStateChange : () => {},
    onNavigate: typeof source.onNavigate === 'function' ? source.onNavigate : () => {},
    notify: typeof source.notify === 'function' ? source.notify : defaultNotify,
    confirmAction: typeof source.confirmAction === 'function' ? source.confirmAction : defaultConfirm,
  };
}

function defaultNotify(message, tone = 'info') {
  const region = $('toastRegion');
  if (!region) return;
  const toast = document.createElement('div');
  toast.className = `toast toast--${tone === 'ok' ? 'ok' : tone === 'error' ? 'error' : 'info'}`;
  toast.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('class', 'icon');
  icon.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', tone === 'ok' ? '#i-check' : tone === 'error' ? '#i-alert' : '#i-info');
  icon.appendChild(use);
  const span = document.createElement('span');
  span.textContent = String(message ?? '');
  toast.append(icon, span);
  region.appendChild(toast);
  while (region.children.length > 4) region.firstElementChild.remove();
  setTimeout(() => {
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 220);
  }, tone === 'error' ? 6500 : 4200);
}

function defaultConfirm({ message, confirmLabel = 'Confirm' }) {
  if (typeof globalThis.confirm !== 'function') return Promise.resolve(false);
  return Promise.resolve(globalThis.confirm(`${message}\n\n${confirmLabel}?`));
}

function codePointLength(value) {
  return Array.from(String(value ?? '')).length;
}

function getTargetFolder() {
  const checked = document.querySelector('input[name="targetFolder"]:checked');
  return checked && DISPATCH_ONLY_BY_FOLDER[checked.value] ? checked.value : 'post-all';
}

function setTargetFolder(folder) {
  const value = DISPATCH_ONLY_BY_FOLDER[folder] ? folder : 'post-all';
  for (const input of document.querySelectorAll('input[name="targetFolder"]')) {
    input.checked = input.value === value;
    input.closest('.target-option')?.classList.toggle('is-selected', input.checked);
  }
}

function syncTargetHint() {
  const folder = getTargetFolder();
  const hint = $('targetHint');
  if (hint) hint.innerHTML = TARGET_HINTS[folder];
}

function syncMediaTypeNote() {
  const isStories = $('igMediaType').value === 'STORIES';
  $('igReelsOnlyNote').hidden = !isStories;
}

function syncTimezoneNote() {
  const note = $('localZoneNote');
  if (!note) return;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time';
  const offset = -new Date().getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  note.textContent = `Date and time fields use this device’s timezone (${zone}, UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}).`;
}

/* -------------------------------------------------------------------------- */
/* Form state                                                                 */
/* -------------------------------------------------------------------------- */

function getFormState() {
  return {
    videoName: videoFile?.name || '',
    title: $('titleInput').value,
    description: $('descriptionInput').value,
    hashtags: hashtags.slice(),
    tags: parseTagsInput($('ytTags').value),
    ytPrivacy: $('ytPrivacy').value,
    ytCategory: $('ytCategory').value,
    ytPublishAt: $('ytPublishAt').value,
    madeForKids: $('madeForKids').checked,
    paidPlacement: $('paidPlacement').checked,
    syntheticMedia: $('syntheticMedia').checked,
    igMediaType: $('igMediaType').value,
    igShareToFeed: $('igShareToFeed').checked,
    igTrialReel: $('igTrialReel').checked,
    thumbOffset: $('thumbOffset').value,
    earliestPublish: $('earliestPublish').value,
  };
}

function commitHashtagInput() {
  const input = $('hashtagInput');
  const raw = String(input.value || '').trim();
  if (!raw) return false;
  const parts = raw.split(/[\s,]+/).filter(Boolean);
  const next = normalizeHashtags([...hashtags, ...parts]);
  const changed = next.length !== hashtags.length;
  hashtags = next;
  input.value = '';
  renderHashtags();
  return changed;
}

function renderHashtags() {
  const container = $('hashtagChips');
  container.textContent = '';
  hashtags.forEach((tag, index) => {
    const chip = document.createElement('span');
    chip.className = `chip${index >= IG_MAX_HASHTAGS_IN_CAPTION ? ' is-extra' : ''}`;
    const text = document.createElement('span');
    text.className = 'chip__text';
    text.textContent = `#${tag}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'chip__remove';
    remove.dataset.hashtagIndex = String(index);
    remove.setAttribute('aria-label', `Remove #${tag}`);
    remove.title = `Remove #${tag}`;
    remove.textContent = '×';
    chip.append(text, remove);
    container.appendChild(chip);
  });
}

function setCounter(node, text, state = '') {
  if (!node) return;
  node.textContent = text;
  node.classList.toggle('is-near', state === 'near');
  node.classList.toggle('is-over', state === 'over');
  node.classList.toggle('is-ok', state === 'ok');
}

function readVideoMetadata() {
  const video = $('videoPreview');
  if (!videoFile) return;
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
  const width = video.videoWidth || 0;
  const height = video.videoHeight || 0;
  if (!width || !height || !duration) {
    markMetadataUnavailable();
    return;
  }
  videoMeta = {
    name: videoFile.name,
    size: videoFile.size,
    type: videoFile.type || '',
    duration,
    width,
    height,
  };
  const activeClip = getActiveClip();
  if (activeClip) activeClip.meta = videoMeta;
  const analysis = analyzeVideoMetadata(videoMeta);
  $('metaResolution').textContent = `${width} × ${height}`;
  $('metaAspect').textContent = analysis.aspect;
  $('metaDuration').textContent = `${formatDuration(duration)} · ${duration.toFixed(2)}s`;
  $('metaSize').textContent = formatBytes(videoFile.size);
  $('mediaMeta').hidden = false;

  for (const [prefix, result] of [['yt', analysis.youtube], ['ig', analysis.instagram]]) {
    const badge = $(`${prefix}FormatBadge`);
    badge.className = `format-badge format-badge--${result.tone}`;
    $(`${prefix}FormatTitle`).textContent = result.title;
    $(`${prefix}FormatDetail`).textContent = result.detail;
  }
  $('formatBadges').hidden = false;
  $('frameRow').hidden = false;
  $('captureFrameBtn').disabled = false;
  updateCapturedInfo(parseThumbOffset($('thumbOffset').value));
  updateReadyNote();
}

function markMetadataUnavailable() {
  videoMeta = null;
  $('metaResolution').textContent = 'Unavailable';
  $('metaAspect').textContent = '—';
  $('metaDuration').textContent = 'Unavailable';
  $('metaSize').textContent = videoFile ? formatBytes(videoFile.size) : '—';
  $('mediaMeta').hidden = false;
  $('formatBadges').hidden = true;
  $('frameRow').hidden = true;
  $('captureFrameBtn').disabled = true;
  deps.notify('Could not read this clip’s duration or dimensions. It can still be uploaded, but format checks are unavailable.', 'error');
  updateReadyNote();
}

function isAcceptedVideo(file) {
  if (!file) return false;
  return isReelFormat(file.name, file.type);
}

function getActiveClip() {
  return clips.find((item) => item.id === activeClipId) || null;
}

function emptyClipFormState(base = null) {
  const src = base && typeof base === 'object' ? base : {};
  return {
    targetFolder: DISPATCH_ONLY_BY_FOLDER[src.targetFolder] ? src.targetFolder : 'post-all',
    title: '',
    description: src.activeFooterCta ? String(src.activeFooterCta) : '',
    hashtags: Array.isArray(src.hashtags) ? src.hashtags.slice() : [],
    tags: typeof src.tags === 'string' ? src.tags : '',
    ytPrivacy: ['public', 'unlisted', 'private'].includes(src.ytPrivacy) ? src.ytPrivacy : 'public',
    ytCategory: String(src.ytCategory || '22'),
    ytPublishAt: '',
    madeForKids: Boolean(src.madeForKids),
    paidPlacement: Boolean(src.paidPlacement),
    syntheticMedia: Boolean(src.syntheticMedia),
    igMediaType: src.igMediaType === 'STORIES' ? 'STORIES' : 'REELS',
    igShareToFeed: src.igShareToFeed === undefined ? true : Boolean(src.igShareToFeed),
    igTrialReel: Boolean(src.igTrialReel),
    thumbOffset: '',
    earliestPublish: '',
    activeFooterCta: String(src.activeFooterCta || ''),
  };
}

function saveActiveFormToClip() {
  const clip = getActiveClip();
  if (!clip) return;
  commitHashtagInput();
  clip.formState = readDraftPayload();
  clip.activeFooterCta = activeFooterCta;
}

function revokeClipUrls(clip) {
  if (!clip) return;
  if (clip.url) {
    try { URL.revokeObjectURL(clip.url); } catch {}
    clip.url = '';
  }
  if (clip.thumbUrl) {
    try { URL.revokeObjectURL(clip.thumbUrl); } catch {}
    clip.thumbUrl = '';
  }
}

function createClipEntry(file, formState) {
  const id = `clip-${nextClipSeq++}`;
  return {
    id,
    file,
    url: URL.createObjectURL(file),
    thumbDataUrl: '',
    meta: null,
    thumbBlob: null,
    thumbUrl: '',
    uploadCover: false,
    status: 'pending',
    error: '',
    formState: { ...formState },
    activeFooterCta: String(formState?.activeFooterCta || ''),
  };
}

function generateClipThumbnail(clip) {
  if (!clip?.url || typeof document === 'undefined') return;
  const probe = document.createElement('video');
  probe.muted = true;
  probe.playsInline = true;
  probe.preload = 'metadata';
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    probe.removeAttribute('src');
    probe.load();
  };
  probe.addEventListener('loadedmetadata', () => {
    const dur = Number.isFinite(probe.duration) && probe.duration > 0 ? probe.duration : 0;
    probe.currentTime = dur > 0 ? Math.min(0.5, dur / 2) : 0;
  }, { once: true });
  probe.addEventListener('seeked', () => {
    try {
      const vw = probe.videoWidth || 0;
      const vh = probe.videoHeight || 0;
      if (vw > 0 && vh > 0) {
        const w = 96;
        const h = Math.max(48, Math.min(160, Math.round((vh / vw) * w)));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(probe, 0, 0, w, h);
          clip.thumbDataUrl = canvas.toDataURL('image/jpeg', 0.65);
          renderBatchStrip();
        }
      }
    } catch {
      // Ignore canvas/codec failures; SVG fallback renders cleanly.
    } finally {
      finish();
    }
  }, { once: true });
  probe.addEventListener('error', finish, { once: true });
  probe.src = clip.url;
  probe.load();
}

function syncCoverUploadRow() {
  const row = $('coverUploadRow');
  const thumb = $('coverPreviewThumb');
  const toggle = $('uploadCoverToggle');
  if (!row || !thumb || !toggle) return;
  const clip = getActiveClip();
  if (clip?.thumbBlob && clip.thumbUrl) {
    thumb.src = clip.thumbUrl;
    toggle.checked = Boolean(clip.uploadCover);
    row.hidden = false;
  } else {
    thumb.removeAttribute('src');
    toggle.checked = false;
    row.hidden = true;
  }
}

function renderBatchStrip() {
  const strip = $('batchStrip');
  const list = $('batchList');
  const countEl = $('batchCount');
  if (!strip || !list || !countEl) return;
  const isBatch = clips.length >= 2;
  strip.hidden = !isBatch;
  if (!isBatch) {
    list.textContent = '';
    return;
  }
  countEl.textContent = `${clips.length} of ${MAX_BATCH_CLIPS} clips`;
  list.textContent = '';
  const statusLabels = {
    pending: 'Pending',
    uploading: 'Uploading',
    done: 'Done',
    failed: 'Failed',
    cancelled: 'Cancelled',
  };
  for (const clip of clips) {
    const row = document.createElement('div');
    row.className = `batch-item${clip.id === activeClipId ? ' is-active' : ''}`;
    row.setAttribute('role', 'listitem');
    row.dataset.clipId = clip.id;

    const thumbBox = document.createElement('span');
    thumbBox.className = 'batch-item__thumb';
    if (clip.thumbDataUrl) {
      const img = document.createElement('img');
      img.src = clip.thumbDataUrl;
      img.alt = '';
      thumbBox.appendChild(img);
    } else {
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('class', 'icon icon--sm');
      icon.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#i-compose');
      icon.appendChild(use);
      thumbBox.appendChild(icon);
    }

    const info = document.createElement('span');
    info.className = 'batch-item__info';
    const nameEl = document.createElement('span');
    nameEl.className = 'batch-item__name';
    nameEl.textContent = clip.file.name;
    const metaEl = document.createElement('span');
    metaEl.className = 'batch-item__meta';
    const badge = document.createElement('span');
    badge.className = `batch-item__status batch-item__status--${clip.status}`;
    badge.textContent = statusLabels[clip.status] || 'Pending';
    const folderSpan = document.createElement('span');
    folderSpan.textContent = `${clip.formState?.targetFolder || 'post-all'}/`;
    metaEl.append(badge, folderSpan);
    if (clip.formState?.earliestPublish) {
      const schedSpan = document.createElement('span');
      schedSpan.textContent = clip.formState.earliestPublish.replace('T', ' ');
      metaEl.appendChild(schedSpan);
    }
    info.append(nameEl, metaEl);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn btn--ghost btn--icon batch-item__remove';
    removeBtn.dataset.removeClipId = clip.id;
    removeBtn.setAttribute('aria-label', `Remove ${clip.file.name}`);
    removeBtn.title = `Remove ${clip.file.name}`;
    removeBtn.disabled = uploading;
    const xIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    xIcon.setAttribute('class', 'icon icon--sm');
    xIcon.setAttribute('aria-hidden', 'true');
    const xUse = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    xUse.setAttribute('href', '#i-x');
    xIcon.appendChild(xUse);
    removeBtn.appendChild(xIcon);

    row.append(thumbBox, info, removeBtn);
    list.appendChild(row);
  }
  const applyPresetBtn = $('batchApplyPresetBtn');
  if (applyPresetBtn) applyPresetBtn.disabled = uploading || !presets.some((item) => item.id === $('presetSelect')?.value);
  const staggerBtn = $('applyStaggerBtn');
  if (staggerBtn) staggerBtn.disabled = uploading || clips.length < 2;
}

function showActiveClipPreview(clip) {
  const dropzone = $('dropzone');
  const video = $('videoPreview');
  if (!clip) {
    videoFile = null;
    videoUrl = '';
    videoMeta = null;
    dropzone.classList.remove('has-file');
    $('dropzoneTitle').textContent = 'Drop MP4 / MOV';
    $('dropzoneSubtitle').textContent = '9:16 or 1:1 · ≤ 300 MB · up to 5 clips';
    video.pause();
    video.removeAttribute('src');
    video.load();
    $('videoStage').hidden = true;
    $('mediaMeta').hidden = true;
    $('formatBadges').hidden = true;
    $('frameRow').hidden = true;
    $('captureFrameBtn').disabled = true;
    syncCoverUploadRow();
    updateReadyNote();
    refreshSettings();
    return;
  }

  loadSequence += 1;
  const sequence = loadSequence;
  videoFile = clip.file;
  videoUrl = clip.url;
  videoMeta = clip.meta;
  dropzone.classList.add('has-file');
  if (clips.length >= 2) {
    const idx = clips.findIndex((item) => item.id === clip.id);
    $('dropzoneTitle').textContent = `${clip.file.name}`;
    $('dropzoneSubtitle').textContent = `Clip ${idx + 1} of ${clips.length} · ${formatBytes(clip.file.size)} · drop to add (max ${MAX_BATCH_CLIPS})`;
  } else {
    $('dropzoneTitle').textContent = clip.file.name;
    $('dropzoneSubtitle').textContent = `${formatBytes(clip.file.size)} · click or drop 1–5 clips`;
  }

  video.pause();
  video.dataset.loadSequence = String(sequence);
  $('videoStage').hidden = false;
  $('mediaMeta').hidden = true;
  $('formatBadges').hidden = true;
  $('frameRow').hidden = true;
  $('captureFrameBtn').disabled = true;
  video.src = clip.url;
  video.load();
  syncCoverUploadRow();
  updateReadyNote();
  refreshSettings();
}

function selectClip(id, { saveCurrent = true } = {}) {
  const next = clips.find((item) => item.id === id);
  if (!next) return;
  if (saveCurrent && activeClipId && activeClipId !== id) {
    saveActiveFormToClip();
  }
  activeClipId = next.id;
  applyDraftToForm(next.formState);
  showActiveClipPreview(next);
  renderBatchStrip();
}

function removeClip(id) {
  if (uploading) return;
  const idx = clips.findIndex((item) => item.id === id);
  if (idx < 0) return;
  const [removed] = clips.splice(idx, 1);
  revokeClipUrls(removed);
  if (!clips.length) {
    activeClipId = '';
    showActiveClipPreview(null);
    renderBatchStrip();
    return;
  }
  if (activeClipId === id) {
    const fallback = clips[Math.min(idx, clips.length - 1)];
    activeClipId = '';
    selectClip(fallback.id, { saveCurrent: false });
  } else {
    renderBatchStrip();
    showActiveClipPreview(getActiveClip());
  }
}

function addOrReplaceFiles(fileList) {
  if (uploading) {
    deps.notify('Wait for the current upload to finish before changing clips.', 'info');
    return;
  }
  const rawFiles = Array.from(fileList || []).filter(Boolean);
  if (!rawFiles.length) return;
  const accepted = [];
  let rejected = 0;
  for (const file of rawFiles) {
    if (isAcceptedVideo(file)) accepted.push(file);
    else rejected += 1;
  }
  if (rejected > 0) {
    deps.notify(`${rejected} file${rejected === 1 ? '' : 's'} skipped (MP4 or MOV only).`, 'error');
  }
  if (!accepted.length) return;

  readyOverride = '';
  hideUploadError();
  $('uploadPanel').hidden = true;
  $('uploadPanel').classList.remove('is-error', 'is-complete');

  if (accepted.length === 1 && clips.length <= 1) {
    // Single-clip replace keeps the current form fields intact.
    commitHashtagInput();
    const formState = readDraftPayload();
    for (const old of clips) revokeClipUrls(old);
    const entry = createClipEntry(accepted[0], formState);
    clips = [entry];
    activeClipId = entry.id;
    showActiveClipPreview(entry);
    renderBatchStrip();
    return;
  }

  const allDone = clips.length > 0 && clips.every((item) => item.status === 'done');
  if (clips.length >= 2 && !allDone) {
    saveActiveFormToClip();
    const room = MAX_BATCH_CLIPS - clips.length;
    if (room <= 0) {
      deps.notify(`Max ${MAX_BATCH_CLIPS} clips queued. Remove one first.`, 'info');
      return;
    }
    const base = getActiveClip()?.formState || readDraftPayload();
    const toAdd = accepted.slice(0, room);
    if (accepted.length > room) {
      deps.notify(`Added ${room} clip${room === 1 ? '' : 's'} (max ${MAX_BATCH_CLIPS} per batch).`, 'info');
    }
    for (const file of toAdd) {
      const entry = createClipEntry(file, emptyClipFormState(base));
      clips.push(entry);
      generateClipThumbnail(entry);
    }
    renderBatchStrip();
    showActiveClipPreview(getActiveClip());
    return;
  }

  // Starting a fresh batch (2+ files dropped/selected).
  commitHashtagInput();
  const baseForm = readDraftPayload();
  for (const old of clips) revokeClipUrls(old);
  const chosen = accepted.slice(0, MAX_BATCH_CLIPS);
  if (accepted.length > MAX_BATCH_CLIPS) {
    deps.notify(`Loaded first ${MAX_BATCH_CLIPS} clips (max ${MAX_BATCH_CLIPS} per batch).`, 'info');
  }
  clips = chosen.map((file, idx) => {
    const entry = createClipEntry(file, idx === 0 ? { ...baseForm } : emptyClipFormState(baseForm));
    generateClipThumbnail(entry);
    return entry;
  });
  activeClipId = clips[0].id;
  if (!$('staggerStart').value) {
    const [defaultStart] = computeStaggerTimes('', Number($('staggerInterval')?.value || 6), 1);
    $('staggerStart').value = defaultStart;
  }
  applyDraftToForm(clips[0].formState);
  showActiveClipPreview(clips[0]);
  renderBatchStrip();
}

function captureCoverFrame() {
  const video = $('videoPreview');
  const clip = getActiveClip();
  if (!videoFile || !videoMeta || !clip) {
    deps.notify('Wait for the video preview to load, then capture a frame time.', 'info');
    return;
  }
  video.pause();
  const time = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
  const ms = Math.max(0, Math.round(time * 1000));
  $('thumbOffset').value = String(ms);
  updateCapturedInfo(ms);

  const vw = video.videoWidth || 0;
  const vh = video.videoHeight || 0;
  if (vw > 0 && vh > 0) {
    try {
      const maxEdge = 1920;
      const scale = Math.min(1, maxEdge / Math.max(vw, vh));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vw * scale));
      canvas.height = Math.max(1, Math.round(vh * scale));
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => {
          if (!blob || blob.size <= 0) {
            deps.notify('Captured timestamp only (cover image export unavailable).', 'info');
            return;
          }
          if (clip.thumbUrl) {
            try { URL.revokeObjectURL(clip.thumbUrl); } catch {}
          }
          clip.thumbBlob = blob;
          clip.thumbUrl = URL.createObjectURL(blob);
          clip.uploadCover = true;
          if (getActiveClip()?.id === clip.id) {
            syncCoverUploadRow();
          }
          deps.notify(`Captured frame at ${formatDuration(ms / 1000)} (${formatBytes(blob.size)} JPG).`, 'ok');
        }, 'image/jpeg', 0.88);
      }
    } catch {
      deps.notify('Captured timestamp only (could not export frame image).', 'info');
    }
  }
  handleFormChanged();
}

function applyPresetToAllClips() {
  const preset = presets.find((item) => item.id === $('presetSelect').value);
  if (!preset) {
    deps.notify('Select a preset first.', 'info');
    return;
  }
  saveActiveFormToClip();
  const cta = String(preset.footerCta || '').replace(/\r\n?/g, '\n').trim();
  for (const clip of clips) {
    const prev = clip.formState || emptyClipFormState();
    let desc = String(prev.description || '').replace(/\r\n?/g, '\n');
    if (cta && !desc.includes(cta)) {
      desc = desc.trim() ? `${desc.trimEnd()}\n\n${cta}` : cta;
    }
    clip.formState = {
      ...prev,
      targetFolder: DISPATCH_ONLY_BY_FOLDER[preset.folder] ? preset.folder : 'post-all',
      description: desc,
      hashtags: normalizeHashtags(preset.hashtags),
      tags: normalizeTags(preset.tags).join(', '),
      ytCategory: String(preset.categoryId || '22'),
      ytPrivacy: ['public', 'unlisted', 'private'].includes(preset.privacy) ? preset.privacy : 'public',
      madeForKids: Boolean(preset.madeForKids),
      paidPlacement: Boolean(preset.hasPaidProductPlacement),
      syntheticMedia: Boolean(preset.containsSyntheticMedia),
      igMediaType: preset.mediaType === 'STORIES' ? 'STORIES' : 'REELS',
      igShareToFeed: Boolean(preset.shareToFeed),
      igTrialReel: Boolean(preset.trialReel),
      earliestPublish: prev.earliestPublish || (preset.defaultScheduleTime ? nextOccurrenceDatetimeLocal(preset.defaultScheduleTime) : ''),
      activeFooterCta: cta,
    };
    clip.activeFooterCta = cta;
  }
  const active = getActiveClip();
  if (active) applyDraftToForm(active.formState);
  renderBatchStrip();
  scheduleDraftSave();
  deps.notify(`Applied “${preset.name}” to ${clips.length} clips.`, 'ok');
}

function applyStaggerToClips() {
  if (clips.length < 2) return;
  saveActiveFormToClip();
  const startVal = $('staggerStart').value;
  const interval = Number($('staggerInterval').value) || 6;
  const times = computeStaggerTimes(startVal, interval, clips.length);
  if (!times.length) return;
  if (!startVal) $('staggerStart').value = times[0];
  clips.forEach((clip, idx) => {
    clip.formState = {
      ...(clip.formState || emptyClipFormState()),
      earliestPublish: times[idx] || '',
    };
  });
  const active = getActiveClip();
  if (active) {
    $('earliestPublish').value = active.formState.earliestPublish || '';
    updateMetrics();
  }
  renderBatchStrip();
  scheduleDraftSave();
  deps.notify(`Staggered ${clips.length} clips every ${interval}h.`, 'ok');
}

function openPreviewDialog() {
  const dialog = $('previewDialog');
  if (!dialog) return;
  commitHashtagInput();
  const state = getFormState();
  const rawTitle = cleanText(state.title) || cleanFilenameToTitle(state.videoName || 'Untitled');
  const ytTitle = truncateTitle(rawTitle, TITLE_LIMIT);
  const ytDesc = buildDescriptionPreview(state.description, state.hashtags);
  const igCaption = buildDescriptionPreview(state.description, state.hashtags.slice(0, IG_MAX_HASHTAGS_IN_CAPTION));
  const igSplit = splitInstagramFold(igCaption, IG_FOLD_LIMIT);

  $('previewDialogClip').textContent = state.videoName ? `Previewing: ${state.videoName}` : 'Previewing current draft';
  $('previewYtTitle').textContent = ytTitle;
  $('previewYtDesc').textContent = ytDesc || 'No description';
  $('previewYtMeta').textContent = `${codePointLength(ytTitle)}/${TITLE_LIMIT} · ${state.hashtags.length} tags`;

  $('previewIgFold').textContent = igSplit.visible || 'No caption';
  $('previewIgMore').hidden = !igSplit.hasMore;
  $('previewIgDivider').hidden = !igSplit.hasMore;
  $('previewIgRest').hidden = !igSplit.hasMore;
  $('previewIgRest').textContent = igSplit.rest;
  const igShownTags = Math.min(state.hashtags.length, IG_MAX_HASHTAGS_IN_CAPTION);
  $('previewIgMeta').textContent = `${codePointLength(igCaption)}/${IG_CAPTION_LIMIT} · ${igShownTags} tags`;

  if (typeof dialog.showModal === 'function') {
    if (!dialog.open) dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
}

function closePreviewDialog() {
  const dialog = $('previewDialog');
  if (!dialog) return;
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

function updateCapturedInfo(ms) {
  const info = $('capturedFrameInfo');
  if (!info) return;
  if (ms === null || ms === undefined) {
    info.textContent = 'Pause to capture';
  } else {
    info.textContent = `${ms} ms (${formatDuration(ms / 1000)})`;
  }
}

/* -------------------------------------------------------------------------- */
/* Live counters, warnings, schedules                                         */
/* -------------------------------------------------------------------------- */

function updateMetrics() {
  const baseDescription = $('descriptionInput').value;
  const titleLength = codePointLength($('titleInput').value.trim());
  setCounter($('titleCounter'), `${titleLength} / ${TITLE_LIMIT}`, titleLength > TITLE_LIMIT ? 'over' : titleLength > TITLE_LIMIT - 10 ? 'near' : '');
  const titleError = $('titleError');
  titleError.hidden = titleLength <= TITLE_LIMIT;
  titleError.textContent = titleLength > TITLE_LIMIT ? `Titles over ${TITLE_LIMIT} characters are truncated by the poster.` : '';

  const igCaption = buildDescriptionPreview(baseDescription, hashtags.slice(0, IG_MAX_HASHTAGS_IN_CAPTION));
  const ytDescription = buildDescriptionPreview(baseDescription, hashtags);
  const igLength = codePointLength(igCaption);
  const ytLength = codePointLength(ytDescription);
  setCounter($('igDescCounter'), `${igLength} / ${IG_CAPTION_LIMIT} IG`, igLength > IG_CAPTION_LIMIT ? 'over' : igLength > IG_CAPTION_LIMIT * 0.9 ? 'near' : '');
  setCounter($('ytDescCounter'), `${ytLength} / ${YT_DESCRIPTION_LIMIT} YT`, ytLength > YT_DESCRIPTION_LIMIT ? 'over' : ytLength > YT_DESCRIPTION_LIMIT * 0.9 ? 'near' : '');

  const warnings = [];
  if (igLength > IG_CAPTION_LIMIT) {
    warnings.push(`Instagram caption is ${igLength} characters including the first 5 hashtags. The poster trims it at ${IG_CAPTION_LIMIT}.`);
  }
  if (ytLength > YT_DESCRIPTION_LIMIT) {
    warnings.push(`YouTube description is ${ytLength} characters including all hashtags. The poster trims it at ${YT_DESCRIPTION_LIMIT}.`);
  }
  const warningBox = $('captionWarnings');
  warningBox.textContent = '';
  for (const text of warnings) {
    const line = document.createElement('p');
    line.className = 'warning-text';
    line.textContent = text;
    warningBox.appendChild(line);
  }
  warningBox.hidden = warnings.length === 0;

  const hashCount = hashtags.length;
  setCounter($('hashtagCounter'), `${hashCount} / ${IG_MAX_HASHTAGS_IN_CAPTION}`, hashCount > IG_MAX_HASHTAGS_IN_CAPTION ? 'over' : '');
  const hashtagWarning = $('hashtagWarning');
  hashtagWarning.hidden = hashCount <= IG_MAX_HASHTAGS_IN_CAPTION;
  hashtagWarning.textContent = hashCount > IG_MAX_HASHTAGS_IN_CAPTION
    ? `${hashCount} hashtags added. Only the first ${IG_MAX_HASHTAGS_IN_CAPTION} go into the Instagram caption (marked amber); all ${hashCount} go into the YouTube description.`
    : '';

  const userTags = parseTagsInput($('ytTags').value);
  const tagInfo = selectTagsWithinBudget(userTags, hashtags, TAG_BUDGET);
  setCounter($('tagsCounter'), `${tagInfo.used} / ${TAG_BUDGET}`, tagInfo.fits ? '' : 'over');
  const tagsWarning = $('tagsWarning');
  tagsWarning.hidden = tagInfo.fits;
  tagsWarning.textContent = tagInfo.fits
    ? ''
    : `With hashtags merged, these tags need ${computeTagBudget(tagInfo.merged)} characters (limit ${TAG_BUDGET}). The poster sends only the tags that fit.`;

  updateSchedulePreviews();
}

function updateSchedulePreviews() {
  const now = Date.now();
  const ytInput = $('ytPublishAt');
  const ytOut = $('ytPublishAtUtc');
  const ytIso = datetimeLocalToUtcIso(ytInput.value);
  ytOut.classList.remove('is-empty', 'is-warn');
  if (!ytIso) {
    ytOut.classList.add('is-empty');
    ytOut.textContent = 'Immediate';
  } else if (new Date(ytIso).getTime() > now) {
    ytOut.textContent = `${ytIso} (private until release)`;
  } else {
    ytOut.classList.add('is-warn');
    ytOut.textContent = `${ytIso} is past · ignored`;
  }

  const gateInput = $('earliestPublish');
  const gateOut = $('earliestPublishUtc');
  const gateIso = datetimeLocalToUtcIso(gateInput.value);
  gateOut.classList.remove('is-empty', 'is-warn');
  if (!gateIso) {
    gateOut.classList.add('is-empty');
    gateOut.textContent = 'No hold';
  } else if (new Date(gateIso).getTime() > now) {
    gateOut.textContent = `Hold until ${gateIso}`;
  } else {
    gateOut.classList.add('is-warn');
    gateOut.textContent = `${gateIso} is past · expired`;
  }
}

/* -------------------------------------------------------------------------- */
/* Compose draft auto-save (sdp.composeDraft.v1)                              */
/* -------------------------------------------------------------------------- */

function showDraftBanner() {
  const banner = $('draftBanner');
  if (banner) banner.hidden = false;
}

function hideDraftBanner() {
  const banner = $('draftBanner');
  if (banner) banner.hidden = true;
}

function readDraftPayload() {
  return {
    targetFolder: getTargetFolder(),
    title: $('titleInput').value,
    description: $('descriptionInput').value,
    hashtags: hashtags.slice(),
    tags: $('ytTags').value,
    ytPrivacy: $('ytPrivacy').value,
    ytCategory: $('ytCategory').value,
    ytPublishAt: $('ytPublishAt').value,
    madeForKids: $('madeForKids').checked,
    paidPlacement: $('paidPlacement').checked,
    syntheticMedia: $('syntheticMedia').checked,
    igMediaType: $('igMediaType').value,
    igShareToFeed: $('igShareToFeed').checked,
    igTrialReel: $('igTrialReel').checked,
    thumbOffset: $('thumbOffset').value,
    earliestPublish: $('earliestPublish').value,
    activeFooterCta,
  };
}

function scheduleDraftSave() {
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    draftSaveTimer = null;
    saveComposeDraft(readDraftPayload());
  }, DRAFT_DEBOUNCE_MS);
}

function cancelAndClearDraft() {
  if (draftSaveTimer) {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = null;
  }
  clearComposeDraft();
  hideDraftBanner();
}

function applyDraftToForm(draft) {
  if (!draft) return;
  setTargetFolder(draft.targetFolder);
  $('titleInput').value = draft.title || '';
  $('descriptionInput').value = draft.description || '';
  hashtags = normalizeHashtags(draft.hashtags);
  renderHashtags();
  $('ytTags').value = draft.tags || '';
  $('ytPrivacy').value = ['public', 'unlisted', 'private'].includes(draft.ytPrivacy) ? draft.ytPrivacy : 'public';
  $('ytCategory').value = String(draft.ytCategory || '22');
  if (!$('ytCategory').value) $('ytCategory').value = '22';
  $('ytPublishAt').value = draft.ytPublishAt || '';
  $('madeForKids').checked = Boolean(draft.madeForKids);
  $('paidPlacement').checked = Boolean(draft.paidPlacement);
  $('syntheticMedia').checked = Boolean(draft.syntheticMedia);
  $('igMediaType').value = draft.igMediaType === 'STORIES' ? 'STORIES' : 'REELS';
  $('igShareToFeed').checked = Boolean(draft.igShareToFeed);
  $('igTrialReel').checked = Boolean(draft.igTrialReel);
  $('thumbOffset').value = draft.thumbOffset || '';
  $('earliestPublish').value = draft.earliestPublish || '';
  activeFooterCta = draft.activeFooterCta || '';
  syncTargetHint();
  syncMediaTypeNote();
  updateCapturedInfo(parseThumbOffset($('thumbOffset').value));
  updateMetrics();
}

function clearDraftAndResetForm() {
  cancelAndClearDraft();
  setTargetFolder('post-all');
  $('titleInput').value = '';
  $('descriptionInput').value = '';
  $('hashtagInput').value = '';
  hashtags = [];
  renderHashtags();
  $('ytTags').value = '';
  $('ytPrivacy').value = 'public';
  $('ytCategory').value = '22';
  $('ytPublishAt').value = '';
  $('madeForKids').checked = false;
  $('paidPlacement').checked = false;
  $('syntheticMedia').checked = false;
  $('igMediaType').value = 'REELS';
  $('igShareToFeed').checked = true;
  $('igTrialReel').checked = false;
  $('thumbOffset').value = '';
  $('earliestPublish').value = '';
  activeFooterCta = '';
  const clip = getActiveClip();
  if (clip) {
    clip.formState = readDraftPayload();
    clip.activeFooterCta = '';
    if (clips.length >= 2) renderBatchStrip();
  }
  syncTargetHint();
  syncMediaTypeNote();
  updateCapturedInfo(null);
  updateMetrics();
  updateReadyNote();
  refreshSettings();
  deps.notify('Draft cleared.', 'info');
}

/* -------------------------------------------------------------------------- */
/* Presets                                                                    */
/* -------------------------------------------------------------------------- */

function syncPresetButtons() {
  const select = $('presetSelect');
  const current = presets.find((item) => item.id === select?.value) || null;
  const hasSelection = Boolean(current);
  for (const id of ['applyPresetBtn', 'renamePresetBtn', 'duplicatePresetBtn', 'defaultPresetBtn', 'deletePresetBtn']) {
    const btn = $(id);
    if (btn) btn.disabled = !hasSelection;
  }
  const batchPresetBtn = $('batchApplyPresetBtn');
  if (batchPresetBtn) batchPresetBtn.disabled = uploading || !hasSelection;
  const defaultBtn = $('defaultPresetBtn');
  if (defaultBtn) {
    const isDef = Boolean(current?.isDefault);
    defaultBtn.classList.toggle('is-default', isDef);
    defaultBtn.setAttribute('aria-pressed', isDef ? 'true' : 'false');
    const label = isDef ? 'Remove default preset' : 'Set as default preset';
    defaultBtn.setAttribute('aria-label', label);
    defaultBtn.title = label;
  }
}

function renderPresets(selectedId = $('presetSelect').value) {
  const select = $('presetSelect');
  select.textContent = '';
  if (!presets.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No presets saved';
    select.appendChild(option);
    select.disabled = true;
    syncPresetButtons();
    return;
  }
  select.disabled = false;
  for (const preset of presets) {
    const option = document.createElement('option');
    option.value = preset.id;
    const sched = preset.defaultScheduleTime ? ` · ${preset.defaultScheduleTime}` : '';
    option.textContent = `${preset.isDefault ? '★ ' : ''}${preset.name}${sched}`;
    select.appendChild(option);
  }
  if (selectedId && presets.some((item) => item.id === selectedId)) {
    select.value = selectedId;
  } else {
    const defaultPreset = presets.find((item) => item.isDefault);
    if (defaultPreset) select.value = defaultPreset.id;
  }
  syncPresetButtons();
}

function applyPreset(preset, { persistDraft = true } = {}) {
  if (!preset) return;
  setTargetFolder(preset.folder);
  $('hashtagInput').value = '';
  hashtags = normalizeHashtags(preset.hashtags);
  renderHashtags();
  $('ytTags').value = normalizeTags(preset.tags).join(', ');
  $('ytCategory').value = String(preset.categoryId || '22');
  if (!$('ytCategory').value) $('ytCategory').value = '22';
  $('ytPrivacy').value = ['public', 'unlisted', 'private'].includes(preset.privacy) ? preset.privacy : 'public';
  $('madeForKids').checked = Boolean(preset.madeForKids);
  $('paidPlacement').checked = Boolean(preset.hasPaidProductPlacement);
  $('syntheticMedia').checked = Boolean(preset.containsSyntheticMedia);
  $('igMediaType').value = preset.mediaType === 'STORIES' ? 'STORIES' : 'REELS';
  $('igShareToFeed').checked = Boolean(preset.shareToFeed);
  $('igTrialReel').checked = Boolean(preset.trialReel);
  activeFooterCta = String(preset.footerCta || '').replace(/\r\n?/g, '\n').trim();
  if (activeFooterCta) {
    const descInput = $('descriptionInput');
    const currentDesc = String(descInput.value || '').replace(/\r\n?/g, '\n');
    if (!currentDesc.includes(activeFooterCta)) {
      descInput.value = currentDesc.trim() ? `${currentDesc.trimEnd()}\n\n${activeFooterCta}` : activeFooterCta;
    }
  }
  if (preset.defaultScheduleTime) {
    $('earliestPublish').value = nextOccurrenceDatetimeLocal(preset.defaultScheduleTime);
  }
  const clip = getActiveClip();
  if (clip) {
    clip.formState = readDraftPayload();
    clip.activeFooterCta = activeFooterCta;
    if (clips.length >= 2) renderBatchStrip();
  }
  syncTargetHint();
  syncMediaTypeNote();
  updateMetrics();
  updateReadyNote();
  refreshSettings();
  if (persistDraft) scheduleDraftSave();
}

function collectPresetInput(name, { isDefault = false } = {}) {
  const state = getFormState();
  return {
    name,
    folder: getTargetFolder(),
    hashtags,
    tags: state.tags,
    categoryId: state.ytCategory,
    privacy: state.ytPrivacy,
    footerCta: activeFooterCta,
    madeForKids: state.madeForKids,
    hasPaidProductPlacement: state.paidPlacement,
    containsSyntheticMedia: state.syntheticMedia,
    mediaType: state.igMediaType,
    shareToFeed: state.igShareToFeed,
    trialReel: state.igTrialReel,
    isDefault: Boolean(isDefault),
    defaultScheduleTime: normalizeScheduleTime($('presetScheduleTime')?.value || ''),
  };
}

function openPresetDialog(mode = 'save') {
  presetDialogMode = mode === 'rename' ? 'rename' : 'save';
  const dialog = $('presetDialog');
  const select = $('presetSelect');
  const current = presets.find((item) => item.id === select.value) || null;
  presetDialogTargetId = presetDialogMode === 'rename' && current ? current.id : '';

  $('presetDialogTitle').textContent = presetDialogMode === 'rename' ? 'Rename preset' : 'Save preset';
  $('presetSaveConfirmBtn').textContent = presetDialogMode === 'rename' ? 'Update' : 'Save';
  $('presetNameInput').value = current ? current.name : '';
  if ($('presetScheduleTime')) {
    $('presetScheduleTime').value = current?.defaultScheduleTime || '';
  }
  $('presetDialogError').hidden = true;
  $('presetDialogError').textContent = '';
  if (typeof dialog.showModal === 'function') {
    if (!dialog.open) dialog.showModal();
    $('presetNameInput').focus();
    $('presetNameInput').select();
  } else {
    dialog.setAttribute('open', '');
  }
}

function closePresetDialog() {
  const dialog = $('presetDialog');
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

function savePresetFromDialog(event) {
  event.preventDefault();
  const name = String($('presetNameInput').value || '').replace(/\s+/g, ' ').trim();
  const error = $('presetDialogError');
  if (!name) {
    error.textContent = 'Give this preset a name.';
    error.hidden = false;
    $('presetNameInput').focus();
    return;
  }
  if (codePointLength(name) > 48) {
    error.textContent = 'Keep the preset name to 48 characters or fewer.';
    error.hidden = false;
    return;
  }

  const scheduleTime = normalizeScheduleTime($('presetScheduleTime')?.value || '');
  if (presetDialogMode === 'rename' && presetDialogTargetId) {
    try {
      let next = renamePreset(presets, presetDialogTargetId, name);
      next = next.map((item) => (item.id === presetDialogTargetId ? { ...item, defaultScheduleTime: scheduleTime } : item));
      presets = savePresets(next);
    } catch (err) {
      error.textContent = err instanceof Error ? err.message : 'Could not update preset.';
      error.hidden = false;
      return;
    }
    renderPresets(presetDialogTargetId);
    closePresetDialog();
    deps.notify(`Updated preset “${name}”.`, 'ok');
    return;
  }

  commitHashtagInput();
  const existing = presets.find((item) => item.name.toLowerCase() === name.toLowerCase());
  const input = collectPresetInput(name, { isDefault: Boolean(existing?.isDefault) });
  if (existing) input.id = existing.id;
  let saved = null;
  try {
    presets = upsertPreset(presets, input);
    presets = savePresets(presets);
    saved = presets.find((item) => item.name.toLowerCase() === name.toLowerCase()) || null;
  } catch (err) {
    error.textContent = err instanceof Error ? err.message : 'Could not save the preset.';
    error.hidden = false;
    return;
  }
  renderPresets(saved?.id || '');
  closePresetDialog();
  deps.notify(existing ? `Updated preset “${name}”.` : `Saved preset “${name}”.`, 'ok');
}

function duplicateSelectedPreset() {
  const id = $('presetSelect').value;
  if (!id) return;
  const { presets: next, created } = duplicatePreset(presets, id);
  if (!created) return;
  try {
    presets = savePresets(next);
  } catch (err) {
    deps.notify(err instanceof Error ? err.message : 'Could not duplicate preset.', 'error');
    return;
  }
  renderPresets(created.id);
  deps.notify(`Duplicated as “${created.name}”.`, 'ok');
}

function toggleDefaultSelectedPreset() {
  const id = $('presetSelect').value;
  const preset = presets.find((item) => item.id === id);
  if (!preset) return;
  const nextId = preset.isDefault ? '' : preset.id;
  try {
    presets = savePresets(setDefaultPreset(presets, nextId));
  } catch (err) {
    deps.notify(err instanceof Error ? err.message : 'Could not update default preset.', 'error');
    return;
  }
  renderPresets(preset.id);
  deps.notify(
    nextId ? `“${preset.name}” set as default preset.` : 'Default preset cleared.',
    'ok',
  );
}

async function deleteSelectedPreset() {
  const id = $('presetSelect').value;
  const preset = presets.find((item) => item.id === id);
  if (!preset) return;
  if (typeof $('presetDialog').close === 'function' && $('presetDialog').open) return;
  const ok = await deps.confirmAction({
    title: 'Delete preset?',
    message: `“${preset.name}” will be removed from this browser. Your current compose fields will stay as they are.`,
    confirmLabel: 'Delete preset',
  });
  if (!ok) return;
  const remaining = deletePreset(presets, id);
  try {
    presets = savePresets(remaining);
  } catch (err) {
    deps.notify(err instanceof Error ? err.message : 'Could not delete the preset.', 'error');
    return;
  }
  if (!presets.some((item) => item.id === id)) activeFooterCta = '';
  renderPresets(presets[0]?.id || '');
  deps.notify(`Deleted preset “${preset.name}”.`, 'ok');
}

function handleFormChanged() {
  readyOverride = '';
  const clip = getActiveClip();
  if (clip) {
    clip.formState = readDraftPayload();
    clip.activeFooterCta = activeFooterCta;
    if (clips.length >= 2) renderBatchStrip();
  }
  updateMetrics();
  syncMediaTypeNote();
  updateReadyNote();
  refreshSettings();
  scheduleDraftSave();
}

/* -------------------------------------------------------------------------- */
/* Upload dock: readiness, progress, recovery                                 */
/* -------------------------------------------------------------------------- */

function describeError(error) {
  if (error && typeof error.message === 'string' && error.message.trim()) return error.message.trim();
  return 'Something went wrong. Check your connection and try again.';
}

function updateReadyNote() {
  const note = $('uploadReadyNote');
  if (!note) return;
  if (readyOverride) {
    note.textContent = readyOverride;
    return;
  }
  if (!clips.length) {
    note.textContent = 'Select a clip';
    return;
  }
  if (clips.length >= 2) {
    const pendingCount = clips.filter((item) => item.status !== 'done').length;
    note.textContent = pendingCount > 0 ? `${pendingCount} of ${clips.length} clips ready` : `All ${clips.length} clips uploaded`;
    return;
  }
  const folder = getTargetFolder();
  let text = `${videoFile.name} → ${folder}/`;
  if (!videoMeta) text += ' (no checks)';
  note.textContent = text;
}

function refreshSettings() {
  if (!$('uploadBtn')) return;
  const settings = loadSettings();
  const hasPat = hasGithubPat(settings);
  const pendingCount = clips.filter((item) => item.status !== 'done').length;
  const hasPending = pendingCount > 0;
  $('uploadBtn').disabled = uploading || !hasPending;
  $('uploadPublishBtn').disabled = uploading || !hasPending || !hasPat;
  const folder = getTargetFolder();
  const maxShown = Math.max(3, pendingCount || clips.length || 1);
  const onlyLabel = clips.length >= 2 && new Set(clips.map((c) => c.formState?.targetFolder || 'post-all')).size > 1
    ? 'all'
    : DISPATCH_ONLY_BY_FOLDER[folder];
  $('publishNowHint').textContent = hasPat
    ? `${settings.workflowFile || 'publish.yml'} · ${onlyLabel} · max ${maxShown}`
    : 'PAT needed to publish';
  if (!hasPending && hasPat) {
    $('publishNowHint').textContent = clips.length ? 'All clips already uploaded' : 'Select a clip to publish';
  }
  updateReadyNote();
}

function hideUploadError() {
  const box = $('uploadError');
  if (!box) return;
  box.hidden = true;
  $('uploadErrorText').textContent = '';
}

function showUploadError(message) {
  $('uploadErrorText').textContent = message;
  $('uploadError').hidden = false;
}

function setStep(name, state = '') {
  const node = document.querySelector(`#uploadSteps .step[data-step="${name}"]`);
  if (!node) return;
  node.classList.remove('is-active', 'is-done', 'is-error', 'is-skipped');
  if (state) node.classList.add(`is-${state}`);
}

function activeStepName() {
  return document.querySelector('#uploadSteps .step.is-active')?.dataset.step || '';
}

function resetUploadPanel(showTrigger, showCover = false) {
  const panel = $('uploadPanel');
  panel.hidden = false;
  panel.classList.remove('is-error', 'is-complete');
  $('uploadPercent').textContent = '0%';
  $('uploadProgressFill').style.width = '0%';
  $('uploadProgress').setAttribute('aria-valuenow', '0');
  $('uploadBytes').textContent = '0 B / 0 B';
  $('uploadSpeed').textContent = '— MB/s';
  $('uploadEta').textContent = '';
  const batchBadge = $('batchProgressText');
  if (batchBadge) {
    batchBadge.hidden = true;
    batchBadge.textContent = '';
  }
  for (const node of document.querySelectorAll('#uploadSteps .step')) node.classList.remove('is-active', 'is-done', 'is-error', 'is-skipped');
  const cover = document.querySelector('#uploadSteps .step[data-step="cover"]');
  if (cover) cover.hidden = !showCover;
  const trigger = document.querySelector('#uploadSteps .step[data-step="trigger"]');
  if (trigger) trigger.hidden = !showTrigger;
  $('cancelUploadBtn').hidden = false;
  $('cancelUploadBtn').disabled = false;
}

function setProgressDisplay({ percent, loaded, total, speedMBps }) {
  const pct = Math.max(0, Math.min(100, Number(percent) || 0));
  const shown = pct >= 99.999 ? 100 : Math.floor(pct);
  const speed = Math.max(0, Number(speedMBps) || 0);
  $('uploadPercent').textContent = `${shown}%`;
  $('uploadProgressFill').style.width = `${pct}%`;
  $('uploadProgress').setAttribute('aria-valuenow', String(shown));
  $('uploadBytes').textContent = `${formatBytes(loaded)} / ${formatBytes(total)}`;
  $('uploadSpeed').textContent = `${speed >= 10 ? speed.toFixed(1) : speed.toFixed(2)} MB/s`;
  const remaining = Math.max(0, total - loaded);
  $('uploadEta').textContent = remaining > 0 && speed > 0.001 ? `≈ ${formatDuration(remaining / (speed * 1024 * 1024))} left` : '';
}

function showSidecarRecovery(pending) {
  const name = sidecarBaseName(pending.videoName);
  $('sidecarRecoveryText').textContent = `“${pending.videoName}” reached ${pending.folderKey}/, but “${name}” did not. Retry the sidecar before running the poster so the video does not publish with filename-fallback metadata.`;
  $('sidecarRecovery').hidden = false;
  if (!uploading) $('retrySidecarBtn').disabled = false;
}

function handleUploadFailure(error, signal) {
  const stepName = activeStepName();
  const cancelled = Boolean(signal?.aborted || error?.code === 'cancelled');
  const panel = $('uploadPanel');
  panel.classList.remove('is-complete');
  panel.classList.add('is-error');

  if (cancelled) {
    if (stepName) setStep(stepName, 'skipped');
    $('uploadStatusTitle').textContent = pendingSidecar ? 'Video uploaded — sidecar upload cancelled' : 'Upload cancelled.';
    deps.notify('Upload cancelled.', 'info');
  } else if (pendingSidecar) {
    if (stepName) setStep(stepName, 'error');
    $('uploadStatusTitle').textContent = 'Video uploaded — sidecar pending';
    showUploadError(`The video reached Drive, but its sidecar did not: ${describeError(error)}`);
    deps.notify('Video uploaded, but the sidecar failed. Use “Retry sidecar upload”.', 'error');
  } else if (stepName === 'trigger') {
    setStep(stepName, 'error');
    $('uploadStatusTitle').textContent = 'Uploaded, but the workflow did not start';
    showUploadError(`The video and sidecar are in Drive, but GitHub Actions was not triggered: ${describeError(error)}`);
    readyOverride = 'Video + sidecar uploaded to Drive. The publish workflow was not triggered; use Run Workflow Now in Queue.';
    deps.notify(describeError(error), 'error');
  } else {
    if (stepName) setStep(stepName, 'error');
    $('uploadStatusTitle').textContent = !stepName
      ? 'Upload did not start'
      : stepName === 'folder'
        ? 'Could not reach the Drive folder'
        : 'Upload did not finish';
    showUploadError(describeError(error));
    deps.notify(describeError(error), 'error');
  }

  if (pendingSidecar) {
    showSidecarRecovery(pendingSidecar);
    readyOverride = `${pendingSidecar.videoName} is in ${pendingSidecar.folderKey}/, but its ${sidecarBaseName(pendingSidecar.videoName)} sidecar is still missing. Retry the sidecar upload.`;
  }
  updateReadyNote();
}

function cancelUpload() {
  if (abortController && !abortController.signal.aborted) abortController.abort();
}

/* -------------------------------------------------------------------------- */
/* Upload flow                                                                */
/* -------------------------------------------------------------------------- */

function buildSidecarFromClip(clip) {
  const form = clip.formState || readDraftPayload();
  return buildSidecarPayload({
    videoName: clip.file.name,
    title: form.title,
    description: form.description,
    hashtags: form.hashtags,
    tags: parseTagsInput(form.tags),
    ytPrivacy: form.ytPrivacy,
    ytCategory: form.ytCategory,
    ytPublishAt: form.ytPublishAt,
    madeForKids: form.madeForKids,
    paidPlacement: form.paidPlacement,
    syntheticMedia: form.syntheticMedia,
    igMediaType: form.igMediaType,
    igShareToFeed: form.igShareToFeed,
    igTrialReel: form.igTrialReel,
    thumbOffset: form.thumbOffset,
    earliestPublish: form.earliestPublish,
  });
}

async function executeUploadBatch({ settings, publishNow, token, signal, queue }) {
  const options = { token, signal };
  const isBatch = queue.length > 1;
  const batchBadge = $('batchProgressText');

  setStep('folder', 'active');
  $('uploadStatusTitle').textContent = 'Locating queue folders in Drive…';
  const folders = await locateFolders(settings.rootFolderId, options);
  setStep('folder', 'done');

  const reservedByFolder = new Map();
  const uploadedResults = [];
  const uploadedFolders = new Set();
  const coverWarnings = [];

  for (let i = 0; i < queue.length; i += 1) {
    const clip = queue[i];
    const folderKey = DISPATCH_ONLY_BY_FOLDER[clip.formState?.targetFolder] ? clip.formState.targetFolder : 'post-all';
    const folderId = folders[folderKey]?.id;
    if (!folderId) throw new Error(`The ${folderKey}/ folder was not found under your Drive root folder.`);

    if (!reservedByFolder.has(folderId)) reservedByFolder.set(folderId, new Set());
    const reserved = reservedByFolder.get(folderId);

    if (batchBadge) {
      batchBadge.hidden = !isBatch;
      batchBadge.textContent = isBatch ? `Clip ${i + 1} of ${queue.length}` : '';
    }

    const coverStep = document.querySelector('#uploadSteps .step[data-step="cover"]');
    const wantsCover = Boolean(clip.uploadCover && clip.thumbBlob && clip.thumbBlob.size > 0);
    if (coverStep) coverStep.hidden = !wantsCover;
    setStep('video', '');
    setStep('sidecar', '');
    setStep('cover', '');

    clip.status = 'uploading';
    clip.error = '';
    renderBatchStrip();

    let videoName = '';
    try {
      $('uploadStatusTitle').textContent = 'Checking for a safe filename…';
      videoName = await pickUniqueName(folderId, clip.file.name, { reserved, options });
      const sidecar = buildSidecarFromClip(clip);

      let latestSpeed = 0;
      setStep('video', 'active');
      $('uploadStatusTitle').textContent = `Uploading ${videoName} (${formatBytes(clip.file.size)})…`;
      const video = await uploadResumable({
        file: clip.file,
        name: videoName,
        parentId: folderId,
        mimeType: clip.file.type || 'video/mp4',
        appProperties: { sdp_uploaded_at: new Date().toISOString(), sdp_target_folder: folderKey },
        onProgress: (progress) => {
          latestSpeed = progress.speedMBps;
          setProgressDisplay(progress);
        },
        signal,
        options: { token },
      });
      setProgressDisplay({ percent: 100, loaded: clip.file.size, total: clip.file.size, speedMBps: latestSpeed });
      setStep('video', 'done');

      pendingSidecar = { videoId: video.id || '', videoName, folderId, folderKey, sidecar, reserved };
      setStep('sidecar', 'active');
      $('uploadStatusTitle').textContent = `Sending ${sidecarBaseName(videoName)}…`;
      const sidecarResult = await uploadSidecar({
        videoName,
        parentId: folderId,
        sidecar,
        appProperties: { sdp_target_folder: folderKey },
        reserved,
        signal,
        options,
      });
      pendingSidecar = null;
      $('sidecarRecovery').hidden = true;
      setStep('sidecar', 'done');

      let coverName = '';
      if (wantsCover) {
        setStep('cover', 'active');
        $('uploadStatusTitle').textContent = `Uploading ${coverBaseName(videoName)}…`;
        try {
          const coverResult = await uploadCoverImage({
            videoName,
            parentId: folderId,
            blob: clip.thumbBlob,
            appProperties: { sdp_target_folder: folderKey },
            reserved,
            signal,
            options,
          });
          coverName = coverResult.name;
          setStep('cover', 'done');
        } catch (coverErr) {
          if (signal.aborted || coverErr?.code === 'cancelled') throw coverErr;
          setStep('cover', 'error');
          coverWarnings.push(`${coverBaseName(videoName)}: ${describeError(coverErr)}`);
        }
      }

      clip.status = 'done';
      uploadedFolders.add(folderKey);
      renderBatchStrip();

      const itemResult = {
        video,
        videoName,
        sidecar,
        sidecarName: sidecarResult.name,
        sidecarFile: sidecarResult.file,
        coverName,
        targetFolder: folderKey,
        folderId,
        workflow: null,
        triggered: false,
      };
      uploadedResults.push(itemResult);
      try {
        deps.onUploaded(itemResult);
      } catch {
        // A UI callback failing must not turn a completed upload into a failure.
      }
    } catch (err) {
      const cancelled = Boolean(signal.aborted || err?.code === 'cancelled');
      clip.status = cancelled ? 'cancelled' : 'failed';
      clip.error = describeError(err);
      renderBatchStrip();
      throw err;
    }
  }

  let workflow = null;
  if (publishNow && uploadedResults.length > 0) {
    const only = uploadedFolders.size === 1
      ? DISPATCH_ONLY_BY_FOLDER[[...uploadedFolders][0]]
      : 'all';
    const maxVideos = Math.max(3, uploadedResults.length);
    setStep('trigger', 'active');
    $('uploadStatusTitle').textContent = `Uploaded. Dispatching ${settings.workflowFile} on GitHub…`;
    workflow = await dispatchWorkflow({ dryRun: false, maxVideos, only, settings, pat: settings.githubPat, signal });
    setStep('trigger', 'done');
    readyOverride = isBatch
      ? `Uploaded ${uploadedResults.length} clips and dispatched ${settings.workflowFile} (dry_run=false, only=${only}, max_videos=${maxVideos}).`
      : `Uploaded ${uploadedResults[0].videoName} + ${uploadedResults[0].sidecarName} to ${uploadedResults[0].targetFolder}/ and dispatched ${settings.workflowFile} (dry_run=false, only=${only}, max_videos=${maxVideos}).`;
  } else if (isBatch) {
    readyOverride = `Uploaded ${uploadedResults.length} clips to Drive.`;
  } else {
    const only = uploadedResults[0];
    const coverNote = only.coverName ? ` + ${only.coverName}` : '';
    readyOverride = `Uploaded ${only.videoName} + ${only.sidecarName}${coverNote} to ${only.targetFolder}/.`;
  }

  const panel = $('uploadPanel');
  panel.classList.remove('is-error');
  panel.classList.add('is-complete');
  $('uploadStatusTitle').textContent = publishNow
    ? 'Uploaded and publish workflow dispatched'
    : isBatch
      ? `Uploaded ${uploadedResults.length} clips`
      : `Uploaded to ${uploadedResults[0].targetFolder}/`;
  $('cancelUploadBtn').hidden = true;
  $('uploadPercent').textContent = '100%';
  $('uploadProgressFill').style.width = '100%';
  $('uploadProgress').setAttribute('aria-valuenow', '100');
  $('uploadEta').textContent = '';
  updateReadyNote();

  if (coverWarnings.length) {
    deps.notify(`Uploaded video + sidecar, but cover failed (${coverWarnings[0]}).`, 'error');
  } else {
    deps.notify(
      publishNow
        ? `Uploaded ${isBatch ? `${uploadedResults.length} clips` : 'clip'} and dispatched workflow.`
        : isBatch
          ? `Batch upload complete (${uploadedResults.length} clips).`
          : 'Upload complete. Files are in Drive.',
      'ok',
    );
  }
  cancelAndClearDraft();
  return { uploaded: uploadedResults, workflow, triggered: Boolean(publishNow) };
}

async function runUpload(publishNow) {
  if (uploading) return;
  saveActiveFormToClip();
  const queue = clips.filter((item) => item.status !== 'done');
  if (!queue.length) {
    deps.notify(clips.length ? 'All queued clips are already uploaded.' : 'Choose a video first.', 'info');
    return;
  }
  if (pendingSidecar) {
    showSidecarRecovery(pendingSidecar);
    deps.notify('Retry the pending sidecar upload before starting another upload.', 'error');
    return;
  }

  const settings = loadSettings();
  if (!settings.googleClientId || !settings.rootFolderId) {
    const message = 'Add your Google Web OAuth Client ID and Drive Root Folder ID in Settings before uploading.';
    showUploadError(message);
    deps.notify(message, 'error');
    deps.onNavigate('settings');
    return;
  }
  if (publishNow) {
    let message = '';
    if (!hasGithubPat(settings)) message = 'Add a fine-grained GitHub PAT in Settings to use Upload & Trigger Publish Now.';
    else if (!isValidRepo(settings.githubRepo)) message = 'The GitHub repository in Settings is not valid. Use the owner/repo format.';
    else if (!isValidWorkflowFile(settings.workflowFile)) message = 'The workflow filename in Settings is not valid (for example publish.yml).';
    if (message) {
      refreshSettings();
      showUploadError(message);
      deps.notify(message, 'error');
      return;
    }
  }

  commitHashtagInput();
  updateMetrics();

  // Request the token synchronously from the click handler before any await.
  let tokenPromise;
  try {
    tokenPromise = getAccessToken() ? Promise.resolve() : connectGoogle(settings.googleClientId);
  } catch (error) {
    showUploadError(describeError(error));
    deps.notify(describeError(error), 'error');
    return;
  }

  const anyCover = queue.some((item) => item.uploadCover && item.thumbBlob && item.thumbBlob.size > 0);
  uploading = true;
  readyOverride = '';
  abortController = new AbortController();
  const signal = abortController.signal;
  hideUploadError();
  resetUploadPanel(publishNow, anyCover);
  $('uploadStatusTitle').textContent = getAccessToken()
    ? 'Locating queue folders in Drive…'
    : 'Waiting for Google sign-in…';
  renderBatchStrip();
  refreshSettings();
  deps.onUploadStateChange(true);

  try {
    await tokenPromise;
    if (signal.aborted) throw Object.assign(new Error('Upload cancelled.'), { code: 'cancelled' });
    const token = getAccessToken();
    if (!token) throw new Error('Google Drive session expired. Tap Reconnect Google to refresh it.');
    await executeUploadBatch({ settings, publishNow, token, signal, queue });
  } catch (error) {
    handleUploadFailure(error, signal);
  } finally {
    uploading = false;
    abortController = null;
    $('cancelUploadBtn').hidden = true;
    renderBatchStrip();
    refreshSettings();
    deps.onUploadStateChange(false);
  }
}

async function retryPendingSidecar() {
  if (uploading || !pendingSidecar) return;
  const pending = pendingSidecar;
  const settings = loadSettings();
  if (!settings.googleClientId) {
    const message = 'Add your Google Web OAuth Client ID in Settings, then retry the sidecar.';
    showUploadError(message);
    deps.notify(message, 'error');
    deps.onNavigate('settings');
    return;
  }

  let tokenPromise;
  try {
    tokenPromise = getAccessToken() ? Promise.resolve() : connectGoogle(settings.googleClientId);
  } catch (error) {
    showUploadError(describeError(error));
    deps.notify(describeError(error), 'error');
    return;
  }

  uploading = true;
  abortController = new AbortController();
  const signal = abortController.signal;
  hideUploadError();
  const panel = $('uploadPanel');
  panel.hidden = false;
  panel.classList.remove('is-error', 'is-complete');
  const trigger = document.querySelector('#uploadSteps .step[data-step="trigger"]');
  if (trigger) trigger.hidden = true;
  setStep('trigger', '');
  setStep('sidecar', 'active');
  $('uploadStatusTitle').textContent = getAccessToken() ? `Retrying ${sidecarBaseName(pending.videoName)}…` : 'Waiting for Google sign-in…';
  $('cancelUploadBtn').hidden = false;
  $('cancelUploadBtn').disabled = false;
  $('retrySidecarBtn').disabled = true;
  refreshSettings();
  deps.onUploadStateChange(true);

  try {
    await tokenPromise;
    if (signal.aborted) throw Object.assign(new Error('Upload cancelled.'), { code: 'cancelled' });
    const token = getAccessToken();
    if (!token) throw new Error('Google Drive session expired. Tap Reconnect Google to refresh it.');
    const sidecarResult = await uploadSidecar({
      videoName: pending.videoName,
      parentId: pending.folderId,
      sidecar: pending.sidecar,
      appProperties: { sdp_target_folder: pending.folderKey },
      reserved: pending.reserved,
      signal,
      options: { token, signal },
    });
    pendingSidecar = null;
    $('sidecarRecovery').hidden = true;
    setStep('sidecar', 'done');
    panel.classList.remove('is-error');
    panel.classList.add('is-complete');
    $('uploadStatusTitle').textContent = `Sidecar uploaded to ${pending.folderKey}/`;
    $('cancelUploadBtn').hidden = true;
    readyOverride = `Sidecar ${sidecarResult.name} is now next to ${pending.videoName} in ${pending.folderKey}/. The video is ready for the next workflow run.`;
    updateReadyNote();
    deps.notify('Sidecar uploaded. The queued video is ready.', 'ok');
    const result = {
      video: { id: pending.videoId, name: pending.videoName },
      videoName: pending.videoName,
      sidecar: pending.sidecar,
      sidecarName: sidecarResult.name,
      sidecarFile: sidecarResult.file,
      targetFolder: pending.folderKey,
      folderId: pending.folderId,
      workflow: null,
      triggered: false,
      sidecarRetried: true,
    };
    try {
      deps.onUploaded(result);
    } catch {
      // Ignore UI callback failures after a successful sidecar upload.
    }
  } catch (error) {
    const cancelled = Boolean(signal.aborted || error?.code === 'cancelled');
    if (cancelled) {
      setStep('sidecar', 'skipped');
      $('uploadStatusTitle').textContent = 'Video uploaded — sidecar upload cancelled';
      deps.notify('Sidecar upload cancelled. You can retry it again.', 'info');
    } else {
      setStep('sidecar', 'error');
      panel.classList.add('is-error');
      $('uploadStatusTitle').textContent = 'Sidecar still pending';
      showUploadError(`The sidecar still did not reach Drive: ${describeError(error)}`);
      deps.notify(describeError(error), 'error');
    }
    showSidecarRecovery(pending);
    readyOverride = `${pending.videoName} is in ${pending.folderKey}/, but its ${sidecarBaseName(pending.videoName)} sidecar is still missing. Retry the sidecar upload.`;
    updateReadyNote();
  } finally {
    uploading = false;
    abortController = null;
    $('cancelUploadBtn').hidden = true;
    $('retrySidecarBtn').disabled = Boolean(!pendingSidecar);
    refreshSettings();
    deps.onUploadStateChange(false);
  }
}

/* -------------------------------------------------------------------------- */
/* Wiring                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Initialise the Compose view. Safe to call once after the DOM is parsed.
 * @param {{
 *   notify?: (message:string, tone?:'ok'|'error'|'info')=>void,
 *   confirmAction?: (opts:{title:string,message:string,confirmLabel:string})=>Promise<boolean>,
 *   onNavigate?: (view:'compose'|'queue'|'settings')=>void,
 *   onUploaded?: (result:object)=>void,
 *   onUploadStateChange?: (uploading:boolean)=>void
 * }} [options]
 * @returns {{refresh:Function,reloadPresets:Function,getFormState:Function,getSidecar:Function,getVideoMeta:Function,isUploading:Function}}
 */
export function initCompose(options = {}) {
  if (controller) return controller;
  if (typeof document === 'undefined') throw new Error('initCompose() requires a browser document.');

  deps = normalizeDeps(options);
  presets = loadPresets();
  hashtags = [];
  renderHashtags();
  renderPresets(presets[0]?.id || '');
  setTargetFolder(getTargetFolder());
  syncTargetHint();
  syncMediaTypeNote();
  syncTimezoneNote();
  updateMetrics();
  updateCapturedInfo(null);

  const videoInput = $('videoInput');
  const dropzone = $('dropzone');
  const video = $('videoPreview');

  dropzone.addEventListener('click', (event) => {
    if (event.target === videoInput) return;
    videoInput.click();
  });
  dropzone.addEventListener('keydown', (event) => {
    if (event.target !== dropzone) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      videoInput.click();
    }
  });
  videoInput.addEventListener('change', () => {
    const files = videoInput.files ? Array.from(videoInput.files) : [];
    videoInput.value = '';
    addOrReplaceFiles(files);
  });

  for (const type of ['dragenter', 'dragover']) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      if (type === 'dragenter') dragDepth += 1;
      dropzone.classList.add('is-dragover');
    });
  }
  dropzone.addEventListener('dragleave', (event) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 || !dropzone.contains(event.relatedTarget)) {
      dragDepth = 0;
      dropzone.classList.remove('is-dragover');
    }
  });
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropzone.classList.remove('is-dragover');
    const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
    if (files.length) addOrReplaceFiles(files);
  });

  $('batchList')?.addEventListener('click', (event) => {
    const removeBtn = event.target.closest('button[data-remove-clip-id]');
    if (removeBtn) {
      event.stopPropagation();
      removeClip(removeBtn.dataset.removeClipId);
      return;
    }
    const row = event.target.closest('[data-clip-id]');
    if (row) selectClip(row.dataset.clipId);
  });
  $('batchApplyPresetBtn')?.addEventListener('click', applyPresetToAllClips);
  $('applyStaggerBtn')?.addEventListener('click', applyStaggerToClips);

  video.addEventListener('loadedmetadata', () => {
    if (video.dataset.loadSequence !== String(loadSequence)) return;
    readVideoMetadata();
  });
  video.addEventListener('error', () => {
    if (!videoFile || video.dataset.loadSequence !== String(loadSequence)) return;
    markMetadataUnavailable();
  });

  $('captureFrameBtn').addEventListener('click', captureCoverFrame);
  $('uploadCoverToggle')?.addEventListener('change', (event) => {
    const clip = getActiveClip();
    if (clip) clip.uploadCover = Boolean(event.target.checked);
  });
  $('thumbOffset').addEventListener('input', () => {
    updateCapturedInfo(parseThumbOffset($('thumbOffset').value));
    handleFormChanged();
  });
  $('clearThumbBtn').addEventListener('click', () => {
    $('thumbOffset').value = '';
    updateCapturedInfo(null);
    handleFormChanged();
  });
  $('clearScheduleBtn').addEventListener('click', () => {
    $('earliestPublish').value = '';
    handleFormChanged();
  });

  for (const input of document.querySelectorAll('input[name="targetFolder"]')) {
    input.addEventListener('change', () => {
      setTargetFolder(input.value);
      syncTargetHint();
      handleFormChanged();
    });
  }

  const metricIds = [
    'titleInput', 'descriptionInput', 'ytPrivacy', 'ytCategory', 'ytTags', 'ytPublishAt',
    'madeForKids', 'paidPlacement', 'syntheticMedia', 'igMediaType', 'igShareToFeed',
    'igTrialReel', 'earliestPublish',
  ];
  for (const id of metricIds) {
    const node = $(id);
    if (!node) continue;
    node.addEventListener('input', handleFormChanged);
    node.addEventListener('change', handleFormChanged);
  }
  $('ytTags').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      $('ytTags').blur();
    }
  });
  $('ytTags').addEventListener('blur', () => {
    const normalized = parseTagsInput($('ytTags').value).join(', ');
    if (normalized !== $('ytTags').value) {
      $('ytTags').value = normalized;
      handleFormChanged();
    }
  });
  $('composeForm').addEventListener('submit', (event) => event.preventDefault());

  $('addHashtagBtn').addEventListener('click', () => {
    const changed = commitHashtagInput();
    if (changed) handleFormChanged();
    updateMetrics();
    $('hashtagInput').focus();
  });
  $('hashtagInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      const changed = commitHashtagInput();
      if (changed) handleFormChanged();
      updateMetrics();
    }
  });
  $('hashtagChips').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-hashtag-index]');
    if (!button) return;
    const index = Number(button.dataset.hashtagIndex);
    if (!Number.isInteger(index) || index < 0 || index >= hashtags.length) return;
    hashtags.splice(index, 1);
    renderHashtags();
    handleFormChanged();
  });

  $('presetSelect').addEventListener('change', syncPresetButtons);
  $('applyPresetBtn').addEventListener('click', () => {
    const preset = presets.find((item) => item.id === $('presetSelect').value);
    if (!preset) {
      deps.notify('No preset is selected.', 'info');
      return;
    }
    applyPreset(preset);
    deps.notify(`Applied preset “${preset.name}”.`, 'info');
  });
  $('savePresetBtn').addEventListener('click', () => openPresetDialog('save'));
  $('renamePresetBtn')?.addEventListener('click', () => openPresetDialog('rename'));
  $('duplicatePresetBtn')?.addEventListener('click', duplicateSelectedPreset);
  $('defaultPresetBtn')?.addEventListener('click', toggleDefaultSelectedPreset);
  $('clearDraftBtn')?.addEventListener('click', clearDraftAndResetForm);
  $('presetForm').addEventListener('submit', savePresetFromDialog);
  $('deletePresetBtn').addEventListener('click', () => {
    deleteSelectedPreset().catch((error) => deps.notify(describeError(error), 'error'));
  });
  for (const button of document.querySelectorAll('#presetDialog [data-close-dialog]')) {
    button.addEventListener('click', closePresetDialog);
  }
  $('presetDialog').addEventListener('click', (event) => {
    if (event.target === $('presetDialog')) closePresetDialog();
  });
  $('presetDialog').addEventListener('close', () => {
    $('presetDialogError').hidden = true;
    $('presetDialogError').textContent = '';
  });

  $('previewBtn')?.addEventListener('click', openPreviewDialog);
  for (const button of document.querySelectorAll('#previewDialog [data-close-dialog]')) {
    button.addEventListener('click', closePreviewDialog);
  }
  $('previewDialog')?.addEventListener('click', (event) => {
    if (event.target === $('previewDialog')) closePreviewDialog();
  });

  $('uploadBtn').addEventListener('click', () => {
    runUpload(false).catch((error) => deps.notify(describeError(error), 'error'));
  });
  $('uploadPublishBtn').addEventListener('click', () => {
    runUpload(true).catch((error) => deps.notify(describeError(error), 'error'));
  });
  $('cancelUploadBtn').addEventListener('click', cancelUpload);
  $('retrySidecarBtn').addEventListener('click', () => {
    retryPendingSidecar().catch((error) => deps.notify(describeError(error), 'error'));
  });

  const savedDraft = loadComposeDraft();
  if (savedDraft) {
    applyDraftToForm(savedDraft);
    showDraftBanner();
  } else {
    const defaultPreset = presets.find((item) => item.isDefault);
    if (defaultPreset) {
      applyPreset(defaultPreset, { persistDraft: false });
    }
  }

  refreshSettings();

  controller = {
    refresh() {
      updateMetrics();
      syncTargetHint();
      syncMediaTypeNote();
      refreshSettings();
    },
    reloadPresets() {
      presets = loadPresets();
      activeFooterCta = '';
      renderPresets(presets[0]?.id || '');
    },
    getFormState,
    getSidecar() {
      commitHashtagInput();
      updateMetrics();
      return buildSidecarPayload(getFormState());
    },
    getVideoMeta() {
      return videoMeta ? { ...videoMeta, analysis: analyzeVideoMetadata(videoMeta) } : null;
    },
    isUploading() {
      return uploading;
    },
  };
  return controller;
}
