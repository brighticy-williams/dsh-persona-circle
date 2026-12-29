// `/circle` —— Host 侧给 UI 面板用的一条命令通道。
//
// 客户端的静态插件没有自己的 RPC 命名空间（Typert 描述符是 build 期生成的），
// 所以面板通过 `ctx.remote.commands.execute(sessionId, '/circle …', [])` 进来，
// 再把这个 handler 的结果（JSON 文本）当作返回值用。
import { archivedSessionIds } from './archive.js'
import { approvalConfig, decideApproval, delegateOf, pendingFor, setDelegate, viewDelegate } from './approval.js'
import { CONFIG } from './config.js'
import {
  KIND_LABEL,
  compareShortId,
  displayOf,
  emptyRelation,
  ensureCard,
  onlineSessionsOf,
  pairKey,
  requireCircleAgent,
  resolvePeer,
  updateRelation,
  viewCapabilities
} from './core.js'
import { inheritCandidates, inheritDialog } from './inherit.js'
import { isPending } from './messages.js'
import { refreshSomeCold, scanSessions, workspaceLabel } from './scan.js'
import { statusSnapshot } from './status.js'

function viewPersona(persona) {
  if (!persona) return null
  return {
    name: persona.name || null,
    description: persona.description || null,
    off: persona.off === true,
    resolvedBy: persona.resolvedBy || null,
    source: persona.source || null
  }
}

function viewMe(me) {
  return {
    sessionId: me.id,
    shortId: me.shortId,
    nickname: me.nickname,
    persona: viewPersona(me.persona),
    capabilities: viewCapabilities(me.capabilities),
    about: (me.capabilities && me.capabilities.about) || null,
    tags: (me.capabilities && Array.isArray(me.capabilities.tags) && me.capabilities.tags) || [],
    workspace: me.capabilities && me.capabilities.cwd ? workspaceLabel(me.capabilities.cwd) : null,
    cloneOf: me.cloneOf || null,
    note: me.note || null,
    inheritedFrom: me.inheritedFrom || null
  }
}

async function viewList(ctx, store, agent) {
  const me = await ensureCard(ctx, store, agent)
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
  const { online } = onlineSessionsOf(ctx)
  const unreadBy = new Map()
  for (const m of inbox) {
    if (!isPending(m)) continue
    unreadBy.set(m.from, (unreadBy.get(m.from) || 0) + 1)
  }
  // 归档对话框不展示（见 lib/archive.js）。
  const archived = archivedSessionIds(store.root)
  const peersAll = Object.values(db.items).filter((c) => c.id !== me.id)
  const peers = peersAll
    .filter((c) => !archived.has(c.id))
    .map((c) => {
      const rel = relations[pairKey(me.id, c.id)] || emptyRelation()
      return {
        sessionId: c.id,
        shortId: c.shortId,
        nickname: c.nickname,
        persona: viewPersona(c.persona),
        capabilities: viewCapabilities(c.capabilities),
        about: (c.capabilities && c.capabilities.about) || null,
        tags: (c.capabilities && Array.isArray(c.capabilities.tags) && c.capabilities.tags) || [],
        workspace: c.capabilities && c.capabilities.cwd ? workspaceLabel(c.capabilities.cwd) : null,
        cold: c.cold === true,
        cloneOf: c.cloneOf ? (db.items[c.cloneOf] ? db.items[c.cloneOf].shortId : c.cloneOf) : null,
        online: online.has(c.id),
        mode: rel.mode,
        dormant: Boolean(rel.dormant),
        superior: rel.superiorId
          ? rel.superiorId === me.id
            ? 'me'
            : db.items[rel.superiorId]
              ? db.items[rel.superiorId].shortId
              : rel.superiorId
          : null,
        unread: unreadBy.get(c.id) || 0
      }
    })
    .sort((a, b) => compareShortId(a.shortId, b.shortId))
  return {
    me: viewMe(me),
    peers,
    pendingApprovals: pendingFor(store, me.id),
    approvalConfig: approvalConfig(store),
    approvalDelegate: viewDelegate(store, me.id),
    settings: {
      cloneEnabled: (store.settings() || {}).cloneEnabled === true,
      traceEnabled: (store.settings() || {}).approvalTrace === true
    },
    hiddenArchived: peersAll.length - peers.length,
    inherited: me.inherited
      ? { fromShortId: me.inherited.fromShortId, fromNickname: me.inherited.fromNickname, mode: me.inherited.mode, chars: me.inherited.chars }
      : null,
    inheritCandidates: inheritCandidates(store, me.id),
    totalUnread: inbox.filter(isPending).length,
    discovered: scan && Array.isArray(scan.created) ? scan.created : [],
    remainingToDiscover: scan && typeof scan.remaining === 'number' ? scan.remaining : 0
  }
}

function viewLog(ctx, store, me, peer, limit) {
  const mine = store.inbox(me.id)
  const theirs = store.inbox(peer.id)
  const { online } = onlineSessionsOf(ctx)
  const seen = new Set()
  const rows = []
  const push = (m, direction) => {
    if (!m || seen.has(m.id)) return
    seen.add(m.id)
    const ts = Number(m.createdAt) || Date.now()
    rows.push({
      id: m.id,
      direction,
      kind: m.kind,
      kindLabel: KIND_LABEL[m.kind] || m.kind,
      body: String(m.body == null ? '' : m.body).slice(0, CONFIG.maxBodyChars),
      _ts: ts,
      at: new Date(ts).toISOString(),
      delivered: Boolean(m.deliveredAt),
      read: Boolean(m.readAt)
    })
  }
  for (const m of mine) {
    if (m.from === peer.id && m.to === me.id) push(m, 'in')
  }
  for (const m of theirs) {
    if (m.from === me.id && m.to === peer.id) push(m, 'out')
  }
  rows.sort((a, b) => a._ts - b._ts)
  const n = Math.max(1, Math.min(200, Number(limit) || 30))
  return {
    peer: {
      sessionId: peer.id,
      shortId: peer.shortId,
      nickname: peer.nickname,
      persona: peer.persona ? { name: peer.persona.name || null } : null,
      online: online.has(peer.id)
    },
    messages: rows.slice(-n).map(({ _ts, ...rest }) => rest)
  }
}

function setRelation(store, me, peer, mode, superiorToken) {
  const rel = updateRelation(store, me, peer, mode, superiorToken)
  return {
    mode: rel.mode,
    superior: rel.superiorId === me.id ? 'me' : displayOf(peer),
    dormant: Boolean(rel.dormant)
  }
}

function markRead(store, me, peer) {
  const all = store.inbox(me.id)
  let changed = 0
  const now = Date.now()
  for (const m of all) {
    if (m.from === peer.id && !m.readAt) {
      m.readAt = now
      changed += 1
    }
  }
  if (changed) store.saveInbox(me.id, all)
  return changed
}

function requireAgent(agent) {
  return requireCircleAgent(agent, '人设圈只能在某个会话内使用')
}

/** Build the `/circle` CommandDefinition. */
export function buildCircleCommand({ ctx, store }) {
  return {
    name: 'circle',
    description: '人设圈：列出对话框、查看消息、设置关系、处理转来的审批（UI 面板的后端接口）',
    input: { hint: 'list | pending | log <S02> [n] | mode <S02> <chat|work> [me|S02] | delegate <S02|off> [below|above] | inherit <S02> | read <S02> | approve <A1> <allow|deny> | config fallback <wait|native|reject> | config clone <on|off> | config trace <on|off>' },
    recordInput: false,
    handler: async (invocation) => {
      try {
        const agent = requireAgent(invocation && invocation.agent)
        const me = await ensureCard(ctx, store, agent)
        const db = store.cards()
        const raw = String((invocation && invocation.rawInput) || '').trim()
        const parts = raw ? raw.split(/\s+/) : []
        const verb = (parts[0] || 'list').toLowerCase()

        if (verb === 'list') {
          const payload = await viewList(ctx, store, agent)
          return { kind: 'success', text: JSON.stringify(payload) }
        }

        if (verb === 'pending') {
          // 兼容保留的手动查询；GUI 药丸的定时轮询已改走静默路由 lib/status.js，
          // 不再每 5 秒通过 slash 命令查一次（会写 command 事件并顶动对话）。
          const payload = statusSnapshot(store, me.id)
          return { kind: 'success', text: JSON.stringify({ approvals: payload.approvals, unread: payload.unread }) }
        }

        if (verb === 'log') {
          if (!parts[1]) throw new Error('log 需要对方编号，例如 /circle log S02')
          const peer = resolvePeer(db, parts[1])
          const payload = viewLog(ctx, store, me, peer, parts[2])
          return { kind: 'success', text: JSON.stringify(payload) }
        }

        if (verb === 'mode') {
          if (!parts[1]) throw new Error('mode 需要对方编号，例如 /circle mode S02 work me')
          const peer = resolvePeer(db, parts[1])
          if (peer.id === me.id) throw new Error('不能和自己建立关系')
          const mode = (parts[2] || 'chat').toLowerCase()
          if (mode !== 'chat' && mode !== 'work') throw new Error('mode 只能是 chat 或 work')
          const relation = setRelation(store, me, peer, mode, parts[3])
          const payload = await viewList(ctx, store, agent)
          return { kind: 'success', text: JSON.stringify({ ...payload, relation, peer: { shortId: peer.shortId } }) }
        }

        if (verb === 'read') {
          if (!parts[1]) throw new Error('read 需要对方编号，例如 /circle read S02')
          const peer = resolvePeer(db, parts[1])
          const marked = markRead(store, me, peer)
          const payload = await viewList(ctx, store, agent)
          return { kind: 'success', text: JSON.stringify({ ...payload, marked }) }
        }

        if (verb === 'approve') {
          if (!parts[1]) throw new Error('approve 需要审批编号，例如 /circle approve A3 allow')
          const decision = (parts[2] || 'allow').toLowerCase()
          if (decision !== 'allow' && decision !== 'deny') throw new Error('decision 只能是 allow 或 deny')
          const result = decideApproval(store, me.id, parts[1], decision)
          const payload = await viewList(ctx, store, agent)
          return {
            kind: 'success',
            text: JSON.stringify({
              ...payload,
              approved: { id: result.id, decision: result.decision, live: result.live, from: result.record.fromId }
            })
          }
        }

        if (verb === 'delegate') {
          // 审批转交：A 的审批交给指定的对话 B 决定。only the user drives this via the panel.
          const token = parts[1] || ''
          if (!token) throw new Error('delegate 需要目标，例如 /circle delegate S02 below（off 取消）')
          if (token.toLowerCase() === 'off' || token.toLowerCase() === 'none') {
            setDelegate(store, me.id, null)
            const payload = await viewList(ctx, store, agent)
            return { kind: 'success', text: JSON.stringify({ ...payload, delegate: null }) }
          }
          const priorityArg = (parts[2] || '').toLowerCase()
          if (priorityArg && priorityArg !== 'above' && priorityArg !== 'below') {
            throw new Error('优先级只能是 below（弱于工作链）或 above（强于工作链）')
          }
          const peer = resolvePeer(db, token)
          if (peer.id === me.id) throw new Error('不能把审批转交给自己')
          if (archivedSessionIds(store.root).has(peer.id)) throw new Error('目标对话框已归档，不能接收审批转交')
          const current = delegateOf(store, me.id)
          const priority = priorityArg || (current && current.priority) || 'below'
          const saved = setDelegate(store, me.id, peer.id, priority)
          const payload = await viewList(ctx, store, agent)
          return { kind: 'success', text: JSON.stringify({ ...payload, delegate: { shortId: peer.shortId, priority: saved.priority } }) }
        }

        if (verb === 'inherit') {
          // 继承旧对话：压缩旧对话 → 归档旧对话 → 摘要/名字/印象/关系带入本对话。
          if (!parts[1]) throw new Error('inherit 需要旧对话编号，例如 /circle inherit S29')
          const result = await inheritDialog(ctx, store, me.id, parts[1])
          const payload = await viewList(ctx, store, agent)
          return { kind: 'success', text: JSON.stringify({ ...payload, inheritResult: result }) }
        }

        if (verb === 'config') {
          const settings = store.settings()
          const key = (parts[1] || '').toLowerCase()
          const value = (parts[2] || '').toLowerCase()
          if (!key) {
            return { kind: 'success', text: JSON.stringify(await viewList(ctx, store, agent)) }
          }
          if (key === 'fallback') {
            if (value !== 'wait' && value !== 'native' && value !== 'reject') {
              throw new Error('fallback 只能是 wait（一直等）/ native（回落原生弹窗）/ reject（超时拒绝）')
            }
            settings.approvalFallback = value
          } else if (key === 'timeout') {
            const seconds = Number(value)
            if (!(seconds > 0)) throw new Error('timeout 需要秒数，例如 /circle config timeout 300')
            settings.approvalTimeoutMs = Math.round(seconds * 1000)
          } else if (key === 'forward') {
            if (value !== 'on' && value !== 'off') throw new Error('forward 只能是 on 或 off')
            settings.approvalForward = value === 'on'
          } else if (key === 'tasksonly') {
            if (value !== 'on' && value !== 'off') throw new Error('tasksonly 只能是 on（只转派活期间的审批）或 off（全都转）')
            settings.approvalTaskTurnsOnly = value === 'on'
          } else if (key === 'clone') {
            if (value !== 'on' && value !== 'off') throw new Error('clone 只能是 on（允许 agent 主动开分身）或 off（关闭，默认）')
            settings.cloneEnabled = value === 'on'
          } else if (key === 'trace') {
            if (value !== 'on' && value !== 'off') throw new Error('trace 只能是 on（写 approval-debug.log）或 off（默认）')
            settings.approvalTrace = value === 'on'
          } else {
            throw new Error(
              'config 可用：fallback <wait|native|reject> / timeout <秒> / forward <on|off> / tasksonly <on|off> / clone <on|off> / trace <on|off>'
            )
          }
          store.saveSettings(settings)
          const payload = await viewList(ctx, store, agent)
          return { kind: 'success', text: JSON.stringify(payload) }
        }

        throw new Error(`未知子命令：${verb}（可用 list / pending / log / mode / delegate / inherit / read / approve / config）`)
      } catch (error) {
        return { kind: 'error', text: String((error && error.message) || error) }
      }
    }
  }
}
