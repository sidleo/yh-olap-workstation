// 单测：助手提示词 / 模型选择 / 消息历史
import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveRoute, buildSystemPrompt, buildStateBlock, historyMessages, directWikiTools } from '../../plugin/src/assistant.js'
import { compactState } from '../../plugin/src/shared/workbench-state.js'

function ctxWith(sel, tools) {
  const map = { agentDefaultModel: { currentSelection: function () { return sel } }, tools: tools }
  return { get: function (k) { return map[k] } }
}

test('resolveRoute 读取默认模型；缺失/异常返回 null', function () {
  assert.deepEqual(resolveRoute(ctxWith({ provider: 'deepseek', model: 'v4' })), { provider: 'deepseek', model: 'v4', label: 'v4' })
  assert.equal(resolveRoute(ctxWith(null)), null)
  assert.equal(resolveRoute({ get: function () { throw new Error('x') } }), null)
})

test('directWikiTools 在默认执行器可直连时返回 schema', function () {
  const def = { name: 'wiki_search', description: 'search', parameters: { type: 'object', properties: {}, required: [] } }
  const tools = {
    executable: function (name) { return name === 'wiki_search' ? def : undefined },
    selectExecutor: function () { return { describe: function (arr) { return { schemas: arr } } } },
  }
  const out = directWikiTools(ctxWith(null, tools))
  assert.equal(out.length, 1)
  assert.equal(out[0].name, 'wiki_search')
  // 执行器不公布 schema（PTC）→ 不返回
  const ptc = {
    executable: function () { return def },
    selectExecutor: function () { return { describe: function () { return { schemas: [{ name: 'run_code' }] } } } },
  }
  assert.equal(directWikiTools(ctxWith(null, ptc)).length, 0)
})

test('buildSystemPrompt 包含只读/工具/知识库分支', function () {
  const a = buildSystemPrompt({ hasWiki: false, readOnly: true })
  assert.match(a, /read_workspace/)
  assert.match(a, /run_sql/)
  assert.match(a, /只读/)
  assert.match(a, /没有可用的知识库工具/)
  const b = buildSystemPrompt({ hasWiki: true })
  assert.match(b, /wiki_search/)
})

test('buildStateBlock 带上活动标签与 SQL；compactState 截断', function () {
  const state = {
    activeTab: 1,
    tabs: [{ id: 1, name: 'Tab1', engine: '2', dsId: 2, sql: 'select 1' }],
    datasources: [{ id: 2, name: 'impala', engine: '2' }],
    currentAccount: 'u1',
    selection: { tabId: 1, text: 'select 1' },
  }
  const block = buildStateBlock(state)
  assert.match(block, /活动标签: #1/)
  assert.match(block, /select 1/)
  assert.match(block, /impala/)
  const c = compactState({ tabs: [{ id: 1, sql: 'x'.repeat(100) }], activeTab: 1 }, { maxSql: 10, maxTotal: 10 })
  assert.equal(c.tabs[0].truncated, true)
  assert.equal(c.tabs[0].sql.length < 40, true)
})

test('historyMessages 只保留 user/assistant 文本并限制条数', function () {
  const hist = []
  for (let i = 0; i < 20; i++) hist.push({ id: 'm' + i, role: 'user', text: 'u' + i })
  const out = historyMessages(hist, { provider: 'p', model: 'm' })
  assert.equal(out.length, 12)
  assert.equal(out[0].role, 'user')
  assert.equal(out[0].source.kind, 'user')
})
