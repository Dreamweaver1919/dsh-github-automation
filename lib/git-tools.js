import { existsSync } from 'node:fs'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import { GitError, checkoutNewBranch, cloneRepo, currentBranch, deleteBranch, isGitRepo, mergeAbort, mergeBranch, notARepoError, pushBranch, resetBranch, revertCommit } from './git.js'

const CLONE_TIMEOUT_MS = 300_000
const GIT_TIMEOUT_MS = 120_000

/** Reject directory names that would escape the workspace clone target. */
function validateDirectoryName(directory) {
  if (directory === '' || directory.includes('/') || directory.includes('..') || directory === '.') {
    throw new ToolArgsError(['directory must be a plain single-segment name'])
  }
}

/**
 * Build the git clone URL for a repository from the configured API base URL
 * (the web host is the API host without the `api.` prefix, e.g. GitHub.com).
 */
export function cloneUrl(baseUrl, owner, repo) {
  const host = new URL(baseUrl).hostname.replace(/^api\./, '')
  return `https://${host}/${owner}/${repo}.git`
}

async function ensureAgent(ctx, exec) {
  if (exec.agent === undefined) throw new Error('github git tools require an agent session')
  return ctx.workingDirectory.ensure(exec.agent, exec.signal)
}

async function ensureRepo(ctx, exec, cwd) {
  if (!await isGitRepo(ctx, exec, cwd)) throw notARepoError()
}

/**
 * Build the five git write tools. `ctx` provides `subprocess` and
 * `workingDirectory`; destructive calls are gated by the safety listener in
 * the plugin entry, not here.
 */
export function createGitTools(ctx, config) {
  const baseUrl = config.api.baseUrl ?? 'https://api.github.com'

  const clone = defineTool({
    name: 'github_clone',
    description: 'Clone a GitHub repository into the session working directory, optionally into the subdirectory named by directory. Returns the checkout path, branch, and head commit; change the working directory into the returned path before using the other git tools. Writes only inside the session workspace.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner account.' },
      repo: { type: 'string', required: true, description: 'Repository name.' },
      directory: { type: 'string', description: 'Target directory name inside the session working directory: no "/", no "..", not ".". Defaults to the repository name.' },
      depth: { type: 'integer', description: 'Shallow clone depth (positive number of commits). Omit for a full clone.' },
      branch: { type: 'string', description: 'Clone only this single branch. Defaults to the repository default branch.' },
    },
    timeoutMs: CLONE_TIMEOUT_MS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          branch: { type: 'string', required: true },
          head_commit: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Cloned into ${value.path}\n  branch: ${value.branch}\n  head: ${value.head_commit}` }],
    },
    async execute(args, exec) {
      const cwd = await ensureAgent(ctx, exec)
      const directory = args.directory ?? args.repo
      validateDirectoryName(directory)
      if (existsSync(`${cwd}/${directory}`)) {
        throw new GitError(`"${directory}" already exists in the session working directory. If a previous clone was interrupted, remove that directory first; otherwise choose another directory name.`, 'already-exists')
      }
      return cloneRepo(ctx, exec, cwd, {
        url: cloneUrl(baseUrl, args.owner, args.repo),
        dir: directory,
        depth: args.depth,
        branch: args.branch,
      })
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: clone ${args.owner}/${args.repo}`, kind: 'execute', rawInput: `${args.owner}/${args.repo}` }),
  })

  const branchCreate = defineTool({
    name: 'github_branch_create',
    description: 'Create a new branch in the session repository checkout from the current HEAD (or a base reference) and optionally push it to origin with upstream tracking.',
    parameters: {
      name: { type: 'string', required: true, description: 'New branch name.' },
      base: { type: 'string', description: 'Base commit or reference to branch from. Defaults to the current HEAD.' },
      push: { type: 'boolean', description: 'Push the new branch to origin and set upstream. Defaults to false.' },
    },
    timeoutMs: GIT_TIMEOUT_MS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          branch: { type: 'string', required: true },
          base: { type: 'string', required: true },
          pushed: { type: 'boolean', required: true },
          head_commit: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Branch ${value.branch} created${value.base ? ` from ${value.base}` : ''}${value.pushed ? ' and pushed to origin' : ' (local only)'}\n  head: ${value.head_commit}` }],
    },
    async execute(args, exec) {
      const cwd = await ensureAgent(ctx, exec)
      await ensureRepo(ctx, exec, cwd)
      const result = await checkoutNewBranch(ctx, exec, cwd, args.name, args.base)
      let pushed = false
      if (args.push) {
        try {
          await pushBranch(ctx, exec, cwd, args.name)
        } catch (cause) {
          throw new GitError(`${cause.message} The branch already exists locally; only the push failed.`, 'push-failed', { cause })
        }
        pushed = true
      }
      return { branch: result.branch, base: args.base ?? '', pushed, head_commit: result.head_commit }
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: create branch ${args.name}`, kind: 'execute', rawInput: args.name }),
  })

  const branchDelete = defineTool({
    name: 'github_branch_delete',
    description: 'Delete a branch in the session repository checkout, and optionally the matching branch on origin. Branches not merged into the current branch or their upstream need force: true. Requires user confirmation.',
    parameters: {
      name: { type: 'string', required: true, description: 'Branch name to delete.' },
      remote: { type: 'boolean', description: 'Also delete the branch on origin. Defaults to false.' },
      force: { type: 'boolean', description: 'Allow deleting a branch not merged into the current branch or its upstream (git branch -D). Defaults to false.' },
    },
    timeoutMs: GIT_TIMEOUT_MS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          branch: { type: 'string', required: true },
          remote_deleted: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Branch ${value.branch} deleted${value.remote_deleted ? ' locally and on origin' : ' locally'}.` }],
    },
    async execute(args, exec) {
      const cwd = await ensureAgent(ctx, exec)
      await ensureRepo(ctx, exec, cwd)
      return deleteBranch(ctx, exec, cwd, args.name, { force: args.force === true, remote: args.remote === true })
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: delete branch ${args.name}`, kind: 'execute', rawInput: args.name }),
  })

  const merge = defineTool({
    name: 'github_merge',
    description: 'Merge a branch into the current branch of the session repository checkout (merge action), or abort an in-progress conflicted merge (abort action). Push publishes the result to origin and requires user confirmation.',
    parameters: {
      action: { type: 'string', enum: ['merge', 'abort'], description: 'What to do. Defaults to merge.' },
      branch: { type: 'string', description: 'Branch to merge into the current branch; required for the merge action.' },
      push: { type: 'boolean', description: 'Push the merge result to origin. Defaults to false.' },
    },
    timeoutMs: GIT_TIMEOUT_MS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          branch: { type: 'string', required: true },
          pushed: { type: 'boolean', required: true },
          head_commit: { type: 'string', required: true },
        },
      },
      render: (args, value) => [{ type: 'text', text: args.action === 'abort'
        ? `Merge aborted; back on ${value.branch}\n  head: ${value.head_commit}`
        : `Merge done on ${value.branch}${value.pushed ? ' and pushed' : ''}\n  head: ${value.head_commit}` }],
    },
    async execute(args, exec) {
      const cwd = await ensureAgent(ctx, exec)
      await ensureRepo(ctx, exec, cwd)
      if (args.action === 'abort') {
        const result = await mergeAbort(ctx, exec, cwd)
        return { branch: result.branch, pushed: false, head_commit: result.head_commit }
      }
      if (!args.branch) throw new ToolArgsError(['branch is required for the merge action'])
      const result = await mergeBranch(ctx, exec, cwd, args.branch, { push: args.push === true })
      return { branch: await currentBranch(ctx, exec, cwd), pushed: result.pushed, head_commit: result.head_commit }
    },
    presentCall: args => ({ card: 'generic', title: args.action === 'abort' ? 'GitHub: abort merge' : `GitHub: merge ${args.branch ?? ''}`, kind: 'execute', rawInput: args.branch }),
  })

  const rollback = defineTool({
    name: 'github_rollback',
    description: 'Roll back commits. revert creates an inverse commit (additive and safe). reset moves the current branch back to a target commit, discarding newer commits; it requires user confirmation and may force-push with --force-with-lease when push is true.',
    parameters: {
      method: { type: 'string', enum: ['revert', 'reset'], required: true, description: 'Rollback method.' },
      target: { type: 'string', description: 'Commit reference. revert defaults to HEAD; reset requires an explicit target.' },
      mode: { type: 'string', enum: ['soft', 'mixed', 'hard'], description: 'Reset mode (reset only). soft keeps changes staged, mixed keeps them unstaged, hard discards them. Defaults to mixed.' },
      push: { type: 'boolean', description: 'Publish the rollback: a normal push after revert, or a --force-with-lease push after reset. Defaults to false.' },
    },
    timeoutMs: GIT_TIMEOUT_MS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          head_commit: { type: 'string', required: true },
          reverted: { type: 'string' },
          reset_to: { type: 'string' },
          mode: { type: 'string' },
          pushed: { type: 'boolean' },
          force_pushed: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.reverted
          ? `Reverted ${value.reverted}${value.pushed ? ' and pushed' : ''}\n  head: ${value.head_commit}`
          : `Reset to ${value.reset_to} (${value.mode})${value.force_pushed ? ' and force-pushed with lease' : ''}\n  head: ${value.head_commit}`,
      }],
    },
    async execute(args, exec) {
      const cwd = await ensureAgent(ctx, exec)
      await ensureRepo(ctx, exec, cwd)
      if (args.method === 'revert') {
        const target = args.target ?? 'HEAD'
        const result = await revertCommit(ctx, exec, cwd, args.target, { push: args.push === true })
        return { head_commit: result.head_commit, reverted: target, pushed: result.pushed }
      }
      if (!args.target) throw new ToolArgsError(['target is required for the reset method'])
      const mode = args.mode ?? 'mixed'
      const result = await resetBranch(ctx, exec, cwd, args.target, mode, { push: args.push === true })
      return { head_commit: result.head_commit, reset_to: result.reset_to, mode: result.mode, force_pushed: result.force_pushed }
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: rollback (${args.method}${args.method === 'reset' && args.mode ? ` --${args.mode}` : ''})`, kind: 'execute', rawInput: args.target }),
  })

  return [clone, branchCreate, branchDelete, merge, rollback]
}
