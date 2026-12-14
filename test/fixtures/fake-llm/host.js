// 测试专用：拦截 llm/stream，返回确定性 chunks，验证工作台 DSH Agent 运行时。
// 仅在 YH_OLAP_FAKE_LLM=1 时生效；不进入生产 profile。
import { appendFileSync } from 'node:fs'

export const name = 'yh-olap-test-fake-llm'
// 需要 llm 服务注册离线 fake provider/models（仅测试 profile；不联网）。
export const inject = ['llm']

const FAKE_PROVIDER = 'yh-olap-fake'
const FAKE_MODEL_IDS = ['fake-small', 'fake-selected']

// 每次模型请求落一行 JSON（YH_OLAP_FAKE_LLM_LOG），供 test/agent-runtime.mjs 断言
// 「模型切换被 agent.model.select 生效」「工具收窄只剩工作台 4 个工具」。
function recordCall(options) {
  const file = process.env.YH_OLAP_FAKE_LLM_LOG
  if (!file) return
  const tools = Array.isArray(options && options.tools)
    ? options.tools.map(function (t) { return t && t.name }).filter(Boolean)
    : []
  try {
    appendFileSync(file, JSON.stringify({
      provider: String((options && options.provider) || ''),
      model: String((options && options.model) || ''),
      tools: tools,
    }) + '\n')
  } catch (e) { /* ignore */ }
}

function fakeModelInfo(provider, model) {
  return { provider: provider, id: model, name: 'Fake ' + model }
}

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: text },
    { type: 'block-end', index: 0, block: { type: 'text', text: text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolChunks(id, name, args) {
  const raw = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: id, name: name, argumentsDelta: raw },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: id, name: name, arguments: raw } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function lastUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && m.role === 'user' && m.source && m.source.kind === 'user') return { index: i, text: textOf(m.content) }
  }
  return { index: -1, text: '' }
}

function textOf(content) {
  return Array.isArray(content) ? content.filter(function (b) { return b && b.type === 'text' }).map(function (b) { return b.text || '' }).join('') : ''
}

async function* fakeStream(options) {
  const messages = Array.isArray(options.messages) ? options.messages : []
  const last = lastUser(messages)
  const after = messages.slice(last.index + 1)
  const pending = after.some(function (m) { return m && (m.role === 'tool' || (m.role === 'assistant' && m.source && m.source.kind === 'model')) })
  if (last.text.indexOf('__WRITE__') >= 0 && !pending) {
    for (const c of toolChunks('call-write-1', 'write_sql', { sql: 'select 42 as answer' })) yield c
    return
  }
  if (last.text.indexOf('__TOOL__') >= 0 && !pending) {
    for (const c of toolChunks('call-read-1', 'read_workspace', {})) yield c
    return
  }
  const n = messages.filter(function (m) { return m && m.role === 'user' && m.source && m.source.kind === 'user' }).length
  const tools = (options.tools || []).map(function (t) { return t && t.name }).filter(Boolean)
  for (const c of textChunks('假模型回复：第' + n + '轮；工具=' + tools.join(',') + '；system=' + String(options.system || '').slice(0, 12))) yield c
}

export function apply(ctx) {
  ctx.on('llm/stream', function (options, next) {
    if (process.env.YH_OLAP_FAKE_LLM !== '1') return next()
    recordCall(options)
    return fakeStream(options)
  })
  // 离线 fake provider：让工作台模型选择链路（llm.listProviders → resolveModelInfo →
  // agent.model.select → llm.prepareCall）在隔离实例里真实走一遍，但不会发网络请求。
  // 真正的流式回复仍由上面的 llm/stream 拦截返回，这里的 stream 不会被调用。
  if (process.env.YH_OLAP_FAKE_LLM !== '1') return
  try {
    const llm = ctx.get('llm')
    if (llm && typeof llm.registerAdapter === 'function') {
      llm.registerAdapter([FAKE_PROVIDER], {
        providerInfo: function (provider) { return { id: provider, name: 'YH OLAP Fake Provider' } },
        providerRetryPolicy: function () { return undefined },
        listModels: async function (provider) {
          return FAKE_MODEL_IDS.map(function (id) { return fakeModelInfo(provider, id) })
        },
        resolveModel: async function (provider, model) { return fakeModelInfo(provider, model) },
        prepareCall: async function (provider, model) {
          return { model: fakeModelInfo(provider, model), stream: function (options) { return fakeStream(options) } }
        },
        stream: function (options) { return fakeStream(options) },
      })
    }
  } catch (e) { /* 测试 profile 外不会走到这里；失败也不影响 fake 流式回复 */ }
}
