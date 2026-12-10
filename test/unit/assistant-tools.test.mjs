// 单测：助手工具（只读校验 / 元数据裁剪 / set_sql·set_result 动作）
import test from 'node:test'
import assert from 'node:assert/strict'

import { checkReadOnly, shapeMetadata, createToolExecutor, TOOL_DEFS } from '../../plugin/src/assistant-tools.js'
import { newTab } from '../../plugin/src/shared/workbench-state.js'

test('只读 SQL 校验：允许单条查询/元数据语句', function () {
  const ok = [
    'select 1',
    'select * from db.t limit 10',
    'with a as (select 1) select * from a',
    'show tables',
    'describe db.t',
    'desc db.t',
    'explain select 1',
    "select 'drop table x' as s",
    '-- 注释\nselect 1',
    '/* insert */ select 1',
  ]
  for (const sql of ok) assert.equal(checkReadOnly(sql).ok, true, sql)
})

test('只读 SQL 校验：拒绝空/写操作/多语句/CTE 内写', function () {
  const bad = [
    '',
    '   ',
    'insert into t select 1',
    'update t set a=1',
    'delete from t',
    'drop table t',
    'create table t (a int)',
    'alter table t add column b int',
    'truncate table t',
    'select * from t; drop table t',
    'with a as (select 1) insert into x select * from a',
    'set hive.exec.dynamic.partition=true',
    'use db',
    // 引擎注释/字符串/行结束符语义差异：助手通道一律拒绝含分号的语句
    "select '\\' ; drop table t",
    'select 1--0; drop table t',
    'select 1 /*!50000 ; drop table t */',
    'select 1 -- x\r; delete from t',
    'SELECT 1;',
    'select 1;',
  ]
  for (const sql of bad) assert.equal(checkReadOnly(sql).ok, false, sql)
})

test('shapeMetadata 裁剪并只保留必要字段', function () {
  const ds = shapeMetadata('datasources', [{ id: 2, name: 'impala', engine: 2, extra: 'x' }])
  assert.deepEqual(ds.items, [{ id: 2, name: 'impala', engine: '2' }])
  const tables = shapeMetadata('tables', { rows: Array.from({ length: 5 }, function (_, i) { return { name: 't' + i, schemaId: 1, tableId: i, extra: 1 } }) })
  assert.equal(tables.items.length, 5)
  assert.equal(tables.items[0].name, 't0')
  const cols = shapeMetadata('columns', { columns: [{ name: 'a', type: 'int', cnName: '字段A', comment: 'x' }] })
  assert.deepEqual(cols.items, [{ name: 'a', type: 'int', comment: '字段A' }])
})

function makeState() {
  const st = { tabs: [newTab(1)], activeTab: 1 }
  st.tabs[0].sql = 'select 1'
  st.tabs[0].engine = '2'
  st.tabs[0].dsId = 2
  st.datasources = [{ id: 2, name: 'impala', engine: '2' }]
  return st
}

test('工具：read_workspace 返回当前 SQL', async function () {
  const st = makeState()
  const ex = createToolExecutor({ getState: function () { return st }, signal: new AbortController().signal })
  const r = await ex.call('read_workspace', {})
  assert.equal(r.ok, true)
  assert.equal(r.data.tab.sql, 'select 1')
})

test('工具：write_sql 等客户端 ack，并按返回 tabId 同步副本', async function () {
  const st = makeState()
  const actions = []
  const ex = createToolExecutor({
    getState: function () { return st },
    applyAction: async function (a) { actions.push(a); return { ok: true, data: { tabId: 1, created: false } } },
    signal: new AbortController().signal,
  })
  const r = await ex.call('write_sql', { sql: 'select 2' })
  assert.equal(r.ok, true)
  assert.equal(actions[0].kind, 'set_sql')
  assert.equal(st.tabs[0].sql, 'select 2')
})

test('工具：write_sql newTab 按 ack 返回的 tabId 补建 Host 副本（不覆盖原标签）', async function () {
  const st = makeState()
  const ex = createToolExecutor({
    getState: function () { return st },
    applyAction: async function () { return { ok: true, data: { tabId: 2, created: true, engine: '1', dsId: 1, name: 'Tab2', sql: 'select 9' } } },
    signal: new AbortController().signal,
  })
  const r = await ex.call('write_sql', { newTab: true, sql: 'select 9' })
  assert.equal(r.ok, true)
  assert.equal(st.tabs.length, 2)
  assert.equal(st.tabs[0].sql, 'select 1')
  assert.equal(st.tabs[1].id, 2)
  assert.equal(st.tabs[1].sql, 'select 9')
  assert.equal(st.tabs[1].engine, '1')
  assert.equal(st.activeTab, 2)
})

test('工具：write_sql ack 失败时不改本地副本', async function () {
  const st = makeState()
  const ex = createToolExecutor({
    getState: function () { return st },
    applyAction: async function () { return { ok: false, error: 'timeout' } },
    signal: new AbortController().signal,
  })
  const r = await ex.call('write_sql', { sql: 'select 3' })
  assert.equal(r.ok, false)
  assert.equal(st.tabs[0].sql, 'select 1')
})

test('工具：run_sql 拒绝写操作，不调用执行器', async function () {
  const st = makeState()
  let called = 0
  const ex = createToolExecutor({
    getState: function () { return st },
    runSql: async function () { called++; return { ok: true } },
    signal: new AbortController().signal,
  })
  const r = await ex.call('run_sql', { sql: 'drop table x' })
  assert.equal(r.ok, false)
  assert.equal(called, 0)
})

test('工具：run_sql 成功时回显结果并同步副本', async function () {
  const st = makeState()
  const actions = []
  const ex = createToolExecutor({
    getState: function () { return st },
    runSql: async function () { return { ok: true, finish: 'ok', executeId: 'e1', result: { columnNameList: ['a'], list: [[1], [2]], total: 2 }, log: '' } },
    applyAction: async function (a) { actions.push(a); return { ok: true } },
    signal: new AbortController().signal,
  })
  const r = await ex.call('run_sql', {})
  assert.equal(r.ok, true)
  assert.equal(r.data.total, 2)
  assert.equal(st.tabs[0].result.total, 2)
  assert.equal(actions[0].kind, 'set_result')
})

test('工具：list_metadata 调用元数据依赖并裁剪', async function () {
  const st = makeState()
  const ex = createToolExecutor({
    getState: function () { return st },
    metadata: async function (kind) {
      assert.equal(kind, 'tables')
      return { ok: true, data: { rows: [{ name: 'dm_sale', schemaId: 9, tableId: 1 }] } }
    },
    signal: new AbortController().signal,
  })
  const r = await ex.call('list_metadata', { kind: 'tables', schemaId: 9 })
  assert.equal(r.ok, true)
  assert.equal(r.data.items[0].name, 'dm_sale')
})

test('工具：TOOL_DEFS 都是标准 object schema', function () {
  assert.equal(TOOL_DEFS.length >= 4, true)
  for (const t of TOOL_DEFS) {
    assert.equal(typeof t.name, 'string')
    assert.equal(t.parameters.type, 'object')
    assert.equal(typeof t.parameters.properties, 'object')
    assert.equal(Array.isArray(t.parameters.required), true)
  }
})
