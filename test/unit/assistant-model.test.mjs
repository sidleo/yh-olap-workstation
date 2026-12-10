// 单测：工作台模型发现 / 显式选择校验 / 回退默认
import test from 'node:test'
import assert from 'node:assert/strict'

import { listModelOptions, resolveModelOption, resolveSelectedRoute } from '../../plugin/src/assistant.js'

function ctx(over) {
  const o = over || {}
  const defaultSel = o.defaultSelection === undefined ? { provider: 'deepseek-official', model: 'deepseek-chat' } : o.defaultSelection
  const llm = {
    listProviders: () => (o.providers || [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'broken', name: 'Broken' }]),
    listModels: async (provider) => {
      if (provider === 'broken') throw new Error('boom')
      if (provider === 'deepseek-official') return [{ provider: 'deepseek-official', id: 'deepseek-chat', name: 'DeepSeek Chat' }, { provider: 'deepseek-official', id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }]
      return []
    },
    resolveModelInfo: async (provider, model) => {
      if (provider === 'deepseek-official' && (model === 'deepseek-chat' || model === 'deepseek-reasoner')) return { provider, id: model, name: model === 'deepseek-chat' ? 'DeepSeek Chat' : 'DeepSeek Reasoner' }
      throw new Error('unknown model')
    },
  }
  return {
    get: (name) => (name === 'llm' ? llm : name === 'agentDefaultModel' ? { currentSelection: () => defaultSel } : null),
  }
}

test('listModelOptions 汇总 provider 模型，单个 provider 失败降级', async function () {
  const out = await listModelOptions(ctx())
  assert.deepEqual(out.providers.map((p) => p.id), ['deepseek-official', 'broken'])
  assert.equal(out.models.length, 2)
  assert.deepEqual(out.models.map((m) => m.model), ['deepseek-chat', 'deepseek-reasoner'])
  assert.equal(out.models[0].providerName, 'DeepSeek')
})

test('resolveModelOption 校验 provider/model，不可用返回 null', async function () {
  assert.deepEqual(await resolveModelOption(ctx(), { provider: 'deepseek-official', model: 'deepseek-reasoner' }), { provider: 'deepseek-official', model: 'deepseek-reasoner', label: 'DeepSeek Reasoner' })
  assert.equal(await resolveModelOption(ctx(), { provider: 'nope', model: 'x' }), null)
  assert.equal(await resolveModelOption(ctx(), { provider: 'deepseek-official', model: 'nope' }), null)
  assert.equal(await resolveModelOption(ctx(), { provider: 'deepseek-official' }), null)
  assert.equal(await resolveModelOption({ get: () => null }, { provider: 'deepseek-official', model: 'deepseek-chat' }), null)
})

test('resolveSelectedRoute 显式选择优先，无效/未选回退默认', async function () {
  const c = ctx()
  assert.deepEqual(await resolveSelectedRoute(c, { provider: 'deepseek-official', model: 'deepseek-reasoner' }), { provider: 'deepseek-official', model: 'deepseek-reasoner', label: 'DeepSeek Reasoner' })
  assert.deepEqual(await resolveSelectedRoute(c, { provider: 'nope', model: 'x' }), { provider: 'deepseek-official', model: 'deepseek-chat', label: 'deepseek-chat' })
  assert.deepEqual(await resolveSelectedRoute(c, null), { provider: 'deepseek-official', model: 'deepseek-chat', label: 'deepseek-chat' })
  assert.equal(await resolveSelectedRoute(ctx({ defaultSelection: null }), null), null)
})
