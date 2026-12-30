import path from 'node:path'
import os from 'node:os'

// Tunables. Kept in code (no Config schema) so the plugin never depends on
// @deepseek-ai/schemastery at load time.
export const CONFIG = {
  /** how many wake-up deliveries one session may receive inside one window */
  maxWakesPerWindow: 20,
  /** sliding window for the wake budget, ms */
  windowMs: 10 * 60 * 1000,
  /** minimum gap between two wake-ups inside the same pair, ms */
  minPairIntervalMs: 5 * 1000,
  /** 闲聊上限：一对会话的闲聊线程连发这么多条就先停，等用户介入（工作模式不限轮数） */
  maxDialogHops: 30,
  /** 闲聊达到上限后的冷却时间，ms（冷却期内消息只进信箱，不唤醒） */
  dialogCooldownMs: 10 * 60 * 1000,
  /** 对话静默多久算"上一轮已经结束"，ms */
  dialogIdleMs: 30 * 60 * 1000,
  /** max messages kept per inbox */
  inboxCap: 200,
  /** max settled tasks kept in tasks.json (open tasks and their families are always kept) */
  tasksCap: 500,
  /** max decided/expired approvals kept in approvals.json (pending approvals are always kept) */
  approvalsCap: 300,
  /** max dialog thread pairs kept in threads.json */
  threadsCap: 500,
  /** inbox body shown to the model, chars */
  maxBodyChars: 6000,
  /** send body limit, chars */
  maxSendChars: 12000
}

export function storageRoot(config) {
  if (config && typeof config.storageDir === 'string' && config.storageDir.trim()) {
    return config.storageDir.trim()
  }
  const home = (process.env.DSH_HOME || '').trim()
  const base = home || path.join(os.homedir(), '.dsh')
  return path.join(base, 'storages', 'persona-circle')
}
