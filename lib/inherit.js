// 继承（/circle inherit <旧对话> / 面板「继承旧对话」）：
//   把旧对话的对话内容压缩成一份摘要带进本对话，把旧对话归档；
//   顺手把旧对话的名字（仅当本对话还是自动命名时）、空着的标签/擅长/备注、
//   别人对它的印象、它的人际关系（含上下级，可覆盖本对话已有的同一条关系）接过来。
// 原则：新对话已有的内容不覆盖；只有人际关系允许覆盖。
import { archivedSessionIds } from './archive.js'
import { displayOf, isAutoNick, pairKey, resolvePeer } from './core.js'

/** 摘要字符数上限（注入系统提示时也用这个）。 */
export const SUMMARY_MAX = 12000
const DIGEST_USER_MAX = 400
const DIGEST_ASSISTANT_MAX = 600
const DIGEST_KEEP = 30
const DIGEST_TOTAL = 9000

function safeGet(ctx, name) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get(name) : null
  } catch {
    return null
  }
}

/** ContentBlock[] / string / message → 纯文本（只取文本块，跳过工具调用和图片）。 */
export function contentText(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = []
    for (const block of content) {
      if (!block) continue
      if (typeof block === 'string') {
        parts.push(block)
        continue
      }
      const type = block.type
      if ((type === 'text' || type === 'input_text' || type === 'output_text') && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
    return parts.join('\n')
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

function clip(text, max) {
  const s = String(text).replace(/\r\n/g, '\n').trim()
  if (s.length <= max) return s
  return s.slice(0, max).replace(/\s+$/, '') + '…'
}

/** 宿主注入的提醒/记忆/时间上下文不是真正的对话内容，做摘录时跳过。 */
function isInjectedText(text) {
  const t = String(text || '').trim()
  if (!t) return true
  if (t.startsWith('<system-reminder>')) return true
  if (t.startsWith('可能相关的记忆')) return true
  if (t.startsWith('[meow-memory')) return true
  if (t.startsWith('Time sampled while')) return true
  if (t.startsWith('The following information') || t.startsWith('<available_skills>')) return true
  return false
}

/**
 * 纯函数：把会话事件摘录压缩成一份可读摘要文本。
 * 不调用模型，只保留最近的有效发言（用户/助手正文），丢掉工具调用与中间细节。
 */
export function digestEvents(events) {
  const items = []
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev) continue
    if (ev.type === 'user/message') {
      const data = ev.data || {}
      const text = contentText(data.content !== undefined ? data.content : data)
      if (!text.trim() || isInjectedText(text)) continue
      items.push({ role: 'user', text: clip(text, DIGEST_USER_MAX) })
    } else if (ev.type === 'assistant/message') {
      const data = ev.data || {}
      const msg = data.message || data
      const text = contentText(msg.content !== undefined ? msg.content : msg)
      if (!text.trim()) continue
      items.push({ role: 'assistant', text: clip(text, DIGEST_ASSISTANT_MAX) })
    }
  }
  const picked = items.slice(-DIGEST_KEEP * 2)
  const out = []
  let size = 0
  for (let i = picked.length - 1; i >= 0; i -= 1) {
    const it = picked[i]
    const line = `${it.role === 'user' ? '用户' : '我'}：${it.text}`
    if (size + line.length > DIGEST_TOTAL && out.length > 0) break
    out.push(line)
    size += line.length + 1
  }
  out.reverse()
  const text = out.length
    ? `【旧对话摘录压缩】旧对话共 ${items.length} 条有效发言，下面按时间顺序保留最近 ${out.length} 条（工具调用与中间细节已省略）：\n${out.join('\n')}`
    : ''
  return { text: text.slice(0, SUMMARY_MAX), count: items.length, kept: out.length }
}

/**
 * 生成旧对话的压缩摘要：
 *   1) 首选宿主 compaction 服务对旧会话做一次真正的 LLM 压缩，取它的摘要文本；
 *   2) 不可用/失败/超时则退回到确定性的摘录压缩（digestEvents）。
 * 返回 { text, mode: 'compaction' | 'digest', fallbackReason? }
 */
export async function summarizeForInheritance(ctx, sessionId, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 120000
  const signal = options.signal
  const sc = safeGet(ctx, 'sessionController')
  // 正在跑的不动它。注意宿主契约：state 是异步的、参数是 ({ sessionId }, signal)。
  // （0.7.1 首版误写成同步的 state(sessionId)，Promise 被拒后成了未处理异常，把整个宿主带崩了。）
  let st = null
  try {
    if (sc && typeof sc.state === 'function') st = await sc.state({ sessionId }, signal)
  } catch {
    st = null
  }
  if (st && (st.running === true || st.active === true)) {
    throw new Error('旧对话还在运行：先等它这一轮跑完（或停掉它）再继承')
  }

  let compacted = null
  let fallbackReason = null
  const compaction = safeGet(ctx, 'compaction')
  if (compaction && typeof compaction.compactNow === 'function' && sc && typeof sc.resolveAgent === 'function' && options.useCompaction !== false) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    const forwardAbort = () => ac.abort()
    if (signal) {
      if (signal.aborted) ac.abort()
      else if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', forwardAbort, { once: true })
    }
    try {
      const resolved = await sc.resolveAgent(sessionId)
      const agent = resolved && resolved.agent
      if (agent) {
        const out = await compaction.compactNow(agent, ac.signal)
        const text = out && out.summary ? contentText(out.summary).trim() : ''
        if (text) compacted = text.slice(0, SUMMARY_MAX)
        else fallbackReason = '压缩服务没有返回摘要'
      } else {
        fallbackReason = '取不到旧会话的 agent'
      }
    } catch (error) {
      fallbackReason = String((error && error.message) || error)
    } finally {
      clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', forwardAbort)
    }
  }
  if (compacted) return { text: compacted, mode: 'compaction' }

  // 摘录兜底：先读持久化日志（冷会话也能读），再退回活 agent 的事件
  let events = []
  try {
    const q = safeGet(ctx, 'sessionQuery')
    if (q && typeof q.readSession === 'function') {
      const snap = await q.readSession(sessionId)
      if (snap && Array.isArray(snap.events)) events = snap.events
    }
  } catch {
    /* fall through to live agent */
  }
  if (!events.length && sc && typeof sc.resolveAgent === 'function') {
    try {
      const resolved = await sc.resolveAgent(sessionId)
      const agent = resolved && resolved.agent
      const session = agent && agent.session
      if (session && typeof session.snapshotEvents === 'function') events = session.snapshotEvents()
    } catch {
      /* ignore */
    }
  }
  const digest = digestEvents(events)
  if (!digest.text) {
    throw new Error(
      fallbackReason
        ? `旧对话压缩失败（${fallbackReason}），而且读不到可摘录的对话内容`
        : '旧对话里没有可继承的对话内容'
    )
  }
  return { text: digest.text, mode: 'digest', fallbackReason, kept: digest.kept, count: digest.count }
}

function cloneValue(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return value
  }
}

/**
 * 把旧对话「柔性属性」合并进新对话（同步写盘）：
 *   - 昵称：本对话仍是自动命名 → 换成旧对话的名字；已有自己名字 → 保留
 *   - tags / about / note：新对话为空才补，不覆盖已有
 *   - 印象：别人对旧对话的印象、旧对话对别人的印象 → 新对话对应位置为空才补
 *   - 人际关系（含上下级）：旧对话的每条关系改指向新对话，覆盖新对话已有的同一条关系
 *   - 旧对话卡标记 inheritedBy，新对话卡记 inheritedFrom + inherited 摘要
 */
export function mergeInheritance(store, meId, fromId, summary, meta = {}) {
  const db = store.cards()
  const me = db.items[meId]
  const old = db.items[fromId]
  if (!me) throw new Error('本会话还没有名片')
  if (!old) throw new Error('旧对话不存在')
  if (meId === fromId) throw new Error('不能继承自己')
  if (old.inheritedBy && old.inheritedBy !== meId) {
    const heir = db.items[old.inheritedBy]
    throw new Error(`${displayOf(old)} 已经被 ${heir ? displayOf(heir) : old.inheritedBy} 继承了，不能重复继承`)
  }
  if (me.inheritedFrom) {
    const src = db.items[me.inheritedFrom]
    throw new Error(`本对话已经继承了 ${src ? displayOf(src) : me.inheritedFrom}，不能再次继承`)
  }
  const text = String(summary == null ? '' : summary).trim()
  if (!text) throw new Error('继承摘要为空')

  const report = { nickname: null, tags: [], about: null, note: null, impressions: 0, relations: 0, releasedName: null }
  const oldName = old.nickname

  // 1) 名字：只在本对话还是自动命名时继承
  if (isAutoNick(me) && oldName) {
    me.nickname = oldName
    me.autoNick = false
    report.nickname = oldName
  }
  // 1b) 旧对话归档时让出昵称：名片按昵称查重，旧名片若还占着原名，新对话之后想改回原名会被「已被其他会话使用」拦住。
  //     旧名片改名为「原名（已归档）」留作历史，原名就空出来了。
  if (oldName) {
    old.inheritedName = oldName
    const clash = (n) => Object.values(db.items).some((c) => c && c.id !== fromId && c.nickname === n)
    let tomb = `${oldName}（已归档）`.slice(0, 32)
    let i = 2
    while (clash(tomb)) {
      const suffix = `·归档${i}`
      tomb = `${oldName.slice(0, 32 - suffix.length)}${suffix}`
      i += 1
    }
    old.nickname = tomb
    report.releasedName = oldName
  }
  // 2) 标签 / 擅长 / 备注：只补空缺
  const cap = me.capabilities || (me.capabilities = { preset: null, cwd: null, model: null, tags: [], about: null })
  if ((!Array.isArray(cap.tags) || cap.tags.length === 0) && old.capabilities && Array.isArray(old.capabilities.tags) && old.capabilities.tags.length) {
    cap.tags = old.capabilities.tags.slice(0, 12).map(String)
    report.tags = cap.tags.slice()
  }
  if (!cap.about && old.capabilities && old.capabilities.about) {
    cap.about = String(old.capabilities.about)
    report.about = cap.about
  }
  if (!me.note && old.note) {
    me.note = String(old.note)
    report.note = me.note
  }

  // 3) 印象：两个方向都只补空缺
  const impressions = store.impressions()
  const oldRow = impressions[fromId] || {}
  const myRow = impressions[meId] && typeof impressions[meId] === 'object' ? impressions[meId] : {}
  for (const [subjectId, val] of Object.entries(oldRow)) {
    if (!val || subjectId === fromId || subjectId === meId) continue
    if (!myRow[subjectId]) {
      myRow[subjectId] = cloneValue(val)
      report.impressions += 1
    }
  }
  impressions[meId] = myRow
  for (const [viewerId, row] of Object.entries(impressions)) {
    if (!row || typeof row !== 'object' || viewerId === fromId || viewerId === meId) continue
    if (row[fromId] && !row[meId]) {
      row[meId] = cloneValue(row[fromId])
      report.impressions += 1
    }
  }
  store.saveImpressions(impressions)

  // 4) 人际关系：旧对话的每条关系改挂到新对话上，覆盖新对话已有同一条关系
  const relations = store.relations()
  for (const [key, rec] of Object.entries(relations)) {
    if (!rec || typeof rec !== 'object') continue
    const parts = String(key).split('|')
    if (parts.length !== 2) continue
    if (parts[0] !== fromId && parts[1] !== fromId) continue
    const other = parts[0] === fromId ? parts[1] : parts[0]
    if (!other || other === meId || other === fromId) continue
    const copy = { ...rec }
    if (copy.superiorId === fromId) copy.superiorId = meId
    copy.inheritedFrom = fromId
    copy.updatedAt = Date.now()
    if (copy.mode === 'work' && copy.superiorId !== meId && copy.superiorId !== other) continue
    relations[pairKey(meId, other)] = copy
    report.relations += 1
  }
  store.saveRelations(relations)

  // 5) 名片
  const now = Date.now()
  me.inheritedFrom = fromId
  me.inherited = {
    fromId,
    fromShortId: old.shortId,
    fromNickname: oldName || old.nickname,
    summary: text,
    mode: meta.mode || 'digest',
    chars: text.length,
    at: now
  }
  me.updatedAt = now
  old.inheritedBy = meId
  old.updatedAt = now
  store.saveCards(db)
  return report
}

/**
 * 继承流程：校验 → 压缩旧对话 → 归档旧对话 → 合并进新对话。
 * token 可以是旧对话的编号（S29）、昵称或完整 sessionId。
 */
export async function inheritDialog(ctx, store, meId, token, options = {}) {
  const db = store.cards()
  const me = db.items[meId]
  if (!me) throw new Error('本会话还没有名片')
  const old = resolvePeer(db, token)
  if (old.id === meId) throw new Error('不能继承自己')
  if (old.inheritedBy && old.inheritedBy !== meId) {
    const heir = db.items[old.inheritedBy]
    throw new Error(`${displayOf(old)} 已经被 ${heir ? displayOf(heir) : old.inheritedBy} 继承了，不能重复继承`)
  }
  if (me.inheritedFrom) {
    const src = db.items[me.inheritedFrom]
    throw new Error(`本对话已经继承了 ${src ? displayOf(src) : me.inheritedFrom}，不能再次继承`)
  }

  const summary = await summarizeForInheritance(ctx, old.id, { signal: options.signal, timeoutMs: options.timeoutMs })

  // 归档旧对话（已归档则跳过）
  let archivedNow = false
  if (!archivedSessionIds(store.root).has(old.id)) {
    const wc = safeGet(ctx, 'workspaceController')
    if (!wc || typeof wc.archiveSession !== 'function') throw new Error('宿主不支持归档会话，无法完成继承')
    await wc.archiveSession({ sessionId: old.id, stopActivity: false })
    archivedNow = true
  }

  const report = mergeInheritance(store, meId, old.id, summary.text, { mode: summary.mode })
  return {
    from: { shortId: old.shortId, nickname: old.nickname, sessionId: old.id },
    report,
    summary: { mode: summary.mode, chars: summary.text.length, preview: summary.text.slice(0, 160) },
    archived: true,
    archivedNow
  }
}

/** 面板/命令里展示的「可继承的旧对话」候选：已归档的排前面。 */
export function inheritCandidates(store, meId) {
  const db = store.cards()
  const me = db.items[meId]
  if (!me || me.inheritedFrom) return []
  const archived = archivedSessionIds(store.root)
  return Object.values(db.items)
    .filter((c) => c && c.id !== meId)
    .filter((c) => !c.inheritedBy || c.inheritedBy === meId)
    .map((c) => ({
      shortId: c.shortId,
      nickname: c.nickname,
      personaName: (c.persona && c.persona.name) || null,
      archived: archived.has(c.id),
      workspace: c.capabilities && c.capabilities.cwd ? c.capabilities.cwd.replace(/\\/g, '/').split('/').filter(Boolean).pop() || null : null
    }))
    .sort((a, b) => Number(b.archived) - Number(a.archived) || String(a.shortId).localeCompare(String(b.shortId)))
}
