// Delivery: put a message into the peer's inbox and (budget permitting) wake
// that session up with sessionController.prompt — which resumes cold sessions
// on its own and shows the text as a regular user message.
//
// Dialog continuity: replies must wake the other side too, otherwise a
// conversation dies after one exchange. Every pair therefore keeps a "dialog
// thread" (threads.json) with a hop counter; inside one thread the pair gap is
// relaxed, but the thread stops after CONFIG.maxDialogHops messages and cools
// down for CONFIG.dialogCooldownMs. Throttled messages still land in the inbox.
//
// The hop limit belongs to casual chat only: messages in work mode (an active
// superior/subordinate relation), and non-chat kinds such as task / report /
// approval / notice, neither count hops nor enter the chat cooldown. They are
// still subject to the per-session wake budget and the busy check.
import { CONFIG } from './config.js'
import { formatMessage, getRelation, isWork, pairKey } from './core.js'

const wakeLog = new Map() // sessionId -> number[] (timestamps)

function nextThreadId() {
  return 'conv-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
}

/**
 * 只有「非工作关系里的闲聊消息」才受轮数上限/冷却约束。
 * 工作模式的对话（未休眠的上下级关系）不限轮数；任务、回执、审批、通知等
 * 非闲聊消息也不占闲聊轮数。
 */
function hasChatTurnLimit(store, msg) {
  if ((msg.kind || 'chat') !== 'chat') return false
  return !isWork(getRelation(store, msg.from, msg.to))
}

function inspectThread(store, fromId, toId, now = Date.now()) {
  const key = pairKey(fromId, toId)
  const db = store.threads()
  const prev = db.byPair[key]

  // 冷却期内：同一条线程已到上限，先让双方都冷静一下。
  if (prev && prev.closedAt && now - prev.closedAt < CONFIG.dialogCooldownMs) {
    const left = Math.ceil((CONFIG.dialogCooldownMs - (now - prev.closedAt)) / 60000)
    return {
      key,
      db,
      thread: prev,
      isFresh: false,
      blocked: 'dialog-cooldown',
      hint: `你们这对对话框刚聊满 ${prev.hops} 条，冷却中（约 ${left} 分钟后可继续）。`
    }
  }

  // 没有线程、已关闭、或静默太久：准备开一条新的（保留上一次唤醒时间戳供间隔检查）。
  const isFresh = !prev || Boolean(prev.closedAt) || now - (prev.lastAt || 0) > CONFIG.dialogIdleMs
  const thread = isFresh
    ? {
        threadId: nextThreadId(),
        hops: 0,
        startedAt: now,
        lastAt: now,
        lastPairAt: (prev && prev.lastPairAt) || 0
      }
    : prev

  if (thread.hops >= CONFIG.maxDialogHops) {
    thread.closedAt = now
    db.byPair[key] = thread
    store.saveThreads(db)
    return {
      key,
      db,
      thread,
      isFresh: false,
      blocked: 'dialog-limit',
      hint: `你们已经自动聊了 ${thread.hops} 条，先停一下；等用户介入或 ${Math.round(CONFIG.dialogCooldownMs / 60000)} 分钟后再继续。`
    }
  }

  return { key, db, thread, isFresh, blocked: null, hint: null }
}

function commitThread(store, state, now = Date.now()) {
  const { key, db, thread } = state
  thread.hops += 1
  thread.lastAt = now
  db.byPair[key] = thread
  store.saveThreads(db)
  return { key, thread, hint: null }
}

/**
 * Open or advance the dialog thread between two sessions.
 * Returns { key, thread, blocked?, hint? } — `blocked` means "inbox only, no wake".
 */
export function advanceThread(store, fromId, toId) {
  const now = Date.now()
  const state = inspectThread(store, fromId, toId, now)
  if (state.blocked) {
    return { key: state.key, thread: state.thread, blocked: state.blocked, hint: state.hint }
  }
  return commitThread(store, state, now)
}

function budgetAllows(toId, nextHop, lastPairAt, now = Date.now()) {
  const recent = (wakeLog.get(toId) || []).filter((t) => now - t < CONFIG.windowMs)
  if (recent.length >= CONFIG.maxWakesPerWindow) {
    wakeLog.set(toId, recent)
    return 'budget'
  }
  // 同一对会话：只有线程开头那一条要求冷却间隔，线程内续聊放宽（否则回话会被拖断）。
  if (nextHop <= 1 && now - (lastPairAt || 0) < CONFIG.minPairIntervalMs) return 'interval'
  return null
}

function recordWake(store, key, toId) {
  const now = Date.now()
  wakeLog.set(toId, [...(wakeLog.get(toId) || []), now].slice(-128))
  if (!key) return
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
async function isRunning(controller, sessionId, signal) {
  try {
    if (!controller || typeof controller.state !== 'function') return false
    const state = await controller.state({ sessionId }, signal)
    return Boolean(state && state.running)
  } catch {
    return false
  }
}

// 唤醒投递后同步投递元数据到信箱记录：只标 via:'wake'（"正文已作为用户消息送达"），不标已读；
// AI 打开 circle_inbox 时看到的仍应是未读，等它真正读过（markRead）才置 readAt。
function markWoken(store, msg) {
  try {
    const list = store.inbox(msg.to)
    const row = Array.isArray(list) ? list.find((m) => m && m.id === msg.id) : null
    if (!row) return
    row.via = 'wake'
    if (msg.deliveredAt) row.deliveredAt = msg.deliveredAt
    if (msg.threadId) row.threadId = msg.threadId
    if (msg.hop != null) row.hop = msg.hop
    store.saveInbox(msg.to, list)
  } catch {
    // 信箱标记失败不影响投递本身
  }
}

export async function deliver({ ctx, store }, fromCard, msg, options = {}) {
  const wake = options.wake !== false
  if (!wake) {
    msg.skipped = 'passive'
    return msg
  }

  const controller = ctx.get('sessionController')
  // prompt() walks the caller's abort signal; a missing signal crashes it.
  const signal = (options.signal && typeof options.signal.throwIfAborted === 'function')
    ? options.signal
    : new AbortController().signal

  // 对方正在跑回合时只进信箱：它的系统提示每一步都会重注入「未读通讯 N 条」，
  // 下一步就能看到；再排一条唤醒只会让同一封信被读两遍（看起来像重复投递）。
  if (await isRunning(controller, msg.to, signal)) {
    msg.skipped = 'busy'
    msg.note = '对方正在运行：消息已进信箱，它下一步会看到未读提示；没有再排唤醒，避免同一封被读两遍。'
    return msg
  }

  const now = Date.now()
  let gate = null
  if (hasChatTurnLimit(store, msg)) {
    // 闲聊：沿用 maxDialogHops 跳上限 + 到顶冷却，首跳还要满足同一对的 5 秒间隔。
    const state = inspectThread(store, msg.from, msg.to, now)
    if (state.blocked) {
      msg.threadId = state.thread.threadId
      msg.hop = state.thread.hops
      msg.skipped = state.blocked
      msg.note = state.hint
      return msg
    }

    const nextHop = state.thread.hops + 1
    const denial = budgetAllows(msg.to, nextHop, state.thread.lastPairAt, now)
    if (denial) {
      msg.threadId = state.isFresh ? null : state.thread.threadId
      msg.hop = state.isFresh ? 0 : state.thread.hops
      msg.skipped = denial
      msg.note = '消息频率有点高，这条先留在信箱里，没有唤醒对方。'
      return msg
    }

    gate = commitThread(store, state, now)
    msg.threadId = gate.thread.threadId
    msg.hop = gate.thread.hops
  } else {
    // 工作模式 / 非闲聊消息：不占闲聊线程、不计跳数、不进对话冷却；
    // 只保留每个会话的唤醒预算（windowMs 内 maxWakesPerWindow 次）。
    const denial = budgetAllows(msg.to, 0, 0, now)
    if (denial) {
      msg.skipped = denial
      msg.note = '消息频率有点高，这条先留在信箱里，没有唤醒对方。'
      return msg
    }
  }

  const text = formatMessage(store, fromCard, msg)
  try {
    if (!controller || typeof controller.prompt !== 'function') {
      throw new Error('sessionController 服务不可用，无法投递')
    }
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
    recordWake(store, gate ? gate.key : null, msg.to)
    // 唤醒已经把正文作为用户消息送进去了：信箱只标 via='wake'（仍保留未读状态，但不再计入待处理提醒）。
    markWoken(store, msg)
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
