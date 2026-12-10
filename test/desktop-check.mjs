// test/desktop-check.mjs —— 桌面 App（Electron）落地验证
//
// 前置：DeepSeek Harness.app 以 --remote-debugging-port=9222 运行（App 默认带），且插件已装进
//       当前 desktop profile 并重启过。本脚本通过 CDP 连接已打开的桌面页面（必须 dsh-app://
//       origin），会点击左侧入口挂载工作台，首次可能触发一次旧工作区迁移（属于预期行为，
//       不是纯只读）。验证：
//   A) 页面没有「Failed to load plugins」/ 插件 entry 在 __DSH_BOOT__ 中；
//   B) 桌面 origin（dsh-app://app）下 fetch(streamBaseUrl + '/api/yh-olap/rpc') 真的能拿到
//      {ok:true} —— 这是 CORS + 绝对基址修复的核心证据；
//   C) 左侧栏出现「OLAP 工作台」入口；点击后 main 全局面板挂载（CM/助手/顶栏），右侧栏无 OLAP。
//
// 用法：node test/desktop-check.mjs          # 默认 CDP 9222
//       CDP_PORT=9223 node test/desktop-check.mjs
// 退出码：0 全过 / 1 有失败 / 2 连不上 CDP（App 没开调试端口）。
const CDP = 'http://127.0.0.1:' + (process.env.CDP_PORT || '9222')
let targets
try { targets = await (await fetch(CDP + '/json')).json() } catch (e) { console.error('连不上 CDP：' + CDP); process.exit(2) }
const page = targets.find((t) => t.type === 'page' && String(t.url || '').startsWith('dsh-app://'))
if (!page) { console.error('没有 dsh-app:// 页面 target（是不是连到了 web 实例？）'); process.exit(2) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
const send = (method, params) => new Promise((resolve, reject) => {
  const id = ++seq
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(m.error) : p.resolve(m.result) }
}
await new Promise((r) => { ws.onopen = r })
const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result

const PASS = []
const FAIL = []
const SKIP = []
const check = (name, cond, detail) => { (cond ? PASS : FAIL).push(name + (cond ? '' : ' :: ' + (detail || ''))) }

const info = await evaluate(`(async () => {
  const boot = window.__DSH_BOOT__ || {}
  const rows = (boot.entries || []).map(e => e.id)
  const out = {
    origin: location.origin,
    hasBoot: !!window.__DSH_BOOT__,
    pluginRow: rows.includes('dsh-yh-olap-workstation'),
    failedText: (document.body.innerText || '').includes('Failed to load plugins'),
    transport: (window.__DSH_TRANSPORT__ && window.__DSH_TRANSPORT__.streamBaseUrl) || '',
    entry: !!document.querySelector('button[aria-label="OLAP 工作台"]'),
    hasPanel: !!document.querySelector('[data-yh-olap-root]'),
    hasCm: !!document.querySelector('.cm-editor'),
    hasChat: !!document.querySelector('.yh-olap-chat'),
    rightbarText: (document.querySelector('[data-slot="rightbar"]') || {}).innerText || '',
    rightbarOlap: !!document.querySelector('[data-slot="rightbar"] .yh-olap-panel'),
  }
  // 点击左侧栏入口 → 等工作台挂载
  if (out.entry && !out.hasPanel) {
    const b = [...document.querySelectorAll('button')].find(x => x.getAttribute('aria-label') === 'OLAP 工作台')
    if (b) b.click()
    await new Promise(r => setTimeout(r, 2200))
  }
  out.hasPanel = !!document.querySelector('[data-yh-olap-root]')
  out.hasCm = !!document.querySelector('.cm-editor')
  out.hasChat = !!document.querySelector('.yh-olap-chat')
  out.hasTopbar = !!document.querySelector('.yh-olap-topbar')
  out.dsOptions = [...document.querySelectorAll('.yh-olap-fsel option')].length
  const base = out.transport || ''
  if (base) {
    try {
      const r = await fetch(base + '/api/yh-olap/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'chat.bootstrap', args: { workbenchId: 'default' } }), credentials: 'omit' })
      out.rpcStatus = r.status
      out.rpcBody = await r.text()
    } catch (e) { out.rpcError = String(e && e.message) }
  }
  return out
})()`)
const v = info && info.value ? info.value : {}
check('页面 origin = dsh-app://app', String(v.origin || '') === 'dsh-app://app', String(v.origin))
check('页面无 Failed to load plugins', v.failedText !== true, String(v.failedText))
check('boot graph 含插件 client 行', v.pluginRow === true, 'entries 里没有 dsh-yh-olap-workstation')
check('transport.streamBaseUrl 可用', !!v.transport, String(v.transport))
check('桌面 origin RPC 返回 200', v.rpcStatus === 200, 'status=' + v.rpcStatus + ' err=' + (v.rpcError || ''))
check('桌面 origin RPC 业务 ok', /"ok":true/.test(String(v.rpcBody || '')), String(v.rpcBody || '').slice(0, 120))
check('左侧栏有「OLAP 工作台」入口', v.entry === true, '找不到 aria-label=OLAP 工作台 的入口')
check('点击后 main 工作台挂载', v.hasPanel === true, '找不到 [data-yh-olap-root]')
check('CodeMirror 已挂载', v.hasCm === true, '找不到 .cm-editor')
check('右侧助手对话已挂载', v.hasChat === true, '找不到 .yh-olap-chat')
check('工作台顶栏已挂载', v.hasTopbar === true, '找不到 .yh-olap-topbar')
check('数据源列表已拉到（桌面 CORS 实证）', Number(v.dsOptions) > 0, 'dsOptions=' + v.dsOptions)
check('右侧栏没有 OLAP 面板', v.rightbarOlap !== true, '右侧栏仍出现 .yh-olap-panel')
check('右侧栏引导页不再有 OLAP 工卡', String(v.rightbarText || '').indexOf('OLAP 查询') < 0, String(v.rightbarText || '').slice(0, 160))

console.log('desktop-check: origin=' + v.origin + '  PASS=' + PASS.length + ' FAIL=' + FAIL.length + ' SKIP=' + SKIP.length)
for (const p of PASS) console.log('  PASS  ' + p)
for (const f of FAIL) console.log('  FAIL  ' + f)
for (const k of SKIP) console.log('  SKIP  ' + k)
ws.close()
process.exit(FAIL.length ? 1 : 0)
