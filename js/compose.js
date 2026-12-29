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
import { locateFolders, pickUniqueName, uploadResumable, uploadSidecar, sidecarBaseName } from './drive.js';
import { dispatchWorkflow, hasGithubPat } from './github.js';
import {
  loadPresets,
  savePresets,
  upsertPreset,
  deletePreset,
  normalizeHashtags,
  normalizeTags,
  loadSettings,
  isValidRepo,
  isValidWorkflowFile,
} from './storage.js';

export const TITLE_LIMIT = 100;
export const IG_CAPTION_LIMIT = 2200;
export const YT_DESCRIPTION_LIMIT = 5000;
export const TAG_BUDGET = 500;
export const IG_MAX_HASHTAGS_IN_CAPTION = 5;
export const IG_MAX_BYTES = 300 * 1024 * 1024;
export const YT_SHORT_MAX_SECONDS = 180;
export const IG_MIN_SECONDS = 3;
export const IG_MAX_SECONDS = 900;

export const TARGET_HINTS = Object.freeze({
  'post-all': 'The video and its JSON sidecar land in post-all/. The poster publishes to both platforms.',
  youtube: 'The video and its JSON sidecar land in youtube/. The poster publishes to YouTube only.',
  instagram: 'The video and its JSON sidecar land in instagram/. The poster publishes to Instagram only.',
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
    title: ytEligible ? 'Short Eligible' : 'Regular Video',
    detail: ytEligible
      ? `${aspect} · ${formatDuration(duration)}. YouTube will treat this as a Short.`
      : `${ytReasons.join('; ')}. YouTube will upload it as a regular video.`,
    tone: ytEligible ? 'ok' : 'warn',
  };

  const igReasons = [];
  if (!isReelFormat(name, meta?.type)) igReasons.push('format must be MP4 or MOV');
  if (size > IG_MAX_BYTES) igReasons.push(`${formatBytes(size)} is over the 300 MB limit`);
  if (duration < IG_MIN_SECONDS) igReasons.push(`${formatDuration(duration)} is shorter than the 3s minimum`);
  if (duration > IG_MAX_SECONDS) igReasons.push(`${formatDuration(duration)} is longer than the 15-minute limit`);
  const igOk = igReasons.length === 0;
  const instagram = {
    eligible: igOk,
    title: igOk ? 'Reel Specs OK' : 'Reel Specs Warning',
    detail: igOk
      ? `${formatBytes(size)} · ${formatDuration(duration)} · MP4/MOV within 3–900s and 300 MB.`
      : `${igReasons.join('; ')}.`,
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

function loadVideoFile(file) {
  if (!file) return;
  if (!isAcceptedVideo(file)) {
    deps.notify('Choose an MP4 or MOV video file.', 'error');
    return;
  }

  if (videoUrl) URL.revokeObjectURL(videoUrl);
  loadSequence += 1;
  const sequence = loadSequence;
  videoFile = file;
  videoMeta = null;
  videoUrl = URL.createObjectURL(file);
  readyOverride = '';
  hideUploadError();
  $('uploadPanel').hidden = true;
  $('uploadPanel').classList.remove('is-error', 'is-complete');
  $('frameRow').hidden = true;
  $('formatBadges').hidden = true;
  $('captureFrameBtn').disabled = true;
  updateCapturedInfo(parseThumbOffset($('thumbOffset').value));

  const dropzone = $('dropzone');
  dropzone.classList.add('has-file');
  $('dropzoneTitle').textContent = file.name;
  $('dropzoneSubtitle').textContent = `${formatBytes(file.size)} · click or drop another clip to replace`;

  const video = $('videoPreview');
  video.pause();
  video.dataset.loadSequence = String(sequence);
  $('videoStage').hidden = false;
  $('mediaMeta').hidden = true;
  video.src = videoUrl;
  video.load();
  updateReadyNote();
  refreshSettings();
}

function updateCapturedInfo(ms) {
  const info = $('capturedFrameInfo');
  if (!info) return;
  if (ms === null || ms === undefined) {
    info.textContent = 'Pause on a frame you like, then capture its time as thumb_offset.';
  } else {
    info.textContent = `thumb_offset = ${ms} ms (${formatDuration(ms / 1000)} into the clip).`;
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
    ytOut.textContent = 'Leave empty to publish as soon as the workflow runs';
  } else if (new Date(ytIso).getTime() > now) {
    ytOut.textContent = `YouTube publish_at = ${ytIso}. The poster keeps the video private until this UTC time.`;
  } else {
    ytOut.classList.add('is-warn');
    ytOut.textContent = `${ytIso} is in the past. The poster ignores it and uses the privacy selected above.`;
  }

  const gateInput = $('earliestPublish');
  const gateOut = $('earliestPublishUtc');
  const gateIso = datetimeLocalToUtcIso(gateInput.value);
  gateOut.classList.remove('is-empty', 'is-warn');
  if (!gateIso) {
    gateOut.classList.add('is-empty');
    gateOut.textContent = 'No hold: the next workflow run can publish this item.';
  } else if (new Date(gateIso).getTime() > now) {
    gateOut.textContent = `Earliest publish = ${gateIso}. Before then the poster skips this whole video.`;
  } else {
    gateOut.classList.add('is-warn');
    gateOut.textContent = `${gateIso} is in the past, so the hold has expired and the next run can publish this item.`;
  }
}

/* -------------------------------------------------------------------------- */
/* Presets                                                                    */
/* -------------------------------------------------------------------------- */

function renderPresets(selectedId = $('presetSelect').value) {
  const select = $('presetSelect');
  select.textContent = '';
  if (!presets.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No presets saved';
    select.appendChild(option);
    select.disabled = true;
    $('applyPresetBtn').disabled = true;
    $('deletePresetBtn').disabled = true;
    return;
  }
  select.disabled = false;
  $('applyPresetBtn').disabled = false;
  $('deletePresetBtn').disabled = false;
  for (const preset of presets) {
    const option = document.createElement('option');
    option.value = preset.id;
    option.textContent = preset.name;
    select.appendChild(option);
  }
  if (selectedId && presets.some((item) => item.id === selectedId)) select.value = selectedId;
}

function applyPreset(preset) {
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
  syncTargetHint();
  syncMediaTypeNote();
  handleFormChanged();
}

function collectPresetInput(name) {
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
  };
}

function openPresetDialog() {
  const dialog = $('presetDialog');
  const select = $('presetSelect');
  const current = presets.find((item) => item.id === select.value);
  const suggested = current ? current.name : '';
  $('presetNameInput').value = suggested;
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
  commitHashtagInput();
  const existing = presets.find((item) => item.name.toLowerCase() === name.toLowerCase());
  const input = collectPresetInput(name);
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
  updateMetrics();
  syncMediaTypeNote();
  updateReadyNote();
  refreshSettings();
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
  if (!videoFile) {
    note.textContent = 'Choose a video to get started.';
    return;
  }
  const folder = getTargetFolder();
  let text = `Ready: ${videoFile.name} → ${folder}/, with sidecar ${sidecarBaseName(videoFile.name)}`;
  if (!videoMeta) text += ' (format checks unavailable)';
  note.textContent = `${text}.`;
}

function refreshSettings() {
  if (!$('uploadBtn')) return;
  const settings = loadSettings();
  const hasPat = hasGithubPat(settings);
  $('uploadBtn').disabled = uploading || !videoFile;
  $('uploadPublishBtn').disabled = uploading || !videoFile || !hasPat;
  const folder = getTargetFolder();
  $('publishNowHint').textContent = hasPat
    ? `Ready: after both files upload, dispatches ${settings.workflowFile || 'publish.yml'} with dry_run=false, only=${DISPATCH_ONLY_BY_FOLDER[folder]} and max_videos=3.`
    : 'Add a fine-grained GitHub PAT in Settings to unlock “Upload & Trigger Publish Now”.';
  if (!videoFile) $('publishNowHint').textContent = hasPat
    ? 'GitHub PAT found. Choose a video to unlock “Upload & Trigger Publish Now”.'
    : $('publishNowHint').textContent;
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

function resetUploadPanel(showTrigger) {
  const panel = $('uploadPanel');
  panel.hidden = false;
  panel.classList.remove('is-error', 'is-complete');
  $('uploadPercent').textContent = '0%';
  $('uploadProgressFill').style.width = '0%';
  $('uploadProgress').setAttribute('aria-valuenow', '0');
  $('uploadBytes').textContent = '0 B / 0 B';
  $('uploadSpeed').textContent = '— MB/s';
  $('uploadEta').textContent = '';
  for (const node of document.querySelectorAll('#uploadSteps .step')) node.classList.remove('is-active', 'is-done', 'is-error', 'is-skipped');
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

async function executeUpload({ settings, publishNow, token, signal, file }) {
  const folderKey = getTargetFolder();
  const options = { token, signal };

  setStep('folder', 'active');
  $('uploadStatusTitle').textContent = `Locating ${folderKey}/ in Drive…`;
  const folders = await locateFolders(settings.rootFolderId, options);
  const folderId = folders[folderKey]?.id;
  if (!folderId) throw new Error(`The ${folderKey}/ folder was not found under your Drive root folder.`);
  setStep('folder', 'done');

  $('uploadStatusTitle').textContent = 'Checking for a safe filename…';
  const reserved = new Set();
  const videoName = await pickUniqueName(folderId, file.name, { reserved, options });
  const sidecar = buildSidecarPayload(getFormState());

  let latestSpeed = 0;
  setStep('video', 'active');
  $('uploadStatusTitle').textContent = `Uploading ${videoName} (${formatBytes(file.size)}) in 8 MiB chunks…`;
  const video = await uploadResumable({
    file,
    name: videoName,
    parentId: folderId,
    mimeType: file.type || 'video/mp4',
    appProperties: { sdp_uploaded_at: new Date().toISOString(), sdp_target_folder: folderKey },
    onProgress: (progress) => {
      latestSpeed = progress.speedMBps;
      setProgressDisplay(progress);
    },
    signal,
    options: { token },
  });
  setProgressDisplay({ percent: 100, loaded: file.size, total: file.size, speedMBps: latestSpeed });
  setStep('video', 'done');

  pendingSidecar = { videoId: video.id || '', videoName, folderId, folderKey, sidecar, reserved };
  setStep('sidecar', 'active');
  $('uploadStatusTitle').textContent = `Video uploaded. Now sending ${sidecarBaseName(videoName)}…`;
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

  let workflow = null;
  if (publishNow) {
    const only = DISPATCH_ONLY_BY_FOLDER[folderKey];
    setStep('trigger', 'active');
    $('uploadStatusTitle').textContent = `Uploaded. Dispatching ${settings.workflowFile} on GitHub…`;
    workflow = await dispatchWorkflow({ dryRun: false, maxVideos: 3, only, settings, pat: settings.githubPat, signal });
    setStep('trigger', 'done');
    readyOverride = `Uploaded ${videoName} + ${sidecarResult.name} to ${folderKey}/ and dispatched ${settings.workflowFile} (dry_run=false, only=${only}, max_videos=3).`;
  } else {
    readyOverride = `Uploaded ${videoName} + ${sidecarResult.name} to ${folderKey}/.`;
  }

  const panel = $('uploadPanel');
  panel.classList.remove('is-error');
  panel.classList.add('is-complete');
  $('uploadStatusTitle').textContent = publishNow ? 'Uploaded and publish workflow dispatched' : `Uploaded to ${folderKey}/`;
  $('cancelUploadBtn').hidden = true;
  $('uploadPercent').textContent = '100%';
  $('uploadProgressFill').style.width = '100%';
  $('uploadProgress').setAttribute('aria-valuenow', '100');
  $('uploadEta').textContent = '';
  updateReadyNote();

  const result = {
    video,
    videoName,
    sidecar,
    sidecarName: sidecarResult.name,
    sidecarFile: sidecarResult.file,
    targetFolder: folderKey,
    folderId,
    workflow,
    triggered: Boolean(publishNow),
  };
  deps.notify(publishNow ? 'Uploaded and publish workflow dispatched.' : 'Upload complete. Both files are in Drive.', 'ok');
  try {
    deps.onUploaded(result);
  } catch {
    // A UI callback failing must not turn a completed upload into a failure.
  }
  return result;
}

async function runUpload(publishNow) {
  if (uploading) return;
  if (!videoFile) {
    deps.notify('Choose a video first.', 'error');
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

  const file = videoFile;
  uploading = true;
  readyOverride = '';
  abortController = new AbortController();
  const signal = abortController.signal;
  hideUploadError();
  resetUploadPanel(publishNow);
  $('uploadStatusTitle').textContent = getAccessToken()
    ? `Locating ${getTargetFolder()}/ in Drive…`
    : 'Waiting for Google sign-in…';
  refreshSettings();
  deps.onUploadStateChange(true);

  try {
    await tokenPromise;
    if (signal.aborted) throw Object.assign(new Error('Upload cancelled.'), { code: 'cancelled' });
    const token = getAccessToken();
    if (!token) throw new Error('Google Drive session expired. Tap Reconnect Google to refresh it.');
    await executeUpload({ settings, publishNow, token, signal, file });
  } catch (error) {
    handleUploadFailure(error, signal);
  } finally {
    uploading = false;
    abortController = null;
    $('cancelUploadBtn').hidden = true;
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
    const file = videoInput.files && videoInput.files[0];
    videoInput.value = '';
    loadVideoFile(file);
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
    const file = event.dataTransfer?.files?.[0];
    if (file) loadVideoFile(file);
  });

  video.addEventListener('loadedmetadata', () => {
    if (video.dataset.loadSequence !== String(loadSequence)) return;
    readVideoMetadata();
  });
  video.addEventListener('error', () => {
    if (!videoFile || video.dataset.loadSequence !== String(loadSequence)) return;
    markMetadataUnavailable();
  });

  $('captureFrameBtn').addEventListener('click', () => {
    if (!videoFile || !videoMeta) {
      deps.notify('Wait for the video preview to load, then capture a frame time.', 'info');
      return;
    }
    video.pause();
    const time = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
    const ms = Math.max(0, Math.round(time * 1000));
    $('thumbOffset').value = String(ms);
    updateCapturedInfo(ms);
    handleFormChanged();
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

  $('applyPresetBtn').addEventListener('click', () => {
    const preset = presets.find((item) => item.id === $('presetSelect').value);
    if (!preset) {
      deps.notify('No preset is selected.', 'info');
      return;
    }
    applyPreset(preset);
    deps.notify(`Applied preset “${preset.name}”.`, 'info');
  });
  $('savePresetBtn').addEventListener('click', openPresetDialog);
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
