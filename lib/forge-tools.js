import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import { GitHubError } from './transport.js'

const PR_TIMEOUT_MS = 60_000
const DIFF_TIMEOUT_MS = 120_000

/** Cap on the inline patch returned by github_pr_diff. */
const PATCH_MAX_CHARS = 200_000

/** Next-step hints appended to stable forge failure codes. */
const FORGE_FAILURE_HINTS = {
  unauthenticated: 'Sign in on the host with `gh auth login --hostname github.com`.',
  stale: 'Re-read the PR state and retry.',
  'too-large': 'The answer is too large; use a local checkout or file-level reads instead.',
  unknown: 'The outcome is unknown — the write may have succeeded; read the PR state before retrying.',
}

/** ForgeFailure / ForgeActionFailure / failed ForgeReviewResult → GitHubError with a stable code and a next-step hint. */
function forgeFailure(failure, what) {
  const hint = FORGE_FAILURE_HINTS[failure.code] ?? ''
  return new GitHubError(
    `GitHub ${what} failed: ${failure.code}${failure.message ? `: ${failure.message}` : ''}.${hint ? ` ${hint}` : ''}`,
    `forge-${failure.code}`,
  )
}

function isForgeFailure(value) {
  return value !== null && typeof value === 'object' && typeof value.code === 'string' && 'ref' in value === false
}

/**
 * Resolve the change request reference for a PR web URL, falling back to
 * parsing `https://<host>/<owner>/<repo>/pull/<number>` when no provider
 * serves the URL.
 */
function resolveRef(forge, url) {
  const served = forge.changeRequestFromUrl(url)
  if (served) return served
  const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url)
  if (!match || match[1] !== 'github.com') {
    throw new GitHubError(
      `No forge provider serves "${url}". Configure the host in @deepseek-ai/dsh-experimental-forge-github (hosts), or check the URL.`,
      'forge-not-found',
    )
  }
  return { repository: { forge: 'github', host: match[1], owner: match[2], name: match[3] }, number: Number(match[4]) }
}

/** One complete snapshot (headSha included) through forge.fetchChecks. */
async function snapshotOf(forge, ref, signal) {
  const result = await forge.fetchChecks(ref, signal)
  if (isForgeFailure(result)) throw forgeFailure(result, 'pull request read')
  return result
}

/**
 * Build the four pull-request tools over the official `ctx.forge` registry.
 * The plugin entry registers them only while a forge service is mounted, so
 * mounting `@deepseek-ai/dsh-experimental-forge` + a GitHub provider in the
 * same patch activates them without any coupling at plugin activation time.
 */
export function createForgeTools(ctx) {
  function forgeOf(exec) {
    const forge = ctx.get('forge')
    if (forge === undefined) {
      throw new GitHubError('The official forge registry is not mounted in this profile; the github_pr_* tools are unavailable. Mount @deepseek-ai/dsh-experimental-forge with a provider.', 'forge-not-mounted')
    }
    return forge
  }

  const checks = defineTool({
    name: 'github_pr_checks',
    description: 'Read one pull request through the official forge registry: state, checks, review decision, merge readiness, merge methods, and unresolved review threads. The URL is the pull request web URL.',
    parameters: {
      url: { type: 'string', required: true, description: 'Pull request web URL, e.g. "https://github.com/octocat/Hello-World/pull/123".' },
    },
    timeoutMs: PR_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          number: { type: 'integer', required: true },
          title: { type: 'string', required: true },
          state: { type: 'string', required: true },
          draft: { type: 'boolean', required: true },
          headBranch: { type: 'string', required: true },
          headSha: { type: 'string', required: true },
          baseBranch: { type: 'string', required: true },
          additions: { type: 'integer', required: true },
          deletions: { type: 'integer', required: true },
          mergeReady: { type: 'boolean', required: true },
          mergeMethods: { type: 'array', required: true, items: { type: 'string' } },
          reviewDecision: { type: 'string', required: true },
          unresolvedThreads: { type: 'integer', required: true },
          threadsTruncated: { type: 'boolean', required: true },
          checksRollup: { type: 'string', required: true },
          checksTruncated: { type: 'boolean', required: true },
          checks: { type: 'array', required: true, items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', required: true },
              state: { type: 'string', required: true },
              url: { type: 'string', required: true },
            },
          } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          `PR #${value.number} ${value.title} (${value.state}${value.draft ? ', draft' : ''})`,
          `  ${value.headBranch} → ${value.baseBranch}  +${value.additions} -${value.deletions}`,
          `  merge ready: ${value.mergeReady} (${value.mergeMethods.join(', ') || 'none'}) · review: ${value.reviewDecision} · unresolved threads: ${value.unresolvedThreads}${value.threadsTruncated ? ' (partial)' : ''} · checks: ${value.checksRollup}${value.checksTruncated ? ' (partial)' : ''}`,
          ...value.checks.map(check => `  - ${check.name}: ${check.state}`),
          `  ${value.url}`,
        ].join('\n'),
      }],
    },
    async execute(args, exec) {
      const forge = forgeOf(exec)
      const ref = resolveRef(forge, args.url)
      const snapshot = await snapshotOf(forge, ref, exec.signal)
      return {
        url: snapshot.url ?? args.url,
        number: snapshot.ref.number,
        title: snapshot.title,
        state: snapshot.state,
        draft: snapshot.draft,
        headBranch: snapshot.headBranch,
        headSha: snapshot.headSha,
        baseBranch: snapshot.baseBranch,
        additions: snapshot.additions,
        deletions: snapshot.deletions,
        mergeReady: snapshot.mergeReady,
        mergeMethods: [...snapshot.mergeMethods],
        reviewDecision: snapshot.reviewDecision,
        unresolvedThreads: snapshot.unresolvedThreads,
        threadsTruncated: snapshot.threadsTruncated === true,
        checksRollup: snapshot.checksRollup,
        checksTruncated: snapshot.checksTruncated === true,
        checks: (snapshot.checks ?? []).map(check => ({
          name: check.name,
          state: check.state,
          url: check.url ?? '',
        })),
      }
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: PR checks for ${args.url}`, kind: 'fetch', rawInput: args.url }),
  })

  const diff = defineTool({
    name: 'github_pr_diff',
    description: 'Read the unified diff of one pull request at its current head through the official forge registry. Returns a bounded patch with truncation flags.',
    parameters: {
      url: { type: 'string', required: true, description: 'Pull request web URL, e.g. "https://github.com/octocat/Hello-World/pull/123".' },
    },
    timeoutMs: DIFF_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          number: { type: 'integer', required: true },
          headSha: { type: 'string', required: true },
          patch: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Diff of PR #${value.number} at ${value.headSha}${value.truncated ? ` (truncated to ${PATCH_MAX_CHARS} chars)` : ''}:\n${value.patch}` }],
    },
    async execute(args, exec) {
      const forge = forgeOf(exec)
      const ref = resolveRef(forge, args.url)
      const snapshot = await snapshotOf(forge, ref, exec.signal)
      const result = await forge.diff(ref, snapshot.headSha, exec.signal)
      if (isForgeFailure(result)) throw forgeFailure(result, 'pull request diff')
      const truncated = result.length > PATCH_MAX_CHARS
      let patch = truncated ? result.slice(0, PATCH_MAX_CHARS) : result
      if (truncated) {
        const newline = patch.lastIndexOf('\n')
        patch = (newline > 0 ? patch.slice(0, newline) : patch) + '\n… [diff truncated]'
      }
      return {
        url: snapshot.url ?? args.url,
        number: ref.number,
        headSha: snapshot.headSha,
        patch,
        truncated,
      }
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: PR diff for ${args.url}`, kind: 'fetch', rawInput: args.url }),
  })

  const review = defineTool({
    name: 'github_pr_review',
    description: 'Read the review threads of one pull request through the official forge registry (read action; thread replies and resolution are not supported), or publish a top-level review (approve, request-changes, or comment; the body is the top-level review text, inline comments are not supported). GitHub rejects approving your own pull request. Publishing requires user confirmation, and a push between the state check and the write can land the review on a newer head.',
    parameters: {
      url: { type: 'string', required: true, description: 'Pull request web URL, e.g. "https://github.com/octocat/Hello-World/pull/123".' },
      action: { type: 'string', enum: ['read', 'approve', 'request-changes', 'comment'], description: 'What to do. Defaults to read.' },
      body: { type: 'string', description: 'Review body for approve, request-changes, and comment actions; required for comment and request-changes.' },
    },
    timeoutMs: PR_TIMEOUT_MS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          number: { type: 'integer', required: true },
          headSha: { type: 'string', required: true },
          action: { type: 'string', required: true },
          threads: { type: 'array', required: true, items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              resolved: { type: 'boolean', required: true },
              comments: { type: 'array', required: true, items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  author: { type: 'string', required: true },
                  body: { type: 'string', required: true },
                  createdAt: { type: 'string', required: true },
                  pending: { type: 'boolean', required: true },
                },
              } },
            },
          } },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => {
        if (value.action !== 'read') {
          return [{ type: 'text', text: `Review ${value.action} published on PR #${value.number}\n  ${value.url}` }]
        }
        const lines = [`Review threads of PR #${value.number} at ${value.headSha}${value.truncated ? ' (truncated)' : ''}:`]
        for (const thread of value.threads) {
          lines.push(`- ${thread.path}${thread.resolved ? ' [resolved]' : ''}`)
          for (const comment of thread.comments) lines.push(`  ${comment.author}${comment.pending ? ' (pending)' : ''}: ${comment.body}`)
        }
        lines.push(`  ${value.url}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const forge = forgeOf(exec)
      const ref = resolveRef(forge, args.url)
      const snapshot = await snapshotOf(forge, ref, exec.signal)
      if (args.action === 'read' || args.action === undefined) {
        const data = await forge.readReview(ref, snapshot.headSha, exec.signal)
        if (isForgeFailure(data)) throw forgeFailure(data, 'review read')
        return {
          url: snapshot.url ?? args.url,
          number: ref.number,
          headSha: snapshot.headSha,
          action: 'read',
          threads: (data.threads ?? []).map(thread => ({
            path: thread.path,
            resolved: thread.resolved,
            comments: (thread.comments ?? []).map(comment => ({
              author: comment.author?.login ?? '',
              body: comment.body ?? '',
              createdAt: comment.createdAt ?? '',
              pending: comment.pending === true,
            })),
          })),
          truncated: data.truncated === true,
        }
      }
      const event = args.action
      if ((event === 'comment' || event === 'request-changes') && !args.body?.trim()) {
        throw new ToolArgsError([`body is required for the ${event} review action`])
      }
      const result = await forge.submitReview(ref, {
        headSha: snapshot.headSha,
        kind: 'review',
        event,
        body: args.body ?? '',
        comments: [],
      }, exec.signal)
      if (!result.ok) throw forgeFailure(result, 'review publish')
      return {
        url: result.url ?? snapshot.url ?? args.url,
        number: ref.number,
        headSha: snapshot.headSha,
        action: event,
        threads: [],
        truncated: false,
      }
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: PR review ${args.action ?? 'read'} ${args.url}`, kind: args.action === 'read' || args.action === undefined ? 'fetch' : 'execute', rawInput: args.url }),
  })

  const merge = defineTool({
    name: 'github_pr_merge',
    description: 'Merge one pull request on GitHub through the official forge registry, while its head is still the commit read just before merging. mergeReady only checks mergeability (open, not draft, mergeable, and write access) — it does NOT require CI green or approved reviews; check github_pr_checks first. Requires user confirmation.',
    parameters: {
      url: { type: 'string', required: true, description: 'Pull request web URL, e.g. "https://github.com/octocat/Hello-World/pull/123".' },
      method: { type: 'string', enum: ['merge', 'squash', 'rebase'], description: 'Merge method. Omit to use the first method GitHub offers the signed-in user (their default, else the repository default); falls back to merge.' },
    },
    timeoutMs: PR_TIMEOUT_MS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          number: { type: 'integer', required: true },
          method: { type: 'string', required: true },
          merged: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `PR #${value.number} merged (${value.method})\n  ${value.url}` }],
    },
    async execute(args, exec) {
      const forge = forgeOf(exec)
      const ref = resolveRef(forge, args.url)
      const snapshot = await snapshotOf(forge, ref, exec.signal)
      if (!snapshot.mergeReady) {
        throw new GitHubError(
          `PR #${ref.number} is not merge-ready: mergeability ${snapshot.mergeability}, review ${snapshot.reviewDecision}, unresolved threads ${snapshot.unresolvedThreads}, checks ${snapshot.checksRollup}.`,
          'forge-not-merge-ready',
        )
      }
      const method = args.method ?? snapshot.mergeMethods[0] ?? 'merge'
      const failure = await forge.merge(ref, { method, headSha: snapshot.headSha }, exec.signal)
      if (failure !== undefined) throw forgeFailure(failure, 'pull request merge')
      return { url: snapshot.url ?? args.url, number: ref.number, method, merged: true }
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: merge PR ${args.url}`, kind: 'execute', rawInput: args.url }),
  })

  return [checks, diff, review, merge]
}
