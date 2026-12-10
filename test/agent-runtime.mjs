// 验证工作台 DSH Agent 运行时（隔离实例 + fake LLM，不联网、不碰真实 ~/.dsh）。
// 覆盖：隐藏 Session、每标签独立历史、工具桥（read_workspace/write_sql ack）、
// 重启 resume、侧栏不可见所需的 workspace 记录不变。
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const PLUGIN = join(REPO, 'plugin')
const FAKE = join(REPO, 'test/fixtures/fake-llm')
const HOME = join(tmpdir(), 'yh-olap-agent-test-home')
const WS = join(tmpdir(), 'yh-olap-agent-test-ws')
const PROFILE = 'agent-test'
const PORT = 5292
const BASE = 'http://127.0.0.1:' + PORT
const RPC_HEADERS = { 'content-type': 'application/json', 'x-yh-olap-rpc': '1' }
const TAG = 'agent-runtime'

let passed = 0
let failed = 0
function ok(name) { passed++; console.log('  PASS  ' + name) }
function bad(name, detail) { failed++; console.log('  FAIL  ' + name + (detail ? '  [' + detail + ']' : '')) }
function assert(cond, name, detail) { if (cond) ok(name); else bad(name, detail) }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

async function rpc(method, args) {
  const res = await fetch(BASE + '/api/yh-olap/rpc', { method: 'POST', headers: RPC_HEADERS, body: JSON.stringify({ method: method, args: args || {} }) })
  const body = await res.json()
  return { status: res.status, body: body }
}

async function ack(id, data) {
  const res = await fetch(BASE + '/api/yh-olap/chat/ack', { method: 'POST', headers: RPC_HEADERS, body: JSON.stringify({ id: id, ok: true, data: data || {}, error: '' }) })
  return res.json()
}

async function runChat(tabId, message) {
  const res = await fetch(BASE + '/api/yh-olap/chat', {
    method: 'POST', headers: RPC_HEADERS,
    body: JSON.stringify({ workbenchId: 'default', tabId: String(tabId), message: message, state: { activeTab: tabId, tabs: [{ id: tabId, name: 'Tab' + tabId, engine: '2', dsId: 2, sql: 'select 1' }] } }),
  })
  if (!res.ok || !res.body) throw new Error('chat HTTP ' + res.status)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const events = []
  for (;;) {
    const step = await reader.read()
    if (step.done) break
    buf += dec.decode(step.value, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const data = frame.split('\n').filter(function (l) { return l.indexOf('data:') === 0 }).map(function (l) { return l.slice(5).trim() }).join('\n')
      if (!data) continue
      let ev = null
      try { ev = JSON.parse(data) } catch (e) { continue }
      events.push(ev)
      if (ev.type === 'action') {
        // 模拟真实前端：应用动作后 ack；写 SQL 的 tabId 由客户端决定。
        await ack(ev.id, { tabId: tabId })
      }
    }
  }
  return events
}

async function waitToken(logPath, child) {
  for (let i = 0; i < 120; i++) {
    if (child && child.exitCode !== null) break
    try {
      const text = await readFile(logPath, 'utf8')
      const m = text.match(/token=([A-Za-z0-9_-]+)/)
      if (m) return m[1]
    } catch (e) { /* not created yet */ }
    await sleep(250)
  }
  return ''
}

async function setupProfile() {
  await rm(HOME, { recursive: true, force: true })
  await rm(WS, { recursive: true, force: true })
  await mkdir(join(HOME, 'profiles', PROFILE), { recursive: true })
  await mkdir(join(HOME, 'storages'), { recursive: true })
  await mkdir(WS, { recursive: true })
  for (const name of ['settings.yaml', '.credentials.yaml']) {
    const src = join(homedir(), '.dsh', name)
    if (existsSync(src)) await copyFile(src, join(HOME, name))
  }
  await writeFile(join(HOME, 'profiles', PROFILE, 'package.json'), JSON.stringify({
    name: 'dsh-profile-' + PROFILE,
    private: true,
    dependencies: { 'dsh-yh-olap-workstation': 'link:' + PLUGIN, 'yh-olap-test-fake-llm': 'link:' + FAKE },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-yh-olap-workstation', 'yh-olap-test-fake-llm'] } },
  }, null, 2))
  await writeFile(join(HOME, 'profiles', PROFILE, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\nminimumReleaseAge: 0\n')
  await writeFile(join(HOME, 'profiles', PROFILE, 'cordis.yml'), '[]\n')
  const wid = randomUUID()
  const now = new Date().toISOString()
  await writeFile(join(HOME, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [wid], archivedSessionIds: [] },
    tables: { workspaces: { [wid]: { path: WS, title: 'agent test', sessionIds: [], createdAt: now, updatedAt: now } } },
  }, null, 2))
  const install = spawn('pnpm', ['install', '--silent'], { cwd: join(HOME, 'profiles', PROFILE), stdio: 'ignore' })
  const code = await new Promise(function (resolve) { install.on('exit', resolve) })
  if (code !== 0) throw new Error('profile pnpm install failed')
  return wid
}

async function startServer() {
  const child = spawn('dsh', ['--profile', PROFILE, '--port', String(PORT), '--no-open'], {
    env: Object.assign({}, process.env, { DSH_HOME: HOME, YH_OLAP_WORKSPACE_ROOT: WS, YH_OLAP_FAKE_LLM: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', function (d) { out += String(d) })
  child.stderr.on('data', function (d) { out += String(d) })
  for (let i = 0; i < 120; i++) {
    try { const res = await fetch(BASE + '/api/yh-olap/rpc', { method: 'POST', headers: RPC_HEADERS, body: JSON.stringify({ method: 'no.such.method', args: {} }) }); if (res.status === 404) return child } catch (e) { /* retry */ }
    if (child.exitCode !== null) break
    await sleep(250)
  }
  throw new Error('server not ready; output: ' + out.slice(-1200))
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return
  try { child.kill('SIGTERM') } catch (e) { /* ignore */ }
  await new Promise(function (resolve) {
    const t = setTimeout(function () { try { child.kill('SIGKILL') } catch (e) { /* ignore */ } resolve() }, 5000)
    child.on('exit', function () { clearTimeout(t); resolve() })
  })
}

async function listSessionDirs() {
  const root = join(HOME, 'sessions')
  const out = []
  try {
    const fs = await import('node:fs/promises')
    const top = await fs.readdir(root, { withFileTypes: true })
    for (const d of top) {
      if (!d.isDirectory()) continue
      if (d.name === '_no-cwd') {
        for (const c of await fs.readdir(join(root, d.name), { withFileTypes: true })) if (c.isDirectory()) out.push('_no-cwd/' + c.name)
      } else {
        for (const c of await fs.readdir(join(root, d.name), { withFileTypes: true })) if (c.isDirectory()) out.push(d.name + '/' + c.name)
      }
    }
  } catch (e) { /* no sessions dir yet */ }
  return out.sort()
}

async function main() {
  console.log('== setup isolated profile ==')
  await setupProfile()
  let child = await startServer()
  try {
    const boot1 = await rpc('chat.bootstrap', { workbenchId: 'default', tabId: '1' })
    assert(boot1.body && boot1.body.ok && boot1.body.runtime === 'agent', 'bootstrap tab1 走 agent 运行时', JSON.stringify(boot1.body).slice(0, 300))
    assert(Array.isArray(boot1.body.messages) && boot1.body.messages.length === 0, 'tab1 初始历史为空')

    const ev1 = await runChat(1, '__TOOL__ 先读一下当前工作区')
    const toolStarts = ev1.filter(function (e) { return e.type === 'tool' && e.phase === 'start' })
    const toolEnds = ev1.filter(function (e) { return e.type === 'tool' && e.phase === 'end' })
    const end1 = ev1.find(function (e) { return e.type === 'done' })
    assert(!!ev1.find(function (e) { return e.type === 'start' }), 'SSE start')
    assert(toolStarts.length === 1 && toolStarts[0].name === 'read_workspace', '模型可调用 read_workspace', JSON.stringify(toolStarts))
    assert(toolEnds.length === 1 && toolEnds[0].ok === true, 'read_workspace 工具执行成功', JSON.stringify(toolEnds))
    assert(!!end1 && end1.message && /假模型回复：第1轮/.test(end1.message.text), '助手拿到模型文本', end1 && end1.message && end1.message.text)
    assert(end1.message.tools && end1.message.tools.length === 1, 'done 消息带工具摘要')
    assert(!ev1.find(function (e) { return e.type === 'error' }), '无 error 事件')

    const boot1b = await rpc('chat.bootstrap', { workbenchId: 'default', tabId: '1' })
    assert(boot1b.body.messages.length === 2, 'tab1 历史从 DSH Session 恢复（2 条）', String(boot1b.body.messages.length))
    assert(boot1b.body.messages[0].role === 'user' && boot1b.body.messages[0].text.indexOf('[当前工作台]') < 0, '历史用户消息已剥离状态块前缀', boot1b.body.messages[0].text)

    const ev2 = await runChat(2, '你好，只回复文字')
    const end2 = ev2.find(function (e) { return e.type === 'done' })
    assert(!!end2 && /假模型回复：第1轮/.test(end2.message.text), 'tab2 独立回合成功', end2 && end2.message && end2.message.text)
    const boot2 = await rpc('chat.bootstrap', { workbenchId: 'default', tabId: '2' })
    assert(boot2.body.messages.length === 2 && /假模型回复/.test(boot2.body.messages[1].text), 'tab2 独立历史', JSON.stringify(boot2.body.messages))
    const boot1c = await rpc('chat.bootstrap', { workbenchId: 'default', tabId: '1' })
    assert(boot1c.body.messages.length === 2, 'tab2 回合不污染 tab1 历史', String(boot1c.body.messages.length))

    // write_sql 动作 ack 桥
    const ev3 = await runChat(1, '__WRITE__ 把结果写入新 SQL')
    const action = ev3.find(function (e) { return e.type === 'action' })
    const end3 = ev3.find(function (e) { return e.type === 'done' })
    assert(!!action && action.action && action.action.kind === 'set_sql', 'write_sql 发出 set_sql action', action && JSON.stringify(action.action).slice(0, 200))
    assert(!!end3 && end3.message && /假模型回复：第2轮/.test(end3.message.text), '写入后模型继续回复', end3 && end3.message && end3.message.text)
    const boot1d = await rpc('chat.bootstrap', { workbenchId: 'default', tabId: '1' })
    assert(boot1d.body.messages.length === 4, '写 SQL 回合后 tab1 历史 4 条', String(boot1d.body.messages.length))

    // 会话映射与隐藏特征
    const settings = JSON.parse(await readFile(join(WS, 'default', 'settings.json'), 'utf8'))
    assert(settings.agents && settings.agents['1'] && settings.agents['2'] && settings.agents['1'].sessionId !== settings.agents['2'].sessionId, 'settings.agents 保存每标签独立 sessionId')
    const dirs = await listSessionDirs()
    const hidden = dirs.filter(function (d) { return d.indexOf('_no-cwd/olap-wb-default-') === 0 })
    assert(hidden.length === 2, '两个隐藏 Agent Session 在 _no-cwd 下', dirs.join(','))
    assert(!dirs.some(function (d) { return /^--/.test(d) }), '未注册到 workspace 的 session 不落 workspace 会话目录', dirs.join(','))
    const wsStore = JSON.parse(await readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
    const wsRow = Object.values(wsStore.tables.workspaces)[0]
    assert(Array.isArray(wsRow.sessionIds) && wsRow.sessionIds.length === 0, 'workspace.sessionIds 仍为空（侧栏不会列出）', JSON.stringify(wsRow.sessionIds))

    await stopServer(child)
    child = await startServer()
    const boot1e = await rpc('chat.bootstrap', { workbenchId: 'default', tabId: '1' })
    assert(boot1e.body.messages.length === 4, '重启后 tab1 历史 resume', String(boot1e.body.messages.length))
    const dirs2 = await listSessionDirs()
    const hidden2 = dirs2.filter(function (d) { return d.indexOf('_no-cwd/olap-wb-default-') === 0 })
    assert(hidden2.length === 2, '重启后未新建重复会话', dirs2.join(','))
    const ev4 = await runChat(1, '继续')
    const end4 = ev4.find(function (e) { return e.type === 'done' })
    assert(!!end4 && /假模型回复：第3轮/.test(end4.message.text), '重启后继续对话', end4 && end4.message && end4.message.text)

    const logText = await readFile(join(HOME, 'dsh.log'), 'utf8').catch(function () { return '' })
    assert(logText.indexOf('agent chat route failed') < 0, 'Host 无 agent 运行异常')
  } finally {
    await stopServer(child)
  }
  console.log('\n' + TAG + ': ' + passed + ' passed, ' + failed + ' failed')
  if (failed > 0) process.exitCode = 1
}

main().catch(function (e) {
  console.error(e && e.stack || e)
  process.exitCode = 1
})
