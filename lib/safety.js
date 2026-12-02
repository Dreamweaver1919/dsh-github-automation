/**
 * Pure safety-gate decision for the git write tools. `tools/pre-execute`
 * listener and `tools.guard` both derive their behavior from this module so
 * the policy is one place and unit-testable without a live Harness.
 */

/** Default tools participating in the confirmation gate. */
export const DEFAULT_REQUIRE_CONFIRMATION = ['github_branch_delete', 'github_merge', 'github_rollback', 'github_pr_merge', 'github_pr_review']

/** Whether one call needs user confirmation under the configured gate list. */
export function isGatedCall(name, args, requireConfirmation) {
  if (!requireConfirmation.includes(name)) return false
  if (name === 'github_merge' && args?.action === 'abort') return false
  if (name === 'github_merge' && args?.push !== true) return false
  if (name === 'github_rollback' && args?.method === 'revert') return false
  if (name === 'github_pr_review' && (args?.action === 'read' || args?.action === undefined)) return false
  return true
}

/** Whether one call is hard-denied under the configured deny list. */
export function isDeniedCall(name, deny) {
  return deny.includes(name)
}

/** The exact, bilingual description of what a gated git call will do. */
function gitSubject(name, args) {
  if (name === 'github_branch_delete') {
    const flags = []
    if (args?.remote === true) flags.push('remote')
    if (args?.force === true) flags.push('force')
    const suffix = flags.length > 0 ? ` (${flags.join(' + ')})` : ''
    return {
      zh: `删除分支 ${args?.name ?? '?'}${suffix}`,
      en: `delete branch ${args?.name ?? '?'}${suffix}`,
    }
  }
  if (name === 'github_merge') {
    return {
      zh: `合并 ${args?.branch ?? '?'} 并推送到 origin`,
      en: `merge ${args?.branch ?? '?'} and push to origin`,
    }
  }
  if (name === 'github_rollback') {
    const mode = args?.mode ?? 'mixed'
    const push = args?.push === true
    return {
      zh: `回滚:git reset --${mode} ${args?.target ?? '?'}${push ? ',并 --force-with-lease 推送到 origin' : ''}`,
      en: `roll back: git reset --${mode} ${args?.target ?? '?'}${push ? ', then --force-with-lease push to origin' : ''}`,
    }
  }
  return { zh: '此操作', en: 'this operation' }
}

/** Localized ask reason for a gated call. */
export function displayReason(name, args) {
  if (name === 'github_pr_merge') {
    const method = args?.method ? ` (${args.method})` : ''
    return {
      zh: `GitHub 自动化:将在 GitHub 远端合并 PR ${args?.url ?? '?'}${method}。该操作公开且不可撤销;系统只校验可合并性,不会替你确认 CI 与评审状态,请自行核对后再继续。`,
      en: `GitHub automation: about to merge pull request ${args?.url ?? '?'}${method} on GitHub. This is public and irreversible; only mergeability is checked — confirm the CI and review state yourself.`,
    }
  }
  if (name === 'github_pr_review') {
    const action = args?.action ?? 'comment'
    return {
      zh: `GitHub 自动化:将在 GitHub 远端对 PR ${args?.url ?? '?'} 发布「${action}」评审。该操作公开可见并影响评审结论。`,
      en: `GitHub automation: about to publish a "${action}" review on pull request ${args?.url ?? '?'}. It is public and affects the review decision.`,
    }
  }
  const subject = gitSubject(name, args)
  return {
    zh: `GitHub 自动化:即将对工作区仓库执行「${subject.zh}」。该操作会改写 git 历史或远端分支,请确认是否继续。`,
    en: `GitHub automation: about to ${subject.en} in the workspace repository. This rewrites git history or remote branches; confirm to continue.`,
  }
}
