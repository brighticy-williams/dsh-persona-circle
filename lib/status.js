// 面板药丸的静默状态通道（Host 半）。
//
// 为什么不复用 /circle pending：DSH 的每条 slash 命令都会写 command/run + command/done
// 两条会话事件，并生成一个 command flowItem；即使 commandview 返回 null，外层 flowItem
// 仍占 4px 间距。药丸每 5 秒轮询一次，就会让空闲对话持续上移、并把会话日志刷满。
// 这里注册一个只读的 exact Web 路由，由浏览器同源 fetch 直接读取 store——不经过命令
// 执行器、不写任何会话事件、不产生 flowItem。鉴权沿用宿主默认的 auth:'required'。
import { pendingFor } from './approval.js'
import { isPending } from './messages.js'

export const STATUS_PATH = '/persona-circle/status'

/** 轻量状态快照：本会话作为审批根会话的待审批编号 + 未读来信数。 */
export function statusSnapshot(store, sessionId) {
  const approvals = pendingFor(store, sessionId)
    .filter((a) => a && a.alive !== false)
    .map((a) => a.id)
  const unread = store.inbox(sessionId).filter((m) => isPending(m)).length
  return { ok: true, approvals, unread }
}

/** Fetch 风格的 WebResource：GET/HEAD /persona-circle/status?sessionId=<id> */
export function createStatusResource(store) {
  return async (request) => {
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }
    try {
      const url = new URL(request.url, 'http://persona-circle.local')
      const sessionId = String(url.searchParams.get('sessionId') || '').trim()
      if (!sessionId || sessionId.length > 200) {
        return new Response(JSON.stringify({ ok: false, error: 'sessionId is required' }), { status: 400, headers })
      }
      return new Response(JSON.stringify(statusSnapshot(store, sessionId)), { status: 200, headers })
    } catch (error) {
      return new Response(JSON.stringify({ ok: false, error: String((error && error.message) || error) }), { status: 500, headers })
    }
  }
}
