/** In-memory tail cap (bytes) per collected stream of one git run. */
const COLLECT_MAX_BYTES = 256 * 1024

/** stderr excerpt embedded in error messages. */
const STDERR_EXCERPT_BYTES = 4096

/** Subprocess grace period for termination escalation. */
const GRACE_MS = 3000

/** Ambient entries the scrubbed child needs to find git, the gh credential helper, and config. */
function gitEnv() {
  const env = {
    GIT_TERMINAL_PROMPT: '0',
  }
  for (const key of ['HOME', 'PATH', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

/**
 * Typed git operation failure with a stable `code`, mirroring the transport
 * error style: plain Error subclass, no Harness class inheritance.
 */
export class GitError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.name = 'GitError'
    this.code = code
  }
}

function isAbort(cause) {
  return cause?.name === 'AbortError'
}

/**
 * Run one git invocation in `cwd` through the subprocess seam and return the
 * collected output. A nonzero exit resolves normally (callers classify the
 * failure); spawn or provider failures reject.
 *
 * @param ctx - plugin context providing `subprocess`
 * @param exec - tool run context carrying the caller's abort signal
 * @param cwd - working directory for the child
 * @param argv - argv vector, `argv[0]` = 'git'
 */
export async function runGit(ctx, exec, cwd, argv) {
  const handle = ctx.subprocess.spawn({
    argv,
    cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: COLLECT_MAX_BYTES },
      stderr: { maxBytes: COLLECT_MAX_BYTES },
    },
    graceMs: GRACE_MS,
    signal: exec.signal,
    env: gitEnv(),
  })
  let outcome
  try {
    outcome = await handle.done
  } catch (cause) {
    if (isAbort(cause)) throw cause
    throw new GitError(`Failed to start git: ${cause?.message ?? cause}`, 'spawn-failed', { cause })
  }
  const stdout = handle.collected.stdout?.readFrom(0)?.text ?? ''
  const stderr = handle.collected.stderr?.readFrom(0)?.text ?? ''
  return { exitCode: outcome.exitCode, signal: outcome.signal, stdout, stderr }
}

/**
 * Run git and reject on nonzero exit with a classified GitError.
 */
export async function runGitChecked(ctx, exec, cwd, argv, code = 'git-failed') {
  const run = await runGit(ctx, exec, cwd, argv)
  if (run.exitCode !== 0) {
    const excerpt = run.stderr.trim().slice(-STDERR_EXCERPT_BYTES)
    throw new GitError(`git ${argv.slice(1).join(' ')} failed (exit ${run.exitCode})${excerpt ? `: ${excerpt}` : ''}.`, code)
  }
  return run
}

function firstLine(text) {
  return text.trim().split('\n', 1)[0] ?? ''
}

/** The current branch name of a repository checkout. */
export async function currentBranch(ctx, exec, cwd) {
  const run = await runGitChecked(ctx, exec, cwd, ['git', 'rev-parse', '--abbrev-ref', 'HEAD'])
  return firstLine(run.stdout)
}

/** The short head commit of a repository checkout. */
export async function headCommit(ctx, exec, cwd) {
  const run = await runGitChecked(ctx, exec, cwd, ['git', 'rev-parse', '--short', 'HEAD'])
  return firstLine(run.stdout)
}

/** Whether `cwd` is inside a git work tree. */
export async function isGitRepo(ctx, exec, cwd) {
  const run = await runGit(ctx, exec, cwd, ['git', 'rev-parse', '--is-inside-work-tree'])
  return run.exitCode === 0 && firstLine(run.stdout) === 'true'
}

/** Error when a git write tool runs outside a repository checkout. */
export function notARepoError() {
  return new GitError(
    'The session working directory is not inside a git repository. If you cloned with github_clone, first change the working directory into the path it returned; otherwise clone one first with github_clone.',
    'not-a-repo',
  )
}

/** Paths with unresolved merge conflicts, empty when none. */
export async function conflictedFiles(ctx, exec, cwd) {
  const run = await runGitChecked(ctx, exec, cwd, ['git', 'diff', '--name-only', '--diff-filter=U'])
  return run.stdout.trim().split('\n').filter(path => path !== '')
}

/**
 * Clone a repository into `cwd/<dir>`. Returns the directory path, the
 * checked-out branch, and the short head commit.
 */
export async function cloneRepo(ctx, exec, cwd, { url, dir, depth, branch }) {
  const argv = ['git', 'clone']
  if (Number.isInteger(depth) && depth > 0) argv.push('--depth', String(depth))
  if (branch) argv.push('--branch', branch)
  argv.push('--', url, dir)
  const run = await runGitChecked(ctx, exec, cwd, argv, 'clone-failed')
  const target = `${cwd}/${dir}`.replace(/\/+$/, '')
  return { path: target, branch: await currentBranch(ctx, exec, target), head_commit: await headCommit(ctx, exec, target) }
}

/** Create a branch from `base` (default: current HEAD) and check it out. */
export async function checkoutNewBranch(ctx, exec, cwd, name, base) {
  const argv = ['git', 'checkout', '-b', name]
  if (base) argv.push(base)
  await runGitChecked(ctx, exec, cwd, argv, 'branch-create-failed')
  return { branch: name, head_commit: await headCommit(ctx, exec, cwd) }
}

/** Push a branch to origin and set upstream. */
export async function pushBranch(ctx, exec, cwd, name) {
  await runGitChecked(ctx, exec, cwd, ['git', 'push', '-u', 'origin', name], 'push-failed')
}

/** Delete a local branch (`-D` when force), optionally also on origin. */
export async function deleteBranch(ctx, exec, cwd, name, { force = false, remote = false } = {}) {
  await runGitChecked(ctx, exec, cwd, ['git', 'branch', force ? '-D' : '-d', name], 'branch-delete-failed')
  let remote_deleted = false
  if (remote) {
    try {
      await runGitChecked(ctx, exec, cwd, ['git', 'push', 'origin', '--delete', name], 'branch-delete-remote-failed')
    } catch (cause) {
      throw new GitError(
        `${cause.message} The local branch "${name}" was already deleted.`,
        'branch-delete-remote-failed',
        { cause },
      )
    }
    remote_deleted = true
  }
  return { branch: name, remote_deleted }
}

/** Merge `branch` into the current branch; a conflict rejects with its files. */
export async function mergeBranch(ctx, exec, cwd, branch, { push = false } = {}) {
  const run = await runGit(ctx, exec, cwd, ['git', 'merge', '--no-edit', branch])
  if (run.exitCode !== 0) {
    const files = await conflictedFiles(ctx, exec, cwd).catch(() => [])
    const excerpt = run.stderr.trim().split('\n').slice(0, 8).join('\n')
    throw new GitError(
      `Merge of "${branch}" stopped with conflicts (exit ${run.exitCode})${files.length > 0 ? `; conflicted files: ${files.join(', ')}` : ''}. The merge is in progress: fix the conflicts and commit, or abort it with github_merge action=abort.\n${excerpt}`,
      'merge-conflict',
    )
  }
  let pushed = false
  if (push) {
    const name = await currentBranch(ctx, exec, cwd)
    try {
      await pushBranch(ctx, exec, cwd, name)
    } catch (cause) {
      throw new GitError(`${cause.message} The merge already completed locally; only the push failed.`, 'push-failed', { cause })
    }
    pushed = true
  }
  return { branch, pushed, head_commit: await headCommit(ctx, exec, cwd) }
}

/** Abort an in-progress merge. */
export async function mergeAbort(ctx, exec, cwd) {
  await runGitChecked(ctx, exec, cwd, ['git', 'merge', '--abort'], 'merge-abort-failed')
  return { branch: await currentBranch(ctx, exec, cwd), head_commit: await headCommit(ctx, exec, cwd) }
}

/** Revert `target` (default HEAD) with an inverse commit, optionally pushing. */
export async function revertCommit(ctx, exec, cwd, target, { push = false } = {}) {
  const argv = ['git', 'revert', '--no-edit']
  if (target) argv.push(target)
  const run = await runGit(ctx, exec, cwd, argv)
  if (run.exitCode !== 0) {
    const excerpt = run.stderr.trim().split('\n').slice(0, 8).join('\n')
    throw new GitError(`git revert failed (exit ${run.exitCode})${excerpt ? `: ${excerpt}` : ''}.`, 'revert-failed')
  }
  let pushed = false
  if (push) {
    const name = await currentBranch(ctx, exec, cwd)
    await pushBranch(ctx, exec, cwd, name)
    pushed = true
  }
  return { reverted: target ?? 'HEAD', pushed, head_commit: await headCommit(ctx, exec, cwd) }
}

/**
 * Reset the current branch to `target` (soft/mixed/hard). With push, the
 * rewritten branch is force-pushed with `--force-with-lease`; without push the
 * change stays local.
 */
export async function resetBranch(ctx, exec, cwd, target, mode, { push = false } = {}) {
  const modeFlag = mode === 'soft' || mode === 'hard' ? `--${mode}` : '--mixed'
  await runGitChecked(ctx, exec, cwd, ['git', 'reset', modeFlag, target], 'reset-failed')
  let force_pushed = false
  if (push) {
    const name = await currentBranch(ctx, exec, cwd)
    await runGitChecked(ctx, exec, cwd, ['git', 'push', '--force-with-lease', 'origin', name], 'push-failed')
    force_pushed = true
  }
  return { reset_to: target, mode: modeFlag.slice(2), force_pushed, head_commit: await headCommit(ctx, exec, cwd) }
}
