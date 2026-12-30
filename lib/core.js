// Identity cards, relationships, impressions and the message envelope.
import { readPersonaStatus, personaOf } from './persona.js'

export const KIND_LABEL = {
  chat: '闲聊',
  task: '工作·任务',
  report: '工作·回执',
  notice: '通知',
  approval: '审批请求',
  'profile-update': '名片更新'
}

export function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`
}

export function compareShortId(a, b) {
  return String(a || '').localeCompare(String(b || ''), undefined, { numeric: true })
}

export function requireCircleAgent(agent, emptyMessage = '本工具只能在某个会话内调用') {
  if (!agent || !agent.id) throw new Error(emptyMessage)
  const header = (agent.session && agent.session.header) || {}
  if (header.origin === 'subagent') {
    throw new Error('子代理会话不参与人设圈（只有独立的对话框才能互相通讯）')
  }
  return agent
}

/** 采集宿主中当前活跃（live）与已加载在线（online）的会话 ID 集合。 */
export function onlineSessionsOf(ctx) {
  const live = new Set()
  try {
    const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : null
    if (agents && typeof agents.list === 'function') {
      for (const a of agents.list()) if (a && a.id) live.add(a.id)
    }
  } catch {
    /* online detection is best effort */
  }
  // 被打开但没跑 agent 的会话（例如别的工作区标签页）也算在线
  const online = new Set(live)
  try {
    const sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : null
    if (sessions && typeof sessions.list === 'function') {
      for (const s of sessions.list()) if (s && s.id) online.add(s.id)
    }
  } catch {
    /* best effort */
  }
  return { live, online }
}

export function emptyRelation() {
  return { mode: 'chat', superiorId: null, origin: 'default', dormant: false, updatedAt: Date.now() }
}

export function getRelation(store, a, b) {
  const all = store.relations()
  return all[pairKey(a, b)] || null
}

export function isWork(relation) {
  return Boolean(relation && relation.mode === 'work' && !relation.dormant)
}

/** 设置一对会话的关系（闲聊 / 工作上下级），校验通过后写盘并返回关系记录。 */
export function updateRelation(store, me, peer, mode, superiorToken) {
  if (peer.id === me.id) throw new Error('不能和自己建立关系')
  const db = store.cards()
  const relations = store.relations()
  const key = pairKey(me.id, peer.id)
  if (mode === 'work') {
    const token = String(superiorToken || '').trim()
    if (!token) throw new Error('mode=work 需要 superior（"me" 或对方编号）')
    const superiorId =
      token === 'me' || token === me.shortId || token === me.nickname
        ? me.id
        : resolvePeer(db, token).id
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
  // 关系模式切换后从干净的一轮开始：旧的闲聊线程计数/冷却不带到新的关系里。
  const threads = store.threads()
  if (threads.byPair[key]) {
    delete threads.byPair[key]
    store.saveThreads(threads)
  }
  return relations[key]
}

export function displayOf(card) {
  return card ? `${card.shortId}「${card.nickname}」` : '未知会话'
}

/** Resolve the agent preset of a session — that is the **模式** (standard / plan / …), not a 人设. */
export async function resolvePreset(ctx, agent) {
  const header = agent?.session?.header || {}
  const presetId = header.agentPreset || null
  let name = null
  let description = null
  try {
    const service = ctx.get('agentPresets')
    if (service && typeof service.list === 'function') {
      const list = await service.list()
      const arr = Array.isArray(list) ? list : []
      let hit = presetId ? arr.find((p) => p && p.id === presetId) : null
      if (!hit && !presetId) hit = arr.find((p) => p && p.isDefault) || null
      if (hit) {
        name = hit.name || hit.id || null
        description = hit.description || null
      }
    }
  } catch {
    /* preset info is decorative: never fail a tool call for it */
  }
  return { id: presetId, name, description }
}

/** Best-effort model name of a live agent (may be a string or a descriptor). */
export function modelOf(agent) {
  const model = agent && agent.model
  if (!model) return null
  if (typeof model === 'string') return model
  // Agent.model 是 Model 控制器：current() 返回 { provider, model, reasoningEffort? }
  if (typeof model.current === 'function') {
    try {
      const current = model.current()
      if (current && current.provider && current.model) return `${current.provider}/${current.model}`
    } catch {
      /* controller may be disposed */
    }
  }
  const direct = model.id || model.name || model.modelId || model.label || model.displayName || null
  if (direct) return String(direct)
  if (model.provider && model.model) return `${model.provider}/${model.model}`
  return null
}

/**
 * Parse a requested model selection.
 *   'provider/model'          → { provider, model }
 *   { provider, model, reasoningEffort? } → normalized
 * Throws on malformed input so a tool call fails loudly instead of spawning a
 * clone that silently ignores the request.
 */
export function parseModelSelection(input) {
  if (input === undefined || input === null || input === '') return null
  if (typeof input === 'string') {
    const text = input.trim()
    const slash = text.indexOf('/')
    if (slash <= 0 || slash === text.length - 1) {
      throw new Error(`模型要写成 provider/model（例如 deepseek/deepseek-chat）：${text}`)
    }
    return { provider: text.slice(0, slash), model: text.slice(slash + 1) }
  }
  if (typeof input === 'object') {
    const provider = typeof input.provider === 'string' ? input.provider.trim() : ''
    const model = typeof input.model === 'string' ? input.model.trim() : ''
    if (!provider || !model) throw new Error('模型对象需要 provider 和 model 两个字段')
    const selection = { provider, model }
    if (typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()) {
      selection.reasoningEffort = input.reasoningEffort.trim()
    }
    return selection
  }
  throw new Error('model 参数必须是 "provider/model" 字符串或 {provider, model} 对象')
}

/**
 * What a session can do, as other sessions see it:
 *   preset  — 模式（agent preset）
 *   model   — 模型
 *   cwd     — 工作目录
 *   tags    — 自己申报的能力标签（"画图"、"跑测试"…）
 *   about   — 一句话"我擅长什么"
 * `snapshot` 是上一次广播出去的值，用于检测变化（见 lib/capabilities.js）。
 */
export function capSnapshot(card) {
  const c = (card && card.capabilities) || {}
  return {
    preset: c.preset || null,
    model: c.model || null,
    cwd: c.cwd || null,
    tags: Array.isArray(c.tags) ? c.tags.slice(0, 12).map(String) : [],
    about: c.about ? String(c.about) : null
  }
}

/** Capability view for tools (drops the private snapshot field). */
export function viewCapabilities(capabilities, options = {}) {
  const view = capSnapshot({ capabilities })
  if (options.rows === true && capabilities && Array.isArray(capabilities.presetRows)) {
    view.presetRows = capabilities.presetRows
  }
  return view
}

/** Human-readable summary, e.g. `标签 代码/测试；擅长 修 bug`. */
export function describeCapabilities(card) {
  const snap = capSnapshot(card)
  const bits = []
  if (snap.tags.length) bits.push(`标签 ${snap.tags.join('/')}`)
  if (snap.about) bits.push(`擅长 ${snap.about}`)
  if (snap.preset) bits.push(`模式 ${snap.preset}`)
  return bits.join('；')
}

/** A few "what changed" lines, ready to send to peers. */
export function diffCapabilities(prev, next) {
  const before = prev || {}
  const after = next || {}
  const lines = []
  if ((before.preset || null) !== (after.preset || null)) {
    lines.push(`模式：${before.preset || '无'} → ${after.preset || '无'}`)
  }
  if ((before.model || null) !== (after.model || null)) {
    lines.push(`模型：${before.model || '无'} → ${after.model || '无'}`)
  }
  if ((before.cwd || null) !== (after.cwd || null)) {
    lines.push(`工作区：${before.cwd || '无'} → ${after.cwd || '无'}`)
  }
  const bTags = new Set(Array.isArray(before.tags) ? before.tags : [])
  const aTags = new Set(Array.isArray(after.tags) ? after.tags : [])
  const added = [...aTags].filter((t) => !bTags.has(t))
  const removed = [...bTags].filter((t) => !aTags.has(t))
  if (added.length || removed.length) {
    lines.push(`能力标签：${added.map((t) => '+' + t).concat(removed.map((t) => '-' + t)).join(' ')}`)
  }
  if ((before.about || null) !== (after.about || null)) {
    lines.push(`擅长的：${after.about || '（清空）'}`)
  }
  return lines
}

/** Refresh a card's capability snapshot from the live agent, in place. */
function syncCapabilities(card, preset, header, agent) {
  const previous = card.capabilities || {}
  const next = {
    ...previous,
    preset: preset.id,
    cwd: header.cwd || null,
    model: modelOf(agent),
    tags: Array.isArray(previous.tags) ? previous.tags : [],
    about: previous.about || null
  }
  const changed = JSON.stringify(next) !== JSON.stringify(previous)
  if (changed) card.capabilities = next
  return changed
}

export function isAutoNick(card) {
  if (card.autoNick === true) return true
  const preset = card.capabilities && card.capabilities.preset
  // 旧版本会拿"模式名"当昵称（standard、standard#2…），这些都属于自动生成。
  if (preset && (card.nickname === preset || String(card.nickname || '').startsWith(`${preset}#`))) return true
  return /^会话S\d+$/.test(String(card.nickname || ''))
}

function uniqueNick(cards, base, selfId) {
  const taken = new Set(
    Object.values(cards.items || {})
      .filter((c) => c.id !== selfId)
      .map((c) => c.nickname)
  )
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base}#${n}`)) n += 1
  return `${base}#${n}`
}

/**
 * Get (or create) the card of the calling session.
 * Skips nothing: callers decide whether the session is eligible.
 *
 * 人设（persona）与模式（preset）在这里被彻底分开：
 * 人设问人设插件（dsh-persona-dafeiyu 的 bridge），模式才用 agentPresets。
 */
export async function ensureCard(ctx, store, agent) {
  if (!agent || !agent.id) throw new Error('本工具只能在某个会话内调用（拿不到当前会话上下文）')
  const sid = agent.id
  const header = agent.session?.header || {}
  const preset = await resolvePreset(ctx, agent)
  const status = await readPersonaStatus(ctx, { sessionId: sid, cwd: header.cwd })
  const autoPersona = personaOf(status, { presetName: preset.name || preset.id || null })
  const db = store.cards()
  let changed = false
  let card = db.items[sid]

  if (!card) {
    const index = db.next || 1
    const shortId = 'S' + String(index).padStart(2, '0')
    db.next = index + 1
    const baseNick = (autoPersona && autoPersona.name) || preset.name || `会话${shortId}`
    card = {
      id: sid,
      shortId,
      nickname: uniqueNick(db, baseNick, sid),
      autoNick: true,
      persona: autoPersona,
      capabilities: { preset: preset.id, cwd: header.cwd || null, model: modelOf(agent), tags: [], about: null },
      cloneOf: null,
      note: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
    db.items[sid] = card
    store.saveCards(db)
    return card
  }

  if (syncCapabilities(card, preset, header, agent)) changed = true
  // 冷会话（只在 sessionQuery 里见过的）一旦活过来，就按活会话的状态刷新。
  if (card.cold === true) {
    card.cold = false
    changed = true
  }
  // 用户/自己显式写过的人设不覆盖；其余一律跟随人设插件的最新解析结果。
  if (!(card.persona && card.persona.manual === true)) {
    if (JSON.stringify(autoPersona) !== JSON.stringify(card.persona || null)) {
      card.persona = autoPersona
      changed = true
    }
  }
  // 昵称是自动生成的话，跟人设名走（人设变了不留下 standard / 会话S03 这种空壳名字）。
  // 没启用人设时也不该顶着一个 preset 名（standard），改用会话编号名。
  const personaName = (autoPersona && autoPersona.name) || null
  const nickTarget = personaName || `会话${card.shortId}`
  if (isAutoNick(card) && card.nickname !== nickTarget) {
    card.nickname = uniqueNick(db, nickTarget, sid)
    card.autoNick = true
    changed = true
  }
  if (changed) {
    card.updatedAt = Date.now()
    store.saveCards(db)
  }
  return card
}

/** Register (or upgrade) a card for a session we cannot inspect as a live agent yet (e.g. a clone). */
export function createCardFor(store, sessionId, { nickname, persona = null, capabilities = {}, cloneOf = null, note = null } = {}) {
  const db = store.cards()
  const existing = db.items[sessionId]
  if (existing) {
    // agent/created 可能在分身复制完人设前已抢先建过默认名片，这里把分身属性补齐合并。
    if (nickname) {
      existing.nickname = uniqueNick(db, nickname, sessionId)
      existing.autoNick = false
    }
    if (persona) existing.persona = persona
    const mergedCap = { preset: null, cwd: null, model: null, tags: [], about: null, ...(existing.capabilities || {}) }
    for (const [k, v] of Object.entries(capabilities || {})) {
      if (v !== null && v !== undefined) mergedCap[k] = v
    }
    existing.capabilities = mergedCap
    if (cloneOf) existing.cloneOf = cloneOf
    if (note !== null && note !== undefined) existing.note = note
    if (existing.cold === true) existing.cold = false
    existing.updatedAt = Date.now()
    store.saveCards(db)
    return existing
  }
  const index = db.next || 1
  const shortId = 'S' + String(index).padStart(2, '0')
  db.next = index + 1
  const baseNick = nickname || `会话${shortId}`
  const card = {
    id: sessionId,
    shortId,
    nickname: uniqueNick(db, baseNick, sessionId),
    autoNick: false,
    persona: persona || null,
    capabilities: { preset: null, cwd: null, model: null, tags: [], about: null, ...capabilities },
    cloneOf: cloneOf || null,
    note: note || null,
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  db.items[sessionId] = card
  store.saveCards(db)
  return card
}

/**
 * Register a card for a session that has no live agent (e.g. a session of
 * another workspace that the user has not opened in this process yet).
 * 人设仍然是问 bridge 拿的——bridge 只是读存储，冷会话一样有结果。
 */
export async function registerSessionCard(ctx, store, { sessionId, cwd } = {}) {
  const db = store.cards()
  if (db.items[sessionId]) return db.items[sessionId]
  const status = await readPersonaStatus(ctx, { sessionId, cwd })
  const persona = personaOf(status, { presetName: null })
  const index = db.next || 1
  const shortId = 'S' + String(index).padStart(2, '0')
  db.next = index + 1
  const base = (persona && persona.name) || `会话${shortId}`
  const card = {
    id: sessionId,
    shortId,
    nickname: uniqueNick(db, base, sessionId),
    autoNick: true,
    persona,
    capabilities: { preset: null, cwd: cwd || null, model: null, tags: [], about: null },
    cloneOf: null,
    note: null,
    cold: true,
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  db.items[sessionId] = card
  store.saveCards(db)
  return card
}

/**
 * Refresh the persona of a card that has no live agent (cold session).
 * Returns true when the card changed.
 */
export async function refreshColdPersona(ctx, store, card) {
  if (!card || card.cold !== true) return false
  if (card.persona && card.persona.manual === true) return false
  const status = await readPersonaStatus(ctx, { sessionId: card.id, cwd: card.capabilities && card.capabilities.cwd })
  const persona = personaOf(status, { presetName: (card.capabilities && card.capabilities.preset) || null })
  const db = store.cards()
  const latest = db.items[card.id]
  if (!latest || latest.cold !== true) return false
  if (latest.persona && latest.persona.manual === true) return false
  if (JSON.stringify(persona) === JSON.stringify(latest.persona || null)) return false
  latest.persona = persona
  latest.updatedAt = Date.now()
  store.saveCards(db)
  return true
}

/** Resolve a peer by session id, short id (S02) or nickname. */
export function resolvePeer(cards, token) {
  const raw = String(token == null ? '' : token).trim()
  if (!raw) throw new Error('缺少对方标识：请传编号（如 S02）或昵称')
  const items = Object.values(cards.items || {})
  if (cards.items[raw]) return cards.items[raw]
  const lower = raw.toLowerCase()
  const byShort = items.find((c) => String(c.shortId).toLowerCase() === lower)
  if (byShort) return byShort
  const byNick = items.filter((c) => c.nickname === raw)
  if (byNick.length === 1) return byNick[0]
  if (byNick.length > 1) {
    throw new Error(`昵称「${raw}」不唯一，请改用编号：${byNick.map((c) => c.shortId).join('、')}`)
  }
  const fuzzy = items.filter((c) => String(c.nickname).includes(raw))
  if (fuzzy.length === 1) return fuzzy[0]
  if (fuzzy.length > 1) {
    throw new Error(`「${raw}」匹配到多个会话，请改用编号：${fuzzy.map((c) => c.shortId).join('、')}`)
  }
  throw new Error(`找不到会话「${raw}」，可用 circle_list 查看所有对话框`)
}

export function newMessageId() {
  return `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/** The text a peer session receives, wrapped as one user-visible message. */
export function formatMessage(store, fromCard, msg) {
  const kind = KIND_LABEL[msg.kind] || msg.kind
  // 只保留"聊天内容"：一行来源 + 正文，其余提示放到系统提示里。
  const lines = [
    `[人设圈 · ${kind}] ${fromCard.shortId}「${fromCard.nickname}」：`,
    String(msg.body)
  ]
  if (msg.kind === 'task') {
    lines.push('', '（工作 · 任务：做完用 circle_send，kind=report 回执）')
  } else if (msg.kind === 'report') {
    lines.push('', '（工作 · 回执）')
  } else if (msg.kind === 'profile-update') {
    lines.push('', '（对方更新了名片：昵称/人设/能力，必要时刷新你对它的印象）')
  }
  if (msg.note) lines.push('', '（' + msg.note + '）')
  return lines.join('\n')
}
