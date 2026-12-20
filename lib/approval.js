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

/* ---------------------------------------------- QQ 原生审批通道（qqbot 联动） */
// 审批的受理人（rootId）若是 QQ 绑定的会话，就不发人设圈审批信，而是把请求「代发」进
// approval/request 瀑布里：我们的 handler 见到代理请求立即 next()，排在后面的 qqbot
// approval-channel 认领它并在 QQ 发出带按钮的原生审批卡片（手机可点）。点了按钮
// outcome 直接回到这里。QQ 通道接不住（返回 unavailable / 抛错）时回退到人设圈审批信。
const qqProxyRequests = new WeakSet()

/** qqbot 把「QQ 发送目标 → DSH 会话」记在 ~/.dsh-qqbot/model-prefs.json 的 sessionIds 里。 */
export function isQQBoundSession(store, sessionId) {
  try {
    const home = process.env.USERPROFILE || process.env.HOME || ''
    if (!home) return false
    const file = path.join(home, '.dsh-qqbot', 'model-prefs.json')
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const map = data && data.sessionIds
    if (!map || typeof map !== 'object') return false
    return Object.values(map).some((v) => v === sessionId)
  } catch {
    return false
  }
}

/** 造一个「看起来是目标会话发的」代理请求给 qqbot 的 approval channel 认领。 */
export function buildQQProxyRequest(req, route, record) {
  const text = [record.command || null, record.detail && record.detail !== record.command ? record.detail : null]
    .filter(Boolean)
    .join('\n')
  const events =
    req.callId && text
      ? [{ type: 'tool/call', data: { callId: req.callId, arguments: JSON.stringify({ command: text }) } }]
      : []
  return {
    agent: { id: route.rootId, session: { events } },
    toolName: req.toolName,
    callId: req.callId,
    reason: record.reason || null,
    signal: req.signal
  }
}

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

/* ----------------------------------------------- 审批转交（用户指定的受理人） */
// approval-delegates.json：{ items: { [sessionId]: { toId, priority: 'above' | 'below', updatedAt } } }
// 语义（用户定的）：
//   above 强于工作链 —— A 的审批（任何轮次，含用户自己聊出来的）都交给 B；
//   below 弱于工作链 —— 工作链适用时（任务轮且有工作根，或关闭 tasksonly）走工作链，否则交给 B；
//   无论哪种优先级，显式转交都强于 QQ 连接（qqbot 的 approval channel）。

export function delegateOf(store, sessionId) {
  const items = (store.approvalDelegates && store.approvalDelegates().items) || {}
  const raw = items[sessionId]
  if (!raw || typeof raw !== 'object' || !raw.toId || raw.toId === sessionId) return null
  return {
    toId: raw.toId,
    priority: raw.priority === 'above' ? 'above' : 'below',
    updatedAt: Number(raw.updatedAt) || 0
  }
}

/** 有效目标：对方有名片、没归档、不是自己；失效的目标视作未设置。 */
export function resolvedDelegateOf(store, sessionId) {
  const raw = delegateOf(store, sessionId)
  if (!raw) return null
  if (!cardsOf(store)[raw.toId]) return null
  if (archivedSessionIds(store.root).has(raw.toId)) return null
  return raw
}

/** 设置/取消转交：toId 为 null 时取消。priority: 'above' | 'below'。 */
export function setDelegate(store, sessionId, toId, priority = 'below') {
  const data = store.approvalDelegates()
  if (!toId) {
    delete data.items[sessionId]
    store.saveApprovalDelegates(data)
    return null
  }
  const p = priority === 'above' ? 'above' : 'below'
  data.items[sessionId] = { toId, priority: p, updatedAt: Date.now() }
  store.saveApprovalDelegates(data)
  return data.items[sessionId]
}

/** 面板/命令用视图：目标失效也如实返回，方便 UI 提示。 */
export function viewDelegate(store, sessionId) {
  const raw = delegateOf(store, sessionId)
  if (!raw) return null
  const target = cardsOf(store)[raw.toId]
  return {
    toId: raw.toId,
    shortId: target ? target.shortId : raw.toId,
    nickname: target ? target.nickname : raw.toId,
    priority: raw.priority,
    valid: Boolean(target) && !archivedSessionIds(store.root).has(raw.toId)
  }
}

/**
 * 选这条审批的受理人：
 *   返回 { rootId, via, kind: 'work' | 'delegate' }；返回 null 表示不拦（交给后面的 answerer）。
 */
export function chooseApprovalRoute(store, fromId, { turn = null, cfg } = {}) {
  const cards = cardsOf(store)
  const work = routeToRoot(store, fromId, turn && turn.taskId)
  const workApplies = Boolean(work.rootId && cards[work.rootId]) && (Boolean(turn) || !cfg.taskTurnsOnly)
  const delegate = resolvedDelegateOf(store, fromId)
  if (delegate && delegate.priority === 'above') {
    return { rootId: delegate.toId, via: [delegate.toId], kind: 'delegate' }
  }
  if (workApplies) return { rootId: work.rootId, via: work.via, kind: 'work' }
  if (delegate) return { rootId: delegate.toId, via: [delegate.toId], kind: 'delegate' }
  return null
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
      routeKind: a.routeKind || 'work',
      channel: a.channel || 'circle',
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

function approvalText({ id, fromCard, req, call, cfg, taskId, routeKind }) {
  const head =
    routeKind === 'delegate'
      ? `${displayOf(fromCard)} 把审批转交给了你：${req.toolName || '工具调用'}${taskId ? `（任务 ${taskId}）` : ''}`
      : `${displayOf(fromCard)} 的工作${taskId ? `（任务 ${taskId}）` : ''}被挡在审批上：${req.toolName || '工具调用'}`
  const lines = [
    `[人设圈 · 审批] ${head}`,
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

function approvalHooks(ctx) {
  try {
    const events = ctx && ctx.events
    const hooks = events && events._hooks && events._hooks['approval/request']
    return Array.isArray(hooks) ? hooks : null
  } catch {
    return null
  }
}

function installApprovals({ ctx, store, log }) {
  let ourHook = null
  const handler = async (req, next) => {
    let claimed = false
    try {
      if (req && typeof req === 'object' && qqProxyRequests.has(req)) {
        trace(store, 'pass-through: qq native proxy request')
        return next()
      }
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
      // 选受理人：显式「审批转交」（用户设置）优先于规则；否则只转发"任务链上的工作"，
      // 用户自己在这条对话框里聊出来的审批交回宿主原生弹窗。详见 chooseApprovalRoute。
      const turn = taskTurnOf(req)
      const route = chooseApprovalRoute(store, me.id, { turn, cfg })
      trace(
        store,
        `route from=${me.shortId} turn=${JSON.stringify(turn)} -> ${
          route ? `${route.kind} root=${route.rootId} via=${JSON.stringify(route.via)}` : 'none'
        }`
      )
      if (!route) {
        trace(store, 'skip: no route')
        return next()
      }

      // 受理人是 QQ 绑定的会话（qqbot 的 model-prefs.json 有映射）：先尝试走 QQ 原生审批卡片。
      // 不靠源码指纹探测 qqbot 是否在线——cordis 的 ctx.on() 会用 ctx.reflect.bind() 包一层
      // listener，hook.callback 的源码里看不到原函数的标识符，指纹永远匹配不上。
      // 改为直接派发代理请求：qqbot 的 answerer 认领会返回按钮结果；没人认领就得到
      // 'unavailable'，此时自动回退到人设圈审批信。
      const qqBound = isQQBoundSession(store, route.rootId)
      const useQQ = qqBound
      trace(store, `qq route root=${route.rootId} bound=${qqBound} hooks=${(approvalHooks(ctx) || []).length} -> ${useQQ ? 'qq-attempt' : 'circle'}`)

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
        via: route.kind === 'delegate' ? [] : route.via,
        routeKind: route.kind,
        channel: useQQ ? 'qq' : 'circle',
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

      // 通知根会话（人设圈审批信 / 中间层 passive notice）。QQ 原生模式下不发信
      // （由 QQ 卡片承载），只有 QQ 通道接不住时才回退到这里。
      const sendCircleNotice = async () => {
        const msg = {
          id: newMessageId(),
          from: me.id,
          to: route.rootId,
          kind: 'approval',
          approvalId: id,
          body: approvalText({ id, fromCard: me, req, call, cfg, taskId: record.taskId, routeKind: route.kind }),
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
      }

      let pendingNative = useQQ
      if (!pendingNative) await sendCircleNotice()
      else trace(store, `qq native route root=${route.rootId}`)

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

        // QQ 原生审批：把请求「代发」进 approval/request 瀑布，交给排在后面的 qqbot
        // approval-channel 认领（发 QQ 卡片 + 挂起按钮）。点按钮的 outcome 回到这里。
        const fallbackToCircle = (why) => {
          trace(store, `qq native unavailable (${why}) — fallback to circle letter`)
          if (settled) return
          try {
            record.channel = 'circle'
            const cur = store.approvals()
            if (cur.items[id]) {
              cur.items[id].channel = 'circle'
              store.saveApprovals(cur)
            }
          } catch {
            /* 回退标记失败不影响发信 */
          }
          sendCircleNotice().catch(() => {})
        }
        if (pendingNative) {
          pendingNative = false
          try {
            const proxy = buildQQProxyRequest(req, route, record)
            qqProxyRequests.add(proxy)
            const native = ctx.waterfall('approval/request', proxy, () => Promise.resolve('unavailable'))
            Promise.resolve(native).then(
              (res) => {
                trace(store, `qq native outcome ${String(res)}`)
                if (settled) return
                if (res === 'allowed-once' || res === 'rejected' || res === 'cancelled') finish(res)
                else fallbackToCircle(String(res))
              },
              (err) => fallbackToCircle(String((err && err.message) || err))
            )
          } catch (err) {
            fallbackToCircle(String((err && err.message) || err))
          }
        }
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
              : outcome === '@aborted' || outcome === 'cancelled'
                ? 'cancelled'
                : 'expired'
        stored.decidedAt = Date.now()
        stored.decision = outcome
        if (!stored.decidedBy && (outcome === 'allowed-once' || outcome === 'rejected')) stored.decidedBy = route.rootId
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
    ctx.effect(() => {
      const dispose = ctx.on('approval/request', handler, { prepend: true })
      // prepend 是 unshift：刚注册完，数组第 0 位就是我们。
      try {
        const list = approvalHooks(ctx)
        if (list && list[0]) ourHook = list[0]
      } catch {
        /* identity is best effort */
      }
      return dispose
    })
  } catch (error) {
    log(ctx, 'warn', `[persona-circle] 无法接管 approval/request: ${String((error && error.message) || error)}`)
  }

  // 「审批转交必定强于 QQ 连接」：qqbot 的 approval channel 在 profile 里排在我们之后加载，
  // 又用 prepend 注册，会排到 waterfall 更外层，把 QQ 绑定会话的审批先截走。cordis 每次
  // 调度事件前会同步 emit('internal/dispatch', type, name, args, thisArg)，趁这一刻把我们的
  // hook 挪回数组首位，保证最先认领；不归我们管的请求照常 next() 交还给后面的 answerer。
  try {
    ctx.effect(() =>
      ctx.on('internal/dispatch', (type, name) => {
        if (name !== 'approval/request') return
        try {
          if (!ourHook || ourHook.removed) return
          const list = approvalHooks(ctx)
          if (!list) return
          const idx = list.indexOf(ourHook)
          if (idx > 0) {
            list.splice(idx, 1)
            list.unshift(ourHook)
          }
        } catch {
          /* best effort */
        }
      })
    )
  } catch (error) {
    log(ctx, 'warn', `[persona-circle] 无法注册审批优先级钩子: ${String((error && error.message) || error)}`)
  }
}

export { installApprovals }
