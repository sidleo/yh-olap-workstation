// 工作台状态纯函数：Host 的助手工具与 Client 的编辑器共用同一套 set_sql / set_result 语义。
// 这里不依赖 React / Node，方便单测，也保证「助手以为写进去的」与「编辑器实际写入的」一致。

export const WORKBENCH_ID = 'default'

/** 新建标签的默认形状（与 client store 的 makeStore 保持一致）。 */
export function newTab(id, base) {
  const b = base || {}
  return {
    id: id,
    name: 'Tab' + id,
    sql: '',
    engine: b.engine || '2',
    dsId: b.dsId || 2,
    params: {},
    sessionConfigs: [],
    autoSave: true,
    bottomTab: 'result',
    running: false,
    executeId: '',
    finish: '',
    log: '',
    errMsg: '',
    result: null,
    wsFile: String(id),
  }
}

/** 下一个可用标签 id（避开已加载标签与工作区遗留文件 id）。 */
export function nextTabId(state) {
  let max = 0
  const tabs = (state && state.tabs) || []
  tabs.forEach(function (t) { if (t && Number(t.id) > max) max = Number(t.id) })
  const known = state && state.__wsKnownFiles
  if (known && typeof known.forEach === 'function') {
    known.forEach(function (x) { const n = Number(x); if (n > max) max = n })
  }
  return max + 1
}

export function findTab(state, tabId) {
  const tabs = (state && state.tabs) || []
  if (tabId !== undefined && tabId !== null) {
    const hit = tabs.find(function (t) { return String(t.id) === String(tabId) })
    if (hit) return hit
  }
  const active = state && state.activeTab
  return tabs.find(function (t) { return String(t.id) === String(active) }) || tabs[0] || null
}

/** 按行区间替换（1-based，闭区间），越界自动夹紧。 */
export function replaceLines(text, lines, insert) {
  const arr = String(text == null ? '' : text).split('\n')
  const a = Math.max(1, Math.min(arr.length + 1, Math.floor(Number(lines[0]) || 1)))
  const b = Math.max(a - 1, Math.min(arr.length, Math.floor(Number(lines[1]) || a)))
  const piece = String(insert == null ? '' : insert)
  return arr.slice(0, a - 1).concat(piece.split('\n'), arr.slice(b)).join('\n')
}

/**
 * 应用助手的 set_sql 动作。原地修改 state（Host 的 turn 副本 / Client 的 store 都安全）。
 * @returns {{tab: object, created: boolean, sql: string}}
 */
export function applySqlOp(state, op) {
  const o = op || {}
  let tab = null
  let created = false
  if (o.newTab) {
    const id = nextTabId(state)
    const base = findTab(state, o.tabId)
    tab = newTab(id, base)
    state.tabs = (state.tabs || []).concat([tab])
    state.activeTab = id
    created = true
    if (state.__wsKnownFiles && typeof state.__wsKnownFiles.add === 'function') state.__wsKnownFiles.add(String(id))
  } else {
    tab = findTab(state, o.tabId)
    if (!tab) throw new Error('no tab #' + (o.tabId === undefined ? '(active)' : o.tabId))
  }
  const sql = (o.lines && o.lines.length === 2)
    ? replaceLines(tab.sql || '', o.lines, o.sql)
    : String(o.sql == null ? '' : o.sql)
  tab.sql = sql
  return { tab: tab, created: created, sql: sql }
}

/** 应用助手的 set_result 动作（把 Host 直接执行的结果回显到结果区）。 */
export function applyResultOp(state, op) {
  const o = op || {}
  const tab = findTab(state, o.tabId)
  if (!tab) throw new Error('no tab #' + (o.tabId === undefined ? '(active)' : o.tabId))
  tab.running = false
  tab.executeId = o.executeId || tab.executeId || ''
  tab.finish = o.finish || (o.result ? 'ok' : 'done')
  if (o.log !== undefined) tab.log = String(o.log || '')
  if (o.errMsg !== undefined) tab.errMsg = String(o.errMsg || '')
  tab.result = o.result || null
  tab.bottomTab = o.result ? 'result' : 'log'
  return tab
}

/** 状态压缩，供助手 prompt / 工具使用；SQL 截断防止上下文爆掉。 */
export function compactState(state, opts) {
  const o = opts || {}
  const maxSql = o.maxSql === undefined ? 4000 : o.maxSql
  const maxTotal = o.maxTotal === undefined ? 14000 : o.maxTotal
  const s = state || {}
  const tabs = (s.tabs || []).map(function (t) {
    const sql = String(t.sql || '')
    return {
      id: t.id,
      name: t.name || 'Tab' + t.id,
      engine: String(t.engine || '2'),
      dsId: t.dsId,
      running: !!t.running,
      finish: t.finish || '',
      sql: sql.length > maxSql ? sql.slice(0, maxSql) + '\n…（截断，共 ' + sql.length + ' 字符）' : sql,
      truncated: sql.length > maxSql,
    }
  })
  let used = 0
  const out = []
  for (const t of tabs) {
    const block = t.sql.length + 80
    if (used + block > maxTotal) {
      out.push(Object.assign({}, t, { sql: '', truncated: true, omitted: true }))
      continue
    }
    used += block
    out.push(t)
  }
  const sel = s.selection || null
  return {
    activeTab: s.activeTab,
    tabs: out,
    datasources: (s.datasources || []).map(function (d) { return { id: d.id, name: d.name, engine: String(d.engine) } }),
    currentAccount: s.currentAccount || '',
    selection: sel ? { tabId: sel.tabId, text: String(sel.text || '').slice(0, 3000) } : null,
  }
}
