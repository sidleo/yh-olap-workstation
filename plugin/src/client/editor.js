// CodeMirror 6 SQL 编辑器
//
// 能力：按引擎（hive/impala/ck/doris）的语法高亮、关键字/函数/库/表/字段/别名补全、
// 悬浮字段注释、查找替换（CM search）、多光标、折叠、括号匹配、格式化、执行选区、${var} 高亮、
// 双击 ( / ) 或括号内空白选中括号内全部文本。
//
// 关键设计：
// - 一个 EditorView；切 SQL 标签用 per-(session,tab) 的 EditorState 缓存恢复（撤销栈/选区/滚动保留）。
// - 引擎切换用 Compartment 热替换 dialect，不重建视图、不丢内容。
// - tab.sql 是唯一事实源：docChanged → 立即写 tab.sql + 800ms 自动落盘；
//   外部写入（模型 write / 历史插入 / 收藏打开）由 props.sql 变化触发一次 dispatch 同步。
import { useEffect, useRef } from 'react'
import { EditorState, Compartment, Prec, EditorSelection } from '@codemirror/state'
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  highlightSpecialChars, drawSelection, dropCursor, rectangularSelection, crosshairCursor,
  hoverTooltip, ViewPlugin, Decoration, tooltips, placeholder,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentMore, indentLess } from '@codemirror/commands'
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit, syntaxHighlighting, HighlightStyle } from '@codemirror/language'
import { closeBrackets, closeBracketsKeymap, autocompletion, completionKeymap, completionStatus, acceptCompletion } from '@codemirror/autocomplete'
import { search, searchKeymap, openSearchPanel, selectNextOccurrence, highlightSelectionMatches } from '@codemirror/search'
import { sql, SQLDialect } from '@codemirror/lang-sql'
import { tags } from '@lezer/highlight'

import { engineWords } from '../sql/engine-words.js'
import { buildCandidates, inputChain, aliasTableMap } from '../sql/completion-core.js'
import { bracketHitRange } from './editor-brackets.js'
import { formatSql } from './format.js'
import { activeTab, wsScheduleSave, showToast } from './store.js'
import { loadColumns } from './resources.js'
import { doRun } from './run.js'
import { h } from './util.js'

// CodeMirror 查找/替换面板的中文文案（EditorState.phrases）
const ZH_PHRASES = {
  'Find': '查找',
  'Replace': '替换',
  'next': '下一个',
  'previous': '上一个',
  'all': '全部选中',
  'match case': '区分大小写',
  'regexp': '正则',
  'by word': '全词匹配',
  'replace': '替换',
  'replace all': '全部替换',
  'close': '关闭',
  'Go to line': '转到行',
  'go': '转到',
  'current match': '当前匹配',
  'on line': '行',
  'replaced $ matches': '已替换 $ 处',
  'replaced match on line $': '已替换第 $ 行',
}

// ---------- 引擎 dialect ----------
const dialectCache = new Map()
function makeDialect(engine) {
  const key = String(engine || '')
  if (dialectCache.has(key)) return dialectCache.get(key)
  const w = engineWords(key)
  const kw = []
  w.keywords.forEach(function (k) { String(k).split(/\s+/).forEach(function (x) { if (x) kw.push(x.toLowerCase()) }) })
  const d = SQLDialect.define({
    keywords: Array.from(new Set(kw)).join(' '),
    builtin: w.functions.join(' '),
    types: w.types.join(' '),
    slashComments: true,
    hashComments: false,
    spaceAfterDashes: false,
    backslashEscapes: true,
    doubleQuotedStrings: false,
    identifierQuotes: '"',
    specialVar: '',
    caseInsensitiveIdentifiers: false,
  })
  dialectCache.set(key, d)
  return d
}
function sqlLang(engine) { return sql({ dialect: makeDialect(engine) }) }

// ---------- 主题 ----------
const baseTheme = EditorView.theme({
  // 注意：'&' 的规则类会被 CodeMirror 的 tooltip 容器（tooltips({parent:document.body}) 时
  // 追加到 body 的 div）复用；这里**不能**写任何尺寸规则（尤其 height:100%），否则该 div
  // 会撑出视口、让整个 DSH 页面出现滚动条（历史 bug）。尺寸由 styles.css 的
  // `.yh-olap-cm-host .cm-editor{height:100%}` 负责。
  '&': { backgroundColor: 'transparent', color: 'var(--dsw-alias-label-primary)' },
  '.cm-content': { caretColor: 'var(--dsw-alias-label-primary)', fontFamily: 'var(--dsh-font-family-code-default, ui-monospace, Menlo, Consolas, monospace)', padding: '6px 0' },
  '.cm-scroller': { fontFamily: 'var(--dsh-font-family-code-default, ui-monospace, Menlo, Consolas, monospace)', lineHeight: '1.62' },
  '.cm-gutters': { backgroundColor: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-tertiary)', border: 'none', paddingRight: '4px' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-secondary)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent) !important' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--dsw-alias-brand-primary)' },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, transparent)', outline: '1px solid var(--dsw-alias-brand-primary)' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 48%, transparent)' },
  '.cm-panels': { backgroundColor: 'var(--dsw-alias-bg-overlay)', color: 'var(--dsw-alias-label-primary)', borderTop: '1px solid var(--dsw-alias-border-l1)' },
  '.cm-panel.cm-search': { padding: '5px 8px' },
  '.cm-textfield': { backgroundColor: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px', padding: '2px 6px' },
  '.cm-button': { backgroundColor: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l2)', backgroundImage: 'none', borderRadius: '6px' },
  '.cm-tooltip': { backgroundColor: 'var(--dsw-alias-bg-overlay)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px', boxShadow: '0 6px 20px rgba(0,0,0,.35)' },
  // 补全列表的「类型」列（函数/表/字段/库…）右对齐：li 是 flex，detail 用 margin-left:auto 推到最右。
  // 注意 tooltip 被挂在 document.body（tooltips({parent:document.body})），这里必须走 theme 规则才能命中。
  '.cm-tooltip-autocomplete .cm-completionDetail': { marginLeft: 'auto', paddingLeft: '18px', flexShrink: 0, fontStyle: 'normal', color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px' },
})
const highlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--yh-k)' },
  { tag: tags.typeName, color: 'var(--yh-t)' },
  { tag: tags.standard(tags.name), color: 'var(--yh-f)' },
  { tag: tags.string, color: 'var(--yh-s)' },
  { tag: tags.number, color: 'var(--yh-n)' },
  { tag: [tags.bool, tags.null], color: 'var(--yh-n)' },
  { tag: tags.lineComment, color: 'var(--yh-c)', fontStyle: 'italic' },
  { tag: tags.blockComment, color: 'var(--yh-c)', fontStyle: 'italic' },
  { tag: tags.operator, color: 'var(--yh-x)' },
  { tag: tags.variableName, color: 'var(--yh-i)' },
  { tag: tags.special(tags.string), color: 'var(--yh-i)' },
])

// ---------- ${var} 参数高亮 ----------
const paramMark = Decoration.mark({ class: 'yh-cm-param' })
function buildParamDeco(view) {
  const ranges = []
  const re = /\$\{[^}]*\}/g
  for (const range of view.visibleRanges) {
    const text = view.state.doc.sliceString(range.from, range.to)
    let m
    while ((m = re.exec(text))) ranges.push(paramMark.range(range.from + m.index, range.from + m.index + m[0].length))
  }
  return Decoration.set(ranges, true)
}
const paramHighlight = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = buildParamDeco(view) }
  update(u) { if (u.docChanged || u.viewportChanged) this.decorations = buildParamDeco(u.view) }
}, { decorations: function (v) { return v.decorations } })

// ---------- store 数据 → completion 输入 ----------
function schemasOf(st, tab) {
  const key = String(tab && tab.dsId)
  return ((st.schemas && st.schemas[key]) || []).map(function (s) { return { name: s.name } })
}
function tablesOf(st, tab) {
  const ds = String(tab && tab.dsId)
  const out = []
  const schemaList = (st.schemas && st.schemas[ds]) || []
  Object.keys(st.tables || {}).forEach(function (k) {
    if (k.indexOf(ds + '/') !== 0) return
    const rec = st.tables[k]
    if (!rec || !rec.list) return
    const schemaId = k.split('/')[1]
    const sch = schemaList.find(function (s) { return String(s.id) === schemaId })
    rec.list.forEach(function (t) {
      out.push({ schema: sch ? sch.name : schemaId, name: t.name, schemaId: t.schemaId, tableId: t.tableId })
    })
  })
  return out
}
function columnsOf(st, tab, tables) {
  const out = []
  Object.keys(st.columns || {}).forEach(function (k) {
    const rec = st.columns[k]
    if (!rec || !rec.columns) return
    const parts = k.split('/')
    const tbl = tables.find(function (t) { return String(t.schemaId) === parts[0] && String(t.tableId) === parts[1] })
    if (!tbl) return
    rec.columns.forEach(function (c) {
      out.push({ schema: tbl.schema, table: tbl.name, name: c.name, comment: c.comment, cnName: c.cnName, type: c.type })
    })
  })
  return out
}
function ensureColumnsLoaded(st, sid, tab, sql) {
  if (!tab) return
  const tables = tablesOf(st, tab)
  const amap = aliasTableMap(sql)
  const todo = []
  Object.keys(amap).forEach(function (alias) {
    const a = amap[alias]
    const hit = tables.find(function (t) {
      if (String(t.name).toLowerCase() !== String(a.table || '').toLowerCase()) return false
      if (a.schema && String(t.schema).toLowerCase() !== String(a.schema).toLowerCase()) return false
      return true
    })
    if (!hit) return
    const key = String(hit.schemaId) + '/' + String(hit.tableId)
    if (!(st.columns && st.columns[key])) todo.push(hit)
  })
  todo.slice(0, 6).forEach(function (hit) {
    loadColumns(st, sid, tab.engine, hit.schemaId, hit.tableId, function () {})
  })
}
function completionOptions(st, sid, tab, state, pos, explicit) {
  const before = state.doc.sliceString(0, pos)
  const word = (/[\w$.\u4e00-\u9fa5]*$/.exec(before) || [''])[0]
  if (!word && !explicit) return null
  ensureColumnsLoaded(st, sid, tab, state.doc.toString())
  const tables = tablesOf(st, tab)
  const items = buildCandidates({
    engine: tab.engine,
    sql: state.doc.toString(),
    before: before,
    schemas: schemasOf(st, tab),
    tables: tables,
    columns: columnsOf(st, tab, tables),
  })
  if (!items.length) return null
  const typeOf = { kw: 'keyword', fn: 'function', tbl: 'type', sch: 'namespace', col: 'property', alias: 'variable' }
  const detailOf = { tbl: '表', col: '字段', fn: '函数', sch: '库', alias: '别名', kw: '关键字' }
  return {
    from: pos - word.length,
    filter: false,
    options: items.map(function (it) {
      const opt = {
        label: it.text,
        type: typeOf[it.kind] || 'text',
        detail: it.detail || detailOf[it.kind] || '',
        boost: 100 - items.indexOf(it) * 0.01,
      }
      if (it.kind === 'fn') {
        opt.apply = function (view, completion, from, to) {
          view.dispatch({
            changes: { from: from, to: to, insert: it.text + '()' },
            selection: { anchor: from + it.text.length + 1 },
          })
        }
      }
      return opt
    }),
  }
}

// ---------- 悬浮信息 ----------
function makeHoverTooltip(propsRef) {
  return hoverTooltip(function (view, pos) {
    try {
      const p = propsRef.current
      const tab = activeTab(p.st)
      if (!tab) return null
      const line = view.state.doc.lineAt(pos)
      const text = line.text
      let s = pos - line.from
      let e = s
      while (s > 0 && /[\w$\u4e00-\u9fa5]/.test(text[s - 1])) s--
      while (e < text.length && /[\w$\u4e00-\u9fa5]/.test(text[e])) e++
      const word = text.slice(s, e)
      if (!word) return null
      const lower = word.toLowerCase()
      const w = engineWords(tab.engine)
      if (w.functions.indexOf(lower) >= 0) {
        return { pos: line.from + s, end: line.from + e, create: function () { return { dom: makeTip('函数 · ' + word + ' · ' + engineLabel(tab.engine)) } } }
      }
      if (w.keywords.some(function (k) { return k.toLowerCase() === lower })) return null
      const st = p.st
      const tables = tablesOf(st, tab)
      const cols = columnsOf(st, tab, tables)
      const hit = cols.find(function (c) { return String(c.name).toLowerCase() === lower })
      if (!hit) return null
      const head = [hit.name, hit.type].filter(Boolean).join('  ·  ')
      const cmt = hit.cnName || hit.comment || ''
      return { pos: line.from + s, end: line.from + e, create: function () { return { dom: makeTip(head + (cmt ? '\n' + cmt : '')) } } }
    } catch (e2) { return null }
  })
}
function makeTip(text) {
  const el = document.createElement('div')
  el.className = 'yh-cm-hover'
  el.textContent = text
  return el
}
function engineLabel(engine) {
  const e = String(engine)
  return e === '1' ? 'hive' : e === '2' ? 'impala' : e === '3' ? 'ck' : e === '4' ? 'doris' : 'sql'
}

// ---------- 双击括号选内容 ----------
// 用 mousedown(detail===2) 而不是 dblclick：第二次 mousedown 落在语法高亮的 span 上时，
// CM 会重绘该行，浏览器不再派发 click/dblclick（实测 mousedown 一定派发）。
// 触发范围：点中 ( / ) 的字形，或点中括号内任意空白（空格/制表按字形矩形判定；换行与行尾
// 空白区按「点击落在行尾最后一个字形右侧」判定）。点括号内文字、括号外其他位置保持默认选词。
const bracketDblHandlers = EditorView.domEventHandlers({
  mousedown: function (event, view) {
    if (event.detail !== 2 || event.button !== 0) return false
    if (event.altKey || event.ctrlKey || event.metaKey) return false
    try {
      const index = bracketIndexAtPoint(view, event)
      if (index < 0) return false
      const range = bracketHitRange(view.state.doc.toString(), index)
      if (!range) return false
      pendingBracketSelection.set(view, { from: range.from, to: range.to })
      view.dispatch({ selection: { anchor: range.from, head: range.to }, userEvent: 'select.pointer' })
      return true
    } catch (e) { return false }
  },
})

// 选区立即消失的修复：编辑器已有选区时（例如 ControlOrMeta+a 后）双击括号，我们在第二次
// mousedown dispatch 的区间会在 mouseup 时丢掉原生 DOM 选区，约 100ms 后 CM 的观察者再按
// DOM 选区把状态同步成折叠（实测：浏览器在第二次 mouseup 的默认动作里清掉原生选区，
// 触发后续 selectionchange；此时 CM 已没有 MouseSelection，没人 cancel 这个默认动作）。
// 给 view.win 注册 bubble 阶段 mouseup（晚于 document 级 MouseSelection.up）：本次双击刚
// dispatch 的区间还挂起时，跳过 mouseup 默认动作保住原生选区；若状态被改掉了再幂等重放一次
// （当前选区已是目标区间就不 dispatch），随后清空挂起状态。
// 挂起状态按 view 存 WeakMap；ViewPlugin 的 destroy 移除监听，标签切换/视图重建不泄漏。
const pendingBracketSelection = new WeakMap()

const bracketSelectionGuard = ViewPlugin.define(function (view) {
  // view.win 是 @internal；用公开 DOM 取同源 window。
  const win = (view.dom && view.dom.ownerDocument && view.dom.ownerDocument.defaultView) || window
  function onMouseUp(event) {
    const target = pendingBracketSelection.get(view)
    if (!target) return
    pendingBracketSelection.delete(view)
    if (event.button !== 0) return
    event.preventDefault()
    const sel = view.state.selection.main
    if (sel.from === target.from && sel.to === target.to) return
    view.dispatch({ selection: { anchor: target.from, head: target.to }, userEvent: 'select.pointer' })
  }
  if (win) win.addEventListener('mouseup', onMouseUp)
  return {
    destroy: function () {
      if (win) win.removeEventListener('mouseup', onMouseUp)
      pendingBracketSelection.delete(view)
    },
  }
}, {
  eventHandlers: {
    mousedown: function (event, view) {
      if (event.detail <= 1) pendingBracketSelection.delete(view) // 非双击：清掉上一次的挂起状态
      return false
    },
  },
})

/** 文档空间里的字符矩形（coordsAtPos 的左右侧矩形围成字形宽度）。 */
function charBox(view, pos) {
  const a = view.coordsAtPos(pos, 1)
  const b = view.coordsAtPos(pos + 1, -1)
  if (!a || !b) return null
  return { left: Math.min(a.left, b.right), right: Math.max(a.left, b.right), top: Math.min(a.top, b.bottom), bottom: Math.max(a.bottom, b.top) }
}
/** 点击落在哪个候选字符（pos-1 / pos）的字形内；match 过滤可命中的字符。 */
function glyphIndexAtPoint(view, event, pos, match) {
  const doc = view.state.doc
  let hit = -1
  let best = Infinity
  // 点击位置落在字符边界上（字符前或字符后），两个候选都按字形矩形校验是否真的点在字符上。
  for (const p of [pos - 1, pos]) {
    if (p < 0 || p >= doc.length) continue
    if (!match(doc.sliceString(p, p + 1))) continue
    const box = charBox(view, p)
    if (!box) continue
    if (event.clientX < box.left - 1 || event.clientX > box.right + 1) continue
    if (event.clientY < box.top - 1 || event.clientY > box.bottom + 1) continue
    const dist = Math.abs(event.clientX - (box.left + box.right) / 2)
    if (dist < best) { best = dist; hit = p }
  }
  return hit
}
function isBracketChar(ch) { return ch === '(' || ch === ')' }
function isInlineSpaceChar(ch) { return ch === ' ' || ch === '\t' }
/**
 * 双击命中的字符索引（括号字形 / 括号内空白字符）；点在其他位置返回 -1。
 * 换行与行尾空白区：posAtCoords 落在行尾时取换行符，但要求点击确实在行尾最后一个字形右侧，
 * 避免点中行尾文字（右半边）时误触发。
 */
function bracketIndexAtPoint(view, event) {
  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
  if (pos == null) return -1
  const bracket = glyphIndexAtPoint(view, event, pos, isBracketChar)
  if (bracket >= 0) return bracket
  const space = glyphIndexAtPoint(view, event, pos, isInlineSpaceChar)
  if (space >= 0) return space
  const doc = view.state.doc
  if (pos >= doc.length) return -1
  const line = doc.lineAt(pos)
  if (pos !== line.to) return -1
  if (line.length === 0) return pos // 空行：整行都是空白
  const last = charBox(view, line.to - 1)
  if (!last || event.clientX <= last.right) return -1
  return pos
}

// ---------- per-tab 状态缓存 ----------
const stateCache = new Map()
function cacheKey(sid, tabId) { return String(sid) + '|' + String(tabId) }
/** 关闭标签时清掉该标签的编辑器撤销栈/滚动缓存，避免新标签复用 id 时串旧内容。 */
export function forgetEditorState(sid, tabId) { stateCache.delete(cacheKey(sid, tabId)) }

// ---------- React 组件 ----------
export function SqlEditor(props) {
  const hostRef = useRef(null)
  const tipHostRef = useRef(null)
  const viewRef = useRef(null)
  const propsRef = useRef(props)
  propsRef.current = props
  const bumpTimer = useRef(null)
  const prevRef = useRef({ sid: props.sid, tabId: 0 })

  const comps = useRef({ dialect: new Compartment(), theme: new Compartment() }).current
  const tab = activeTab(props.st)
  const tabId = tab ? tab.id : 0
  const sql = tab ? tab.sql : ''
  const engine = tab ? String(tab.engine) : '2'

  function currentTab() { return activeTab(propsRef.current.st) }

  function buildExtensions(initialEngine, initialDark, tipHost) {
    const runKey = {
      key: 'Mod-Enter',
      run: function (view) {
        const p = propsRef.current
        const t = currentTab()
        if (!t) return false
        const sel = view.state.selection.main
        const selText = sel && !sel.empty ? view.state.sliceDoc(sel.from, sel.to) : ''
        doRun(p.st, p.sid, p.bump, null, selText)
        return true
      },
    }
    const formatKey = {
      key: 'Mod-Alt-l',
      run: function (view) {
        const p = propsRef.current
        const t = currentTab()
        if (!t) return false
        const src = view.state.doc.toString()
        const out = formatSql(src)
        if (out === src) { showToast(p.st, 'SQL 无需调整或暂不支持解析'); return true }
        view.dispatch({ changes: { from: 0, to: src.length, insert: out } })
        wsScheduleSave(p.sid, 200)
        showToast(p.st, '已格式化')
        return true
      },
    }
    const commentKey = {
      key: 'Mod-/',
      run: function (view) {
        const sel = view.state.selection.main
        const first = view.state.doc.lineAt(sel.from)
        const last = view.state.doc.lineAt(sel.to)
        const lines = []
        for (let n = first.number; n <= last.number; n++) lines.push(view.state.doc.line(n))
        const allCommented = lines.every(function (l) { return /^\s*--/.test(l.text) })
        const changes = lines.map(function (l) {
          if (allCommented) {
            const idx = l.text.indexOf('--')
            const after = l.text.charAt(idx + 2) === ' ' ? idx + 3 : idx + 2
            return { from: l.from + idx, to: l.from + after, insert: '' }
          }
          return { from: l.from, to: l.from, insert: '-- ' }
        })
        view.dispatch({ changes: changes })
        return true
      },
    }
    const source = async function (context) {
      const p = propsRef.current
      const t = currentTab()
      if (!t) return null
      try { return completionOptions(p.st, p.sid, t, context.state, context.pos, context.explicit) } catch (e) { return null }
    }
    // Tab / Shift-Tab 策略：
    // 1) 补全弹层打开 → Tab 接受当前项（主流 SQL 编辑器习惯）；
    // 2) 有选区 → Tab / Shift-Tab 对选中行整体缩进 / 反缩进；
    // 3) 无选区 → Tab 只在光标处补软缩进（到下一个 4 空格制表位），**不整行缩进**；
    //    Shift-Tab 不做整行反缩进（no-op）。这样光标在行中/行尾时不会把整行挪动。
    const hasSelection = function (state) {
      return state.selection.ranges.some(function (r) { return !r.empty })
    }
    const softTab = function (view) {
      const st = view.state
      view.dispatch(st.changeByRange(function (range) {
        if (!range.empty) return { range: range }
        const line = st.doc.lineAt(range.head)
        const n = 4 - ((range.head - line.from) % 4)
        return {
          changes: { from: range.head, insert: ' '.repeat(n) },
          range: EditorSelection.cursor(range.head + n),
        }
      }))
      return true
    }
    const tabKey = {
      key: 'Tab',
      run: function (view) {
        if (completionStatus(view.state) === 'active') { acceptCompletion(view); return true }
        if (hasSelection(view.state)) return indentMore(view)
        return softTab(view)
      },
    }
    const shiftTabKey = {
      key: 'Shift-Tab',
      run: function (view) {
        if (completionStatus(view.state) === 'active') return false
        if (hasSelection(view.state)) return indentLess(view)
        return true // 无选区：不触发整行反缩进
      },
    }
    return [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      indentUnit.of('    '),
      EditorState.phrases.of(ZH_PHRASES),
      bracketMatching(),
      closeBrackets(),
      autocompletion({ override: [source], activateOnTyping: true, closeOnBlur: true, icons: false }),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: false }),
      placeholder('在这里写 SQL，按 ' + (/Mac|iPhone|iPad/.test((typeof navigator !== 'undefined' && navigator.platform) || '') ? '⌘' : 'Ctrl') + ' + Enter 执行'),
      tooltips({ parent: tipHost || document.body }),
      paramHighlight,
      syntaxHighlighting(highlightStyle),
      baseTheme,
      makeHoverTooltip(propsRef),
      comps.theme.of(EditorView.theme({}, { dark: !!initialDark })),
      comps.dialect.of(sqlLang(initialEngine)),
      bracketDblHandlers,
      bracketSelectionGuard,
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
        { key: 'Mod-d', run: selectNextOccurrence },
      ]),
      Prec.highest(keymap.of([runKey, formatKey, commentKey, tabKey, shiftTabKey])),
      EditorView.lineWrapping,
      EditorView.updateListener.of(function (u) {
        if (u.docChanged) onDocChanged(u.view)
      }),
    ]
  }

  function onDocChanged(view) {
    const p = propsRef.current
    const t = currentTab()
    if (!t) return
    t.sql = view.state.doc.toString()
    wsScheduleSave(p.sid, 250)
    if (bumpTimer.current) clearTimeout(bumpTimer.current)
    bumpTimer.current = setTimeout(function () { if (propsRef.current.bump) propsRef.current.bump() }, 250)
  }

  // 创建视图（仅一次；StrictMode 双挂载时缓存/销毁安全）
  useEffect(function () {
    const host = hostRef.current
    if (!host) return
    const p = propsRef.current
    const t0 = currentTab()
    const key = cacheKey(p.sid, t0 ? t0.id : 0)
    const cached = stateCache.get(key)
    // CM 的 tooltip 容器挂到 body 时拿不到「面板主题」上下文；这里自建宿主并显式标主题，
    // 配合 styles.css 的主题变量保证弹层在深浅色下都是对比正确的配色（不依赖 CM 的 &light/&dark 类）。
    const tipHost = document.createElement('div')
    tipHost.className = 'yh-olap-cm-tooltip-host'
    tipHost.setAttribute('data-yh-theme', props.dark ? 'dark' : 'light')
    document.body.appendChild(tipHost)
    tipHostRef.current = tipHost
    const startDoc = (cached && cached.state.doc.toString() === (t0 ? t0.sql : '')) ? cached.state : EditorState.create({ doc: t0 ? t0.sql : '', extensions: buildExtensions(engine, props.dark, tipHost) })
    const view = new EditorView({ state: startDoc, parent: host })
    viewRef.current = view
    prevRef.current = { sid: p.sid, tabId: t0 ? t0.id : 0 }
    if (cached) { try { view.scrollDOM.scrollTop = cached.top || 0; view.scrollDOM.scrollLeft = cached.left || 0 } catch (e) {} }
    if (p.onApi) p.onApi({
      openSearch: function () { openSearchPanel(view) },
      format: function () { formatKeyRun(view) },
      focus: function () { view.focus() },
      getView: function () { return view },
      getSelection: function () {
        try {
          const sel = view.state.selection.main
          return { text: sel.empty ? '' : view.state.sliceDoc(sel.from, sel.to), from: sel.from, to: sel.to, empty: sel.empty }
        } catch (e) { return null }
      },
    })
    let ro = null
    try { ro = new ResizeObserver(function () { view.requestMeasure() }); ro.observe(host) } catch (e) {}
    return function () {
      if (bumpTimer.current) { clearTimeout(bumpTimer.current); bumpTimer.current = null }
      if (ro) { try { ro.disconnect() } catch (e) {} }
      const cur = currentTab()
      if (cur) stateCache.set(cacheKey(propsRef.current.sid, cur.id), { state: view.state, top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft })
      if (propsRef.current.onApi) propsRef.current.onApi(null)
      try { view.destroy() } catch (e) {}
      if (tipHostRef.current) { try { tipHostRef.current.remove() } catch (e) {} tipHostRef.current = null }
      viewRef.current = null
    }
  }, [])

  // 切标签：保存旧 tab 状态 → 恢复缓存/新建
  useEffect(function () {
    const view = viewRef.current
    if (!view) return
    const prev = prevRef.current
    if (prev.tabId !== tabId || prev.sid !== props.sid) {
      stateCache.set(cacheKey(prev.sid, prev.tabId), { state: view.state, top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft })
    }
    prevRef.current = { sid: props.sid, tabId: tabId }
    const cached = stateCache.get(cacheKey(props.sid, tabId))
    if (cached && cached.state.doc.toString() === sql) {
      view.setState(cached.state)
      try { view.scrollDOM.scrollTop = cached.top || 0; view.scrollDOM.scrollLeft = cached.left || 0 } catch (e) {}
    } else {
      view.setState(EditorState.create({ doc: sql, extensions: buildExtensions(engine, props.dark, tipHostRef.current) }))
    }
    try { view.focus() } catch (e) {}
  }, [props.sid, tabId])

  // 外部写入（模型 / 历史 / 收藏）同步进 doc
  useEffect(function () {
    const view = viewRef.current
    if (!view) return
    const cur = view.state.doc.toString()
    if (cur === sql) return
    try {
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: sql },
        selection: { anchor: Math.min(view.state.selection.main.head, sql.length) },
      })
    } catch (e) {}
  }, [sql])

  // 引擎切换：热替换 dialect
  useEffect(function () {
    const view = viewRef.current
    if (!view) return
    view.dispatch({ effects: comps.dialect.reconfigure(sqlLang(engine)) })
  }, [engine])

  // 主题切换
  useEffect(function () {
    const view = viewRef.current
    if (!view) return
    if (tipHostRef.current) tipHostRef.current.setAttribute('data-yh-theme', props.dark ? 'dark' : 'light')
    view.dispatch({ effects: comps.theme.reconfigure(EditorView.theme({}, { dark: !!props.dark })) })
  }, [props.dark])

  return h('div', { className: 'yh-olap-cm-wrap' },
    h('div', { className: 'yh-olap-cm-host', ref: hostRef }))
}

function formatKeyRun(view) {
  const src = view.state.doc.toString()
  const out = formatSql(src)
  if (out === src) return
  view.dispatch({ changes: { from: 0, to: src.length, insert: out } })
}

