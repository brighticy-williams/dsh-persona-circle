// A deliberately small work-mode workflow: one record per assignment.
//
//   open   -> 派活（circle_send kind=task），生成 T<n>
//   done   -> circle_task done（接收方结单）
//   blocked-> circle_task block（接收方报告卡住）
//
// A `report` message settles the matching open task when it can be identified
// unambiguously (explicit taskId, or a single open task from that peer), so the
// common "派活 -> 回执" round trip needs no extra bookkeeping.
const MAX_TITLE = 80
const MAX_NOTE = 200
const MAX_DETAIL = 2000
const STALE_HOURS = 24

function clampText(value, max) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max) + '…' : text
}

export function ageText(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.round(hours / 24)} 天前`
}

export function createTask(store, { fromId, toId, title, detail, parentId }) {
  const db = store.tasks()
  const seq = Number(db.next) || 1
  const task = {
    id: `T${seq}`,
    from: fromId,
    to: toId,
    title: clampText(title, MAX_TITLE),
    detail: clampText(detail, MAX_DETAIL),
    status: 'open',
    note: null,
    parentId: parentId || null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    closedAt: null
  }
  db.next = seq + 1
  db.items[task.id] = task
  store.saveTasks(db)
  return task
}

function progressFromChildren(children) {
  const list = Array.isArray(children) ? children : []
  let done = 0
  let blocked = 0
  for (const task of list) {
    if (task.status === 'done') done += 1
    else if (task.status === 'blocked') blocked += 1
  }
  const settled = done + blocked
  return { total: list.length, settled, open: list.length - settled, done, blocked }
}

function buildChildrenIndex(items) {
  const index = new Map()
  for (const task of Object.values(items || {})) {
    if (!task || !task.parentId) continue
    let arr = index.get(task.parentId)
    if (!arr) {
      arr = []
      index.set(task.parentId, arr)
    }
    arr.push(task)
  }
  return index
}

/** 某个任务被拆出去的子任务（按创建顺序）。 */
export function childTasks(store, parentId) {
  const db = store.tasks()
  return Object.values(db.items)
    .filter((task) => task.parentId === parentId)
    .sort((a, b) => a.createdAt - b.createdAt)
}

/** { total, settled, open, done, blocked } —— 面板和提示里显示"子任务 2/3"。 */
export function taskProgress(store, taskId) {
  return progressFromChildren(childTasks(store, taskId))
}


export function findTask(store, ref) {
  const db = store.tasks()
  const id = String(ref == null ? '' : ref).trim().toUpperCase()
  return db.items[id] || null
}

export function settleTask(store, id, { byId, status, note }) {
  const db = store.tasks()
  const task = db.items[String(id).trim().toUpperCase()]
  if (!task) return { error: `没有任务 ${id}。用 circle_task action=list 看手上的任务。` }
  if (task.to !== byId) return { error: `任务 ${task.id} 不是派给你的（${task.to === task.from ? '?' : '接收方不是你'}），只能结自己的单。` }
  if (task.status !== 'open') return { error: `任务 ${task.id} 已经结过（${task.status}），不用重复结单。` }
  task.status = status === 'blocked' ? 'blocked' : 'done'
  task.note = note ? clampText(note, MAX_NOTE) : null
  task.updatedAt = Date.now()
  task.closedAt = task.updatedAt
  store.saveTasks(db)
  return { task }
}

// 回执消息自动结单：优先用显式 taskId，否则在这对关系只有唯一一条 open 任务且无刚结其他任务时自动结单。
export function settleForReport(store, { byId, toId, taskId }) {
  if (taskId) {
    const task = findTask(store, taskId)
    if (!task) return { error: `没有任务 ${taskId}，回执照常发，但没有结单。` }
    if (task.from !== toId || task.to !== byId) return { error: `任务 ${taskId} 不属于你们这对上下级，回执照常发，但没有结单。` }
    if (task.status !== 'open') return { task: null, alreadySettled: task }
    const result = settleTask(store, task.id, { byId, status: 'done', note: null })
    return result.error ? { error: result.error } : { task: result.task }
  }
  const db = store.tasks()
  const pairTasks = Object.values(db.items).filter((task) => task.to === byId && task.from === toId)
  const candidates = pairTasks.filter((task) => task.status === 'open').sort((a, b) => b.createdAt - a.createdAt)
  if (!candidates.length) return { task: null }
  if (candidates.length > 1) {
    return {
      task: null,
      error: `你们之间有 ${candidates.length} 条未结任务（${candidates.map((t) => t.id).join('、')}），未自动结单；如需结单请传 taskId。`
    }
  }
  const only = candidates[0]
  // 若刚刚通过 circle_task 手动结过另一条任务（例如标为 blocked 后紧接着发回执），不要误把剩下的 open 任务结成 done。
  const recentlyClosedOther = pairTasks.some(
    (t) => t.id !== only.id && t.closedAt && t.closedAt >= only.createdAt && Date.now() - t.closedAt < 2 * 60 * 1000
  )
  if (recentlyClosedOther) {
    return {
      task: null,
      error: `未传 taskId，且刚结过另一条任务；为避免误结 ${only.id}，本次回执未自动结单（如需结 ${only.id} 请显式传 taskId="${only.id}"）。`
    }
  }
  const result = settleTask(store, only.id, { byId, status: 'done', note: null })
  return result.error ? { error: result.error } : { task: result.task }
}

export function openTasks(store, sessionId) {
  const db = store.tasks()
  const all = Object.values(db.items)
    .filter((task) => task.status === 'open' && (task.to === sessionId || task.from === sessionId))
    .sort((a, b) => b.createdAt - a.createdAt)
  return {
    incoming: all.filter((task) => task.to === sessionId),
    outgoing: all.filter((task) => task.from === sessionId)
  }
}

function selfId(me) {
  return typeof me === 'string' ? me : me && me.id
}

export function taskRows(store, me, resolveDisplay) {
  const db = store.tasks()
  const id = selfId(me)
  const childrenIndex = buildChildrenIndex(db.items)
  const tasks = Object.values(db.items)
    .filter((task) => task.to === id || task.from === id)
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'open' ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
    .slice(0, 40)
  return tasks.map((task) => {
    const incoming = task.to === id
    const peerId = incoming ? task.from : task.to
    return {
      id: task.id,
      direction: incoming ? 'in' : 'out',
      peer: resolveDisplay(peerId),
      title: task.title,
      status: task.status,
      note: task.note,
      parentId: task.parentId || null,
      progress: progressFromChildren(childrenIndex.get(task.id)),
      age: ageText(Date.now() - (task.status === 'open' ? task.createdAt : task.updatedAt)),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    }
  })
}

export function taskLines(store, me, archived) {
  const db = store.cards()
  const tasksDb = store.tasks()
  const childrenIndex = buildChildrenIndex(tasksDb.items)
  const id = selfId(me)
  const allOpen = Object.values(tasksDb.items)
    .filter((task) => task.status === 'open' && (task.to === id || task.from === id))
    .sort((a, b) => b.createdAt - a.createdAt)
  const incoming = allOpen.filter((task) => task.to === id)
  const outgoing = allOpen.filter((task) => task.from === id)
  const lines = []
  for (const task of incoming.slice(0, 5)) {
    if (archived && archived.has(task.from)) continue
    const card = db.items[task.from]
    const who = card ? `${card.shortId}「${card.nickname}」` : task.from
    const parent = task.parentId ? `（T${task.parentId.slice(1)} 拆出来的）` : ''
    const prog = progressText(progressFromChildren(childrenIndex.get(task.id)))
    lines.push(
      `- 待办任务 ${task.id}${parent}（来自 ${who}，${ageText(Date.now() - task.createdAt)}）：${task.title}${prog}` +
        ` —— 做完用 circle_task(action:'done', id:'${task.id}')，卡住用 action:'block'`
    )
  }
  for (const task of outgoing.slice(0, 5)) {
    if (archived && archived.has(task.to)) continue
    const card = db.items[task.to]
    const who = card ? `${card.shortId}「${card.nickname}」` : task.to
    const hours = (Date.now() - task.createdAt) / 3600000
    const stale = hours > STALE_HOURS ? `（已超过 ${STALE_HOURS} 小时，可以催一下或和用户确认）` : ''
    const prog = progressText(progressFromChildren(childrenIndex.get(task.id)))
    lines.push(`- 已派给 ${who} 的任务 ${task.id}（${ageText(Date.now() - task.createdAt)}，待回执）${prog}：${task.title}${stale}`)
  }
  return lines
}

/** "（子任务 2/3 结单）"，没有子任务时返回空串。 */
export function progressText(progress) {
  if (!progress || !progress.total) return ''
  return `（子任务 ${progress.settled}/${progress.total} 结单${progress.blocked ? `，${progress.blocked} 个卡住` : ''}）`
}
