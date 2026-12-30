#!/usr/bin/env bash
# test/verify.sh —— dsh-yh-olap-workstation（左侧栏独立工作台版）运行时验证
#
# 在**隔离 DSH_HOME + 临时 profile + 独立工作区**上启动真实实例，验证：
#   1) 构建/静态检查/单测；
#   2) profile 组合干净（无 skip、无 yh-data preset 劫持）；
#   3) DSH 0.3.0 认证（token → dsh-auth cookie）+ Host RPC（chat.bootstrap / ws.workspace.*）
#      + 浏览器侧安全边界（Host / Origin / x-yh-olap-rpc）；
#   4) Client boot graph 含插件；左侧栏入口 → main 全局面板挂载，CM/助手/树/工具栏就绪；
#      右侧栏不再有 OLAP 引导卡或 tab；
#   5) 编辑器写入 → 自动保存到隔离工作区 → 刷新恢复；
#   6) 编辑器补全/查找面板/深色弹层/分割条/滚动回归。
#
# 用法：
#   bash test/verify.sh                 # 全量（需要 ego-browser；没有则 REQUIRE_BROWSER=0 跳过浏览器段）
#   KEEP=1 bash test/verify.sh          # 失败排查：保留实例/home，打印清理命令
#   PORT=5275 bash test/verify.sh       # 换端口
#   REQUIRE_BROWSER=0 bash test/verify.sh
#
# 红线：不触碰真实 ~/.dsh、不读写真实 ~/.yh-olap/workspace（用 YH_OLAP_WORKSPACE_ROOT 重定向）。
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN="$REPO/plugin"
TMPBASE="$(cd "${TMPDIR:-/tmp}" 2>/dev/null && pwd -P || echo /tmp)"
VHOME="${YH_VERIFY_HOME:-$TMPBASE/yh-olap-verify-home}"
VWS="${YH_VERIFY_WS:-$TMPBASE/yh-olap-verify-ws}"
PROFILE="yh-olap-verify"
PORT="${PORT:-5275}"
DSH_BIN="${DSH_BIN:-}"
PNPM_BIN="${PNPM_BIN:-pnpm}"
BASE="http://127.0.0.1:${PORT}"
BBASE="http://localhost:${PORT}"
LOG="$VHOME/dsh.log"
REQUIRE_BROWSER="${REQUIRE_BROWSER:-1}"
KEEP="${KEEP:-0}"
BROWSER_SKIPPED=0

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); printf '  PASS  %s\n' "$*"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n' "$*"; }
say() { printf '%s\n' "$*"; }
head2() { printf '\n== %s ==\n' "$*"; }

# DSH 0.3.0 CLI 不一定在 PATH（本轮实测 /tmp/dsh030/node_modules/.bin/dsh）：
# DSH_BIN > PATH > 常见安装位置；都没有就尽早失败，避免后面用 "dsh" 空跑。
resolve_dsh_bin() {
  if [ -n "${DSH_BIN:-}" ]; then
    if command -v "${DSH_BIN}" >/dev/null 2>&1; then return 0; fi
    say "  WARN  DSH_BIN=${DSH_BIN} 不可执行，改从 PATH / 常见位置查找"
  fi
  if command -v dsh >/dev/null 2>&1; then DSH_BIN="$(command -v dsh)"; return 0; fi
  for cand in /tmp/dsh030/node_modules/.bin/dsh "${HOME}/.local/bin/dsh" /usr/local/bin/dsh; do
    if [ -x "${cand}" ]; then DSH_BIN="${cand}"; return 0; fi
  done
  return 1
}
if ! resolve_dsh_bin; then bad "找不到 dsh CLI（设 DSH_BIN=/path/to/dsh；0.3.0 实测 /tmp/dsh030/node_modules/.bin/dsh）"; exit 1; fi
say "  dsh CLI = ${DSH_BIN}（$("${DSH_BIN}" --version 2>/dev/null || echo '?')）"

DASH_PID=""
cleanup() {
  if [ "$KEEP" = "1" ]; then
    say "[keep] 实例 PID=${DASH_PID:-?}  home=$VHOME  log=$LOG"
    say "[keep] 停止：kill ${DASH_PID:-<pid>}"
    return
  fi
  if [ -n "$DASH_PID" ]; then
    kill "$DASH_PID" 2>/dev/null || true
    sleep 0.8
    pkill -f "profile ${PROFILE} --port ${PORT}" 2>/dev/null || true
  fi
  rm -rf "$VHOME" "$VWS"
}
trap cleanup EXIT

# ---------- 0. 构建 / 静态 / 单测 ----------
head2 "0. 构建与单测"
if [ ! -d "$PLUGIN/node_modules" ]; then
  say "  installing plugin devDependencies ..."
  (cd "$PLUGIN" && npm install --no-audit --no-fund --silent) || { bad "npm install 失败"; exit 1; }
fi
(cd "$PLUGIN" && node build.mjs) >/dev/null 2>&1 || { bad "client 构建失败"; exit 1; }
ok "client 构建成功"
node --check "$PLUGIN/src/host.js" >/dev/null 2>&1 && ok "host.js 语法" || bad "host.js 语法"
node --check "$PLUGIN/dist/client.js" >/dev/null 2>&1 && ok "dist/client.js 语法" || bad "dist/client.js 语法"
if (cd "$REPO" && node --test test/unit/*.test.mjs >/tmp/yh-olap-unit.log 2>&1); then
  ok "单测通过（$(grep -oE 'tests [0-9]+' /tmp/yh-olap-unit.log | tail -1)）"
else
  bad "单测失败（见 /tmp/yh-olap-unit.log）"
fi
node --check "$PLUGIN/build.mjs" >/dev/null 2>&1 && ok "build.mjs 语法" || bad "build.mjs 语法"

# ---------- 1. 搭隔离环境 ----------
head2 "1. 隔离 DSH_HOME / profile / 工作区"
rm -rf "$VHOME" "$VWS"
mkdir -p "$VHOME/profiles/$PROFILE" "$VHOME/storages" "$VWS"
[ -f "$HOME/.dsh/settings.yaml" ] && cp "$HOME/.dsh/settings.yaml" "$VHOME/settings.yaml"
[ -f "$HOME/.dsh/.credentials.yaml" ] && cp "$HOME/.dsh/.credentials.yaml" "$VHOME/.credentials.yaml" && chmod 600 "$VHOME/.credentials.yaml"
cat > "$VHOME/profiles/$PROFILE/package.json" <<JSON
{
  "name": "dsh-profile-${PROFILE}",
  "private": true,
  "dependencies": { "dsh-yh-olap-workstation": "link:$PLUGIN" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-yh-olap-workstation"] } }
}
JSON
printf 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\nminimumReleaseAge: 0\n' > "$VHOME/profiles/$PROFILE/pnpm-workspace.yaml"
printf '[]\n' > "$VHOME/profiles/$PROFILE/cordis.yml"
python3 - "$VHOME/storages/workspace.json" "$VWS" <<'PY'
import json, sys, uuid
from datetime import datetime, timezone
store, path = sys.argv[1], sys.argv[2]
now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
wid = str(uuid.uuid4())
json.dump({"unit": {"name": "workspace", "version": 2},
           "global": {"initialized": True, "workspaceIds": [wid], "archivedSessionIds": []},
           "tables": {"workspaces": {wid: {"path": path, "title": "verify ws", "sessionIds": [],
                                            "createdAt": now, "updatedAt": now}}}},
          open(store, "w"), ensure_ascii=False, indent=2)
PY
(cd "$VHOME/profiles/$PROFILE" && "$PNPM_BIN" install --silent) >/dev/null 2>&1 || { bad "profile pnpm install 失败"; exit 1; }
ok "临时 profile 安装完成（${VHOME}）"

# ---------- 2. 启动 ----------
head2 "2. 启动实例（port ${PORT}）"
nohup env DSH_HOME="$VHOME" YH_OLAP_WORKSPACE_ROOT="$VWS" "$DSH_BIN" --profile "$PROFILE" --port "$PORT" --no-open >"$LOG" 2>&1 &
DASH_PID=$!
TOKEN=""
for _ in $(seq 1 80); do
  TOKEN="$(grep -o 'token=[A-Za-z0-9_-]*' "$LOG" 2>/dev/null | tail -1 | cut -d= -f2 || true)"
  [ -n "$TOKEN" ] && break
  kill -0 "$DASH_PID" 2>/dev/null || break
  sleep 0.5
done
if [ -n "$TOKEN" ] && kill -0 "$DASH_PID" 2>/dev/null; then ok "实例已启动（token ${#TOKEN} chars）"; else bad "实例未启动（见 ${LOG}）"; exit 1; fi
if grep -q 'skipping profile bundle' "$LOG" 2>/dev/null; then bad "兼容门 skip 了插件 bundle"; else ok "无 skipping profile bundle"; fi
if grep -nE 'warning: [0-9]+ entry did not activate|ReferenceError|TypeError' "$LOG" >/dev/null 2>&1; then
  bad "启动日志有未激活/异常条目：$(grep -nE 'warning: [0-9]+ entry did not activate|ReferenceError|TypeError' "$LOG" | head -2 | tr '\n' ' ')"
else ok "启动日志无未激活/异常条目"; fi

# ---------- 3. profile 组合 ----------
head2 "3. profile 组合"
DSH_HOME="$VHOME" "$DSH_BIN" --profile "$PROFILE" --dump-config >"$VHOME/dump.yml" 2>"$VHOME/dump.err"
if [ -s "$VHOME/dump.err" ]; then bad "dump-config stderr 非空：$(head -2 "$VHOME/dump.err" | tr '\n' ' ')"; else ok "dump-config stderr 为空"; fi
grep -q 'id: yh-olap-workstation' "$VHOME/dump.yml" && ok "插件 entry 在组合树中" || bad "插件 entry 不在组合树中"
grep -q 'yh-data' "$VHOME/dump.yml" && bad "仍存在 yh-data preset（不应劫持主 profile）" || ok "无 yh-data preset 劫持"
grep -q 'default: standard' "$VHOME/dump.yml" && ok "默认 preset 未被覆盖（standard）" || say "  WARN  未在 dump 中匹配到 default: standard（不同 profile 模板可能用别的默认）"

# ---------- 4. 认证 / Host RPC / 路由 ----------
head2 "4. 认证 / Host RPC / 安全边界"
# DSH 0.3.0 认证：无 token/cookie 的首页 401；GET "/?token=…" 返回 303 + Set-Cookie
# dsh-auth-<authority-hash>=…；之后所有 /api/* 都要带这个 cookie（无 cookie → 401）。
JAR="$VHOME/cookies.txt"; rm -f "$JAR"
CODE_NO_TOKEN="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/")"
[ "$CODE_NO_TOKEN" = "401" ] && ok "无 token / 无 cookie 首页 401（鉴权生效）" || bad "无 token 首页期望 401（got ${CODE_NO_TOKEN}）"
EXCH="$(curl -s -o /dev/null -w '%{http_code}' -c "$JAR" "$BASE/?token=$TOKEN")"
[ "$EXCH" = "303" ] && ok "token 换 cookie（303）" || bad "token 交换期望 303（got ${EXCH}）"
RPC_H=(-H 'content-type: application/json' -H 'x-yh-olap-rpc: 1')
rpc() { curl -s -b "$JAR" -o "$VHOME/rpc.out" -w '%{http_code}' -X POST "$BASE/api/yh-olap/rpc" "${RPC_H[@]}" -d "$1"; }
# 就绪探针：插件路由挂上后未知方法返回 404 JSON（body 含 "no handler"）；未挂上时
# /api 前缀通道只回纯文本 "not found"，不能算就绪。
for _ in $(seq 1 40); do
  rpc '{"method":"no.such.method","args":{}}' >/dev/null 2>&1
  grep -q 'no handler' "$VHOME/rpc.out" 2>/dev/null && break
  sleep 0.25
done
CODE="$(rpc '{"method":"chat.bootstrap","args":{"workbenchId":"default"}}')"
[ "$CODE" = "200" ] && grep -q '"ok":true' "$VHOME/rpc.out" && ok "chat.bootstrap → 200 ok" || bad "chat.bootstrap 异常（code=$CODE body=$(head -c 160 "$VHOME/rpc.out")）"
CODE="$(rpc '{"method":"ws.workspace.list","args":{"workbenchId":"default"}}')"
[ "$CODE" = "200" ] && grep -q '"ok":true' "$VHOME/rpc.out" && ok "ws.workspace.list → 200 ok" || bad "ws.workspace.list 异常（code=$CODE body=$(head -c 160 "$VHOME/rpc.out")）"
CODE="$(rpc '{"method":"chat.clear","args":{"workbenchId":"default"}}')"
[ "$CODE" = "200" ] && grep -q '"ok":true' "$VHOME/rpc.out" && ok "chat.clear → 200 ok" || bad "chat.clear 异常（code=${CODE}）"
CODE="$(rpc '{"method":"olap.mode.get","args":{}}')"
[ "$CODE" = "404" ] && ok "已删除的 olap.mode.get → 404" || bad "olap.mode.get 应已删除（got ${CODE}）"
CODE="$(rpc '{"method":"no.such.method","args":{}}')"
[ "$CODE" = "404" ] && ok "未知方法 → 404" || bad "未知方法应为 404（got ${CODE}）"
# 0.3.0 认证层在插件路由之前：无 cookie 的 API 请求直接 401（插件的头/Host 校验都到不了）。
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/yh-olap/rpc" -H 'content-type: application/json' -H 'x-yh-olap-rpc: 1' --data-binary '{"method":"chat.bootstrap","args":{}}')"
[ "$CODE" = "401" ] && ok "无 cookie 的 RPC → 401（0.3.0 认证层）" || bad "无 cookie 的 RPC 期望 401（got ${CODE}）"
# 以下都带 cookie，验证插件自己的浏览器侧授权边界仍然生效。
CODE="$(curl -s -b "$JAR" -o /dev/null -w '%{http_code}' -X POST "$BASE/api/yh-olap/rpc" -H 'content-type: text/plain' -H 'x-yh-olap-rpc: 1' -H 'Origin: https://evil.example' --data-binary '{"method":"ws.workspace.save","args":{"kind":"sql","name":"csrf","content":"select 1"}}')"
[ "$CODE" = "403" ] && ok "跨站 evil Origin 简单请求 → 403（CSRF 防护）" || bad "跨站 evil Origin 未被拒绝（got ${CODE}）"
CODE="$(curl -s -b "$JAR" -o /dev/null -w '%{http_code}' -X POST "$BASE/api/yh-olap/rpc" -H 'content-type: application/json' --data-binary '{"method":"chat.bootstrap","args":{}}')"
[ "$CODE" = "403" ] && ok "缺 x-yh-olap-rpc 自定义头 → 403" || bad "缺自定义头未被拒绝（got ${CODE}）"
CODE="$(curl -s -b "$JAR" -o /dev/null -w '%{http_code}' -X POST "$BASE/api/yh-olap/rpc" -H 'content-type: application/json' -H 'x-yh-olap-rpc: 1' -H 'Host: evil.example:5275' --data-binary '{"method":"chat.bootstrap","args":{}}')"
[ "$CODE" = "403" ] && ok "伪造 Host 头 → 403（DNS rebinding 防护）" || bad "伪造 Host 未被拒绝（got ${CODE}）"
# 0.3.0 的认证/信任围栏按 Host/Origin 同源判定，dsh-app://app 的跨源预检在插件之前就被 403，
# 桌面端因此改用同源相对路径（由桌面协议代理）。插件自己的 CORS 预检逻辑用同源 Origin 验证。
CODE="$(curl -s -b "$JAR" -o /dev/null -w '%{http_code}' -X OPTIONS "$BASE/api/yh-olap/rpc" -H 'Origin: dsh-app://app' -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type,x-yh-olap-rpc')"
[ "$CODE" = "403" ] && ok "dsh-app 跨源预检 → 403（0.3.0 认证围栏；桌面改同源代理）" || bad "dsh-app 跨源预检期望 403（got ${CODE}）"
HDR="$(curl -s -D - -o /dev/null -b "$JAR" -X OPTIONS "$BASE/api/yh-olap/rpc" -H "Origin: ${BASE}" -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type,x-yh-olap-rpc')"
echo "$HDR" | grep -qi '^HTTP/1.1 204' && echo "$HDR" | grep -qi "access-control-allow-origin: ${BASE}" && ok "同源 Origin 预检：204 + CORS 回显（插件 CORS 逻辑）" || bad "同源 Origin 预检失败：$(echo "$HDR" | head -3 | tr '\n' ' ')"
HDR="$(curl -s -D - -o /dev/null -b "$JAR" -X POST "$BASE/api/yh-olap/chat" -H "Origin: ${BASE}" -H 'content-type: application/json' -d '{}')"
echo "$HDR" | grep -qi "access-control-allow-origin: ${BASE}" && ok "chat 路由实际 POST 带 CORS 头" || bad "chat 路由 POST 缺 CORS 头"
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X OPTIONS "$BASE/api/yh-olap/chat" -H 'Origin: https://evil.example' -H 'Access-Control-Request-Method: POST')"
[ "$CODE" = "403" ] && ok "非法 Origin 预检 → 403" || bad "非法 Origin 预检应为 403（got ${CODE}）"
CT="$(curl -s -o "$VHOME/favicon" -w '%{content_type}' "$BASE/favicon.svg")"
echo "$CT" | grep -qi 'svg' && ok "favicon 是 DSH 自带 SVG（未被插件劫持）" || bad "favicon 仍被劫持/非 SVG（ct=${CT}）"

# ---------- 5. boot graph / client bundle ----------
head2 "5. Client boot graph"
CODE="$(curl -s -b "$JAR" -o "$VHOME/index.html" -w '%{http_code}' "$BASE/")"
[ "$CODE" = "200" ] && grep -q '__DSH_BOOT__' "$VHOME/index.html" && ok "首页 200 且含 __DSH_BOOT__" || bad "首页异常（code=${CODE}）"
if grep -q 'dsh-yh-olap-workstation' "$VHOME/index.html"; then ok "boot graph 含插件 client 行"; else bad "boot graph 缺少插件 client 行"; fi
BUNDLE_URL="$(grep -o 'plugins/??dsh-yh-olap-workstation/client.js[^"\\]*' "$VHOME/index.html" | head -1 | sed 's/&amp;/\&/g')"
if [ -n "$BUNDLE_URL" ]; then
  CODE="$(curl -s --globoff -b "$JAR" -o "$VHOME/client.js" -w '%{http_code}' "$BASE/$BUNDLE_URL")"
  SIZE="$(wc -c <"$VHOME/client.js" | tr -d ' ')"
  [ "$CODE" = "200" ] && [ "$SIZE" -gt 100000 ] && grep -q '__ModuleLoader__' "$VHOME/client.js" && ok "client bundle 可取且为 module-loader 格式（${SIZE} B）" || bad "client bundle 异常（code=${CODE} size=${SIZE}）"
else
  bad "index 中找不到 client bundle URL"
fi
if grep -q '/api/yh-olap/rpc' "$VHOME/client.js" 2>/dev/null && ! grep -q '__DSH_TRANSPORT__' "$VHOME/client.js" 2>/dev/null; then
  ok "client bundle 用同源相对路径（无 __DSH_TRANSPORT__ 绝对基址）"
else
  bad "client bundle 仍是绝对传输基址或缺少 /api/yh-olap/rpc 路径"
fi
if grep -q 'yh-olap-chat' "$VHOME/client.js" 2>/dev/null; then ok "client bundle 含工作台助手"; else bad "client bundle 缺少助手 UI"; fi

# ---------- 6. 浏览器断言 ----------
head2 "6. 浏览器断言（ego-browser）"
if [ "$REQUIRE_BROWSER" = "0" ]; then
  BROWSER_SKIPPED=1
  say "  SKIP  按要求跳过（REQUIRE_BROWSER=0：UI 断言未执行，不算完整验证）"
elif ! command -v ego-browser >/dev/null 2>&1; then
  BROWSER_SKIPPED=1
  bad "REQUIRE_BROWSER=1 但没有 ego-browser：UI 断言未执行"
else
  BROWSER_OUT="$VHOME/browser.log"
  ego-browser nodejs >"$BROWSER_OUT" 2>&1 <<EOF
const BASE = "${BBASE}"
const TOKEN = "${TOKEN}"
const task = await taskSpace("yh-olap verify " + Date.now())
const page = task.page("p1")
const out = []
const log = (k, v) => out.push(k + '=' + String(v))
const dismissOnboarding = async () => {
  await page.evaluate(() => { const b = [...document.querySelectorAll('[role="dialog"] button, dialog button')].find(x => (x.textContent || '').trim() === '继续'); if (b) b.click() })
  await page.waitForTimeout(600)
}
const openWorkbench = async () => {
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.textContent || '').trim() === 'OLAP 工作台' || x.getAttribute('aria-label') === 'OLAP 工作台')
    if (b) b.click()
  })
  await page.waitForTimeout(2500)
}
await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
await page.goto(BASE + "/?token=" + TOKEN + "&r=" + Date.now(), { timeout: 30000 })
await page.waitForTimeout(3500)
await dismissOnboarding()
log('entryVisible', await page.evaluate(() => !!document.querySelector('button[aria-label="OLAP 工作台"]')))
await openWorkbench()
log('panel', await page.evaluate(() => !!document.querySelector('[data-yh-olap-root]')))
log('panelInMain', await page.evaluate(() => !!document.querySelector('[data-slot="main"] [data-yh-olap-root], [data-yh-olap-root]')))
log('noRightOlap', await page.evaluate(() => !document.querySelector('[data-slot="rightbar"] .yh-olap-panel')))
log('guideHasOlap', await page.evaluate(() => ((document.querySelector('[data-slot="rightbar"]') || {}).innerText || '').includes('OLAP 查询')))
log('cm', await page.evaluate(() => !!document.querySelector('.cm-editor')))
log('chatDock', await page.evaluate(() => !!document.querySelector('.yh-olap-chat')))
log('topbar', await page.evaluate(() => !!document.querySelector('.yh-olap-topbar')))
// 左侧栏折叠后，工作台 topbar 必须提供可达的展开入口（DSH 自带展开按钮会被 topbar 覆盖）
const sidebarToggle = await page.evaluate(() => {
  const b = document.querySelector('[data-sidebar-toggle]') || [...document.querySelectorAll('button')].find(x => x.getAttribute('aria-label') === '收起侧边栏')
  if (!b) return false
  b.click()
  return true
})
log('sidebarToggle', sidebarToggle)
if (sidebarToggle) {
  await page.waitForTimeout(800)
  log('sidebarCollapsedHasOpen', await page.evaluate(() => {
    const b = document.querySelector('.yh-olap-sidebar-open')
    if (!b) return false
    const r = b.getBoundingClientRect()
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return r.width > 0 && (hit === b || b.contains(hit))
  }))
  await page.evaluate(() => { const b = document.querySelector('.yh-olap-sidebar-open'); if (b) b.click() })
  await page.waitForTimeout(800)
  log('sidebarRestored', await page.evaluate(() => !document.querySelector('[data-sidebar-collapsed]') && !document.querySelector('.yh-olap-sidebar-open')))
}
log('treeInitiallyOpen', await page.evaluate(() => !!document.querySelector('.yh-olap-left')))
log('lastTabCloseEnabled', await page.evaluate(() => {
  const x = document.querySelector('.yh-olap-tab-x')
  return document.querySelectorAll('.yh-olap-tab').length === 1 && !!x && !x.disabled
}))
log('cmStatusBarAbsent', await page.evaluate(() => !document.querySelector('.yh-olap-cm-status')))
// 助手开关：收起 → 顶栏出现入口 → 再打开
await page.evaluate(() => { const b = document.querySelector('.yh-olap-chat-icon[aria-label="收起助手"]'); if (b) b.click() })
await page.waitForTimeout(500)
log('chatClosed', await page.evaluate(() => !document.querySelector('.yh-olap-chat')))
log('chatToggleVisible', await page.evaluate(() => !!document.querySelector('.yh-olap-chat-toggle')))
await page.evaluate(() => { const b = document.querySelector('.yh-olap-chat-toggle'); if (b) b.click() })
await page.waitForTimeout(600)
log('chatReopened', await page.evaluate(() => !!document.querySelector('.yh-olap-chat') && !!document.querySelector('.yh-olap-chat-input')))
// 工作台模型选择器：打开菜单、选择一项、刷新后保持（写入 default/settings.json）
await page.evaluate(() => { const b = document.querySelector('.yh-olap-chat-model-btn'); if (b) b.click() })
await page.waitForTimeout(800)
const modelMenu = await page.evaluate(() => ({
  open: !!document.querySelector('.yh-olap-modelmenu'),
  count: document.querySelectorAll('.yh-olap-modelmenu .yh-olap-modelitem:not(.is-default)').length,
  err: (document.querySelector('.yh-olap-modelmenu-empty') || {}).innerText || '',
}))
log('modelMenuOpen', modelMenu.open)
log('modelOptionCount', modelMenu.count)
log('modelMenuInViewport', await page.evaluate(() => {
  const m = document.querySelector('.yh-olap-modelmenu')
  if (!m) return false
  const r = m.getBoundingClientRect()
  return r.top >= 0 && r.bottom <= window.innerHeight + 1 && r.left >= 0 && r.right <= window.innerWidth + 1
}))
let chosenModel = ''
if (modelMenu.count > 0) {
  chosenModel = await page.evaluate(() => {
    const items = [...document.querySelectorAll('.yh-olap-modelmenu .yh-olap-modelitem:not(.is-default)')]
    const it = items[items.length - 1]
    const name = (it.querySelector('.yh-olap-modelitem-name') || {}).textContent || ''
    it.click()
    return name
  })
  await page.waitForTimeout(1000)
}
log('modelSelected', !!(chosenModel && (await page.evaluate(() => (document.querySelector('.yh-olap-chat-model-btn .txt') || {}).textContent || '')) === chosenModel))

// 树开关（初始可能开/关，点两次回到初始）
const treeStart = await page.evaluate(() => !!document.querySelector('.yh-olap-left'))
await page.evaluate(() => { const b = document.querySelector('.yh-olap-tree-toggle'); if (b) b.click() })
await page.waitForTimeout(400)
const treeMid = await page.evaluate(() => !!document.querySelector('.yh-olap-left'))
await page.evaluate(() => { const b = document.querySelector('.yh-olap-tree-toggle'); if (b) b.click() })
await page.waitForTimeout(400)
const treeEnd = await page.evaluate(() => !!document.querySelector('.yh-olap-left'))
log('treeToggleWorks', treeStart !== treeMid && treeEnd === treeStart)
// 底部标签（日志/结果/历史/下载）：40px 栏 + 文字上方留白 + 20x3 圆角指示条
const botTabs = await page.evaluate(() => {
  const bar = document.querySelector('.yh-olap-bot-tabs')
  const on = bar ? bar.querySelector('.yh-olap-btab.on') : null
  if (!bar || !on) return null
  const cs = getComputedStyle(on)
  const acs = getComputedStyle(on, '::after')
  const bcs = getComputedStyle(bar)
  // 新版 Chromium 把 flex-end 的计算值规范化成 "flow-end"/"end"，所以「文字底部锚定」
  // 直接用几何位置判定（按钮底边贴住 40px 栏底），不再比较 alignItems 字符串。
  const br = bar.getBoundingClientRect()
  const or = on.getBoundingClientRect()
  return { barH: Math.round(br.height), padBottom: parseFloat(cs.paddingBottom), align: bcs.alignItems, bottomGap: Math.round(br.bottom - or.bottom), afterH: acs.height, afterW: acs.width, afterRadius: acs.borderRadius }
})
log('botTabBarHeight', botTabs ? botTabs.barH : 0)
log('botTabAlign', botTabs ? botTabs.align : '')
log('botTabAiry', !!(botTabs && botTabs.barH >= 40 && botTabs.padBottom >= 13 && botTabs.bottomGap >= 0 && botTabs.bottomGap <= 1 && botTabs.afterH === '3px' && botTabs.afterW === '20px' && botTabs.afterRadius !== '0px'))
// hive 引擎下 Session 参数按钮应可用（在「更多」菜单里）
const hiveSwitched = await page.evaluate(() => {
  const sel = document.querySelector('.yh-olap-fsel')
  if (!sel) return false
  const opt = [...sel.options].find(o => /hive/i.test(o.text))
  if (!opt) return false
  sel.value = opt.value
  sel.dispatchEvent(new Event('change', { bubbles: true }))
  return true
})
await page.waitForTimeout(900)
log('hiveSwitched', hiveSwitched)
// 宽屏：次要工具直接展示、「更多」收起
const wideTools = await page.evaluate(() => {
  const direct = [...document.querySelectorAll('.yh-olap-xtools .yh-olap-fbtn')].map(x => x.getAttribute('aria-label'))
  const more = document.querySelector('.yh-olap-more')
  return { count: direct.length, labels: direct, moreHidden: !!more && getComputedStyle(more).display === 'none', xtoolsShown: (() => { const x = document.querySelector('.yh-olap-xtools'); return !!x && getComputedStyle(x).display !== 'none' })() }
})
log('wideToolCount', wideTools.count)
log('wideMoreHidden', wideTools.moreHidden)
log('wideToolsShown', wideTools.xtoolsShown)
const sessionBtn = await page.evaluate(() => {
  const b = [...document.querySelectorAll('.yh-olap-xtools .yh-olap-fbtn')].find(x => /^Session/.test(x.getAttribute('aria-label') || ''))
  return b ? { found: true, disabled: !!b.disabled } : { found: false }
})
log('sessionHiveEnabled', sessionBtn.found && sessionBtn.disabled === false)
await page.evaluate(() => { const b = [...document.querySelectorAll('.yh-olap-xtools .yh-olap-fbtn')].find(x => /^Session/.test(x.getAttribute('aria-label') || '')); if (b) b.click() })
await page.waitForTimeout(500)
log('sessionModalOpen', await page.evaluate(() => !!document.querySelector('.yh-olap-smodal')))
log('sessionModalStyled', await page.evaluate(() => {
  const m = document.querySelector('.yh-olap-smodal')
  if (!m) return false
  const cs = getComputedStyle(m)
  const inp = m.querySelector('input')
  const ics = inp ? getComputedStyle(inp) : null
  const bg = cs.backgroundColor
  const transparent = !bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent'
  return !transparent && parseFloat(cs.borderTopWidth) > 0 && parseFloat(cs.borderTopLeftRadius) > 0 && (!ics || (parseFloat(ics.borderTopWidth) > 0 && !/rgba\(0, 0, 0, 0\)|transparent/.test(ics.backgroundColor)))
}))
log('sessionModalInPortal', await page.evaluate(() => { const m = document.querySelector('.yh-olap-smodal'); return !!(m && m.closest('.yh-olap-portal')) }))
await page.evaluate(() => { const m = document.querySelector('.yh-olap-mask'); if (m) m.click() })
await page.waitForTimeout(300)
// 切回 impala（后续补全用例用 impala 的 ndv）
await page.evaluate(() => {
  const sel = document.querySelector('.yh-olap-fsel')
  if (!sel) return
  const opt = [...sel.options].find(o => /impala/i.test(o.name || o.text))
  if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })) }
})
await page.waitForTimeout(900)
// 编辑器/结果区上下分割：拖动 + 双击复位
const splitBefore = await page.evaluate(() => {
  const r = document.querySelector('.yh-olap-resizer')
  const e = document.querySelector('.yh-olap-editor-wrap')
  if (!r || !e) return null
  const rr = r.getBoundingClientRect(); const er = e.getBoundingClientRect()
  return { x: Math.round(rr.x + rr.width / 2), y: Math.round(rr.y + rr.height / 2), h: Math.round(er.height) }
})
let splitDragDelta = 0
let splitResetDelta = -1
if (splitBefore) {
  await page.mouse.move(splitBefore.x, splitBefore.y, { label: 'move to splitter' })
  await page.mouse.down()
  for (let k = 1; k <= 8; k++) await page.mouse.move(splitBefore.x, splitBefore.y - 10 * k)
  await page.mouse.up()
  await page.waitForTimeout(400)
  const hAfter = await page.evaluate(() => { const e = document.querySelector('.yh-olap-editor-wrap'); return e ? Math.round(e.getBoundingClientRect().height) : 0 })
  splitDragDelta = hAfter - splitBefore.h
  await page.dblclick('.yh-olap-resizer', { label: 'reset splitter' })
  await page.waitForTimeout(400)
  const hReset = await page.evaluate(() => { const e = document.querySelector('.yh-olap-editor-wrap'); return e ? Math.round(e.getBoundingClientRect().height) : 0 })
  splitResetDelta = Math.abs(hReset - splitBefore.h)
}
log('splitDragDelta', splitDragDelta)
log('splitResetDelta', splitResetDelta)

const rect = await page.evaluate(() => { const el = document.querySelector('.cm-content'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + 30, y: r.top + 20 } })
if (rect) {
  await page.mouse.click(rect.x, rect.y, { label: 'focus editor' })
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('select 1 as final_col', { delay: 15 })
  await page.waitForTimeout(900)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('select nd', { delay: 30 })
  await page.waitForTimeout(1200)
}
log('completion', await page.evaluate(() => {
  const el = document.querySelector('.cm-tooltip-autocomplete')
  return el ? [...el.querySelectorAll('li')].map(li => li.textContent).slice(0, 10).join(',') : ''
}))
const detailAlign = await page.evaluate(() => {
  const details = [...document.querySelectorAll('.cm-tooltip-autocomplete .cm-completionDetail')]
  const rights = details.map(function (d) { return Math.round(d.getBoundingClientRect().right) })
  return { count: rights.length, spread: rights.length ? Math.max.apply(null, rights) - Math.min.apply(null, rights) : -1 }
})
log('completionDetailCount', detailAlign.count)
log('completionDetailSpread', detailAlign.spread)
let docAfterTab = ''
if (rect) {
  await page.keyboard.press('Tab')
  await page.waitForTimeout(600)
  docAfterTab = await page.evaluate(() => (document.querySelector('.cm-content') || {}).innerText || '')
}
log('docAfterTab', JSON.stringify(docAfterTab))
log('completionOpenAfterTab', await page.evaluate(() => !!document.querySelector('.cm-tooltip-autocomplete')))
const readDoc = () => page.evaluate(() => (document.querySelector('.cm-content') || {}).textContent || '')
if (rect) {
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('select 1', { delay: 10 })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Tab')
  await page.waitForTimeout(300)
  const collapsedTab = await readDoc()
  log('collapsedTabNoLineIndent', collapsedTab.indexOf('select 1') === 0 && !/^\s/.test(collapsedTab))
  log('collapsedTabSoftInsert', collapsedTab !== 'select 1')
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Tab')
  await page.waitForTimeout(300)
  const selectedTab = await readDoc()
  log('selectedTabIndented', selectedTab.indexOf('    select 1') === 0)
  await page.keyboard.press('Shift+Tab')
  await page.waitForTimeout(300)
  const selectedShiftTab = await readDoc()
  log('selectedShiftTabRestored', selectedShiftTab.indexOf('select 1') === 0)
  await page.keyboard.press('ArrowRight')
  const beforeCollapsedShift = await readDoc()
  await page.keyboard.press('Shift+Tab')
  await page.waitForTimeout(300)
  const afterCollapsedShift = await readDoc()
  log('collapsedShiftTabNoop', beforeCollapsedShift === afterCollapsedShift)
}
// 助手动作路径（不依赖模型）：set_sql 写入编辑器 + set_result 回显结果
const actionPath = await page.evaluate(async () => {
  const dbg = window.__YH_OLAP_DEBUG__
  if (!dbg) return { ok: false, reason: 'no debug hook' }
  const state = dbg.getState()
  const tabId = state.activeTab
  const r1 = await dbg.applyAction({ kind: 'set_sql', tabId: tabId, sql: 'select 42 as from_action' })
  await new Promise(resolve => setTimeout(resolve, 350))
  const doc1 = (document.querySelector('.cm-content') || {}).textContent || ''
  const r2 = await dbg.applyAction({ kind: 'set_result', tabId: tabId, executeId: 'e-verify', finish: 'ok', log: '', result: { columnNameList: ['n'], list: [[42]], total: 1 } })
  await new Promise(resolve => setTimeout(resolve, 350))
  const table = document.querySelector('.yh-olap-table')
  return { ok: !!(r1 && r1.ok && r2 && r2.ok && doc1.indexOf('from_action') >= 0 && table), doc: doc1.slice(0, 80) }
})
log('applyActionSetSql', !!(actionPath && actionPath.ok))
log('resultDlButtons', await page.evaluate(() => !!document.querySelector('.yh-olap-reswrap .yh-olap-resdl-fast') && !!document.querySelector('.yh-olap-reswrap .yh-olap-histdlbtn')))
log('resultNoLoadMore', await page.evaluate(() => ![...document.querySelectorAll('.yh-olap-reswrap button')].some(function (b) { return (b.textContent || '').trim() === '加载更多' })))
// 双击括号选内容：命中 ( / ) 字形或括号内空白才选中括号内文本，其他位置保持默认选词
const dblBracket = await page.evaluate(async () => {
  const dbg = window.__YH_OLAP_DEBUG__
  if (!dbg) return {}
  const state = dbg.getState()
  await dbg.applyAction({ kind: 'set_sql', tabId: state.activeTab, sql: 'select (aa+bb) as cc from t' })
  await new Promise(resolve => setTimeout(resolve, 400))
  const point = (text) => {
    const root = document.querySelector('.cm-content')
    if (!root) return null
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const idx = node.textContent.indexOf(text)
      if (idx < 0) continue
      const r = document.createRange()
      r.setStart(node, idx)
      r.setEnd(node, idx + text.length)
      const rect = r.getBoundingClientRect()
      if (rect && rect.width > 0) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }
    return null
  }
  return { open: point('('), close: point(')'), word: point('aa'), outside: point('cc') }
})
const dblClickAt = async (pt) => {
  if (!pt) return
  await page.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 })
  await page.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 })
  await page.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 2 })
  await page.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 2 })
  await page.waitForTimeout(250)
}
const readSelection = () => page.evaluate(() => window.getSelection().toString())
log('dblBracketTargets', !!(dblBracket && dblBracket.open && dblBracket.close && dblBracket.word && dblBracket.outside))
if (dblBracket && dblBracket.open) {
  await dblClickAt(dblBracket.open)
  const openSel = await readSelection()
  log('dblOpenSel', JSON.stringify(openSel))
  log('dblOpenSelectsInner', openSel === 'aa+bb')
  await page.waitForTimeout(150)
  await dblClickAt(dblBracket.close)
  log('dblCloseSelectsInner', (await readSelection()) === 'aa+bb')
  await page.waitForTimeout(150)
  await dblClickAt(dblBracket.word)
  log('dblWordDefault', (await readSelection()) === 'aa')
  await page.waitForTimeout(150)
  await dblClickAt(dblBracket.outside)
  log('dblOutsideDefault', (await readSelection()) === 'cc')
}
// 需求 A 补充：双击括号内侧紧邻的空白（空格）也选中括号内文本；需求 B 回归：已有选区时双击括号选区不被清掉
const spacedSql = 'select ( aa + bb ) as cc from t'
await page.evaluate(async (sql) => {
  const dbg = window.__YH_OLAP_DEBUG__
  if (!dbg) return
  const state = dbg.getState()
  await dbg.applyAction({ kind: 'set_sql', tabId: state.activeTab, sql: sql })
}, spacedSql)
await page.waitForTimeout(500)
const spacedPoints = await page.evaluate((sql) => {
  const root = document.querySelector('.cm-content')
  if (!root) return { ok: false, reason: 'no cm-content' }
  const nodes = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node
  while ((node = walker.nextNode())) nodes.push(node)
  const text = nodes.map((n) => n.textContent).join('')
  const rectAt = (offset) => {
    let acc = 0
    for (let i = 0; i < nodes.length; i++) {
      const len = nodes[i].textContent.length
      if (offset < acc + len) {
        const r = document.createRange()
        r.setStart(nodes[i], offset - acc)
        r.setEnd(nodes[i], offset - acc + 1)
        const box = r.getBoundingClientRect()
        if (!box || box.width <= 0) return null
        return { x: box.left + box.width / 2, y: box.top + box.height / 2, left: box.left, right: box.right }
      }
      acc += len
    }
    return null
  }
  const openIdx = text.indexOf('(')
  const closeIdx = text.indexOf(')')
  const inner = openIdx >= 0 && closeIdx > openIdx ? text.slice(openIdx + 1, closeIdx) : ''
  const open = openIdx >= 0 ? rectAt(openIdx) : null
  let space = openIdx >= 0 ? rectAt(openIdx + 1) : null
  if (!space && open) {
    const next = rectAt(openIdx + 2)
    if (next) space = { x: (open.right + next.left) / 2, y: open.y, fallback: true }
  }
  const fromIdx = text.indexOf('from')
  const focus = fromIdx >= 0 ? rectAt(fromIdx) : null
  return { ok: !!(open && space && inner), text: text, wantSql: sql, inner: inner, open: open, space: space, focus: focus }
}, spacedSql)
log('dblSpaceTargets', !!(spacedPoints && spacedPoints.ok && spacedPoints.text === spacedPoints.wantSql && spacedPoints.inner === ' aa + bb '))
if (spacedPoints && spacedPoints.space) {
  await dblClickAt(spacedPoints.space)
  const spaceSel = await readSelection()
  log('dblSpaceSel', JSON.stringify(spaceSel))
  log('dblSpaceSelectsInner', spaceSel === ' aa + bb ')
  await page.waitForTimeout(150)
}
if (spacedPoints && spacedPoints.open) {
  await dblClickAt(spacedPoints.open)
  const openSpacedSel = await readSelection()
  log('dblOpenSpacedSel', JSON.stringify(openSpacedSel))
  log('dblOpenSpacedSelectsInner', openSpacedSel === ' aa + bb ')
  await page.waitForTimeout(150)
  // 回归：先 ControlOrMeta+a 全选，鼠标停在原处再双击 (，400ms 后选区应仍为括号内文本（修复前会被浏览器默认动作清空）
  if (spacedPoints.focus) {
    await page.mouse.click(spacedPoints.focus.x, spacedPoints.focus.y, { label: 'focus editor before select all' })
    await page.waitForTimeout(150)
  }
  await page.keyboard.press('ControlOrMeta+a')
  await page.waitForTimeout(250)
  const selAll = await readSelection()
  log('dblAfterSelectAllPrecondition', !!(spacedPoints.text && selAll.trim() === spacedPoints.text.trim()))
  await dblClickAt(spacedPoints.open)
  await page.waitForTimeout(400)
  const heldSel = await readSelection()
  log('dblAfterSelectAllSel', JSON.stringify(heldSel))
  log('dblAfterSelectAllHolds', heldSel === ' aa + bb ')
}
// 深色模式回归
await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''))
await page.waitForTimeout(900)
log('darkPanelTheme', await page.evaluate(() => { const p = document.querySelector('.yh-olap-panel'); return p ? p.getAttribute('data-yh-theme') : null }))
if (rect) {
  await page.mouse.click(rect.x, rect.y)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('select dd', { delay: 30 })
  await page.waitForTimeout(1400)
}
const darkColors = await page.evaluate(() => {
  const parse = function (c) { const m = String(c).match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/); return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null }
  const blend = function (fg, bg) { return fg && bg ? { r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 } : null }
  const lum = function (c) { if (!c) return null; const f = function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b) }
  const contrast = function (a, b) { const l1 = Math.max(lum(a), lum(b)); const l2 = Math.min(lum(a), lum(b)); return Math.round(((l1 + 0.05) / (l2 + 0.05)) * 100) / 100 }
  const tip = document.querySelector('.cm-tooltip-autocomplete')
  const lis = tip ? Array.from(tip.querySelectorAll('ul > li')) : []
  const sel = lis.find(function (li) { return li.getAttribute('aria-selected') === 'true' })
  const normal = lis.find(function (li) { return li.getAttribute('aria-selected') !== 'true' })
  const tipBg = tip ? parse(getComputedStyle(tip).backgroundColor) : null
  const selBg = sel ? blend(parse(getComputedStyle(sel).backgroundColor), tipBg) : null
  const selFg = sel ? blend(parse(getComputedStyle(sel).color), selBg) : null
  const normFg = normal ? blend(parse(getComputedStyle(normal).color), tipBg) : null
  return { tipDark: tipBg ? lum(tipBg) < 0.35 : false, selContrast: selBg && selFg ? contrast(selBg, selFg) : 0, normalContrast: tipBg && normFg ? contrast(tipBg, normFg) : 0 }
})
log('darkTipDark', darkColors.tipDark)
log('darkSelContrast', darkColors.selContrast)
log('darkNormalContrast', darkColors.normalContrast)
await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))
await page.waitForTimeout(600)
const lightContrast = await page.evaluate(() => {
  const parse = function (c) { const m = String(c).match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/); return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null }
  const blend = function (fg, bg) { return fg && bg ? { r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 } : null }
  const lum = function (c) { if (!c) return null; const f = function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b) }
  const contrast = function (a, b) { const l1 = Math.max(lum(a), lum(b)); const l2 = Math.min(lum(a), lum(b)); return Math.round(((l1 + 0.05) / (l2 + 0.05)) * 100) / 100 }
  const results = []
  const bg = parse(getComputedStyle(document.querySelector('.yh-olap-panel') || document.body).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 }
  ;['.yh-olap-td-idx', '.yh-olap-th-idx', '.yh-olap-reswrap .yh-olap-hint', '.yh-olap-chat-hint', '.yh-olap-chat-readonly'].forEach(function (sel) {
    const el = document.querySelector(sel)
    if (!el) return
    const c = blend(parse(getComputedStyle(el).color), bg)
    results.push(contrast(c, bg))
  })
  return results.length ? Math.min.apply(null, results) : 0
})
log('themeMinContrast', lightContrast)
// 查找面板：中文化 + 两行布局
if (rect) {
  await page.mouse.click(rect.x, rect.y)
  await page.keyboard.press('ControlOrMeta+f')
  await page.waitForTimeout(700)
}
const sp = await page.evaluate(() => {
  const p = document.querySelector('.cm-panel.cm-search')
  if (!p) return { found: false }
  const search = p.querySelector('input.cm-textfield[name=search]')
  const replace = p.querySelector('input.cm-textfield[name=replace]')
  const btns = Array.from(p.querySelectorAll('button')).map(function (b) { return b.textContent.trim() })
  const labels = Array.from(p.querySelectorAll('label')).map(function (l) { return l.textContent.trim() })
  return {
    found: true,
    placeholders: Array.from(p.querySelectorAll('input.cm-textfield')).map(function (i) { return i.placeholder }),
    buttons: btns, labels: labels,
    twoRows: !!(search && replace && search.getBoundingClientRect().y < replace.getBoundingClientRect().y),
    stacked: !!(search && replace && replace.getBoundingClientRect().top >= search.getBoundingClientRect().bottom - 0.5),
    searchWidth: search ? Math.round(search.getBoundingClientRect().width) : 0,
  }
})
log('searchPanelLocalized', sp.found && sp.placeholders.join(',') === '查找,替换' && ['下一个', '上一个', '全部选中', '替换', '全部替换'].every(function (t) { return sp.buttons.indexOf(t) >= 0 }) && ['区分大小写', '正则', '全词匹配'].every(function (t) { return sp.labels.indexOf(t) >= 0 }))
log('searchPanelTwoRows', !!sp.twoRows)
log('searchInputsStacked', !!sp.stacked)
log('searchPanelInputWidth', sp.searchWidth)
await page.keyboard.press('Escape')
await page.waitForTimeout(300)
// ===== 引擎/活动标签持久化：新建第二个标签（id=2），切到 hive，最终刷新后应保持 =====
await page.evaluate(() => { const b = document.querySelector('.yh-olap-tab-add'); if (b) b.click() })
await page.waitForTimeout(500)
const rect2 = await page.evaluate(() => { const el = document.querySelector('.cm-content'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + 30, y: r.top + 20 } })
if (rect2) {
  await page.mouse.click(rect2.x, rect2.y, { label: 'focus tab2' })
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('select 2 as second_tab', { delay: 10 })
  await page.waitForTimeout(1000)
}
// 切到第一个再回第二个，确保活动标签=2
await page.evaluate(() => { const ts = document.querySelectorAll('.yh-olap-tab'); if (ts[0]) ts[0].click() })
await page.waitForTimeout(300)
await page.evaluate(() => { const ts = document.querySelectorAll('.yh-olap-tab'); if (ts[1]) ts[1].click() })
await page.waitForTimeout(300)
await page.evaluate(() => { const sel = document.querySelector('.yh-olap-fsel'); if (!sel) return; const opt = [...sel.options].find(o => /hive/i.test(o.text)); if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })) } })
await page.waitForTimeout(700)
// 下载工单详情弹窗（隔离实例无真实工单，直接量 CSS）
const dlModal = await page.evaluate(() => {
  const mask = document.createElement('div'); mask.className = 'yh-olap-mask'
  const m = document.createElement('div'); m.className = 'yh-olap-modal yh-olap-dlmodal'
  m.innerHTML = '<button class="yh-olap-dlclose" title="关闭">×</button><h4>t</h4><div class="yh-olap-dlbody"><div class="yh-olap-dlmeta">x</div><div class="yh-olap-dlsql">select 1</div><div class="yh-olap-dlerr">e</div></div>'
  mask.appendChild(m); document.body.appendChild(mask)
  const r = m.getBoundingClientRect()
  const body = m.querySelector('.yh-olap-dlbody')
  const cs = getComputedStyle(body)
  const closeEl = m.querySelector('.yh-olap-dlclose')
  const cr = closeEl.getBoundingClientRect()
  const mcs = getComputedStyle(m)
  const inp = m.querySelector('input')
  const out = { w: Math.round(r.width), flexCol: getComputedStyle(m).display === 'flex', bodyScroll: cs.overflowY, closeTopRight: cr.width <= 30 && cr.right >= r.right - 40 && cr.top <= r.top + 40,
    bg: mcs.backgroundColor, border: parseFloat(mcs.borderTopWidth), radius: parseFloat(mcs.borderTopLeftRadius), inputBorder: inp ? parseFloat(getComputedStyle(inp).borderTopWidth) : 0 }
  mask.remove()
  return out
})
log('dlModalWidth', dlModal.w)
log('dlModalLayout', dlModal.flexCol && dlModal.bodyScroll === 'auto')
log('dlModalStyled', !!dlModal.bg && !/rgba\(0, 0, 0, 0\)|transparent/.test(dlModal.bg) && dlModal.border > 0 && dlModal.radius > 0)
log('dlModalCloseTopRight', !!dlModal.closeTopRight)
// 滚动回归
log('scrollH', await page.evaluate(() => document.documentElement.scrollHeight))
log('innerH', await page.evaluate(() => window.innerHeight))
log('scrollTopAfter', await page.evaluate(() => { window.scrollTo(0, 300); const t = document.documentElement.scrollTop || document.body.scrollTop || 0; window.scrollTo(0, 0); return t }))
// 最终内容 + 刷新恢复
if (rect) {
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('select 1 as final_col', { delay: 15 })
  await page.waitForTimeout(1800)
}
await page.goto(BASE + "/?token=" + TOKEN + "&r=" + Date.now(), { timeout: 30000 })
await page.waitForTimeout(3500)
await dismissOnboarding()
await openWorkbench()
log('restoredDoc', await page.evaluate(() => (document.querySelector('.cm-content') || {}).innerText || ''))
log('restoredActiveTab', await page.evaluate(() => { const d = window.__YH_OLAP_DEBUG__; return d ? d.getState().activeTab : -1 }))
log('restoredEngineSelect', await page.evaluate(() => { const sel = document.querySelector('.yh-olap-fsel'); return sel ? sel.value : '' }))
log('restoredEngine', await page.evaluate(() => { const d = window.__YH_OLAP_DEBUG__; if (!d) return ''; const s = d.getState(); const t = s.tabs.find(x => x.id === s.activeTab); return t ? t.engine : '' }))
log('restoredModel', await page.evaluate(() => (document.querySelector('.yh-olap-chat-model-btn .txt') || {}).textContent || ''))
log('modelPersisted', !!(typeof chosenModel === 'string' && chosenModel && (await page.evaluate(() => (document.querySelector('.yh-olap-chat-model-btn .txt') || {}).textContent || '')) === chosenModel))
// 关闭标签不弹确认；关闭最后一个标签后自动新建一个空白标签
for (let i = 0; i < 20; i++) {
  const n = await page.evaluate(() => document.querySelectorAll('.yh-olap-tab').length)
  if (n <= 1) break
  await page.evaluate(() => { const b = document.querySelector('.yh-olap-tab-x'); if (b) b.click() })
  await page.waitForTimeout(250)
}
const lastBefore = await page.evaluate(() => {
  const tabs = [...document.querySelectorAll('.yh-olap-tab')]
  return { count: tabs.length, name: (tabs[0] && tabs[0].querySelector('.yh-olap-tab-name') || {}).textContent || '' }
})
await page.evaluate(() => { const b = document.querySelector('.yh-olap-tab-x'); if (b) b.click() })
await page.waitForTimeout(900)
const lastAfter = await page.evaluate(() => {
  const tabs = [...document.querySelectorAll('.yh-olap-tab')]
  const x = document.querySelector('.yh-olap-tab-x')
  return {
    count: tabs.length,
    name: (tabs[0] && tabs[0].querySelector('.yh-olap-tab-name') || {}).textContent || '',
    active: !!document.querySelector('.yh-olap-tab.on'),
    disabled: !!(x && x.disabled),
    mask: !!document.querySelector('.yh-olap-mask'),
    modal: !!document.querySelector('.yh-olap-modal'),
    emptySql: ((document.querySelector('.cm-content') || {}).innerText || '').trim() === '',
  }
})
log('lastTabNoConfirm', lastBefore.count === 1 && !lastAfter.mask && !lastAfter.modal)
const lastBlank = await page.evaluate(() => {
  const d = window.__YH_OLAP_DEBUG__
  if (!d) return false
  const s = d.getState()
  const t = s.tabs.find(x => x.id === s.activeTab)
  return !!t && t.sql === ''
})
log('lastTabAutoNew', lastAfter.count === 1 && lastAfter.active && !lastAfter.disabled && lastAfter.name === 'Tab1' && lastBlank)
// 再关一次 Tab1，编号仍应从 1 开始，而不是继续 +1
await page.evaluate(() => { const b = document.querySelector('.yh-olap-tab-x'); if (b) b.click() })
await page.waitForTimeout(900)
const lastAfter2 = await page.evaluate(() => {
  const tabs = [...document.querySelectorAll('.yh-olap-tab')]
  return { count: tabs.length, name: (tabs[0] && tabs[0].querySelector('.yh-olap-tab-name') || {}).textContent || '' }
})
log('lastTabResetNumber', lastAfter2.count === 1 && lastAfter2.name === 'Tab1')
// 回归：离开工作台再回来，不重新请求 ws.workspace.list，也不闪出“正在打开工作台…”
await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || '') === '新建会话'); if (b) b.click() })
await page.waitForTimeout(600)
const reopen = await page.evaluate(async () => {
  const origFetch = window.fetch
  let wsList = 0
  window.fetch = function (url, opts) {
    try { if (String(url).indexOf('/api/yh-olap/rpc') >= 0 && JSON.parse((opts && opts.body) || '{}').method === 'ws.workspace.list') wsList++ } catch (e) {}
    return origFetch.apply(this, arguments)
  }
  let sawLoading = false
  const mo = new MutationObserver(() => { if (document.querySelector('.yh-olap-wb-loading')) sawLoading = true })
  mo.observe(document.body, { childList: true, subtree: true })
  const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || '') === 'OLAP 工作台')
  if (b) b.click()
  const t0 = performance.now()
  while (performance.now() - t0 < 3000) {
    if (document.querySelector('.yh-olap-wb-loading')) sawLoading = true
    if (document.querySelector('[data-yh-olap-root] .cm-editor') && !document.querySelector('.yh-olap-wb-loading')) break
    await new Promise(r => setTimeout(r, 16))
  }
  await new Promise(r => setTimeout(r, 200))
  mo.disconnect()
  window.fetch = origFetch
  return { sawLoading: sawLoading, wsList: wsList, ready: !!document.querySelector('[data-yh-olap-root] .cm-editor') }
})
log('reopenNoLoading', reopen.ready && !reopen.sawLoading && reopen.wsList === 0)
log('reopenDetail', JSON.stringify(reopen))
console.log('BROWSER_JSON ' + JSON.stringify(out))
await task.finish({ keep: [] })
EOF
  if grep -q 'BROWSER_JSON' "$BROWSER_OUT"; then
    J="$(grep 'BROWSER_JSON' "$BROWSER_OUT" | sed 's/^BROWSER_JSON //')"
    echo "$J" | grep -q '"entryVisible=true"' && ok "左侧栏出现「OLAP 工作台」入口" || bad "左侧栏入口缺失（$(head -c 300 "$BROWSER_OUT")）"
    echo "$J" | grep -q '"panel=true"' && ok "点击入口后 main 全局面板挂载" || bad "工作台面板未挂载"
    echo "$J" | grep -q '"sidebarCollapsedHasOpen=true"' && ok "左侧栏折叠后工作台顶栏有可达的展开入口" || bad "左侧栏折叠后找不到可点击的展开入口"
    echo "$J" | grep -q '"sidebarRestored=true"' && ok "点击展开入口后左侧栏恢复" || bad "点击展开入口后左侧栏未恢复"
    echo "$J" | grep -q '"panelInMain=true"' && ok "面板挂在 main（不是右侧栏）" || bad "面板不在 main"
    echo "$J" | grep -q '"noRightOlap=true"' && ok "右侧栏没有 OLAP 面板" || bad "右侧栏仍出现 OLAP 面板"
    echo "$J" | grep -q '"guideHasOlap=false"' && ok "右侧栏引导页不再有 OLAP 工具卡" || bad "右侧栏仍有 OLAP 引导卡"
    echo "$J" | grep -q '"cm=true"' && ok "CodeMirror 编辑器挂载" || bad "CodeMirror 编辑器未挂载"
    echo "$J" | grep -q '"chatDock=true"' && ok "右侧助手对话挂载" || bad "右侧助手对话未挂载"
    echo "$J" | grep -q '"topbar=true"' && ok "工作台顶栏渲染" || bad "工作台顶栏缺失"
    echo "$J" | grep -q '"chatClosed=true"' && ok "助手可收起" || bad "助手无法收起"
    echo "$J" | grep -q '"chatToggleVisible=true"' && ok "收起后顶栏出现助手入口" || bad "收起后顶栏无助手入口"
    echo "$J" | grep -q '"chatReopened=true"' && ok "助手可重新打开（composer 就绪）" || bad "助手无法重新打开"
    echo "$J" | grep -q '"modelMenuOpen=true"' && ok "助手模型选择菜单可打开" || bad "模型选择菜单打不开"
    echo "$J" | grep -q '"modelMenuInViewport=true"' && ok "模型菜单不溢出窗口（贴底时向上展开）" || bad "模型菜单溢出窗口"
    MC="$(echo "$J" | grep -o '"modelOptionCount=[0-9]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    if [ -n "$MC" ] && [ "$MC" -gt 0 ]; then ok "模型列表可选（${MC} 个）"; else say "  WARN  模型列表为空（隔离环境 Provider 不可用），跳过选择断言"; fi
    if [ -n "$MC" ] && [ "$MC" -gt 0 ]; then
      echo "$J" | grep -q '"modelSelected=true"' && ok "切换模型后芯片更新" || bad "切换模型后芯片未更新"
    fi
    echo "$J" | grep -q '"treeToggleWorks=true"' && ok "库表/收藏树可展开/收起" || bad "树开关不生效"
    echo "$J" | grep -q '"cmStatusBarAbsent=true"' && ok "编辑器下方光标位置状态条已移除" || bad "编辑器下方仍有行/列状态条"
    echo "$J" | grep -q '"botTabAiry=true"' && ok "底部标签文字上方留白 + 圆角指示条（40px 栏）" || bad "底部标签文字仍紧贴下划线"
    WT="$(echo "$J" | grep -o '"wideToolCount=[0-9]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    if [ -n "$WT" ] && [ "$WT" -ge 4 ]; then ok "宽屏直接展示次要工具（${WT} 个）"; else bad "宽屏次要工具仍被收起（count=${WT:-?}）"; fi
    echo "$J" | grep -q '"wideToolsShown=true"' && ok "宽屏次要工具组可见" || bad "宽屏次要工具组不可见"
    echo "$J" | grep -q '"wideMoreHidden=true"' && ok "宽屏时「更多」自动收起" || bad "宽屏仍显示「更多」"
    echo "$J" | grep -q '"sessionHiveEnabled=true"' && ok "hive 引擎下 Session 参数可用（直接按钮）" || bad "hive 引擎下 Session 参数不可用"
    echo "$J" | grep -q '"sessionModalOpen=true"' && ok "Session 参数弹窗可打开" || bad "Session 参数弹窗打不开"
    echo "$J" | grep -q '"sessionModalStyled=true"' && ok "portal 弹窗有底色/边框/圆角、输入框有边框（token 作用域）" || bad "portal 弹窗透明无面（token 丢失）"
    echo "$J" | grep -q '"sessionModalInPortal=true"' && ok "弹窗经 .yh-olap-portal 宿主渲染" || bad "弹窗未走 portal 宿主"
    SDD="$(echo "$J" | grep -o '"splitDragDelta=-*[0-9]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    SRD="$(echo "$J" | grep -o '"splitResetDelta=-*[0-9]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    if [ -n "$SDD" ] && [ "$SDD" -le -25 ]; then ok "拖动分割条可调整上下区域高度（Δ${SDD}px）"; else bad "拖动分割条未生效（Δ${SDD:-?}px）"; fi
    if [ -n "$SRD" ] && [ "$SRD" -ge 0 ] && [ "$SRD" -le 15 ]; then ok "双击分割条可恢复默认高度（偏差 ${SRD}px）"; else bad "双击分割条复位异常（偏差 ${SRD:-?}px）"; fi
    echo "$J" | grep -q 'ndv' && ok "impala 补全包含函数 ndv" || bad "impala 补全缺少 ndv"
    echo "$J" | grep -q '"applyActionSetSql=true"' && ok "助手 set_sql 动作写入编辑器（不依赖模型）" || bad "助手 set_sql 动作未生效（$(echo "$J" | grep -o '"applyActionSetSql=[^,]*' | head -1)）"
    echo "$J" | grep -q '"resultDlButtons=true"' && ok "结果区有快速下载/全量下载按钮" || bad "结果区缺少下载按钮"
    echo "$J" | grep -q '"resultNoLoadMore=true"' && ok "结果区不再显示「加载更多」" || bad "结果区仍有「加载更多」"
    echo "$J" | grep -q '"dblBracketTargets=true"' && ok "双击测试定位到 ( / ) / 词 / 括号外文本" || bad "双击测试未定位到括号字形"
    echo "$J" | grep -q '"dblOpenSelectsInner=true"' && ok "双击 ( 选中括号内全部文本" || bad "双击 ( 未选中括号内文本（$(echo "$J" | grep -o '"dblOpenSel=[^,]*' | head -1)）"
    echo "$J" | grep -q '"dblCloseSelectsInner=true"' && ok "双击 ) 选中括号内全部文本" || bad "双击 ) 未选中括号内文本"
    echo "$J" | grep -q '"dblWordDefault=true"' && ok "括号内词上双击仍是默认选词" || bad "括号内词上双击被括号选区覆盖"
    echo "$J" | grep -q '"dblOutsideDefault=true"' && ok "括号外双击不触发括号选区" || bad "括号外双击被括号选区覆盖"
    echo "$J" | grep -q '"dblSpaceTargets=true"' && ok "双击测试定位到 ( 右侧紧邻空白（含空格 SQL）" || bad "双击测试未定位到 ( 右侧空白（$(echo "$J" | grep -o '"dblSpaceTargets=[^,]*' | head -1)）"
    echo "$J" | grep -q '"dblSpaceSelectsInner=true"' && ok "双击 ( 右侧空白选中括号内全部文本（含两侧空格）" || bad "双击 ( 右侧空白未选中括号内文本（$(echo "$J" | grep -o '"dblSpaceSel=[^,]*' | head -1)）"
    echo "$J" | grep -q '"dblOpenSpacedSelectsInner=true"' && ok "双击 ( 字形选中括号内全部文本（含空格 SQL）" || bad "双击 ( 字形在含空格 SQL 下未选中括号内文本（$(echo "$J" | grep -o '"dblOpenSpacedSel=[^,]*' | head -1)）"
    echo "$J" | grep -q '"dblAfterSelectAllPrecondition=true"' && ok "全选回归前置：ControlOrMeta+a 全选成功" || bad "全选回归前置失败：ControlOrMeta+a 未全选"
    echo "$J" | grep -q '"dblAfterSelectAllHolds=true"' && ok "全选后双击 ( 选区不被清掉（400ms 后仍为括号内文本）" || bad "全选后双击 ( 选区被清掉（$(echo "$J" | grep -o '"dblAfterSelectAllSel=[^,]*' | head -1)）"
    DCNT="$(echo "$J" | grep -o '"completionDetailCount=[0-9]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    DSPREAD="$(echo "$J" | grep -o '"completionDetailSpread=[0-9-]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    if [ -n "$DCNT" ] && [ "$DCNT" -ge 2 ] && [ -n "$DSPREAD" ] && [ "$DSPREAD" -le 1 ]; then ok "补全类型列右对齐（${DCNT} 项，右边缘差 ${DSPREAD}px）"; else bad "补全类型列未右对齐（count=${DCNT:-?} spread=${DSPREAD:-?}）"; fi
    echo "$J" | grep -q '"docAfterTab=.*ndv()' && ok "Tab 接受补全（插入 ndv()）" || bad "Tab 未接受补全"
    echo "$J" | grep -q '"completionOpenAfterTab=false"' && ok "Tab 接受后补全弹层关闭" || bad "Tab 接受后补全弹层未关闭"
    echo "$J" | grep -q '"collapsedTabNoLineIndent=true"' && ok "无选区 Tab 不整行缩进" || bad "无选区 Tab 仍整行缩进"
    echo "$J" | grep -q '"collapsedTabSoftInsert=true"' && ok "无选区 Tab 在光标处补软缩进" || bad "无选区 Tab 未补缩进"
    echo "$J" | grep -q '"selectedTabIndented=true"' && ok "有选区 Tab 整行缩进（4 空格）" || bad "有选区 Tab 未整行缩进"
    echo "$J" | grep -q '"selectedShiftTabRestored=true"' && ok "有选区 Shift+Tab 反缩进还原" || bad "有选区 Shift+Tab 未还原"
    echo "$J" | grep -q '"collapsedShiftTabNoop=true"' && ok "无选区 Shift+Tab 不整行反缩进" || bad "无选区 Shift+Tab 仍整行反缩进"
    echo "$J" | grep -q '"darkPanelTheme=dark"' && ok "深色模式下工作台主题切换" || bad "深色模式下工作台主题未切换"
    echo "$J" | grep -q '"darkTipDark=true"' && ok "深色模式补全弹层背景为深色" || bad "深色模式补全弹层背景仍为浅色"
    DS="$(echo "$J" | grep -o '"darkSelContrast=[0-9.]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    DN="$(echo "$J" | grep -o '"darkNormalContrast=[0-9.]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    if awk -v v="${DS:-0}" 'BEGIN{exit !(v>=3)}'; then ok "深色模式补全选中行对比度 ${DS}（>=3）"; else bad "深色模式补全选中行对比度过低（${DS:-?}）"; fi
    if awk -v v="${DN:-0}" 'BEGIN{exit !(v>=3)}'; then ok "深色模式补全普通行对比度 ${DN}（>=3）"; else bad "深色模式补全普通行对比度过低（${DN:-?}）"; fi
    LC="$(echo "$J" | grep -o '"themeMinContrast=[0-9.]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    if awk -v v="${LC:-0}" 'BEGIN{exit !(v>=4.5)}'; then ok "信息文本对比度 ${LC}（>=4.5）"; else bad "信息文本对比度不足（${LC:-?}）"; fi
    echo "$J" | grep -q '"searchPanelLocalized=true"' && ok "查找面板已中文化" || bad "查找面板未中文化"
    echo "$J" | grep -q '"searchPanelTwoRows=true"' && ok "查找面板两行紧凑布局" || bad "查找面板不是两行布局"
    echo "$J" | grep -q '"searchInputsStacked=true"' && ok "查找/替换输入框上下排列" || bad "查找/替换输入框仍在同一行"
    SW="$(echo "$J" | grep -o '"searchPanelInputWidth=[0-9]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    if [ -n "$SW" ] && [ "$SW" -ge 140 ]; then ok "查找输入框自适应宽度（${SW}px）"; else bad "查找输入框过窄（${SW:-?}px）"; fi
    DW="$(echo "$J" | grep -o '"dlModalWidth=[0-9]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    echo "$J" | grep -q '"dlModalLayout=true"' && ok "下载详情弹窗大尺寸 + 内容区可滚动" || bad "下载详情弹窗布局异常"
    if echo "$J" | grep -q '"dlModalStyled=true"'; then ok "下载详情弹窗有材质（底色/边框/圆角/输入框）"; else bad "下载详情弹窗透明无面"; fi
    echo "$J" | grep -q '"dlModalCloseTopRight=true"' && ok "下载详情关闭按钮为右上角小按钮" || bad "下载详情关闭按钮位置/尺寸不对"
    if [ -n "$DW" ] && [ "$DW" -ge 800 ]; then ok "下载详情弹窗宽度 ${DW}px（≥800）"; else bad "下载详情弹窗过窄（${DW:-?}px）"; fi
    SH="$(echo "$J" | grep -o '"scrollH=[0-9]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    IH="$(echo "$J" | grep -o '"innerH=[0-9]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    ST="$(echo "$J" | grep -o '"scrollTopAfter=[0-9-]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    if [ -n "$SH" ] && [ -n "$IH" ] && [ "$SH" -le $((IH + 2)) ] && [ "$ST" = "0" ]; then ok "工作台打开后页面无滚动（scrollH=${SH} innerH=${IH}）"; else bad "工作台打开后页面出现滚动（scrollH=${SH:-?} innerH=${IH:-?} scrollTop=${ST:-?}）"; fi
    echo "$J" | grep -q 'final_col' && ok "刷新后 SQL 从隔离工作区恢复" || bad "刷新后 SQL 未恢复"
    echo "$J" | grep -q '"restoredActiveTab=2"' && ok "活动标签刷新后保持（#2）" || bad "活动标签未保持（$(echo "$J" | grep -o '"restoredActiveTab=[^,]*' | head -1)）"
    echo "$J" | grep -q '"restoredEngineSelect=1"' && ok "标签引擎刷新后保持 hive" || bad "标签引擎未保持（$(echo "$J" | grep -o '"restoredEngineSelect=[^,]*' | head -1)）"
    MC2="$(echo "$J" | grep -o '"modelOptionCount=[0-9]*"' | head -1 | cut -d= -f2 | tr -d '"')"
    if [ -n "$MC2" ] && [ "$MC2" -gt 0 ]; then
      echo "$J" | grep -q '"modelPersisted=true"' && ok "模型选择刷新后保持（settings.json）" || bad "模型选择刷新后未保持"
    fi
    echo "$J" | grep -q '"lastTabCloseEnabled=true"' && ok "最后一个标签也可关闭" || bad "最后一个标签仍不可关闭"
    echo "$J" | grep -q '"lastTabNoConfirm=true"' && ok "关闭标签不弹二次确认" || bad "关闭标签仍弹确认"
    echo "$J" | grep -q '"lastTabAutoNew=true"' && ok "关闭最后一个标签自动新建 Tab1" || bad "关闭最后一个标签后未自动新建 Tab1"
    echo "$J" | grep -q '"lastTabResetNumber=true"' && ok "连续关闭最后一个标签编号仍从 1 开始" || bad "连续关闭后编号继续递增"
    echo "$J" | grep -q '"reopenNoLoading=true"' && ok "切走再打开工作台不重新请求、不闪加载占位" || bad "重新打开工作台仍重新加载/显示加载占位（$(echo "$J" | grep -o '"reopenDetail=[^,]*' | head -1)）"
    if find "$VWS" -name '*.sql' -exec grep -qs 'final_col' {} \; 2>/dev/null; then ok "工作区落盘（${VWS}）"; else bad "隔离工作区未见落盘文件"; fi
  else
    bad "浏览器脚本失败（$(tail -3 "$BROWSER_OUT" | tr '\n' ' ')）"
  fi
fi

# ---------- 汇总 ----------
head2 "汇总"
printf '  PASS=%d  FAIL=%d\n' "$PASS" "$FAIL"
if [ "$FAIL" = "0" ]; then
  if [ "$BROWSER_SKIPPED" = "1" ]; then say "  PARTIAL PASS（浏览器段未执行）"; exit 2; fi
  say "  ALL PASS"; exit 0
else
  say "  FAILED"; exit 1
fi
