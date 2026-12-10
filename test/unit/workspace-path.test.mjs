// 单测：工作台文件路径 / 迁移选择 / 对话历史（plugin/src/workspace-store.js）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { safeWorkbenchId, safeFileName, wsDir, wsExt, pickLatestSession, listWorkspace, saveWorkspace, readWorkspace, loadChat, saveChat, ensureWorkbench } from '../../plugin/src/workspace-store.js'

test('safeWorkbenchId 只保留安全字符', function () {
  assert.equal(safeWorkbenchId('default'), 'default')
  assert.equal(safeWorkbenchId('../evil'), 'evil')
  assert.equal(safeWorkbenchId('a/b c'), 'abc')
  assert.equal(safeWorkbenchId(''), 'default')
})

test('safeFileName 去掉路径分隔符与目录穿越', function () {
  assert.equal(safeFileName('1'), '1')
  assert.equal(safeFileName('../x'), '_x')
  assert.equal(safeFileName('a/b'), 'a_b')
})

test('wsDir / wsExt 按 workbench 隔离', async function () {
  const root = await mkdtemp(join(tmpdir(), 'yh-olap-ws-'))
  const old = process.env.YH_OLAP_WORKSPACE_ROOT
  process.env.YH_OLAP_WORKSPACE_ROOT = root
  try {
    assert.equal(wsDir('default', 'sql'), join(root, 'default', 'sql'))
    assert.equal(wsDir('default', 'params'), join(root, 'default', 'params'))
    assert.equal(wsExt('sql'), '.sql')
    assert.equal(wsExt('params'), '.json')
    await saveWorkspace('default', 'sql', '1', 'select 1')
    const r = await readWorkspace('default', 'sql', '1')
    assert.equal(r.ok, true)
    assert.equal(r.content, 'select 1')
    const list = await listWorkspace('default')
    assert.equal(list.sql.length, 1)
  } finally {
    if (old === undefined) delete process.env.YH_OLAP_WORKSPACE_ROOT
    else process.env.YH_OLAP_WORKSPACE_ROOT = old
    await rm(root, { recursive: true, force: true })
  }
})

test('pickLatestSession 选最新且有 SQL 的旧会话', function () {
  const latest = pickLatestSession([
    { name: 's1', mtime: 100, hasSql: true },
    { name: 's2', mtime: 300, hasSql: true },
    { name: 's3', mtime: 900, hasSql: false },
    { name: 'default', mtime: 999, hasSql: true },
  ])
  assert.equal(latest.name, 's2')
  assert.equal(pickLatestSession([]), null)
})

test('ensureWorkbench 把最近旧会话迁到 default，不删旧文件', async function () {
  const root = await mkdtemp(join(tmpdir(), 'yh-olap-mig-'))
  const old = process.env.YH_OLAP_WORKSPACE_ROOT
  process.env.YH_OLAP_WORKSPACE_ROOT = root
  try {
    await mkdir(join(root, 'old-a', 'sql'), { recursive: true })
    await mkdir(join(root, 'old-a', 'params'), { recursive: true })
    await writeFile(join(root, 'old-a', 'sql', '1.sql'), 'select 1', 'utf8')
    await writeFile(join(root, 'old-a', 'params', '1.json'), JSON.stringify({ __name: '老标签' }), 'utf8')
    await ensureWorkbench('default')
    const migrated = await readFile(join(root, 'default', 'sql', '1.sql'), 'utf8')
    assert.equal(migrated, 'select 1')
    const list = await listWorkspace('default')
    assert.equal(list.sql[0].displayName, '老标签')
    assert.equal(await readFile(join(root, 'old-a', 'sql', '1.sql'), 'utf8'), 'select 1')
  } finally {
    if (old === undefined) delete process.env.YH_OLAP_WORKSPACE_ROOT
    else process.env.YH_OLAP_WORKSPACE_ROOT = old
    await rm(root, { recursive: true, force: true })
  }
})

test('chat 历史持久化与过滤', async function () {
  const root = await mkdtemp(join(tmpdir(), 'yh-olap-chat-'))
  const old = process.env.YH_OLAP_WORKSPACE_ROOT
  process.env.YH_OLAP_WORKSPACE_ROOT = root
  try {
    await saveChat('default', [
      { id: '1', role: 'user', text: 'hi' },
      { id: '2', role: 'assistant', text: 'hello' },
      { id: '3', role: 'system', text: 'drop' },
      { id: '4', role: 'assistant', text: '' },
    ])
    const list = await loadChat('default')
    assert.deepEqual(list.map(function (m) { return m.id }), ['1', '2'])
  } finally {
    if (old === undefined) delete process.env.YH_OLAP_WORKSPACE_ROOT
    else process.env.YH_OLAP_WORKSPACE_ROOT = old
    await rm(root, { recursive: true, force: true })
  }
})
