// Tool surface: circle_list / send / inbox / profile / impression /
// relation / spawn_clone / task.
import { CONFIG } from './config.js'
import {
  KIND_LABEL,
  capSnapshot,
  createCardFor,
  describeCapabilities,
  displayOf,
  emptyRelation,
  ensureCard,
  getRelation,
  isWork,
  modelOf,
  newMessageId,
  pairKey,
  parseModelSelection,
  resolvePeer,
  viewCapabilities
} from './core.js'
import { archivedSessionIds } from './archive.js'
import { decideApproval, pendingFor } from './approval.js'
import { deliver, pushInbox } from './deliver.js'
import { isPending } from './messages.js'
import { copySessionPersona, readPersonaStatus } from './persona.js'
import { refreshSomeCold, scanSessions, workspaceLabel } from './scan.js'
import { createTask, findTask, settleForReport, settleTask, taskRows } from './tasks.js'
import { escalateAfterSettle } from './escalate.js'
import { attachSpawnedSession } from './workspace.js'
import { inheritDialog } from './inherit.js'

const renderJson = (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

function logWarn(ctx, message) {
  try {
    if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(`[persona-circle] ${message}`)
  } catch {
    /* 日志失败不影响主流程 */
  }
}

const OBJECT_OUTPUT = { schema: { type: 'object', additionalProperties: true }, render: renderJson }

function ownAgent(exec) {
  const agent = exec && exec.agent
  if (!agent || !agent.id) throw new Error('本工具只能在某个会话内调用')
  const header = (agent.session && agent.session.header) || {}
  if (header.origin === 'subagent') {
    throw new Error('子代理会话不参与人设圈（只有独立的对话框才能互相通讯）')
  }
  return agent
}

function clampBody(text) {
  const body = String(text == null ? '' : text)
  if (!body.trim()) throw new Error('正文不能为空')
  if (body.length > CONFIG.maxSendChars) return body.slice(0, CONFIG.maxSendChars) + '…（已截断）'
  return body
}

export function buildTools({ ctx, store }) {
  const tools = []

  /* ---------------------------------------------------------------- list */
  tools.push({
    name: 'circle_list',
    description:
      '列出所有对话框（会话）名片：编号、昵称、人设、能力、在线状态、与你之间的关系模式（闲聊/工作）、未读数。也返回你自己的名片信息。',
    parameters: {
      type: 'object',
      properties: {
        includeOffline: { type: 'boolean', description: '是否包含当前离线/未加载的会话，默认 true' }
      },
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      // 跨工作区：把 host 全量会话（不只本工作区）补进通讯录。
      let scan = null
      try {
        scan = await scanSessions(ctx, store)
        await refreshSomeCold(ctx, store, 2)
      } catch {
        /* 扫描失败不影响已有名片 */
      }
      const db = store.cards()
      const relations = store.relations()
      const inbox = store.inbox(me.id)
      const online = new Set()
      try {
        const agents = ctx.get('agents')
        if (agents && typeof agents.list === 'function') {
          for (const a of agents.list()) online.add(a.id)
        }
      } catch {
        /* online detection is best effort */
      }
      // 没跑 agent、但被打开的会话（例如别的工作区的标签页）也算"在线"。
      const loaded = new Set(online)
      try {
        const sessions = ctx.get('sessions')
        if (sessions && typeof sessions.list === 'function') {
          for (const s of sessions.list()) loaded.add(s.id)
        }
      } catch {
        /* best effort */
      }
      const unreadBy = new Map()
      for (const m of inbox) {
        if (!isPending(m)) continue
        unreadBy.set(m.from, (unreadBy.get(m.from) || 0) + 1)
      }
      const includeOffline = args.includeOffline !== false
      // 归档对话框不展示（DSH 的归档列表不在 Host 服务里，见 lib/archive.js）。
      const archived = archivedSessionIds(store.root)
      const peers = Object.values(db.items)
        .filter((c) => c.id !== me.id)
        .filter((c) => !archived.has(c.id))
        .filter((c) => includeOffline || loaded.has(c.id) || online.has(c.id))
        .map((c) => {
          const rel = relations[pairKey(me.id, c.id)] || emptyRelation()
          const superior =
            rel.superiorId === me.id
              ? 'me'
              : rel.superiorId
                ? db.items[rel.superiorId]
                  ? displayOf(db.items[rel.superiorId])
                  : rel.superiorId
                : null
          return {
            shortId: c.shortId,
            nickname: c.nickname,
            persona: c.persona
              ? {
                  name: c.persona.name || null,
                  description: c.persona.description || null,
                  off: c.persona.off === true,
                  resolvedBy: c.persona.resolvedBy || null
                }
              : null,
            capabilities: viewCapabilities(c.capabilities),
            about: (c.capabilities && c.capabilities.about) || null,
            tags: (c.capabilities && Array.isArray(c.capabilities.tags) && c.capabilities.tags) || [],
            note: c.note || null,
            workspace: c.capabilities && c.capabilities.cwd ? workspaceLabel(c.capabilities.cwd) : null,
            live: online.has(c.id),
            cloneOf: c.cloneOf ? (db.items[c.cloneOf] ? db.items[c.cloneOf].shortId : c.cloneOf) : null,
            online: loaded.has(c.id) || online.has(c.id),
            cold: c.cold === true,
            mode: rel.mode,
            dormant: Boolean(rel.dormant),
            superior,
            unread: unreadBy.get(c.id) || 0
          }
        })
        .sort((a, b) => String(a.shortId).localeCompare(String(b.shortId)))
      return {
        me: {
          shortId: me.shortId,
          nickname: me.nickname,
          sessionId: me.id,
          persona: me.persona,
          capabilities: viewCapabilities(me.capabilities),
          note: me.note || null
        },
        peers,
        pendingApprovals: pendingFor(store, me.id),
        totalUnread: inbox.filter(isPending).length,
        discovered: scan && Array.isArray(scan.created) ? scan.created : [],
        remainingToDiscover: scan && typeof scan.remaining === 'number' ? scan.remaining : 0,
        hint: peers.length
          ? '用 circle_send（to 用编号或昵称）发消息；跨工作区的会话也在列表里，发消息会把它唤醒。找"谁会某件事"用 circle_find(need=…)。'
          : '还没有其他对话框名片：对方第一次调用本插件工具时会自动登记。'
      }
    }
  })

  /* ---------------------------------------------------------------- find */
  tools.push({
    name: 'circle_find',
    description:
      '按能力找会话：传 need（例如 "画图"、"跑测试"、"写文档"、"研究 ArXiv"），返回最匹配的几个对话框（编号、能力标签、擅长、人设、在线状态、关系）。匹配范围：能力标签、about、人设名/描述、备注、模式、工作区。没有匹配时会退回按在线优先列出候选。',
    parameters: {
      type: 'object',
      properties: {
        need: { type: 'string', description: '要找的能力/任务关键词，可多个词用空格或逗号分隔' },
        limit: { type: 'integer', description: '返回条数，默认 5，最多 10' },
        onlineOnly: { type: 'boolean', description: '只看在线会话，默认 false' }
      },
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      try {
        await scanSessions(ctx, store)
      } catch {
        /* scanning is best effort */
      }
      const db = store.cards()
      const relations = store.relations()
      const online = new Set()
      try {
        const agents = ctx.get('agents')
        if (agents && typeof agents.list === 'function') for (const a of agents.list()) online.add(a.id)
        const sessions = ctx.get('sessions')
        if (sessions && typeof sessions.list === 'function') for (const s of sessions.list()) online.add(s.id)
      } catch {
        /* best effort */
      }

      const raw = String(args.need == null ? '' : args.need).trim()
      const terms = raw
        .split(/[\s,，、/]+/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
        .slice(0, 8)

      const scored = []
      const archived = archivedSessionIds(store.root)
      for (const card of Object.values(db.items)) {
        if (card.id === me.id) continue
        if (archived.has(card.id)) continue
        const rel = relations[pairKey(me.id, card.id)] || emptyRelation()
        const isOnline = online.has(card.id)
        if (args.onlineOnly === true && !isOnline) continue
        const cap = card.capabilities || {}
        const tags = Array.isArray(cap.tags) ? cap.tags : []
        const haystacks = [
          { weight: 4, text: tags.join(' ') },
          { weight: 3, text: cap.about || '' },
          { weight: 2, text: card.note || '' },
          { weight: 1.5, text: [(card.persona && card.persona.name) || '', (card.persona && card.persona.description) || ''].join(' ') },
          { weight: 1, text: cap.preset || '' },
          { weight: 0.5, text: cap.cwd ? workspaceLabel(cap.cwd) : '' }
        ]
        let score = 0
        const matched = []
        for (const term of terms) {
          for (const hay of haystacks) {
            if (hay.text && String(hay.text).toLowerCase().includes(term)) {
              score += hay.weight
              matched.push(term)
              break
            }
          }
        }
        if (terms.length && score === 0) continue
        scored.push({ card, rel, isOnline, score, matched: [...new Set(matched)] })
      }

      scored.sort((a, b) => (terms.length ? b.score - a.score : Number(b.isOnline) - Number(a.isOnline)))
      const limit = Math.max(1, Math.min(10, Number(args.limit) || 5))
      const picked = scored.slice(0, limit)
      return {
        me: displayOf(me),
        need: raw || null,
        terms,
        matches: picked.map(({ card, rel, isOnline, score, matched }) => ({
          shortId: card.shortId,
          nickname: card.nickname,
          sessionId: card.id,
          score: Number(score.toFixed(2)),
          matched,
          about: (card.capabilities && card.capabilities.about) || null,
          tags: (card.capabilities && Array.isArray(card.capabilities.tags) && card.capabilities.tags) || [],
          persona: card.persona ? { name: card.persona.name || null, off: card.persona.off === true } : null,
          capabilities: viewCapabilities(card.capabilities),
          online: isOnline,
          cold: card.cold === true,
          mode: rel.mode,
          dormant: Boolean(rel.dormant),
          unread: store.inbox(me.id).filter((m) => isPending(m) && m.from === card.id).length
        })),
        hint: picked.length
          ? '找到候选：用 circle_send 直接派活/搭话（闲聊可直接发；工作模式需先用 circle_relation 设上下级，而上下级只能由用户指定）。'
          : '没有匹配的会话。可以先用 circle_list 看看全部名片，或让相关会话用 circle_profile 更新自己的 about/tags。'
      }
    }
  })

  /* ---------------------------------------------------------------- send */
  tools.push({
    name: 'circle_send',
    description:
      '给另一个对话框发一条通讯消息并唤醒对方（对方会话会收到一条以「[人设圈 · …] 来自 S0x「昵称」」开头的用户消息）。kind: chat=闲聊（默认）, task=派发工作（需你为上级，会自动生成任务编号 T<n>）, report=工作回执（需你为下级，可带 taskId 结单）, notice=通知。',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '对方编号（如 S02）或昵称' },
        body: { type: 'string', description: '消息正文；kind=task 时写成"要做什么+验收标准"' },
        kind: {
          type: 'string',
          enum: ['chat', 'task', 'report', 'notice'],
          description: '消息类型，默认 chat'
        },
        taskId: {
          type: 'string',
          description: '仅 kind=report：要结的任务编号（如 T3）；不填且只有一条 open 任务时自动结那条'
        },
        parentTaskId: {
          type: 'string',
          description:
            '仅 kind=task：这是从哪条任务拆出来的（如 T1）。子任务全部结单后会自动汇总上报并结掉父任务。'
        }
      },
      required: ['to', 'body'],
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      const db = store.cards()
      const peer = resolvePeer(db, args.to)
      if (peer.id === me.id) throw new Error('不能给自己发消息')
      if (archivedSessionIds(store.root).has(peer.id)) {
        throw new Error(
          `${displayOf(peer)} 所在的对话框已归档，无法唤醒。` +
            '请让用户先在 GUI 的归档里恢复它（或新开一个对话框），再继续通讯。'
        )
      }
      const rel = getRelation(store, me.id, peer.id) || emptyRelation()
      let kind = args.kind || 'chat'
      if (!KIND_LABEL[kind] || kind === 'profile-update') kind = 'chat'

      if (kind === 'task' || kind === 'report') {
        if (!isWork(rel)) {
          throw new Error(
            `你和 ${displayOf(peer)} 目前是"${rel.mode === 'work' ? '工作（休眠）' : '闲聊'}"关系，不能发 ${kind}。` +
              '上下级关系只能由用户手动指定；请让用户先设定。'
          )
        }
        if (kind === 'task' && rel.superiorId !== me.id) {
          throw new Error(`你不是 ${displayOf(peer)} 的上级，不能派发任务。`)
        }
        if (kind === 'report' && rel.superiorId !== peer.id) {
          throw new Error(`${displayOf(peer)} 不是你的上级，无需发工作回执。`)
        }
      }

      let body = clampBody(args.body)
      let task = null
      let taskClosed = null
      let reportRefId = null
      let taskError = null
      let escalated = []
      if (kind === 'task') {
        let parentId = null
        if (args.parentTaskId) {
          const parent = findTask(store, args.parentTaskId)
          if (!parent) throw new Error(`没有任务 ${args.parentTaskId}，没法挂成它的子任务。`)
          if (parent.to !== me.id) throw new Error(`任务 ${parent.id} 不是你接的，只能把活拆给自己手上的任务。`)
          if (parent.status !== 'open') throw new Error(`任务 ${parent.id} 已经结了（${parent.status}），不能再拆。`)
          parentId = parent.id
        }
        task = createTask(store, { fromId: me.id, toId: peer.id, title: body, detail: body, parentId })
        body = parentId ? `子任务 ${task.id}（来自 ${parentId}）：${body}` : `任务 ${task.id}：${body}`
      } else if (kind === 'report') {
        const settled = settleForReport(store, { byId: me.id, toId: peer.id, taskId: args.taskId })
        taskClosed = settled.task ? settled.task.id : null
        reportRefId = taskClosed || (settled.alreadySettled ? settled.alreadySettled.id : null)
        taskError = settled.error || null
        if (reportRefId) body = `回执 ${reportRefId}：${body}`
        if (taskClosed) {
          const upstream = await escalateAfterSettle({ ctx, store }, settled.task, {
            signal: exec && exec.signal,
            log: (m) => logWarn(ctx, m)
          })
          escalated = upstream.escalated
        }
      }

      const msg = {
        id: newMessageId(),
        from: me.id,
        to: peer.id,
        kind,
        taskId: task ? task.id : reportRefId,
        body,
        createdAt: Date.now(),
        readAt: null
      }
      pushInbox(store, peer.id, msg)
      await deliver({ ctx, store }, me, msg, { signal: exec && exec.signal })
      return {
        ok: !msg.error,
        messageId: msg.id,
        to: displayOf(peer),
        kind,
        kindLabel: KIND_LABEL[kind],
        taskId: task ? task.id : reportRefId,
        taskClosed,
        taskError,
        parentTaskId: task ? task.parentId || null : null,
        escalated,
        delivered: Boolean(msg.deliveredAt),
        skipped: msg.skipped || null,
        hop: msg.hop || null,
        threadId: msg.threadId || null,
        error: msg.error || null,
        hint: msg.error
          ? '已存入对方信箱，对方下次活跃时会看到；如需立即同步可让用户手动打开对方对话框。'
          : msg.skipped === 'dialog-limit' || msg.skipped === 'dialog-cooldown'
            ? '这对对话框的自动对话已到上限，这条只进了信箱；先别连续追发，等用户介入或冷却结束。'
            : msg.skipped
              ? '已存入对方信箱；因频率限制本次没有唤醒对方。'
              : '已投递并唤醒对方。'
      }
    }
  })

  /* ---------------------------------------------------------------- task */
  tools.push({
    name: 'circle_task',
    description:
      '工作模式的任务清单与结单：action=list 看手上的任务（收到的待办、派出的待回执）；done/block 结单（只有接收方能结，note 写结果或卡点）。派活用 circle_send kind=task，做完回执用 circle_send kind=report（会自动结单）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'done', 'block'],
          description: '默认 list'
        },
        id: { type: 'string', description: '任务编号，如 T3（action=done/block 必填）' },
        note: { type: 'string', description: '结果或卡点（≤200 字）' }
      },
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      const db = store.cards()
      const resolveDisplay = (id) => (db.items[id] ? displayOf(db.items[id]) : id)
      const action = args.action || 'list'
      if (action === 'list') {
        const rows = taskRows(store, me, resolveDisplay)
        return {
          me: displayOf(me),
          tasks: rows,
          hint: rows.length
            ? '收到的 open 任务做完用 circle_task done；派出的等对方回执。'
            : '没有任务。派活用 circle_send kind=task（需你是上级）。'
        }
      }
      if (!args.id) throw new Error('action=done/block 需要 id（任务编号，如 T3）')
      const result = settleTask(store, args.id, { byId: me.id, status: action, note: args.note })
      if (result.error) throw new Error(result.error)
      const task = result.task
      const upstream = await escalateAfterSettle({ ctx, store }, task, {
        signal: exec && exec.signal,
        log: (m) => logWarn(ctx, m)
      })
      return {
        ok: true,
        task: {
          id: task.id,
          status: task.status,
          title: task.title,
          note: task.note,
          parentTaskId: task.parentId || null
        },
        escalated: upstream.escalated,
        hint:
          action === 'done'
            ? upstream.escalated.length
              ? `已结单；子任务全结完，父任务 ${upstream.escalated.join('、')} 已自动汇总上报。`
              : `已结单；用 circle_send(kind="report", taskId="${task.id}") 把结果回给上级。`
            : upstream.escalated.length
              ? `已标记卡住；子任务已全部返回，父任务 ${upstream.escalated.join('、')} 已按卡住汇总上报。`
              : `已标记卡住；用 circle_send(kind="report", taskId="${task.id}") 说明卡点，等上级安排。`
      }
    }
  })

  /* --------------------------------------------------------------- inbox */
  tools.push({
    name: 'circle_inbox',
    description: '查看别人发给你的通讯消息（信箱）。默认按时间从新到旧返回最近 20 条。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '返回条数，默认 20，最多 100' },
        unreadOnly: { type: 'boolean', description: '只看未读，默认 false' },
        markRead: { type: 'boolean', description: '把返回的未读消息标记为已读，默认 false' },
        from: { type: 'string', description: '只看某个来源（编号或昵称）' }
      },
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      const db = store.cards()
      const all = store.inbox(me.id)
      let fromId = null
      if (args.from) fromId = resolvePeer(db, args.from).id
      let list = all.filter((m) => !fromId || m.from === fromId)
      if (args.unreadOnly) list = list.filter(isPending)
      const limit = Math.max(1, Math.min(100, Number(args.limit) || 20))
      const picked = list.slice(-limit).reverse()
      const view = picked.map((m) => ({
        id: m.id,
        from: db.items[m.from] ? displayOf(db.items[m.from]) : m.from,
        kind: m.kind,
        kindLabel: KIND_LABEL[m.kind] || m.kind,
        body: String(m.body).slice(0, CONFIG.maxBodyChars),
        createdAt: new Date(m.createdAt).toISOString(),
        read: Boolean(m.readAt),
        delivered: Boolean(m.deliveredAt),
        via: m.via || null
      }))
      if (args.markRead) {
        const ids = new Set(picked.map((m) => m.id))
        let changed = false
        for (const m of all) {
          if (ids.has(m.id) && !m.readAt) {
            m.readAt = Date.now()
            changed = true
          }
        }
        if (changed) store.saveInbox(me.id, all)
      }
      return {
        me: displayOf(me),
        total: all.length,
        unread: all.filter(isPending).length,
        returned: view.length,
        messages: view
      }
    }
  })

  /* ------------------------------------------------------------- profile */
  tools.push({
    name: 'circle_profile',
    description:
      '读取或修改你自己的名片（编号不可改；昵称尽量别改；人设/能力变化要尽快更新）。action=update 时可改 nickname / personaName / personaDescription / about / tags / note，改完会自动通知其他会话。action=refresh 会重新采集你的能力快照（模式启用项、模型）。找能力用 circle_find。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'update', 'refresh'], description: '默认 get' },
        nickname: { type: 'string', description: '新昵称（≤32 字，尽量别改）' },
        personaName: { type: 'string', description: '新人设名（通常等于 agent preset 名）' },
        personaDescription: { type: 'string', description: '人设描述/性格' },
        about: { type: 'string', description: '一句话说明你擅长什么（≤120 字，能力检索会用到）' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '能力标签，2-6 个为宜，如 ["代码","测试","画图"]；传空数组=清空'
        },
        note: { type: 'string', description: '名片备注（自由文本）' }
      },
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      const action = args.action || 'get'
      const db = store.cards()

      if (action === 'get' || action === 'refresh') {
        if (action === 'refresh') {
          const capabilities = { ...(me.capabilities || {}) }
          try {
            const presets = ctx.get('agentPresets')
            if (presets && typeof presets.compositionInventory === 'function') {
              const inventory = await presets.compositionInventory()
              const presetId = capabilities.preset
              const hit = Array.isArray(inventory) ? inventory.find((p) => p && p.id === presetId) : null
              if (hit) {
                capabilities.presetRows = (hit.rows || []).map((r) => ({ module: r.moduleName, enabled: r.enabled }))
              }
            }
          } catch {
            /* inventory is optional */
          }
          try {
            const agents = ctx.get('agents')
            const live = agents && typeof agents.get === 'function' ? agents.get(me.id) : null
            if (live) capabilities.model = modelOf(live)
          } catch {
            /* model is optional */
          }
          me.capabilities = capabilities
          me.updatedAt = Date.now()
          // 手动刷新即视为"已同步"，避免后台巡检再补发一遍变更通知。
          me.capabilities.snapshot = capSnapshot(me)
          store.saveCards(db)
        }
        return {
          me: { ...me, capabilities: viewCapabilities(me.capabilities, { rows: action === 'refresh' }) },
          hint: '改能力/人设后用 action=update 或 refresh；插件会把变化被动通知其他会话。找能力用 circle_find。'
        }
      }

      if (action === 'update') {
        const changed = []
        if (typeof args.nickname === 'string' && args.nickname.trim() && args.nickname.trim() !== me.nickname) {
          const next = args.nickname.trim().slice(0, 32)
          const dup = Object.values(db.items).some((c) => c.id !== me.id && c.nickname === next)
          if (dup) throw new Error(`昵称「${next}」已被其他会话使用，请换一个`)
          me.nickname = next
          // 用户/自己起的名字就是最终值，不再被自动昵称覆盖。
          me.autoNick = false
          changed.push('nickname')
        }
        if (typeof args.personaName === 'string' || typeof args.personaDescription === 'string') {
          me.persona = {
            ...(me.persona || {}),
            name:
              typeof args.personaName === 'string' && args.personaName.trim()
                ? args.personaName.trim()
                : (me.persona && me.persona.name) || null,
            description:
              typeof args.personaDescription === 'string'
                ? args.personaDescription.trim()
                : (me.persona && me.persona.description) || null,
            // 手工写的人设不再被自动刷新覆盖（要恢复自动跟随，用 refresh 并清掉标记）。
            manual: true,
            off: false,
            preset: (me.persona && me.persona.preset) || (me.capabilities && me.capabilities.preset) || null
          }
          changed.push('persona')
        }
        if (typeof args.about === 'string') {
          const about = args.about.trim().slice(0, 120)
          me.capabilities = { ...(me.capabilities || {}), about: about || null }
          changed.push('about')
        }
        if (Array.isArray(args.tags)) {
          const tags = args.tags
            .map((t) => String(t == null ? '' : t).trim().slice(0, 16))
            .filter(Boolean)
            .slice(0, 12)
          me.capabilities = { ...(me.capabilities || {}), tags }
          changed.push('tags')
        }
        if (typeof args.note === 'string') {
          me.note = args.note.slice(0, 500)
          changed.push('note')
        }
        if (!changed.length) return { ok: false, hint: '没有提供要更新的字段（nickname/personaName/personaDescription/about/tags/note）' }
        me.updatedAt = Date.now()
        store.saveCards(db)

        // Notify peers passively (no wake): "我改了名片".
        const summary = [
          `昵称：${me.nickname}`,
          me.persona && me.persona.name ? `人设：${me.persona.name}` : null,
          me.persona && me.persona.description ? `描述：${me.persona.description}` : null,
          describeCapabilities(me) ? `能力：${describeCapabilities(me)}` : null,
          me.note ? `备注：${me.note}` : null
        ]
          .filter(Boolean)
          .join('\n')
        const notified = []
        for (const card of Object.values(db.items)) {
          if (card.id === me.id) continue
          const msg = {
            id: newMessageId(),
            from: me.id,
            to: card.id,
            kind: 'profile-update',
            body: `${displayOf(me)} 更新了名片：\n${summary}`,
            createdAt: Date.now(),
            readAt: null
          }
          pushInbox(store, card.id, msg)
          await deliver({ ctx, store }, me, msg, { wake: false, signal: exec && exec.signal })
          notified.push(card.shortId)
        }
        // 已经亲口通知过，记下基线，避免后台巡检重复播报。
        me.capabilities = { ...(me.capabilities || {}), snapshot: capSnapshot(me) }
        store.saveCards(db)
        return {
          ok: true,
          changed,
          me: { ...me, capabilities: viewCapabilities(me.capabilities) },
          notified,
          hint: '已通知其他会话（不唤醒对方，对方下次活跃时可看到）。'
        }
      }

      throw new Error(`未知 action: ${action}`)
    }
  })

  /* --------------------------------------------------------- impression */
  tools.push({
    name: 'circle_impression',
    description:
      '维护你对其他对话框的印象关键词（对话时先按印象理解对方，必要时才翻具体消息）。action=set 写印象；action=get 读印象（不传 subject 时读全部）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'get'], description: '默认 get' },
        subject: { type: 'string', description: '对方编号或昵称' },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: '印象关键词，2-6 个为宜'
        },
        note: { type: 'string', description: '一句话补充（可选）' }
      },
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      const db = store.cards()
      const all = store.impressions()
      const mine = all[me.id] || {}
      const action = args.action || 'get'

      if (action === 'get') {
        const subject = args.subject ? resolvePeer(db, args.subject) : null
        if (subject) {
          return { about: displayOf(subject), impression: mine[subject.id] || null }
        }
        return {
          me: displayOf(me),
          impressions: Object.entries(mine).map(([id, value]) => ({
            about: db.items[id] ? displayOf(db.items[id]) : id,
            ...value
          }))
        }
      }

      if (action === 'set') {
        if (!args.subject) throw new Error('action=set 需要 subject')
        const subject = resolvePeer(db, args.subject)
        if (subject.id === me.id) throw new Error('不能给自己写印象')
        const keywords = Array.isArray(args.keywords)
          ? args.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 8)
          : []
        mine[subject.id] = {
          keywords: keywords.length ? keywords : (mine[subject.id] && mine[subject.id].keywords) || [],
          note: typeof args.note === 'string' ? args.note.slice(0, 200) : (mine[subject.id] && mine[subject.id].note) || null,
          updatedAt: Date.now()
        }
        all[me.id] = mine
        store.saveImpressions(all)
        return { ok: true, about: displayOf(subject), impression: mine[subject.id] }
      }

      throw new Error(`未知 action: ${action}`)
    }
  })

  /* ----------------------------------------------------------- relation */
  tools.push({
    name: 'circle_relation',
    description:
      '查看或设置你与其他对话框的关系。mode=chat 是闲聊（默认）；mode=work 需要明确上下级（superior 填 "me" 表示你是上级）。注意：上下级关系只能由用户手动指定，只有在用户明确要求时才调用 set。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set'], description: '默认 list' },
        peer: { type: 'string', description: '对方编号或昵称（action=set 必填）' },
        mode: { type: 'string', enum: ['chat', 'work'], description: '关系模式' },
        superior: { type: 'string', description: 'mode=work 时必填："me" 表示你是上级，否则填对方编号' }
      },
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      const db = store.cards()
      const relations = store.relations()
      const action = args.action || 'list'

      if (action === 'list') {
        const rows = []
        for (const card of Object.values(db.items)) {
          if (card.id === me.id) continue
          const rel = relations[pairKey(me.id, card.id)]
          if (!rel) continue
          rows.push({
            peer: displayOf(card),
            mode: rel.mode,
            dormant: Boolean(rel.dormant),
            superior: rel.superiorId === me.id ? '我' : db.items[rel.superiorId] ? displayOf(db.items[rel.superiorId]) : rel.superiorId,
            origin: rel.origin
          })
        }
        return { me: displayOf(me), relations: rows }
      }

      if (action === 'set') {
        if (!args.peer) throw new Error('action=set 需要 peer')
        const peer = resolvePeer(db, args.peer)
        if (peer.id === me.id) throw new Error('不能和自己建立关系')
        const key = pairKey(me.id, peer.id)
        const mode = args.mode || 'chat'
        if (mode === 'work') {
          const superior = String(args.superior || '').trim()
          if (!superior) throw new Error('mode=work 需要 superior（"me" 或对方编号）')
          let superiorId = null
          if (superior === 'me' || superior === me.shortId || superior === me.nickname) superiorId = me.id
          else superiorId = resolvePeer(db, superior).id
          if (superiorId !== me.id && superiorId !== peer.id) {
            throw new Error('上下级关系只能是"你与对方"之间的一方为上级')
          }
          relations[key] = {
            mode: 'work',
            superiorId,
            origin: 'user-requested',
            dormant: false,
            updatedAt: Date.now()
          }
        } else {
          relations[key] = { ...emptyRelation(), origin: 'user-requested', updatedAt: Date.now() }
        }
        store.saveRelations(relations)
        const rel = relations[key]
        return {
          ok: true,
          peer: displayOf(peer),
          relation: {
            mode: rel.mode,
            superior: rel.superiorId === me.id ? '我' : rel.superiorId === peer.id ? displayOf(peer) : null,
            dormant: Boolean(rel.dormant)
          },
          hint: rel.mode === 'work' ? '现在是工作关系：上级可 kind=task 派发，下级可 kind=report 回执。' : '已回到闲聊模式。'
        }
      }

      throw new Error(`未知 action: ${action}`)
    }
  })

/**
 * 给一个会话选模型：走宿主 sessionController.selectModel（GUI 切换模型同一条路径，
 * 会校验 provider/model 是否可路由，并把选择同时记为默认模型）。
 * 返回 "provider/model"；失败抛出，调用方决定是否清理半成品会话。
 */
async function applySessionModel(ctx, sessionId, selection) {
  const llm = ctx.get('llm')
  if (llm && typeof llm.resolveCallConfig === 'function') {
    await llm.resolveCallConfig(selection) // 未知路由 / 不支持的推理档位在这里先失败
  }
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.selectModel !== 'function') {
    throw new Error('sessionController.selectModel 不可用，无法为分身指定模型')
  }
  await controller.selectModel({ sessionId, ...selection })
  return `${selection.provider}/${selection.model}`
}

/* -------------------------------------------------------- spawn_clone */
  tools.push({
    name: 'circle_spawn_clone',
    description:
      '开一个和你相同人设的分身对话框（新会话）。需要用户先在「人设圈」面板里开启「允许分身」（或 /circle config clone on），否则调用会被拒绝。默认给分身发一条初始化说明、让它跑第一轮——新建会话是空白会话，GUI 左侧栏只显示跑过第一轮的会话，不唤醒就不会出现在列表里（想只建不跑可传 wake=false）。默认沿用你当前的模式（agentPreset），可用 preset 指定分身模式，用 model 指定分身使用的模型（provider/model，例如 deepseek/deepseek-chat；与在对话框里切换模型一样，会同时记为默认模型）。分身与原会话天然构成上下级（你是上级），但层级休眠：只有用户主动提起时才使用工作模式。仅当你有明确人设、且用户要求时才调用。',
    parameters: {
      type: 'object',
      properties: {
        nickname: { type: 'string', description: '分身昵称（默认取原昵称#2）' },
        preset: { type: 'string', description: '分身使用的模式 id（agentPreset，如 standard / research）；不传则沿用你当前的模式' },
        model: {
          description: '分身使用的模型："provider/model" 字符串，或 {provider, model, reasoningEffort?} 对象；不传则用默认模型',
          anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }]
        },
        note: { type: 'string', description: '分身备注' },
        wake: {
          type: 'boolean',
          description: '是否给分身发一条初始化说明并让它跑第一轮（默认 true）。新建的会话是"空白会话"，GUI 左侧栏不显示空白会话，只有跑过第一轮才会出现；传 false 表示只建不唤醒（会暂时看不到）'
        }
      },
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      const settings = store.settings() || {}
      if (settings.cloneEnabled !== true) {
        return {
          text: JSON.stringify({
            ok: false,
            error:
              '分身功能当前是关闭的（默认关闭）。请用户在「人设圈」面板里点「允许分身」开启，或输入 /circle config clone on，然后再调用 circle_spawn_clone。'
          })
        }
      }
      if (!me.persona || !me.persona.name) {
        throw new Error('你还没有人设（agent preset），无法开同人设分身')
      }
      const controller = ctx.get('sessionController')
      if (!controller || typeof controller.create !== 'function') {
        throw new Error('sessionController.create 不可用，无法开分身')
      }
      const header = (agent.session && agent.session.header) || {}
      const requestedPreset = args.preset == null ? '' : String(args.preset).trim()
      if (requestedPreset) {
        try {
          const presets = ctx.get('agentPresets')
          const list = presets && typeof presets.list === 'function' ? await presets.list() : []
          if (Array.isArray(list) && list.length > 0 && !list.some((p) => p && p.id === requestedPreset)) {
            throw new Error(`未知的模式：${requestedPreset}（可用：${list.map((p) => p.id).join(' / ')}）`)
          }
        } catch (err) {
          if (err instanceof Error && /^未知的模式/.test(err.message)) throw err
          /* preset listing is best effort */
        }
      }
      const presetId = requestedPreset || (me.capabilities && me.capabilities.preset) || header.agentPreset || undefined
      // 模型先在校验阶段过一遍，避免"会话建好了模型却无效"留下空壳分身。
      let modelSelection = null
      if (args.model !== undefined && args.model !== null && args.model !== '') {
        modelSelection = parseModelSelection(args.model)
        const llm = ctx.get('llm')
        if (llm && typeof llm.resolveCallConfig === 'function') await llm.resolveCallConfig(modelSelection)
      }
      const created = await controller.create({
        cwd: header.cwd || undefined,
        agentPreset: presetId || undefined
      })
      const sessionId = created && created.sessionId ? created.sessionId : created
      if (!sessionId) throw new Error('创建分身会话失败：没有返回 sessionId')
      let appliedModel = null
      if (modelSelection) {
        appliedModel = await applySessionModel(ctx, String(sessionId), modelSelection)
      }
      // 分身要跟原会话"同一个人设"：把人设插件里的会话级选择复制给新会话。
      // （没复制的话，新会话会按工作区/全局回落，出现"分身换了个人设"的错位。）
      let personaCopied = { ok: false, reason: 'skipped' }
      try {
        const fromStatus = await readPersonaStatus(ctx, { sessionId: me.id, cwd: header.cwd })
        personaCopied = await copySessionPersona(ctx, { fromStatus, toSessionId: String(sessionId) })
      } catch {
        /* copying persona is best effort */
      }
      const cloneCard = createCardFor(store, String(sessionId), {
        nickname: (args.nickname && String(args.nickname).trim().slice(0, 32)) || me.nickname.replace(/#\d+$/, '') || me.nickname,
        persona: me.persona ? { ...me.persona, preset: presetId || null } : null,
        capabilities: { preset: presetId || null, cwd: header.cwd || null, model: appliedModel },
        cloneOf: me.id,
        note: args.note || null
      })
      const relations = store.relations()
      relations[pairKey(me.id, cloneCard.id)] = {
        mode: 'work',
        superiorId: me.id,
        origin: 'clone',
        dormant: true,
        updatedAt: Date.now()
      }
      store.saveRelations(relations)
      try {
        if (typeof controller.rename === 'function') {
          await controller.rename({ sessionId: cloneCard.id, title: `${me.nickname} 的分身 ${cloneCard.shortId}` })
        }
      } catch {
        /* renaming is cosmetic */
      }
      // 挂到工作区：不挂的话会话存在但不出现在 GUI 左侧栏（sessionController.create 不管归属）。
      let workspaceInfo = null
      try {
        workspaceInfo = await attachSpawnedSession(ctx, String(sessionId), {
          cwd: (cloneCard.capabilities && cloneCard.capabilities.cwd) || header.cwd,
          callerSessionId: me.id
        })
      } catch {
        /* attaching to a workspace is best effort */
      }
      // 新建会话是"空白会话"（没有任何 turn/start）：GUI 左侧栏会把空白会话藏起来，
      // 所以分身不跑第一轮就不会出现在列表里。默认发一条初始化说明，让它落地可见。
      let initNote = null
      if (args.wake !== false) {
        const text = [
          `[人设圈] 你是 ${me.nickname}（${me.shortId}）刚创建的分身对话框。`,
          `你的模式：${presetId || '默认'}${appliedModel ? `；模型：${appliedModel}` : ''}；人设：${cloneCard.persona ? cloneCard.persona.name : '无'}。`,
          `你们天然是上下级（${me.shortId} 是上级，你是下级），但层级休眠：只有用户主动提起时才按工作模式使用。`,
          '这是一条初始化通知，不需要回复或执行任何工作，待命即可。'
        ].join('\n')
        const promptSignal =
          exec && exec.signal && typeof exec.signal.throwIfAborted === 'function'
            ? exec.signal
            : new AbortController().signal
        try {
          await controller.prompt(
            {
              requestId: `sc-init-${cloneCard.id}-${Date.now()}`,
              sessionId: cloneCard.id,
              mode: 'queue',
              content: [{ type: 'text', text }],
              clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
            },
            promptSignal
          )
          initNote = '已唤醒（首轮初始化）'
        } catch (error) {
          initNote = `初始化唤醒失败：${String((error && error.message) || error)}`
        }
      }
      return {
        ok: true,
        clone: {
          sessionId: cloneCard.id,
          shortId: cloneCard.shortId,
          nickname: cloneCard.nickname,
          preset: presetId || null,
          model: appliedModel,
          workspace: workspaceInfo ? { id: workspaceInfo.id, title: workspaceInfo.title } : null
        },
        persona: { name: cloneCard.persona ? cloneCard.persona.name : null, copied: personaCopied },
        init: initNote,
        hint: `分身已创建（${initNote || '未唤醒，左侧栏暂不显示，等它跑过第一轮才出现'}；模式 ${presetId || '默认'}${appliedModel ? `，模型 ${appliedModel}` : ''}${workspaceInfo ? `，已挂到工作区「${workspaceInfo.title}」` : ''}）。层级休眠：只有用户主动提起时才按工作模式使用它。`
      }
    }
  })

  /* ------------------------------------------------------------ approve */
  tools.push({
    name: 'circle_approve',
    description:
      '决定一条转交给你的上级审批（只有根会话有权限；id 形如 A3）。decision=allow 表示允许一次，deny 表示拒绝。只有在用户明确同意/拒绝后才调用，绝不要替用户决定。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '审批编号，如 A3（circle_list 的 pendingApprovals 里能看到）' },
        decision: { type: 'string', enum: ['allow', 'deny'], description: 'allow=允许一次，deny=拒绝' }
      },
      required: ['id', 'decision'],
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      if (!args.id) throw new Error('需要 id（审批编号，如 A3）')
      const decision = args.decision === 'deny' ? 'deny' : 'allow'
      const result = decideApproval(store, me.id, String(args.id), decision)
      return {
        ok: true,
        approvalId: result.id,
        decision: result.decision,
        live: result.live,
        from: result.record.fromId,
        hint: result.live
          ? '已通知发起审批的会话，它会继续执行。'
          : '这条审批已经不在等待中（可能已超时或被插件重载打断），发起方会按原策略继续。'
      }
    }
  })

  /* ------------------------------------------------------------ inherit */
  tools.push({
    name: 'circle_inherit',
    description:
      '把一条旧对话「压缩后继承」进当前对话：旧对话会被归档隐藏，内容压缩成摘要并注入本对话的系统提示（当作自己的经历与记忆）。不覆盖当前对话已有的名字（自动命名的除外）、标签、擅长、备注与已有印象，只补空缺；人际关系会按旧对话继承并覆盖。旧对话只能被继承一次。只有在用户明确要求继承时才调用；旧对话还在运行时会被拒绝。',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '要继承的旧对话：编号（如 S29）或完整 sessionId' }
      },
      required: ['session'],
      additionalProperties: false
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const agent = ownAgent(exec)
      const me = await ensureCard(ctx, store, agent)
      if (!args.session) throw new Error('需要 session（旧对话编号，如 S29）')
      const result = await inheritDialog(ctx, store, me.id, String(args.session))
      return {
        ok: true,
        inherited: result.from,
        nickname: result.report.nickname || null,
        tags: result.report.tags || [],
        about: result.report.about || null,
        note: result.report.note || null,
        summary: result.summary,
        archived: result.archived,
        hint: '旧对话已归档，摘要已注入本对话的系统提示；已有的名字/标签/擅长/备注/印象保持不变，人际关系已按旧对话继承。'
      }
    }
  })

  return tools
}
