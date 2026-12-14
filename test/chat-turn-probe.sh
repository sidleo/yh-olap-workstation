#!/usr/bin/env bash
# test/chat-turn-probe.sh —— 工作台助手的真实模型冒烟（UI 全绿抓不到的那一层）
#
# 验证：左侧栏打开工作台 → 在右侧助手发一句话 → SSE 流式返回文本、
#       最终消息可在 chat.bootstrap 恢复、无错误 alert；若模型调用工具，工具行可见。
#
# 成本：一次真实模型调用。需要 ~/.dsh/settings.yaml + .credentials.yaml 可用。
# 用法：bash test/chat-turn-probe.sh
#       KEEP=1 bash test/chat-turn-probe.sh        # 保留实例排查
#       PORT=5288 bash test/chat-turn-probe.sh
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN="$REPO/plugin"
TMPBASE="$(cd "${TMPDIR:-/tmp}" 2>/dev/null && pwd -P || echo /tmp)"
VHOME="${YH_CHAT_HOME:-$TMPBASE/yh-olap-chat-home}"
VWS="${YH_CHAT_WS:-$TMPBASE/yh-olap-chat-ws}"
PROFILE="yh-olap-chat"
PORT="${PORT:-5288}"
DSH_BIN="${DSH_BIN:-}"
PNPM_BIN="${PNPM_BIN:-pnpm}"
BASE="http://127.0.0.1:${PORT}"
LOG="$VHOME/dsh.log"
KEEP="${KEEP:-0}"
DASH_PID=""
cleanup() {
  if [ "$KEEP" = "1" ]; then echo "[keep] PID=${DASH_PID:-?} home=$VHOME log=$LOG"; return; fi
  [ -n "$DASH_PID" ] && kill "$DASH_PID" 2>/dev/null || true
  sleep 0.8
  pkill -f "profile ${PROFILE} --port ${PORT}" 2>/dev/null || true
  rm -rf "$VHOME" "$VWS"
}
trap cleanup EXIT

# DSH 0.3.0 CLI 不一定在 PATH：DSH_BIN > PATH > 常见安装位置。
resolve_dsh_bin() {
  if [ -n "${DSH_BIN:-}" ]; then
    if command -v "${DSH_BIN}" >/dev/null 2>&1; then return 0; fi
    echo "  WARN  DSH_BIN=${DSH_BIN} 不可执行，改从 PATH / 常见位置查找"
  fi
  if command -v dsh >/dev/null 2>&1; then DSH_BIN="$(command -v dsh)"; return 0; fi
  for cand in /tmp/dsh030/node_modules/.bin/dsh "${HOME}/.local/bin/dsh" /usr/local/bin/dsh; do
    if [ -x "${cand}" ]; then DSH_BIN="${cand}"; return 0; fi
  done
  return 1
}
resolve_dsh_bin || { echo "找不到 dsh CLI（设 DSH_BIN=/path/to/dsh）"; exit 2; }

command -v ego-browser >/dev/null 2>&1 || { echo "缺 ego-browser"; exit 2; }
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then echo "端口 ${PORT} 已被占用（换 PORT=...）"; exit 2; fi
(cd "$PLUGIN" && node build.mjs) >/dev/null 2>&1 || { echo "client 构建失败"; exit 2; }

rm -rf "$VHOME" "$VWS"; mkdir -p "$VHOME/profiles/$PROFILE" "$VHOME/storages" "$VWS"
[ -f "$HOME/.dsh/settings.yaml" ] && cp "$HOME/.dsh/settings.yaml" "$VHOME/settings.yaml" || { echo "缺 ~/.dsh/settings.yaml"; exit 2; }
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
           "tables": {"workspaces": {wid: {"path": path, "title": "chat ws", "sessionIds": [],
                                            "createdAt": now, "updatedAt": now}}}},
          open(store, "w"), ensure_ascii=False, indent=2)
PY
(cd "$VHOME/profiles/$PROFILE" && "$PNPM_BIN" install --silent) >/dev/null 2>&1 || { echo "profile pnpm install 失败"; exit 2; }

nohup env DSH_HOME="$VHOME" YH_OLAP_WORKSPACE_ROOT="$VWS" "$DSH_BIN" --profile "$PROFILE" --port "$PORT" --no-open >"$LOG" 2>&1 &
DASH_PID=$!
TOKEN=""
for _ in $(seq 1 80); do
  TOKEN="$(grep -o 'token=[A-Za-z0-9_-]*' "$LOG" 2>/dev/null | tail -1 | cut -d= -f2 || true)"
  [ -n "$TOKEN" ] && break
  sleep 0.5
done
[ -n "$TOKEN" ] || { echo "实例未就绪（见 ${LOG}）"; exit 2; }
echo "[chat] 实例已启动 port=${PORT}"

# DSH 0.3.0 认证：token 换 dsh-auth cookie，后面 curl 调 /api/* 要带它（无 cookie → 401）。
JAR="$VHOME/cookies.txt"; rm -f "$JAR"
EXCH="$(curl -s -o /dev/null -w '%{http_code}' -c "$JAR" "$BASE/?token=$TOKEN")"
[ "$EXCH" = "303" ] || { echo "token 换 cookie 失败（${EXCH}）"; exit 2; }

OUT="$VHOME/browser.log"
ego-browser nodejs >"$OUT" 2>&1 <<EOF
const BASE = "http://127.0.0.1:${PORT}"
const TOKEN = "${TOKEN}"
const task = await taskSpace("yh-olap chat probe " + Date.now())
const page = task.page("p1")
await page.goto(BASE + "/?token=" + TOKEN + "&r=" + Date.now(), { timeout: 30000 })
await page.waitForTimeout(3500)
await page.evaluate(() => { const b = [...document.querySelectorAll('[role="dialog"] button, dialog button')].find(x => (x.textContent || '').trim() === '继续'); if (b) b.click() })
await page.waitForTimeout(600)
await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => (x.textContent || '').trim() === 'OLAP 工作台' || x.getAttribute('aria-label') === 'OLAP 工作台'); if (b) b.click() })
await page.waitForTimeout(2400)
await page.evaluate(() => { const b = document.querySelector('.yh-olap-chat-toggle'); if (b && !document.querySelector('.yh-olap-chat')) b.click() })
await page.waitForTimeout(700)
const model = await page.evaluate(() => (document.querySelector('.yh-olap-chat-model') || {}).textContent || '')
const canSend = await page.evaluate(() => { const ta = document.querySelector('.yh-olap-chat-input'); return !!ta && !ta.disabled })
const send = async (text) => {
  await page.evaluate((value) => {
    const ta = document.querySelector('.yh-olap-chat-input')
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, value)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    const btn = document.querySelector('.yh-olap-chat-send'); if (btn) btn.click()
  }, text)
}
await send('用 read_workspace 看一下当前工作台有哪些标签，然后一句话告诉我。')
let done = false
for (let i = 0; i < 60; i++) {
  await page.waitForTimeout(1000)
  done = await page.evaluate(() => {
    const bot = [...document.querySelectorAll('.yh-olap-chat-msg.is-bot')].pop()
    const input = document.querySelector('.yh-olap-chat-input')
    return !!(bot && (bot.innerText || '').trim()) && !document.querySelector('.yh-olap-chat-cursor') && !document.querySelector('.yh-olap-chat-typing') && input && !input.disabled
  })
  if (done) break
}
const result = await page.evaluate(() => ({
  model: (document.querySelector('.yh-olap-chat-model') || {}).textContent || '',
  user: [...document.querySelectorAll('.yh-olap-chat-msg.is-user')].map(m => (m.innerText || '').slice(0, 120)),
  bot: [...document.querySelectorAll('.yh-olap-chat-msg.is-bot')].map(m => (m.innerText || '').slice(0, 500)),
  tools: [...document.querySelectorAll('.yh-olap-chat-tool')].map(t => (t.innerText || '').slice(0, 160)),
  alert: (document.querySelector('.yh-olap-chat-alert.is-error') || {}).innerText || '',
  streaming: !!document.querySelector('.yh-olap-chat-cursor'),
}))
console.log('CHAT_PROBE ' + JSON.stringify({ model, canSend, done, result }))
await task.finish({ keep: [] })
EOF
if ! grep -q 'CHAT_PROBE' "$OUT"; then echo "FAIL 浏览器脚本失败"; tail -5 "$OUT"; exit 1; fi
J="$(grep 'CHAT_PROBE' "$OUT" | sed 's/^CHAT_PROBE //')"
echo "[chat] $(echo "$J" | head -c 1200)"
if echo "$J" | grep -q '"done":true' && ! echo "$J" | grep -q '"alert":"[^"]\+"'; then
  echo "  PASS  助手完成一轮回复"
else
  echo "  FAIL  助手未完成或有错误"; exit 1
fi
if echo "$J" | grep -q '"tools":\[[^]]'; then echo "  PASS  工具调用可见"; else echo "  WARN  本轮没有工具行（模型可能直接回答）"; fi
BOOT="$(curl -s -b "$JAR" -X POST "http://127.0.0.1:${PORT}/api/yh-olap/rpc" -H 'content-type: application/json' -H 'x-yh-olap-rpc: 1' -d '{"method":"chat.bootstrap","args":{"workbenchId":"default","tabId":"1"}}')"
MSG_COUNT="$(printf '%s' "$BOOT" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(len(d.get("messages") or []))' 2>/dev/null || echo 0)"
if [ "${MSG_COUNT}" -ge 2 ]; then echo "  PASS  对话历史可恢复（${MSG_COUNT} 条，来自隐藏 DSH Session）"; else echo "  FAIL  对话历史未恢复（messages=${MSG_COUNT}）"; exit 1; fi
echo "  ALL PASS"
