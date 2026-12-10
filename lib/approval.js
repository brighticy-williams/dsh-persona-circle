// 审批转发：下级会话被沙箱/权限挡住时，把审批请求沿「上级链」送到根会话
// （任务的真正发出层），由用户在根会话的面板里用按钮决定；根会话如果是 QQ，
// 它会照常把请求文字转述进 QQ，用户在 QQ 回一句，根会话用 circle_approve 结单。
//
// 与 qqbot 的 approval-channel 同构：抢占 approval/request 瀑布的 answerer，
// 把 Promise park 在内存里（pending Map），面板/工具通过 `/circle approve` 或
// `circle_approve` 结单。没有命中、或请求方本来就没有上级时，一律 next() 交回
// 宿主默认的审批弹窗，绝不干扰别的插件。
import { archivedSessionIds } from './archive.js'
import { displayOf, newMessageId } from './core.js'
import { deliver, pushInbox } from './deliver.js'

const pending = new Map() // approvalId -> { record, resolve }
const MAX_HOPS = 6
const SAFETY_MS = 12 * 60 * 60 * 1000 // 12h 兜底，防止插件重载把 turn 永远挂住

export function approvalConfig(store) {
  const s = store.settings() || {}
  const fallback =
    s.approvalFallback === 'native' || s.approvalFallback === 'reject' ? s.approvalFallback : 'wait'
  const timeoutMs = Number(s.approvalTimeoutMs) > 0 ? Number(s.approvalTimeoutMs) : 5 * 60 * 1000
  return { forward: s.approvalForward !== false, fallback, timeoutMs }
}

function cardsOf(store) {
  return store.cards().items
}

/** `id` 的上级：工作关系里 superiorId 落在对方身上的那一端。 */
export function superiorOf(store, id) {
  const relations = store.relations()
  for (const [key, rel] of Object.entries(relations)) {
    if (!rel || rel.mode !== 'work' || !rel.superiorId) continue
    const parts = String(key).split('|')
    if (parts.length !== 2 || !parts.includes(id)) continue
    const other = parts[0] === id ? parts[1] : parts[0]
    if (rel.superiorId === other) return other
  }
  return null
}

/** 从 fromId 沿上级链走到根；归档的中间节点跳过（它的上级仍可能活着）。 */
export function routeToRoot(store, fromId) {
  const archived = archivedSessionIds(store.root)
  const cards = cardsOf(store)
  const visited = new Set([fromId])
  const via = []
  let cur = fromId
  for (let i = 0; i < MAX_HOPS; i++) {
    const sup = superiorOf(store, cur)
    if (!sup || visited.has(sup) || !cards[sup]) break
    visited.add(sup)
    if (archived.has(sup)) {
      cur = sup
      continue
    }
    via.push(sup)
    cur = sup
  }
  return { rootId: cur === fromId ? null : cur, via }
}

/** 审批请求里不带参数：按 callId 回查这次工具调用的参数，取回被 gate 的命令。 */
function commandOf(req) {
  try {
    const callId = req && req.callId
    if (!callId) return null
    const events = (req.agent && req.agent.session && req.agent.session.events) || []
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (!event || event.type !== 'tool/call') continue
      const data = event.data || {}
      if (data.callId !== callId) continue
      let args = data.arguments
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args)
        } catch {
          return String(args).slice(0, 500)
        }
      }
      if (args && typeof args === 'object') {
        const pick = args.command || args.cmd || args.bash || args.script || args.path || args.file_path
        if (pick) return String(pick).slice(0, 500)
        return JSON.stringify(args).slice(0, 500)
      }
      return null
    }
  } catch {
    /* command extraction is best effort */
  }
  return null
}

/** 根会话的待审批列表（面板用）。 */
export function pendingFor(store, sessionId) {
  const approvals = store.approvals()
  const cards = cardsOf(store)
  return Object.values(approvals.items)
    .filter((a) => a.status === 'pending' && a.rootId === sessionId)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((a) => ({
      id: a.id,
      from: cards[a.fromId] ? displayOf(cards[a.fromId]) : a.fromId,
      fromId: a.fromId,
      toolName: a.toolName || null,
      command: a.command || null,
      reason: a.reason || null,
      via: (a.via || []).map((id) => (cards[id] ? cards[id].shortId : id)),
      alive: pending.has(a.id),
      createdAt: new Date(a.createdAt).toISOString(),
      expiresInMs: a.expiresAt ? Math.max(0, a.expiresAt - Date.now()) : null
    }))
}

/**
 * 结掉一条审批。decision: 'allow' | 'deny'。
 * 只有根会话（或显式传给它的用户指令）能结单。
 */
export function decideApproval(store, sessionId, id, decision) {
  const approvals = store.approvals()
  const record = approvals.items[id]
  if (!record) throw new Error(`没有这条审批：${id}`)
  if (record.rootId !== sessionId) throw new Error('只有该审批所在的根会话才能决定它')
  if (record.status !== 'pending') throw new Error(`审批 ${id} 已经${record.status === 'allowed' ? '允许' : record.status === 'rejected' ? '拒绝' : '结束'}过了`)
  const outcome = decision === 'allow' ? 'allowed-once' : 'rejected'
  record.status = decision === 'allow' ? 'allowed' : 'rejected'
  record.decidedAt = Date.now()
  record.decidedBy = sessionId
  store.saveApprovals(approvals)
  const entry = pending.get(id)
  if (entry) {
    pending.delete(id)
    entry.resolve(outcome)
  }
  return { id, decision, live: Boolean(entry), record }
}

function approvalText({ id, fromCard, req, command, cfg }) {
  const lines = [
    `[人设圈 · 审批] ${displayOf(fromCard)} 的工作被挡在审批上：${req.toolName || '工具调用'}`,
    command ? `命令：${command}` : null,
    req.reason ? `原因：${req.reason}` : req.displayReason ? `原因：${req.displayReason}` : null,
    `审批编号：${id}`,
    '请你把这条请求原样转述给用户并等用户决定，不要自行放行或替用户决定。',
    '用户同意后调用 circle_approve(id="' + id + '", decision="allow")；拒绝用 decision="deny"。',
    cfg.fallback === 'wait'
      ? '超时策略：等待（不会自动放行，也不会回落到原生弹窗）。'
      : `超时策略：${cfg.fallback === 'native' ? '回落到原生弹窗' : '自动拒绝'}（${Math.round(cfg.timeoutMs / 1000)} 秒）。`
  ]
  return lines.filter(Boolean).join('\n')
}

function installApprovals({ ctx, store, log }) {
  const handler = async (req, next) => {
    let claimed = false
    try {
      const cfg = approvalConfig(store)
      if (!cfg.forward) return next()
      const agent = req && req.agent
      if (!agent || !agent.id) return next()
      if (archivedSessionIds(store.root).has(agent.id)) return next()
      const cards = cardsOf(store)
      const me = cards[agent.id]
      if (!me) return next()
      const route = routeToRoot(store, me.id)
      if (!route.rootId || !cards[route.rootId]) return next()

      const approvals = store.approvals()
      const dup = Object.values(approvals.items).find(
        (a) => a.status === 'pending' && a.fromId === me.id && req.callId && a.callId === req.callId
      )
      if (dup) return next()

      const id = `A${approvals.next || 1}`
      approvals.next = (approvals.next || 1) + 1
      const command = commandOf(req)
      const record = {
        id,
        fromId: me.id,
        rootId: route.rootId,
        via: route.via,
        toolName: req.toolName || null,
        callId: req.callId || null,
        command,
        reason: req.reason || req.displayReason || null,
        createdAt: Date.now(),
        expiresAt: cfg.fallback === 'wait' ? null : Date.now() + cfg.timeoutMs,
        status: 'pending'
      }
      approvals.items[id] = record
      store.saveApprovals(approvals)

      // 通知根会话（若根在 QQ，这一步会让它把请求转述进 QQ）。
      const msg = {
        id: newMessageId(),
        from: me.id,
        to: route.rootId,
        kind: 'approval',
        approvalId: id,
        body: approvalText({ id, fromCard: me, req, command, cfg }),
        createdAt: Date.now(),
        readAt: null
      }
      pushInbox(store, route.rootId, msg)
      try {
        await deliver({ ctx, store }, me, msg, { signal: req.signal })
      } catch {
        /* 投递失败也要继续等：面板仍能看到这条待审批 */
      }

      // 中间层：被动告知（不唤醒、不要求处理），否则它会以为是自己该批。
      const rootCard = cards[route.rootId]
      for (const midId of route.via.slice(0, -1)) {
        const midMsg = {
          id: newMessageId(),
          from: me.id,
          to: midId,
          kind: 'notice',
          approvalId: id,
          body: `[人设圈 · 审批] 你这条线上的工作在 ${displayOf(me)} 那里被权限挡住（${req.toolName || '工具调用'}），已按层级转交给根会话 ${rootCard ? displayOf(rootCard) : route.rootId} 决定（审批 ${id}）。你不用处理，结果记在 ${id} 里。`,
          createdAt: Date.now(),
          readAt: null
        }
        pushInbox(store, midId, midMsg)
        try {
          await deliver({ ctx, store }, me, midMsg, { wake: false })
        } catch {
          /* 通知失败不影响审批本身 */
        }
      }

      claimed = true
      const outcome = await new Promise((resolve) => {
        pending.set(id, { record, resolve })
        if (cfg.fallback !== 'wait') {
          // 这个 timer 必须保持 ref：否则宿主空闲时 event loop 可能直接退出，
          // 审批就永远悬着了。
          setTimeout(() => resolve(cfg.fallback === 'reject' ? 'rejected' : '@native'), cfg.timeoutMs)
        }
        const safety = setTimeout(() => resolve('@native'), SAFETY_MS)
        if (typeof safety.unref === 'function') safety.unref()
      })
      pending.delete(id)

      // 记账：面板与日志都看得到结果。
      const latest = store.approvals()
      const stored = latest.items[id]
      if (stored && stored.status === 'pending') {
        stored.status = outcome === 'allowed-once' ? 'allowed' : outcome === 'rejected' ? 'rejected' : 'expired'
        stored.decidedAt = Date.now()
        stored.decision = outcome
        store.saveApprovals(latest)
      }
      log(ctx, 'info', `[persona-circle] 审批 ${id}（${me.shortId} → ${route.rootId}）结果 ${outcome}`)
      if (outcome === '@native') return next()
      return outcome
    } catch (error) {
      log(ctx, 'warn', `[persona-circle] 审批转发失败: ${String((error && error.message) || error)}`)
      return claimed ? 'unavailable' : next()
    }
  }

  try {
    ctx.effect(() => ctx.on('approval/request', handler, { prepend: true }))
  } catch (error) {
    log(ctx, 'warn', `[persona-circle] 无法接管 approval/request: ${String((error && error.message) || error)}`)
  }
}

export { installApprovals }
