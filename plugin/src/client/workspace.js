// 工作台 SQL 区域：标签条 + 工具栏 + [库表/收藏树 | 编辑器 + 结果区] + 弹窗。
// 由旧右侧栏 panel.js 抽取；保留原有 DOM 类名（.yh-olap-*），以便验证脚本与样式延续。
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { h, toArray } from './util.js'
import { callHost } from './rpc.js'
import {
  emitStore, showToast, activeTab, sessionRows, sessionEnabledFor,
  wsNoteFile, wsNextTabId, wsScheduleSave, serializeState,
} from './store.js'
import { loadDatasources, loadCollect, loadHistory, loadDownloads } from './resources.js'
import { doRun, killRun, downloadSimple } from './run.js'
import { SqlEditor, forgetEditorState } from './editor.js'
import { SchemaTree, CollectTree, CollectMenu, SchemaMenu, CollectSaveModal } from './tree.js'
import { ResultView, HistoryView, DownloadView, renderLog } from './results.js'
import { ParamModal, SessionParamModal, AccountManageModal, DlgModal } from './modals.js'
import { DownloadDetailModal } from './results.js'

// ---------- 图标 ----------
function icon(paths, size) {
  const s = size || 14
  return h('svg', { width: s, height: s, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    paths.map(function (p, i) { return h('path', Object.assign({ key: i, stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }, p)) }))
}
const IconRun = function () { return icon([{ d: 'M5 3.5v9l7-4.5z', fill: 'currentColor', stroke: 'none' }]) }
const IconStop = function () { return icon([{ d: 'M4.5 4.5h7v7h-7z', fill: 'currentColor', stroke: 'none' }]) }
const IconFormat = function () { return icon([{ d: 'M2.5 4h11M2.5 8h7M2.5 12h9' }, { d: 'M12 7l1.5 1-1.5 1' }]) }
const IconSave = function () { return icon([{ d: 'M3 3h8l2 2v8H3z' }, { d: 'M5.5 3v3h5V3M5.5 9.5h5v3.5h-5z' }]) }
const IconTable = function () { return icon([{ d: 'M2.5 3.5h11v9h-11z' }, { d: 'M2.5 6.5h11M6 3.5v9' }]) }
const IconSearch = function () { return icon([{ d: 'M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z' }, { d: 'M10.4 10.4L14 14' }]) }
const IconParam = function () { return icon([{ d: 'M3 5h3.5M3 11h3.5M9 5h4M9 11h4M6.5 3.5v9' }]) }
const IconSession = function () { return icon([{ d: 'M4 3h8v10H4z' }, { d: 'M6 6h4M6 8.5h4' }]) }
const IconDownload = function () { return icon([{ d: 'M8 2.5v7M5 7l3 3 3-3' }, { d: 'M3 12.5h10' }]) }
const IconMore = function () { return icon([{ d: 'M3 8h.01M8 8h.01M13 8h.01' }]) }
const IconPlus = function () { return icon([{ d: 'M8 3v10M3 8h10' }]) }
const IconClose = function () { return icon([{ d: 'M4 4l8 8M12 4l-8 8' }]) }

// ---------- 按钮 ----------
function ToolButton(props) {
  return h('button', {
    type: 'button',
    className: 'yh-olap-fbtn' + (props.primary ? ' primary' : '') + (props.active ? ' is-on' : '') + (props.iconOnly ? ' icon-only' : ''),
    title: props.title || props.label,
    'aria-label': props.label,
    disabled: !!props.disabled,
    onClick: props.onClick,
  }, props.icon ? h(props.icon, null) : null, props.iconOnly ? null : h('span', { className: 'lbl' }, props.label))
}

// ---------- 标签条 ----------
function TabMenu(props) {
  const { st, bump, tab, onRename, onRemove, onQuote } = props
  useEffect(function () {
    const onDoc = function (e) {
      const el = document.querySelector('.yh-olap-tmenu')
      if (el && !el.contains(e.target)) { st.tabMenu = null; bump() }
    }
    document.addEventListener('mousedown', onDoc)
    return function () { document.removeEventListener('mousedown', onDoc) }
  }, [st.tabMenu])
  const m = st.tabMenu
  if (!m) return null
  const px = Math.min(m.x, window.innerWidth - 200)
  const py = Math.min(m.y, window.innerHeight - 130)
  const act = function (fn) { st.tabMenu = null; bump(); fn() }
  return createPortal(h('div', { className: 'yh-olap-portal' }, h('div', { className: 'yh-olap-tmenu', style: { left: px, top: py }, onMouseDown: function (e) { e.stopPropagation() }, onContextMenu: function (e) { e.preventDefault(); e.stopPropagation() } },
    h('div', { className: 'yh-olap-titem', onClick: function () { act(function () { if (tab) onQuote(tab) }) } }, '引用到助手'),
    h('div', { className: 'yh-olap-titem', onClick: function () { act(function () { if (tab) onRename(tab) }) } }, '重命名'),
    h('div', { className: 'yh-olap-titem danger', onClick: function () { act(function () { if (tab) onRemove(tab) }) } }, '删除标签'))), document.body)
}

function SqlTabsBar(props) {
  const { st, sid, bump, onQuote } = props
  useEffect(function () {
    try {
      const el = document.querySelector('.yh-olap-tab.on')
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    } catch (e) { /* ignore */ }
  }, [st.activeTab, st.tabs.length])
  const blankTab = function (base, nid) {
    return {
      id: nid, name: 'Tab' + nid, sql: '',
      engine: base ? base.engine : '2', dsId: base ? base.dsId : 2,
      params: {}, autoSave: true, bottomTab: 'result', running: false,
      executeId: '', finish: '', log: '', errMsg: '', result: null, wsFile: String(nid),
    }
  }
  const pushBlankTab = function (base) {
    // 没有标签时从 Tab1 重新开始；仍有标签时接在现有最大 id 后面。
    const nid = st.tabs.length === 0 ? 1 : wsNextTabId(st)
    st.tabs.push(blankTab(base, nid))
    st.activeTab = nid
    wsNoteFile(st, String(nid))
    callHost('ws.workspace.save', { workbenchId: sid, kind: 'sql', name: String(nid), content: '' })
    callHost('ws.workspace.save', { workbenchId: sid, kind: 'params', name: String(nid), content: JSON.stringify({ __name: 'Tab' + nid }) })
    bump()
  }
  const addTab = function () { pushBlankTab(activeTab(st)) }
  const removeTab = function (t) {
    if (!t) return
    // 关闭标签不二次确认；关闭最后一个时删除它，并自动补一个新的空白标签。
    const wasLast = st.tabs.length <= 1
    const file = String(t.wsFile !== undefined && t.wsFile !== null ? t.wsFile : t.id)
    ;['sql', 'params'].forEach(function (k) {
      callHost('ws.workspace.remove', { workbenchId: st.__id || sid, kind: k, name: file })
    })
    callHost('chat.dropTab', { workbenchId: st.__id || sid, tabId: t.id }).catch(function () { return null })
    if (st.__wsKnownFiles) st.__wsKnownFiles.delete(file)
    forgetEditorState(st.__id || sid, t.id)
    const i = st.tabs.indexOf(t)
    if (i >= 0) st.tabs.splice(i, 1)
    if (wasLast || st.tabs.length === 0) {
      pushBlankTab(t)
      return
    }
    if (st.activeTab === t.id) st.activeTab = st.tabs[Math.max(0, i - 1)].id
    bump()
  }
  const startRename = function (t) { st.editingTab = t.id; st.editingName = t.name; bump() }
  const commitRename = function (t) {
    const nm = (st.editingName || '').trim()
    if (nm) t.name = nm
    st.editingTab = null; st.editingName = ''
    bump()
    wsScheduleSave(sid, 100)
  }
  const tab = st.tabs.find(function (t) { return t.id === (st.tabMenu && st.tabMenu.tabId) })
  return h('div', { className: 'yh-olap-tabsbar' },
    h('div', { className: 'yh-olap-tabs-wrap', role: 'tablist', 'aria-label': 'SQL 标签' },
      st.tabs.map(function (t) {
        if (st.editingTab === t.id) {
          return h('input', {
            key: t.id, className: 'yh-olap-tab-inp', autoFocus: true, defaultValue: st.editingName,
            'aria-label': '重命名标签',
            onChange: function (e) { st.editingName = e.target.value },
            onBlur: function () { commitRename(t) },
            onKeyDown: function (e) {
              if (e.key === 'Enter') commitRename(t)
              else if (e.key === 'Escape') { st.editingTab = null; bump() }
            },
          })
        }
        return h('div', {
          key: t.id,
          role: 'tab',
          tabIndex: 0,
          'aria-selected': t.id === st.activeTab,
          className: 'yh-olap-tab' + (t.id === st.activeTab ? ' on' : '') + (t.running ? ' is-running' : ''),
          onClick: function () { st.activeTab = t.id; bump() },
          onDoubleClick: function () { startRename(t) },
          onContextMenu: function (e) { e.preventDefault(); e.stopPropagation(); st.tabMenu = { tabId: t.id, x: e.clientX, y: e.clientY }; bump() },
          onKeyDown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); st.activeTab = t.id; bump() } },
          title: '双击重命名，右键更多操作；自动保存，刷新后恢复',
        }, h('span', { className: 'yh-olap-tab-name' }, t.name || ('Tab' + t.id)),
          t.running ? h('span', { className: 'yh-olap-tab-run', 'aria-label': '执行中' }) : null,
          h('button', { className: 'yh-olap-tab-x', 'aria-label': '删除标签', title: '关闭标签', tabIndex: -1, onClick: function (e) { e.stopPropagation(); removeTab(t) } }, '×'))
      }),
      h('button', { className: 'yh-olap-tab-add', onClick: addTab, 'aria-label': '新建标签', title: '新建标签' }, h(IconPlus, null))),
    h(TabMenu, { st: st, bump: bump, tab: tab, onRename: startRename, onRemove: removeTab, onQuote: onQuote }))
}

// ---------- 工具栏 ----------
function MoreMenu(props) {
  const { st, sid, bump, apiRef } = props
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  const tab = activeTab(st)
  useEffect(function () {
    if (!open) return
    const onDown = function (e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    const onKey = function (e) { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return function () { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
  }, [open])
  const item = function (label, title, fn, disabled) {
    return h('button', { type: 'button', className: 'yh-olap-mitem', title: title || label, disabled: !!disabled, onClick: function () { setOpen(false); fn() } }, label)
  }
  const api = function () { return apiRef.current || {} }
  return h('div', { className: 'yh-olap-more', ref: ref },
    h('button', { type: 'button', className: 'yh-olap-fbtn icon-only' + (open ? ' is-on' : ''), 'aria-label': '更多', title: '更多操作', onClick: function () { setOpen(!open) } }, h(IconMore, null)),
    open ? h('div', { className: 'yh-olap-mmenu', role: 'menu' },
      item('查找替换', '查找替换（⌘/Ctrl+F）', function () { if (api().openSearch) api().openSearch() }),
      item('SQL 参数', '设置 SQL 的 ${} 参数', function () { st.paramModalFor = true; bump() }),
      item('Session 参数', sessionEnabledFor(tab) ? 'Session 参数（hive 虚拟参数）' : '切到 hive 引擎后可用', function () {
        if (!sessionEnabledFor(tab)) return
        st.sessionDraft = sessionRows(tab).map(function (r) { return { id: r.id, key: r.key, value: r.value, selected: !!r.selected } })
        st.sessionModalFor = true
        bump()
      }, !sessionEnabledFor(tab)),
      h('div', { className: 'yh-olap-msep' }),
      item('全量下载', '全量下载当前 SQL 的完整结果', function () { downloadSimple(st, sid, bump) }, !tab || !tab.executeId),
      item('收起/展开库表', '', function () { st.leftCollapsed = !st.leftCollapsed; bump() })) : null)
}

function Toolbar(props) {
  const { st, sid, bump, apiRef } = props
  const tab = activeTab(st)
  if (!tab) return null
  const dsOptions = st.datasources.map(function (d) {
    const en = { '1': 'hive', '2': 'impala', '3': 'ck', '4': 'doris' }[String(d.engine)] || String(d.engine)
    const label = String(d.name || '').toLowerCase().indexOf(en) >= 0 ? d.name : d.name + ' (' + en + ')'
    return h('option', { value: String(d.id), key: d.id }, label)
  })
  const api = function () { return apiRef.current || {} }
  const save = function () {
    const stab = activeTab(st)
    if (!stab) return
    const sql = stab.sql || ''
    if (!sql.trim()) { showToast(st, '当前无 SQL 可保存'); return }
    const paramsArr = Object.keys(stab.params || {}).map(function (k) { return { key: k, value: stab.params[k] } })
    if (stab.collectId) {
      callHost('olap.collect.update', { patch: { id: stab.collectId, querySql: sql } }).then(function (r) {
        if (r && r.ok) { showToast(st, '已更新收藏「' + (stab.name || '') + '」'); loadCollect(st, sid, bump) }
        else showToast(st, '更新失败: ' + ((r && r.error) || '未知'))
      })
    } else {
      if (paramsArr.length) { /* 参数随收藏由服务端保存时忽略，保持旧行为 */ }
      st.collectSaveName = stab.name || ''
      st.collectSaveFor = true
      bump()
    }
  }
  // 空间足够时直接展示次要工具（不藏进「更多」）；容器查询在窄宽度下自动收回 More。
  const xtools = [
    { key: 'search', icon: IconSearch, label: '查找', title: '查找替换（⌘/Ctrl+F）', onClick: function () { if (api().openSearch) api().openSearch() } },
    { key: 'param', icon: IconParam, label: '参数', title: 'SQL 参数（${} 占位符）', onClick: function () { st.paramModalFor = true; bump() } },
    {
      key: 'session', icon: IconSession, label: 'Session', title: sessionEnabledFor(tab) ? 'Session 参数（hive 虚拟参数）' : '切到 hive 引擎后可用',
      disabled: !sessionEnabledFor(tab),
      onClick: function () {
        if (!sessionEnabledFor(tab)) return
        st.sessionDraft = sessionRows(tab).map(function (r) { return { id: r.id, key: r.key, value: r.value, selected: !!r.selected } })
        st.sessionModalFor = true
        bump()
      },
    },
    { key: 'download', icon: IconDownload, label: '下载', title: '全量下载当前 SQL 的完整结果', disabled: !tab || !tab.executeId, onClick: function () { downloadSimple(st, sid, bump) } },
  ]
  return h('div', { className: 'yh-olap-func', role: 'toolbar', 'aria-label': 'SQL 工具栏' },
    h('button', {
      className: 'yh-olap-tree-toggle' + (st.leftCollapsed ? '' : ' on'),
      title: st.leftCollapsed ? '显示库表/收藏' : '隐藏库表/收藏',
      'aria-label': st.leftCollapsed ? '显示库表/收藏' : '隐藏库表/收藏',
      onClick: function () { st.leftCollapsed = !st.leftCollapsed; bump() },
    }, h(IconTable, null)),
    h('select', {
      className: 'yh-olap-fsel',
      title: '数据源 / 引擎',
      'aria-label': '数据源 / 引擎',
      value: String(tab.dsId),
      onChange: function (e) {
        const ds = st.datasources.find(function (d) { return String(d.id) === e.target.value })
        tab.dsId = Number(e.target.value)
        tab.engine = ds ? String(ds.engine) : tab.engine
        bump()
        loadDatasources(st, sid, bump)
      },
    }, dsOptions),
    h('span', { className: 'yh-olap-fgap' }),
    tab.running
      ? h(ToolButton, { primary: true, icon: IconStop, label: '停止', title: '停止当前查询', onClick: function () { killRun(st, sid, bump) } })
      : h(ToolButton, { primary: true, icon: IconRun, label: '执行', title: '执行（⌘/Ctrl+Enter；有选区只跑选区）', onClick: function () {
        const at = activeTab(st)
        if (!at || !String(at.sql || '').trim()) { showToast(st, '请先在编辑器里写 SQL'); return }
        let selText = ''
        try {
          const api = apiRef.current
          const sel = api && typeof api.getSelection === 'function' ? api.getSelection() : null
          if (sel && !sel.empty) selText = sel.text
        } catch (e) { /* ignore */ }
        doRun(st, sid, bump, null, selText)
      } }),
    h(ToolButton, { icon: IconFormat, label: '格式化', title: '格式化 SQL（⌘/Ctrl+Alt+L）', onClick: function () { if (api().format) api().format() } }),
    h(ToolButton, { icon: IconSave, label: '收藏', title: '保存到收藏：收藏标签更新原收藏，普通标签新建收藏', onClick: save }),
    h('div', { className: 'yh-olap-xtools', role: 'group', 'aria-label': '更多工具' },
      xtools.map(function (it) {
        return h(ToolButton, { key: it.key, icon: it.icon, label: it.label, title: it.title, disabled: it.disabled, onClick: it.onClick })
      })),
    h(MoreMenu, { st: st, sid: sid, bump: bump, apiRef: apiRef }))
}

// ---------- 左栏（库表 / 收藏） ----------
function LeftArea(props) {
  const { st, sid, bump } = props
  const [filter, setFilter] = useState('')
  const startDrag = function (e) {
    e.preventDefault()
    const startX = e.clientX
    const startW = st.leftWidth || 240
    try { document.body.classList.add('yh-olap-dragging-col') } catch (err) { /* ignore */ }
    const move = function (ev) {
      st.leftWidth = Math.max(180, Math.min(420, startW + (ev.clientX - startX)))
      bump()
    }
    const up = function () {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      try { document.body.classList.remove('yh-olap-dragging-col') } catch (err) { /* ignore */ }
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
  const resetWidth = function () { st.leftWidth = 240; bump() }
  return h('div', { className: 'yh-olap-left', style: { width: (st.leftWidth || 240) + 'px' } },
    h('div', { className: 'yh-olap-left-head' },
      h('div', { className: 'yh-olap-tabs2' },
        h('span', { className: st.leftTab === 'schema' ? 'on' : '', role: 'tab', 'aria-selected': st.leftTab === 'schema', onClick: function () { st.leftTab = 'schema'; bump() } }, '库表'),
        h('span', { className: st.leftTab === 'collect' ? 'on' : '', role: 'tab', 'aria-selected': st.leftTab === 'collect', onClick: function () { st.leftTab = 'collect'; loadCollect(st, sid, bump) } }, '收藏')),
      h('button', { className: 'yh-olap-left-close', title: '收起库表', 'aria-label': '收起库表', onClick: function () { st.leftCollapsed = true; bump() } }, h(IconClose, null))),
    h('div', { className: 'yh-olap-tree-search' },
      h('input', { className: 'yh-olap-tree-search-inp', placeholder: '过滤库 / 表 / 字段', value: filter, onChange: function (e) { setFilter(e.target.value) }, 'aria-label': '过滤库表' })),
    h('div', { className: 'yh-olap-tree-scroll' },
      st.leftTab === 'schema' ? h(SchemaTree, { st: st, sid: sid, bump: bump, filter: filter }) : h(CollectTree, { st: st, sid: sid, bump: bump, filter: filter })),
    h('div', { className: 'yh-olap-resizer-col', onMouseDown: startDrag, onDoubleClick: resetWidth, title: '拖动调整宽度（双击复位）' }))
}

// ---------- 底栏 ----------
function BottomBar(props) {
  const { st, sid, bump } = props
  const tabs = [['log', '日志'], ['result', '结果'], ['history', '历史'], ['download', '下载']]
  const curTab = activeTab(st)
  const bt = (curTab && curTab.bottomTab) || 'result'
  const result = curTab && curTab.result
  const rows = result ? toArray(result.list).length : 0
  const total = result && result.total !== undefined ? result.total : rows
  const status = curTab && curTab.running
    ? '执行中…'
    : (curTab && curTab.finish === 'error' ? '失败' : (result ? '结果 ' + total + ' 行' : (curTab && curTab.finish === 'ok' ? '完成' : '')))
  return h('div', { className: 'yh-olap-bot' },
    h('div', { className: 'yh-olap-tabs yh-olap-bot-tabs', role: 'tablist', 'aria-label': '结果视图' },
      tabs.map(function (tb) {
        return h('button', {
          key: tb[0],
          type: 'button',
          role: 'tab',
          'aria-selected': bt === tb[0],
          className: 'yh-olap-btab' + (bt === tb[0] ? ' on' : ''),
          onClick: function () {
            const t = activeTab(st)
            if (!t) return
            t.bottomTab = tb[0]
            if (tb[0] === 'history') loadHistory(st, sid, bump)
            if (tb[0] === 'download') loadDownloads(st, sid, bump)
            bump()
          },
        }, tb[1])
      }),
      h('span', { className: 'yh-olap-bot-status' + (curTab && curTab.finish === 'error' ? ' is-err' : '') + (curTab && curTab.running ? ' is-run' : '') }, status)),
    h('div', { className: 'yh-olap-view' },
      bt === 'log' ? h('div', { className: 'yh-olap-log' }, renderLog(curTab))
        : bt === 'result' ? h(ResultView, { st: st, bump: bump })
          : bt === 'history' ? h(HistoryView, { st: st, sid: sid, bump: bump })
            : h(DownloadView, { st: st, sid: sid, bump: bump })))
}

// ---------- 编辑器 / 结果区上下分割 ----------
function Split(props) {
  const { st, sid, bump, tab, dark, apiRef } = props
  const editorRatio = Math.max(0.12, Math.min(0.92, st.editorRatio || 0.6))
  const startResize = function (downEv) {
    downEv.preventDefault()
    const splitEl = downEv.currentTarget.parentNode
    const resizer = downEv.currentTarget
    const editorEl = splitEl ? splitEl.querySelector('.yh-olap-editor-wrap') : null
    const rect = splitEl ? splitEl.getBoundingClientRect() : null
    if (!rect || rect.height <= 0) return
    const startY = downEv.clientY
    const startH = editorEl ? editorEl.getBoundingClientRect().height : rect.height * editorRatio
    const MIN_EDITOR = 96
    const MIN_BOTTOM = 140
    const maxH = Math.max(MIN_EDITOR, rect.height - MIN_BOTTOM)
    resizer.classList.add('active')
    try { document.body.classList.add('yh-olap-dragging-row') } catch (e) { /* ignore */ }
    const move = function (ev) {
      const hh = Math.max(MIN_EDITOR, Math.min(maxH, startH + (ev.clientY - startY)))
      st.editorRatio = hh / rect.height
      emitStore(sid)
    }
    const up = function () {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      resizer.classList.remove('active')
      try { document.body.classList.remove('yh-olap-dragging-row') } catch (e) { /* ignore */ }
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
  const resetResize = function () { st.editorRatio = 0.6; emitStore(sid) }
  return h('div', { className: 'yh-olap-split' },
    h('div', { className: 'yh-olap-editor-wrap', style: { flex: editorRatio * 10, minHeight: 96 } },
      tab ? h(SqlEditor, {
        st: st, sid: sid, bump: bump, dark: dark,
        onApi: function (a) { if (apiRef) apiRef.current = a },
      }) : null),
    h('div', {
      className: 'yh-olap-resizer', onMouseDown: startResize, onDoubleClick: resetResize,
      role: 'separator', 'aria-orientation': 'horizontal', 'aria-label': '调整编辑器与结果区高度', tabIndex: 0,
      onKeyDown: function (e) {
        if (e.key === 'ArrowUp') { e.preventDefault(); st.editorRatio = Math.max(0.12, editorRatio - 0.04); emitStore(sid) }
        if (e.key === 'ArrowDown') { e.preventDefault(); st.editorRatio = Math.min(0.92, editorRatio + 0.04); emitStore(sid) }
      },
    }),
    h('div', { className: 'yh-olap-bot', style: { flex: (1 - editorRatio) * 10 } }, h(BottomBar, { st: st, sid: sid, bump: bump })))
}

// ---------- 工作区主体 ----------
export const Workspace = forwardRef(function Workspace(props, ref) {
  const { st, sid, bump, dark, onQuote } = props
  const apiRef = useRef(null)
  const tab = activeTab(st)

  useImperativeHandle(ref, function () {
    return {
      getState: function () {
        let selection = null
        try {
          const api = apiRef.current
          if (api && typeof api.getSelection === 'function') selection = api.getSelection()
        } catch (e) { selection = null }
        return serializeState(st, selection)
      },
      applyAction: function (action) {
        const a = action || {}
        if (a.kind === 'set_sql') {
          let target = null
          let created = false
          if (a.newTab) {
            const nid = wsNextTabId(st)
            const base = activeTab(st)
            target = { id: nid, name: 'Tab' + nid, sql: '', engine: base ? base.engine : '2', dsId: base ? base.dsId : 2, params: {}, sessionConfigs: [], autoSave: true, bottomTab: 'result', running: false, executeId: '', finish: '', log: '', errMsg: '', result: null, wsFile: String(nid) }
            st.tabs.push(target)
            st.activeTab = nid
            created = true
            wsNoteFile(st, String(nid))
          } else {
            target = (a.tabId !== undefined && a.tabId !== null)
              ? st.tabs.find(function (t) { return String(t.id) === String(a.tabId) })
              : activeTab(st)
            if (!target) return { ok: false, error: '找不到目标标签' }
          }
          let sql = String(a.sql == null ? '' : a.sql)
          if (a.lines && Array.isArray(a.lines) && a.lines.length === 2) {
            const arr = String(target.sql || '').split('\n')
            const s0 = Math.max(1, Math.min(arr.length, Math.floor(Number(a.lines[0]) || 1)))
            const e0 = Math.max(s0, Math.min(arr.length, Math.floor(Number(a.lines[1]) || s0)))
            sql = arr.slice(0, s0 - 1).concat(sql.split('\n'), arr.slice(e0)).join('\n')
          }
          target.sql = sql
          bump()
          wsScheduleSave(sid, 120)
          return { ok: true, data: { tabId: target.id, created: created, sql: sql, engine: String(target.engine || '2'), dsId: target.dsId, name: target.name } }
        }
        if (a.kind === 'set_result') {
          const target = (a.tabId !== undefined && a.tabId !== null)
            ? st.tabs.find(function (t) { return String(t.id) === String(a.tabId) })
            : activeTab(st)
          if (!target) return { ok: false, error: '找不到目标标签' }
          target.running = false
          target.finish = a.finish || (a.result ? 'ok' : 'done')
          if (a.executeId !== undefined) target.executeId = a.executeId || ''
          if (a.log !== undefined) target.log = String(a.log || '')
          if (a.errMsg !== undefined) target.errMsg = String(a.errMsg || '')
          target.result = a.result || null
          target.bottomTab = a.result ? 'result' : 'log'
          bump()
          return { ok: true, data: { tabId: target.id } }
        }
        return { ok: false, error: '未知 action: ' + a.kind }
      },
      focusChatQuote: function () { if (onQuote && tab) onQuote(tab) },
    }
  }, [st, sid, bump, onQuote, tab])

  const portal = function (comp) { return comp ? createPortal(h('div', { className: 'yh-olap-portal' }, comp), document.body) : null }
  return h('div', { className: 'yh-olap-workspace' },
    st.leftCollapsed ? null : h(LeftArea, { st: st, sid: sid, bump: bump }),
    h('div', { className: 'yh-olap-main' },
      h(SqlTabsBar, { st: st, sid: sid, bump: bump, onQuote: onQuote || function () {} }),
      h(Toolbar, { st: st, sid: sid, bump: bump, apiRef: apiRef }),
      h(Split, { st: st, sid: sid, bump: bump, tab: tab, dark: dark, apiRef: apiRef })),
    portal(h(CollectSaveModal, { st: st, sid: sid, bump: bump })),
    portal(h(ParamModal, { st: st, sid: sid, bump: bump })),
    portal(h(SessionParamModal, { st: st, sid: sid, bump: bump })),
    portal(h(AccountManageModal, { st: st, sid: sid, bump: bump })),
    portal(h(DownloadDetailModal, { st: st, bump: bump })),
    portal(h(DlgModal, { st: st, bump: bump })),
    portal(h(CollectMenu, { st: st, sid: sid, bump: bump })),
    portal(h(SchemaMenu, { st: st, bump: bump })))
})
