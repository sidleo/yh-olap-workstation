// 工作台助手（经典回退）：模型选择、提示词、自研流式工具循环。
// 默认运行时是隐藏 DSH Agent（见 agent-assistant.js）；本文件在 YH_OLAP_ASSISTANT_RUNTIME=classic 时启用。
// 依赖全部由 host 注入（llm / executeTool / emit / 历史读写），纯逻辑可单测。
import { randomUUID } from 'node:crypto'
import { compactState } from './shared/workbench-state.js'

export const MAX_MODEL_ROUNDS = 6
export const MAX_TOOL_CALLS = 12
export const MAX_TOKENS = 4096

const TOOL_LABELS = {
  read_workspace: '读取工作区',
  write_sql: '写入编辑器',
  run_sql: '执行查询',
  list_metadata: '查看元数据',
  wiki_list: '查看知识库目录',
  wiki_search: '检索知识库',
  wiki_get: '读取知识库条目',
}

export function toolLabel(name) {
  return TOOL_LABELS[name] || name
}

/** 读取 DSH 当前默认模型；没有可用选择时返回 null。 */
export function resolveRoute(ctx) {
  try {
    const svc = ctx && typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null
    const sel = svc && typeof svc.currentSelection === 'function' ? svc.currentSelection() : null
    if (sel && sel.provider && sel.model) return { provider: sel.provider, model: sel.model, label: sel.model }
  } catch (e) { /* ignore */ }
  return null
}

/** 列出当前已注册 provider 与可发现的模型（失败按 provider 降级为空列表）。 */
export async function listModelOptions(ctx) {
  const withTimeout = function (promise, ms) {
    return Promise.race([
      Promise.resolve(promise),
      new Promise(function (_, reject) { const t = setTimeout(function () { reject(new Error('model list timeout')) }, ms); if (t && typeof t.unref === 'function') t.unref() }),
    ])
  }
  const providers = []
  const models = []
  try {
    const llm = ctx && typeof ctx.get === 'function' ? ctx.get('llm') : null
    if (!llm) return { providers: providers, models: models }
    const list = typeof llm.listProviders === 'function' ? llm.listProviders() : []
    for (const p of Array.from(list || [])) {
      if (!p || !p.id) continue
      providers.push({ id: String(p.id), name: String(p.name || p.id) })
      try {
        const ms = typeof llm.listModels === 'function' ? await withTimeout(llm.listModels(p.id), 5000).catch(function () { return [] }) : []
        for (const m of Array.from(ms || [])) {
          if (!m || !m.id) continue
          models.push({ provider: String(p.id), providerName: String(p.name || p.id), model: String(m.id), name: String(m.name || m.id), description: m.description ? String(m.description) : '' })
        }
      } catch (e) { /* 单个 provider 失败不影响其它 */ }
    }
  } catch (e) { /* ignore */ }
  return { providers: providers, models: models }
}

/** 校验一个显式选择的 provider/model；不可用返回 null（不回退）。 */
export async function resolveModelOption(ctx, selection) {
  const sel = selection || {}
  if (!sel.provider || !sel.model) return null
  try {
    const llm = ctx && typeof ctx.get === 'function' ? ctx.get('llm') : null
    if (!llm) return null
    const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
    const hit = Array.from(providers || []).find(function (p) { return p && String(p.id) === String(sel.provider) })
    if (!hit) return null
    const info = typeof llm.resolveModelInfo === 'function' ? await llm.resolveModelInfo(String(sel.provider), String(sel.model)) : null
    const label = (info && (info.name || info.id)) || String(sel.model)
    return { provider: String(sel.provider), model: String(sel.model), label: String(label) }
  } catch (e) { return null }
}

/** 工作台选择优先；不可用/未选择时回退 DSH 默认模型。 */
export async function resolveSelectedRoute(ctx, selection) {
  return (await resolveModelOption(ctx, selection)) || resolveRoute(ctx)
}

/** 探测知识库工具是否可由默认执行器直接调用（PTC 模式只公布 run_code，此时不可用）。 */
export function directWikiTools(ctx) {
  const names = ['wiki_list', 'wiki_search', 'wiki_get']
  const defs = []
  try {
    const tools = ctx && typeof ctx.get === 'function' ? ctx.get('tools') : null
    if (!tools || typeof tools.executable !== 'function' || typeof tools.selectExecutor !== 'function') return defs
    const executor = tools.selectExecutor()
    if (!executor || typeof executor.describe !== 'function') return defs
    for (const name of names) {
      const definition = tools.executable(name)
      if (!definition) continue
      let described = null
      try { described = executor.describe([definition]) } catch (e) { described = null }
      const schema = described && Array.isArray(described.schemas) ? described.schemas.find(function (s) { return s && s.name === name }) : null
      if (!schema) continue
      defs.push({
        name: name,
        description: String(schema.description || definition.description || ''),
        parameters: schema.parameters || definition.parameters || { type: 'object', properties: {}, required: [] },
      })
    }
  } catch (e) { /* 工具未装/执行器卸载 → 不带知识库 */ }
  return defs
}

export function buildSystemPrompt(opts) {
  const o = opts || {}
  const lines = [
    '你是永辉 OLAP 工作台里的 SQL 助手。工作台是独立页面，不依赖 DSH 会话；你只通过工具读写这个工作台。',
    '',
    '## 工作方式',
    '1. 修改 SQL 前先用 read_workspace 读当前内容，基于原文做最小修改，不重写无关部分。',
    '2. 写入用 write_sql；工具返回客户端确认（ack）才算写入成功。不要谎称已写入。',
    '3. 运行用 run_sql；只允许只读语句（select/with/show/describe/explain）。DDL/DML 一律拒绝，并让用户手动执行。',
    '4. 查表结构用 list_metadata，不要凭空猜字段名。',
    '5. 结果只根据工具返回的 columns/rows/total/executeId/error 汇报，不编造数据。',
    '6. 一次只问一个澄清问题；能自己查清的先查。',
    '',
    '## 引擎选择',
    '- 探查/预览/小表：impala（engine=2，快，不支持 DDL）。',
    '- 大表 join/ETL/DDL：hive（engine=1）。',
    '- 超大聚合：clickhouse（engine=3）；其他：doris（engine=4）。',
    '',
    '## SQL 风格（永辉）',
    '- 关键字小写，4 空格缩进，from 与表名同行。',
    '- 字段前置逗号：select a, b 写成换行前置逗号风格。',
    '- 日期变量用 ${var} 占位。',
    '- 先 LIMIT/小样本预览，再跑全量。',
    '',
    '## 回答',
    '- 中文回答，简洁直接；SQL 用 ```sql 代码块。',
    '- 不要输出与当前任务无关的分析或建议。',
    '- 你没有 shell、文件、网络工具，不要声称能执行这些能力。',
  ]
  if (o.hasWiki) {
    lines.push('', '## 知识库', '- 需要永辉口径/表结构/坑点时，优先 wiki_search → wiki_get；先 wiki_list 看全貌。', '- 知识库工具不可用或未命中时，按通用规则处理并说明。')
  } else {
    lines.push('', '## 知识库', '- 本次没有可用的知识库工具；不要引用知识库内容，按通用规则处理并说明。')
  }
  if (o.readOnly) lines.push('', '安全边界：你只能运行只读查询，不能执行任何写操作。')
  return lines.join('\n')
}

/** 当前工作台状态 → 用户消息前缀。 */
export function buildStateBlock(state) {
  const c = compactState(state)
  const lines = ['[当前工作台]', '活动标签: #' + (c.activeTab || '?')]
  c.tabs.forEach(function (t) {
    lines.push('#' + t.id + ' ' + (t.name || '') + ' engine=' + t.engine + ' dsId=' + t.dsId + (t.running ? ' RUNNING' : '') + (t.finish ? ' finish=' + t.finish : '') + (t.omitted ? '（SQL 已省略）' : ''))
    if (t.sql) lines.push('  sql: ' + JSON.stringify(t.sql))
  })
  if (c.selection && c.selection.text) lines.push('用户当前选中: ' + JSON.stringify(c.selection.text))
  if (c.datasources && c.datasources.length) lines.push('数据源: ' + JSON.stringify(c.datasources))
  if (c.currentAccount) lines.push('当前账号: ' + c.currentAccount)
  return lines.join('\n')
}

/** 历史消息 → 请求消息（只带可见文本，工具过程不重放）。 */
export function historyMessages(history, route) {
  const out = []
  const list = Array.isArray(history) ? history.slice(-12) : []
  let budget = 48000
  for (const m of list) {
    if (!m || typeof m.text !== 'string' || !m.text.trim() || m.isError) continue
    if (budget <= 0) break
    const text = m.text.length > 4000 ? m.text.slice(0, 4000) + '\n…（截断）' : m.text
    budget -= text.length
    if (m.role === 'user') {
      out.push({ id: String(m.id || randomUUID()), role: 'user', content: [{ type: 'text', text: text }], source: { kind: 'user' } })
    } else if (m.role === 'assistant') {
      out.push({
        id: String(m.id || randomUUID()),
        role: 'assistant',
        content: [{ type: 'text', text: text }],
        source: { kind: 'model', provider: (route && route.provider) || 'unknown', model: (route && route.model) || 'unknown' },
      })
    }
  }
  return out
}

function safeJsonParse(text) {
  try { return JSON.parse(text) } catch (e) { return null }
}

/** 从一块流式内容里累积 assistant content blocks。 */
function createStreamCollector(onText, onToolDelta) {
  const blocks = new Map()
  let text = ''
  const ensure = function (index, type) {
    let b = blocks.get(index)
    if (!b) { b = { type: type, text: '', id: '', name: '', args: '' }; blocks.set(index, b) }
    return b
  }
  return {
    text: function () { return text },
    push: function (chunk) {
      if (!chunk || typeof chunk.type !== 'string') return
      if (chunk.type === 'text-delta') {
        const b = ensure(chunk.index, 'text')
        b.text += chunk.text || ''
        text += chunk.text || ''
        if (onText) onText(chunk.text || '')
      } else if (chunk.type === 'tool-call-delta') {
        const b = ensure(chunk.index, 'tool-call')
        if (chunk.id) b.id = chunk.id
        if (chunk.name) b.name = chunk.name
        b.args += chunk.argumentsDelta || ''
        if (onToolDelta) onToolDelta(b)
      } else if (chunk.type === 'block-end' && chunk.block) {
        const b = ensure(chunk.index, chunk.block.type)
        if (chunk.block.type === 'text') b.text = chunk.block.text || b.text
        else if (chunk.block.type === 'tool-call') {
          b.id = chunk.block.id || b.id
          b.name = chunk.block.name || b.name
          b.args = chunk.block.arguments || b.args
        }
      }
    },
    content: function () {
      const keys = Array.from(blocks.keys()).sort(function (a, b) { return a - b })
      const out = []
      for (const k of keys) {
        const b = blocks.get(k)
        if (b.type === 'text' && b.text) out.push({ type: 'text', text: b.text })
        else if (b.type === 'tool-call' && b.name) out.push({ type: 'tool-call', id: b.id || ('call-' + k), name: b.name, arguments: b.args || '{}' })
      }
      return out
    },
    toolCalls: function () {
      return this.content().filter(function (b) { return b.type === 'tool-call' }).map(function (b) {
        return { id: b.id, name: b.name, arguments: b.arguments, args: safeJsonParse(b.arguments) }
      })
    },
    clear: function () { blocks.clear(); text = '' },
  }
}

async function streamModel(llm, route, system, messages, toolDefs, signal, hooks) {
  const call = await llm.prepareCall({ provider: route.provider, model: route.model, maxTokens: MAX_TOKENS }, signal)
  const collector = createStreamCollector(hooks && hooks.onText)
  let finish = null
  const options = Object.assign({}, call.config, {
    system: system,
    messages: messages,
    signal: signal,
  })
  if (toolDefs && toolDefs.length) options.tools = toolDefs
  if (hooks && hooks.sessionId) options.sessionId = hooks.sessionId
  for await (const chunk of call.stream(options)) {
    if (chunk.type === 'finish') { finish = chunk.reason || null; continue }
    if (chunk.type === 'usage') continue
    collector.push(chunk)
  }
  const kind = finish && finish.kind ? finish.kind : 'stop'
  if (kind === 'error' || kind === 'aborted') {
    const msg = (finish && finish.failure && finish.failure.message) || (kind === 'aborted' ? '模型调用已取消' : '模型调用失败')
    const err = new Error(msg)
    err.code = kind === 'aborted' ? 'ABORTED' : 'MODEL_ERROR'
    throw err
  }
  return { content: collector.content(), toolCalls: collector.toolCalls(), finish: kind, text: collector.text() }
}

function normalizeToolArgs(tc) {
  if (tc && tc.args && typeof tc.args === 'object') return tc.args
  const raw = tc ? String(tc.arguments || '').trim() : ''
  if (!raw) return {}
  const parsed = safeJsonParse(raw)
  return parsed && typeof parsed === 'object' ? parsed : null
}

/**
 * 跑完一轮工作台对话。
 * deps:
 *  - llm, route, system, toolDefs, executeTool(name,args,signal), signal, emit, sessionId
 *  - history: 历史消息数组（不含本轮用户消息）
 *  - state, message
 * @returns {{text: string, toolSummaries: Array, aborted?: boolean}}
 */
export async function runChatTurn(deps) {
  const d = deps || {}
  const emit = typeof d.emit === 'function' ? d.emit : function () {}
  const signal = d.signal
  const toolDefs = Array.isArray(d.toolDefs) ? d.toolDefs : []
  const stateBlock = buildStateBlock(d.state)
  const userText = stateBlock + '\n\n[用户]\n' + String(d.message || '')
  const messages = historyMessages(d.history, d.route).concat([
    { id: 'u-' + randomUUID(), role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } },
  ])
  const toolSummaries = []
  const visibleText = []
  let toolCallCount = 0

  for (let round = 0; round < MAX_MODEL_ROUNDS; round++) {
    if (signal && signal.aborted) { const e = new Error('已取消'); e.code = 'ABORTED'; throw e }
    let out
    try {
      out = await streamModel(d.llm, d.route, d.system, messages, toolDefs, signal, {
        sessionId: d.sessionId,
        onText: function (delta) { if (delta) emit({ type: 'text', text: delta }) },
      })
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err
      throw err
    }
    if (out.text) visibleText.push(out.text)
    if (!out.toolCalls.length) {
      if (out.finish === 'tool-calls') {
        const e = new Error('模型返回了无效工具调用（缺少工具名或参数），请重试')
        e.code = 'MODEL_ERROR'
        throw e
      }
      return { text: visibleText.join('\n\n').trim(), toolSummaries: toolSummaries }
    }
    // assistant message carrying tool calls
    messages.push({
      id: 'a-' + randomUUID(),
      role: 'assistant',
      content: out.content,
      source: { kind: 'model', provider: d.route.provider, model: d.route.model },
    })
    for (const tc of out.toolCalls) {
      if (signal && signal.aborted) { const e = new Error('已取消'); e.code = 'ABORTED'; throw e }
      toolCallCount++
      if (toolCallCount > MAX_TOOL_CALLS) {
        const e = new Error('工具调用次数超过上限（' + MAX_TOOL_CALLS + '）')
        e.code = 'TOOL_LIMIT'
        throw e
      }
      const args = normalizeToolArgs(tc)
      const id = tc.id || ('call-' + randomUUID())
      const startedAt = Date.now()
      const toolName = String(tc.name || '')
      emit({ type: 'tool', phase: 'start', id: id, name: toolName, label: toolLabel(toolName) })
      let result
      if (!toolName) {
        result = { ok: false, error: '模型返回了空工具名' }
      } else if (args === null) {
        result = { ok: false, error: '工具参数不是合法 JSON' }
      } else {
        try {
          result = await d.executeTool(toolName, args, signal)
        } catch (err) {
          result = { ok: false, error: String((err && err.message) || err) }
        }
      }
      const ok = !!(result && result.ok)
      const summary = (result && result.summary) || (ok ? '完成' : ('失败: ' + ((result && result.error) || '未知错误')))
      const ms = Date.now() - startedAt
      emit({ type: 'tool', phase: 'end', id: id, name: toolName, label: toolLabel(toolName), ok: ok, summary: summary, ms: ms })
      toolSummaries.push({ name: toolName, label: toolLabel(toolName), ok: ok, summary: summary, ms: ms })
      const payload = result === undefined ? {} : result
      messages.push({
        id: 't-' + randomUUID(),
        role: 'tool',
        toolCallId: id,
        content: [{ type: 'text', text: JSON.stringify(payload).slice(0, 14000) }],
        source: { kind: 'tool', callId: id },
        isError: !ok,
      })
    }
  }
  const err = new Error('模型连续调用工具超过 ' + MAX_MODEL_ROUNDS + ' 轮，已停止；请把需求拆小后重试')
  err.code = 'MODEL_LIMIT'
  throw err
}

/** 调一次模型做探活/模型名展示（不产生对话）。 */
export async function probeModel(llm, route, signal) {
  if (!llm || !route) return { ok: false, error: 'no model' }
  try {
    const call = await llm.prepareCall({ provider: route.provider, model: route.model, maxTokens: 8 }, signal)
    return { ok: true, model: route.label || route.model, config: call.config }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}
