/**
 * Optional GitHub Actions helpers for Social Drive Panel.
 *
 * The fine-grained PAT lives only in this browser's localStorage (through
 * js/storage.js). It is sent only to api.github.com and is never logged.
 *
 * Workflow inputs are sent as strings because GitHub Actions `workflow_dispatch`
 * boolean inputs are transmitted as "true"/"false" strings through the REST API.
 */

import { loadSettings, saveSettings, isValidRepo, isValidWorkflowFile, DEFAULT_SETTINGS } from './storage.js';

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_API_VERSION = '2022-11-28';
export const RUNS_LIMIT = 5;
export const ALLOWED_ONLY = Object.freeze(['all', 'youtube', 'instagram']);

const REQUEST_TIMEOUT_MS = 20000;

export class GitHubError extends Error {
  constructor(message, { status = 0, code = 'github_error', details = null } = {}) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/* -------------------------------------------------------------------------- */
/* PAT + settings helpers                                                     */
/* -------------------------------------------------------------------------- */

/** True when the settings contain a non-empty PAT (not validated against GitHub). */
export function hasGithubPat(settings = undefined) {
  const s = settings || loadSettings();
  return typeof s.githubPat === 'string' && s.githubPat.trim().length > 0;
}

/**
 * Persist the optional PAT in localStorage via settings. An empty string removes it.
 * Never call this with a value from an untrusted source.
 */
export function saveGithubPat(pat) {
  return saveSettings({ githubPat: String(pat ?? '').trim() });
}

/** Remove the stored PAT without touching other settings. */
export function clearGithubPat() {
  return saveSettings({ githubPat: '' });
}

export function maskPat(pat) {
  const value = String(pat ?? '').trim();
  if (!value) return '';
  if (value.length <= 10) return '•'.repeat(value.length);
  return `${value.slice(0, 7)}…${value.slice(-4)}`;
}

function resolveContext({ settings, pat } = {}) {
  const stored = settings || loadSettings();
  const repo = String(stored.githubRepo || DEFAULT_SETTINGS.githubRepo).trim();
  const workflow = String(stored.workflowFile || DEFAULT_SETTINGS.workflowFile).trim();
  const ref = String(stored.githubBranch || DEFAULT_SETTINGS.githubBranch).trim();
  const token = String(pat ?? stored.githubPat ?? '').trim();

  if (!isValidRepo(repo)) {
    throw new GitHubError('Set a valid GitHub repository in Settings using the owner/repo format.', { code: 'invalid_repo' });
  }
  if (!isValidWorkflowFile(workflow)) {
    throw new GitHubError('Set a valid workflow filename in Settings (for example publish.yml).', { code: 'invalid_workflow' });
  }
  if (!token) {
    throw new GitHubError('Add a fine-grained GitHub PAT in Settings to run the workflow or load its runs.', { status: 401, code: 'missing_pat' });
  }
  const [owner, name] = repo.split('/');
  return { owner, name, repo, workflow, ref, token };
}

function repoApiPath(owner, name) {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function workflowApiPath(owner, name, workflow) {
  return `${repoApiPath(owner, name)}/actions/workflows/${encodeURIComponent(workflow)}`;
}

/** Browser link to the workflow's Actions page for the configured repo. */
export function getWorkflowUrl(settings = undefined) {
  const stored = settings || loadSettings();
  const repo = isValidRepo(stored.githubRepo) ? stored.githubRepo : DEFAULT_SETTINGS.githubRepo;
  const workflow = isValidWorkflowFile(stored.workflowFile) ? stored.workflowFile : DEFAULT_SETTINGS.workflowFile;
  const [owner, name] = repo.split('/');
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/workflows/${encodeURIComponent(workflow)}`;
}

/** Browser link to a single Actions run. */
export function runHtmlUrl(repo, runId) {
  const [owner, name] = String(repo || DEFAULT_SETTINGS.githubRepo).split('/');
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs/${encodeURIComponent(runId)}`;
}

/* -------------------------------------------------------------------------- */
/* Request plumbing                                                           */
/* -------------------------------------------------------------------------- */

function friendlyGithubError(status, payload, headers) {
  const apiMessage = String(payload?.message || '').trim();
  const remaining = headers?.get?.('x-ratelimit-remaining');
  if (status === 401) {
    return new GitHubError('GitHub rejected the PAT. Check that it is copied in full and has not expired, then save it again.', { status, code: 'bad_credentials', details: payload });
  }
  if (status === 403 || status === 429) {
    if (remaining === '0') {
      const reset = Number(headers.get('x-ratelimit-reset'));
      const when = Number.isFinite(reset) && reset > 0 ? ` Try again after ${new Date(reset * 1000).toLocaleTimeString()}.` : ' Try again shortly.';
      return new GitHubError(`GitHub API rate limit reached.${when}`, { status, code: 'rate_limited', details: payload });
    }
    return new GitHubError('GitHub refused the request. Confirm the PAT has Actions: Read and write on this repository and that it is allowed to access it.', { status, code: 'forbidden', details: payload });
  }
  if (status === 404) {
    return new GitHubError('GitHub could not find that repository or workflow. Check the repo, workflow filename, branch, and PAT repository access.', { status, code: 'not_found', details: payload });
  }
  if (status === 422) {
    return new GitHubError(`GitHub rejected the workflow inputs${apiMessage ? `: ${apiMessage}` : '.'}`, { status, code: 'unprocessable', details: payload });
  }
  return new GitHubError(apiMessage ? `GitHub request failed: ${apiMessage}` : `GitHub request failed (HTTP ${status}).`, { status, code: 'github_error', details: payload });
}

async function githubRequest(path, { method = 'GET', body, pat, signal, settings } = {}) {
  const token = String(pat ?? settings?.githubPat ?? '').trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    let response;
    try {
      response = await fetch(`${GITHUB_API}${path}`, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch (error) {
      if (signal?.aborted) throw new GitHubError('Request cancelled.', { code: 'cancelled', details: error });
      if (error?.name === 'AbortError') throw new GitHubError('GitHub did not respond in time. Check your connection and try again.', { code: 'timeout', details: error });
      throw new GitHubError('Could not reach GitHub. Check your connection and try again.', { code: 'network_error', details: error });
    }

    if (response.status === 204) return null;
    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { message: text.slice(0, 300) };
      }
    }
    if (!response.ok) throw friendlyGithubError(response.status, payload, response.headers);
    return payload;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/* -------------------------------------------------------------------------- */
/* Workflow dispatch                                                          */
/* -------------------------------------------------------------------------- */

/** Build the string inputs expected by publish.yml's workflow_dispatch trigger. */
export function buildDispatchInputs({ dryRun = true, maxVideos = 3, only = 'all' } = {}) {
  const onlyValue = ALLOWED_ONLY.includes(String(only)) ? String(only) : 'all';
  const parsedMax = Number.parseInt(String(maxVideos), 10);
  const max = Number.isFinite(parsedMax) && parsedMax > 0 ? Math.min(parsedMax, 50) : 3;
  return {
    dry_run: dryRun ? 'true' : 'false',
    max_videos: String(max),
    only: onlyValue,
  };
}

/**
 * POST /repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches
 * Returns a small summary; there is no run ID in the 204 response.
 */
export async function dispatchWorkflow({
  dryRun = true,
  maxVideos = 3,
  only = 'all',
  settings = undefined,
  pat = undefined,
  signal = undefined,
} = {}) {
  const ctx = resolveContext({ settings, pat });
  const inputs = buildDispatchInputs({ dryRun, maxVideos, only });
  await githubRequest(workflowApiPath(ctx.owner, ctx.name, ctx.workflow) + '/dispatches', {
    method: 'POST',
    pat: ctx.token,
    signal,
    body: { ref: ctx.ref, inputs },
  });
  return {
    dispatched: true,
    repo: ctx.repo,
    workflow: ctx.workflow,
    ref: ctx.ref,
    inputs,
    workflowUrl: getWorkflowUrl({ githubRepo: ctx.repo, workflowFile: ctx.workflow }),
  };
}

/* -------------------------------------------------------------------------- */
/* Recent runs                                                                */
/* -------------------------------------------------------------------------- */

function normalizeRun(run, repo) {
  const id = run?.id ?? null;
  const htmlUrl = typeof run?.html_url === 'string' && run.html_url.startsWith('https://github.com/')
    ? run.html_url
    : id
      ? runHtmlUrl(repo, id)
      : '';
  return {
    id,
    runNumber: run?.run_number ?? null,
    displayTitle: String(run?.display_title || run?.name || 'Workflow run'),
    event: String(run?.event || ''),
    status: String(run?.status || 'unknown'),
    conclusion: run?.conclusion ? String(run.conclusion) : null,
    createdAt: run?.created_at || '',
    updatedAt: run?.updated_at || run?.created_at || '',
    htmlUrl,
    actor: run?.actor?.login ? String(run.actor.login) : '',
    headBranch: run?.head_branch ? String(run.head_branch) : '',
  };
}

/**
 * GET /repos/{owner}/{repo}/actions/workflows/{workflow}/runs?per_page=5
 * Returns up to the five most recent runs, newest first.
 */
export async function listWorkflowRuns({ settings = undefined, pat = undefined, perPage = RUNS_LIMIT, signal = undefined } = {}) {
  const ctx = resolveContext({ settings, pat });
  const count = Math.min(Math.max(Number(perPage) || RUNS_LIMIT, 1), RUNS_LIMIT);
  const query = new URLSearchParams({ per_page: String(count) });
  const data = await githubRequest(`${workflowApiPath(ctx.owner, ctx.name, ctx.workflow)}/runs?${query.toString()}`, {
    pat: ctx.token,
    signal,
  });
  const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs.slice(0, count) : [];
  return runs.map((run) => normalizeRun(run, ctx.repo));
}

/* -------------------------------------------------------------------------- */
/* Connection test                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Check that the PAT can see the repository and workflow.
 * Requires Actions: Read and write plus the automatic Metadata: Read-only.
 */
export async function testGitHubConnection({ settings = undefined, pat = undefined, signal = undefined } = {}) {
  const ctx = resolveContext({ settings, pat });
  const repo = await githubRequest(repoApiPath(ctx.owner, ctx.name), { pat: ctx.token, signal });
  const workflow = await githubRequest(workflowApiPath(ctx.owner, ctx.name, ctx.workflow), { pat: ctx.token, signal });
  return {
    ok: true,
    repo: ctx.repo,
    workflow: ctx.workflow,
    ref: ctx.ref,
    repository: {
      fullName: String(repo?.full_name || ctx.repo),
      private: Boolean(repo?.private),
      defaultBranch: String(repo?.default_branch || ''),
      htmlUrl: typeof repo?.html_url === 'string' ? repo.html_url : `https://github.com/${ctx.repo}`,
    },
    workflowName: String(workflow?.name || ctx.workflow),
    workflowState: String(workflow?.state || ''),
    workflowUrl: getWorkflowUrl({ githubRepo: ctx.repo, workflowFile: ctx.workflow }),
  };
}
