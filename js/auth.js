/**
 * Google Identity Services token model for Google Drive.
 *
 * Security notes:
 *   - The access token lives in this module's memory only. It is never written
 *     to localStorage, sessionStorage, cookies, IndexedDB, or the service worker.
 *   - Tokens expire after roughly one hour. This module never opens a popup on a
 *     timer or on page load: a fresh token is only requested from a user click
 *     (the "Reconnect Google" button or any action that explicitly calls
 *     connectGoogle from a click handler).
 *   - Only the Drive scope is requested, which is required to see the existing
 *     SocialAutoPost/ subfolders.
 */

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
export const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
export const GIS_SCRIPT_ID = 'google-gis-client';

/** Refresh warnings start when less than this much time remains. */
export const EXPIRY_WARNING_MS = 5 * 60 * 1000;
/** Treat the token as unusable slightly before Google's stated expiry. */
export const EXPIRY_SKEW_MS = 60 * 1000;

const GIS_LOAD_TIMEOUT_MS = 15000;
const TICK_MS = 15000;

let token = null;
let expiresAt = 0;
let hadSession = false;
let tokenClient = null;
let tokenClientId = '';
let pending = null; // { resolve, reject }
let gisLoadPromise = null;
let ticker = null;
let lastEmittedStatus = '';

const listeners = new Set();

export class AuthError extends Error {
  constructor(message, code = 'auth_error') {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

function now() {
  return Date.now();
}

function getGis() {
  try {
    const gis = globalThis.google?.accounts?.oauth2;
    return gis && typeof gis.initTokenClient === 'function' ? gis : null;
  } catch {
    return null;
  }
}

/** Load the GIS client script once. Safe to call at startup without requesting a token. */
export function ensureGisLoaded() {
  if (getGis()) return Promise.resolve(getGis());
  if (gisLoadPromise) return gisLoadPromise;

  gisLoadPromise = new Promise((resolve, reject) => {
    const doc = globalThis.document;
    if (!doc?.head) {
      gisLoadPromise = null;
      reject(new AuthError('Google Identity Services can only load in a browser page.', 'no_document'));
      return;
    }

    let script = doc.getElementById(GIS_SCRIPT_ID);
    if (!script) {
      const existing = Array.from(doc.scripts || []).find((s) => s.src === GIS_SCRIPT_URL);
      script = existing || doc.createElement('script');
      if (!existing) {
        script.id = GIS_SCRIPT_ID;
        script.src = GIS_SCRIPT_URL;
        script.async = true;
        script.defer = true;
        doc.head.appendChild(script);
      }
    }

    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      script.removeEventListener('load', onLoad);
      script.removeEventListener('error', onError);
      fn(value);
    };
    const onLoad = () => {
      const gis = getGis();
      if (gis) finish(resolve, gis);
      else finish(reject, new AuthError('Google sign-in loaded, but the token client is unavailable. Reload the page and try again.', 'gis_unavailable'));
    };
    const onError = () => {
      gisLoadPromise = null;
      finish(reject, new AuthError('Could not load Google Identity Services. Check your connection or content blocker, then try again.', 'gis_load_failed'));
    };
    const timer = setTimeout(() => {
      gisLoadPromise = null;
      finish(reject, new AuthError('Google Identity Services took too long to load. Check your connection and try again.', 'gis_load_timeout'));
    }, GIS_LOAD_TIMEOUT_MS);

    script.addEventListener('load', onLoad);
    script.addEventListener('error', onError);

    // It may have finished loading between the getGis() check and listener setup.
    if (getGis()) onLoad();
  });

  return gisLoadPromise;
}

function notify(force = false) {
  const state = getSessionState();
  if (!force && state.status === lastEmittedStatus) return;
  lastEmittedStatus = state.status;
  for (const listener of Array.from(listeners)) {
    try {
      listener(state);
    } catch {
      // A UI listener must never break the auth state machine.
    }
  }
}

function ensureTicker() {
  if (ticker !== null) return;
  ticker = setInterval(() => {
    const state = getSessionState();
    if (token && state.status === 'expired') {
      // Expired on schedule: drop the stale token and tell the UI to ask for a reconnect.
      token = null;
      expiresAt = 0;
      hadSession = true;
      notify(true);
      return;
    }
    notify(false);
  }, TICK_MS);
  if (typeof ticker?.unref === 'function') ticker.unref();
}

function stopTickerIfIdle() {
  if (listeners.size === 0 && ticker !== null) {
    clearInterval(ticker);
    ticker = null;
  }
}

/** Current session snapshot. Never includes the token itself. */
export function getSessionState() {
  const current = now();
  let status = 'disconnected';
  let secondsRemaining = 0;
  if (token) {
    const msLeft = expiresAt - current;
    if (msLeft <= EXPIRY_SKEW_MS) {
      status = 'expired';
      secondsRemaining = 0;
    } else {
      secondsRemaining = Math.floor(msLeft / 1000);
      status = msLeft <= EXPIRY_WARNING_MS ? 'expiring' : 'active';
    }
  } else if (hadSession) {
    status = 'expired';
  }
  return {
    status,
    expiresAt: status === 'active' || status === 'expiring' ? expiresAt : 0,
    secondsRemaining,
  };
}

/** Subscribe to session changes (immediate call + status changes, plus a 15s heartbeat for countdowns). */
export function subscribeSession(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  ensureTicker();
  try {
    listener(getSessionState());
  } catch {
    // Ignore listener failures.
  }
  return () => {
    listeners.delete(listener);
    stopTickerIfIdle();
  };
}

/** Usable access token for API calls, or null when the user must reconnect. */
export function getAccessToken() {
  if (!token) return null;
  if (expiresAt - now() <= EXPIRY_SKEW_MS) return null;
  return token;
}

/** Clear a token that Google rejected with 401. Keeps "expired" status visible. */
export function markTokenExpired() {
  token = null;
  expiresAt = 0;
  hadSession = true;
  notify(true);
}

/** Forget the in-memory token and session history (used by Clear Local Data). */
export function clearSession() {
  token = null;
  expiresAt = 0;
  hadSession = false;
  pending = null;
  notify(true);
}

function describeTokenError(response) {
  const code = String(response?.error || 'unknown_error');
  const detail = String(response?.error_description || '').trim();
  const map = {
    access_denied: 'Google sign-in was cancelled or Drive access was denied.',
    popup_closed: 'The Google sign-in window was closed before access was granted.',
    popup_failed_to_open: 'The Google sign-in popup was blocked. Allow popups for this page and tap Reconnect Google again.',
    invalid_client: 'Google rejected this Client ID. Check the Web OAuth Client ID in Settings and its authorized JavaScript origins.',
    invalid_grant: 'Google rejected the sign-in request. Check that this Web OAuth Client ID belongs to the project used to authorize this app.',
    invalid_request: 'Google rejected the sign-in request. Confirm the Client ID is a Web application OAuth client.',
    origin_mismatch: 'This site origin is not authorized for that Client ID. Add https://22shaban.github.io to the OAuth client in Google Cloud.',
    redirect_uri_mismatch: 'Google rejected the authorized origin. Add https://22shaban.github.io to the Web OAuth client in Google Cloud.',
    unregistered_origin: 'This site origin is not registered for that Client ID. Add https://22shaban.github.io to the Web OAuth client.',
    server_error: 'Google sign-in hit a server error. Wait a moment and tap Reconnect Google again.',
    temporarily_unavailable: 'Google sign-in is temporarily unavailable. Try again in a moment.',
  };
  if (map[code]) return map[code];
  return detail ? `Google sign-in failed (${code}): ${detail}` : `Google sign-in failed (${code}).`;
}

function buildTokenClient(gis, clientId) {
  return gis.initTokenClient({
    client_id: clientId,
    scope: DRIVE_SCOPE,
    include_granted_scopes: true,
    callback: handleTokenResponse,
    error_callback: handleGisError,
  });
}

function handleTokenResponse(response) {
  const request = pending;
  pending = null;

  if (!response || response.error) {
    const error = new AuthError(describeTokenError(response), String(response?.error || 'token_error'));
    if (request) request.reject(error);
    return;
  }

  const accessToken = typeof response.access_token === 'string' ? response.access_token : '';
  if (!accessToken) {
    const error = new AuthError('Google did not return an access token. Tap Reconnect Google and try again.', 'missing_token');
    if (request) request.reject(error);
    return;
  }

  const seconds = Number(response.expires_in);
  const lifetimeMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 3600 * 1000;
  token = accessToken;
  expiresAt = now() + lifetimeMs;
  hadSession = true;
  notify(true);

  if (request) {
    request.resolve({
      expiresAt,
      secondsRemaining: Math.max(0, Math.floor((expiresAt - now()) / 1000)),
      scope: String(response.scope || DRIVE_SCOPE),
    });
  }
}

function handleGisError(err) {
  const request = pending;
  pending = null;
  const type = String(err?.type || 'unknown');
  const map = {
    popup_failed_to_open: 'The Google sign-in popup was blocked. Allow popups for this page and tap Reconnect Google again.',
    popup_closed: 'The Google sign-in window was closed before access was granted.',
  };
  const error = new AuthError(map[type] || 'Google sign-in could not be completed. Tap Reconnect Google and try again.', type);
  if (request) request.reject(error);
}

/**
 * Request a Drive access token. Call this synchronously from a click handler.
 *
 * @param {string} clientId - Google Web OAuth Client ID from Settings.
 * @param {{ prompt?: '' | 'select_account' | 'consent' | 'none' }} [options]
 * @returns {Promise<{expiresAt:number, secondsRemaining:number, scope:string}>}
 */
export function connectGoogle(clientId, options = {}) {
  const cleanId = String(clientId || '').trim();
  if (!cleanId) {
    return Promise.reject(new AuthError('Add your Google Web OAuth Client ID in Settings first.', 'missing_client_id'));
  }
  if (pending) {
    return Promise.reject(new AuthError('A Google sign-in window is already open. Finish it or close it, then try again.', 'popup_pending'));
  }

  const gis = getGis();
  if (!gis) {
    // The script tag in index.html normally has this loaded already. If not,
    // wait for it (the browser may still allow the popup if activation survives).
    return ensureGisLoaded().then(() => connectGoogle(cleanId, options));
  }

  const prompt = typeof options.prompt === 'string' ? options.prompt : '';

  return new Promise((resolve, reject) => {
    pending = { resolve, reject };

    try {
      if (!tokenClient || tokenClientId !== cleanId) {
        tokenClient = buildTokenClient(gis, cleanId);
        tokenClientId = cleanId;
      }
      tokenClient.requestAccessToken(prompt ? { prompt } : {});
    } catch (error) {
      pending = null;
      reject(
        new AuthError(
          error instanceof Error && error.message
            ? `Google sign-in could not start: ${error.message}`
            : 'Google sign-in could not start. Check the Client ID in Settings and tap Reconnect Google again.',
          'token_client_error',
        ),
      );
    }
  });
}

/** Drop a cached token client (for example after the Client ID changes). */
export function resetTokenClient() {
  tokenClient = null;
  tokenClientId = '';
}
