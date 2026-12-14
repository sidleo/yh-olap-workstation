// yh-olap 工作台插件 Host 半（plain ESM，Node 端，独立实现）。
// 职责：网络/认证/OLAP API 代理 + 单工作区本地持久化（sql/params/chat）+
//       工作台助手：默认走隐藏 DSH Agent（每 OLAP 标签一个 Session）；可用
//       YH_OLAP_ASSISTANT_RUNTIME=classic 回退插件自有 LLM 工具循环。
// 客户端 RPC 统一 POST /api/yh-olap/rpc；助手走 POST /api/yh-olap/chat（SSE）。

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises'
import { dirname } from 'node:path'
import { homedir } from 'node:os'

import { WORKBENCH_ID, ensureWorkbench, listWorkspace, saveWorkspace, readWorkspace, removeWorkspace, loadChat, saveChat, safeWorkbenchId, loadSettings, saveSettings } from './workspace-store.js'
import { createToolExecutor, TOOL_DEFS } from './assistant-tools.js'
import { runChatTurn, resolveRoute, resolveSelectedRoute, resolveModelOption, listModelOptions, buildSystemPrompt, directWikiTools, toolLabel } from './assistant.js'
import { createAgentAssistant } from './agent-assistant.js'
import { applySqlOp } from './shared/workbench-state.js'

export const name = 'yh-olap-workstation'
export const inject = ['webServer']

const HOME = homedir()
const ACCOUNTS_PATH = HOME + '/.config/yh_bigdata/accounts.json'
const SESSION_PATH = HOME + '/.config/yh_bigdata/session.json'
const CONFIG_PATH = HOME + '/.config/yh_bigdata/config.json'
const BASE_OLAP = 'https://prokongbigdata.yonghui.cn/yh-olap-web'
const MAGPIE_BASE = 'https://prokongbigdata.yonghui.cn/yh-magpie-bridge-manager'
const TTL_MS = 6 * 3600 * 1000

let jsidCache = ''
let orgCache = ''
let accountCache = ''
let accountsCache = null
let paramIdSeq = 0
// 助手运行时：每个工作台同时只允许一个 turn；存最近一次模型状态。
const activeChats = new Map()
const modelStatus = { ok: null, error: null }
const PLUGIN_SESSION_ID = 'dsh-yh-olap-workbench-' + Math.random().toString(36).slice(2, 10)

async function readJson(path, fallback) {
  try {
    const txt = await readFile(path, 'utf8')
    return JSON.parse(txt)
  } catch (e) { return fallback }
}
async function writeJson(path, obj) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 })
  try { await chmod(path, 0o600) } catch (e) { /* best effort */ }
}

async function loginAccount(acc) {
  const code = [
    "from yhlogin import Yhlogin",
    "from yhlogin.service import Olap",
    "import sys,json",
    "r=Yhlogin().login(sys.argv[1],sys.argv[2],sys.argv[3],Olap)",
    "print(json.dumps({'js':r.get('jsessionid') or ''}))",
  ].join(';')
  const out = await new Promise((resolve) => {
    const child = spawn('python3', ['-c', code, acc.username, acc.password, acc.otp_key || ''])
    let so = ''
    child.stdout.on('data', (c) => { so += c.toString('utf8') })
    child.on('error', () => resolve(''))
    child.on('close', () => resolve(so.trim()))
  })
  try { return JSON.parse(out).js || '' } catch (e) { return '' }
}


async function loadAccounts() {
  let acc = await readJson(ACCOUNTS_PATH, null)
  if (!acc || !Array.isArray(acc.accounts)) {
    const legacy = await readJson(HOME + '/.config/yhlogin/accounts.json', null)
    if (legacy && Array.isArray(legacy.accounts)) {
      acc = { current: legacy.current || '', accounts: legacy.accounts }
    } else {
      acc = { current: '', accounts: [] }
    }
  }
  accountsCache = acc
  return acc
}
function getAccount(username) {
  if (!accountsCache) return undefined
  if (username) return accountsCache.accounts.find((a) => a.username === username)
  const cur = accountsCache.current
  return accountsCache.accounts.find((a) => a.username === cur) || accountsCache.accounts[0]
}
async function saveAccounts(acc) {
  await writeJson(ACCOUNTS_PATH, acc)
  accountsCache = acc
}

async function doLogin(username) {
  await loadAccounts()
  const acc = getAccount(username)
  if (!acc) return { ok: false, error: 'no account; configure one first' }
  const js = await loginAccount(acc)
  if (!js) return { ok: false, error: 'login failed for ' + acc.username }
  jsidCache = js
  const cfg = await readJson(CONFIG_PATH, null)
  orgCache = (acc && acc.org) || (cfg && cfg.default_org) || ''
  accountCache = acc.username
  await writeJson(SESSION_PATH, { jsessionid: js, username: acc.username, org: orgCache, login_time: Date.now() / 1000 })
  return { ok: true, cached: false, jsid: js, org: orgCache, username: acc.username }
}

async function ensureAuth(preferAccount) {
  if (jsidCache && !preferAccount) return { ok: true, cached: true, jsid: jsidCache, org: orgCache, username: accountCache }
  const sess = await readJson(SESSION_PATH, null)
  if (!preferAccount && sess && sess.jsessionid && sess.login_time && (Date.now() / 1000 - sess.login_time) * 1000 < TTL_MS) {
    jsidCache = sess.jsessionid
    const cfg = await readJson(CONFIG_PATH, null)
    orgCache = (sess && sess.org) || (cfg && cfg.default_org) || ''
    accountCache = (sess && sess.username) || ''
    return { ok: true, cached: true, jsid: jsidCache, org: orgCache, username: accountCache }
  }
  return doLogin(preferAccount)
}

// normalize params to runSql's real format: a JSON string of
// [{id:number, key, type:1, value:string}]. The server parseInt()s `id`.
function normParams(p) {
  let arr = []
  if (Array.isArray(p)) arr = p.slice()
  else if (p && typeof p === 'object') arr = Object.keys(p).map((k) => ({ key: k, value: p[k] }))
  arr = arr.map((it, i) => ({
    id: (typeof it.id === 'number' && isFinite(it.id) && it.id >= 0 && it.id <= 2147483647) ? Math.floor(it.id) : (++paramIdSeq),
    key: String(it.key === undefined ? 'p' + i : it.key),
    type: (typeof it.type === 'number' ? it.type : 1),
    value: (it.value === undefined || it.value === null) ? '' : String(it.value),
  }))
  return arr
}
// ===== WORKSTATION: Session 参数（hive 虚拟参数）=====
// 原版 olap（olap-web）的「Session 参数」弹窗：每行 {key,value} 带勾选，**只有勾选行生效**；
// 提交 runSql 时聚合为对象 {key: value} 放进 executeConfigs 字段（原版无勾选行时该字段不带）。
// 这里同时接受数组形态（[{key,value,selected}]，面板直传）与对象形态（模型直传 {key:value}）。
function normExecuteConfigs(ec) {
  if (!ec) return null
  const out = {}
  let n = 0
  if (Array.isArray(ec)) {
    ec.forEach(function (it) {
      if (!it || !it.selected) return
      const k = (it.key === undefined || it.key === null) ? '' : String(it.key)
      if (!k) return
      out[k] = (it.value === undefined || it.value === null) ? '' : String(it.value)
      n++
    })
  } else if (typeof ec === 'object') {
    Object.keys(ec).forEach(function (k) {
      if (!k) return
      out[k] = (ec[k] === undefined || ec[k] === null) ? '' : String(ec[k])
      n++
    })
  }
  return n ? out : null
}

// 面板标签上的 Session 参数摘要（olap state 用）：只显示勾选行
function sessNote(t) {
  const m = normExecuteConfigs(t && t.sessionConfigs)
  if (!m) return ''
  return ' session=' + JSON.stringify(m)
}

function runSqlBody(payload) {
  return {
    sql: payload.sql,
    engine: payload.engine,
    dsId: payload.dsId,
    params: normParams(payload.params),
    // 无勾选项时沿用旧的空对象（服务端一直接受），有勾选才带真实 map
    executeConfigs: normExecuteConfigs(payload.executeConfigs) || {},
  }
}

// ---- curl 执行 ----
function curlRun(argv, bodyStdin, timeoutSec, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve({ exitCode: -1, out: Buffer.alloc(0), err: 'aborted', aborted: true }); return }
    const child = spawn('curl', argv)
    let out = Buffer.alloc(0)
    let err = ''
    let settled = false
    let onAbort = null
    const done = (res) => { if (!settled) { settled = true; if (onAbort && signal) signal.removeEventListener('abort', onAbort); resolve(res) } }
    onAbort = signal ? () => { try { child.kill('SIGKILL') } catch (e) { /* ignore */ } done({ exitCode: -1, out, err: 'aborted', aborted: true }) } : null
    if (signal && onAbort) signal.addEventListener('abort', onAbort)
    const killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} done({ exitCode: -1, out, err: 'timeout' }) }, (timeoutSec + 10) * 1000)
    child.stdout.on('data', (c) => { out = Buffer.concat([out, c]) })
    child.stderr.on('data', (c) => { err += c.toString('utf8') })
    child.on('error', (e) => { clearTimeout(killTimer); done({ exitCode: -1, out, err: String(e && e.message) }) })
    child.on('close', (code) => { clearTimeout(killTimer); done({ exitCode: code === null ? -1 : code, out, err }) })
    child.stdin.on('error', () => {})
    if (bodyStdin !== undefined) child.stdin.write(bodyStdin)
    child.stdin.end()
  })
}

// ---- OLAP HTTP 请求 ----
async function req(spec) {
  if (spec.signal && spec.signal.aborted) return { ok: false, aborted: true, error: '已取消' }
  if (spec.auth !== false) await ensureAuth()
  if (spec.signal && spec.signal.aborted) return { ok: false, aborted: true, error: '已取消' }
  const base = spec.base || BASE_OLAP
  let url = base + spec.path
  if (spec.query) url += '?' + spec.query
  const argv = ['-sk', '--max-time', String(spec.timeout || 180)]
  if (spec.method && spec.method !== 'GET') argv.push('-X', spec.method)
  if (spec.auth !== false) {
    argv.push('-H', 'token: JSESSIONID=' + jsidCache)
    argv.push('-H', 'orgCode: ' + (orgCache || 'bgzt000004'))
  }
  argv.push('-H', 'Content-Type: application/json')
  if (spec.body !== undefined && spec.body !== null) argv.push('--data-binary', '@-')
  if (spec.binary) argv.push('-D', '-')
  argv.push(url)
  const stdinData = (spec.body !== undefined && spec.body !== null) ? JSON.stringify(spec.body) : undefined
  const r = await curlRun(argv, stdinData, spec.timeout || 180, spec.signal)
  if (r.aborted) return { ok: false, aborted: true, error: '已取消' }
  if (r.exitCode !== 0) {
    return { ok: false, httpError: 'exit ' + r.exitCode + (r.err ? ' : ' + r.err.slice(0, 500) : '') }
  }
  let payload = r.out
  if (spec.binary) {
    let cut = 0
    const sepCrlf = r.out.indexOf('\r\n\r\n')
    if (sepCrlf >= 0) cut = sepCrlf + 4
    else {
      const sepLf = r.out.indexOf('\n\n')
      if (sepLf >= 0) cut = sepLf + 2
    }
    const headText = r.out.slice(0, cut).toString('utf8')
    payload = r.out.slice(cut)
    // 下载接口在「文件未生成/生成失败」时返回 JSON（如 {"code":"001","message":"文件生成状态未正确完成。[3]"}），
    // 且不带 Content-Disposition——不能当文件存下来（否则会落一个 .xlsx 后缀的 JSON 报错）。
    const ctype = /content-type:\s*([^\r\n]+)/i.exec(headText)
    if (ctype && /json/i.test(ctype[1])) {
      try {
        const j = JSON.parse(payload.toString('utf8'))
        return { ok: false, error: j.message || j.msg || ('download failed: ' + (j.code || 'unknown')) }
      } catch (e) { /* 非 JSON 正文，按二进制继续 */ }
    }
    const cd = /content-disposition:\s*[^;\r\n]*;\s*filename\*?=(?:"([^"]*)"|([^;\r\n]+))/i.exec(headText)
      || /filename=(?:"([^"]*)"|([^;\r\n]+))/i.exec(headText)
    let fn = ''
    if (cd) {
      fn = (cd[1] !== undefined ? cd[1] : cd[2]).trim()
      try { fn = decodeURIComponent(fn.replace(/^UTF-8''/i, '')) } catch {}
    }
    return { ok: true, base64: payload.toString('base64'), filename: fn }
  }
  const text = payload.toString('utf8')
  try {
    const j = JSON.parse(text)
    if (j && typeof j === 'object') {
      if (j.data !== undefined) {
        if (j.code !== undefined && j.code !== '0000000') {
          return { ok: false, error: j.message || ('code ' + j.code), body: j }
        }
        return { ok: true, data: j.data, raw: text }
      }
      return { ok: false, error: j.message || 'empty response', body: j }
    }
    return { ok: true, data: j, raw: text }
  } catch (e) {
    return { ok: false, error: 'bad json: ' + text.slice(0, 300) }
  }
}

async function delay(ms) { await new Promise((r) => setTimeout(r, ms)) }

async function runSqlFull(payload, timeoutSec, signal) {
  const sec = timeoutSec || 300
  if (signal && signal.aborted) return { ok: false, aborted: true, error: '已取消' }
  const sub = await req({ path: '/sql/manager/runSql', method: 'POST', body: runSqlBody(payload), timeout: 60, signal: signal })
  if (sub.aborted) return { ok: false, aborted: true, error: '已取消' }
  if (!sub.ok) return sub
  const executeId = sub.data && sub.data.executeId
  if (!executeId) return { ok: false, error: 'no executeId in runSql response' }
  const deadline = Date.now() + sec * 1000
  let state = { finish: 'run' }
  let logText = ''
  let lastErr = ''
  const abortKill = async function () {
    try { await req({ path: '/cluster/manager/killJob', method: 'POST', body: { requestId: executeId, engine: payload.engine, dsId: payload.dsId }, timeout: 10 }) } catch (e) { /* ignore */ }
  }
  while (Date.now() < deadline) {
    if (signal && signal.aborted) { abortKill(); return { ok: false, executeId, aborted: true, error: '已取消', finish: 'cancel' } }
    const st = await req({ path: '/sql/manager/checkState', method: 'POST', body: { requestId: executeId }, timeout: 30, signal: signal })
    if (st.aborted) { abortKill(); return { ok: false, executeId, aborted: true, error: '已取消', finish: 'cancel' } }
    if (!st.ok) { lastErr = st.error || 'checkState failed'; break }
    const d = st.data || {}
    state = d
    const lg = await req({ path: '/sql/manager/getLogResult', method: 'POST', body: { requestId: executeId }, timeout: 30, signal: signal })
    if (lg.aborted) { abortKill(); return { ok: false, executeId, aborted: true, error: '已取消', finish: 'cancel' } }
    if (lg.ok && lg.data) logText = (lg.data.data !== undefined ? lg.data.data : '') || ''
    if (d.finish === 'ok' || d.finish === 'error') break
    await delay(1500)
  }
  let result = null
  if (state.finish === 'ok') {
    // getSqlResult 在 finish=ok 后可能 isReady 仍是 'run'，结果未就绪返回空；轮询直到 ready 或超时
    const rDeadline = Date.now() + 12000
    while (Date.now() < rDeadline) {
      if (signal && signal.aborted) return { ok: false, executeId, aborted: true, error: '已取消', finish: 'cancel' }
      const r = await req({ path: '/sql/manager/getSqlResult', method: 'POST', body: { requestId: executeId, pageNo: 1, pageSize: 200 }, timeout: 60, signal: signal })
      if (r.aborted) return { ok: false, executeId, aborted: true, error: '已取消', finish: 'cancel' }
      if (r.ok && r.data && (r.data.isReady === 'ok' || (r.data.list && r.data.list.length))) { result = r.data; break }
      if (!r.ok) { lastErr = r.error || 'getSqlResult failed'; break }
      await delay(1500)
    }
  }
  return { ok: true, executeId, finish: state.finish, errMsg: state.errMsg || lastErr, log: logText, result }
}

// ===== WORKSTATION: 下载文件命名 =====
// 统一为 `olap-<引擎名>-<id><服务端后缀>`；后缀取服务端 Content-Disposition 里的文件名，
// 不硬编码扩展名（服务端给什么就用什么）。引擎名与面板展示一致：hive/impala/ck/doris。
const ENGINE_LABEL = { 1: 'hive', 2: 'impala', 3: 'ck', 4: 'doris' }
function downloadName(engine, id, serverName) {
  const ext = (/(\.[A-Za-z0-9]+)\s*$/.exec(String(serverName || '')) || [])[1] || ''
  return 'olap-' + (ENGINE_LABEL[Number(engine)] || ('engine' + engine)) + '-' + id + ext
}

const handles = {
  'olap.accounts.list': async () => {
    const acc = await loadAccounts()
    return { ok: true, current: acc.current, accounts: acc.accounts.map((a) => ({ username: a.username, alias: a.alias || a.username, org: a.org || '' })) }
  },
  'olap.accounts.save': async (args) => {
    const acc = await loadAccounts()
    const i = acc.accounts.findIndex((a) => a.username === args.username)
    // 已存在账号：未提供的字段（尤其 password/otp_key）必须保留旧值，
    // 否则保存昵称/org 会把密码清空导致切换失败。
    const prev = i >= 0 ? acc.accounts[i] : {}
    const entry = {
      username: args.username,
      password: (args.password !== undefined && args.password !== null) ? args.password : (prev.password || ''),
      otp_key: (args.otp_key !== undefined && args.otp_key !== null) ? args.otp_key : (prev.otp_key || ''),
      org: (args.org !== undefined && args.org !== null) ? args.org : (prev.org || ''),
      alias: (args.alias !== undefined && args.alias !== null) ? args.alias : (prev.alias || args.username),
    }
    if (i >= 0) acc.accounts[i] = entry
    else acc.accounts.push(entry)
    acc.current = args.makeCurrent ? args.username : acc.current
    await saveAccounts(acc)
    return { ok: true }
  },
  'olap.accounts.remove': async (args) => {
    const acc = await loadAccounts()
    acc.accounts = acc.accounts.filter((a) => a.username !== args.username)
    if (acc.current === args.username) acc.current = acc.accounts.length ? acc.accounts[0].username : ''
    await saveAccounts(acc)
    return { ok: true }
  },
  'olap.login': async (args) => {
    const username = args && args.username
    if (username) {
      const acc = await loadAccounts()
      if (acc.current !== username) { acc.current = username; await saveAccounts(acc) }
      return doLogin(username)
    }
    return ensureAuth()
  },
  'olap.datasource': async () => req({ path: '/metadata/olap/support/dataSource', method: 'GET', timeout: 30 }),
  'olap.schemas': async (args) => req({ path: '/metadata/source/' + args.dsId + '/schema?force=true&engine=' + args.engine, method: 'GET', timeout: 30 }),
  'olap.tables': async (args) => req({ path: '/metadata/source/schema/' + args.schemaId + '/table?force=true&pageSize=100&currPage=1&engine=' + args.engine, method: 'GET', timeout: 60 }),
  'olap.columns': async (args) => req({ path: '/metadata/source/schema/' + args.schemaId + '/table/' + args.tableId + '/column?force&engine=' + args.engine, method: 'GET', timeout: 60 }),
  'olap.submit': async (args) => {
    const p = args.payload || {}
    return req({ path: '/sql/manager/runSql', method: 'POST', body: runSqlBody(p), timeout: 60 })
  },
  'olap.state': async (args) => req({ path: '/sql/manager/checkState', method: 'POST', body: { requestId: args.requestId }, timeout: 30 }),
  'olap.result': async (args) => req({ path: '/sql/manager/getSqlResult', method: 'POST', body: { requestId: args.requestId, pageNo: args.pageNo || 1, pageSize: Math.min(args.pageSize || 200, 200) }, timeout: 60 }),
  'olap.log': async (args) => req({ path: '/sql/manager/getLogResult', method: 'POST', body: { requestId: args.requestId }, timeout: 30 }),
  'olap.kill': async (args) => req({ path: '/cluster/manager/killJob', method: 'POST', body: { requestId: args.requestId, engine: args.engine, dsId: args.dsId }, timeout: 30 }),
  'olap.run': async (args) => runSqlFull(args.payload || {}, args.timeoutSec),
  'olap.history': async (args) => req({ path: '/sql/manager/queryHisSqlResult', method: 'POST', body: { pageNum: args.pageNum || 1, pageSize: Math.min(args.pageSize || 20, 100), sqlKeywords: args.sqlKeywords }, timeout: 30 }),
  'olap.history.fast': async (args) => {
    // 历史结果快速下载（≤1000 条）：olapResultSimple/{requestId}，命名 olap-<引擎>-<查询id>.<服务端后缀>
    const rr = await req({ path: '/download/olapResultSimple/' + args.requestId, method: 'GET', binary: true, timeout: 120 })
    if (rr.ok) rr.filename = downloadName(args.engine, args.requestId, rr.filename)
    return rr
  },
  'olap.history.order': async (args) => {
    // 历史全量下载 = 提交下载工单（engine: 1=hive, 2=impala），后续到下载页下载
    const rr = await req({ path: '/approval/createSkipDownloadOrder', method: 'PUT', body: { requestId: args.requestId, engine: Number(args.engine) }, timeout: 30 })
    return rr
  },
  'olap.collect.tree': async () => req({ path: '/user/collect/getAllModelTree', method: 'GET', timeout: 30 }),
  'olap.collect.dirs': async () => req({ path: '/user/collect/getDir', method: 'GET', timeout: 30 }),
  'olap.collect.create': async (args) => req({ path: '/user/collect/createNode', method: 'POST', body: args.node, timeout: 30 }),
  'olap.collect.rename': async (args) => req({ path: '/user/collect/rename/' + args.id + '/' + encodeURIComponent(args.newName), method: 'GET', timeout: 30 }),
  'olap.collect.delete': async (args) => req({ path: '/user/collect/deleteNode/' + args.id, method: 'GET', timeout: 30 }),
  'olap.collect.update': async (args) => req({ path: '/user/collect/updateNode', method: 'POST', body: args.patch, timeout: 30 }),
  'olap.download.create': async (args) => {
    if (args.kind === 'skip') return req({ path: '/approval/createSkipDownloadOrder', method: 'PUT', body: { requestId: args.requestId, engine: args.engine }, timeout: 30 })
    if (args.kind === 'middle') return req({ path: '/approval/createMiddleDownloadOrder', method: 'PUT', body: { requestId: args.requestId }, timeout: 30 })
    return req({ path: '/approval/createOrder', method: 'PUT', body: { querySql: args.querySql, requestId: args.requestId, engine: args.engine }, timeout: 30 })
  },
  'olap.download.list': async (args) => req({ path: '/approval/searchSubmitOrder?pageNum=' + (args.pageNum || 1) + '&pageSize=' + (args.pageSize || 20) + '&sortOrder=DESC&sortField=id', method: 'POST', body: {}, timeout: 30 }),
  'olap.download.detail': async (args) => req({ path: '/approval/detail?approvalId=' + args.approvalId, method: 'GET', timeout: 30 }),
  'olap.download.file': async (args) => {
    const orderId = args.id || args.approvalId
    if (!orderId) return { ok: false, error: 'missing download order id' }
    const detail = await req({ path: '/approval/detail?approvalId=' + orderId, method: 'GET', timeout: 30 })
    if (!detail.ok) return detail
    const d = detail.data || {}
    const engine = String(d.engine !== undefined && d.engine !== null ? d.engine : args.engine)
    // 命名 olap-<引擎>-<任务id>.<服务端后缀>：服务端 CD 名是下载时刻的纯时间戳（如 1787823661881.xlsx），
    // 且 magpie 的 fileName 参数会被服务端忽略，故不再自造名字、也不再传 fileName。
    const named = (rr) => { if (rr.ok) rr.filename = downloadName(engine, orderId, rr.filename); return rr }
    if (engine === '1') {
      return named(await req({ path: '/download/olapResult/' + (d.requestId || ''), method: 'GET', binary: true, timeout: 300 }))
    }
    const dlRid = d.downLoadRequestId || d.requestId || ''
    return named(await req({ path: '/open/api/downloadToExcel?requestId=' + encodeURIComponent(dlRid), base: MAGPIE_BASE, method: 'GET', binary: true, timeout: 300 }))
  },
  'olap.download.refresh': async (args) => req({ path: '/download/refresh', method: 'POST', body: { downloadId: args.downloadId }, timeout: 30 }),
}

// ===== 工作区持久化（单工作区 default；旧 per-session 目录首次打开时自动迁移最近一份）=====
const wsHandlers = {
  'ws.workspace.list': async (args) => {
    const wid = safeWorkbenchId(args && (args.workbenchId || args.sessionId))
    await ensureWorkbench(wid)
    return listWorkspace(wid)
  },
  'ws.workspace.save': async (args) => saveWorkspace(safeWorkbenchId(args && (args.workbenchId || args.sessionId)), args.kind, args.name, args.content),
  'ws.workspace.read': async (args) => readWorkspace(safeWorkbenchId(args && (args.workbenchId || args.sessionId)), args.kind, args.name),
  'ws.workspace.remove': async (args) => removeWorkspace(safeWorkbenchId(args && (args.workbenchId || args.sessionId)), args.kind, args.name),
}

// ===== 助手对话：历史 / 清空 / 状态 =====
let hostCtx = null
let agentAssistant = null
// 默认走隐藏 DSH Agent；只有显式 classic 才回退插件自有循环（便于线上热回退）。
const ASSISTANT_RUNTIME = String(process.env.YH_OLAP_ASSISTANT_RUNTIME || 'agent').toLowerCase()
function agentAssistantActive() {
  if (!agentAssistant || ASSISTANT_RUNTIME === 'classic') return false
  try { return !!hostCtx.get('agents') && !!hostCtx.get('sessionPersistence') } catch (e) { return false }
}
function assistantTabId(body) {
  const raw = body && body.tabId !== undefined ? body.tabId : (body && body.state ? body.state.activeTab : undefined)
  return raw === undefined || raw === null ? 'active' : String(raw)
}
// 模型目录缓存：避免每次打开助手都遍历全部 provider；显式 refresh 可绕过。
let modelCatalogCache = { at: 0, value: null }
async function modelCatalog(force) {
  if (!force && modelCatalogCache.value && Date.now() - modelCatalogCache.at < 60000) return modelCatalogCache.value
  const value = await listModelOptions(hostCtx)
  modelCatalogCache = { at: Date.now(), value: value }
  return value
}
const chatHandlers = {
  'chat.bootstrap': async (args) => {
    const wid = safeWorkbenchId(args && (args.workbenchId || args.sessionId))
    const settings = await loadSettings(wid)
    const route = hostCtx ? await resolveSelectedRoute(hostCtx, settings.model) : null
    const def = hostCtx ? resolveRoute(hostCtx) : null
    let messages = []
    let runtime = 'classic'
    if (agentAssistantActive()) {
      try {
        const boot = await agentAssistant.bootstrap(wid, assistantTabId(args))
        messages = boot && Array.isArray(boot.messages) ? boot.messages : []
        runtime = 'agent'
      } catch (e) {
        return { ok: false, error: 'DSH Agent 会话初始化失败：' + String((e && e.message) || e).slice(0, 300) }
      }
    } else {
      messages = await loadChat(wid)
    }
    return {
      runtime: runtime,
      ok: true,
      messages: messages,
      model: route ? route.label : null,
      modelSelection: settings.model || null,
      defaultModel: def ? { provider: def.provider, model: def.model, label: def.label } : null,
      modelOk: modelStatus.ok,
      modelError: modelStatus.error,
    }
  },
  'chat.models': async (args) => {
    const wid = safeWorkbenchId(args && (args.workbenchId || args.sessionId))
    if (!hostCtx) return { ok: false, error: 'host 未就绪' }
    const settings = await loadSettings(wid)
    const catalog = await modelCatalog(!!(args && args.refresh))
    const def = resolveRoute(hostCtx)
    let selected = null
    if (settings.model && settings.model.provider && settings.model.model) {
      const route = await resolveModelOption(hostCtx, settings.model)
      selected = route
        ? { provider: route.provider, model: route.model, label: route.label, valid: true }
        : { provider: String(settings.model.provider), model: String(settings.model.model), label: String(settings.model.model), valid: false }
    }
    return {
      ok: true,
      providers: catalog.providers,
      models: catalog.models,
      selected: selected,
      defaultModel: def ? { provider: def.provider, model: def.model, label: def.label } : null,
    }
  },
  'chat.selectModel': async (args) => {
    const wid = safeWorkbenchId(args && (args.workbenchId || args.sessionId))
    if (!hostCtx) return { ok: false, error: 'host 未就绪' }
    if (activeChats.has(wid)) return { ok: false, error: '助手回复中，先停止或等本轮结束再切换模型' }
    const sel = args && args.provider && args.model ? { provider: String(args.provider), model: String(args.model) } : null
    if (!sel) return { ok: false, error: '缺少 provider/model' }
    const route = await resolveModelOption(hostCtx, sel)
    if (!route) return { ok: false, error: '模型不可用：' + sel.provider + '/' + sel.model }
    await saveSettings(wid, { model: { provider: route.provider, model: route.model } })
    modelStatus.ok = null
    modelStatus.error = null
    return { ok: true, model: { provider: route.provider, model: route.model, label: route.label } }
  },
  'chat.resetModel': async (args) => {
    const wid = safeWorkbenchId(args && (args.workbenchId || args.sessionId))
    if (activeChats.has(wid)) return { ok: false, error: '助手回复中，先停止再切换模型' }
    await saveSettings(wid, { model: null })
    modelStatus.ok = null
    modelStatus.error = null
    const def = hostCtx ? resolveRoute(hostCtx) : null
    return { ok: true, model: def ? { provider: def.provider, model: def.model, label: def.label } : null }
  },
  'chat.dropTab': async (args) => {
    const wid = safeWorkbenchId(args && (args.workbenchId || args.sessionId))
    const tabId = assistantTabId(args)
    if (agentAssistantActive()) {
      try { await agentAssistant.dropTab(wid, tabId) } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 300) } }
    }
    return { ok: true }
  },
  'chat.clear': async (args) => {
    const wid = safeWorkbenchId(args && (args.workbenchId || args.sessionId))
    if (agentAssistantActive()) {
      try { await agentAssistant.clear(wid, assistantTabId(args)) } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 300) } }
      return { ok: true }
    }
    await saveChat(wid, [])
    return { ok: true }
  },
}

const allHandlers = Object.assign({}, handles, wsHandlers, chatHandlers)

// ===== 助手 SSE 运行时 =====
const chatAcks = new Map() // actionId -> { resolve, timer }

function sseSend(res, event) {
  if (!res || res.writableEnded) return
  try { res.write('data: ' + JSON.stringify(event) + '\n\n') } catch (e) { /* client gone */ }
}

/** 发一个 action 并等客户端 ack（15s；客户端主线程繁忙/后台标签页可能较慢）。 */
function askClient(res, workbenchId, action, timeoutMs) {
  const id = 'act-' + randomUUID()
  return new Promise(function (resolve) {
    const timer = setTimeout(function () {
      chatAcks.delete(id)
      resolve({ ok: false, error: '客户端确认超时' })
    }, timeoutMs || 15000)
    chatAcks.set(id, {
      resolve: function (v) { clearTimeout(timer); chatAcks.delete(id); resolve(v || { ok: false }) },
      timer: timer,
    })
    sseSend(res, { type: 'action', id: id, workbenchId: workbenchId, action: action })
  })
}

async function executeWikiTool(ctx, name, args, signal) {
  const tools = ctx && typeof ctx.get === 'function' ? ctx.get('tools') : null
  if (!tools || typeof tools.execute !== 'function') return { ok: false, error: '知识库工具不可用' }
  const id = 'yh-olap:' + randomUUID()
  let batch
  try {
    batch = await tools.execute({ calls: [{ type: 'tool-call', id: id, name: name, arguments: JSON.stringify(args || {}) }], signal: signal })
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
  const entry = batch && Array.isArray(batch.results) ? batch.results.find(function (r) { return r && r.callId === id }) : null
  const result = entry && entry.result
  if (!result) return { ok: false, error: '知识库工具无返回' }
  if (result.isError) return { ok: false, error: String((result.error && result.error.message) || '知识库工具失败') }
  const value = result.value
  let text = ''
  if (typeof value === 'string') text = value
  else { try { text = JSON.stringify(value) } catch (e) { text = String(value) } }
  const summary = text.length > 4000 ? text.slice(0, 4000) + '…' : text
  return { ok: true, data: value, summary: summary }
}

async function runMetadata(kind, args) {
  const a = args || {}
  if (kind === 'datasources') return handles['olap.datasource']({})
  if (kind === 'schemas') {
    if (a.dsId === undefined || a.dsId === null) return { ok: false, error: 'schemas 需要 dsId' }
    return handles['olap.schemas']({ dsId: a.dsId, engine: a.engine || '2' })
  }
  if (kind === 'tables') {
    if (a.schemaId === undefined || a.schemaId === null) return { ok: false, error: 'tables 需要 schemaId' }
    return handles['olap.tables']({ schemaId: a.schemaId, engine: a.engine || '2' })
  }
  if (kind === 'columns') {
    if (a.schemaId === undefined || a.schemaId === null || a.tableId === undefined || a.tableId === null) return { ok: false, error: 'columns 需要 schemaId 与 tableId' }
    return handles['olap.columns']({ schemaId: a.schemaId, tableId: a.tableId, engine: a.engine || '2' })
  }
  return { ok: false, error: '未知元数据 kind: ' + kind }
}

async function runChatRoute(ctx, req, res, cors, body) {
  if (agentAssistantActive()) return runAgentChatRoute(ctx, req, res, cors, body)
  const wid = safeWorkbenchId(body && (body.workbenchId || body.sessionId))
  const message = String((body && body.message) || '').trim()
  const state = body && body.state && typeof body.state === 'object' ? body.state : { tabs: [], activeTab: 0 }
  if (!message) { replyJson(res, 400, { ok: false, error: '消息为空' }, cors); return }
  if (message.length > 32000) { replyJson(res, 400, { ok: false, error: '消息过长（上限 32000 字符）' }, cors); return }
  if (activeChats.has(wid)) { replyJson(res, 409, { ok: false, error: '上一条还在回复中，请稍候或先停止' }, cors); return }
  if (!hostCtx) { replyJson(res, 500, { ok: false, error: 'host 未就绪' }, cors); return }
  const abort = new AbortController()
  const entry = { abort: abort, res: res }
  activeChats.set(wid, entry)
  // 硬上限：模型/工具异常卡住时也要释放 SSE 与并发锁（AGENTS 承诺 180s）。
  const hardTimer = setTimeout(function () {
    try { sseSend(res, { type: 'error', error: '本轮超过 180 秒已自动停止', code: 'TIMEOUT' }) } catch (e) { /* ignore */ }
    try { abort.abort() } catch (e) { /* ignore */ }
  }, 180000)
  const clearHardTimer = function () { try { clearTimeout(hardTimer) } catch (e) { /* ignore */ } }
  const settings = await loadSettings(wid)
  const route = await resolveSelectedRoute(hostCtx, settings.model)
  const sseHeaders = Object.assign({
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'referrer-policy': 'no-referrer',
  }, cors || {})
  res.writeHead(200, sseHeaders)
  const emit = function (ev) { if (!abort.signal.aborted || ev.type === 'text' || ev.type === 'done') sseSend(res, ev) }
  if (res && typeof res.on === 'function') res.on('close', function () { if (!res.writableEnded) { try { abort.abort() } catch (e) { /* ignore */ } } clearHardTimer() })
  let streamedText = ''
  const emitText = function (delta) { streamedText += delta; emit({ type: 'text', text: delta }) }

  const history = await loadChat(wid)
  const userMsg = { id: randomUUID(), role: 'user', text: message, at: new Date().toISOString() }
  try { await saveChat(wid, history.concat([userMsg])) } catch (e) { /* ignore */ }
  if (!route) {
    const msg = '当前没有可用模型：请在 DeepSeek Harness 中配置默认模型后再试。'
    sseSend(res, { type: 'error', error: msg, code: 'NO_MODEL' })
    sseSend(res, { type: 'done', message: null, interrupted: true })
    clearHardTimer()
    activeChats.delete(wid)
    try { res.end() } catch (e) { /* ignore */ }
    return
  }
  emit({ type: 'start', model: route.label, provider: route.provider, modelId: route.model })
  let assistantMsg = null
  let failed = null
  try {
    const wikiDefs = directWikiTools(hostCtx)
    const toolDefs = TOOL_DEFS.concat(wikiDefs)
    const wikiNames = new Set(wikiDefs.map(function (d) { return d.name }))
    const turnState = JSON.parse(JSON.stringify(state))
    const toolExecutor = createToolExecutor({
      getState: function () { return turnState },
      applyAction: function (action) { return askClient(res, wid, action) },
      runSql: function (args) {
        return runSqlFull({ sql: args.sql, engine: args.engine, dsId: args.dsId, params: args.params, executeConfigs: args.executeConfigs }, args.timeoutSec, abort.signal)
      },
      metadata: function (kind, args) { return runMetadata(kind, args) },
      signal: abort.signal,
    })
    const executeTool = async function (name, args, signal) {
      if (wikiNames.has(name)) return executeWikiTool(hostCtx, name, args, signal)
      return toolExecutor.call(name, args)
    }
    const result = await runChatTurn({
      llm: hostCtx.get('llm'),
      route: route,
      system: buildSystemPrompt({ hasWiki: wikiDefs.length > 0, readOnly: true }),
      toolDefs: toolDefs,
      executeTool: executeTool,
      signal: abort.signal,
      emit: function (ev) { if (ev.type === 'text') emitText(ev.text || ''); else emit(ev) },
      sessionId: PLUGIN_SESSION_ID,
      history: history,
      state: turnState,
      message: message,
    })
    modelStatus.ok = true
    modelStatus.error = null
    assistantMsg = { id: randomUUID(), role: 'assistant', text: result.text, tools: result.toolSummaries, at: new Date().toISOString() }
  } catch (err) {
    const aborted = abort.signal.aborted || (err && err.code === 'ABORTED')
    if (!aborted) {
      modelStatus.ok = false
      modelStatus.error = String((err && err.message) || err).slice(0, 500)
    }
    if (streamedText.trim()) {
      assistantMsg = { id: randomUUID(), role: 'assistant', text: streamedText.trim(), at: new Date().toISOString(), interrupted: true }
    } else if (aborted) {
      // 无文本时也落一条痕迹，避免用户回来只看到自己的提问、以为助手没听见。
      assistantMsg = { id: randomUUID(), role: 'assistant', text: '（本轮回复已中断）', interrupted: true, at: new Date().toISOString() }
    } else {
      failed = String((err && err.message) || err).slice(0, 2000)
      assistantMsg = { id: randomUUID(), role: 'assistant', text: failed, isError: true, at: new Date().toISOString() }
    }
  }
  try {
    const now = await loadChat(wid)
    const base = now.filter(function (m) { return !(m && m.id === userMsg.id) })
    const next = base.concat([userMsg])
    if (assistantMsg) next.push(assistantMsg)
    await saveChat(wid, next)
  } catch (e) { /* ignore */ }
  if (failed) sseSend(res, { type: 'error', error: failed })
  clearHardTimer()
  sseSend(res, { type: 'done', message: assistantMsg, interrupted: abort.signal.aborted })
  activeChats.delete(wid)
  try { res.end() } catch (e) { /* ignore */ }
}


/** 隐藏 DSH Agent 版本的工作台一轮对话（SSE 协议与经典模式一致）。 */
async function runAgentChatRoute(ctx, req, res, cors, body) {
  const wid = safeWorkbenchId(body && (body.workbenchId || body.sessionId))
  const tabId = assistantTabId(body)
  const message = String((body && body.message) || '').trim()
  const state = body && body.state && typeof body.state === 'object' ? body.state : { tabs: [], activeTab: 0 }
  if (!message) { replyJson(res, 400, { ok: false, error: '消息为空' }, cors); return }
  if (message.length > 32000) { replyJson(res, 400, { ok: false, error: '消息过长（上限 32000 字符）' }, cors); return }
  if (activeChats.has(wid)) { replyJson(res, 409, { ok: false, error: '上一条还在回复中，请稍候或先停止' }, cors); return }
  if (!hostCtx) { replyJson(res, 500, { ok: false, error: 'host 未就绪' }, cors); return }
  const abort = new AbortController()
  const entry = { abort: abort, res: res, runtime: 'agent' }
  activeChats.set(wid, entry)
  const hardTimer = setTimeout(function () {
    try { sseSend(res, { type: 'error', error: '本轮超过 180 秒已自动停止', code: 'TIMEOUT' }) } catch (e) { /* ignore */ }
    try { abort.abort() } catch (e) { /* ignore */ }
  }, 180000)
  const clearHardTimer = function () { try { clearTimeout(hardTimer) } catch (e) { /* ignore */ } }
  const settings = await loadSettings(wid)
  const route = await resolveSelectedRoute(hostCtx, settings.model)
  const sseHeaders = Object.assign({
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'referrer-policy': 'no-referrer',
  }, cors || {})
  res.writeHead(200, sseHeaders)
  const emit = function (ev) { if (!abort.signal.aborted || ev.type === 'text' || ev.type === 'done') sseSend(res, ev) }
  if (res && typeof res.on === 'function') res.on('close', function () { if (!res.writableEnded) { try { abort.abort() } catch (e) { /* ignore */ } } clearHardTimer() })
  if (!route) {
    const msg = '当前没有可用模型：请在 DeepSeek Harness 中配置默认模型后再试。'
    sseSend(res, { type: 'error', error: msg, code: 'NO_MODEL' })
    sseSend(res, { type: 'done', message: null, interrupted: true })
    clearHardTimer()
    activeChats.delete(wid)
    try { res.end() } catch (e) { /* ignore */ }
    return
  }
  emit({ type: 'start', model: route.label, provider: route.provider, modelId: route.model, tabId: tabId })
  let failed = ''
  let assistantMsg = null
  let interrupted = false
  try {
    const result = await agentAssistant.runTurn({
      wid: wid, tabId: tabId, message: message, state: state,
      res: res, abort: abort, emit: emit,
    })
    assistantMsg = result.assistantMsg
    failed = result.failed || ''
    interrupted = !!result.interrupted
    if (!failed) { modelStatus.ok = true; modelStatus.error = null }
    else { modelStatus.ok = false; modelStatus.error = String(failed).slice(0, 500) }
  } catch (err) {
    console.error('[yh-olap] agent chat route failed:', (err && err.stack) || err)
    failed = String((err && err.message) || err).slice(0, 2000)
    modelStatus.ok = false
    modelStatus.error = failed.slice(0, 500)
    if (abort.signal.aborted) {
      interrupted = true
      assistantMsg = { id: randomUUID(), role: 'assistant', text: '（本轮回复已中断）', interrupted: true, at: new Date().toISOString() }
    } else {
      assistantMsg = { id: randomUUID(), role: 'assistant', text: failed, isError: true, at: new Date().toISOString() }
    }
  }
  if (failed) sseSend(res, { type: 'error', error: failed })
  clearHardTimer()
  sseSend(res, { type: 'done', message: assistantMsg, interrupted: interrupted || abort.signal.aborted, runtime: 'agent' })
  activeChats.delete(wid)
  try { res.end() } catch (e) { /* ignore */ }
}

function handleChatAck(body) {
  const id = body && body.id
  const rec = id ? chatAcks.get(id) : null
  if (!rec) return { ok: false, error: 'no pending action' }
  rec.resolve({ ok: body.ok !== false, data: body.data || {}, error: body.error || '' })
  return { ok: true }
}


// ===== WORKSTATION: RPC/SSE CORS（纵深防御，正常调用不跨源）=====
// client 一律用同源相对路径 /api/yh-olap/...：web 直连同源、认证走 DSH 的 dsh-auth cookie；
// 桌面 dsh-app://app 由协议代理把请求转发到本机 Host 并注入认证，同样是同源语义。
// 这里保留白名单 CORS（OPTIONS 预检 + 回显 ACAO）只作纵深防御，不依赖它工作。
// 白名单（大小写不敏感）：dsh-app://app；http(s):// 的 127.0.0.1 / localhost / [::1]（可带端口）。
// 只回显精确 origin，不发 access-control-allow-credentials。
const CORS_ALLOWED_ORIGIN = /^(?:dsh-app:\/\/app|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)$/i
// 跨站简单请求（text/plain 等）不会触发 CORS 预检，但无法携带自定义头；
// 因此所有非 OPTIONS 请求必须带 x-yh-olap-rpc: 1，配合 Origin / Host 校验形成浏览器侧授权边界。
const RPC_HEADER = 'x-yh-olap-rpc'
const ALLOWED_HOSTS = { '127.0.0.1': true, localhost: true, '::1': true, '[::1]': true }

function hostnameOf(host) {
  const h = String(host || '').trim().toLowerCase()
  if (!h) return ''
  if (h.charAt(0) === '[') { const i = h.indexOf(']'); return i > 0 ? h.slice(0, i + 1) : h }
  return h.split(':')[0]
}

/** 纯函数：Host 必须指向本机（防 DNS rebinding）。 */
function hostAllowed(request) {
  const host = request && request.headers ? request.headers.host : ''
  return !!ALLOWED_HOSTS[hostnameOf(host)]
}

/** 纯函数：Origin 缺省时留给自定义头兜底；有 Origin 则必须在白名单。 */
function originAllowed(request) {
  const origin = request && request.headers ? request.headers.origin : undefined
  if (origin === undefined || origin === null || origin === '') return true
  return typeof origin === 'string' && CORS_ALLOWED_ORIGIN.test(origin)
}

/** 纯函数：返回该请求应带的 CORS 响应头；无 Origin 或 origin 不在白名单时返回 null。 */
function corsHeadersFor(request) {
  const origin = request && request.headers ? request.headers.origin : undefined
  if (typeof origin !== 'string' || !CORS_ALLOWED_ORIGIN.test(origin)) return null
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-yh-olap-rpc',
    'access-control-max-age': '600',
    vary: 'Origin',
    'cache-control': 'no-store',
  }
}

/** 仅回环地址放行（浏览器同源请求）。 */
function isLoopbackRequest(request) {
  const address = request.socket && request.socket.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  return true
}
function replyJson(res, status, body, cors) {
  const headers = Object.assign({
    'content-type': 'application/json; charset=utf-8',
    'referrer-policy': 'no-referrer',
  }, cors || {})
  res.writeHead(status, headers)
  res.end(JSON.stringify(body))
}
async function readJsonBody(req2) {
  const chunks = []
  let size = 0
  for await (const chunk of req2) {
    size += chunk.length
    if (size > 16 * 1024 * 1024) return undefined
    chunks.push(chunk)
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined
  } catch {
    return undefined
  }
}

export function apply(ctx, _config) {
  hostCtx = ctx
  try {
    agentAssistant = createAgentAssistant({
      ctx: ctx,
      loadSettings: loadSettings,
      saveSettings: saveSettings,
      askClient: askClient,
      runSqlFull: runSqlFull,
      runMetadata: runMetadata,
    })
  } catch (e) { agentAssistant = null }
  const disposers = []
  const corsPreflight = function (req2, res) {
    const cors = corsHeadersFor(req2)
    if (!cors) { replyJson(res, 403, { ok: false, error: 'origin not allowed' }); return null }
    res.writeHead(204, cors)
    res.end()
    return cors
  }
  const guard = function (req2, res, methods) {
    const cors = corsHeadersFor(req2)
    if (req2.method === 'OPTIONS') return { handled: true, cors: corsPreflight(req2, res) }
    if (!isLoopbackRequest(req2)) { replyJson(res, 403, { ok: false, error: 'loopback-only' }, cors); return { handled: true } }
    if (!hostAllowed(req2)) { replyJson(res, 403, { ok: false, error: 'host not allowed' }, cors); return { handled: true } }
    if (!originAllowed(req2)) { replyJson(res, 403, { ok: false, error: 'origin not allowed' }, cors); return { handled: true } }
    const rpcHeader = req2.headers ? req2.headers[RPC_HEADER] : undefined
    if (rpcHeader !== '1') { replyJson(res, 403, { ok: false, error: 'missing rpc header' }, cors); return { handled: true } }
    if (methods.indexOf(req2.method) < 0) { replyJson(res, 405, { ok: false, error: 'method not allowed' }, cors); return { handled: true } }
    return { handled: false, cors: cors }
  }

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/api/yh-olap/rpc',
    handler: async (req2, res) => {
      const g = guard(req2, res, ['POST'])
      if (g.handled) return
      const cors = g.cors
      const body = await readJsonBody(req2)
      if (!body || typeof body.method !== 'string') { replyJson(res, 400, { ok: false, error: 'bad rpc body' }, cors); return }
      const fn = allHandlers[body.method]
      if (!fn) { replyJson(res, 404, { ok: false, error: 'no handler: ' + body.method }, cors); return }
      try {
        const result = await fn(body.args || {})
        replyJson(res, 200, result === undefined ? {} : result, cors)
      } catch (e) {
        replyJson(res, 200, { ok: false, error: String(e && e.message) }, cors)
      }
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/api/yh-olap/chat',
    handler: async (req2, res) => {
      const g = guard(req2, res, ['POST'])
      if (g.handled) return
      const body = await readJsonBody(req2)
      if (!body || typeof body.message !== 'string') { replyJson(res, 400, { ok: false, error: 'bad chat body' }, g.cors); return }
      try {
        await runChatRoute(ctx, req2, res, g.cors, body)
      } catch (e) {
        try { replyJson(res, 500, { ok: false, error: String(e && e.message) }, g.cors) } catch (e2) { /* ignore */ }
      }
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/api/yh-olap/chat/ack',
    handler: async (req2, res) => {
      const g = guard(req2, res, ['POST'])
      if (g.handled) return
      const body = await readJsonBody(req2)
      replyJson(res, 200, body ? handleChatAck(body) : { ok: false, error: 'bad ack body' }, g.cors)
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/api/yh-olap/chat/stop',
    handler: async (req2, res) => {
      const g = guard(req2, res, ['POST'])
      if (g.handled) return
      const body = await readJsonBody(req2)
      const wid = safeWorkbenchId(body && (body.workbenchId || body.sessionId))
      const rec = activeChats.get(wid)
      if (rec) { try { rec.abort.abort() } catch (e) { /* ignore */ } }
      replyJson(res, 200, { ok: true, stopped: !!rec }, g.cors)
    },
  }))

  return function dispose() {
    try { if (agentAssistant) agentAssistant.dispose() } catch (e) { /* ignore */ }
    for (const d of disposers) { try { d() } catch (e) { /* ignore */ } }
    for (const rec of activeChats.values()) { try { rec.abort.abort() } catch (e) { /* ignore */ } }
    activeChats.clear()
  }
}
