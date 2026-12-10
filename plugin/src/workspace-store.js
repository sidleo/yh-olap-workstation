// 工作台本地持久化：单工作区（default）的 sql/params 文件 + 助手对话历史 + 旧 per-session 迁移。
// 文件格式与保留键（__name / __collectId / __sessionConfigs）保持不变，便于旧数据直接复制。
import { readFile, writeFile, mkdir, readdir, rm, stat, copyFile, rename, chmod, constants } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const WORKBENCH_ID = 'default'
const CHAT_MAX_TEXT = 16000        // 单条消息字符上限（写入口）
const CHAT_MAX_BYTES = 512 * 1024  // chat.json 总量上限

async function writePrivate(path, text) {
  await writeFile(path, text, { encoding: 'utf8', mode: 0o600 })
  try { await chmod(path, 0o600) } catch (e) { /* best effort */ }
}

/** 每次调用时读 env，方便测试在 import 之后重定向（YH_OLAP_WORKSPACE_ROOT）。 */
export function workspaceRoot() {
  return process.env.YH_OLAP_WORKSPACE_ROOT || join(homedir(), '.yh-olap', 'workspace')
}

export function safeWorkbenchId(id) {
  const s = String(id == null ? '' : id).replace(/[^a-zA-Z0-9._-]/g, '').replace(/^\.+/, '')
  return s || WORKBENCH_ID
}

/** 只允许普通文件名：去掉路径分隔符/目录穿越。 */
export function safeFileName(name) {
  const s = String(name || '').replace(/[\\/]/g, '_').replace(/\.\.+/g, '').trim()
  return s || 'unnamed'
}

export function wsDir(workbenchId, kind) {
  const sub = kind === 'params' ? 'params' : (kind === 'chat' || kind === 'settings') ? '' : 'sql'
  return join(workspaceRoot(), safeWorkbenchId(workbenchId), sub)
}

export function wsExt(kind) {
  if (kind === 'sql') return '.sql'
  if (kind === 'params') return '.json'
  return '.txt'
}

const ensureState = { loading: null, done: false }

/** 从旧 per-session 目录里选最新的一份（纯函数，供单测）。 */
export function pickLatestSession(entries) {
  const list = (entries || []).filter(function (e) { return e && e.name && e.name !== WORKBENCH_ID && e.hasSql })
  list.sort(function (a, b) { return (b.mtime || 0) - (a.mtime || 0) })
  return list[0] || null
}

/**
 * 首次打开工作台时，若 default 工作区没有 SQL，把最近的旧 session 工作区复制过来。
 * 幂等、不删旧文件；失败不阻塞工作台使用。
 */
export async function ensureWorkbench(workbenchId) {
  const wid = safeWorkbenchId(workbenchId)
  if (wid !== WORKBENCH_ID) return
  if (ensureState.done) return
  if (ensureState.loading) return ensureState.loading
  ensureState.loading = (async function () {
    try {
      const root = workspaceRoot()
      await mkdir(join(root, wid, 'sql'), { recursive: true })
      await mkdir(join(root, wid, 'params'), { recursive: true })
      const existing = await listWorkspace(wid)
      if ((existing.sql || []).length) return
      const entries = []
      let names = []
      try { names = await readdir(root, { withFileTypes: true }) } catch (e) { names = [] }
      for (const ent of names) {
        if (!ent.isDirectory() || ent.name === wid) continue
        const sqlDir = join(root, ent.name, 'sql')
        let files = []
        let newest = 0
        try {
          files = await readdir(sqlDir)
          for (const f of files) {
            if (!/\.sql$/.test(f)) continue
            try { const st = await stat(join(sqlDir, f)); if (st.mtimeMs > newest) newest = st.mtimeMs } catch (e) { /* ignore */ }
          }
        } catch (e) { continue }
        if (files.some(function (f) { return /\.sql$/.test(f) })) entries.push({ name: ent.name, mtime: newest, hasSql: true })
      }
      const latest = pickLatestSession(entries)
      if (!latest) return
      const fromRoot = join(root, latest.name)
      const toRoot = join(root, wid)
      const copyKind = async function (kind) {
        const from = join(fromRoot, kind)
        let files = []
        try { files = await readdir(from) } catch (e) { return }
        for (const f of files) {
          if (!new RegExp('\\' + wsExt(kind) + '$').test(f)) continue
          // 只补缺，不覆盖 default 里已有文件（避免权限/名称等已有内容被旧会话覆盖）。
          try { await copyFile(join(from, f), join(toRoot, kind, f), constants.COPYFILE_EXCL) } catch (e) { /* exists or failed */ }
        }
      }
      await copyKind('sql')
      await copyKind('params')
      try { await writePrivate(join(toRoot, 'migration.json'), JSON.stringify({ from: latest.name, at: new Date().toISOString() }, null, 2)) } catch (e) { /* ignore */ }
    } catch (e) {
      /* 迁移失败不影响新工作区 */
    } finally {
      ensureState.loading = null
      ensureState.done = true
    }
  })()
  return ensureState.loading
}

export async function listWorkspace(workbenchId) {
  const wid = safeWorkbenchId(workbenchId)
  const out = { ok: true, root: workspaceRoot(), sql: [], params: [] }
  for (const key of ['sql', 'params']) {
    const dir = wsDir(wid, key)
    try {
      const ents = await readdir(dir, { withFileTypes: true })
      const rows = []
      for (const en of ents) {
        if (!en.isFile()) continue
        if (!en.name.endsWith(wsExt(key))) continue
        const name = en.name.slice(0, en.name.length - wsExt(key).length)
        let mtime = 0
        try { mtime = (await stat(join(dir, en.name))).mtimeMs || 0 } catch (e) { /* ignore */ }
        const row = { name: name, mtime: mtime }
        if (key === 'sql') {
          try {
            const p = JSON.parse(await readFile(join(wsDir(wid, 'params'), name + '.json'), 'utf8'))
            if (p && p.__name) row.displayName = String(p.__name)
          } catch (e) { /* 无 params 或未解析 */ }
        }
        rows.push(row)
      }
      rows.sort(function (a, b) { return b.mtime - a.mtime })
      out[key] = rows
    } catch (e) { out[key] = [] }
  }
  return out
}

export async function saveWorkspace(workbenchId, kind, name, content) {
  if (kind !== 'sql' && kind !== 'params') return { ok: false, error: 'bad kind' }
  const wid = safeWorkbenchId(workbenchId)
  const safe = safeFileName(name)
  const dir = wsDir(wid, kind)
  await mkdir(dir, { recursive: true })
  let body = content == null ? '' : String(content)
  if (kind === 'params') {
    try { body = JSON.stringify(JSON.parse(body), null, 2) } catch (e) { /* keep as-is */ }
  }
  await writePrivate(join(dir, safe + wsExt(kind)), body)
  return { ok: true, name: safe, kind: kind }
}

export async function readWorkspace(workbenchId, kind, name) {
  if (kind !== 'sql' && kind !== 'params') return { ok: false, error: 'bad kind' }
  const wid = safeWorkbenchId(workbenchId)
  const safe = safeFileName(name)
  try {
    const content = await readFile(join(wsDir(wid, kind), safe + wsExt(kind)), 'utf8')
    return { ok: true, name: safe, kind: kind, content: content }
  } catch (e) { return { ok: false, error: 'not found' } }
}

export async function removeWorkspace(workbenchId, kind, name) {
  if (kind !== 'sql' && kind !== 'params') return { ok: false, error: 'bad kind' }
  const wid = safeWorkbenchId(workbenchId)
  const safe = safeFileName(name)
  try { await rm(join(wsDir(wid, kind), safe + wsExt(kind))); return { ok: true } } catch (e) { return { ok: false, error: String(e && e.message) } }
}

// ---------- 工作台设置（当前选中的助手模型等）----------
export function settingsPath(workbenchId) {
  return join(wsDir(workbenchId, 'settings'), 'settings.json')
}
export async function loadSettings(workbenchId) {
  try {
    const j = JSON.parse(await readFile(settingsPath(workbenchId), 'utf8'))
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {}
  } catch (e) { return {} }
}
export async function saveSettings(workbenchId, patch) {
  const cur = await loadSettings(workbenchId)
  const next = Object.assign({}, cur, patch || {})
  const dir = wsDir(workbenchId, 'settings')
  await mkdir(dir, { recursive: true })
  await writePrivate(settingsPath(workbenchId), JSON.stringify(next, null, 2))
  return { ok: true, settings: next }
}

// ---------- 助手对话历史 ----------
export function chatPath(workbenchId) {
  return join(wsDir(workbenchId, 'chat'), 'chat.json')
}
export async function loadChat(workbenchId) {
  try {
    const txt = await readFile(chatPath(workbenchId), 'utf8')
    const j = JSON.parse(txt)
    const messages = Array.isArray(j && j.messages) ? j.messages : []
    return messages.filter(function (m) { return m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim() }).slice(-200).map(function (m) {
      return m.text.length > CHAT_MAX_TEXT ? Object.assign({}, m, { text: m.text.slice(0, CHAT_MAX_TEXT) + '\n…（历史消息已截断）' }) : m
    })
  } catch (e) { return [] }
}
export async function saveChat(workbenchId, messages) {
  const dir = wsDir(workbenchId, 'chat')
  await mkdir(dir, { recursive: true })
  let list = (messages || []).filter(function (m) { return m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim() }).slice(-200).map(function (m) {
    return m.text.length > CHAT_MAX_TEXT ? Object.assign({}, m, { text: m.text.slice(0, CHAT_MAX_TEXT) + '\n…（消息已截断）' }) : m
  })
  // 总量兜底：超限时从最旧的开始丢，保留末尾对话。
  let payload = JSON.stringify({ version: 1, messages: list }, null, 2)
  while (list.length > 1 && Buffer.byteLength(payload, 'utf8') > CHAT_MAX_BYTES) {
    list = list.slice(Math.ceil(list.length / 10) || 1)
    payload = JSON.stringify({ version: 1, messages: list }, null, 2)
  }
  const file = chatPath(workbenchId)
  const tmp = file + '.' + randomUUID() + '.tmp'
  await writePrivate(tmp, payload)
  await rename(tmp, file)
  return { ok: true, count: list.length }
}
