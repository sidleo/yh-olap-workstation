// 单测：工作台过滤 root 的放行/冲突语义，以及工具边界安装失败必须 fail-closed。
import test from 'node:test'
import assert from 'node:assert/strict'

import { createAgentAssistant } from '../../plugin/src/agent-assistant.js'

function makeAssistant() {
  return createAgentAssistant({
    ctx: { get: function () { return null } },
    loadSettings: async function () { return {} },
    saveSettings: async function () {},
    askClient: async function () {},
    runSqlFull: async function () {},
    runMetadata: async function () {},
  })
}

function sourceOf(tools) {
  return {
    get: function (name) { return tools.find(function (tool) { return tool.name === name }) },
    getAll: function () { return tools },
  }
}

test('工作台工具根只放行 4 个工具并屏蔽 CUA / 其他工具', function () {
  const root = makeAssistant()._internal.createWorkbenchToolRoot()
  root.include(sourceOf([
    { name: 'read_workspace' },
    { name: 'write_sql' },
    { name: 'run_sql' },
    { name: 'list_metadata' },
    { name: 'cua_run_code' },
    { name: 'bash' },
  ]))
  assert.deepEqual(root.getAll('agent').map(function (tool) { return tool.name }).sort(), [
    'list_metadata', 'read_workspace', 'run_sql', 'write_sql',
  ])
  assert.equal(root.get('cua_run_code', 'agent'), undefined)
  assert.equal(root.get('bash', 'agent'), undefined)
  assert.equal(root.get('read_workspace', 'agent').name, 'read_workspace')
})

test('工作台工具根不静默吞掉同名冲突', function () {
  const root = makeAssistant()._internal.createWorkbenchToolRoot()
  const a = { name: 'read_workspace', id: 'a' }
  const b = { name: 'read_workspace', id: 'b' }
  root.include(sourceOf([a]))
  root.include(sourceOf([b]))
  assert.deepEqual(root.getAll('agent').map(function (tool) { return tool.id }), ['a', 'b'])
  assert.throws(function () { root.get('read_workspace', 'agent') }, /有多个定义/)
})

test('工具边界安装失败时 Agent setup fail-closed', async function () {
  const setup = makeAssistant()._internal.setupFor()
  const baseTools = [
    { name: 'read_workspace' },
    { name: 'write_sql' },
    { name: 'run_sql' },
    { name: 'list_metadata' },
    { name: 'cua_run_code' },
  ]
  function makeCtx(overrides) {
    return {
      tools: Object.assign({
        getAll: function () { return baseTools },
        restrict: function () { return function () {} },
        guard: function () { return function () {} },
        register: function () { return function () {} },
        setRoot: function () { return function () {} },
      }, overrides),
    }
  }

  for (const stage of ['restrict', 'guard', 'setRoot']) {
    const overrides = {}
    overrides[stage] = function () { throw new Error(stage + ' failed') }
    await assert.rejects(function () { return setup(makeCtx(overrides), { id: 'a1' }) }, new RegExp(stage + ' failed'))
  }
  await assert.rejects(
    function () { return setup(makeCtx({ setRoot: function () { return function () {} } }), { id: 'a1' }) },
    /工作台工具边界未生效/,
  )
})
