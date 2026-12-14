// 审批转发：下级会话被沙箱/权限挡住时，把审批请求沿「上级链」送到根会话
// （任务的真正发出层），由用户在根会话的面板里用按钮决定；根会话如果是 QQ，
// 它会照常把请求文字转述进 QQ，用户在 QQ 回一句，根会话用 circle_approve 结单。
//
// 与 qqbot 的 approval-channel 同构：抢占 approval/request 瀑布的 answerer，
// 把 Promise park 在内存里（pending Map），面板/工具通过 `/circle approve` 或
// `circle_approve` 结单。没有命中、或请求方本来就没有上级时，一律 next() 交回
// 宿主默认的审批弹窗，绝不干扰别的插件。
import fs from 'node:fs'
import path from 'node:path'
import { archivedSessionIds } from './archive.js'
import { displayOf, newMessageId, pairKey } from './core.js'
import { deliver, pushInbox } from './deliver.js'

/**
 * 排查用：approval handler 的每条早退分支都留一行，写到卡片目录下，方便事后对时间线。
 * 默认关闭；`/circle config trace on`（settings.json 的 `approvalTrace: true`）才落盘。
 */
function trace(store, text) {
  try {
    const settings = store.settings() || {}
    if (settings.approvalTrace !== true) return
    fs.appendFileSync(path.join(store.root, 'approval-debug.log'), `${new Date().toISOString()} ${text}\n`)
  } catch {
    /* 排查日志失败不影响审批 */
  }
}

const pending = new Map() // approvalId -> { record, resolve }
const MAX_HOPS = 6
const SAFETY_MS = 12 * 60 * 60 * 1000 // 12h 兜底，防止插件重载把 turn 永远挂住
// 派活消息的固定尾巴（core.js formatMessage 生成）：用来判断"这一轮是不是在干上级派的活"。
const TASK_TURN_MARK = '（工作 · 任务：'

export function approvalConfig(store) {
  const s = store.settings() || {}
  const fallback =
    s.approvalFallback === 'native' || s.approvalFallback === 'reject' ? s.approvalFallback : 'wait'
  const timeoutMs = Number(s.approvalTimeoutMs) > 0 ? Number(s.approvalTimeoutMs) : 5 * 60 * 1000
  return {
    forward: s.approvalForward !== false,
    taskTurnsOnly: s.approvalTaskTurnsOnly !== false,
    fallback,
    timeoutMs
  }
}

function cardsOf(store) {
  return store.cards().items
}

/** `id` 的上级：工作关系（非休眠）里 superiorId 落在对方身上的那一端。 */
export function superiorOf(store, id) {
  const relations = store.relations()
  let best = null
  let bestAt = -1
  for (const [key, rel] of Object.entries(relations)) {
    if (!rel || rel.mode !== 'work' || rel.dormant || !rel.superiorId) continue
    const parts = String(key).split('|')
    if (parts.length !== 2 || !parts.includes(id)) continue
    const other = parts[0] === id ? parts[1] : parts[0]
    if (rel.superiorId === other) {
      const at = Number(rel.updatedAt) || 0
      if (at >= bestAt) {
        best = other
        bestAt = at
      }
    }
  }
  return best
}

/** 从 fromId 沿上级链走到根；归档的节点跳过（若最顶层已归档，则停在最后一个未归档上级或返回 null）。 */
export function routeToRoot(store, fromId, taskId = null) {
  const archived = archivedSessionIds(store.root)
  const cards = cardsOf(store)
  const relations = store.relations()
  const tasks = (store.tasks && store.tasks().items) || {}
  const visited = new Set([fromId])
  const via = []
  let cur = fromId
  let curTask = taskId ? tasks[String(taskId).trim().toUpperCase()] || null : null
  for (let i = 0; i < MAX_HOPS; i++) {
    let sup = null
    if (curTask && curTask.to === cur && curTask.from && curTask.from !== cur) {
      const rel = relations[pairKey(cur, curTask.from)]
      if (rel && rel.mode === 'work' && !rel.dormant && rel.superiorId === curTask.from) {
        sup = curTask.from
      }
    }
    if (!sup) sup = superiorOf(store, cur)
    if (!sup || visited.has(sup) || !cards[sup]) break
    visited.add(sup)
    curTask = curTask && curTask.parentId ? tasks[curTask.parentId] || null : null
    cur = sup
    if (archived.has(sup)) continue
    via.push(sup)
  }
  return { rootId: via.length ? via[via.length - 1] : null, via }
}

function sessionEventsOf(agent) {
  const session = agent && agent.session
  if (!session) return []
  try {
    if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
    if (typeof session.ownEvents === 'function') return session.ownEvents()
  } catch {
    /* fall through to legacy shape */
  }
  return Array.isArray(session.events) ? session.events : []
}

function previewLines(text, maxLines = 12, maxChars = 600) {
  const lines = String(text).split(/\r?\n/)
  const head = lines.slice(0, maxLines).join('\n')
  return head.length > maxChars ? `${head.slice(0, maxChars)}…` : head
}

/** 审批请求里不带参数：按 callId 回查这次工具调用的参数，取回被 gate 的具体操作。 */
export function describeCall(req) {
  const empty = { summary: null, detail: null }
  try {
    const callId = req && req.callId
    if (!callId) return empty
    const events = sessionEventsOf(req.agent)
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (!event || event.type !== 'tool/call') continue
      const data = event.data || {}
      if (data.callId !== callId) continue
      const tool = String(data.name || req.toolName || '工具')
      let args = data.arguments ?? data.input ?? data.args
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args)
        } catch {
          return { summary: String(args).slice(0, 200), detail: previewLines(args) }
        }
      }
      if (!args || typeof args !== 'object') return { summary: tool, detail: null }
      const command = args.command ?? args.cmd ?? args.script ?? args.bash ?? args.ps
      if (command) {
        const text = String(command)
        return { summary: text.split(/\r?\n/)[0].slice(0, 200), detail: previewLines(text) }
      }
      const path = args.file_path ?? args.path ?? args.filePath
      if (path) {
        const body = args.content ?? args.new_string ?? args.new_text ?? args.text ?? args.old_string
        return {
          summary: `${tool} → ${String(path)}`,
          detail: body == null ? null : previewLines(String(body))
        }
      }
      return { summary: tool, detail: previewLines(JSON.stringify(args)) }
    }
  } catch {
    /* extraction is best effort */
  }
  return empty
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
      detail: a.detail || null,
      reason: a.reason || null,
      via: (a.via || []).map((id) => (cards[id] ? cards[id].shortId : id)),
      taskId: a.taskId || null,
      alive: pending.has(a.id),
      createdAt: new Date(a.createdAt).toISOString(),
      expiresInMs: a.expiresAt ? Math.max(0, a.expiresAt - Date.now()) : null
    }))
}

/** 把一条 user/message 事件的 content 拼成纯文本（DSH 里 content 可能是字符串或分块数组）。 */
function messageText(data) {
  const content = data && data.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = []
    for (const part of content) {
      if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    }
    if (parts.length) return parts.join('\n')
  }
  return null
}

/**
 * 这一轮是不是"在干上级派来的活"？
 *
 * 审批转发只该接力**任务链上的工作**：上级派活 → 下级做事被挡 → 转发到任务发出层。
 * 如果下级会话只是用户在跟它聊天（用户自己发的消息），审批就该回到它自己的原生弹窗，
 * 不该越级惊动根会话。判定：本轮最后一条"真正的"用户消息是人设圈派活消息（带任务尾巴）。
 *
 * 新版 DSH（0.3.0-rc.2 起）会在用户消息之后追加若干条 `<system-reminder>` 的 user/message
 * （会话上下文、PTC 环境、技能目录、时间采样……）。它们不是人发的消息，必须跳过；
 * 否则会误判成"用户自己在聊天"，审批就被交回原生弹窗停在下级那里。
 */
function isHostInjectedMessage(text) {
  if (typeof text !== 'string') return false
  const head = text.trimStart()
  return head.startsWith('<system-reminder>') || head.startsWith('<system_reminder>')
}

export function taskTurnOf(req) {
  try {
    // 宿主的 Session 没有 `.events` 字段（那是持久化快照上的），要用方法取：
    // snapshotEvents() 是当前全部已提交事件，ownEvents() 是只有本会话自己产的。
    const session = req && req.agent && req.agent.session
    const events =
      (session && typeof session.snapshotEvents === 'function' && session.snapshotEvents()) ||
      (session && typeof session.ownEvents === 'function' && session.ownEvents()) ||
      (session && session.events) ||
      []
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (!event || event.type !== 'user/message') continue
      const text = messageText(event.data)
      if (text == null) continue
      if (isHostInjectedMessage(text)) continue
      if (!text.startsWith('[人设圈 · ') || !text.includes(TASK_TURN_MARK)) return null
      const match = text.match(/任务 (T\d+)/)
      return { taskId: match ? match[1] : null }
    }
  } catch {
    /* 读不到事件就当不是任务轮：宁可回原生弹窗，也不要越级打扰根会话 */
  }
  return null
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

function approvalText({ id, fromCard, req, call, cfg, taskId }) {
  const lines = [
    `[人设圈 · 审批] ${displayOf(fromCard)} 的工作${taskId ? `（任务 ${taskId}）` : ''}被挡在审批上：${req.toolName || '工具调用'}`,
    call && call.summary ? `操作：${call.summary}` : null,
    call && call.detail && call.detail !== call.summary ? `具体内容：\n${call.detail}` : null,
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
      trace(store, `entry agent=${req && req.agent && req.agent.id} tool=${req && req.toolName} cfg=${JSON.stringify(cfg)}`)
      if (!cfg.forward) {
        trace(store, 'skip: forward off')
        return next()
      }
      const agent = req && req.agent
      if (!agent || !agent.id) {
        trace(store, 'skip: no agent')
        return next()
      }
      if (archivedSessionIds(store.root).has(agent.id)) {
        trace(store, 'skip: archived session')
        return next()
      }
      const cards = cardsOf(store)
      const me = cards[agent.id]
      if (!me) {
        trace(store, 'skip: no card for agent')
        return next()
      }
      // 只转发"任务链上的工作"：用户自己在这条对话框里聊出来的审批，交回宿主原生弹窗。
      const turn = taskTurnOf(req)
      const route = routeToRoot(store, me.id, turn && turn.taskId)
      trace(store, `route from=${me.shortId} root=${route.rootId} via=${JSON.stringify(route.via)}`)
      if (!route.rootId || !cards[route.rootId]) {
        trace(store, 'skip: no root card')
        return next()
      }
      if (cfg.taskTurnsOnly && !turn) {
        trace(store, `skip: not a task turn (turnsOnly) agent=${me.shortId}`)
        log(ctx, 'info', `[persona-circle] 审批来自 ${me.shortId} 的非任务轮（用户对话），不转发`)
        return next()
      }
      trace(store, `is task turn ${JSON.stringify(turn)}`)

      const approvals = store.approvals()
      const dup = Object.values(approvals.items).find(
        (a) => a.status === 'pending' && a.fromId === me.id && req.callId && a.callId === req.callId
      )
      if (dup) {
        trace(store, 'skip: duplicate pending')
        return next()
      }

      const id = `A${approvals.next || 1}`
      approvals.next = (approvals.next || 1) + 1
      const call = describeCall(req)
      const record = {
        id,
        fromId: me.id,
        rootId: route.rootId,
        via: route.via,
        taskId: turn && turn.taskId ? turn.taskId : null,
        toolName: req.toolName || null,
        callId: req.callId || null,
        command: call.summary,
        detail: call.detail,
        reason: req.reason || req.displayReason || null,
        createdAt: Date.now(),
        expiresAt: cfg.fallback === 'wait' ? null : Date.now() + cfg.timeoutMs,
        status: 'pending'
      }
      approvals.items[id] = record
      store.saveApprovals(approvals)
      trace(store, `claim ${id} from=${me.shortId} root=${route.rootId}`)

      // 通知根会话（若根在 QQ，这一步会让它把请求转述进 QQ）。
      const msg = {
        id: newMessageId(),
        from: me.id,
        to: route.rootId,
        kind: 'approval',
        approvalId: id,
        body: approvalText({ id, fromCard: me, req, call, cfg, taskId: record.taskId }),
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
        let settled = false
        let fallbackTimer = null
        let safetyTimer = null
        const signal = req && req.signal
        const onAbort = () => finish('@aborted')
        const finish = (value) => {
          if (settled) return
          settled = true
          if (fallbackTimer) clearTimeout(fallbackTimer)
          if (safetyTimer) clearTimeout(safetyTimer)
          if (signal && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onAbort)
          }
          resolve(value)
        }
        pending.set(id, { record, resolve: finish })
        if (signal) {
          if (signal.aborted) {
            finish('@aborted')
            return
          }
          if (typeof signal.addEventListener === 'function') {
            signal.addEventListener('abort', onAbort, { once: true })
          }
        }
        if (cfg.fallback !== 'wait') {
          // 这个 timer 必须保持 ref：否则宿主空闲时 event loop 可能直接退出，
          // 审批就永远悬着了。
          fallbackTimer = setTimeout(() => finish(cfg.fallback === 'reject' ? 'rejected' : '@native'), cfg.timeoutMs)
        }
        safetyTimer = setTimeout(() => finish('@native'), SAFETY_MS)
        if (safetyTimer && typeof safetyTimer.unref === 'function') safetyTimer.unref()
      })
      pending.delete(id)

      // 记账：面板与日志都看得到结果。
      const latest = store.approvals()
      const stored = latest.items[id]
      if (stored && stored.status === 'pending') {
        stored.status =
          outcome === 'allowed-once'
            ? 'allowed'
            : outcome === 'rejected'
              ? 'rejected'
              : outcome === '@aborted'
                ? 'cancelled'
                : 'expired'
        stored.decidedAt = Date.now()
        stored.decision = outcome
        store.saveApprovals(latest)
      }
      log(ctx, 'info', `[persona-circle] 审批 ${id}（${me.shortId} → ${route.rootId}）结果 ${outcome}`)
      trace(store, `decided ${id} ${outcome}`)
      if (outcome === '@aborted') return 'unavailable'
      if (outcome === '@native') return next()
      return outcome
    } catch (error) {
      trace(store, `error ${String((error && error.message) || error)}`)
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
