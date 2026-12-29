/**
 * Social Drive Panel bootstrap.
 *
 * Wires navigation, the Google session badge, Settings (including backup and
 * local-data controls), the install prompt, Compose and Queue controllers, and
 * the offline app-shell service worker. All credentials stay in this browser.
 */

import {
  clearSession,
  connectGoogle,
  ensureGisLoaded,
  getAccessToken,
  getSessionState,
  subscribeSession,
} from './auth.js';
import { testConnection } from './drive.js';
import { hasGithubPat, testGitHubConnection } from './github.js';
import {
  clearAllLocalData,
  createBackup,
  importBackup,
  isGoogleConfigured,
  isValidRepo,
  isValidWorkflowFile,
  loadPresets,
  loadQueueCache,
  loadSettings,
  looksLikeGoogleClientId,
  saveSettings,
} from './storage.js';
import { initCompose } from './compose.js';
import { initQueue } from './queue.js';

const $ = (id) => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';
const THEME_STORAGE_KEY = 'sdp.theme.v1';
const VIEW_META = Object.freeze({
  compose: { eyebrow: 'Compose', title: 'Compose' },
  queue: { eyebrow: 'Monitor', title: 'Queue' },
  settings: { eyebrow: 'Configure', title: 'Settings' },
});
const DRIVE_FOLDER_ORDER = ['post-all', 'youtube', 'instagram', 'posted', 'failed'];
const FIELD_IDS = Object.freeze({
  clientId: 'clientIdInput',
  rootFolderId: 'rootFolderIdInput',
  repo: 'repoInput',
  workflow: 'workflowInput',
  branch: 'branchInput',
  pat: 'githubPatInput',
});
const ERROR_IDS = Object.freeze({
  clientId: 'clientIdError',
  rootFolderId: 'rootFolderError',
  repo: 'repoError',
  workflow: 'workflowError',
  branch: 'branchError',
  pat: 'patError',
});

const state = {
  currentView: 'compose',
  compose: null,
  queue: null,
  reconnectBusy: false,
  installPrompt: null,
};

let confirmResolver = null;
let savedNoteTimer = null;
let unsubscribeSession = null;
let swRegistered = false;

/* -------------------------------------------------------------------------- */
/* Small formatting + DOM helpers                                             */
/* -------------------------------------------------------------------------- */

function describeError(error) {
  if (error && typeof error.message === 'string' && error.message.trim()) return error.message.trim();
  return 'Something went wrong. Check your connection and try again.';
}

function formatClock(value) {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(date);
  } catch {
    return date.toLocaleTimeString();
  }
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

function setButtonBusy(button, busy) {
  if (!button) return;
  button.disabled = Boolean(busy);
  button.classList.toggle('is-busy', Boolean(busy));
  button.setAttribute('aria-busy', busy ? 'true' : 'false');
}

/* -------------------------------------------------------------------------- */
/* Toasts + shared confirmation dialog                                        */
/* -------------------------------------------------------------------------- */

function notify(message, tone = 'info') {
  const region = $('toastRegion');
  if (!region) return;
  const toast = document.createElement('div');
  toast.className = `toast toast--${tone === 'ok' ? 'ok' : tone === 'error' ? 'error' : 'info'}`;
  toast.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  toast.appendChild(icon(tone === 'ok' ? 'i-check' : tone === 'error' ? 'i-alert' : 'i-info'));
  const text = document.createElement('span');
  text.textContent = String(message ?? '');
  toast.appendChild(text);
  region.appendChild(toast);
  while (region.children.length > 4) region.firstElementChild.remove();
  setTimeout(() => {
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 220);
  }, tone === 'error' ? 6500 : 4200);
}

function finishConfirm(result) {
  const dialog = $('confirmDialog');
  const resolve = confirmResolver;
  confirmResolver = null;
  if (dialog) {
    if (dialog.open) {
      if (typeof dialog.close === 'function') {
        try {
          dialog.close();
        } catch {
          dialog.removeAttribute('open');
        }
      } else {
        dialog.removeAttribute('open');
      }
    } else {
      dialog.removeAttribute('open');
    }
  }
  if (resolve) resolve(Boolean(result));
}

/** Shared promise-based confirmation using the existing #confirmDialog. */
function confirmAction({ title = 'Are you sure?', message = '', confirmLabel = 'Confirm' } = {}) {
  const dialog = $('confirmDialog');
  if (!dialog || typeof dialog.showModal !== 'function') {
    const fallback = typeof globalThis.confirm === 'function' ? globalThis.confirm(`${message}\n\n${confirmLabel}?`) : false;
    return Promise.resolve(Boolean(fallback));
  }
  if (confirmResolver) finishConfirm(false);
  return new Promise((resolve) => {
    confirmResolver = resolve;
    $('confirmTitle').textContent = title;
    $('confirmMessage').textContent = message;
    $('confirmOkBtn').textContent = confirmLabel;
    $('confirmOkBtn').disabled = false;
    $('confirmCancelBtn').disabled = false;
    try {
      dialog.showModal();
    } catch (error) {
      confirmResolver = null;
      const fallback = typeof globalThis.confirm === 'function' ? globalThis.confirm(`${message}\n\n${confirmLabel}?`) : false;
      resolve(Boolean(fallback));
    }
  });
}

function bindConfirmDialog() {
  $('confirmOkBtn')?.addEventListener('click', () => finishConfirm(true));
  $('confirmCancelBtn')?.addEventListener('click', () => finishConfirm(false));
  const dialog = $('confirmDialog');
  dialog?.addEventListener('click', (event) => {
    if (event.target === dialog) finishConfirm(false);
  });
  dialog?.addEventListener('close', () => {
    if (confirmResolver) finishConfirm(false);
  });
}

/* -------------------------------------------------------------------------- */
/* Navigation + hash routing                                                  */
/* -------------------------------------------------------------------------- */

function parseViewFromHash() {
  const match = /^#\/?([a-z]+)/i.exec(String(location.hash || ''));
  const key = match ? match[1].toLowerCase() : '';
  return VIEW_META[key] ? key : 'compose';
}

function navigate(view, { updateHash = true } = {}) {
  const next = VIEW_META[view] ? view : 'compose';
  state.currentView = next;

  for (const section of document.querySelectorAll('.view[data-view]')) {
    section.hidden = section.dataset.view !== next;
  }
  for (const button of document.querySelectorAll('[data-view-target]')) {
    const selected = button.dataset.viewTarget === next;
    button.classList.toggle('is-active', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }

  const meta = VIEW_META[next];
  if ($('viewEyebrow')) $('viewEyebrow').textContent = meta.eyebrow;
  if ($('viewTitle')) $('viewTitle').textContent = meta.title;
  document.title = `${meta.title} · Social Drive Panel`;

  if (updateHash) {
    const desired = `#${next}`;
    if (location.hash !== desired) {
      try {
        history.replaceState(null, '', desired);
      } catch {
        location.hash = desired;
      }
    }
  }

  if (next === 'compose') {
    state.compose?.refresh();
  } else if (next === 'queue') {
    Promise.resolve(state.queue?.activate()).catch(() => {});
  } else {
    updateLocalDataSummary();
  }
}

function bindNavigation() {
  for (const button of document.querySelectorAll('[data-view-target]')) {
    button.addEventListener('click', () => navigate(button.dataset.viewTarget));
  }
  for (const link of document.querySelectorAll('[data-view-link]')) {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      navigate(link.dataset.viewLink);
    });
  }
  window.addEventListener('hashchange', () => {
    navigate(parseViewFromHash(), { updateHash: false });
  });
}

/* -------------------------------------------------------------------------- */
/* Theme toggle (light off-white default, dark alternate)                     */
/* -------------------------------------------------------------------------- */

function getStoredTheme() {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function applyTheme(theme, { persist = false } = {}) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', next === 'dark' ? '#09090b' : '#f6f6f4');
  const button = $('themeToggleBtn');
  if (button) {
    const label = next === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.setAttribute('aria-pressed', next === 'dark' ? 'true' : 'false');
  }
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota/privacy mode failures.
    }
  }
}

function bindThemeToggle() {
  applyTheme(getStoredTheme(), { persist: false });
  $('themeToggleBtn')?.addEventListener('click', () => {
    const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    applyTheme(current === 'dark' ? 'light' : 'dark', { persist: true });
  });
}

/* -------------------------------------------------------------------------- */
/* Google session badge                                                       */
/* -------------------------------------------------------------------------- */

function formatRemaining(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${secs}s`;
}

function renderSession(session = getSessionState()) {
  const badge = $('sessionBadge');
  const badgeText = $('sessionBadgeText');
  const button = $('reconnectBtn');
  const buttonText = $('reconnectBtnText');
  if (!badge || !badgeText) return;

  badge.classList.remove('session-badge--idle', 'session-badge--active', 'session-badge--expiring', 'session-badge--expired');
  if (button) {
    button.disabled = state.reconnectBusy;
    button.classList.toggle('is-busy', state.reconnectBusy);
    button.setAttribute('aria-busy', state.reconnectBusy ? 'true' : 'false');
  }
  if (buttonText) buttonText.textContent = state.reconnectBusy ? 'Connecting…' : 'Reconnect Google';

  if (state.reconnectBusy) {
    badge.classList.add('session-badge--idle');
    badgeText.textContent = 'Connecting…';
    badge.title = 'Waiting for Google sign-in';
    return;
  }

  const status = session?.status || 'disconnected';
  if (status === 'active' || status === 'expiring') {
    const remaining = formatRemaining(session.secondsRemaining);
    badge.classList.add(`session-badge--${status}`);
    badgeText.textContent = status === 'expiring'
      ? `Expiring · ${remaining}`
      : `Connected · ${remaining}`;
    badge.title = `Drive access token active · expires at ${formatClock(session.expiresAt)}`;
  } else if (status === 'expired') {
    badge.classList.add('session-badge--expired');
    badgeText.textContent = 'Expired';
    badge.title = 'The Drive access token expired. Click reconnect.';
  } else {
    badge.classList.add('session-badge--idle');
    badgeText.textContent = 'Disconnected';
    badge.title = 'No Google Drive access token in memory';
  }
}

function setReconnectBusy(busy) {
  state.reconnectBusy = Boolean(busy);
  renderSession(getSessionState());
}

function handleReconnectClick() {
  if (state.reconnectBusy) return;
  const settings = loadSettings();
  if (!settings.googleClientId) {
    notify('Add your Google Web OAuth Client ID in Settings first.', 'error');
    navigate('settings');
    $('clientIdInput')?.focus();
    return;
  }
  if (!looksLikeGoogleClientId(settings.googleClientId)) {
    notify('The Google Client ID in Settings does not look like a Web OAuth Client ID. Check it and save again.', 'error');
    navigate('settings');
    $('clientIdInput')?.focus();
    return;
  }

  state.reconnectBusy = true;
  let pending;
  try {
    // Called synchronously from the click handler, before any await, so the popup is allowed.
    pending = connectGoogle(settings.googleClientId);
  } catch (error) {
    setReconnectBusy(false);
    notify(describeError(error), 'error');
    return;
  }
  renderSession(getSessionState());

  Promise.resolve(pending)
    .then(() => {
      notify('Google Drive connected.', 'ok');
      return state.queue?.refresh({ promptAuth: false, quiet: true });
    })
    .catch((error) => {
      notify(describeError(error), 'error');
    })
    .finally(() => {
      setReconnectBusy(false);
    });
}

function bindSession() {
  $('reconnectBtn')?.addEventListener('click', handleReconnectClick);
  unsubscribeSession = subscribeSession(renderSession);
  renderSession(getSessionState());
}

/* -------------------------------------------------------------------------- */
/* Settings form                                                              */
/* -------------------------------------------------------------------------- */

function setPatVisibility(show) {
  const input = $('githubPatInput');
  const button = $('togglePatBtn');
  if (!input || !button) return;
  input.type = show ? 'text' : 'password';
  const label = show ? 'Hide GitHub PAT' : 'Show GitHub PAT';
  button.dataset.visible = show ? 'true' : 'false';
  button.setAttribute('aria-label', label);
  button.title = label;
  button.setAttribute('aria-pressed', show ? 'true' : 'false');
}

function setFieldError(key, message = '') {
  const input = $(FIELD_IDS[key]);
  const errorNode = $(ERROR_IDS[key]);
  const hasError = Boolean(message);
  if (input) {
    input.classList.toggle('is-invalid', hasError);
    if (hasError) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
  if (errorNode) {
    errorNode.textContent = message;
    errorNode.hidden = !hasError;
  }
}

function applySettingsErrors(errors = {}, keys = Object.keys(FIELD_IDS)) {
  for (const key of keys) setFieldError(key, errors[key] || '');
}

function populateSettingsForm(settings = loadSettings()) {
  if ($('clientIdInput')) $('clientIdInput').value = settings.googleClientId || '';
  if ($('rootFolderIdInput')) $('rootFolderIdInput').value = settings.rootFolderId || '';
  if ($('repoInput')) $('repoInput').value = settings.githubRepo || '';
  if ($('workflowInput')) $('workflowInput').value = settings.workflowFile || '';
  if ($('branchInput')) $('branchInput').value = settings.githubBranch || '';
  if ($('githubPatInput')) $('githubPatInput').value = settings.githubPat || '';
  setPatVisibility(false);
  applySettingsErrors({});
}

function readSettingsForm() {
  return {
    googleClientId: String($('clientIdInput')?.value || '').trim(),
    rootFolderId: String($('rootFolderIdInput')?.value || '').trim(),
    githubRepo: String($('repoInput')?.value || '').trim(),
    workflowFile: String($('workflowInput')?.value || '').trim(),
    githubBranch: String($('branchInput')?.value || '').trim(),
    githubPat: String($('githubPatInput')?.value || '').trim(),
  };
}

function isDriveFolderId(value) {
  return /^[A-Za-z0-9_-]+$/.test(String(value || ''));
}

function looksLikeGithubPat(value) {
  return /^[A-Za-z0-9_]{20,}$/.test(String(value || ''));
}

function validateGoogleFields(values) {
  const errors = {};
  if (!values.googleClientId) {
    errors.clientId = 'Enter your Google Web OAuth Client ID. Uploads and Drive tests need it.';
  } else if (!looksLikeGoogleClientId(values.googleClientId)) {
    errors.clientId = 'Use the Web OAuth Client ID that ends with .apps.googleusercontent.com (not the client secret).';
  }
  if (!values.rootFolderId) {
    errors.rootFolderId = 'Enter your Drive Root Folder ID (the SocialAutoPost folder).';
  } else if (!isDriveFolderId(values.rootFolderId)) {
    errors.rootFolderId = 'Paste only the folder ID, not the full Drive URL.';
  }
  return errors;
}

function validateGithubFields(values, { requirePat = false } = {}) {
  const errors = {};
  if (!isValidRepo(values.githubRepo)) {
    errors.repo = 'Use the owner/repo format, for example 22shaban/social-drive-poster.';
  }
  if (!isValidWorkflowFile(values.workflowFile)) {
    errors.workflow = 'Use a workflow filename ending in .yml or .yaml (for example publish.yml).';
  }
  if (!values.githubBranch) {
    errors.branch = 'Enter the branch that contains the workflow (usually main).';
  } else if (/\s/.test(values.githubBranch) || !/^[A-Za-z0-9._/-]+$/.test(values.githubBranch)) {
    errors.branch = 'Use a branch name without spaces, for example main.';
  }
  // The PAT is optional for saving (Drive uploads work without it). It is only
  // required when testing GitHub or when the user pastes a value we can check.
  if (!values.githubPat) {
    if (requirePat) errors.pat = 'Enter a fine-grained GitHub PAT with Actions: Read and write on the poster repository.';
  } else if (!looksLikeGithubPat(values.githubPat)) {
    errors.pat = 'That does not look like a GitHub PAT. Paste the token exactly as GitHub showed it, with no spaces.';
  }
  return errors;
}

function updateSetupNudge(settings = loadSettings()) {
  const nudge = $('setupNudge');
  const text = $('setupNudgeText');
  if (!nudge || !text) return;
  const configured = isGoogleConfigured(settings);
  nudge.hidden = configured;
  if (configured) return;
  const missing = [];
  if (!settings.googleClientId) missing.push('Client ID');
  if (!settings.rootFolderId) missing.push('Folder ID');
  text.textContent = missing.length >= 2
    ? 'Set up Google & Drive in Settings'
    : `Add ${missing[0] || 'Google settings'} in Settings`;
}

function updateLocalDataSummary(settings = loadSettings()) {
  const summary = $('localDataSummary');
  if (!summary) return;
  const presets = loadPresets();
  const cache = loadQueueCache();
  const parts = [];
  if (settings.googleClientId || settings.rootFolderId) parts.push('Google/Drive settings');
  if (hasGithubPat(settings)) parts.push('GitHub PAT');
  parts.push(`${presets.length} preset${presets.length === 1 ? '' : 's'}`);
  if (cache) parts.push('cached queue data');
  summary.textContent = `Stored in this browser: ${parts.join(', ')}.`;
}

function afterSettingsChanged({ reloadForm = false, reloadPresets = false } = {}) {
  const settings = loadSettings();
  if (reloadForm) populateSettingsForm(settings);
  updateSetupNudge(settings);
  updateLocalDataSummary(settings);
  if (reloadPresets) state.compose?.reloadPresets();
  state.compose?.refresh();
  state.queue?.reloadSettings();
  state.queue?.refresh({ promptAuth: false, quiet: true }).catch(() => {});
}

function handleSaveSettings(event) {
  event.preventDefault();
  const values = readSettingsForm();
  const errors = { ...validateGoogleFields(values), ...validateGithubFields(values) };
  applySettingsErrors(errors);
  const errorKeys = Object.keys(errors);
  if (errorKeys.length) {
    $(FIELD_IDS[errorKeys[0]])?.focus();
    notify('Fix the highlighted settings fields, then save again.', 'error');
    return;
  }

  try {
    saveSettings(values);
  } catch (error) {
    notify(describeError(error), 'error');
    return;
  }

  const note = $('settingsSavedNote');
  if (note) {
    note.textContent = `Saved in this browser · ${formatClock(new Date())}`;
    if (savedNoteTimer) clearTimeout(savedNoteTimer);
    savedNoteTimer = setTimeout(() => {
      savedNoteTimer = null;
      if (note.textContent.startsWith('Saved in this browser')) note.textContent = '';
    }, 6000);
  }
  afterSettingsChanged();
  notify('Settings saved in this browser.', 'ok');
}

async function handleTestDrive() {
  const values = readSettingsForm();
  const errors = validateGoogleFields(values);
  applySettingsErrors(errors, ['clientId', 'rootFolderId']);
  if (Object.keys(errors).length) {
    $(FIELD_IDS[Object.keys(errors)[0]])?.focus();
    return;
  }

  const button = $('testDriveBtn');
  const result = $('driveTestResult');
  setButtonBusy(button, true);
  if (result) result.textContent = 'Connecting to Google Drive…';

  try {
    // Request the token synchronously from the click before awaiting anything else.
    const tokenPromise = getAccessToken() ? Promise.resolve() : connectGoogle(values.googleClientId);
    await tokenPromise;
    const token = getAccessToken();
    if (!token) throw new Error('Google sign-in did not return an access token. Tap Reconnect Google and try again.');
    if (result) result.textContent = 'Checking the root folder and its five subfolders…';
    const check = await testConnection(values.rootFolderId, { token });
    const found = DRIVE_FOLDER_ORDER.filter((name) => check.folders[name]);
    const rootName = check.root?.name || 'root folder';
    if (result) result.textContent = `Connected to “${rootName}”. Found ${found.join(', ')}.`;
    notify('Drive connection test passed. All five folders were found.', 'ok');
  } catch (error) {
    const message = describeError(error);
    if (result) result.textContent = message;
    notify(message, 'error');
  } finally {
    setButtonBusy(button, false);
  }
}

async function handleTestGithub() {
  const values = readSettingsForm();
  const errors = validateGithubFields(values, { requirePat: true });
  applySettingsErrors(errors, ['repo', 'workflow', 'branch', 'pat']);
  if (Object.keys(errors).length) {
    $(FIELD_IDS[Object.keys(errors)[0]])?.focus();
    return;
  }

  const button = $('githubTestBtn');
  const result = $('githubTestResult');
  setButtonBusy(button, true);
  if (result) result.textContent = 'Checking repository and workflow…';
  try {
    const check = await testGitHubConnection({
      settings: {
        githubRepo: values.githubRepo,
        workflowFile: values.workflowFile,
        githubBranch: values.githubBranch,
        githubPat: values.githubPat,
      },
      pat: values.githubPat,
    });
    const visibility = check.repository?.private ? 'private' : 'public';
    if (result) {
      result.textContent = `Connected to ${check.repo} (${visibility}). Workflow “${check.workflowName || check.workflow}” is ${check.workflowState || 'available'}.`;
    }
    notify('GitHub connection test passed.', 'ok');
  } catch (error) {
    const message = describeError(error);
    if (result) result.textContent = message;
    notify(message, 'error');
  } finally {
    setButtonBusy(button, false);
  }
}

function bindSettingsForm() {
  for (const key of Object.keys(FIELD_IDS)) {
    $(FIELD_IDS[key])?.addEventListener('input', () => setFieldError(key, ''));
  }
  $('togglePatBtn')?.addEventListener('click', () => {
    const input = $('githubPatInput');
    if (!input) return;
    setPatVisibility(input.type === 'password');
  });
  $('settingsForm')?.addEventListener('submit', handleSaveSettings);
  $('testDriveBtn')?.addEventListener('click', () => {
    handleTestDrive().catch((error) => notify(describeError(error), 'error'));
  });
  $('githubTestBtn')?.addEventListener('click', () => {
    handleTestGithub().catch((error) => notify(describeError(error), 'error'));
  });
}

/* -------------------------------------------------------------------------- */
/* Backup export / import + Clear Local Data                                  */
/* -------------------------------------------------------------------------- */

function backupStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function handleExportSettings() {
  const includePat = Boolean($('exportIncludePat')?.checked);
  const settings = loadSettings();
  const presets = loadPresets();
  const note = $('backupNote');
  let backup;
  try {
    backup = createBackup(settings, presets, { includePat });
  } catch (error) {
    const message = describeError(error);
    if (note) note.textContent = message;
    notify(message, 'error');
    return;
  }

  try {
    const blob = new Blob([`${JSON.stringify(backup, null, 2)}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `social-drive-panel-backup-${backupStamp()}.json`;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  } catch (error) {
    const message = describeError(error);
    if (note) note.textContent = message;
    notify(message, 'error');
    return;
  }

  const patLine = backup.includesGithubPat
    ? 'The file contains your GitHub PAT in plain text — delete it after importing.'
    : 'The GitHub PAT is not included.';
  if (note) note.textContent = `Exported settings and ${presets.length} preset${presets.length === 1 ? '' : 's'}. ${patLine}`;
  notify('Backup exported.', 'ok');
}

async function handleImportFile(file) {
  if (!file) return;
  const note = $('backupNote');
  try {
    if (file.size > 1024 * 1024) throw new Error('That backup file is larger than 1 MB. Choose a Social Drive Panel JSON backup.');
    const text = await file.text();
    const result = importBackup(text);
    afterSettingsChanged({ reloadForm: true, reloadPresets: true });
    if ($('exportIncludePat')) $('exportIncludePat').checked = false;
    if (note) {
      note.textContent = `Imported settings and ${result.presets.length} preset${result.presets.length === 1 ? '' : 's'}${result.importedPat ? ' including the GitHub PAT' : '; the existing GitHub PAT was kept'}.`;
    }
    notify('Backup imported into this browser.', 'ok');
  } catch (error) {
    const message = describeError(error);
    if (note) note.textContent = message;
    notify(message, 'error');
  } finally {
    if ($('importSettingsInput')) $('importSettingsInput').value = '';
  }
}

async function handleClearLocalData() {
  const ok = await confirmAction({
    title: 'Clear all local data?',
    message: 'This removes settings, the GitHub PAT, saved presets, and cached queue data from this browser. It cannot be undone.',
    confirmLabel: 'Clear local data',
  });
  if (!ok) return;

  try {
    clearAllLocalData();
  } catch (error) {
    notify(describeError(error), 'error');
    return;
  }
  clearSession();
  state.reconnectBusy = false;
  populateSettingsForm(loadSettings());
  if ($('exportIncludePat')) $('exportIncludePat').checked = false;
  if ($('backupNote')) $('backupNote').textContent = '';
  if ($('settingsSavedNote')) $('settingsSavedNote').textContent = '';
  if ($('driveTestResult')) $('driveTestResult').textContent = '';
  if ($('githubTestResult')) $('githubTestResult').textContent = '';
  if ($('workflowOnly')) $('workflowOnly').value = 'all';
  if ($('workflowMaxVideos')) $('workflowMaxVideos').value = '3';
  if ($('workflowDryRun')) $('workflowDryRun').checked = true;

  afterSettingsChanged({ reloadPresets: true });
  notify('Local data cleared. The starter preset has been restored.', 'ok');
}

async function buildDiagnosticsSnapshot() {
  const settings = loadSettings();
  const presets = loadPresets();
  let swVersion = 'none';
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      swVersion = keys.find((k) => k.startsWith('social-drive-panel-shell-')) || 'none';
    }
  } catch {
    swVersion = 'unavailable';
  }
  const queueDiag = state.queue?.getDiagnostics?.() || {
    folderCounts: {},
    lastErrorCode: '',
    recentRuns: [],
  };
  return {
    app: 'social-drive-panel',
    exportedAt: new Date().toISOString(),
    swVersion,
    theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
    presetCount: presets.length,
    hasGithubPat: hasGithubPat(settings),
    driveConfigured: isGoogleConfigured(settings),
    driveConnected: Boolean(getAccessToken()),
    queue: queueDiag,
  };
}

async function handleCopyDiagnostics() {
  const note = $('backupNote');
  const snapshot = await buildDiagnosticsSnapshot();
  const payload = JSON.stringify(snapshot, null, 2);
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(payload);
    } else {
      const area = document.createElement('textarea');
      area.value = payload;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    if (note) note.textContent = 'Sanitized diagnostics copied (no tokens, Client IDs, PATs, or folder IDs).';
    notify('Diagnostics copied.', 'ok');
  } catch {
    if (note) note.textContent = 'Could not copy diagnostics to clipboard.';
    notify('Could not copy diagnostics.', 'error');
  }
}

function bindBackup() {
  $('exportSettingsBtn')?.addEventListener('click', handleExportSettings);
  $('importSettingsBtn')?.addEventListener('click', () => $('importSettingsInput')?.click());
  $('copyDiagnosticsBtn')?.addEventListener('click', () => {
    handleCopyDiagnostics().catch((error) => notify(describeError(error), 'error'));
  });
  $('importSettingsInput')?.addEventListener('change', () => {
    const file = $('importSettingsInput')?.files?.[0];
    handleImportFile(file).catch((error) => notify(describeError(error), 'error'));
  });
  $('exportIncludePat')?.addEventListener('change', () => {
    const note = $('backupNote');
    if (!note) return;
    if ($('exportIncludePat').checked) {
      note.textContent = hasGithubPat(loadSettings())
        ? 'The export will include your saved GitHub PAT in plain text. Keep the file private and delete it after importing.'
        : 'No GitHub PAT is saved yet, so the export will not contain one.';
    } else {
      note.textContent = '';
    }
  });
  $('clearLocalDataBtn')?.addEventListener('click', () => {
    handleClearLocalData().catch((error) => notify(describeError(error), 'error'));
  });
}

/* -------------------------------------------------------------------------- */
/* Home-screen install prompt + service worker                                */
/* -------------------------------------------------------------------------- */

function isStandalone() {
  return Boolean(window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true);
}

function bindInstall() {
  const button = $('installAppBtn');
  if (!button) return;
  if (isStandalone()) button.hidden = true;
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    state.installPrompt = event;
    if (!isStandalone()) button.hidden = false;
  });
  button.addEventListener('click', async () => {
    const prompt = state.installPrompt;
    if (!prompt) {
      button.hidden = true;
      return;
    }
    state.installPrompt = null;
    button.disabled = true;
    setButtonBusy(button, true);
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      notify(choice?.outcome === 'accepted' ? 'Install accepted. Follow the browser prompt to finish.' : 'Install was dismissed.', 'info');
    } catch (error) {
      notify(describeError(error), 'error');
    } finally {
      setButtonBusy(button, false);
      button.hidden = true;
    }
  });
  window.addEventListener('appinstalled', () => {
    state.installPrompt = null;
    button.hidden = true;
    notify('Social Drive Panel installed.', 'ok');
  });
}

let waitingWorker = null;
let reloadingForUpdate = false;

function showUpdateBanner(worker = null) {
  if (worker) waitingWorker = worker;
  const banner = $('updateBanner');
  if (banner) banner.hidden = false;
}

function hideUpdateBanner() {
  const banner = $('updateBanner');
  if (banner) banner.hidden = true;
}

function bindUpdateBanner() {
  $('updateDismissBtn')?.addEventListener('click', hideUpdateBanner);
  $('updateReloadBtn')?.addEventListener('click', () => {
    const button = $('updateReloadBtn');
    setButtonBusy(button, true);
    reloadingForUpdate = true;
    if (waitingWorker) {
      try {
        waitingWorker.postMessage({ type: 'SKIP_WAITING' });
      } catch {
        location.reload();
      }
      setTimeout(() => location.reload(), 1200);
    } else {
      location.reload();
    }
  });
}

function registerServiceWorker() {
  if (swRegistered || !('serviceWorker' in navigator)) return;
  swRegistered = true;
  const hadController = Boolean(navigator.serviceWorker.controller);

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloadingForUpdate) {
      location.reload();
      return;
    }
    if (hadController) showUpdateBanner(null);
  });

  navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' }).then((reg) => {
    if (reg.waiting && hadController) showUpdateBanner(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          showUpdateBanner(installing);
        }
      });
    });
    reg.update().catch(() => {});
  }).catch((error) => {
    console.warn('Service worker registration failed:', error);
  });
}

function scheduleServiceWorker() {
  if (document.readyState === 'complete') registerServiceWorker();
  else window.addEventListener('load', registerServiceWorker, { once: true });
}

function bindUploadGuard() {
  window.addEventListener('beforeunload', (event) => {
    if (!state.compose?.isUploading()) return;
    event.preventDefault();
    event.returnValue = '';
  });
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                       */
/* -------------------------------------------------------------------------- */

function boot() {
  bindThemeToggle();
  bindUpdateBanner();
  bindConfirmDialog();
  bindNavigation();
  bindSession();
  bindSettingsForm();
  bindBackup();
  bindInstall();
  bindUploadGuard();

  populateSettingsForm(loadSettings());
  updateSetupNudge();
  updateLocalDataSummary();

  state.compose = initCompose({
    notify,
    confirmAction,
    onNavigate: (view) => navigate(view),
    onUploaded: () => {
      state.queue?.refresh({ promptAuth: false, quiet: true }).catch(() => {});
    },
    onUploadStateChange: () => {},
  });
  state.queue = initQueue({
    notify,
    confirmAction,
    onNavigate: (view) => navigate(view),
  });

  navigate(parseViewFromHash(), { updateHash: true });
  scheduleServiceWorker();
  setTimeout(() => {
    ensureGisLoaded().catch(() => {});
  }, 500);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
