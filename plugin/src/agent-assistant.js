// DSH Agent 运行时（实验）：每 OLAP 标签一个隐藏 DSH Agent/Session。
//
// 设计：
// - 会话用 `meta:{origin:'subagent'}`、不挂 workspace、不设 cwd，因此不出现在 DSH 会话列表；
//   受 DSH 持久化限制仍会落盘（用户已确认可接受）。
// - 每标签一个 session；session id 记录在 default/settings.json 的 agents 映射中，重启可 resume。
// - Agent 工具收窄为工作台 4 个工具（复用 assistant-tools 的只读/动作桥），
//   系统提示词追加工作台提示；模型：创建/恢复时用 agentOptions 定初始 route，
//   之后每轮用 agent.model.select() 更新（0.3.0 在 step 准备时固定 provider/model，
//   agent/request 中途改动会被拒绝，不能再靠它覆盖模型）。
// - 历史直接取 DSH session 的 deriveMessages（每标签独立、跨重启保留）。
import { randomUUID } from 'node:crypto'

import { TOOL_DEFS, createToolExecutor } from './assistant-tools.js'
import {
  MAX_TOKENS, buildSystemPrompt, buildStateBlock, resolveSelectedRoute, toolLabel,
} from './assistant.js'

const AGENT_PROMPT_SECTION = 'yh-olap-workbench'
const STATE_MARKER = '\n\n'
const MAX_HISTORY = 200
const WORKBENCH_TOOL_NAMES = new Set(TOOL_DEFS.map(function (d) { return d.name }))

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  return content.filter(function (b) { return b && b.type === 'text' && typeof b.text === 'string' }).map(function (b) { return b.text }).join('')
}

/** 从 DSH session 的派生消息里恢复 UI 历史（去掉注入的状态块前缀）。 */
function toHistoryMessages(messages) {
  const out = []
  for (const m of Array.isArray(messages) ? messages.slice(-MAX_HISTORY) : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue
    let text = textOfContent(m.content)
    // DSH 的 runtime context（工作目录/沙箱/时间等必需上下文）是 user 消息，会落进 session；
    // 它不是用户说的话，恢复 UI 历史时跳过：
    // - 0.3.0 用 source.kind='runtime-context'（文本是 <system-reminder>…current session…）；
    // - 旧文本前缀判断保留作兜底。
    if (m.role === 'user' && m.source && m.source.kind === 'runtime-context') continue
    if (m.role === 'user' && /^(?:Current runtime context\.|当前运行时上下文)/.test(text)) continue
    if (m.role === 'user' && text.indexOf('[当前工作台]') === 0) {
      const cut = text.indexOf(STATE_MARKER)
      if (cut >= 0) text = text.slice(cut + STATE_MARKER.length)
    }
    text = String(text || '').trim()
    if (!text) continue
    out.push({ id: String(m.id || randomUUID()), role: m.role, text: text })
  }
  return out
}

function toolOutputSchema() {
  return { type: 'object', additionalProperties: true }
}

function cloneState(raw) {
  try { return JSON.parse(JSON.stringify(raw && typeof raw === 'object' ? raw : { tabs: [], activeTab: 0 })) } catch (e) { return { tabs: [], activeTab: 0 } }
}

// DSH 0.4 的 CUA 会把 cua_run_code 注册进 Agent 自身作用域，tools.restrict 只能收窄继承工具。
// 为工作台 Agent 选一个只暴露工作台工具的根，避免模型看到/调用 CUA 入口。
function createWorkbenchToolRoot() {
  const sources = new Set()
  return {
    register: function () { throw new Error('工作台工具根不接受直接注册') },
    include: function (source) {
      sources.add(source)
      return function () { sources.delete(source) }
    },
    get: function (name, scope) {
      if (!WORKBENCH_TOOL_NAMES.has(name)) return undefined
      let found = undefined
      for (const source of sources) {
        const tool = source.get(name, scope)
        if (!tool) continue
        if (found) throw new Error('工作台工具根中工具 "' + name + '" 有多个定义')
        found = tool
      }
      return found
    },
    getAll: function (scope) {
      const tools = []
      for (const source of sources) {
        for (const tool of source.getAll(scope)) {
          if (tool && WORKBENCH_TOOL_NAMES.has(tool.name)) tools.push(tool)
        }
      }
      return tools
    },
  }
}

/**
 * @param {object} deps
 * @param {object} deps.ctx - host ctx（plugin apply 的 ctx）
 * @param {(wid:string)=>Promise<object>} deps.loadSettings
 * @param {(wid:string, patch:object)=>Promise<object>} deps.saveSettings
 * @param {(res:object,wid:string,action:object,timeoutMs?:number)=>Promise<object>} deps.askClient
 * @param {(payload:object,timeoutSec?:number,signal?:AbortSignal)=>Promise<object>} deps.runSqlFull
 * @param {(kind:string,args:object)=>Promise<object>} deps.runMetadata
 */
export function createAgentAssistant(deps) {
  const ctx = deps.ctx
  const handles = new Map() // sessionId -> { handle, wid, tabId }
  const sessionByTab = new Map() // `${wid}|${tabId}` -> sessionId
  const tabBySession = new Map() // sessionId -> { wid, tabId }
  const pending = new Map() // `${wid}|${tabId}` -> Promise
  const turns = new Map() // sessionId -> turn

  function tabKey(wid, tabId) { return String(wid) + '|' + String(tabId === undefined || tabId === null ? 'active' : tabId) }

  function selectedModel(settings) {
    return settings && settings.model && settings.model.provider && settings.model.model ? settings.model : null
  }

  /**
   * 把工作台当前的模型选择应用到活着的 Agent（DSH 0.3.0 的 Agent Model API）。
   * 模型在 step 准备时固定，唯一正确的切换途径是 agent.model.select()：
   * 它只影响之后开始的 step（下一轮对话生效），等值调用是 no-op。
   * @param {string} wid - 工作台 id
   * @param {object} agent - 活的 DSH Agent（有 agent.model）
   * @param {object} [loaded] - 已读出的 settings，省一次磁盘读
   * @returns {Promise<{provider:string,model:string}|null>} 解析出的 route；无可用模型时 null
   */
  async function syncModel(wid, agent, loaded) {
    let settings = loaded
    if (!settings) {
      try { settings = await deps.loadSettings(wid) } catch (e) { return null }
    }
    let route = null
    try { route = await resolveSelectedRoute(ctx, selectedModel(settings)) } catch (e) { return null }
    if (!route) return null
    try {
      const current = agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
      // effort 省略 = 用适配器默认（与模型选择器的口径一致）。
      if (!current || current.provider !== route.provider || current.model !== route.model) {
        agent.model.select({ provider: route.provider, model: route.model })
      }
    } catch (e) {
      // provider 不可用等：只影响本轮的模型偏好，按 DSH 默认继续，不中断对话。
      console.error('[yh-olap] 工作台模型切换失败:', (e && e.stack) || e)
    }
    return route
  }

  function newSessionId(wid, tabId) {
    return 'olap-wb-' + String(wid).replace(/[^a-zA-Z0-9._-]/g, '') + '-t' + String(tabId) + '-' + randomUUID().slice(0, 8)
  }

  async function exists(sessionId) {
    try {
      const persistence = ctx.get('sessionPersistence')
      if (!persistence || typeof persistence.stat !== 'function') return false
      const snap = await persistence.stat(sessionId)
      return !!snap
    } catch (e) { return false }
  }

  function setupFor() {
    return async function setup(agentCtx, agent) {
      // 工具边界必须完整生效，任何一步失败都让 Agent setup 失败（fail-closed）。
      // 先 deny 继承工具；deny 不能出现 PTC 程序入口 run_code，restrict 会直接抛错。
      const inherited = agentCtx.tools.getAll(agent).map(function (t) { return t && t.name }).filter(Boolean)
      const deny = inherited.filter(function (name) { return name !== 'run_code' })
      if (deny.length) agentCtx.tools.restrict({ deny: deny })
      // 即使之后有全局/MCP/CUA 工具动态挂进来，也禁止执行工作台以外的工具。
      agentCtx.tools.guard(function (execution) {
        return WORKBENCH_TOOL_NAMES.has(execution && execution.name) ? undefined : 'OLAP 工作台只允许工作台工具'
      })
      for (const def of TOOL_DEFS) {
        agentCtx.tools.register({
          name: def.name,
          description: def.description,
          parameters: def.parameters,
          output: {
            schema: toolOutputSchema(),
            render: function (args, value) {
              let text = ''
              try { text = JSON.stringify(value) } catch (e) { text = String(value) }
              return [{ type: 'text', text: String(text).slice(0, 14000) }]
            },
          },
          execute: async function (args, exec) {
            const turn = turns.get(exec.agent && exec.agent.id)
            if (!turn) throw new Error('工作台回合已结束，工具调用被丢弃')
            return runTool(turn, def.name, args, exec)
          },
        })
      }
      agentCtx.tools.setRoot(createWorkbenchToolRoot())
      const visible = agentCtx.tools.getAll(agent).map(function (t) { return t && t.name }).sort()
      const expected = Array.from(WORKBENCH_TOOL_NAMES).sort()
      if (visible.length !== expected.length || visible.some(function (name, i) { return name !== expected[i] })) {
        throw new Error('工作台工具边界未生效：' + (visible.join(', ') || '(无工具)'))
      }
      try {
        // 用 complete 段替换 DSH 全局 coding-agent 提示词，避免模型以为自己有 shell/文件工具。
        agentCtx.systemPrompt.section({ name: AGENT_PROMPT_SECTION, order: 0, complete: true, text: buildSystemPrompt({ hasWiki: false, readOnly: true }) })
        agentCtx.systemPrompt.suppressRuntimeContext()
      } catch (e) { /* ignore */ }
      // 模型选择不在这里做：0.3.0 在 step 准备时就固定 provider/model，agent/request
      // 只允许原样保留三者，改了会拒绝整个 step。切换统一走 syncModel（agent.model.select）。
    }
  }

  async function ensureAgent(wid, tabId, signal) {
    const key = tabKey(wid, tabId)
    const cached = sessionByTab.get(key)
    if (cached && handles.has(cached)) return handles.get(cached).handle
    if (pending.has(key)) return pending.get(key)
    const task = (async function () {
      const settings = await deps.loadSettings(wid)
      const rec = settings && settings.agents && settings.agents[String(tabId)]
      let sessionId = rec && rec.sessionId ? String(rec.sessionId) : ''
      const agents = ctx.get('agents')
      if (!agents) throw new Error('DSH agents 服务未就绪，无法启动工作台助手')
      const options = await agentOptions(settings)
      let handle = null
      if (sessionId && await exists(sessionId)) {
        try {
          handle = await agents.resume({ resumeSessionId: sessionId, agentOptions: options, setup: setupFor() })
        } catch (e) { handle = null; sessionId = '' }
      }
      if (!handle) {
        sessionId = sessionId || newSessionId(wid, tabId)
        handle = await agents.create({ sessionId: sessionId, meta: { origin: 'subagent' }, agentOptions: options, setup: setupFor() })
        // 重新读一次 settings 再合并，避免两个标签并发首聊时后写覆盖前一个映射。
        let latest = settings
        try { latest = await deps.loadSettings(wid) } catch (e) { latest = settings }
        const agentsMap = Object.assign({}, latest.agents || {}, { [String(tabId)]: { sessionId: sessionId, createdAt: Date.now() } })
        try { await deps.saveSettings(wid, { agents: agentsMap }) } catch (e) { /* ignore */ }
      }
      // 恢复的 session 可能记录着别的模型：agentOptions 只定初始 route，
      // 建好后对齐到 settings 当前选择（等值的 select 是 no-op）。
      await syncModel(wid, handle.agent, settings)
      // 隐藏会话不需要自动标题（会额外打一次模型）；首建时写死标题即可抑制自动生成。
      try {
        const titleSvc = ctx.get('sessionTitle')
        if (titleSvc && typeof titleSvc.get === 'function' && !titleSvc.get(handle.agent.session) && typeof titleSvc.rename === 'function') {
          titleSvc.rename(handle.agent.session, 'OLAP 标签 ' + String(tabId))
        }
      } catch (e) { /* ignore */ }
      handles.set(sessionId, { handle: handle, wid: wid, tabId: tabId })
      sessionByTab.set(key, sessionId)
      tabBySession.set(sessionId, { wid: wid, tabId: tabId })
      return handle
    })()
    pending.set(key, task)
    try { return await task } finally { pending.delete(key) }
  }

  async function agentOptions(settings) {
    // 保存的模型可能已失效：创建/恢复前先经过 resolveSelectedRoute 校验并回退默认。
    const route = await resolveSelectedRoute(ctx, selectedModel(settings))
    if (!route) return { maxTokens: MAX_TOKENS }
    return { provider: route.provider, model: route.model, maxTokens: MAX_TOKENS }
  }

  async function runTool(turn, name, args, exec) {
    const startedAt = Date.now()
    const callId = String(exec.callId || randomUUID())
    try { turn.emit({ type: 'tool', phase: 'start', id: callId, name: name, label: toolLabel(name) }) } catch (e) { /* ignore */ }
    let result = null
    let error = ''
    try {
      const executor = createToolExecutor({
        getState: function () { return turn.state },
        applyAction: function (action) { return deps.askClient(turn.res, turn.wid, action) },
        runSql: function (a) {
          return deps.runSqlFull({ sql: a.sql, engine: a.engine, dsId: a.dsId, params: a.params, executeConfigs: a.executeConfigs }, a.timeoutSec, exec.signal)
        },
        metadata: function (kind, a) { return deps.runMetadata(kind, a) },
        signal: exec.signal,
      })
      result = await executor.call(name, args)
      if (!result || result.ok === false) error = (result && (result.error || result.summary)) || '工具执行失败'
    } catch (e) {
      error = String((e && e.message) || e)
    }
    const ok = !error
    const summary = ok ? String((result && result.summary) || '完成') : String(error)
    const ms = Date.now() - startedAt
    try { turn.toolSummaries.push({ name: name, label: toolLabel(name), ok: ok, summary: summary, ms: ms }) } catch (e) { /* ignore */ }
    try { turn.emit({ type: 'tool', phase: 'end', id: callId, name: name, label: toolLabel(name), ok: ok, summary: summary.slice(0, 500), ms: ms }) } catch (e) { /* ignore */ }
    if (!ok) throw new Error(summary)
    let value = result
    try { value = JSON.parse(JSON.stringify(result)) } catch (e) { value = { ok: true, summary: summary } }
    return value
  }

  /**
   * 一轮工作台对话。调用方负责 SSE 头/activeChats/180s 硬超时；这里只驱动 Agent。
   * @returns {Promise<{assistantMsg: object|null, failed: string, interrupted: boolean, sessionId: string}>}
   */
  async function runTurn(opts) {
    const wid = opts.wid
    const tabId = opts.tabId
    const abort = opts.abort
    const emit = opts.emit
    const handle = await ensureAgent(wid, tabId, abort && abort.signal)
    const agent = handle.agent
    const sessionId = agent.id
    const turn = {
      wid: wid, tabId: tabId, res: opts.res, emit: emit, state: cloneState(opts.state),
      toolSummaries: [], errors: [], aborted: false,
    }
    turns.set(sessionId, turn)
    let streamedText = ''
    const offs = []
    try {
      const streamHandler = function (payload) {
        try {
          if (!payload || payload.agent !== agent) return
          const frame = payload.frame
          if (frame && frame.type === 'chunk' && frame.chunk && frame.chunk.type === 'text-delta' && frame.chunk.text) {
            streamedText += frame.chunk.text
            emit({ type: 'text', text: frame.chunk.text })
          }
        } catch (e) { /* ignore */ }
      }
      const errorHandler = function (payload) {
        try {
          if (payload && payload.agent === agent && payload.error) {
            turn.errors.push(String((payload.error && payload.error.message) || payload.error))
            console.error('[yh-olap] agent/error:', (payload.error && payload.error.stack) || payload.error)
          }
        } catch (e) { /* ignore */ }
      }
      offs.push(ctx.on('agent/assistant-stream', streamHandler))
      offs.push(ctx.on('agent/error', errorHandler))
      const onAbort = function () {
        turn.aborted = true
        try { agent.cancel({ kind: 'user' }) } catch (e) { /* ignore */ }
      }
      if (abort && abort.signal) {
        if (abort.signal.aborted) onAbort()
        else abort.signal.addEventListener('abort', onAbort, { once: true })
      }
      var removeAbort = function () { try { if (abort && abort.signal) abort.signal.removeEventListener('abort', onAbort) } catch (e) { /* ignore */ } }
      const userText = buildStateBlock(cloneState(opts.state)) + STATE_MARKER + String(opts.message || '')
      const userMsg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } }
      // 每轮 followup 前对齐模型：工作台里刚换的模型从这一轮开始生效。
      await syncModel(wid, agent)
      // syncModel 打开了一个异步窗口：用户可能在此期间 stop（此时 agent 还 idle，
      // onAbort 的 cancel 是 no-op），不要再落 followup，直接按中断返回。
      // 外层 finally 仍会摘监听、清 turns。
      if (abort && abort.signal && abort.signal.aborted) {
        return {
          assistantMsg: { id: randomUUID(), role: 'assistant', text: '（本轮回复已中断）', interrupted: true, at: new Date().toISOString() },
          failed: '', interrupted: true, sessionId: sessionId,
        }
      }
      agent.followup(userMsg)
      await agent.whenIdle()
      const interrupted = !!(abort && abort.signal && abort.signal.aborted)
      const failed = !interrupted && turn.errors.length ? turn.errors[0] : ''
      let text = streamedText.trim()
      if (!text && !failed && !interrupted) {
        // 兜底：从 session 派生最后一条 assistant 文本（某些 provider 只在最终消息给文本）
        try {
          const all = agent.session.deriveMessages()
          let start = -1
          for (let i = all.length - 1; i >= 0; i--) { if (all[i] && all[i].role === 'user') { start = i; break } }
          for (let i = all.length - 1; i > start; i--) {
            const m = all[i]
            if (m && m.role === 'assistant') {
              const t = textOfContent(m.content).trim()
              if (t) { text = t; break }
            }
          }
        } catch (e) { /* ignore */ }
      }
      let assistantMsg = null
      if (text) assistantMsg = { id: randomUUID(), role: 'assistant', text: text, tools: turn.toolSummaries, interrupted: interrupted || turn.aborted, at: new Date().toISOString() }
      else if (interrupted || turn.aborted) assistantMsg = { id: randomUUID(), role: 'assistant', text: '（本轮回复已中断）', interrupted: true, at: new Date().toISOString() }
      else if (failed) assistantMsg = { id: randomUUID(), role: 'assistant', text: failed, isError: true, at: new Date().toISOString() }
      if (!failed && !interrupted && !text) {
        assistantMsg = { id: randomUUID(), role: 'assistant', text: '（模型没有返回文本，请重试）', isError: true, at: new Date().toISOString() }
      }
      return { assistantMsg: assistantMsg, failed: failed, interrupted: interrupted || turn.aborted, sessionId: sessionId }
    } finally {
      try { removeAbort() } catch (e) { /* ignore */ }
      for (const off of offs) { try { if (typeof off === 'function') off() } catch (e) { /* ignore */ } }
      turns.delete(sessionId)
    }
  }

  async function bootstrap(wid, tabId) {
    // 没聊过的标签不预建会话，避免只为看一眼就落一个隐藏 Agent/Session。
    const settings = await deps.loadSettings(wid)
    const rec = settings && settings.agents && settings.agents[String(tabId)]
    if (!rec || !rec.sessionId) return { sessionId: null, messages: [] }
    const handle = await ensureAgent(wid, tabId)
    let messages = []
    try { messages = toHistoryMessages(handle.agent.session.deriveMessages()) } catch (e) { messages = [] }
    return { sessionId: handle.agent.id, messages: messages }
  }

  async function clear(wid, tabId) {
    const key = tabKey(wid, tabId)
    const sessionId = sessionByTab.get(key)
    const rec = handles.get(sessionId)
    handles.delete(sessionId)
    tabBySession.delete(sessionId)
    sessionByTab.delete(key)
    if (rec && rec.handle && typeof rec.handle.dispose === 'function') {
      try { await rec.handle.dispose() } catch (e) { /* ignore */ }
    }
    const settings = await deps.loadSettings(wid)
    const agents = Object.assign({}, settings.agents || {})
    delete agents[String(tabId)]
    try { await deps.saveSettings(wid, { agents: agents }) } catch (e) { /* ignore */ }
    return { ok: true }
  }

  async function dropTab(wid, tabId) {
    return clear(wid, tabId)
  }

  function dispose() {
    for (const rec of handles.values()) { try { rec.handle.dispose() } catch (e) { /* ignore */ } }
    handles.clear()
    sessionByTab.clear()
    tabBySession.clear()
    turns.clear()
  }

  return { ensureAgent, runTurn, bootstrap, clear, dropTab, dispose, _internal: { toHistoryMessages, createWorkbenchToolRoot, setupFor } }
}
