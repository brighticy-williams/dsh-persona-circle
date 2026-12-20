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

function safeName(id) {
  return String(id).replace(/[^A-Za-z0-9._-]/g, '_')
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
      if (hit && hit.mtimeMs === stat.mtimeMs) return hit.value
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))
      this.cache.set(file, { mtimeMs: stat.mtimeMs, value })
      return value
    } catch {
      return fallback
    }
  }

  _write(rel, value) {
    const file = path.join(this.root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
    fs.renameSync(tmp, file)
    try {
      this.cache.set(file, { mtimeMs: fs.statSync(file).mtimeMs, value })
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
    return this._write('threads.json', value)
  }

  tasks() {
    const value = this._read('tasks.json', null)
    if (value && typeof value === 'object' && value.items && typeof value.items === 'object') return value
    return { next: 1, items: {} }
  }

  saveTasks(value) {
    return this._write('tasks.json', value)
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
    return this._write('approvals.json', value)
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
