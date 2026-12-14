// Host RPC / SSE 客户端基址。
//
// 一律用同源相对路径 /api/yh-olap/...：
// - web 模式：页面与 Host 同源，相对路径直连，并自动带上 dsh-auth cookie（0.3.0 认证）；
// - 桌面 App：dsh-app://app 页面由桌面协议把同源相对路径代理到本机 Host 并注入认证。
// 不要再用 window.__DSH_TRANSPORT__.streamBaseUrl 之类的绝对基址：0.3.0 桌面页面
// origin 是 dsh-app://app，绝对 http 跨源请求会被认证/信任围栏拒绝（Failed to fetch）。
// Host 侧仍有 Origin / Host / x-yh-olap-rpc 校验（见 host.js），不要绕过。

export function rpcUrl() {
  return '/api/yh-olap/rpc'
}

export function chatUrl() {
  return '/api/yh-olap/chat'
}

export function chatAckUrl() {
  return '/api/yh-olap/chat/ack'
}

export function chatStopUrl() {
  return '/api/yh-olap/chat/stop'
}

export function callHost(method, args) {
  return fetch(rpcUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-yh-olap-rpc': '1' },
    body: JSON.stringify({ method: method, args: args === undefined ? {} : args }),
    // 同源默认携带凭据：web 模式必须带 dsh-auth cookie（credentials:'omit' 会 401），
    // 桌面由协议代理注入认证。
    credentials: 'same-origin',
    cache: 'no-store',
  }).then(function (r) {
    return r.json()
  }).catch(function (e) {
    return { ok: false, error: 'rpc failed: ' + String((e && e.message) || e) }
  })
}
