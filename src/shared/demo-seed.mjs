// #71 示例项目：首启向导「跳过，先用示例项目」与测试共用的同一段 RPC 种子序列。
// 只调用公开 RPC（import-github-project → create-todo），不直写数据库，也不伪造任何运行状态：
//   · 项目 = 本地空目录 <dataDir>/workspaces/<名称>，workspace 模式（不 git init、不建工作树）；
//   · 卡片 = 一张 question 示例卡，执行者默认交给日常助理（存在时）；
//   · 移除 = 「设置 → 项目 → 移除项目」，delete-project 一次删掉项目与卡片（目录本身和其他 workspace 项目一样留在磁盘上）。
// scripts/readme-shots.mjs 的种子不复用：它造的是 Git 仓库、六张直写阶段的虚构卡，用途和形状都不同。
// 本模块同时被前端打包（frontend/src → ../../../src/shared），因此不得引入任何 node: 模块。

/** Built-in daily assistant seeded by src/core/db.mjs; the demo card goes to it when it exists. */
export const DEMO_AGENT_ID = 'agent-assistant'

/**
 * Create the demo project and its question card through `call(name, input)`.
 * `call` is the HTTP rpc() of the web UI or the core engine's dispatchRpc in tests; both return the RPC result.
 * Texts come from the caller so the UI can pass them in the current language.
 */
export async function seedDemoProject(call, { name, description = '', title, spec = '', agentId = '' } = {}) {
  if (typeof call !== 'function') throw new TypeError('seedDemoProject: call(name, input) is required')
  const projectName = String(name || '').trim()
  const cardTitle = String(title || '').trim()
  if (!projectName || !cardTitle) throw new TypeError('seedDemoProject: name and title are required')
  const imported = await call('import-github-project', {
    mode: 'workspace',
    name: projectName,
    displayName: projectName,
    description: String(description || ''),
    detectTestCommand: false,
    // The demo card waits for the user's own click; the lead does not pick it up by itself.
    autoDispatch: false,
  })
  const project = imported?.project
  if (!project?.id) throw new Error('seedDemoProject: import-github-project returned no project')
  const created = await call('create-todo', {
    projectId: project.id,
    kind: 'question',
    title: cardTitle,
    spec: String(spec || ''),
    ...(agentId ? { agentId: String(agentId) } : {}),
  })
  const todo = created?.todo
  if (!todo?.id) throw new Error('seedDemoProject: create-todo returned no card')
  return { project, todo, state: created.state || null }
}
