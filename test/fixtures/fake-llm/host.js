// 测试专用：拦截 llm/stream，返回确定性 chunks，验证工作台 DSH Agent 运行时。
// 仅在 YH_OLAP_FAKE_LLM=1 时生效；不进入生产 profile。
export const name = 'yh-olap-test-fake-llm'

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
    return fakeStream(options)
  })
}
