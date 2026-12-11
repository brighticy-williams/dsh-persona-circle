// 人设解析：本插件自己**不判定**人设，改问正在管理人设的插件。
//
// 现状：`dsh-persona-dafeiyu` 是纯 systemPrompt 插件——它把某条人设正文注入
// system prompt，宿主里没有 "persona" 服务可查（2026-12 核实：全量 Host 服务里没有）。
// 但它为浏览器半提供了 loopback bridge：
//   GET  /api/dsh-persona-dafeiyu/status?sessionId=&cwd=  → 含 effective / sessionOff
//   POST /api/dsh-persona-dafeiyu/mutate                  → set-session-persona
// 走这条通道比自己解析 personas.json 更稳：内置人设（大肥鱼/阿茶/听澜…）的目录、
// 会话档 → 工作区档 → 全局档的回落顺序、`\u0000none`（本会话不启用人设）这类哨兵，
// 全由对方插件自己算，界面与提示词不会漂移。

const STATUS_PATH = '/api/dsh-persona-dafeiyu/status'
const MUTATE_PATH = '/api/dsh-persona-dafeiyu/mutate'
const TTL_MS = 8000
const TIMEOUT_MS = 1500

const cache = new Map()

function originOf(ctx) {
  try {
    const server = ctx.get('webServer')
    if (server && typeof server.getOrigin === 'function') return server.getOrigin()
  } catch {
    /* no web server (headless / CLI): persona bridge unavailable */
  }
  return null
}

function cacheGet(key) {
  const hit = cache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > TTL_MS) {
    cache.delete(key)
    return null
  }
  return hit.value
}

function cacheSet(key, value) {
  cache.set(key, { at: Date.now(), value })
  if (cache.size > 200) {
    const oldest = cache.keys().next().value
    cache.delete(oldest)
  }
}

/**
 * 问一次人设插件的状态。
 * 返回 `{ available:false }` 表示对方没装/没起来；`available:true` 时带：
 *   active      这一刻是否真的会注入人设正文
 *   name/id     生效的人设（可能为 null：本会话被设成「不启用」）
 *   resolvedBy  session | workspace | global
 *   sessionOff  本会话被显式设成不启用人设
 *   globalOff   全局人设被关掉
 *   mode        session（三档回落）| workspace
 *   catalog     库里的人设清单（id/name/description/enabled/builtin）
 */
export async function readPersonaStatus(ctx, { sessionId, cwd }) {
  if (!sessionId) return { available: false }
  const origin = originOf(ctx)
  if (!origin) return { available: false }
  const key = `${sessionId}|${cwd || ''}`
  const cached = cacheGet(key)
  if (cached) return cached
  let value = { available: false }
  try {
    const params = new URLSearchParams()
    params.set('sessionId', sessionId)
    if (cwd) params.set('cwd', cwd)
    const res = await fetch(`${origin}${STATUS_PATH}?${params.toString()}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    if (res.ok) {
      const body = await res.json()
      const snap = body && body.ok === true ? body.value : null
      if (snap) {
        const eff = snap.effective || null
        value = {
          available: true,
          plugin: snap.plugin || 'dsh-persona-dafeiyu',
          active: snap.active === true && eff !== null && eff.enabled !== false,
          name: eff ? eff.name || null : null,
          id: eff ? eff.id || null : null,
          resolvedBy: eff ? eff.source || null : null,
          sessionOff: snap.sessionOff === true,
          globalOff: snap.globalOff === true,
          mode: snap.mode || null,
          sessionPersona: snap.sessionPersona || null,
          workspacePersona: (snap.workspace && snap.workspace.persona) || null,
          catalog: Array.isArray(snap.personas)
            ? snap.personas.map((p) => ({
                id: p.id,
                name: p.name,
                description: p.description || null,
                enabled: p.enabled !== false,
                builtin: p.builtin === true
              }))
            : []
        }
      }
    }
  } catch {
    value = { available: false }
  }
  cacheSet(key, value)
  return value
}

/** 让某个会话继承另一条会话的人设选择（分身用）。 */
export async function copySessionPersona(ctx, { fromStatus, toSessionId }) {
  const origin = originOf(ctx)
  if (!origin || !toSessionId) return { ok: false, reason: 'bridge-unavailable' }
  if (!fromStatus || fromStatus.available !== true) return { ok: false, reason: 'no-source' }
  // 源会话没有显式的会话级选择时不必复制：同 cwd 的新会话本来就会落到同一个工作区人设。
  if (!fromStatus.sessionOff && !fromStatus.sessionPersona) return { ok: false, reason: 'nothing-to-copy' }
  const payload = fromStatus.sessionOff
    ? { action: 'set-session-persona', sessionId: toSessionId, none: true }
    : { action: 'set-session-persona', sessionId: toSessionId, personaId: fromStatus.sessionPersona.id }
  try {
    const res = await fetch(`${origin}${MUTATE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    const body = await res.json().catch(() => null)
    if (body && body.ok === true) {
      const prefix = `${toSessionId}|`
      for (const key of Array.from(cache.keys())) {
        if (key.startsWith(prefix)) cache.delete(key)
      }
      return { ok: true }
    }
    return { ok: false, reason: (body && body.error) || `http-${res.status}` }
  } catch (error) {
    return { ok: false, reason: String(error && error.message ? error.message : error) }
  }
}

/**
 * 把状态压成名片上的 `persona` 字段。
 * `presetName` 只作为"模式"兜底出现，绝不冒充人设——这正是上一版的 bug。
 */
export function personaOf(status, { presetName = null } = {}) {
  if (status && status.available === true) {
    if (status.active && status.name) {
      const entry = (status.catalog || []).find((p) => p.id === status.id) || null
      return {
        name: status.name,
        id: status.id,
        description: entry ? entry.description || null : null,
        source: 'persona-plugin',
        sourcePlugin: status.plugin || null,
        resolvedBy: status.resolvedBy || null,
        off: false,
        preset: presetName
      }
    }
    return {
      name: null,
      id: null,
      description: null,
      source: 'persona-plugin',
      sourcePlugin: status.plugin || null,
      resolvedBy: status.sessionOff ? 'session-off' : status.resolvedBy || null,
      off: status.sessionOff === true,
      preset: presetName
    }
  }
  // 没装人设插件：不再拿 preset 名充数，人设留空、模式单独记。
  return presetName
    ? { name: null, id: null, description: null, source: 'none', resolvedBy: null, off: false, preset: presetName }
    : null
}

/** 人设的一句话展示：`大肥鱼` / `已关闭` / `未指定`。 */
export function personaLabel(persona) {
  if (!persona) return '未指定'
  if (persona.name) return persona.name
  if (persona.off) return '不启用（用户设置）'
  return '未指定'
}
