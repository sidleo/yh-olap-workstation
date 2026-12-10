// 工作台助手的工具定义与执行。工具直接读写工作台状态，不依赖 DSH 会话 / 全局工具注册。
import { applySqlOp, applyResultOp, compactState, findTab, newTab } from './shared/workbench-state.js'

const MAX_SQL = 200000
const MAX_TOOL_TEXT = 12000

/** JSON Schema：交给模型的工具声明。 */
export const TOOL_DEFS = [
  {
    name: 'read_workspace',
    description: '读取当前 OLAP 工作台的标签页与 SQL。改 SQL 前必须先读；可用 tabId 指定标签，用 lines 只读某几行（1-based，闭区间）。',
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签 id；缺省为活动标签' },
        lines: { type: 'array', items: { type: 'number' }, description: '只读该行区间 [start, end]（1-based，闭区间）' },
      },
      required: [],
    },
  },
  {
    name: 'write_sql',
    description: '把 SQL 写入工作台编辑器。默认写活动标签，可用 tabId 指定；newTab:true 新建标签；lines 表示按行区间替换。写入后返回客户端确认结果，不要谎称已写入。',
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '目标标签 id；缺省为活动标签' },
        newTab: { type: 'boolean', description: '新建标签并写入' },
        lines: { type: 'array', items: { type: 'number' }, description: '按行替换区间 [start, end]（1-based，闭区间）' },
        sql: { type: 'string', description: 'SQL 文本' },
      },
      required: ['sql'],
    },
  },
  {
    name: 'run_sql',
    description: '执行只读 SQL 并把结果回显到工作台结果区。只允许 select / with / show / describe / explain；DDL/DML 一律拒绝。结果只返回列、前 50 行与总数。',
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签 id；缺省为活动标签（引擎/数据源/参数继承该标签）' },
        sql: { type: 'string', description: '要执行的 SQL；缺省用标签当前内容' },
        engine: { type: 'string', enum: ['1', '2', '3', '4'], description: '1=hive 2=impala 3=clickhouse 4=doris；缺省继承标签' },
        dsId: { type: 'number', description: '数据源 id；缺省继承标签' },
        timeoutSec: { type: 'number', description: '超时秒数，默认 60，最大 300' },
      },
      required: [],
    },
  },
  {
    name: 'list_metadata',
    description: '查看 OLAP 元数据：数据源 / 库 / 表 / 字段。查表结构或不确定字段时先调用，不要凭空猜。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['datasources', 'schemas', 'tables', 'columns'], description: '要查的层级' },
        dsId: { type: 'number', description: '数据源 id（schemas 需要）' },
        engine: { type: 'string', enum: ['1', '2', '3', '4'], description: '引擎；缺省继承活动标签' },
        schemaId: { type: 'number', description: '库 id（tables/columns 需要）' },
        tableId: { type: 'number', description: '表 id（columns 需要）' },
      },
      required: ['kind'],
    },
  },
]

const FORBIDDEN = new Set(['insert', 'update', 'delete', 'drop', 'create', 'alter', 'truncate', 'merge', 'replace', 'grant', 'revoke', 'load', 'msck', 'refresh', 'analyze', 'set', 'use', 'into'])
const ALLOWED_FIRST = new Set(['select', 'with', 'show', 'describe', 'desc', 'explain'])

/** 逐字符扫描，跳过字符串/标识符/注释，返回代码区 token 与分号信息。 */
function scanSql(sql) {
  const words = []
  const semis = []
  let i = 0
  const n = sql.length
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  let inLineComment = false
  let inBlockComment = false
  let word = ''
  const pushWord = function () { if (word) { words.push(word.toLowerCase()); word = '' } }
  while (i < n) {
    const c = sql[i]
    const c2 = i + 1 < n ? sql[i + 1] : ''
    if (inLineComment) {
      if (c === '\n') inLineComment = false
      i++
      continue
    }
    if (inBlockComment) {
      if (c === '*' && c2 === '/') { inBlockComment = false; i += 2 } else i++
      continue
    }
    if (inSingle) {
      if (c === '\\' && c2) { i += 2; continue }
      if (c === "'") { if (c2 === "'") { i += 2; continue } inSingle = false }
      i++
      continue
    }
    if (inDouble) {
      if (c === '"') inDouble = false
      i++
      continue
    }
    if (inBacktick) {
      if (c === '`') inBacktick = false
      i++
      continue
    }
    if (c === '-' && c2 === '-') { pushWord(); inLineComment = true; i += 2; continue }
    if (c === '/' && c2 === '*') { pushWord(); inBlockComment = true; i += 2; continue }
    if (c === "'") { pushWord(); inSingle = true; i++; continue }
    if (c === '"') { pushWord(); inDouble = true; i++; continue }
    if (c === '`') { pushWord(); inBacktick = true; i++; continue }
    if (c === ';') { pushWord(); semis.push({ at: words.length }); i++; continue }
    if (/[A-Za-z0-9_$]/.test(c)) { word += c; i++; continue }
    pushWord()
    i++
  }
  pushWord()
  return { words: words, semis: semis }
}

/**
 * 助手工具只读校验：只允许单条 select/with/show/describe/explain。
 * @returns {{ok: boolean, reason?: string}}
 */
export function checkReadOnly(sql) {
  const text = String(sql == null ? '' : sql).trim()
  if (!text) return { ok: false, reason: 'SQL 为空' }
  // 助手通道只接受单条语句：任何分号（含结尾分号/字符串内分号）一律拒绝，
  // 避免依赖各引擎注释与字符串语义差异（-- / 反斜杠 / /*! */ / CR）绕多语句。
  if (text.indexOf(';') >= 0) return { ok: false, reason: '只允许单条 SQL（助手通道不允许分号）；请让用户手动执行' }
  const scanned = scanSql(text)
  const words = scanned.words
  if (!words.length) return { ok: false, reason: 'SQL 为空' }
  const first = words[0]
  if (!ALLOWED_FIRST.has(first)) return { ok: false, reason: '只允许只读语句（select/with/show/describe/explain），当前以 "' + first + '" 开头；请让用户手动执行写操作' }
  for (const w of words) {
    if (FORBIDDEN.has(w)) return { ok: false, reason: '检测到写操作关键字 "' + w + '"，工作台助手只执行只读查询；请让用户手动执行' }
  }
  for (const semi of scanned.semis) {
    if (semi.at < words.length) return { ok: false, reason: '只允许单条 SQL；请让用户手动执行多语句' }
  }
  return { ok: true }
}

function take(list, n) { return (Array.isArray(list) ? list : []).slice(0, n) }
function textOf(x) { return String(x == null ? '' : x) }

/** 元数据裁剪：只给助手需要的最小字段，避免大对象塞满上下文。 */
export function shapeMetadata(kind, data) {
  if (kind === 'datasources') {
    return { items: take(data, 100).map(function (d) { return { id: d.id, name: d.name, engine: String(d.engine) } }) }
  }
  if (kind === 'schemas') {
    return { items: take(data, 200).map(function (s) { return { id: s.id, name: s.name } }) }
  }
  if (kind === 'tables') {
    const rows = data && data.rows ? data.rows : data
    return { items: take(rows, 200).map(function (t) { return { name: t.name, schemaId: t.schemaId, tableId: t.tableId } }) }
  }
  if (kind === 'columns') {
    const cols = data && data.columns ? data.columns : data
    return { items: take(cols, 300).map(function (c) { return { name: c.name, type: c.type, comment: c.cnName || c.comment || '' } }) }
  }
  return { items: [] }
}

function jsonText(value) {
  let s = ''
  try { s = JSON.stringify(value) } catch (e) { s = String(value) }
  return s.length > MAX_TOOL_TEXT ? s.slice(0, MAX_TOOL_TEXT) + '…（截断）' : s
}

function clampTimeout(v) {
  const n = Number(v)
  if (!isFinite(n) || n <= 0) return 60
  return Math.max(5, Math.min(300, Math.floor(n)))
}

/**
 * 创建本轮对话的工具执行器。deps 由 host 注入，便于单测替换。
 * @param {{
 *   getState: () => object,
 *   applyAction: (action: object) => Promise<{ok: boolean, data?: object, error?: string}>,
 *   runSql: (args: object) => Promise<object>,
 *   metadata: (kind: string, args: object) => Promise<object>,
 *   signal: AbortSignal,
 * }} deps
 */
export function createToolExecutor(deps) {
  const d = deps || {}
  const call = async function (name, args) {
    const a = args && typeof args === 'object' ? args : {}
    if (name === 'read_workspace') {
      const state = d.getState()
      const compact = compactState(state)
      const tab = findTab(state, a.tabId)
      let sql = tab ? String(tab.sql || '') : ''
      let lines = null
      if (a.lines && Array.isArray(a.lines) && a.lines.length === 2) {
        const arr = sql.split('\n')
        const s = Math.max(1, Math.min(arr.length, Math.floor(Number(a.lines[0]) || 1)))
        const e = Math.max(s, Math.min(arr.length, Math.floor(Number(a.lines[1]) || s)))
        lines = [s, e]
        sql = arr.slice(s - 1, e).join('\n')
      }
      return {
        ok: true,
        data: { activeTab: state.activeTab, tabs: compact.tabs, tab: tab ? { id: tab.id, name: tab.name, engine: String(tab.engine), dsId: tab.dsId, sql: sql.length > 8000 ? sql.slice(0, 8000) + '\n…（截断，共 ' + sql.length + ' 字符）' : sql, lines: lines } : null, selection: compact.selection, datasources: compact.datasources, currentAccount: compact.currentAccount },
        summary: tab ? ('tab#' + tab.id + ' ' + (tab.name || '') + ' engine=' + tab.engine + (lines ? ' lines=' + lines[0] + '-' + lines[1] : '') + '\nsql=' + JSON.stringify(sql.slice(0, 2000))) : '无标签',
      }
    }
    if (name === 'write_sql') {
      const sql = String(a.sql == null ? '' : a.sql)
      if (!sql.trim()) return { ok: false, error: 'sql 为空' }
      if (sql.length > MAX_SQL) return { ok: false, error: 'SQL 太长（>' + MAX_SQL + '）' }
      const r = await d.applyAction({ kind: 'set_sql', tabId: a.tabId, newTab: !!a.newTab, lines: a.lines, sql: sql })
      if (!r || !r.ok) return { ok: false, error: (r && r.error) || '写入编辑器失败' }
      const state = d.getState()
      let applied = null
      try {
        // 客户端已经完成新建/写入并返回 tabId：Host 只按返回的 id 同步副本，不能再 newTab（否则 id 会错位）。
        const info = r.data || {}
        const targetId = info.tabId
        if (info.created && targetId !== undefined && targetId !== null) {
          // 客户端刚新建的标签不在 Host 的 turn 副本里：先补建同 id 的标签再写入。
          let createdTab = (state.tabs || []).find(function (t) { return String(t.id) === String(targetId) })
          if (!createdTab) {
            createdTab = newTab(Number(targetId), findTab(state, a.tabId))
            if (info.engine) createdTab.engine = String(info.engine)
            if (info.dsId !== undefined && info.dsId !== null) createdTab.dsId = info.dsId
            if (info.name) createdTab.name = String(info.name)
            state.tabs = (state.tabs || []).concat([createdTab])
            state.activeTab = createdTab.id
          }
        }
        applied = applySqlOp(state, targetId !== undefined && targetId !== null
          ? { tabId: targetId, newTab: false, lines: a.lines, sql: sql }
          : { tabId: a.tabId, newTab: !!a.newTab, lines: a.lines, sql: sql })
      } catch (e) { applied = null }
      const tab = applied && applied.tab ? applied.tab : findTab(state, a.tabId)
      return {
        ok: true,
        data: { tabId: tab ? tab.id : (r.data && r.data.tabId), created: !!(r.data && r.data.created), sql: applied ? applied.sql : sql },
        summary: '已写入' + (r.data && r.data.created ? '新标签' : '标签') + ' #' + (tab ? tab.id : '?') + '（客户端已确认）',
      }
    }
    if (name === 'run_sql') {
      const state = d.getState()
      const tab = findTab(state, a.tabId)
      const sql = a.sql !== undefined && a.sql !== null && String(a.sql).trim() ? String(a.sql) : (tab ? String(tab.sql || '') : '')
      const ro = checkReadOnly(sql)
      if (!ro.ok) return { ok: false, error: ro.reason }
      if (tab && tab.running) return { ok: false, error: '标签 #' + tab.id + ' 正在执行，请先停止或等待完成' }
      const engine = a.engine !== undefined ? String(a.engine) : (tab ? String(tab.engine) : '2')
      const dsId = a.dsId !== undefined ? Number(a.dsId) : (tab ? tab.dsId : 2)
      const params = tab && tab.params && typeof tab.params === 'object'
        ? Object.keys(tab.params).map(function (k) { return { key: k, value: tab.params[k] } })
        : []
      const executeConfigs = tab && Array.isArray(tab.sessionConfigs) && tab.sessionConfigs.length ? tab.sessionConfigs : undefined
      const res = await d.runSql({ sql: sql, engine: engine, dsId: dsId, params: params, executeConfigs: executeConfigs, timeoutSec: clampTimeout(a.timeoutSec), signal: d.signal })
      const cols = (res && res.result && res.result.columnNameList) || []
      const rows = (res && res.result && res.result.list) || []
      const total = (res && res.result && res.result.total !== undefined) ? res.result.total : rows.length
      const finish = (res && res.finish) || (res && res.ok ? 'ok' : 'error')
      const errMsg = (res && (res.error || res.errMsg)) || ''
      const ok = !!(res && res.ok && finish === 'ok')
      if (tab) {
        try {
          applyResultOp(state, { tabId: tab.id, result: ok ? res.result : null, log: res && res.log, executeId: res && res.executeId, finish: ok ? 'ok' : 'error', errMsg: errMsg })
        } catch (e) { /* ignore */ }
      }
      // 结果回显到 UI；ack 失败不否定查询本身
      await d.applyAction({ kind: 'set_result', tabId: tab ? tab.id : undefined, result: ok ? res.result : null, log: res && res.log, executeId: res && res.executeId, finish: ok ? 'ok' : 'error', errMsg: errMsg }).catch(function () { return null })
      return {
        ok: ok,
        data: {
          executeId: (res && res.executeId) || '',
          finish: finish,
          columns: cols,
          rows: rows.slice(0, 50),
          total: total,
          error: errMsg,
          log: String((res && res.log) || '').slice(0, 2000),
        },
        summary: ok
          ? ('执行成功 executeId=' + ((res && res.executeId) || '') + ' columns=' + cols.length + ' rows(preview)=' + Math.min(rows.length, 50) + ' total=' + total)
          : ('执行失败 finish=' + finish + (errMsg ? ' err=' + errMsg : '')),
      }
    }
    if (name === 'list_metadata') {
      const kind = String(a.kind || '')
      if (['datasources', 'schemas', 'tables', 'columns'].indexOf(kind) < 0) return { ok: false, error: '未知 kind: ' + kind }
      const state = d.getState()
      const tab = findTab(state)
      const args = {
        dsId: a.dsId !== undefined ? Number(a.dsId) : (tab && tab.dsId !== undefined ? tab.dsId : undefined),
        engine: a.engine !== undefined ? String(a.engine) : (tab ? String(tab.engine) : '2'),
        schemaId: a.schemaId !== undefined ? Number(a.schemaId) : undefined,
        tableId: a.tableId !== undefined ? Number(a.tableId) : undefined,
      }
      const r = await d.metadata(kind, args)
      if (!r || !r.ok) return { ok: false, error: (r && (r.error || r.httpError)) || '元数据查询失败' }
      const shaped = shapeMetadata(kind, r.data)
      return { ok: true, data: shaped, summary: kind + ': ' + shaped.items.length + ' 条（已截断）\n' + jsonText(shaped.items) }
    }
    return { ok: false, error: '未知工具: ' + name }
  }
  return { call: call }
}
