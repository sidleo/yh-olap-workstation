// 单测：助手工具循环（注入 fake llm，不联网）
import test from 'node:test'
import assert from 'node:assert/strict'

import { runChatTurn } from '../../plugin/src/assistant.js'

function chunkText(text) { return { type: 'text-delta', index: 0, text: text } }
function chunkTool(id, name, args) { return { type: 'tool-call-delta', index: 1, id: id, name: name, argumentsDelta: JSON.stringify(args) } }
function finish(kind) { return { type: 'finish', reason: { kind: kind } } }

function fakeLlm(script) {
  let call = 0
  return {
    prepareCall: async function () {
      return {
        config: { provider: 'p', model: 'm', maxTokens: 4096 },
        stream: async function* () {
          const rows = script[call++] || [finish('stop')]
          for (const row of rows) yield row
        },
      }
    },
  }
}

const state = { activeTab: 1, tabs: [{ id: 1, name: 'Tab1', engine: '2', dsId: 2, sql: 'select 1' }], datasources: [] }

test('纯文本回复：返回文本并流式 emit', async function () {
  const events = []
  const out = await runChatTurn({
    llm: fakeLlm([[chunkText('你'), chunkText('好'), finish('stop')]]),
    route: { provider: 'p', model: 'm' },
    system: 'sys',
    toolDefs: [],
    executeTool: async function () { throw new Error('should not call') },
    signal: new AbortController().signal,
    emit: function (ev) { events.push(ev) },
    history: [],
    state: state,
    message: 'hi',
  })
  assert.equal(out.text, '你好')
  assert.equal(events.filter(function (e) { return e.type === 'text' }).length, 2)
})

test('工具调用：执行工具、回传 tool 消息、第二轮给出最终回复', async function () {
  const seen = []
  const toolCalls = []
  const llm = fakeLlm([
    [chunkTool('c1', 'read_workspace', { tabId: 1 }), finish('tool-calls')],
    [chunkText('看完了'), finish('stop')],
  ])
  const wrapped = {
    prepareCall: async function (cfg) {
      const prep = await llm.prepareCall(cfg)
      const original = prep.stream
      prep.stream = function (options) {
        seen.push(options.messages)
        return original()
      }
      return prep
    },
  }
  const out = await runChatTurn({
    llm: wrapped,
    route: { provider: 'p', model: 'm' },
    system: 'sys',
    toolDefs: [{ name: 'read_workspace', description: 'x', parameters: { type: 'object', properties: {}, required: [] } }],
    executeTool: async function (name, args) { toolCalls.push({ name: name, args: args }); return { ok: true, summary: 'ok', data: {} } },
    signal: new AbortController().signal,
    emit: function () {},
    history: [],
    state: state,
    message: '看看',
  })
  assert.equal(out.text, '看完了')
  assert.equal(toolCalls.length, 1)
  assert.equal(toolCalls[0].name, 'read_workspace')
  // 第二轮请求里应包含 assistant(tool-call) 与 tool 结果
  const second = seen[1]
  assert.equal(second.some(function (m) { return m.role === 'assistant' && m.content.some(function (b) { return b.type === 'tool-call' }) }), true)
  const toolMsg = second.find(function (m) { return m.role === 'tool' })
  assert.equal(toolMsg.toolCallId, 'c1')
})

test('模型错误 finish 会抛错', async function () {
  await assert.rejects(runChatTurn({
    llm: fakeLlm([[{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }]]),
    route: { provider: 'p', model: 'm' },
    system: 'sys', toolDefs: [], executeTool: async function () {},
    signal: new AbortController().signal, emit: function () {},
    history: [], state: state, message: 'x',
  }), /boom/)
})

test('信号已取消时立即中止', async function () {
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(runChatTurn({
    llm: fakeLlm([]), route: { provider: 'p', model: 'm' }, system: 'sys', toolDefs: [],
    executeTool: async function () {}, signal: ac.signal, emit: function () {},
    history: [], state: state, message: 'x',
  }), function (err) { return err && err.code === 'ABORTED' })
})

test('模型无限调用工具时以 MODEL_LIMIT 结束', async function () {
  const script = []
  for (let i = 0; i < 10; i++) script.push([chunkTool('c' + i, 'read_workspace', {}), finish('tool-calls')])
  await assert.rejects(runChatTurn({
    llm: fakeLlm(script), route: { provider: 'p', model: 'm' }, system: 'sys',
    toolDefs: [{ name: 'read_workspace', description: 'x', parameters: { type: 'object', properties: {}, required: [] } }],
    executeTool: async function () { return { ok: true } },
    signal: new AbortController().signal, emit: function () {},
    history: [], state: state, message: 'x',
  }), /超过/)
})
