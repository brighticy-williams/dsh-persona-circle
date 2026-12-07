// Delivery: put a message into the peer's inbox and (budget permitting) wake
// that session up with sessionController.prompt — which resumes cold sessions
// on its own and shows the text as a regular user message.
//
// Dialog continuity: replies must wake the other side too, otherwise a
// conversation dies after one exchange. Every pair therefore keeps a "dialog
// thread" (threads.json) with a hop counter; inside one thread the pair gap is
// relaxed, but the thread stops after CONFIG.maxDialogHops messages and cools
// down for CONFIG.dialogCooldownMs. Throttled messages still land in the inbox.
import { CONFIG } from './config.js'
import { formatMessage, pairKey } from './core.js'

const wakeLog = new Map() // sessionId -> number[] (timestamps)

function nextThreadId() {
  return 'conv-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
}

/**
 * Open or advance the dialog thread between two sessions.
 * Returns { key, thread, blocked?, hint? } — `blocked` means "inbox only, no wake".
 */
export function advanceThread(store, fromId, toId) {
  const key = pairKey(fromId, toId)
  const db = store.threads()
  const now = Date.now()
  let thread = db.byPair[key]

  // 冷却期内：同一条线程已到上限，先让双方都冷静一下。
  if (thread && thread.closedAt && now - thread.closedAt < CONFIG.dialogCooldownMs) {
    const left = Math.ceil((CONFIG.dialogCooldownMs - (now - thread.closedAt)) / 60000)
    return {
      key,
      thread,
      blocked: 'dialog-cooldown',
      hint: `你们这对对话框刚聊满 ${thread.hops} 条，冷却中（约 ${left} 分钟后可继续）。`
    }
  }

  // 没有线程、已关闭、或静默太久：开一条新的。
  if (!thread || thread.closedAt || now - (thread.lastAt || 0) > CONFIG.dialogIdleMs) {
    thread = { threadId: nextThreadId(), hops: 0, startedAt: now, lastAt: now, lastPairAt: 0 }
    db.byPair[key] = thread
  }

  if (thread.hops >= CONFIG.maxDialogHops) {
    thread.closedAt = now
    store.saveThreads(db)
    return {
      key,
      thread,
      blocked: 'dialog-limit',
      hint: `你们已经自动聊了 ${thread.hops} 条，先停一下；等用户介入或 ${Math.round(CONFIG.dialogCooldownMs / 60000)} 分钟后再继续。`
    }
  }

  thread.hops += 1
  thread.lastAt = now
  db.byPair[key] = thread
  store.saveThreads(db)
  return { key, thread, hint: null }
}

function budgetAllows(toId, thread) {
  const now = Date.now()
  const recent = (wakeLog.get(toId) || []).filter((t) => now - t < CONFIG.windowMs)
  if (recent.length >= CONFIG.maxWakesPerWindow) {
    wakeLog.set(toId, recent)
    return 'budget'
  }
  // 同一对会话：只有线程开头那一条要求冷却间隔，线程内续聊放宽（否则回话会被拖断）。
  if (thread.hops <= 1 && now - (thread.lastPairAt || 0) < CONFIG.minPairIntervalMs) return 'interval'
  return null
}

function recordWake(store, key, toId) {
  const now = Date.now()
  wakeLog.set(toId, [...(wakeLog.get(toId) || []), now].slice(-128))
  const db = store.threads()
  if (db.byPair[key]) {
    db.byPair[key].lastPairAt = now
    store.saveThreads(db)
  }
}

/**
 * Deliver one message.
 * @param {object} deps { ctx, store }
 * @param {object} fromCard sender card
 * @param {object} msg      message envelope (mutated: deliveredAt / error / skipped / threadId / hop / note)
 * @param {{ wake?: boolean, signal?: AbortSignal }} options
 */
export async function deliver({ ctx, store }, fromCard, msg, options = {}) {
  const wake = options.wake !== false
  if (!wake) {
    msg.skipped = 'passive'
    return msg
  }

  const gate = advanceThread(store, msg.from, msg.to)
  msg.threadId = gate.thread.threadId
  msg.hop = gate.thread.hops
  if (gate.blocked) {
    msg.skipped = gate.blocked
    msg.note = gate.hint
    return msg
  }

  const denial = budgetAllows(msg.to, gate.thread)
  if (denial) {
    msg.skipped = denial
    msg.note = '消息频率有点高，这条先留在信箱里，没有唤醒对方。'
    return msg
  }

  const text = formatMessage(store, fromCard, msg)
  try {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      throw new Error('sessionController 服务不可用，无法投递')
    }
    // prompt() walks the caller's abort signal; a missing signal crashes it.
    const signal = (options.signal && typeof options.signal.throwIfAborted === 'function')
      ? options.signal
      : new AbortController().signal
    await controller.prompt(
      {
        requestId: `sc-${msg.id}`,
        sessionId: msg.to,
        mode: 'queue',
        content: [{ type: 'text', text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
      },
      signal
    )
    msg.deliveredAt = Date.now()
    recordWake(store, gate.key, msg.to)
  } catch (error) {
    msg.error = String((error && error.message) || error)
  }
  return msg
}

export function pushInbox(store, sessionId, msg) {
  const list = store.inbox(sessionId)
  list.push(msg)
  const capped = list.slice(-CONFIG.inboxCap)
  store.saveInbox(sessionId, capped)
  return capped
}
