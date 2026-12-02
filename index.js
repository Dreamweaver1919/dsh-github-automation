import z from '@deepseek-ai/schemastery'
import { createTransport, AUTH_MODES } from './lib/transport.js'
import { createTools } from './lib/tools.js'
import { createGitTools } from './lib/git-tools.js'
import { createForgeTools } from './lib/forge-tools.js'
import { DEFAULT_REQUIRE_CONFIRMATION, displayReason, isDeniedCall, isGatedCall } from './lib/safety.js'

export const name = 'github-automation'

/** Services required by the GitHub tool suite. */
export const inject = ['tools', 'subprocess', 'workingDirectory']

/** Plugin config; defaults filled by schemastery before apply runs. */
export const Config = z.object({
  api: z.object({
    baseUrl: z.string().default('https://api.github.com'),
    pageSize: z.number().default(20),
  }),
  auth: z.object({
    mode: z.union(['auto', 'token', 'gh', 'anonymous']).default('auto'),
  }),
  account: z.object({
    email: z.string().default(''),
  }),
  safety: z.object({
    requireConfirmation: z.array(z.string()).default(DEFAULT_REQUIRE_CONFIRMATION),
    deny: z.array(z.string()).default([]),
  }),
})

/**
 * Register the github_* tool suite plus the confirmation gate for destructive
 * git operations. Registrations are effects scoped to this plugin, so
 * unloading removes every tool and both safety hooks.
 *
 * @param ctx - plugin context
 * @param config - resolved plugin configuration from schemastery
 */
export function apply(ctx, config) {
  if (!AUTH_MODES.includes(config.auth.mode)) {
    throw new Error(`github-automation: auth.mode must be one of ${AUTH_MODES.join('|')}, got ${JSON.stringify(config.auth.mode)}`)
  }
  const transport = createTransport(config)
  for (const tool of createTools(transport, config)) {
    ctx.tools.register(tool)
  }
  for (const tool of createGitTools(ctx, config)) {
    ctx.tools.register(tool)
  }
  // Pull-request tools ride on the official forge registry, which this bundle
  // mounts in its patch. They stay hidden in profiles without a forge service.
  for (const tool of createForgeTools(ctx)) {
    ctx.tools.register(tool, { when: () => ctx.get('forge') !== undefined })
  }

  const deny = config.safety.deny ?? []
  const requireConfirmation = config.safety.requireConfirmation ?? DEFAULT_REQUIRE_CONFIRMATION

  // Synchronous hard denial, independent of registration order.
  ctx.tools.guard(execution => isDeniedCall(execution.name, deny)
    ? { reason: 'Denied by the github-automation safety.deny configuration.', info: { name: 'github-automation', code: 'safety-deny' } }
    : undefined)

  // Ask the user before destructive git operations; falls back to denial when
  // the deployment has no approval support. safety.deny wins over the gate.
  ctx.on('tools/pre-execute', async (execution, next) => {
    if (isDeniedCall(execution.name, deny)) {
      return { kind: 'deny', reason: 'Denied by the github-automation safety.deny configuration.' }
    }
    if (!isGatedCall(execution.name, execution.arguments, requireConfirmation)) return next()
    return {
      kind: 'ask',
      reason: `github-automation confirmation for ${execution.name}`,
      displayReason: displayReason(execution.name, execution.arguments),
    }
  })
}
