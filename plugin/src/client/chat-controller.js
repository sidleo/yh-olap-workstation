// 助手对话控制器：SSE 流、工具行、动作 ack、停止/清空。展示层见 chat.js。
import { useCallback, useEffect, useRef, useState } from 'react'
import { callHost, chatUrl, chatAckUrl, chatStopUrl } from './rpc.js'

function updateById(list, id, patch) {
  return list.map(function (m) { return m.id === id ? Object.assign({}, m, patch) : m })
}

/** 把宿主/Provider 的原始英文错误映射成用户能行动的中文提示（保留 request_id 便于排查）。 */
export function humanizeChatError(raw) {
  const s = String(raw || '').trim()
  if (!s) return '助手调用失败，请重试'
  const rid = (s.match(/request_id[:：]?\s*([\w-]+)/i) || [])[1]
  const tail = rid ? '（request_id ' + rid + '）' : ''
  if (/insufficient\s*balance|余额不足|quota|额度/i.test(s)) return '模型额度不足：请到 DeepSeek Harness 设置里检查模型账号/余额，或切换模型后再试' + tail
  if (/no api key|api key|unauthorized|401|invalid api key/i.test(s)) return '模型未配置或 API Key 失效：请在 DeepSeek Harness 设置里检查默认模型与密钥' + tail
  if (/econn|fetch failed|networkerror|failed to fetch|timeout|etimedout/i.test(s)) return '模型服务网络异常：检查网络/代理后重试' + tail
  return s
}

async function readSse(res, onEvent, signal) {
  if (!res.body || typeof res.body.getReader !== 'function') throw new Error('当前环境不支持流式响应')
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  try {
    for (;;) {
      if (signal && signal.aborted) break
      const step = await reader.read()
      if (step.done) break
      buf += dec.decode(step.value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const data = frame.split('\n').filter(function (l) { return l.indexOf('data:') === 0 }).map(function (l) { return l.slice(5).trim() }).join('\n')
        if (!data) continue
        let ev = null
        try { ev = JSON.parse(data) } catch (e) { continue }
        onEvent(ev)
      }
    }
  } finally {
    try { reader.releaseLock() } catch (e) { /* ignore */ }
  }
}

// ack / chat / stop 三个 fetch 都走同源相对路径并默认带凭据：
// 0.3.0 web 模式缺 dsh-auth cookie 会 401，桌面由 dsh-app:// 协议代理注入认证。
async function postAck(id, ok, data, error) {
  try {
    await fetch(chatAckUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-yh-olap-rpc': '1' },
      body: JSON.stringify({ id: id, ok: ok, data: data || {}, error: error || '' }),
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch (e) { /* host 会超时，工具结果里会体现 */ }
}

export function useChatController(opts) {
  const { st, sid, tabId, getState, applyAction, bump } = opts
  const [messages, setMessages] = useState([])
  const [model, setModel] = useState(null)
  const [modelStatus, setModelStatus] = useState({ ok: null, error: null })
  const [providers, setProviders] = useState([])
  const [modelOptions, setModelOptions] = useState([])
  const [modelSelection, setModelSelection] = useState(null)
  const [modelDefault, setModelDefault] = useState(null)
  const [modelsError, setModelsError] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [quote, setQuote] = useState(null)
  const [error, setError] = useState('')
  const abortRef = useRef(null)
  const mountedRef = useRef(true)
  const pendingRef = useRef('')
  const flushTimer = useRef(null)
  const activeBotRef = useRef('')
  const lastSendRef = useRef('')

  const flushText = useCallback(function () {
    if (flushTimer.current) { clearTimeout(flushTimer.current); flushTimer.current = null }
    const text = pendingRef.current
    pendingRef.current = ''
    const id = activeBotRef.current
    if (!text || !id) return
    setMessages(function (prev) { return prev.map(function (m) { return m.id === id ? Object.assign({}, m, { text: (m.text || '') + text }) : m }) })
  }, [])

  const scheduleFlush = useCallback(function () {
    if (flushTimer.current) return
    flushTimer.current = setTimeout(flushText, 50)
  }, [flushText])

  const bootstrap = useCallback(async function () {
    const r = await callHost('chat.bootstrap', { workbenchId: sid, tabId: tabId })
    if (!mountedRef.current) return
    if (r && r.ok) {
      setMessages(Array.isArray(r.messages) ? r.messages : [])
      setModel(r.model || null)
      setModelStatus({ ok: r.modelOk === undefined ? null : r.modelOk, error: r.modelError ? humanizeChatError(r.modelError) : null })
    } else {
      setError((r && r.error) || '无法读取对话')
    }
  }, [sid, tabId])

  const loadModels = useCallback(async function (force) {
    const r = await callHost('chat.models', { workbenchId: sid, refresh: !!force })
    if (!mountedRef.current) return
    if (r && r.ok) {
      setProviders(Array.isArray(r.providers) ? r.providers : [])
      setModelOptions(Array.isArray(r.models) ? r.models : [])
      setModelSelection(r.selected || null)
      setModelDefault(r.defaultModel || null)
      setModelsError('')
      if (r.selected && r.selected.valid && r.selected.label) setModel(r.selected.label)
      else if (r.selected && !r.selected.valid) {
        // 保存的模型已不可用：芯片显示默认模型，Host 侧也会自动回退。
        setModelSelection(null)
        setModel(r.defaultModel && r.defaultModel.label ? r.defaultModel.label : null)
      } else if (r.defaultModel && r.defaultModel.label) setModel(r.defaultModel.label)
    } else {
      setModelsError((r && r.error) || '模型列表加载失败')
    }
  }, [sid])

  const selectModel = useCallback(async function (provider, model) {
    if (streaming) return
    const r = await callHost('chat.selectModel', { workbenchId: sid, provider: provider, model: model })
    if (!mountedRef.current) return
    if (r && r.ok && r.model) {
      setModel(r.model.label || r.model.model)
      setModelSelection({ provider: r.model.provider, model: r.model.model, label: r.model.label, valid: true })
      setModelStatus({ ok: null, error: null })
      setError('')
    } else {
      setError((r && r.error) || '切换模型失败')
    }
  }, [sid, streaming])

  const resetModel = useCallback(async function () {
    if (streaming) return
    const r = await callHost('chat.resetModel', { workbenchId: sid })
    if (!mountedRef.current) return
    if (r && r.ok) {
      setModelSelection(null)
      setModel(r.model && r.model.label ? r.model.label : null)
      setModelStatus({ ok: null, error: null })
      setError('')
    } else {
      setError((r && r.error) || '恢复默认模型失败')
    }
  }, [sid, streaming])

  useEffect(function () {
    mountedRef.current = true
    bootstrap()
    loadModels()
    return function () {
      mountedRef.current = false
      if (abortRef.current) { try { abortRef.current.abort() } catch (e) { /* ignore */ } abortRef.current = null }
      if (flushTimer.current) clearTimeout(flushTimer.current)
    }
  }, [bootstrap])

  const send = useCallback(async function (rawText) {
    const text = String(rawText || '').trim()
    if (!text || streaming) return
    lastSendRef.current = text
    if (!model) { setError('当前没有可用模型：请先在 DeepSeek Harness 中配置默认模型。'); return }
    const q = quote
    const message = q
      ? ('关于' + (q.label || '选中的 SQL') + (q.text ? '「' + q.text + '」' : '') + '：' + text)
      : text
    const uid = 'u-' + Date.now()
    const bid = 'a-' + Date.now()
    activeBotRef.current = bid
    pendingRef.current = ''
    setError('')
    setQuote(null)
    setMessages(function (prev) { return prev.concat([
      { id: uid, role: 'user', text: message, at: new Date().toISOString() },
      { id: bid, role: 'assistant', text: '', tools: [], streaming: true, at: new Date().toISOString() },
    ]) })
    setStreaming(true)
    const ac = new AbortController()
    abortRef.current = ac
    const handleEvent = async function (ev) {
      if (!ev || typeof ev.type !== 'string') return
      if (ev.type === 'text') {
        pendingRef.current += ev.text || ''
        scheduleFlush()
      } else if (ev.type === 'tool') {
        flushText()
        setMessages(function (prev) {
          return prev.map(function (m) {
            if (m.id !== bid) return m
            const tools = (m.tools || []).slice()
            const i = tools.findIndex(function (t) { return t.id === ev.id })
            const row = { id: ev.id, name: ev.name, label: ev.label || ev.name, ok: ev.ok, summary: ev.summary || '', ms: ev.ms }
            if (i >= 0) tools[i] = Object.assign({}, tools[i], row)
            else tools.push(row)
            return Object.assign({}, m, { tools: tools })
          })
        })
      } else if (ev.type === 'action') {
        // 客户端应用动作后 ack；host 的 write_sql 会等这个 ack。
        let out = { ok: false, error: 'applyAction 未就绪' }
        try { out = await applyAction(ev.action) } catch (err) { out = { ok: false, error: String((err && err.message) || err) } }
        await postAck(ev.id, !!(out && out.ok), out && out.data, out && out.error)
      } else if (ev.type === 'start') {
        if (ev.model) setModel(ev.model)
        if (ev.provider && ev.modelId) setModelSelection({ provider: ev.provider, model: ev.modelId, label: ev.model, valid: true })
        setModelStatus({ ok: null, error: null })
      } else if (ev.type === 'error') {
        const msg = humanizeChatError(ev.error || '助手调用失败')
        setError(msg)
        setModelStatus({ ok: false, error: msg })
        setMessages(function (prev) { return prev.map(function (m) { return m.id === bid && !m.text ? Object.assign({}, m, { text: msg, isError: true }) : m }) })
      } else if (ev.type === 'done') {
        flushText()
        setMessages(function (prev) {
          return prev.map(function (m) {
            if (m.id !== bid) return m
            const final = ev.message
            if (final) {
              if (final.isError) setError('')
              return Object.assign({}, m, { text: (final.isError ? humanizeChatError(final.text) : final.text) || m.text, tools: final.tools && final.tools.length ? final.tools : (m.tools || []), streaming: false, interrupted: !!final.interrupted, isError: !!final.isError })
            }
            return Object.assign({}, m, { streaming: false, interrupted: !!ev.interrupted })
          })
        })
      }
    }
    try {
      const res = await fetch(chatUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yh-olap-rpc': '1' },
        body: JSON.stringify({ workbenchId: sid, tabId: tabId, message: message, state: getState ? getState() : {} }),
        credentials: 'same-origin',
        cache: 'no-store',
        signal: ac.signal,
      })
      if (!res.ok) {
        let msg = '请求失败（HTTP ' + res.status + '）'
        try { const j = await res.json(); if (j && j.error) msg = j.error } catch (e) { /* ignore */ }
        throw new Error(msg)
      }
      await readSse(res, handleEvent, ac.signal)
    } catch (err) {
      if (ac.signal.aborted) {
        flushText()
        setMessages(function (prev) { return prev.map(function (m) { return m.id === bid ? Object.assign({}, m, { streaming: false, interrupted: true }) : m }) })
      } else {
        const msg = humanizeChatError((err && err.message) || err)
        setError(msg)
        flushText()
        setMessages(function (prev) { return prev.map(function (m) { return m.id === bid ? Object.assign({}, m, { streaming: false, isError: true, text: m.text || msg }) : m }) })
      }
    } finally {
      if (flushTimer.current) { clearTimeout(flushTimer.current); flushTimer.current = null }
      if (abortRef.current === ac) abortRef.current = null
      if (mountedRef.current) setStreaming(false)
      activeBotRef.current = ''
      void bump
    }
  }, [streaming, model, quote, sid, tabId, getState, applyAction, scheduleFlush, flushText, bump])

  const retry = useCallback(function () {
    const last = lastSendRef.current
    if (last && !streaming) send(last)
  }, [send, streaming])

  const stop = useCallback(async function () {
    const ac = abortRef.current
    if (ac) { try { ac.abort() } catch (e) { /* ignore */ } abortRef.current = null }
    setStreaming(false)
    try {
      await fetch(chatStopUrl(), {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-yh-olap-rpc': '1' },
        body: JSON.stringify({ workbenchId: sid }), credentials: 'same-origin', cache: 'no-store',
      })
    } catch (e) { /* ignore */ }
  }, [sid])

  const clear = useCallback(function () {
    st.dlg = {
      kind: 'confirm', title: '清空对话', message: '清空当前 OLAP 标签的助手对话记录？其他标签不受影响，此操作不可恢复。', okLabel: '清空',
      onOk: function () {
        // 正在生成时先中断，避免「清空后又被流式回复追加」。不额外发 stop，RPC 清空后断开即可。
        const ac = abortRef.current
        if (ac) { try { ac.abort() } catch (e) { /* ignore */ } abortRef.current = null }
        setStreaming(false)
        callHost('chat.clear', { workbenchId: sid, tabId: tabId }).then(function (r) {
          if (r && r.ok) { setMessages([]); setError(''); if (bump) bump() }
        })
        return true
      },
    }
    if (bump) bump()
  }, [st, sid, tabId, bump])

  const setQuoteFromTab = useCallback(function (tab, selection) {
    if (!tab) return
    const sel = selection && selection.text ? String(selection.text) : ''
    const text = (sel || String(tab.sql || '')).trim().slice(0, 4000)
    setQuote({ tabId: tab.id, label: '#' + tab.id + ' ' + (tab.name || ''), text: text })
  }, [])

  const clearQuote = useCallback(function () { setQuote(null) }, [])

  return {
    messages, model, modelStatus, streaming, quote, error,
    providers, modelOptions, modelSelection, modelDefault, modelsError,
    loadModels, selectModel, resetModel,
    send, stop, retry, clear, setQuote: setQuoteFromTab, clearQuote,
  }
}
