// 验证工作台 DSH Agent 运行时（隔离实例 + fake LLM，不联网、不碰真实 ~/.dsh）。
// 覆盖：隐藏 Session、每标签独立历史、工具桥（read_workspace/write_sql ack）、
// 重启 resume、侧栏不可见所需的 workspace 记录不变。
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { delimiter, join } from 'node:path'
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
// fake LLM 每次模型请求落一行 JSON（模型切换 / 工具收窄断言用），放在隔离 HOME 下。
const FAKE_LOG = join(HOME, 'fake-llm-calls.jsonl')

// DSH 0.3.0 认证：dsh 启动后 stdout 打印 "?token=<TOKEN>"，GET 该 URL 返回 303 +
// Set-Cookie: dsh-auth-<authority-hash>=…；之后所有 /api/* 都必须带这个 cookie
// （无 cookie → 401）。Node 内置 fetch 不保存 cookie，所以手动解析 303 的 set-cookie，
// 后续请求放进 cookie 请求头。
let authCookie = ''
// 最近一次启动进程的 stdout/stderr（模型切换失败等会 console.error 到这里）。
let serverOutput = ''

// dsh CLI 不在 PATH 是常态（0.3.0 可能装在临时目录）：DSH_BIN > PATH > 常见安装位置。
function resolveDshBin() {
  if (process.env.DSH_BIN) return process.env.DSH_BIN
  for (const dir of String(process.env.PATH || '').split(delimiter)) {
    if (!dir) continue
    const cand = join(dir, 'dsh')
    if (existsSync(cand)) return cand
  }
  const cands = ['/tmp/dsh030/node_modules/.bin/dsh', join(homedir(), '.local/bin/dsh'), '/usr/local/bin/dsh']
  for (const cand of cands) if (existsSync(cand)) return cand
  throw new Error('找不到 dsh CLI：设 DSH_BIN=/path/to/dsh（0.3.0 实测 /tmp/dsh030/node_modules/.bin/dsh）')
}
const DSH_BIN = resolveDshBin()

let passed = 0
let failed = 0
function ok(name) { passed++; console.log('  PASS  ' + name) }
function bad(name, detail) { failed++; console.log('  FAIL  ' + name + (detail ? '  [' + detail + ']' : '')) }
function assert(cond, name, detail) { if (cond) ok(name); else bad(name, detail) }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

function authHeaders() {
  const headers = Object.assign({}, RPC_HEADERS)
  if (authCookie) headers.cookie = authCookie
  return headers
}

async function rpc(method, args) {
  const res = await fetch(BASE + '/api/yh-olap/rpc', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ method: method, args: args || {} }) })
  const body = await res.json()
  return { status: res.status, body: body }
}

async function ack(id, data) {
  const res = await fetch(BASE + '/api/yh-olap/chat/ack', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ id: id, ok: true, data: data || {}, error: '' }) })
  return res.json()
}

async function runChat(tabId, message) {
  const res = await fetch(BASE + '/api/yh-olap/chat', {
    method: 'POST', headers: authHeaders(),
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

async function waitToken(getOutput, child) {
  for (let i = 0; i < 120; i++) {
    if (child && child.exitCode !== null) break
    const m = getOutput().match(/token=([A-Za-z0-9_-]+)/)
    if (m) return m[1]
    await sleep(250)
  }
  return ''
}

// GET /?token=… → 303 + Set-Cookie dsh-auth-<hash>=…；把这个 cookie 记下来给后续请求用。
async function exchangeToken(token) {
  const res = await fetch(BASE + '/?token=' + encodeURIComponent(token), { redirect: 'manual' })
  if (res.status !== 303) throw new Error('token 交换期望 303，实际 ' + res.status)
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || '']
  for (const raw of list) {
    const m = /^(dsh-auth-[^=;\s]+=[^;]+)/.exec(String(raw || ''))
    if (m) return m[1]
  }
  throw new Error('token 交换没有返回 dsh-auth cookie')
}

async function setupProfile() {
  await rm(HOME, { recursive: true, force: true })
  await rm(WS, { recursive: true, force: true })
  await rm(FAKE_LOG, { force: true })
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
  authCookie = ''
  serverOutput = ''
  const child = spawn(DSH_BIN, ['--profile', PROFILE, '--port', String(PORT), '--no-open'], {
    env: Object.assign({}, process.env, { DSH_HOME: HOME, YH_OLAP_WORKSPACE_ROOT: WS, YH_OLAP_FAKE_LLM: '1', YH_OLAP_FAKE_LLM_LOG: FAKE_LOG }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', function (d) { out += String(d); serverOutput += String(d) })
  child.stderr.on('data', function (d) { out += String(d); serverOutput += String(d) })
  const token = await waitToken(function () { return out }, child)
  if (!token) throw new Error('等不到 dsh 启动 token；输出：' + out.slice(-1200))
  authCookie = await exchangeToken(token)
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) break
    let status = 0
    let text = ''
    try {
      const res = await fetch(BASE + '/api/yh-olap/rpc', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ method: 'no.such.method', args: {} }) })
      status = res.status
      text = await res.text()
    } catch (e) { /* 连接还没起来，继续等 */ }
    // 401 = 认证 cookie 没被接受；404 但 body 不是插件处理器（"not found"）= 插件路由还没挂上。
    if (status === 401) throw new Error('认证 cookie 被拒绝（401）')
    if (status === 404 && text.indexOf('no handler') >= 0) return child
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

// fake LLM 记录的模型请求（provider/model/tools）；文件不存在时返回空数组。
async function readFakeCalls() {
  let text = ''
  try { text = await readFile(FAKE_LOG, 'utf8') } catch (e) { return [] }
  return text.split('\n').filter(Boolean).map(function (line) {
    try { return JSON.parse(line) } catch (e) { return null }
  }).filter(Boolean)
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

    // 工具收窄：隐藏 Agent 的模型请求只能看到工作台 4 个工具（coding/bash/MCP/CUA 均不可见）。
    const WORKBENCH_TOOLS = ['read_workspace', 'write_sql', 'run_sql', 'list_metadata']
    const sortedWorkbenchTools = WORKBENCH_TOOLS.slice().sort()
    const isWorkbenchOnly = function (call) {
      const names = Array.isArray(call.tools) ? call.tools.slice().sort() : []
      return names.length === sortedWorkbenchTools.length && sortedWorkbenchTools.every(function (n, i) { return names[i] === n })
    }
    const calls1 = await readFakeCalls()
    const agentCalls1 = calls1.filter(function (c) { return Array.isArray(c.tools) && c.tools.length > 0 })
    const firstTools = agentCalls1.length ? agentCalls1[0].tools.slice().sort() : []
    assert(agentCalls1.length > 0, 'fake LLM 记录到 Agent 模型请求', String(calls1.length))
    assert(firstTools.indexOf('cua_run_code') < 0, '工具收窄：模型请求不含 CUA cua_run_code', JSON.stringify(firstTools))
    assert(
      isWorkbenchOnly({ tools: firstTools }),
      '工具收窄：模型只看到工作台 4 个工具（不含 cua_run_code）',
      JSON.stringify(firstTools),
    )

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

    const callsBeforeRestart = (await readFakeCalls()).length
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
    const resumedCalls = (await readFakeCalls()).slice(callsBeforeRestart)
    assert(
      resumedCalls.length > 0 && resumedCalls.every(isWorkbenchOnly),
      '重启后模型仍只看到工作台 4 个工具（不含 cua_run_code）',
      JSON.stringify(resumedCalls.map(function (c) { return c.tools })),
    )

    // 模型切换：工作台选择 fake provider/model 后，下一轮 Agent 模型请求必须用新 route
    //（0.3.0 唯一有效路径 agent.model.select；旧的 agent/request 覆盖已删除）。
    const beforeSwitch = (await readFakeCalls()).length
    const sel = await rpc('chat.selectModel', { workbenchId: 'default', provider: 'yh-olap-fake', model: 'fake-selected' })
    assert(sel.body && sel.body.ok === true, 'chat.selectModel 接受 fake provider/model', JSON.stringify(sel.body).slice(0, 200))
    const ev5 = await runChat(1, '换模型后再回答一次')
    const end5 = ev5.find(function (e) { return e.type === 'done' })
    assert(!!end5 && /假模型回复：第4轮/.test(end5.message.text), '换模型后的回合拿到回复', end5 && end5.message && end5.message.text)
    assert(!ev5.find(function (e) { return e.type === 'error' }), '换模型回合无 error 事件')
    const switched = (await readFakeCalls()).slice(beforeSwitch)
    const switchedAgentCalls = switched.filter(function (c) { return Array.isArray(c.tools) && c.tools.length > 0 })
    assert(
      switchedAgentCalls.length > 0 && switchedAgentCalls.every(isWorkbenchOnly),
      '换模型后模型仍只看到工作台 4 个工具（不含 cua_run_code）',
      JSON.stringify(switchedAgentCalls.map(function (c) { return c.tools })),
    )
    assert(
      switchedAgentCalls.length > 0 && switchedAgentCalls.every(function (c) { return c.provider === 'yh-olap-fake' && c.model === 'fake-selected' }),
      'agent.model.select 生效：下一轮模型请求用新 provider/model',
      JSON.stringify(switchedAgentCalls.map(function (c) { return c.provider + '/' + c.model })),
    )

    const logText = await readFile(join(HOME, 'dsh.log'), 'utf8').catch(function () { return '' })
    assert(logText.indexOf('agent chat route failed') < 0, 'Host 无 agent 运行异常')
    assert(serverOutput.indexOf('工作台模型切换失败') < 0, '模型切换过程无 select 异常日志', serverOutput.slice(-600))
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
