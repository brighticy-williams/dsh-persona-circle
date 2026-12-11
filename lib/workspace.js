// 会话归属：让「插件创建的会话」也出现在 GUI 的左侧栏里。
//
// 背景：GUI 新建对话时会把它挂到某个工作区（workspace.json 的 sessionIds），
// 左侧栏列的就是这份清单；而 sessionController.create() 只建会话、不挂工作区，
// 于是插件开出来的分身"存在但看不见"。
//
// 这里补两件事：
//  * attachSpawnedSession —— 开完分身立刻挂到 cwd 对应的（或调用者所在的）工作区；
//  * reconcileLooseSessions —— 巡检补挂：活着的、未归档的、还没归属的子 agent 会话。
import { archivedSessionIds } from './archive.js'

function registryOf(ctx) {
  try {
    return ctx.get('workspaceRegistry') || null
  } catch {
    return null
  }
}

function sessionIdOf(agent) {
  try {
    return agent && agent.session && agent.session.id ? String(agent.session.id) : null
  } catch {
    return null
  }
}

function cwdOf(ctx, agent) {
  try {
    const header = (agent && agent.session && agent.session.header) || {}
    if (header.cwd) return header.cwd
  } catch {
    /* fall through */
  }
  try {
    const working = ctx.get('workingDirectory')
    if (working && typeof working.get === 'function') return working.get(agent.session) || null
  } catch {
    /* fall through */
  }
  return null
}

async function resolveWorkspace(registry, cwd) {
  if (!cwd || typeof registry.resolveByPath !== 'function') return null
  try {
    return (await registry.resolveByPath(cwd)) || null
  } catch {
    // 目录可能已不存在（realpath 会 reject），这不值得打断流程
    return null
  }
}

/** 开完新会话后调用：挂到 cwd 的工作区；找不到就挂到调用者所在的工作区。 */
export async function attachSpawnedSession(ctx, sessionId, options = {}) {
  const registry = registryOf(ctx)
  if (!registry || typeof registry.list !== 'function' || !sessionId) return null
  const id = String(sessionId)
  let workspaces = []
  try {
    workspaces = registry.list() || []
  } catch {
    return null
  }
  const owner = workspaces.find((workspace) => (workspace.sessionIds || []).includes(id))
  if (owner) return { id: owner.id, title: owner.title, already: true }
  let target = await resolveWorkspace(registry, options.cwd)
  if (!target && options.callerSessionId) {
    target = workspaces.find((workspace) => (workspace.sessionIds || []).includes(String(options.callerSessionId))) || null
  }
  if (!target || typeof target.attachSession !== 'function') return null
  try {
    await target.attachSession(id)
  } catch {
    return null
  }
  return { id: target.id, title: target.title, already: false }
}

/** 巡检：把还没归属工作区的活会话补挂上（会话没挂工作区在 GUI 里就是"看不见"）。 */
export async function reconcileLooseSessions(ctx, store) {
  const registry = registryOf(ctx)
  const agents = (() => {
    try {
      const service = ctx.get('agents')
      return service && typeof service.list === 'function' ? service.list() : []
    } catch {
      return []
    }
  })()
  if (!registry || typeof registry.list !== 'function') return 0
  let workspaces = []
  try {
    workspaces = registry.list() || []
  } catch {
    return 0
  }
  const attached = new Set()
  for (const workspace of workspaces) {
    for (const id of workspace.sessionIds || []) attached.add(String(id))
  }
  let archived = new Set()
  try {
    archived = archivedSessionIds(store.root)
  } catch {
    archived = new Set()
  }
  let fixed = 0
  const attach = async (sessionId, cwd) => {
    const target = await resolveWorkspace(registry, cwd)
    if (!target || typeof target.attachSession !== 'function') return false
    try {
      await target.attachSession(sessionId)
      attached.add(sessionId)
      fixed += 1
      return true
    } catch {
      return false
    }
  }
  for (const agent of agents) {
    const sessionId = sessionIdOf(agent)
    if (!sessionId || attached.has(sessionId) || archived.has(sessionId)) continue
    let header = {}
    try {
      header = (agent.session && agent.session.header) || {}
    } catch {
      header = {}
    }
    // 子 agent（subagent/workflow 内部会话）不该出现在左侧栏
    if (header.origin === 'subagent') continue
    await attach(sessionId, cwdOf(ctx, agent))
  }

  // 冷会话（没在跑的）不会出现在 agents.list() 里，用持久化快照补：它同时给出
  // cwd 和 origin，还顺带确认"这个会话真的存在"，不会把已删会话挂进工作区。
  const persistence = (() => {
    try {
      return ctx.get('sessionPersistence') || null
    } catch {
      return null
    }
  })()
  if (persistence && typeof persistence.stat === 'function' && typeof store.cards === 'function') {
    let items = {}
    try {
      items = (store.cards() || {}).items || {}
    } catch {
      items = {}
    }
    let checked = 0
    for (const card of Object.values(items)) {
      if (!card || !card.id || checked >= 200) continue
      const sessionId = String(card.id)
      if (attached.has(sessionId) || archived.has(sessionId)) continue
      checked += 1
      let snapshot = undefined
      try {
        snapshot = await persistence.stat(sessionId)
      } catch {
        snapshot = undefined
      }
      const header = (snapshot && snapshot.header) || null
      if (!header || header.origin === 'subagent' || !header.cwd) continue
      await attach(sessionId, header.cwd)
    }
  }
  return fixed
}
