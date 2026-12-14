// test/tool-case-0.2.0.mjs —— 工作台助手工具的 **真实 DSH 校验器** 用例
// （0.3.0 起优先用 /tmp/dsh030 的 dsh-tools；找不到再回退系统安装）
//
// 旧版校验的是全局 `olap` 模型工具；2.0 起助手工具由插件自己执行、不注册到 ctx.tools，
// 因此这里改为校验：
//   1) 真实 plugin/src/host.js 在桩 ctx 上能 apply，并注册 4 条 exact 路由；
//   2) 走插件自己的 RPC 处理器调用 chat.bootstrap / ws.workspace.list；
//   3) TOOL_DEFS 的 JSON Schema 能被 DSH 真实发布包的 assertSupportedJsonSchema 接受；
//   4) 只读 SQL 校验的关键边界。
//
// 安全性：工作区重定向到临时目录（YH_OLAP_WORKSPACE_ROOT），不碰用户真实 ~/.yh-olap/workspace。
//
// 用法：node test/tool-case-0.2.0.mjs
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))

function resolveDshPkgsDir() {
  if (process.env.DSH_ROOT) return join(process.env.DSH_ROOT, 'node_modules/@deepseek-ai')
  // DSH 0.3.0 优先：本轮实测的 0.3.0-rc.1 临时安装（校验器口径与运行时一致）。
  const dsh030 = process.env.DSH030_ROOT || '/tmp/dsh030'
  const preferred = join(dsh030, 'node_modules/@deepseek-ai')
  if (existsSync(join(preferred, 'dsh-tools/package.json'))) return preferred
  const bin = process.env.DSH_BIN || 'dsh'
  try {
    const which = execSync(`command -v ${bin}`, { encoding: 'utf8' }).trim()
    const real = execSync(`node -e "console.log(require('fs').realpathSync(process.argv[1]))" "${which}"`, { encoding: 'utf8' }).trim()
    const dshDir = dirname(dirname(real))
    if (existsSync(join(dshDir, 'node_modules/@deepseek-ai/dsh-tools'))) return join(dshDir, 'node_modules/@deepseek-ai')
  } catch (e) { /* fall through */ }
  const cands = [
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai',
    join(process.env.HOME || '', '.local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'),
    '/usr/local/lib/node_modules/@deepseek-ai',
    join(process.env.HOME || '', '.local/lib/node_modules/@deepseek-ai'),
  ]
  const hit = cands.find((r) => existsSync(join(r, 'dsh-tools/package.json')))
  if (!hit) throw new Error('找不到 DSH 运行时包目录（可用 DSH_ROOT=<dsh 安装目录> 指定）')
  return hit
}

const DSH = resolveDshPkgsDir()
// 版本要读 @deepseek-ai/dsh 包本身；DSH 包目录的上一层可能是包装工程（如 /tmp/dsh030@1.0.0）。
function readInstalledDshVersion(pkgsDir) {
  try { return JSON.parse(readFileSync(join(pkgsDir, 'dsh/package.json'), 'utf8')).version } catch (e) { /* fall through */ }
  try { return JSON.parse(readFileSync(join(dirname(dirname(pkgsDir)), 'package.json'), 'utf8')).version } catch (e) { return '?' }
}
const dshVer = readInstalledDshVersion(DSH)
console.log('# DSH 运行时包目录 = ' + DSH + '（dsh@' + dshVer + '）')

const out = []
const say = (s) => { out.push(s); console.log(s) }
const j = (v) => JSON.stringify(v)
let failures = 0
const pass = (name) => say('  PASS  ' + name)
const fail = (name, detail) => { failures++; say('  FAIL  ' + name + (detail ? ' :: ' + detail : '')) }

const TMP_WS = mkdtempSync(join(tmpdir(), 'yh-olap-toolcase-'))
process.env.YH_OLAP_WORKSPACE_ROOT = TMP_WS
say('# 临时工作区 = ' + TMP_WS)

// ---------- 1. 装载真实 host.js 到桩 ctx ----------
const hostMod = await import(pathToFileURL(REPO + '/plugin/src/host.js').href)
say('export.name   = ' + hostMod.name)
say('export.inject = ' + j(hostMod.inject))
const routes = new Map()
// 假 LLM / 默认模型服务：验证 chat.models / selectModel / bootstrap 的工作台模型选择链路。
const FAKE_PROVIDERS = [{ id: 'fake-provider', name: 'Fake Provider' }]
const FAKE_MODELS = [{ provider: 'fake-provider', id: 'fake-small', name: 'Fake Small' }, { provider: 'fake-provider', id: 'fake-big', name: 'Fake Big' }]
const fakeLlm = {
  listProviders: () => FAKE_PROVIDERS,
  listModels: async () => FAKE_MODELS,
  resolveModelInfo: async (provider, model) => {
    const m = FAKE_MODELS.find((x) => x.provider === provider && x.id === model)
    if (!m) throw new Error('unknown model')
    return { provider: provider, id: model, name: m.name }
  },
}
const fakeDefaultModel = { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-small' }) }
const ctx = {
  get: (name) => (name === 'llm' ? fakeLlm : name === 'agentDefaultModel' ? fakeDefaultModel : null),
  inject: () => { /* 可选服务不注入，与「服务未到」等价 */ },
  on: () => () => {},
  logger: { warn: (...a) => say('  [ctx.logger.warn] ' + a.map(String).join(' ')), info: () => {}, error: () => {}, debug: () => {} },
  webServer: { register: (r) => { routes.set(r.path, r.handler); return () => {} } },
}
try {
  hostMod.apply(ctx, {})
  pass('apply() 未抛')
} catch (e) {
  fail('apply() 抛错', String(e && e.message))
}
const expectedRoutes = ['/api/yh-olap/rpc', '/api/yh-olap/chat', '/api/yh-olap/chat/ack', '/api/yh-olap/chat/stop']
for (const r of expectedRoutes) {
  if (routes.has(r)) pass('注册路由 ' + r)
  else fail('缺少路由 ' + r)
}

async function rpc(method, args) {
  const handler = routes.get('/api/yh-olap/rpc')
  const req = Readable.from([Buffer.from(JSON.stringify({ method, args }), 'utf8')])
  req.method = 'POST'
  req.socket = { remoteAddress: '127.0.0.1' }
  req.headers = { host: '127.0.0.1:5304', 'x-yh-olap-rpc': '1', 'content-type': 'application/json' }
  let status = 0, text = ''
  const res = { writeHead: (s) => { status = s }, end: (b) => { text = b == null ? '' : String(b) } }
  await handler(req, res)
  let body = null
  try { body = JSON.parse(text) } catch (e) { body = text }
  return { status, body }
}

// ---------- 2. 插件自己的 RPC 处理器 ----------
const R1 = await rpc('chat.bootstrap', { workbenchId: 'default' })
if (R1.status === 200 && R1.body && R1.body.ok === true && Array.isArray(R1.body.messages)) pass('chat.bootstrap → 200 ok + messages[]')
else fail('chat.bootstrap 异常', j(R1))

const R2 = await rpc('ws.workspace.list', { workbenchId: 'default' })
if (R2.status === 200 && R2.body && R2.body.ok === true && Array.isArray(R2.body.sql)) pass('ws.workspace.list → 200 ok + sql[]')
else fail('ws.workspace.list 异常', j(R2))

const R3 = await rpc('olap.mode.get', {})
if (R3.status === 404) pass('已删除的 olap.mode.get → 404')
else fail('olap.mode.get 仍存在', j(R3))

const M1 = await rpc('chat.models', { workbenchId: 'default' })
if (M1.status === 200 && M1.body && M1.body.ok === true && Array.isArray(M1.body.models) && M1.body.models.length === 2 && M1.body.selected === null) pass('chat.models → 2 个模型 + 未显式选择')
else fail('chat.models 异常', j(M1))
const M2 = await rpc('chat.selectModel', { workbenchId: 'default', provider: 'fake-provider', model: 'fake-big' })
if (M2.status === 200 && M2.body && M2.body.ok === true && M2.body.model && M2.body.model.model === 'fake-big') pass('chat.selectModel → 保存 fake-big')
else fail('chat.selectModel 异常', j(M2))
const M3 = await rpc('chat.models', { workbenchId: 'default' })
if (M3.body && M3.body.selected && M3.body.selected.model === 'fake-big' && M3.body.selected.valid === true) pass('chat.models 回读已选模型')
else fail('chat.models 未回读选择', j(M3))
const M4 = await rpc('chat.bootstrap', { workbenchId: 'default' })
if (M4.body && M4.body.model === 'Fake Big' && M4.body.modelSelection && M4.body.modelSelection.model === 'fake-big') pass('chat.bootstrap 使用工作台已选模型')
else fail('chat.bootstrap 未使用已选模型', j(M4))
const M5 = await rpc('chat.selectModel', { workbenchId: 'default', provider: 'fake-provider', model: 'no-such' })
if (M5.body && M5.body.ok === false) pass('chat.selectModel 拒绝不可用模型')
else fail('chat.selectModel 未拒绝不可用模型', j(M5))
const M6 = await rpc('chat.resetModel', { workbenchId: 'default' })
if (M6.body && M6.body.ok === true) pass('chat.resetModel → 恢复默认')
else fail('chat.resetModel 异常', j(M6))

// 浏览器侧授权边界：evil Origin / 缺自定义头 / 伪造 Host 都必须 403。
const handler = routes.get('/api/yh-olap/rpc')
async function rawRpc(headers) {
  const req = Readable.from([Buffer.from(JSON.stringify({ method: 'chat.bootstrap', args: {} }), 'utf8')])
  req.method = 'POST'
  req.socket = { remoteAddress: '127.0.0.1' }
  req.headers = headers
  let status = 0, text = ''
  const res = { writeHead: (s) => { status = s }, end: (b) => { text = b == null ? '' : String(b) } }
  await handler(req, res)
  return { status, body: text }
}
const G1 = await rawRpc({ host: '127.0.0.1:5304', 'x-yh-olap-rpc': '1', origin: 'https://evil.example', 'content-type': 'text/plain' })
if (G1.status === 403) pass('evil Origin 简单请求 → 403')
else fail('evil Origin 未被拒绝', j(G1))
const G2 = await rawRpc({ host: '127.0.0.1:5304', 'content-type': 'application/json' })
if (G2.status === 403) pass('缺 x-yh-olap-rpc → 403')
else fail('缺自定义头未被拒绝', j(G2))
const G3 = await rawRpc({ host: 'evil.example:5304', 'x-yh-olap-rpc': '1', 'content-type': 'application/json' })
if (G3.status === 403) pass('伪造 Host → 403')
else fail('伪造 Host 未被拒绝', j(G3))

// ---------- 3. 真实 DSH 校验器校验助手工具 schema ----------
const T = await import(pathToFileURL(DSH + '/dsh-tools/lib/index.js').href)
say('  dsh-tools 导出命中：' + j(['assertSupportedJsonSchema', 'validateJsonSchemaValue'].filter((k) => typeof T[k] === 'function')))
const { TOOL_DEFS, checkReadOnly } = await import(pathToFileURL(REPO + '/plugin/src/assistant-tools.js').href)
for (const def of TOOL_DEFS) {
  try {
    T.assertSupportedJsonSchema(def.parameters)
    pass('schema 被真实 DSH 断言器接受：' + def.name)
  } catch (e) {
    fail('schema 被拒：' + def.name, String(e && e.message))
  }
}

// ---------- 4. 只读 SQL 边界 ----------
const roCases = [
  ['select 1', true],
  ['with a as (select 1) select * from a', true],
  ['drop table t', false],
  ['select * from t; delete from t', false],
  ['insert into t select 1', false],
  ["select 'delete from t'", true],
]
for (const [sql, want] of roCases) {
  const got = checkReadOnly(sql).ok === want
  if (got) pass('只读校验：' + j(sql) + ' → ' + want)
  else fail('只读校验不符合预期：' + j(sql) + ' 期望 ' + want)
}

// ---------- 5. 临时工作区清理 ----------
rmSync(TMP_WS, { recursive: true, force: true })
say('')
say('# 汇总')
say('  用例总判定 = ' + (failures ? ('HAS FAIL (' + failures + ')') : 'ALL PASS'))
process.exit(failures ? 1 : 0)
