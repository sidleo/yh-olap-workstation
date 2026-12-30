// 工作台单实例 store：SQL 标签、数据树缓存、UI 偏好 + 本地文件持久化。
// 工作台不再按 DSH 会话隔离（sessionId 参数保留为兼容别名，实际固定 WORKBENCH_ID）。
import { useEffect, useState } from 'react'
import { callHost } from './rpc.js'

export const WORKBENCH_ID = 'default'

function makeStore() {
  return {
    version: 0,
    tabs: [{ id: 1, name: 'Tab1', sql: '', engine: '2', dsId: 2, params: {}, autoSave: true, bottomTab: 'result', running: false, executeId: '', finish: '', log: '', errMsg: '', result: null, wsFile: '1' }],
    activeTab: 1,
    datasources: [], schemas: {}, tables: {}, columns: {}, expanded: {}, dsState: 'idle', dsError: '',
    collectTree: [], collectDirs: [], collectExpanded: {}, collectMenu: null, collectState: 'idle',
    schemaMenu: null,
    leftTab: 'schema', leftCollapsed: true, leftWidth: 240, editorRatio: 0.6,
    __wsKnownFiles: new Set(),
    historyRows: [], historyLoaded: false,
    downloadRows: [], downloadLoaded: false, dlSearch: '', dlSqlCache: {},
    accounts: [], currentAccount: '',
    paramModalFor: false, accManage: false, dlDetail: null, collectSaveFor: false,
    editingTab: null, editingName: '', toast: '',
    dlg: null,
    __colsLoading: false,
  }
}

const toastTimers = {}
function showToast(st, msg) {
  st.toast = msg
  const id = st.__id || WORKBENCH_ID
  if (toastTimers[id]) clearTimeout(toastTimers[id])
  toastTimers[id] = setTimeout(function () { st.toast = ''; emitStore(id) }, 3200)
  emitStore(id)
}

const stores = {}
const listeners = {}
function getStore(sid) {
  const key = sid || WORKBENCH_ID
  if (!stores[key]) { stores[key] = makeStore(); stores[key].__id = key }
  return stores[key]
}
function subscribeStore(sid, fn) { const key = sid || WORKBENCH_ID; (listeners[key] || (listeners[key] = new Set())).add(fn); return function () { const s = listeners[key]; if (s) s.delete(fn) } }
function emitStore(sid) { const s = listeners[sid || WORKBENCH_ID]; if (s) s.forEach(function (f) { f() }) }
function useStore(sid) {
  const key = sid || WORKBENCH_ID
  const [, setV] = useState(0)
  useEffect(function () { return subscribeStore(key, function () { setV(function (x) { return x + 1 }) }) }, [key])
  return getStore(key)
}
function activeTab(st) { return st.tabs.find(function (t) { return t.id === st.activeTab }) || st.tabs[0] }

// ===== Session 参数（hive 虚拟参数）=====
function sessionRows(tab) { return (tab && tab.sessionConfigs) || [] }
function sessionConfigsMap(tab) {
  const out = {}
  let n = 0
  sessionRows(tab).forEach(function (r) {
    if (!r || !r.selected) return
    const k = String(r.key === undefined || r.key === null ? '' : r.key).trim()
    if (!k) return
    out[k] = (r.value === undefined || r.value === null) ? '' : String(r.value)
    n++
  })
  return n ? out : null
}
function sessionEnabledFor(tab) { return !!tab && String(tab.engine) === '1' }

// ===== 工作区文件 =====
const wsMetaBySid = {}
const wsTimers = {}
function wsSafeName(s) { return String(s == null ? '' : s).replace(/[\\/:*?"<>|]/g, '_').trim() || 'unnamed' }
function wsBaseOf(t) { return String(t.id || 1) }
function wsMetaFor(sid) { return (wsMetaBySid[sid] = wsMetaBySid[sid] || { loaded: false, loading: null, tabs: null }) }
function wsIsLoaded(sid) { return !!wsMetaFor(sid || WORKBENCH_ID).loaded }
function wsNextTabId(st) {
  let m = 0
  if (st && st.tabs) m = Math.max.apply(null, st.tabs.map(function (x) { return x.id || 0 }))
  const known = st && st.__wsKnownFiles
  if (known && known.size) known.forEach(function (x) { const n = Number(x); if (n > m) m = n })
  return m + 1
}
function wsNoteFile(st, name) {
  if (st && name && /^\d+$/.test(name)) { st.__wsKnownFiles = st.__wsKnownFiles || new Set(); st.__wsKnownFiles.add(String(name)) }
}
function wsNoteAllFiles(st, sqlRows) {
  if (!st) return
  st.__wsKnownFiles = st.__wsKnownFiles || new Set()
  ;(sqlRows || []).forEach(function (f) { if (f && /^\d+$/.test(f.name || '')) st.__wsKnownFiles.add(String(f.name)) })
}
function wsScheduleSave(sid, delay) {
  const key = sid || WORKBENCH_ID
  const st = getStore(key)
  const anyAutoSave = st && st.tabs ? st.tabs.some(function (x) { return x.autoSave === true }) : false
  if (!anyAutoSave) return
  if (wsTimers[key]) clearTimeout(wsTimers[key])
  wsTimers[key] = setTimeout(function () { wsPersistAll(key) }, delay === undefined ? 800 : delay)
}
function wsPersistAll(sid) {
  const key = sid || WORKBENCH_ID
  const st = getStore(key)
  if (!st || !st.tabs || !st.tabs.length) return
  const list = st.tabs.filter(function (t) { return t.autoSave === true }).map(function (t) {
    return { id: t.id, name: t.name || ('Tab' + t.id), sql: t.sql || '', params: t.params || {}, sessionConfigs: t.sessionConfigs || [], collectId: t.collectId, engine: t.engine, dsId: t.dsId }
  })
  wsMetaFor(key).tabs = list
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    const base = wsBaseOf(t)
    wsNoteFile(st, base)
    callHost('ws.workspace.save', { workbenchId: key, kind: 'sql', name: base, content: t.sql })
    const paramsJson = Object.assign({}, t.params || {}, { __name: t.name || ('Tab' + t.id) })
    paramsJson.__engine = String(t.engine || '2')
    paramsJson.__dsId = (t.dsId === undefined || t.dsId === null) ? 2 : t.dsId
    if (t.collectId) paramsJson.__collectId = t.collectId
    if (t.sessionConfigs && t.sessionConfigs.length) paramsJson.__sessionConfigs = t.sessionConfigs
    callHost('ws.workspace.save', { workbenchId: key, kind: 'params', name: base, content: JSON.stringify(paramsJson) })
  }
}
export function wsFlush(sid) { wsPersistAll(sid || WORKBENCH_ID) }
function wsLoad(cb, sid) {
  const key = sid || WORKBENCH_ID
  const wm = wsMetaFor(key)
  const done = function () { if (cb) cb() }
  if (wm.loaded) { done(); return }
  if (!wm.loading) {
    wm.loading = callHost('ws.workspace.list', { workbenchId: key }).then(function (r) {
      if (!r || !r.ok) return false
      const sqls = r.sql || []
      if (!sqls.length) { wm.tabs = null; return true }
      const tabs = []
      const valid = sqls.filter(function (f) { return /^\d+$/.test(f.name) })
      const pAll = valid.map(function (f) {
        const id = Number(f.name)
        const nm = 'Tab' + id
        return Promise.all([
          callHost('ws.workspace.read', { workbenchId: key, kind: 'sql', name: f.name }),
          callHost('ws.workspace.read', { workbenchId: key, kind: 'params', name: f.name }),
        ]).then(function (rs) {
          const sr = rs[0], pr = rs[1]
          const t = { id: id, name: nm, sql: (sr && sr.ok) ? sr.content : '', params: {}, engine: '2', dsId: 2, wsFile: f.name }
          if (pr && pr.ok) {
            try {
              const p = JSON.parse(pr.content)
              if (p && typeof p === 'object') {
                t.params = p
                if (p.__name) t.name = p.__name
                delete t.params.__name
                if (p.__collectId) t.collectId = p.__collectId
                delete t.params.__collectId
                if (p.__engine) t.engine = String(p.__engine)
                delete t.params.__engine
                if (p.__dsId !== undefined && p.__dsId !== null) t.dsId = Number(p.__dsId)
                delete t.params.__dsId
                if (Array.isArray(p.__sessionConfigs)) t.sessionConfigs = p.__sessionConfigs
                delete t.params.__sessionConfigs
              }
            } catch (e) { /* ignore */ }
          }
          tabs.push(t)
        })
      })
      return Promise.all(pAll).then(function () { wm.tabs = tabs; return true })
    }).catch(function () { return false }).then(function (ok) {
      wm.loading = null
      wm.loaded = !!ok
      if (!ok) wm.tabs = null
      return ok
    })
  }
  wm.loading.then(done)
}
function wsApplyToStore(st, sid) {
  const key = sid || WORKBENCH_ID
  const wm = wsMetaFor(key)
  if (wm.loaded && wm.tabs && wm.tabs.length && st.__wsRestored !== true) {
    st.tabs = wm.tabs.map(function (t) {
      return { id: t.id, name: t.name, sql: t.sql, engine: t.engine || '2', dsId: t.dsId || 2, params: t.params || {}, sessionConfigs: t.sessionConfigs || [], autoSave: true, bottomTab: 'result', running: false, executeId: '', finish: '', log: '', errMsg: '', result: null, collectId: t.collectId, wsFile: t.id != null ? String(t.id) : undefined }
    })
    st.tabs.sort(function (a, b) { return (Number(a.id) || 0) - (Number(b.id) || 0) })
    const prefTab = loadUiPrefs().activeTabId
    const hit = prefTab === null ? null : st.tabs.find(function (t) { return String(t.id) === String(prefTab) })
    st.activeTab = hit ? hit.id : st.tabs[0].id
    st.__wsRestored = true
    emitStore(key)
  }
}

// ===== 助手对话用的状态快照（不含凭据，不含 result 全量）=====
function serializeState(st, selection) {
  const tab = activeTab(st)
  return {
    activeTab: tab ? tab.id : st.activeTab,
    tabs: (st.tabs || []).map(function (t) {
      return {
        id: t.id,
        name: t.name || ('Tab' + t.id),
        sql: String(t.sql || '').slice(0, 200000),
        engine: String(t.engine || '2'),
        dsId: t.dsId,
        params: t.params || {},
        sessionConfigs: t.sessionConfigs || [],
        running: !!t.running,
        finish: t.finish || '',
      }
    }),
    datasources: (st.datasources || []).map(function (d) { return { id: d.id, name: d.name, engine: String(d.engine) } }),
    currentAccount: st.currentAccount || '',
    selection: selection && selection.text ? { tabId: tab ? tab.id : 0, text: String(selection.text).slice(0, 20000), from: selection.from, to: selection.to } : null,
  }
}

// ===== UI 偏好（localStorage）=====
const UI_KEY = 'dsh-yh-olap-ui'
const UI_DEFAULT = { leftCollapsed: null, leftWidth: 240, editorRatio: 0.6, chatOpen: null, activeTabId: null }
function loadUiPrefs() {
  try {
    const raw = window.localStorage.getItem(UI_KEY)
    if (!raw) return Object.assign({}, UI_DEFAULT)
    const j = JSON.parse(raw)
    return {
      leftCollapsed: typeof j.leftCollapsed === 'boolean' ? j.leftCollapsed : null,
      leftWidth: Math.max(180, Math.min(420, Number(j.leftWidth) || 240)),
      editorRatio: Math.max(0.18, Math.min(0.86, Number(j.editorRatio) || 0.6)),
      chatOpen: typeof j.chatOpen === 'boolean' ? j.chatOpen : null,
      activeTabId: (typeof j.activeTabId === 'number' || typeof j.activeTabId === 'string') ? j.activeTabId : null,
    }
  } catch (e) { return Object.assign({}, UI_DEFAULT) }
}
function saveUiPrefs(patch) {
  try {
    const cur = loadUiPrefs()
    const next = Object.assign({}, cur, patch || {})
    window.localStorage.setItem(UI_KEY, JSON.stringify(next))
  } catch (e) { /* ignore */ }
}

export {
  makeStore, showToast, getStore, subscribeStore, emitStore, useStore, activeTab,
  sessionRows, sessionConfigsMap, sessionEnabledFor,
  wsSafeName, wsBaseOf, wsNextTabId, wsNoteFile, wsNoteAllFiles, wsScheduleSave, wsPersistAll, wsLoad, wsIsLoaded, wsApplyToStore,
  serializeState, loadUiPrefs, saveUiPrefs,
}
