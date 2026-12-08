// DSH 不向 Host 服务暴露"哪些会话已归档"的读接口：
//   workspaceRegistry.list() 返回的 Workspace 只有 { path, title, sessionIds, createdAt, updatedAt }，
//   workspaceController 也只有 create/rename/archiveSession/follow 这类写/流接口。
// 归档列表实际存在 DSH 的存储文件 <DSH_HOME>/storages/workspace.json 的
// global.archivedSessionIds 里，所以这里直接读它，带 mtime 缓存，避免每次 list 都读盘。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 缓存多久重读一次，ms */
const CACHE_MS = 5000

const cache = { file: '', mtimeMs: -1, ids: new Set(), readAt: 0 }

/** workspace.json 的候选路径：优先按插件数据目录的兄弟位置，再退回 DSH_HOME。 */
function candidateFiles(storeRoot) {
  const files = []
  if (typeof storeRoot === 'string' && storeRoot.trim()) {
    files.push(path.join(storeRoot.trim(), '..', 'workspace.json'))
  }
  const home = (process.env.DSH_HOME || '').trim()
  const base = home || path.join(os.homedir(), '.dsh')
  files.push(path.join(base, 'storages', 'workspace.json'))
  return [...new Set(files)]
}

function emptyIds(file) {
  cache.file = file
  cache.mtimeMs = -1
  cache.ids = new Set()
  cache.readAt = Date.now()
  return cache.ids
}

/**
 * 读取当前已归档的会话 id 集合。
 * 读不到（文件缺失/格式不符）时返回空集合，绝不抛错。
 */
export function archivedSessionIds(storeRoot) {
  let file = ''
  let stat = null
  for (const candidate of candidateFiles(storeRoot)) {
    try {
      const s = fs.statSync(candidate)
      file = candidate
      stat = s
      break
    } catch {
      /* try next */
    }
  }
  if (!file || !stat) return emptyIds(candidateFiles(storeRoot)[0])

  const now = Date.now()
  if (cache.file === file && cache.mtimeMs === stat.mtimeMs && now - cache.readAt < CACHE_MS) {
    return cache.ids
  }

  let ids = new Set()
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const list = raw && raw.global && Array.isArray(raw.global.archivedSessionIds) ? raw.global.archivedSessionIds : []
    ids = new Set(list.filter((id) => typeof id === 'string' && id))
  } catch {
    ids = new Set()
  }

  cache.file = file
  cache.mtimeMs = stat.mtimeMs
  cache.ids = ids
  cache.readAt = now
  return ids
}
