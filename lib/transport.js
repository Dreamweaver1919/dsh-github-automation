import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Allowed auth.mode values. */
export const AUTH_MODES = ['auto', 'token', 'gh', 'anonymous']

const REST_HEADERS = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'dsh-github-automation/0.1.0',
}

/**
 * Typed GitHub operation failure. A plain Error subclass carrying a stable
 * `code` so callers and results can branch without parsing the message. It
 * deliberately does not extend any Harness class: a profile-installed copy
 * would be a different module instance than the one the Harness pipeline
 * checks with `instanceof`.
 */
export class GitHubError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.name = 'GitHubError'
    this.code = code
  }
}

function queryString(query) {
  return Object.entries(query ?? {})
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => [key, String(value)])
}

function parseJson(text, cause) {
  try {
    return JSON.parse(text)
  } catch {
    throw new GitHubError('GitHub returned a response that is not valid JSON.', 'api-error', { cause })
  }
}

function isAbort(cause) {
  return cause?.name === 'AbortError'
}

/** One GitHub REST GET, optionally authenticated. */
async function restGet(baseUrl, pathname, query, token, signal) {
  const url = new URL(baseUrl + pathname)
  for (const [key, value] of queryString(query)) url.searchParams.set(key, value)
  let response
  try {
    response = await fetch(url, {
      headers: {
        ...REST_HEADERS,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal,
    })
  } catch (cause) {
    if (isAbort(cause)) throw cause
    throw new GitHubError(`GitHub request failed: ${cause?.message ?? cause}`, 'network', { cause })
  }
  if (response.status === 401) {
    throw new GitHubError(
      'GitHub rejected the request as unauthenticated (HTTP 401). Sign in with `gh auth login` or set the GITHUB_TOKEN environment variable.',
      'unauthenticated',
    )
  }
  if (response.status === 403) {
    const remaining = response.headers.get('x-ratelimit-remaining')
    const reset = response.headers.get('x-ratelimit-reset')
    if (remaining === '0') {
      const minutes = reset ? Math.max(1, Math.ceil((Number(reset) * 1000 - Date.now()) / 60000)) : null
      const when = minutes === null ? '' : `; resets in about ${minutes} minute${minutes === 1 ? '' : 's'}`
      throw new GitHubError(`GitHub API rate limit exceeded${when}. Sign in with \`gh auth login\` or set GITHUB_TOKEN for higher limits.`, 'rate-limit')
    }
  }
  if (response.status === 404) {
    throw new GitHubError('GitHub returned 404: the resource does not exist or is not visible to the current credentials. Check the spelling; for private repositories, sign in or set GITHUB_TOKEN.', 'not-found')
  }
  const text = await response.text()
  if (!response.ok) {
    let detail = ''
    try {
      detail = JSON.parse(text).message ?? ''
    } catch {}
    throw new GitHubError(`GitHub API error ${response.status}${detail ? `: ${detail}` : ''}.`, 'api-error')
  }
  return parseJson(text)
}

/** One GitHub API read through the host's `gh` CLI. */
async function ghGet(pathname, query, signal) {
  // Query parameters must ride in the URL: gh api switches to POST (and
  // GitHub then rejects the read) as soon as -f/-F fields are present.
  const params = queryString(query)
  const target = params.length > 0 ? `${pathname}?${new URLSearchParams(params).toString()}` : pathname
  const args = ['api', target]
  try {
    const { stdout } = await execFileAsync('gh', args, {
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      signal,
    })
    return parseJson(stdout)
  } catch (cause) {
    if (isAbort(cause)) throw cause
    if (cause?.code === 'ENOENT') {
      throw new GitHubError('The GitHub CLI (`gh`) is not installed. Install it or set the GITHUB_TOKEN environment variable.', 'no-gh-cli', { cause })
    }
    const stderr = String(cause?.stderr ?? '')
    if (/not logged into any GitHub hosts|run: gh auth login/i.test(stderr)) {
      throw new GitHubError('The GitHub CLI is not signed in. Run `gh auth login`, or set the GITHUB_TOKEN environment variable.', 'unauthenticated', { cause })
    }
    throw new GitHubError(`gh api failed${stderr.trim() ? `: ${stderr.trim()}` : ''}.`, 'api-error', { cause })
  }
}

/** Whether `gh` is installed and signed in. Checked per operation, never cached. */
async function ghAvailable(signal) {
  try {
    await execFileAsync('gh', ['auth', 'status'], { signal, encoding: 'utf8' })
    return true
  } catch {
    return false
  }
}

/**
 * Build the GitHub transport for one plugin activation. Credentials are
 * re-resolved on every call so a changed token or login reaches the next
 * operation without a restart.
 *
 * Auth resolution (auth.mode):
 * - token:      REST with GITHUB_TOKEN; fails when unset
 * - gh:         through the signed-in gh CLI; fails when unavailable
 * - anonymous:  unauthenticated REST (public data only)
 * - auto:       GITHUB_TOKEN, then gh CLI, then anonymous REST
 */
export function createTransport(config) {
  const baseUrl = (config.api.baseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const mode = config.auth.mode ?? 'auto'

  async function api(pathname, query = {}, signal) {
    const token = process.env.GITHUB_TOKEN
    if (mode === 'token' || (mode === 'auto' && token)) {
      if (!token) {
        throw new GitHubError('auth.mode is "token" but GITHUB_TOKEN is not set. Export GITHUB_TOKEN or change auth.mode.', 'unauthenticated')
      }
      return restGet(baseUrl, pathname, query, token, signal)
    }
    if (mode === 'gh' || mode === 'auto') {
      if (await ghAvailable(signal)) return ghGet(pathname, query, signal)
      if (mode === 'gh') {
        throw new GitHubError('auth.mode is "gh" but the GitHub CLI is not installed or not signed in. Run `gh auth login`.', 'unauthenticated')
      }
    }
    if (mode === 'anonymous' || mode === 'auto') {
      return restGet(baseUrl, pathname, query, undefined, signal)
    }
    throw new GitHubError(`Unknown auth.mode ${JSON.stringify(mode)}.`, 'api-error')
  }

  return { api, baseUrl }
}
