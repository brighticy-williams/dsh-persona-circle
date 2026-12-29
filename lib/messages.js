// 信箱里"待处理"的判定，以及会话事件文本提取与宿主注入过滤。
//
// readAt 只代表"AI 通过 circle_inbox 真正读过并结掉"；via:'wake' 代表
// 这封信当初是作为唤醒用户消息送进对方的（正文已经直接读到了），
// 所以它虽然还是 read:false，但不算"新到的未读"，免得同一封信在读之后
// 又被摘要催一遍。
export function isPending(msg) {
  return Boolean(msg) && !msg.readAt && msg.via !== 'wake'
}

export function pendingOnly(list) {
  return Array.isArray(list) ? list.filter(isPending) : []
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

/** 宿主或记忆插件自动注入的上下文块不是真人发言，在摘录与任务轮判定中统一跳过。 */
export function isHostInjectedText(text) {
  const t = String(text || '').trim()
  if (!t) return true
  if (t.startsWith('<system-reminder>') || t.startsWith('<system_reminder>')) return true
  if (t.startsWith('可能相关的记忆')) return true
  if (t.startsWith('[meow-memory')) return true
  if (t.startsWith('Time sampled while')) return true
  if (t.startsWith('The following information') || t.startsWith('<available_skills>')) return true
  return false
}

/** 读取活会话（或快照）上的事件列表。 */
export function sessionEventsOf(agent) {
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
