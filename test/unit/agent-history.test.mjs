// 单测：DSH Agent session 消息 → 工作台 UI 历史的纯转换
import test from 'node:test'
import assert from 'node:assert/strict'

import { createAgentAssistant } from '../../plugin/src/agent-assistant.js'

const runtime = createAgentAssistant({ ctx: { get: function () { return null } }, loadSettings: async function () { return {} }, saveSettings: async function () {}, askClient: async function () {}, runSqlFull: async function () {}, runMetadata: async function () {} })
const toHistory = runtime._internal.toHistoryMessages

test('过滤 runtime context / 工具消息，并剥离状态块前缀', function () {
  const out = toHistory([
    { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.' }] },
    { id: 'u2', role: 'user', content: [{ type: 'text', text: '[当前工作台]\n活动标签: #1\n\n帮我查一下' }] },
    { id: 't1', role: 'tool', content: [{ type: 'text', text: '{"ok":true}' }] },
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '好的' }, { type: 'tool-call', id: 'c', name: 'x', arguments: '{}' }] },
  ])
  assert.deepEqual(out, [
    { id: 'u2', role: 'user', text: '帮我查一下' },
    { id: 'a1', role: 'assistant', text: '好的' },
  ])
})

test('空文本 assistant 不进入历史', function () {
  const out = toHistory([{ id: 'a2', role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'x', arguments: '{}' }] }])
  assert.deepEqual(out, [])
})

test('限制最近 200 条', function () {
  const rows = []
  for (let i = 0; i < 230; i++) rows.push({ id: 'u' + i, role: 'user', content: [{ type: 'text', text: 'm' + i }] })
  const out = toHistory(rows)
  assert.equal(out.length, 200)
  assert.equal(out[0].text, 'm30')
})
