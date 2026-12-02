import { defineTool } from '@deepseek-ai/dsh-tools'

const TOOL_TIMEOUT_MS = 60_000

/** Cap on the inline issue-body preview inside list results. */
const BODY_PREVIEW_CHARS = 200

/** Cap on the issue body shown in the get_issue render; the structured output keeps the full body. */
const BODY_RENDER_CHARS = 2000

/** Shared rate-limit guidance appended to every tool description. */
const RATE_LIMIT_NOTE = 'Unauthenticated calls run against shared rate limits (search 10/min, core 60/hour); gh auth login or GITHUB_TOKEN raises the core limit to 5000/hour.'

function text(lines) {
  return [{ type: 'text', text: lines.join('\n') }]
}

function clampPageSize(value, fallback) {
  const size = Number.isInteger(value) ? value : fallback
  return Math.min(Math.max(size, 1), 100)
}

function pageNumber(value) {
  return Number.isInteger(value) ? Math.max(value, 1) : 1
}

function line(bullet, ...parts) {
  return parts.filter(part => part !== '' && part !== undefined && part !== null).join(' ')
}

function previewBody(body) {
  if (!body) return ''
  const cut = body.length > BODY_PREVIEW_CHARS
  return body.slice(0, BODY_PREVIEW_CHARS) + (cut ? '…' : '')
}

/**
 * Build the four M1 read-only tools over one transport. Tools are read-only;
 * destructive operations and their confirmation gate arrive with M2.
 */
export function createTools(transport, config) {
  const pageSize = Math.min(Math.max(1, config.api.pageSize ?? 20), 100)

  const searchRepos = defineTool({
    name: 'github_search_repos',
    description: 'Search GitHub repositories by query and return bounded metadata with URLs. Returns up to perPage matches per page. '
      + RATE_LIMIT_NOTE,
    parameters: {
      q: { type: 'string', required: true, description: 'Search query in GitHub search syntax, e.g. "harness in:name language:TypeScript" or "topic:ai stars:>1000".' },
      sort: { type: 'string', enum: ['stars', 'forks', 'help-wanted-issues', 'updated'], description: 'Sort field; omit for best match (default).' },
      order: { type: 'string', enum: ['desc', 'asc'], description: 'Sort direction when sort is given. Defaults to desc.' },
      perPage: { type: 'integer', description: `Results per page, capped at 100. Defaults to ${pageSize}.` },
      page: { type: 'integer', description: 'Page number starting at 1. Defaults to 1.' },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          total: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          nextPage: { type: 'integer' },
          items: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                full_name: { type: 'string', required: true },
                html_url: { type: 'string', required: true },
                description: { type: 'string', required: true },
                stars: { type: 'integer', required: true },
                language: { type: 'string', required: true },
                updated_at: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const lines = [`Found ${value.total} repositories${value.truncated ? ` (results may be incomplete; refine the query)` : ''}:`]
        for (const item of value.items) {
          lines.push(`- ${item.full_name} ★${item.stars}${item.language ? ` · ${item.language}` : ''} · updated ${item.updated_at.slice(0, 10)}`)
          if (item.description) lines.push(`  ${item.description}`)
          lines.push(`  ${item.html_url}`)
        }
        return text(lines)
      },
    },
    async execute(args, exec) {
      const perPage = clampPageSize(args.perPage, pageSize)
      const page = pageNumber(args.page)
      const query = { q: args.q, per_page: perPage, page }
      if (args.sort) {
        query.sort = args.sort
        if (args.order) query.order = args.order
      }
      const data = await transport.api('/search/repositories', query, exec.signal)
      const items = (data.items ?? []).map(item => ({
        full_name: item.full_name ?? '',
        html_url: item.html_url ?? '',
        description: item.description ?? '',
        stars: item.stargazers_count ?? 0,
        language: item.language ?? '',
        updated_at: item.updated_at ?? '',
      }))
      return {
        total: data.total_count ?? 0,
        truncated: data.incomplete_results === true,
        ...(items.length === perPage && page * perPage < 1000 ? { nextPage: page + 1 } : {}),
        items,
      }
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: search repositories "${args.q}"`, kind: 'search', rawInput: args.q }),
  })

  const getRepo = defineTool({
    name: 'github_get_repo',
    description: 'Read metadata for one GitHub repository: default branch, stars, forks, open issues, language, license, and more. '
      + RATE_LIMIT_NOTE,
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner account, e.g. "octocat".' },
      repo: { type: 'string', required: true, description: 'Repository name, e.g. "Hello-World".' },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          full_name: { type: 'string', required: true },
          html_url: { type: 'string', required: true },
          description: { type: 'string', required: true },
          default_branch: { type: 'string', required: true },
          stars: { type: 'integer', required: true },
          forks: { type: 'integer', required: true },
          open_issues: { type: 'integer', required: true },
          language: { type: 'string', required: true },
          license: { type: 'string', required: true },
          visibility: { type: 'string', required: true },
          archived: { type: 'boolean', required: true },
          pushed_at: { type: 'string', required: true },
          created_at: { type: 'string', required: true },
        },
      },
      render: (_args, value) => text([
        `${value.full_name} (${value.visibility}${value.archived ? ', archived' : ''})`,
        value.description ? `  ${value.description}` : '  (no description)',
        `  default branch: ${value.default_branch} · ★${value.stars} · forks ${value.forks} · open issues ${value.open_issues}`,
        `  language: ${value.language || 'n/a'} · license: ${value.license || 'none'} · pushed ${value.pushed_at.slice(0, 10)}`,
        `  ${value.html_url}`,
      ]),
    },
    async execute(args, exec) {
      const repo = await transport.api(`/repos/${args.owner}/${args.repo}`, {}, exec.signal)
      return {
        full_name: repo.full_name ?? '',
        html_url: repo.html_url ?? '',
        description: repo.description ?? '',
        default_branch: repo.default_branch ?? '',
        stars: repo.stargazers_count ?? 0,
        forks: repo.forks_count ?? 0,
        open_issues: repo.open_issues_count ?? 0,
        language: repo.language ?? '',
        license: repo.license?.spdx_id ?? '',
        visibility: repo.visibility ?? '',
        archived: repo.archived === true,
        pushed_at: repo.pushed_at ?? '',
        created_at: repo.created_at ?? '',
      }
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: get repository ${args.owner}/${args.repo}`, kind: 'fetch', rawInput: `${args.owner}/${args.repo}` }),
  })

  const listIssues = defineTool({
    name: 'github_list_issues',
    description: 'List issues and pull requests of one GitHub repository with state, label, and assignee filters. Includes a body preview and URLs. '
      + RATE_LIMIT_NOTE,
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner account.' },
      repo: { type: 'string', required: true, description: 'Repository name.' },
      state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Issue state filter. Defaults to open.' },
      labels: { type: 'string', description: 'Comma-separated label names; only issues with ALL of them are returned.' },
      assignee: { type: 'string', description: 'Only issues assigned to this user login. Use "none" for unassigned issues.' },
      perPage: { type: 'integer', description: `Items per page, capped at 100. Defaults to ${pageSize}.` },
      page: { type: 'integer', description: 'Page number starting at 1. Defaults to 1.' },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          items: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                number: { type: 'integer', required: true },
                title: { type: 'string', required: true },
                state: { type: 'string', required: true },
                html_url: { type: 'string', required: true },
                user: { type: 'string', required: true },
                labels: { type: 'array', required: true, items: { type: 'string' } },
                comments: { type: 'integer', required: true },
                created_at: { type: 'string', required: true },
                body_preview: { type: 'string', required: true },
                is_pull_request: { type: 'boolean', required: true },
              },
            },
          },
          truncated: { type: 'boolean', required: true },
          nextPage: { type: 'integer' },
        },
      },
      render: (_args, value) => {
        const lines = [`${value.items.length} issues/PRs${value.truncated ? ` (more pages may exist; next page: ${value.nextPage})` : ''}:`]
        for (const item of value.items) {
          const labels = item.labels.length > 0 ? ` [${item.labels.join(', ')}]` : ''
          lines.push(`- #${item.number} ${item.title} (${item.state}, by ${item.user}, ${item.comments} comments${item.is_pull_request ? ', PR' : ''})${labels}`)
          if (item.body_preview) lines.push(`  ${item.body_preview}`)
          lines.push(`  ${item.html_url}`)
        }
        return text(lines)
      },
    },
    async execute(args, exec) {
      const perPage = clampPageSize(args.perPage, pageSize)
      const page = pageNumber(args.page)
      const query = {
        state: args.state ?? 'open',
        per_page: perPage,
        page,
        labels: args.labels,
        assignee: args.assignee,
      }
      const data = await transport.api(`/repos/${args.owner}/${args.repo}/issues`, query, exec.signal)
      const items = data ?? []
      return {
        items: items.map(item => ({
          number: item.number ?? 0,
          title: item.title ?? '',
          state: item.state ?? '',
          html_url: item.html_url ?? '',
          user: item.user?.login ?? '',
          labels: (item.labels ?? []).map(label => label.name ?? '').filter(name => name !== ''),
          comments: item.comments ?? 0,
          created_at: item.created_at ?? '',
          body_preview: previewBody(item.body),
          is_pull_request: item.pull_request !== undefined && item.pull_request !== null,
        })),
        truncated: items.length === perPage,
        ...(items.length === perPage ? { nextPage: page + 1 } : {}),
      }
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: list issues ${args.owner}/${args.repo}`, kind: 'fetch', rawInput: `${args.owner}/${args.repo}` }),
  })

  const getIssue = defineTool({
    name: 'github_get_issue',
    description: 'Read one GitHub issue or pull request page in full: body, labels, assignees, state, and comment count. Comment bodies are not included. '
      + RATE_LIMIT_NOTE,
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner account.' },
      repo: { type: 'string', required: true, description: 'Repository name.' },
      number: { type: 'integer', required: true, description: 'Issue or pull request number.' },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          number: { type: 'integer', required: true },
          title: { type: 'string', required: true },
          state: { type: 'string', required: true },
          html_url: { type: 'string', required: true },
          user: { type: 'string', required: true },
          labels: { type: 'array', required: true, items: { type: 'string' } },
          assignees: { type: 'array', required: true, items: { type: 'string' } },
          comments: { type: 'integer', required: true },
          created_at: { type: 'string', required: true },
          updated_at: { type: 'string', required: true },
          body: { type: 'string', required: true },
          is_pull_request: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => {
        const meta = line('', `#${value.number} ${value.title}`, `(${value.state}, by ${value.user}, ${value.comments} comments${value.is_pull_request ? ', PR' : ''})`)
        const labels = value.labels.length > 0 ? `labels: ${value.labels.join(', ')}` : ''
        const assignees = value.assignees.length > 0 ? `assignees: ${value.assignees.join(', ')}` : ''
        const shownBody = value.body.length > BODY_RENDER_CHARS
          ? value.body.slice(0, BODY_RENDER_CHARS) + `\n… (truncated; ${value.body.length} chars total)`
          : value.body
        return text([meta, labels, assignees, `updated ${value.updated_at.slice(0, 10)} · ${value.html_url}`, '', shownBody].filter(part => part !== ''))
      },
    },
    async execute(args, exec) {
      const issue = await transport.api(`/repos/${args.owner}/${args.repo}/issues/${args.number}`, {}, exec.signal)
      return {
        number: issue.number ?? args.number,
        title: issue.title ?? '',
        state: issue.state ?? '',
        html_url: issue.html_url ?? '',
        user: issue.user?.login ?? '',
        labels: (issue.labels ?? []).map(label => label.name ?? '').filter(name => name !== ''),
        assignees: (issue.assignees ?? []).map(user => user.login ?? '').filter(login => login !== ''),
        comments: issue.comments ?? 0,
        created_at: issue.created_at ?? '',
        updated_at: issue.updated_at ?? '',
        body: issue.body ?? '',
        is_pull_request: issue.pull_request !== undefined && issue.pull_request !== null,
      }
    },
    presentCall: args => ({ card: 'generic', title: `GitHub: get issue ${args.owner}/${args.repo}#${args.number}`, kind: 'fetch', rawInput: `${args.owner}/${args.repo}#${args.number}` }),
  })

  return [searchRepos, getRepo, listIssues, getIssue]
}
