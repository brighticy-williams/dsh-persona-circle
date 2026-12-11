// 信箱里"待处理"的判定。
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
