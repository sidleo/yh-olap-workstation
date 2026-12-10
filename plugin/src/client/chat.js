// 工作台右侧助手对话（展示层）。状态/SSE 在 chat-controller.js。
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { h } from './util.js'
import { copyToClipboard } from './util.js'

function icon(paths, size) {
  const s = size || 14
  return h('svg', { width: s, height: s, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    paths.map(function (p, i) { return h('path', Object.assign({ key: i, stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round' }, p)) }))
}
const IconSend = function () { return icon([{ d: 'M14 8L2.5 3l3 5-3 5z', fill: 'currentColor', stroke: 'none' }]) }
const IconStop = function () { return icon([{ d: 'M4.5 4.5h7v7h-7z', fill: 'currentColor', stroke: 'none' }]) }
const IconClose = function () { return icon([{ d: 'M4 4l8 8M12 4l-8 8' }]) }
const IconTrash = function () { return icon([{ d: 'M3 4.5h10M6 4.5V3h4v1.5M5 4.5l.5 9h5l.5-9' }]) }
const IconCheck = function () { return icon([{ d: 'M3.5 8.5l3 3 6-7' }]) }
const IconAlert = function () { return icon([{ d: 'M8 2.5l6 11H2z' }, { d: 'M8 6.5v3M8 11.5h.01' }]) }
const IconCopy = function () { return icon([{ d: 'M5.5 5.5h7v8h-7z' }, { d: 'M3.5 10.5v-8h7' }]) }
const IconCaret = function () { return icon([{ d: 'M4.5 6.5L8 10l3.5-3.5' }], 12) }

function InlineCode(props) {
  return h('code', { className: 'yh-olap-chat-inline-code' }, props.text)
}

/** 极简 Markdown：只处理 ``` 围栏代码块与行内 `code`，其余按纯文本保留换行。 */
function inlineNodes(text, keyBase) {
  const out = []
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let last = 0
  let m
  let i = 0
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(h('span', { key: keyBase + '-' + (i++) }, text.slice(last, m.index)))
    const tok = m[0]
    if (tok.charAt(0) === '`') out.push(h(InlineCode, { key: keyBase + '-' + (i++), text: tok.slice(1, -1) }))
    else out.push(h('strong', { key: keyBase + '-' + (i++) }, tok.slice(2, -2)))
    last = m.index + tok.length
  }
  if (last < text.length) out.push(h('span', { key: keyBase + '-' + (i++) }, text.slice(last)))
  return out
}

/** 轻量 Markdown：围栏代码、行内 code/加粗、标题、无序列表；其余按段落保留换行。 */
function TextBlocks(props) {
  const text = String(props.text || '')
  const lines = text.split('\n')
  const out = []
  let para = []
  let list = null
  let key = 0
  const itemKey = function (base) { return base + (key++) }
  const flushPara = function () {
    if (!para.length) return
    out.push(h('p', { key: itemKey('p'), className: 'yh-olap-chat-p' }, inlineNodes(para.join('\n'), 'p' + key)))
    para = []
  }
  const flushList = function () {
    if (!list) return
    const base = 'ul' + key
    out.push(h('ul', { key: itemKey('ul'), className: 'yh-olap-chat-list' }, list.map(function (item, idx) {
      return h('li', { key: idx }, inlineNodes(item, base + '-' + idx))
    })))
    list = null
  }
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line)
    if (heading) {
      flushPara(); flushList()
      out.push(h('div', { key: itemKey('h'), className: 'yh-olap-chat-h' + heading[1].length }, inlineNodes(heading[2], 'h' + key)))
    } else if (bullet) {
      flushPara()
      if (!list) list = []
      list.push(bullet[1])
    } else if (!line.trim()) {
      flushPara(); flushList()
    } else {
      flushList()
      para.push(line)
    }
  }
  flushPara(); flushList()
  if (!out.length) out.push(h('p', { key: 0, className: 'yh-olap-chat-p' }, text))
  return h('div', { className: 'yh-olap-chat-text' }, out)
}

function MarkdownLite(props) {
  const text = String(props.text || '')
  const parts = []
  const re = /```([A-Za-z0-9_+-]*)\n?([\s\S]*?)```/g
  let last = 0
  let m
  let key = 0
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push({ type: 'text', text: text.slice(last, m.index), key: key++ })
    parts.push({ type: 'code', lang: (m[1] || '').toLowerCase(), text: m[2].replace(/\n$/, ''), key: key++ })
    last = m.index + m[0].length
  }
  if (last < text.length) parts.push({ type: 'text', text: text.slice(last), key: key++ })
  if (!parts.length) parts.push({ type: 'text', text: text, key: 0 })
  return h('div', { className: 'yh-olap-chat-text' }, parts.map(function (p) {
    if (p.type === 'code') {
      return h('div', { className: 'yh-olap-chat-code', key: p.key },
        h('div', { className: 'yh-olap-chat-code-head' },
          h('span', null, p.lang || 'sql'),
          h('button', {
            type: 'button', className: 'yh-olap-chat-code-copy', title: '复制代码', 'aria-label': '复制代码',
            onClick: function () { if (copyToClipboard(p.text)) { /* toast 由交互层负责 */ } },
          }, h(IconCopy, { size: 12 }), '复制')),
        h('pre', null, h('code', null, p.text)))
    }
    return h(TextBlocks, { key: p.key, text: p.text })
  }))
}

function ToolRow(props) {
  const t = props.tool
  const running = t.ok === undefined
  const [open, setOpen] = useState(false)
  const detail = t.summary || ''
  return h('div', { className: 'yh-olap-chat-tool' + (t.ok === false ? ' is-error' : '') + (running ? ' is-running' : '') },
    h('button', {
      type: 'button', className: 'yh-olap-chat-tool-head', 'aria-expanded': open,
      onClick: function () { setOpen(!open) },
    },
    h('span', { className: 'yh-olap-chat-tool-caret', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
    h('span', { className: 'yh-olap-chat-tool-ic' }, running ? h('span', { className: 'yh-olap-chat-spin' }) : (t.ok === false ? h(IconAlert, { size: 12 }) : h(IconCheck, { size: 12 }))),
    h('span', { className: 'yh-olap-chat-tool-name' }, t.label || t.name),
    h('span', { className: 'yh-olap-chat-tool-sum' }, running ? '进行中…' : (t.ok === false ? '失败' : '完成')),
    t.ms ? h('span', { className: 'yh-olap-chat-tool-ms' }, (t.ms / 1000).toFixed(1) + 's') : null),
    open && detail ? h('div', { className: 'yh-olap-chat-tool-detail' }, detail) : null)
}

function Message(props) {
  const m = props.message
  if (m.role === 'user') {
    return h('div', { className: 'yh-olap-chat-msg is-user' }, h('div', { className: 'yh-olap-chat-bubble' }, m.text))
  }
  const tools = m.tools || []
  const empty = !m.text && !tools.length
  return h('div', { className: 'yh-olap-chat-msg is-bot' + (m.isError ? ' is-error' : '') },
    tools.length ? h('div', { className: 'yh-olap-chat-tools' }, tools.map(function (t) { return h(ToolRow, { key: t.id, tool: t }) })) : null,
    m.text ? h(MarkdownLite, { text: m.text }) : (empty && m.streaming ? h('div', { className: 'yh-olap-chat-typing' }, '正在思考…') : null),
    m.streaming && m.text ? h('span', { className: 'yh-olap-chat-cursor', 'aria-hidden': 'true' }) : null,
    m.interrupted ? h('div', { className: 'yh-olap-chat-note' }, '已中断') : null)
}

const SUGGESTIONS = [
  '把当前 SQL 改成 CTE 写法',
  '解释一下这段 SQL 在做什么',
  '看下当前库有哪些表',
  '按大区写一条销售额汇总示例',
]

function Composer(props) {
  const { disabled, streaming, onSend, onStop, placeholder, quote, onClearQuote, chat } = props
  const [text, setText] = useState('')
  const taRef = useRef(null)
  useEffect(function () {
    const el = taRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 148) + 'px'
  }, [text])
  const send = function () {
    const v = text.trim()
    if (!v || disabled || streaming) return
    setText('')
    onSend(v)
  }
  return h('form', {
    className: 'yh-olap-chat-composer' + (quote ? ' has-quote' : ''),
    onSubmit: function (e) { e.preventDefault(); send() },
  },
    quote ? h('div', { className: 'yh-olap-chat-context' },
      h('span', { className: 'yh-olap-chat-context-tag' }, quote.label || '引用的 SQL'),
      h('span', { className: 'yh-olap-chat-context-text' }, quote.text ? quote.text.replace(/\s+/g, ' ').slice(0, 80) : '当前标签内容'),
      h('button', { type: 'button', className: 'yh-olap-chat-context-x', 'aria-label': '取消引用', onClick: onClearQuote }, h(IconClose, { size: 11 }))) : null,
    h('textarea', {
      ref: taRef,
      rows: 1,
      value: text,
      disabled: disabled,
      className: 'yh-olap-chat-input',
      placeholder: placeholder,
      'aria-label': '给助手发消息',
      onChange: function (e) { setText(e.target.value) },
      onKeyDown: function (e) {
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() }
      },
    }),
    h('div', { className: 'yh-olap-chat-composer-foot' },
      h('span', { className: 'yh-olap-chat-readonly' }, '只读'),
      h('span', { className: 'yh-olap-chat-hint' }, streaming ? '生成中，可随时停止' : ''),
      h(ModelPicker, { chat: chat }),
      streaming
        ? h('button', { type: 'button', className: 'yh-olap-chat-send is-stop', onClick: onStop, 'aria-label': '停止', title: '停止' }, h(IconStop, { size: 13 }))
        : h('button', { type: 'submit', className: 'yh-olap-chat-send', disabled: disabled || !text.trim(), 'aria-label': '发送', title: '发送' }, h(IconSend, { size: 13 }))))
}

function ModelPicker(props) {
  const chat = props.chat
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState(null)
  const rootRef = useRef(null)
  useEffect(function () {
    if (!open) return
    const onDown = function (e) {
      if (rootRef.current && rootRef.current.contains(e.target)) return
      const menu = document.querySelector('.yh-olap-modelmenu')
      if (menu && menu.contains(e.target)) return
      setOpen(false)
    }
    const onKey = function (e) { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return function () { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
  }, [open])
  const toggle = function () {
    if (!open && rootRef.current) {
      const r = rootRef.current.getBoundingClientRect()
      const width = Math.min(330, Math.max(240, window.innerWidth - 16))
      const left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8))
      // composer 在窗口底部：下方空间不足时向上弹，并限制菜单高度，避免溢出屏幕。
      const spaceBelow = window.innerHeight - r.bottom
      const spaceAbove = r.top
      const openUp = spaceBelow < 300 && spaceAbove > 180
      const maxHeight = Math.max(160, Math.min(440, (openUp ? spaceAbove : spaceBelow) - 16))
      setPos({
        left: left,
        width: width,
        maxHeight: maxHeight,
        top: openUp ? undefined : r.bottom + 6,
        bottom: openUp ? window.innerHeight - r.top + 6 : undefined,
      })
    }
    setOpen(!open)
  }
  const groups = []
  const seen = {}
  ;(chat.modelOptions || []).forEach(function (m) {
    const key = m.provider
    if (!seen[key]) { seen[key] = { provider: key, name: m.providerName || key, models: [] }; groups.push(seen[key]) }
    seen[key].models.push(m)
  })
  const selected = chat.modelSelection
  const isSel = function (m) { return !!selected && String(selected.provider) === String(m.provider) && String(selected.model) === String(m.model) }
  const pick = function (m) { setOpen(false); if (chat.selectModel) chat.selectModel(m.provider, m.model) }
  const down = chat.modelStatus && chat.modelStatus.ok === false
  const menu = open ? createPortal(h('div', { className: 'yh-olap-portal' },
    h('div', { className: 'yh-olap-modelmenu', role: 'menu', style: { left: pos.left, top: pos.top, bottom: pos.bottom, width: pos.width, maxHeight: pos.maxHeight, overflowY: 'auto' }, 'data-window-drag-recall': '' },
      h('div', { className: 'yh-olap-modelmenu-hd' },
        h('strong', null, '工作台模型'),
        h('small', null, '只影响工作台助手，不改 DSH 默认模型')),
      chat.modelDefault ? h('button', {
        type: 'button', role: 'menuitemradio', 'aria-checked': !selected,
        className: 'yh-olap-modelitem is-default' + (!selected ? ' on' : ''),
        onClick: function () { setOpen(false); if (chat.resetModel) chat.resetModel() },
      },
      h('span', { className: 'yh-olap-modelitem-main' },
        h('span', { className: 'yh-olap-modelitem-name' }, '跟随 DSH 默认'),
        h('span', { className: 'yh-olap-modelitem-id' }, chat.modelDefault.label || (chat.modelDefault.provider + '/' + chat.modelDefault.model))),
      !selected ? h(IconCheck, { size: 13 }) : null) : null,
      groups.length ? groups.map(function (g) {
        return h('div', { key: g.provider, className: 'yh-olap-modelgroup' },
          h('div', { className: 'yh-olap-modelgroup-hd' }, g.name),
          g.models.map(function (m) {
            return h('button', {
              type: 'button', key: m.provider + '/' + m.model, role: 'menuitemradio',
              'aria-checked': isSel(m), title: m.description || (m.provider + '/' + m.model),
              className: 'yh-olap-modelitem' + (isSel(m) ? ' on' : ''),
              onClick: function () { pick(m) },
            },
            h('span', { className: 'yh-olap-modelitem-main' },
              h('span', { className: 'yh-olap-modelitem-name' }, m.name || m.model),
              h('span', { className: 'yh-olap-modelitem-id' }, m.model + (m.description ? ' · ' + m.description : ''))),
            isSel(m) ? h(IconCheck, { size: 13 }) : null)
          }))
      }) : h('div', { className: 'yh-olap-modelmenu-empty' },
        h('span', null, chat.modelsError ? chat.modelsError : '正在读取模型列表…'),
        h('button', { type: 'button', className: 'yh-olap-mini', onClick: function () { if (chat.loadModels) chat.loadModels(true) } }, '重试')),
      h('div', { className: 'yh-olap-modelmenu-ft' }, '模型由 DeepSeek Harness 的 Provider 配置提供；不可用时自动回退默认模型。'))), document.body) : null
  return h('div', { className: 'yh-olap-chat-modelwrap', ref: rootRef },
    h('button', {
      type: 'button',
      className: 'yh-olap-chat-model-btn' + (down ? ' is-down' : ''),
      title: '选择工作台助手模型',
      'aria-label': '选择模型',
      disabled: chat.streaming,
      onClick: toggle,
    }, h('span', { className: 'txt' }, chat.model || '选择模型'), h(IconCaret, null)),
    menu)
}

export function ChatDock(props) {
  const { chat, onClose, context } = props
  const scrollRef = useRef(null)
  const stickRef = useRef(true)
  const messages = chat.messages || []
  const last = messages[messages.length - 1]
  const lastText = last ? (last.text || '') : ''
  const lastTools = last && last.tools ? last.tools.length : 0

  const scrollToBottom = function (smooth) {
    const el = scrollRef.current
    if (!el) return
    try { el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' }) } catch (e) { el.scrollTop = el.scrollHeight }
  }
  useEffect(function () { scrollToBottom(false) }, [])
  useEffect(function () {
    if (stickRef.current) scrollToBottom(true)
  }, [messages.length, lastText, lastTools, chat.streaming])
  const onScroll = function () {
    const el = scrollRef.current
    if (!el) return
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120
  }

  const modelOk = chat.modelStatus && chat.modelStatus.ok === false
  const noModel = !chat.model
  const placeholder = noModel ? '配置模型后可用' : (modelOk ? '模型调用失败，可重试' : '问点什么，或让我改 SQL…')

  return h('aside', { className: 'yh-olap-chat', 'aria-label': '工作台助手' },
    h('header', { className: 'yh-olap-chat-head' },
      h('div', { className: 'yh-olap-chat-title' }, h('span', { className: 'yh-olap-chat-dot' + (chat.streaming ? ' is-live' : '') }), '助手',
        h('span', { className: 'yh-olap-chat-session' }, 'DSH 会话')),
      h('span', { style: { flex: 1 } }),
      messages.length ? h('button', { type: 'button', className: 'yh-olap-chat-icon', title: '清空对话', 'aria-label': '清空对话', onClick: chat.clear }, h(IconTrash, { size: 14 })) : null,
      h('button', { type: 'button', className: 'yh-olap-chat-icon', title: '收起助手', 'aria-label': '收起助手', onClick: onClose }, h(IconClose, { size: 14 }))),
    h('div', { className: 'yh-olap-chat-scroll', ref: scrollRef, onScroll: onScroll, 'aria-live': 'polite' },
      messages.length === 0
        ? h('div', { className: 'yh-olap-chat-intro' },
          h('h3', null, '说一句，', h('br'), 'SQL 就写好。'),
          h('p', null, '改 SQL、查表结构、跑只读查询都可以直接说。助手只执行只读语句，写操作会提醒你手动运行。'),
          h('div', { className: 'yh-olap-chat-suggest' }, SUGGESTIONS.map(function (s) {
            return h('button', { type: 'button', key: s, onClick: function () { chat.send(s) }, disabled: noModel }, s)
          })))
        : messages.map(function (m) { return h(Message, { key: m.id, message: m }) }),
      noModel ? h('div', { className: 'yh-olap-chat-alert' },
        h('strong', null, '还没有可用模型'),
        h('p', null, '在 DeepSeek Harness 里配置默认模型后，工作台助手即可使用；SQL 编辑与执行不受影响。')) : null,
      chat.error ? h('div', { className: 'yh-olap-chat-alert is-error' },
        h(IconAlert, { size: 13 }),
        h('span', null, chat.error),
        chat.retry ? h('button', { type: 'button', className: 'yh-olap-chat-retry', onClick: function () { chat.retry() } }, '重试') : null) : null),
    h(Composer, {
      disabled: noModel,
      streaming: chat.streaming,
      onSend: chat.send,
      onStop: chat.stop,
      placeholder: placeholder,
      quote: chat.quote,
      onClearQuote: chat.clearQuote,
      chat: chat,
    }),
    h('div', { className: 'yh-olap-chat-contextbar' },
      h('span', { className: 'yh-olap-chat-context-meta' }, context || '当前工作区'),
      h('span', { className: 'yh-olap-chat-context-enter' }, 'Enter 发送 · Shift+Enter 换行')))
}
