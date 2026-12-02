# dsh-github-automation

DeepSeek Harness（DSH）插件：为智能体提供 GitHub 常用操作的模型工具。分为两类：GitHub API 读取工具（仓库、Issue、PR），与会话工作区内的 git 写操作工具（克隆、分支、合并、回滚）；PR 的检查 / diff / 评审 / 合并则通过本 bundle 挂载的官方 forge 注册表提供。

> A DeepSeek Harness bundle that gives agents GitHub tools: repository, issue, and pull-request reads, session-workspace git workflows (clone, branches, merge, rollback), and PR checks/diff/review/merge through the official forge registry. Destructive operations ask for confirmation first and are denied when approval is unavailable.

## 安装

在 DSH **0.2.2-rc.5** 上开发并验证；依赖 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery`，由 DSH 的插件安装器解析。

1. 打开 DSH Web GUI 的 **插件（Plugins）→ 添加插件（Add plugin）**。
2. 填入本仓库地址 `https://github.com/Dreamweaver1919/dsh-github-automation` 并安装；
   或让智能体执行 `plugin_manager install_bundle`，target 传该地址。
3. 确认插件页出现 **GitHub automation** bundle，三个插件行 `github-automation`、`forge`、`forge-github` 均启用；13 个 `github_*` 工具进入模型工具列表。

本地开发时也可以 `git clone` 本仓库，然后在插件页选择该目录安装（以 link 方式链接，修改源码后重载即可生效）。

需要已登录的 GitHub CLI（`gh auth login`）才能使用 forge 的 PR 工具；PR 工具在 forge 服务缺失时会自动隐藏（不注册、不报错）。

## 工具

### GitHub API（读取）

| 工具 | 用途 |
|---|---|
| `github_search_repos` | 按关键词/限定符搜索 GitHub 仓库，支持排序与分页 |
| `github_get_repo` | 读取单个仓库元信息：默认分支、星标、fork、语言、许可证等 |
| `github_list_issues` | 列出某仓库的 Issue 与 PR，可按状态、标签、指派人过滤，含正文预览 |
| `github_get_issue` | 读取单个 Issue/PR 页面的完整正文、标签、指派人与评论数（不含评论正文） |

### 会话工作区 git 操作（写）

| 工具 | 用途 | 确认门 |
|---|---|---|
| `github_clone` | 把 GitHub 仓库克隆到会话工作目录（可指定目录、浅克隆深度、单分支） | 无 |
| `github_branch_create` | 从当前 HEAD（或指定 base）创建分支，可选推送并设置 upstream | 无 |
| `github_branch_delete` | 删除本地分支，可选同时删除 origin 上的分支；未合并分支需 `force: true` | **需要确认** |
| `github_merge` | 把分支合并进当前分支（可选推送）；或 `action: abort` 中止冲突中的合并 | 仅 `push: true` 时**需要确认** |
| `github_rollback` | `revert`：生成反向提交（安全、可加推）；`reset`：把分支回退到目标提交（soft/mixed/hard），可选 `--force-with-lease` 强推 | 仅 `method: reset` 时**需要确认** |

### Pull Request（基于官方 forge 注册表）

本 bundle 的 patch 同时挂载官方 `@deepseek-ai/dsh-experimental-forge` 与 `dsh-experimental-forge-github`（经宿主已登录的 `gh` 读取），下列工具在其上工作。**若这两行未挂载，4 个 `github_pr_*` 工具会自动隐藏（不注册、不报错）；挂载后自动出现。** 官方 `dsh-experimental-forge-bundle`（含侧边栏面板）未启用，与本插件的 PR 工具互不依赖。

| 工具 | 用途 | 确认门 |
|---|---|---|
| `github_pr_checks` | 读取一个 PR 的状态、检查、评审结论、可合并性与未解决评审线程（超上限时标记 partial） | 无 |
| `github_pr_diff` | 读取 PR 在当前 HEAD 的完整 unified diff（有界截断，按行边界截断） | 无 |
| `github_pr_review` | `read`：读评审线程（**不支持回复/解决具体线程**）；`approve` / `request-changes` / `comment`：发布顶层评审（**不含行内评论**，comment/request-changes 需 body）。**GitHub 不允许批准自己的 PR（approve 自己的 PR 会返回 422）** | 仅发布动作**需要确认** |
| `github_pr_merge` | 在 GitHub 上合并 PR（以合并前刚读取的 head 为准；未指定 method 时取 GitHub 给登录用户的第一个方法——用户默认，否则仓库默认）。**注意：mergeReady 只校验可合并性（open、非 draft、可合并、有写权限），不要求 CI 全绿或评审通过，合并前请自行用 `github_pr_checks` 核对** | **需要确认** |

## 使用示例

- "搜索 stars 超过 1000 的 DeepSeek Harness 相关仓库，总结前 3 个"
- "把 octocat/Hello-World 克隆到工作目录，建一个 fix-xxx 分支，提交后合并回主分支"
- "把 origin 上的 feature 分支合并进当前分支并推送"
- "撤销最近一次提交（保留改动），然后回滚到上一个稳定提交"
- "删除本地和远端的 stale 分支"
- "查看 https://github.com/octocat/Hello-World/pull/123 的状态和 diff，总结改动并指出问题，如果没问题就批准并合并"

工作区文件的修改、提交（`git add/commit`）与已有分支之间的切换由会话内的通用 shell/文件工具完成；插件工具覆盖克隆、分支创建/删除、合并与回滚。

## 安全确认门

破坏性操作（`github_branch_delete`、带推送的 `github_merge`、`github_rollback` 的 reset、`github_pr_merge`、`github_pr_review` 的发布动作）在真正执行前会**向用户请求确认**，确认请求展示具体对象（分支名 + 是否删远端/强制、合并目标、回滚命令 + 是否强推、PR 链接 + 合并方式/评审动作）；在配置 `safety.deny` 中列出的工具会被**直接拒绝**（优先于确认）；`safety.requireConfirmation` 可增删参与确认的工具名。**当部署环境不支持审批时（审批策略被禁用），需要确认的操作会直接拒绝，而不是静默放行。** 确认门只覆盖本插件的 `github_*` 工具；经通用 shell 工具执行的等价 git 命令不受此门约束。

## 认证

API 读取与 git 克隆/推送使用**不同的凭据来源**：

- **API 读取**按 `auth.mode` 解析：① `GITHUB_TOKEN` 环境变量；② 已登录的 GitHub CLI（`gh auth login`）；③ 匿名公开访问（仅限公开数据）。速率限制：匿名搜索 10 次/分、核心 60 次/时；认证后核心 5000 次/时。
- **git clone/push** 使用系统 git 凭据（通常是 `gh auth login` 安装的 gh credential helper，或你自己的 git 配置/credential store）。`GITHUB_TOKEN` 只作用于 API，**不参与 git 推送**；`auth.mode` 也不影响 git 操作。私有仓库的克隆/推送需保证 git 凭据已配置。

## 配置

插件行 `github-automation` 的配置项：

| 配置 | 默认值 | 说明 |
|---|---|---|
| `api.baseUrl` | `https://api.github.com` | GitHub API 基地址，支持 GHES |
| `api.pageSize` | `20` | 列表默认每页条数（上限 100） |
| `auth.mode` | `auto` | `auto` / `token` / `gh` / `anonymous` |
| `account.email` | 空 | 账号标识，不参与认证 |
| `safety.requireConfirmation` | 见上 | 参与确认门的工具名列表 |
| `safety.deny` | 空 | 直接拒绝的工具名列表 |

## 限制

- 直接 GitHub REST API 写操作（建 Issue/PR、评论）尚未提供，后续版本补充；PR 的评审/合并写操作已通过官方 forge 提供（见上表）。
- `github_get_issue` 对 PR 只返回其 issue 页面信息，不含 diff、文件、CI 与评审（PR 的 diff/评审/合并请用 `github_pr_*` 工具）。
- git 操作只作用于会话工作目录中的仓库；`github_clone` 只能克隆到工作目录内（目录名限制为单段，防止路径逃逸）。克隆与本地改动落在该目录的磁盘上，跨会话是否保留取决于工作目录本身的保留策略。
- 回滚强推使用 `--force-with-lease`（远端在本地推送后另有新提交时会拒绝），不会使用裸 `--force`。
- `github_pr_*` 工具依赖官方 forge 注册表及其 GitHub provider（经宿主 `gh` 读取，不转发 `GITHUB_TOKEN` 等敏感环境变量），官方 provider 的已知限制同样适用：按分支查找不发现 fork PR（按 URL 直接读写可用）、不支持 merge queue、评审线程超过 provider 上限（默认 1000）时未解决线程数为下界并标记 partial、每次操作消耗 GraphQL 配额（每个 PR 工具调用会先完整读取一次 checks 快照）。
- `api.baseUrl` 仅按"去掉 `api.` 前缀"推导克隆地址；对带路径前缀的 GHES（如 `https://ghe.example.com/api/v3`），克隆地址推导可能不正确，此类环境请自行指定远端。
- 停用插件后所有 `github_*` 工具与确认门一并移除。

## 项目结构

```
index.js           插件入口：注册工具、确认门与 deny guard
lib/transport.js   REST / gh CLI 传输与认证解析
lib/tools.js       GitHub API 读取工具
lib/git.js         git 子进程封装
lib/git-tools.js   会话工作区 git 写工具
lib/forge-tools.js PR 工具（基于官方 forge 注册表）
lib/safety.js      确认门 / 拒绝策略（纯函数）
cordis.patch.yml   bundle patch：github-automation + forge + forge-github
locale/            插件标题与描述（中/英）
icon.svg           插件图标
```

## 许可证

[MIT](LICENSE) © 2026 Dreamweaver1919
