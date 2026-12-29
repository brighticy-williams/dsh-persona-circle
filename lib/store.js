// Tiny file store shared by every session of this DSH home.
//
//   cards.json        { next: number, items: { [sessionId]: Card } }
//   relations.json    { [pairKey]: Relation }
//   impressions.json  { [viewerId]: { [subjectId]: Impression } }
//   threads.json      { byPair: { [pairKey]: DialogThread } }
//   tasks.json        { next: number, items: { [taskId]: Task } }
//   approvals.json    { next: number, items: { [approvalId]: Approval } }
//   approval-delegates.json { items: { [sessionId]: { toId, priority, updatedAt } } }
//   settings.json     { approvalFallback, approvalTimeoutMs, approvalForward }
//   inbox/<SID>.json  Message[]
//
// Reads are cached on the file mtime so several in-process readers see each
// other's writes (and a second DSH process would too). Writes are atomic
// (tmp file + rename) so a crash never leaves a half-written JSON file.
import fs from 'node:fs'
import path from 'node:path'
import { CONFIG } from './config.js'

function safeName(id) {
  return String(id).replace(/[^A-Za-z0-9._-]/g, '_')
}

function cloneData(value) {
  if (value === null || typeof value !== 'object') return value
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value))
  }
}

function pruneThreads(value) {
  if (!value || typeof value !== 'object' || !value.byPair || typeof value.byPair !== 'object') return value
  const entries = Object.entries(value.byPair)
  if (entries.length <= CONFIG.threadsCap) return value
  entries.sort(([, a], [, b]) => ((b && b.lastAt) || 0) - ((a && a.lastAt) || 0))
  const byPair = {}
  for (const [k, v] of entries.slice(0, CONFIG.threadsCap)) byPair[k] = v
  return { ...value, byPair }
}

function pruneApprovals(value) {
  if (!value || typeof value !== 'object' || !value.items || typeof value.items !== 'object') return value
  const all = Object.values(value.items).filter(Boolean)
  const pendingItems = []
  const settledItems = []
  for (const item of all) {
    if (item.status === 'pending') pendingItems.push(item)
    else settledItems.push(item)
  }
  if (settledItems.length <= CONFIG.approvalsCap) return value
  settledItems.sort((a, b) => ((b.decidedAt || b.createdAt || 0) - (a.decidedAt || a.createdAt || 0)))
  const items = {}
  for (const item of pendingItems) items[item.id] = item
  for (const item of settledItems.slice(0, CONFIG.approvalsCap)) items[item.id] = item
  return { ...value, items }
}

function pruneTasks(value) {
  if (!value || typeof value !== 'object' || !value.items || typeof value.items !== 'object') return value
  const map = value.items
  const all = Object.values(map).filter(Boolean)
  // open 任务以及与之有父子链关联的祖先/兄弟子任务一律保留，避免自动汇总丢失上下文
  const keepIds = new Set()
  for (const task of all) {
    if (task.status === 'open') {
      let cur = task
      while (cur && cur.id && !keepIds.has(cur.id)) {
        keepIds.add(cur.id)
        cur = cur.parentId ? map[cur.parentId] : null
      }
    }
  }
  let expanded = true
  while (expanded) {
    expanded = false
    for (const task of all) {
      if (task.parentId && keepIds.has(task.parentId) && !keepIds.has(task.id)) {
        keepIds.add(task.id)
        expanded = true
      }
    }
  }
  const settled = all.filter((t) => !keepIds.has(t.id))
  if (settled.length <= CONFIG.tasksCap) return value
  settled.sort((a, b) => ((b.closedAt || b.updatedAt || 0) - (a.closedAt || a.updatedAt || 0)))
  for (const task of settled.slice(0, CONFIG.tasksCap)) keepIds.add(task.id)
  const items = {}
  for (const task of all) {
    if (keepIds.has(task.id)) items[task.id] = task
  }
  return { ...value, items }
}

export class Store {
  constructor(root) {
    this.root = root
    this.cache = new Map()
  }

  ensure() {
    fs.mkdirSync(this.root, { recursive: true })
    fs.mkdirSync(path.join(this.root, 'inbox'), { recursive: true })
  }

  _read(rel, fallback) {
    const file = path.join(this.root, rel)
    try {
      const stat = fs.statSync(file)
      const hit = this.cache.get(file)
      if (hit && hit.mtimeMs === stat.mtimeMs) return cloneData(hit.value)
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))
      this.cache.set(file, { mtimeMs: stat.mtimeMs, value: cloneData(value) })
      return value
    } catch {
      return fallback
    }
  }

  _write(rel, value) {
    const file = path.join(this.root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const rand = Math.random().toString(36).slice(2, 6)
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${rand}.tmp`
    const payload = JSON.stringify(value, null, 2)
    try {
      fs.writeFileSync(tmp, payload, 'utf8')
      try {
        fs.renameSync(tmp, file)
      } catch (err) {
        const code = err && err.code
        if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
          fs.copyFileSync(tmp, file)
          try {
            fs.unlinkSync(tmp)
          } catch {
            /* cleaned in finally */
          }
        } else {
          throw err
        }
      }
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
      } catch {
        /* ignore tmp cleanup error */
      }
    }
    try {
      this.cache.set(file, { mtimeMs: fs.statSync(file).mtimeMs, value: cloneData(value) })
    } catch {
      this.cache.delete(file)
    }
    return value
  }

  cards() {
    const value = this._read('cards.json', null)
    if (value && typeof value === 'object' && value.items && typeof value.items === 'object') return value
    return { next: 1, items: {} }
  }

  saveCards(value) {
    return this._write('cards.json', value)
  }

  relations() {
    const value = this._read('relations.json', null)
    return value && typeof value === 'object' ? value : {}
  }

  saveRelations(value) {
    return this._write('relations.json', value)
  }

  impressions() {
    const value = this._read('impressions.json', null)
    return value && typeof value === 'object' ? value : {}
  }

  saveImpressions(value) {
    return this._write('impressions.json', value)
  }

  threads() {
    const value = this._read('threads.json', null)
    if (value && typeof value === 'object' && value.byPair && typeof value.byPair === 'object') return value
    return { byPair: {} }
  }

  saveThreads(value) {
    return this._write('threads.json', pruneThreads(value))
  }

  tasks() {
    const value = this._read('tasks.json', null)
    if (value && typeof value === 'object' && value.items && typeof value.items === 'object') return value
    return { next: 1, items: {} }
  }

  saveTasks(value) {
    return this._write('tasks.json', pruneTasks(value))
  }

  settings() {
    const value = this._read('settings.json', null)
    return value && typeof value === 'object' ? value : {}
  }

  saveSettings(value) {
    return this._write('settings.json', value)
  }

  approvals() {
    const value = this._read('approvals.json', null)
    if (value && typeof value === 'object' && value.items && typeof value.items === 'object') return value
    return { next: 1, items: {} }
  }

  saveApprovals(value) {
    return this._write('approvals.json', pruneApprovals(value))
  }

  approvalDelegates() {
    const value = this._read('approval-delegates.json', null)
    if (value && typeof value === 'object' && value.items && typeof value.items === 'object') return value
    return { items: {} }
  }

  saveApprovalDelegates(value) {
    return this._write('approval-delegates.json', value)
  }

  inbox(sessionId) {
    const value = this._read(path.join('inbox', safeName(sessionId) + '.json'), null)
    return Array.isArray(value) ? value : []
  }

  saveInbox(sessionId, value) {
    return this._write(path.join('inbox', safeName(sessionId) + '.json'), value)
  }
}
