// 独立工作台外壳：左侧栏入口 → main 全局面板；左侧 SQL 工作区 + 右侧助手对话。
// 与 dsh-media-desk 同形态（main keyed slot + sidebar.panellist），不依赖 DSH 会话。
import { useCallback, useEffect, useRef, useState } from 'react'
import { h } from './util.js'
import { getStore, emitStore, useStore, loadUiPrefs, saveUiPrefs, wsLoad, wsIsLoaded, wsApplyToStore, wsFlush, WORKBENCH_ID, activeTab } from './store.js'
import { loadDatasources, loadCollect } from './resources.js'
import { callHost } from './rpc.js'
import { Workspace } from './workspace.js'
import { ChatDock } from './chat.js'
import { useChatController } from './chat-controller.js'
import { getService } from './runtime.js'
import { AccountSel } from './modals.js'

const SID = WORKBENCH_ID

function WorkbenchIcon(props) {
  const s = (props && props.size) || 16
  return h('svg', { width: s, height: s, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('ellipse', { cx: 8, cy: 3.5, rx: 5, ry: 2, stroke: 'currentColor', strokeWidth: 1.3 }),
    h('path', { d: 'M3 3.5v9c0 1.1 2.24 2 5 2s5-.9 5-2v-9', stroke: 'currentColor', strokeWidth: 1.3 }),
    h('path', { d: 'M3 8c0 1.1 2.24 2 5 2s5-.9 5-2', stroke: 'currentColor', strokeWidth: 1.3 }))
}

function IconChat(props) {
  const s = (props && props.size) || 15
  return h('svg', { width: s, height: s, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', { d: 'M2.5 4.5h11v7h-6l-3 2v-2h-2z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }))
}

function useDarkTheme() {
  const [dark, setDark] = useState(function () {
    try { return document.body.hasAttribute('data-ds-dark-theme') } catch (e) { return false }
  })
  useEffect(function () {
    const read = function () {
      try { setDark(document.body.hasAttribute('data-ds-dark-theme')) } catch (e) { setDark(false) }
    }
    read()
    let mo = null
    try { mo = new MutationObserver(read); mo.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] }) } catch (e) { /* ignore */ }
    return function () { if (mo) mo.disconnect() }
  }, [])
  return dark
}

/** 监听 DSH 左侧栏折叠状态：折叠时 DSH 的展开按钮会被工作台 topbar 盖住，需要在顶栏补一个。 */
function useSidebarCollapsed() {
  const [collapsed, setCollapsed] = useState(function () {
    try { return !!document.querySelector('[data-sidebar-collapsed]') } catch (e) { return false }
  })
  useEffect(function () {
    const update = function () {
      try { setCollapsed(!!document.querySelector('[data-sidebar-collapsed]')) } catch (e) { /* ignore */ }
    }
    let mo = null
    try {
      mo = new MutationObserver(update)
      mo.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-sidebar-collapsed'] })
    } catch (e) { /* ignore */ }
    update()
    return function () { if (mo) mo.disconnect() }
  }, [])
  return collapsed
}

export function Workbench() {
  const st = useStore(SID)
  const dark = useDarkTheme()
  const sidebarCollapsed = useSidebarCollapsed()
  const rootRef = useRef(null)
  const wsRef = useRef(null)
  const [width, setWidth] = useState(function () { try { return window.innerWidth - 280 } catch (e) { return 1200 } })
  const [chatOpen, setChatOpen] = useState(function () { const p = loadUiPrefs(); return p.chatOpen === null ? true : p.chatOpen })
  const prefRef = useRef(loadUiPrefs())
  const narrow = width < 1120
  const compact = width < 880
  const [ready, setReady] = useState(function () { return wsIsLoaded(SID) })

  const bump = useCallback(function () {
    const s = getStore(SID)
    s.version++
    emitStore(SID)
  }, [])

  // 初始化：UI 偏好 → 工作区恢复 → 数据源/收藏/账号
  useEffect(function () {
    const p = prefRef.current
    if (p.leftCollapsed === null) st.leftCollapsed = width < 1080
    else st.leftCollapsed = p.leftCollapsed
    st.leftWidth = p.leftWidth
    st.editorRatio = p.editorRatio
    bump()

    callHost('olap.accounts.list').then(function (r) {
      if (r && r.ok) { st.accounts = r.accounts || []; st.currentAccount = r.current || ''; bump() }
    })
    loadDatasources(st, SID, bump)
    loadCollect(st, SID, bump)
    wsLoad(function () {
      wsApplyToStore(st, SID)
      setReady(true)
      bump()
    }, SID)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [SID])

  // 尺寸观察：决定树/聊天的默认形态
  useEffect(function () {
    const el = rootRef.current
    if (!el) return
    let raf = 0
    const update = function () {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(function () {
        try { setWidth(el.getBoundingClientRect().width) } catch (e) { /* ignore */ }
      })
    }
    update()
    let ro = null
    try { ro = new ResizeObserver(update); ro.observe(el) } catch (e) { /* ignore */ }
    return function () { cancelAnimationFrame(raf); if (ro) ro.disconnect() }
  }, [])

  // 首次窄屏：若用户没有显式选择，默认收起聊天，避免盖住内容
  useEffect(function () {
    const p = prefRef.current
    if (p.chatOpen === null && narrow) setChatOpen(false)
    if (p.leftCollapsed === null) {
      st.leftCollapsed = width < 1080
      emitStore(SID)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [narrow, width])

  // 偏好落盘（节流）
  const prefTimer = useRef(null)
  const persistPrefs = useCallback(function () {
    if (prefTimer.current) clearTimeout(prefTimer.current)
    prefTimer.current = setTimeout(function () {
      saveUiPrefs({ leftCollapsed: !!st.leftCollapsed, leftWidth: st.leftWidth || 240, editorRatio: st.editorRatio || 0.6, chatOpen: !!chatOpen })
    }, 250)
  }, [st.leftCollapsed, st.leftWidth, st.editorRatio, chatOpen])
  useEffect(function () { persistPrefs() }, [persistPrefs])
  useEffect(function () {
    if (!ready) return
    saveUiPrefs({ activeTabId: st.activeTab })
  }, [st.activeTab, ready])
  useEffect(function () { return function () { if (prefTimer.current) clearTimeout(prefTimer.current) } }, [])
  useEffect(function () {
    const flush = function () { try { wsFlush(SID) } catch (e) { /* ignore */ } }
    const onHide = function () { if (document.visibilityState === 'hidden') flush() }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onHide)
    return function () {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onHide)
    }
  }, [])

  const getState = useCallback(function () { return wsRef.current ? wsRef.current.getState() : {} }, [])
  const applyAction = useCallback(function (action) {
    if (!wsRef.current) return { ok: false, error: '工作区未就绪' }
    return wsRef.current.applyAction(action)
  }, [])
  const chatTab = activeTab(st)
  const chat = useChatController({ st: st, sid: SID, tabId: chatTab ? chatTab.id : null, getState: getState, applyAction: applyAction, bump: bump })

  // 调试/自动化钩子：无会话也能验证助手的 set_sql/set_result 动作路径。
  useEffect(function () {
    try {
      window.__YH_OLAP_DEBUG__ = { getState: getState, applyAction: applyAction }
    } catch (e) { /* ignore */ }
    return function () { try { delete window.__YH_OLAP_DEBUG__ } catch (e) { /* ignore */ } }
  }, [getState, applyAction])

  const onQuote = useCallback(function (tab) {
    let selection = null
    try {
      const state = wsRef.current ? wsRef.current.getState() : null
      if (state && state.selection && tab && String(state.selection.tabId) === String(tab.id)) selection = state.selection
    } catch (e) { /* ignore */ }
    chat.setQuote(tab, selection)
    if (narrow && !chatOpen) setChatOpen(true)
    if (compact) { st.leftCollapsed = true; emitStore(SID) }
    setTimeout(function () { try { const el = document.querySelector('.yh-olap-chat-input'); if (el) el.focus() } catch (e) { /* ignore */ } }, 60)
  }, [chat, narrow, chatOpen])

  const tab = activeTab(st)
  const ds = tab ? (st.datasources || []).find(function (d) { return String(d.id) === String(tab.dsId) }) : null
  const engineName = tab ? ({ '1': 'hive', '2': 'impala', '3': 'clickhouse', '4': 'doris' }[String(tab.engine)] || 'sql') : 'sql'
  const dsName = ds ? String(ds.name || '') : ''
  const subtitle = [dsName.indexOf(engineName) >= 0 ? dsName : [dsName, engineName].filter(Boolean).join(' ')].filter(Boolean).join('')
  const contextLabel = tab ? ('#' + tab.id + ' ' + (tab.name || '') + ' · ' + engineName + (tab.running ? ' · 执行中' : '')) : '当前工作区'

  useEffect(function () {
    const onKey = function (e) {
      if (e.key !== 'Escape') return
      if (compact && chatOpen) { setChatOpen(false); return }
      if (narrow && !st.leftCollapsed && document.activeElement && document.activeElement.closest && document.activeElement.closest('.yh-olap-left')) {
        st.leftCollapsed = true; emitStore(SID)
      }
    }
    document.addEventListener('keydown', onKey)
    return function () { document.removeEventListener('keydown', onKey) }
  }, [compact, narrow, chatOpen, st])

  const rootClass = 'yh-olap-panel yh-olap-wb'
    + (narrow ? ' is-narrow' : '')
    + (compact ? ' is-compact' : '')
    + (chatOpen ? ' has-chat' : '')

  const toggleChat = function () {
    if (!chatOpen && compact) { st.leftCollapsed = true; emitStore(SID) }
    setChatOpen(function (v) { return !v })
  }

  return h('div', { className: rootClass, ref: rootRef, 'data-yh-theme': dark ? 'dark' : 'light', 'data-yh-olap-root': '1' },
    h('div', { className: 'yh-olap-wb-stage' },
      h('header', { className: 'yh-olap-topbar', 'data-window-drag': '' },
        sidebarCollapsed ? h('button', {
          type: 'button',
          className: 'yh-olap-sidebar-open',
          title: '展开左侧栏',
          'aria-label': '展开左侧栏',
          onClick: function () {
            const layout = getService('layout')
            if (layout && typeof layout.toggleSidebar === 'function') { layout.toggleSidebar(); return }
            const btn = document.querySelector('button[aria-label="打开侧边栏"]')
            if (btn) btn.click()
          },
        }, h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
          h('rect', { x: 1.5, y: 2.5, width: 13, height: 11, rx: 2, stroke: 'currentColor', strokeWidth: 1.3 }),
          h('path', { d: 'M6 2.5v11', stroke: 'currentColor', strokeWidth: 1.3 }))) : null,
        h('div', { className: 'yh-olap-brand' },
          h('span', { className: 'yh-olap-brand-icon' }, h(WorkbenchIcon, { size: 17 })),
          h('div', { className: 'yh-olap-brand-text' },
            h('strong', null, 'OLAP 工作台'),
            h('small', null, subtitle || '永辉数据'))),
        h('span', { className: 'yh-olap-topbar-gap' }),
        h('div', { className: 'yh-olap-top-actions' },
          h(AccountSel, { st: st, sid: SID, bump: bump }),
          chatOpen ? null : h('button', {
            type: 'button',
            className: 'yh-olap-chat-toggle' + (chat.streaming ? ' is-live' : ''),
            'aria-label': '打开助手',
            title: '打开助手',
            onClick: toggleChat,
          }, h(IconChat, { size: 15 }), h('span', { className: 'lbl' }, '助手'), chat.streaming ? h('i', { className: 'yh-olap-chat-badge' }) : null))),
      h('div', { className: 'yh-olap-wb-body' },
        ready ? h(Workspace, { ref: wsRef, st: st, sid: SID, bump: bump, dark: dark, onQuote: onQuote })
          : h('div', { className: 'yh-olap-wb-loading' }, h('span', { className: 'yh-olap-shimmer' }, '正在打开工作台…')))),
    chatOpen ? h(ChatDock, { chat: chat, onClose: function () { setChatOpen(false) }, context: contextLabel }) : null,
    chatOpen && narrow ? h('div', { className: 'yh-olap-chat-scrim', onClick: function () { setChatOpen(false) }, 'aria-hidden': 'true' }) : null,
    st.toast ? h('div', { className: 'yh-olap-toast', role: 'status' }, st.toast) : null)
}

export { WorkbenchIcon }
