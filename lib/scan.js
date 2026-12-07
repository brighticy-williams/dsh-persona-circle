// Cross-workspace discovery:会话不只属于当前工作区，人设圈要把别的工作区也找出来。
import { registerSessionCard, refreshColdPersona } from './core.js'

let lastScan = 0
const SCAN_TTL_MS = 15000
let lastColdRefresh = 0
const COLD_REFRESH_TTL_MS = 600000

/**
 * Materialise cards for sessions the plugin has never seen.
 * Uses `sessionQuery.listSessions()` — the host-wide corpus of persisted sessions,
 * across every workspace — not just the sessions live in this process.
 */
export async function scanSessions(ctx, store, { force = false, maxNew = 40 } = {}) {
  const now = Date.now()
  if (!force && now - lastScan < SCAN_TTL_MS) return { ok: true, skipped: true }
  lastScan = now

  const query = ctx.get('sessionQuery')
  if (!query || typeof query.listSessions !== 'function') {
    return { ok: false, reason: 'no-session-query' }
  }
  let records = []
  try {
    records = await query.listSessions()
  } catch {
    return { ok: false, reason: 'list-failed' }
  }
  if (!Array.isArray(records)) return { ok: false, reason: 'list-invalid' }

  const db = store.cards()
  const items = db.items || {}
  const missing = records.filter((r) => {
    const header = r && r.header
    if (!header || !header.id) return false
    if (items[header.id]) return false
    if (header.origin === 'subagent') return false
    return true
  })
  // 当前进程里活着（用户正开着）的会话优先登记，然后再按创建时间从新到旧。
  missing.sort((a, b) => Number(Boolean(b.live)) - Number(Boolean(a.live)) || (b.header.createdAt || 0) - (a.header.createdAt || 0))

  const created = []
  for (const record of missing.slice(0, maxNew)) {
    try {
      const card = await registerSessionCard(ctx, store, { sessionId: record.header.id, cwd: record.header.cwd })
      created.push({ shortId: card.shortId, nickname: card.nickname, live: Boolean(record.live) })
    } catch {
      /* one bad session must not abort the scan */
    }
  }
  return {
    ok: true,
    scanned: records.length,
    created,
    remaining: Math.max(0, missing.length - created.length)
  }
}

/** 冷会话的人设也可能被用户改过：每 10 分钟顺手刷两份。 */
export async function refreshSomeCold(ctx, store, max = 2) {
  const now = Date.now()
  if (now - lastColdRefresh < COLD_REFRESH_TTL_MS) return 0
  lastColdRefresh = now
  const cards = Object.values(store.cards().items || {}).filter((c) => c && c.cold)
  let done = 0
  for (const card of cards.slice(0, max)) {
    try {
      await refreshColdPersona(ctx, store, card)
      done += 1
    } catch {
      /* best effort */
    }
  }
  return done
}

/** 工作区短名，用于面板上区分"同一个工作区的人设圈"。 */
export function workspaceLabel(cwd) {
  if (!cwd) return '未分组'
  const parts = String(cwd).split(/[\\/]+/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : String(cwd)
}
