# 测试覆盖 / 文档 / 发布配置审计（2.0 工作树）

- 审计人：test-coverage-auditor（task-5）
- 审计时间：2026-11-10 18:07–18:30（Asia/Shanghai）
- 基线：`HEAD = 99a4c14`（v1.0.13）；被审计对象是**未提交的 2.0 工作树**
  （`git status`：22 个已跟踪修改 + 3 个删除 + 15 个未跟踪，共 40 条）。
- **快照警告**：审计期间队友在并发编辑工作树，本报告按 18:07–18:25 的实际文件内容记录，**结论以团队冻结
  工作树后复跑为准**。观察到的时间线：
  - 18:10:43–18:11:03：`store.js`/`chat-controller.js`/`modals.js`/`workbench.js`/`AGENTS.md` 被修改
    （`workbench.js` 的树展开断点由 1180 改为 1080，与 AGENTS.md 对齐；新增 `activeTabId` UI 偏好持久化）；
  - 18:20:51：`test/unit/assistant-tools.test.mjs` 新增 1 条 write_sql newTab/ack 用例（单测数 60 → 61）；
  - 18:2x：`assistant-tools.js`/`styles.css`/`workspace.js` 等继续修改；`docs/review/host-assistant.md`
    （另一位审计者的报告）出现；
  - `plugin/dist/client.js` 最后构建于 18:10:27，之后源码又有编辑，**当前 dist 落后于 src**（见 P1-6）。
- 未做（按红线）：verify.sh 浏览器段（`REQUIRE_BROWSER=0`）、`test/desktop-check.mjs`（会操作真实运行中的
  App 实例）、`test/chat-turn-probe.sh`（真实模型调用/真实凭据）。desktop-check/chat-turn-probe 只做静态审查。

## 0. 结论摘要

| 级别 | 数量 | 一句话 |
|---|---|---|
| **P0** | 1 | 4 条 HTTP 路由只校验来源 IP（loopback），**非预检的实际请求不校验 Origin / Content-Type**：任意网页可用 `text/plain` 简单请求跨源调用 RPC 写/删本地文件、清空对话（探针已证实），无任何测试覆盖。 |
| **P1** | 7 | 助手 write/ack 主链路零自动化覆盖；SSE turn 生命周期（409/stop/断连/NO_MODEL）零测试；verify.sh 浏览器段被跳过仍报 `ALL PASS` 且 exit 0（42/71 条断言未执行）；verify 浏览器段非 hermetic（依赖真实 `~/.config/yh_bigdata` 与外网）；`shared/workbench-state.js` 与 client 存在双实现漂移；dist 无「与 src 同步」自动校验且当前已落后；AGENTS 写的 180s 总超时未实现。 |
| **P2** | 约 14 条 | 迁移失败路径、wsLoad 失败静默+自动保存可能覆盖、format/run 无测试、窄屏/light theme 无测试、若干弱断言/合成 DOM、desktop-check 未钉住 origin 且「只读」不成立、CORS 白名单无单测、文档与实现不一致、发布配置（lock/LICENSE/未跟踪文件）问题。 |
| **P3** | 约 12 条 | 弱阈值、用例枚举不全、死代码、测试脚本可运维性（旧日志/固定 /tmp/无 preflight/无覆盖率/前置依赖未文档化）等。 |

## 1. 亲自执行结果（命令 + 原始结论）

| # | 命令 | 结果 | 证据 |
|---|---|---|---|
| 1 | `cd plugin && npm run build && npm run check` | ✅ 通过；build 后 dist 内容**未变化** | `built .../dist/client.js (580.6 KiB)`；前后 sha256 均为 `c396eebd…5989`；`node --check` 通过 |
| 2 | `node --test test/unit/*.test.mjs` | ✅ 60 pass / 0 fail（18:07）；转 61（18:20 队友新增 1 条后复查仍全过） | Node TAP：`t 60 → 61`，`pass 60 → 61`，`fail 0` |
| 3 | `node test/tool-case-0.2.0.mjs` | ✅ ALL PASS（19 条 PASS） | 运行时 dsh@0.2.1-rc.5；4 路由注册、3 个 RPC、4 个 schema、6 个只读边界全过 |
| 4 | `REQUIRE_BROWSER=0 PORT=5305 bash test/verify.sh` | ✅ PASS=29 FAIL=0；浏览器段 SKIP；退出码 0 | 见下注；清理正常（5305 无监听、`/tmp/yh-olap-verify-*` 已删、无残留进程） |
| 5 | 额外：内存构建 vs 已提交 dist（只读对比脚本，见附录） | ❌ **dist 落后于 src** | fresh 595,693 B vs dist 594,764 B；dist 仍含旧串 `1180`，新源码为 `1080`；`DIST_UP_TO_DATE false` |
| 6 | 额外：host 路由探针（桩 ctx，见附录） | ❌ 发现 P0-1 | 伪造 Origin 的非预检 POST 返回 200 并落盘/删文件 |

> 注 1：第 3、4 项在 18:07–18:09 对当时工作树执行；此后源码又被并发编辑（见顶部「快照警告」），
> 最终校验请以 Lead 在冻结工作树上复跑为准。第 1 项 build 在 18:08 确认当时 dist 与 src 一致。
>
> 注 2：verify.sh 的 71 条 `ok` 断言中，浏览器段占 42 条；`REQUIRE_BROWSER=0` 时全部不执行，但汇总仍打印
> `PASS=29 FAIL=0 / ALL PASS` 并 exit 0（`test/verify.sh:178-182`、`:534-537`）。

## 2. P0

### P0-1 实际请求不校验 Origin/Content-Type，跨源简单请求可写 RPC（安全边界弱于文档叙述）

**证据**
- 代码：`plugin/src/host.js:685-691`（`guard`）——OPTIONS 走预检校验（`:678-684`），但**非 OPTIONS 的实际请求
  只调用 `isLoopbackRequest()`**（`:646-650`），不检查 `Origin`，也不要求 `content-type: application/json`。
  4 条路由（`:693-752`）都走同一 `guard`。`readJsonBody()`（`:659-673`）不校验 Content-Type。
- 探针（`/tmp/yh-audit/cors-probe*.mjs`，桩 ctx 装载真实 `host.js`，仅写 /tmp 工作区）实测：
  ```
  OPTIONS evil origin => 403                       # 预检确实被拒（现有测试也覆盖这条）
  POST evil origin text/plain => 200 {"ok":true,"name":"cors-probe","kind":"sql"}
  侧写文件是否写入 => true                          # ws.workspace.save 被执行
  evil-origin ws.workspace.remove => 200 {"ok":true}; 1.sql 已被删除 => true
  evil-origin chat.clear => 200 {"ok":true}
  non-loopback POST => 403                          # 仅 loopback 这一道门
  ```
- 可调用的写/危险方法不止工作区：`host.js:326-421` 的 `olap.accounts.save/remove`（改写真实
  `~/.config/yh_bigdata/accounts.json`）、`ws.workspace.remove`（删 SQL 文件）、`chat.clear`、
  `chat` SSE 路由（会发起真实模型调用，消耗真实 OLAP/模型凭据）。这些路由**不需要 DSH token**
  （verify.sh 的 `:135` 起 curl 不带 cookie 即 200）。
- 文档现状：AGENTS.md:104-106 只写「实际请求仅 loopback」，把 loopback 当作边界，但浏览器发起的
  `fetch(..., {mode:'no-cors', headers:{'content-type':'text/plain'}})` 正是「loopback + 无预检」的路径。

**风险**：用户在任意网页停留时，该页可：覆盖/删除 `~/.yh-olap/workspace/default/sql/*`（丢失 SQL）、
清空对话、篡改 OLAP 账号配置、可能触发带真实凭据的只读 SQL 与模型调用（产生费用/数据查询）。
Chromium 的 Private Network Access 预检对「公网页 → localhost」有一定缓解（本实现会 403 挡住 PNA 预检），
但 PNA 并非所有浏览器/所有版本都强制；Safari/Firefox 及非浏览器本地进程均无此缓解。**现有测试对这种
攻击形态零覆盖**（verify.sh 只测 OPTIONS 403，不测实际请求）。

**建议**
1. 在 `guard()` 中对非预检请求增加：
   - 存在 `Origin` 时必须在白名单内，否则 403（与本端口同源 `http://127.0.0.1:<port>` 也需显式放行或走同源分支）；
   - 或校验 `Sec-Fetch-Site: same-origin|none`（无该头的非浏览器客户端可另行用 token 方案）；
   - 要求 `content-type: application/json`（挡住 `text/plain` 简单请求），并拒绝缺 header 的 POST。
2. 把 `corsHeadersFor()` / `isLoopbackRequest()` / 新的 origin 判定抽成可导出的纯函数，补单测：
   `dsh-app://app`、`http(s)://127.0.0.1[:p]`、`localhost`、`[::1]`、大写、`127.0.0.1.evil.com`、
   `http://127.0.0.1.evil.com`、`null`、缺 Origin；并加「evil origin + text/plain POST → 403」集成断言。
3. 同步修订 AGENTS.md:102-107 的安全叙述，标明「仅 loopback 不构成浏览器侧授权边界」。

## 3. P1

### P1-1 助手写入主链路（write_sql → SSE action → 客户端 apply → POST /chat/ack → Host tool 结果）零自动化覆盖

**证据**
- verify.sh 唯一的「助手动作」用例是 `test/verify.sh:365-379` / 断言 `:497`：通过
  `window.__YH_OLAP_DEBUG__.applyAction(...)` **直接调用客户端函数**，完全跳过 SSE `action` 事件、
  `postAck()`（`chat-controller.js:137-141`）、`POST /chat/ack`（`host.js:729-738`）与
  `askClient()` 的 3s 超时（`host.js:461-475`）。
- `tool-case-0.2.0.mjs` 只断言 4 条路由「注册存在」，不调用 SSE/ack/stop handler。
- 可选 `test/chat-turn-probe.sh` 的提示词只要求 `read_workspace`，不触发 `write_sql`，且默认不跑。
- 单测 `assistant-tools.test.mjs:71-113` 用**手工桩** `applyAction` 模拟 ack 成功/失败（含 18:20 新增的
  `write_sql newTab 按 ack 返回 tabId 补建 Host 副本` 用例），但都不经过真实 HTTP/SSE 往返。

**风险**：2.0 的核心卖点（助手改 SQL）唯一路径未验证。ack URL 错、ack 字段解析错、ack body 未读全、
客户端 `applyAction` 抛错被吞、3s 超时逻辑退化，任何一处坏掉都不会有测试变红；最坏情况是「模型说已写入、
编辑器实际没写」，与 AGENTS.md:135-136、:247 明令「不得谎称成功」直接冲突。

**建议**：
1. 把 `runChatRoute` 重构成可注入依赖的模块（fake `llm`/fake `res`/fake `req`），单测断言：
   `write_sql` 工具 → 收到 `action` 事件 → 不回 ack 时 3s 后工具返回 `ok:false`（而不是成功）；
   回 ack 后 host turn 副本按 ack 的 `tabId` 更新。
2. verify.sh 增加一条**不依赖真实模型**的端到端断言：在浏览器注入一个假的 SSE 消费路径不可行，
   可改为在隔离实例上直接 POST `/api/yh-olap/chat` 时用测试专用注入（见 P1-2 重构）验证，或
   在 `chat-turn-probe.sh` 把提示词改成「用 write_sql 把当前 SQL 改成 …」，断言编辑器 DOM 变化 +
   `/tmp` 工作区文件内容 + 无 error alert（保留「真实模型」成本，但覆盖 ack 链路）。

### P1-2 SSE turn 生命周期（NO_MODEL / 409 / stop / 客户端断连 / tool 事件）无任何自动化测试

**证据**：全仓 grep 结果——
- `/api/yh-olap/chat` 只在 `verify.sh:148`（发 `{}` 期望 400 + CORS 头）与 `:150`（evil origin 的 OPTIONS）
  出现；没有任何一次带合法 `message` 的请求；
- 无 `409`、`/chat/stop`、`/chat/ack` 的调用测试（`grep -rn "409\|chat/stop\|chat/ack" test/` 仅命中路由名单断言
  `tool-case-0.2.0.mjs:77`）；
- 无 `NO_MODEL`、无断连 abort 测试；`res.on('close')` 分支（`host.js:537`）无法被现有用例触达。

**风险**：`assistant.js` 的循环本身有 4 条单测（文本流、工具调用、模型错误、取消、轮次上限），
但 host 侧的 SSE 外壳（`host.js:517-613`）整段无覆盖：turn 冲突、取消、断连、错误落盘、`done` 负载、
chat.json 合并（`:602-608`）都只靠人工。回归时最典型的症状是「助手一直转圈/第二次提问 409 卡死」。

**建议**（按投入从小到大）：
1. 抽 `createChatRuntime({ llmFactory, loadChat, saveChat, activeMap, now })` 纯逻辑模块，单测：
   - 无 route → `error{code:'NO_MODEL'}` + `done.interrupted=true`，且 activeChats 释放；
   - 同 workbench 第二个请求 → 409（可直接单测 activeChats 判定函数）；
   - `/chat/stop` → abort 后 `runChatTurn` 抛 `ABORTED` → `done{interrupted:true}` 且 activeChats 清空；
   - 客户端断连（res `close` 且 `writableEnded=false`）→ abort；
   - 失败时 chat.json 落盘一条 `isError` assistant 消息。
2. 至少加一条**确定性**的 HTTP 集成测试：隔离实例（无模型配置时）POST `/api/yh-olap/chat`
   `{"workbenchId":"default","message":"hi"}` → 断言 200 + `text/event-stream` + 首帧 `error.code=NO_MODEL` +
   `done` 帧 + 最后 `chat.json` 有 user 消息。不需要模型、不需外网，可进 verify.sh。
3. 顺带把 `/chat/stop` 对「已取消后 409 释放」的行为也覆盖（现在 stop 只 abort，不删 activeChats 条目，
   见 P3-3）。

### P1-3 浏览器段被跳过时仍输出 `ALL PASS` 且 exit 0（假绿）

**证据**：`test/verify.sh:178-182` 只在 `REQUIRE_BROWSER=0`/无 ego-browser 时打印 `SKIP`，不改变汇总；
`:534-537` 无条件 `[ "$FAIL" = "0" ] && ALL PASS; exit 0`。实测 `REQUIRE_BROWSER=0` 输出
`PASS=29 FAIL=0 / ALL PASS`，而 42/71 条 UI 断言根本没执行。
另外 `verify.sh:180` 的 `! command -v ego-browser` 分支同样是静默降级，不提示影响范围。

**风险**：CI、无 ego-browser 的机器、或人为跳过时，「验证通过」可被当作发布依据，但真正的 UI 行为
（入口/面板/编辑器/补全/主题/助手挂载）一条都没证明。这是最容易造成「本地绿、线上坏」的机制。

**建议**：
1. `SKIP` 时汇总改为 `PARTIAL（host 29 过；UI 42 未执行）`，并在未显式允许时 exit 非 0；
   或拆分 `verify-host.sh`（必跑）与 `verify-ui.sh`（可选），文档明确两者状态。
2. 在 README/AGENTS 的验证流程中标注「REQUIRE_BROWSER=0 不算完整验证」。
3. 有条件的机械化检查：`env REQUIRE_BROWSER` 未设置且无 ego-browser 时打印醒目警告并置 exit code 2。

### P1-4 verify.sh 的「隔离」不完整：浏览器段依赖真实账号/外网，且可能写真实配置

**证据**
- `test/verify.sh:110` 只设置 `DSH_HOME="$VHOME"` 与 `YH_OLAP_WORKSPACE_ROOT="$VWS"`；而 host 的
  OLAP 账号/会话路径在模块加载时由 `homedir()` 固定：`plugin/src/host.js:20-23`
  （`~/.config/yh_bigdata/{accounts,session,config}.json`），**没有环境变量可重定向**。
- 浏览器段要切 hive 才能断言 `sessionHiveEnabled`（`verify.sh:246-256`、`:490`），数据源来自
  `olap.datasource`（`host.js:366`，真实 `https://prokongbigdata.yonghui.cn`）。数据源加载失败时
  `resources.js:14-15` 静默 return，浏览器断言只会以「sessionHiveEnabled=false」失败，看不出是网络/账号问题。
- 账号会话过期时 `ensureAuth → doLogin → writeJson(SESSION_PATH,…)`（`host.js:92-104`）会**写真实
  `~/.config/yh_bigdata/session.json`**。
- 与 AGENTS.md:243-244 红线「`test/verify.sh` / `chat-turn-probe.sh` 只碰 `/tmp` 下的 home/workspace」
  不符（实际还会读真实账号文件，过期时写真实 session）。
- 桌面 `desktop-check` 同理依赖真实账号（见 P2-6）。

**风险**：测试结果依赖机器账号/网络，别人机器上「莫名其妙失败」；且测试可能改用户真实会话文件。
本次 `REQUIRE_BROWSER=0` 运行未触碰真实 OLAP（host 段只调 `chat.bootstrap`/`ws.*`），但浏览器段会。

**建议**：
1. host 侧支持 `YH_OLAP_CONFIG_ROOT`（默认 `~/.config/yh_bigdata`）并在 verify.sh 里重定向到 `/tmp` 夹具；
   `YH_CHAT_*` 脚本同样处理。
2. 浏览器段前置健康检查：`rpc olap.datasource` 失败时明确输出「SKIP：无 OLAP 账号/网络（非产品失败）」
   并单独计数，不混入 FAIL。
3. 更新 AGENTS 红线，如实描述依赖；或给 verify 增加离线 fixture 模式（桩 datasource 数据）。

### P1-5 工作台状态纯函数双实现，已出现语义漂移，单测只覆盖其中一份

**证据**
- AGENTS.md:34 把 `src/shared/workbench-state.js` 定位为 host/client 共用纯函数；但 client 的
  `plugin/src/client/workspace.js:386-430` 自己又实现了一套 `set_sql`/`set_result`（**没有 import shared**）。
- 两套语义已不同：
  - 行区间替换：shared `replaceLines`（`shared/workbench-state.js:52-58`）允许 `lines[0]=arr.length+1`
    （在文末追加）；client `workspace.js:406-411` 把首行夹到 `arr.length`（替换最后一行）。同一
    `write_sql{lines:[100,100]}` 在 host 副本与编辑器里结果不同。
  - `executeId`：shared `applyResultOp`（`:88-100`）用 `o.executeId || tab.executeId`（空串保留旧值）；
    client（`workspace.js:424`）显式 `if (a.executeId !== undefined) target.executeId = a.executeId || ''`
    （空串清空）。失败回显时两边状态会分叉。
- 单测 `test/unit/assistant-tools.test.mjs`/`assistant-loop.test.mjs` 只经 shared 版本；
  client 版本只有 verify.sh:366-379 走一次 happy path（且不比较 host/client 结果一致性）。

**风险**：Host 的 turn 副本说「已写入/结果是哪一版」，与编辑器实际内容不一致——正是 AGENTS.md:148-149
专门警告过的「id/内容错位」类 bug 的温床；这类漂移没有测试会抓。

**建议**：
1. client 改为 `import { applySqlOp, applyResultOp } from '../shared/workbench-state.js'`（构建已 bundle src，
   路径可用），删掉重复实现；或反向让 host 依赖同一函数。
2. 给 shared 增加专门单测（目前没有 `workbench-state.test.mjs`）：`replaceLines` 首/尾/越界/空文件、
   `applyResultOp` executeId/errMsg/bottomTab、`nextTabId` 与 `__wsKnownFiles`、`compactState` 默认 4k/14k。
3. verify.sh 增加一条「host 端 turn 副本与客户端编辑器内容一致性」断言（可借 ack 返回的 tabId+sql）。

### P1-6 dist 与源码新鲜度无自动校验；当前工作树 dist 已落后

**证据**
- 审计开始执行 `npm run build && npm run check` 时 dist sha256 未变（`c396eebd…`），当时一致。
- 随后队友并发修改 `workbench.js`（18:11:03 起 1080 断点）等文件；dist 最后构建时间 18:10:27。
  只读对比（内存构建，未写 dist）结果：18:15 时 `fresh 595,693 B / dist 594,764 B`，18:23 复查
  `fresh 595,776 B / dist 594,764 B`（源码仍在被改）、两次 `UP_TO_DATE=false`；dist 内含旧串 `1180`，
  新源码为 `1080`。
- 现有验证流程会**掩盖**该问题：`verify.sh:66` 在测试前无条件 `node build.mjs`，把 dist 悄悄改回最新；
  `npm run check`（package.json:25）只做语法检查；仓库没有任何「dist == build(src)」断言。
- `plugin/dist/client.js` 是提交产物（AGENTS.md:57、plugin/package.json files 含 dist）。

**风险**：若提交前没跑 verify/手工 build，会发布旧 bundle（这次差 929 B，含断点修复）；反之 CI 里
`build && git diff` 若没做，无法发现。`prepack: npm run build` 覆盖了 npm 发布路径，但不覆盖 git commit。

**建议**：
1. 加脚本 `scripts/check-dist.mjs`（esbuild write:false 内存构建 + 与 dist 比对，参考附录脚本），
   接进 `npm run check` 或 verify.sh 第 0 步；失败信息给出「运行 npm run build」。
2. 验证流程/CI 增加 `npm run build && git diff --exit-code -- dist/client.js`。
3. 本次提交前必须重跑 build（把 1080 断点推进 dist）。

### P1-7 AGENTS 承诺的「180s 总超时」未实现

**证据**：AGENTS.md:132「循环上限：6 轮模型 / 12 次工具 / 180s」；`assistant.js:6-8` 只有
`MAX_MODEL_ROUNDS=6`、`MAX_TOOL_CALLS=12`、`MAX_TOKENS=4096`。全仓 grep 无 turn 级 deadline
（`grep -rn "180" plugin/src` 只命中 curl `--max-time` 与 CSS/宽度）。`runChatTurn`（`:229-303`）只在
轮次/工具次数处检查，`streamModel`（`:189-213`）没有总时长判断。

**风险**：模型流卡住（网络半断、provider 不发 finish）时 turn 可无限挂起，前端一直 `streaming`，
只能靠用户点停止；Host 的 `activeChats` 也一直被占用（第二个请求 409）。AGENTS 与实际不符 = 契约失效。

**建议**：给 `runChatTurn` 加 `deadlineMs=180000`，每轮/每次工具前检查并抛 `TURN_TIMEOUT`；
`host.js` 捕获后发 `error{code:'TURN_TIMEOUT'}` + `done{interrupted:true}` 并释放 activeChats；
单测用 fake llm 延迟超过 deadline（可用可注入 clock）断言失败码；或如确定不需要，改 AGENTS 删除 180s 表述。

## 4. P2

### P2-1 工作区迁移/历史的关键失败路径无测试
- 证据：`workspace-store.js:49-102`（`ensureWorkbench`）：失败整体 `try/catch` 吞掉（`:94-99`）、
  `ensureState.done` 全局只跑一次（`:36`）；单测 `workspace-path.test.mjs:56-76` 只覆盖 happy path
  （有旧目录→拷贝成功、不删旧文件）。未覆盖：default 已有 SQL 时不迁移；copyFile/readdir 失败不阻塞；
  `migration.json` 内容；`sessionId` 旧别名（`host.js:426-432`）；`chat.json` 200 条上限与
  role/空文本过滤之外的坏 JSON 恢复（`loadChat` 返回 []，`:169-176`）。
- 风险：迁移逻辑是 2.0 首次升级的唯一数据搬运路径，失败被吞 = 用户看到空工作台但无任何提示；
  写成 bug（如覆盖已有 default、重复迁移）无测试可挡。
- 建议：补 `workspace-store` 失败注入单测（mock `node:fs/promises` 或直接给根目录不可写）；
  加 legacy `sessionId` 别名的 RPC 单测；加 chat 上限/坏文件/原子写临时文件不残留断言。

### P2-2 工作区加载失败静默 + 自动保存可能覆盖已有文件（数据丢失风险，无测试）
- 证据：`client/store.js:120-159` `wsLoad`：`if (!r || !r.ok) { wm.loaded = true; cb(); return }`（`:124`）
  失败时**直接当空工作区继续**，无 toast/错误态；随后任何编辑走 `wsPersistAll`（`:99-117`），
  对 id 命中旧文件的标签执行 `ws.workspace.save`（`:111`）——即用空/新内容覆盖既有 `1.sql`。
  `callHost('ws.workspace.save')` 的失败也没有任何 UI 反馈（无 `.then` 错误分支）。
- 风险：Host 重启/瞬时 RPC 失败时打开工作台 → 显示空 Tab1 → 用户打字 → 覆盖真实 SQL 文件。
- 建议：wsLoad 失败进入显式错误态（toast + 禁止自动保存/提供重试），或读取失败前不加载默认 tab；
  补充「list 失败」客户端的可测路径（把 wsLoad 的错误分支抽成纯函数或允许注入 fetch）。
  保存失败加 toast；可用 Playwright 拦截 `/rpc` 返回失败来测。

### P2-3 `format.js`（419 行纯函数）与执行链路（`run.js`）无自动化测试
- 证据：`test/unit/` 无 format 测试（`grep -l format test/unit/*.test.mjs` 只命中词表用例）；`format.js:111`
  `formatSql` 是 README/AGENTS 明示的「永辉风格 SQL 格式化」；`run.js`（302 行：执行/停止/轮询/分页/下载）
  在 verify.sh 浏览器段也没有按下「执行」的用例（全脚本无 `.yh-olap-fbtn` 执行点击），只有助手
  `set_result` 直接回显。
- 风险：格式化是高频手动操作，parse/缩进回归完全静默；执行/停止/轮询/下载是产品主功能但只在真实环境里被人工用过。
- 建议：给 `format.js` 加 table-driven 单测（select/join/CTE/子查询/注释/字符串/关键字大小写/幂等性
  `format(format(x))===format(x)`）；`run.js` 至少把「轮次/超时/abort 映射」抽纯函数单测，
  浏览器段加一条「点执行 → 无网络时结果区显示错误而非永远 running」的本地可断言路径（可用桩 RPC 或断言错误 UI）。

### P2-4 响应式（窄屏）/ light theme / reduced-motion 无测试；树默认展开只 log 不断言
- 证据：`verify.sh` 无 `setViewport`/`innerWidth`/light 相关（grep 无）；只手动切 dark（`:381`）。
  `treeInitiallyOpen` 在 `:214` 记录但 bash 段从不断言（`:487` 只断言 toggle 可切换，初始状态 passed 即绿）。
  `AGENTS.md:189-195` 有「宽屏默认展开/`<1120` 助手浮层/`<880` 树抽屉/reduced transparency/motion」契约。
- 风险：2.0 重写了全部样式，最可能回归的是窄布局与浅色对比度（白字白底）；现在没有任何自动证据。
- 建议：浏览器段加 2 个 viewport：1280（断言 `.yh-olap-left` 默认存在 + `data-yh-theme=light` 时关键
  颜色 computed style 非白底白字/对比度 ≥4.5）与 900（`.yh-olap-left` 初始不存在、`is-narrow` 类存在、
  Esc 关闭助手）；树默认展开单独断言（`treeInitiallyOpen === true`）；补 `prefers-reduced-motion` 的
  `emulate` 断言动画时长 ≈0（ego-browser 若支持 emulateMedia）。

### P2-5 两条「弱/假」断言：panelInMain 兜底选择器、下载弹窗用测试自建 DOM
- 证据：
  - `verify.sh:208`：`[...] '[data-slot="main"] [data-yh-olap-root], [data-yh-olap-root]'`——第二个 fallback
    让该值恒等于 `panel=true`，`:478` 的「面板挂在 main（不是右侧栏）」实际没有独立证据。
    （静态确认宿主渲染器会给 keyed main 加 `data-slot="main"`，见证据附录；断言可以收紧。）
  - `verify.sh:439-455`：下载详情弹窗测试**手工 createElement 拼 `.yh-olap-modal.yh-olap-dlmodal` 及其子类名**，
    再量 CSS；它验证的是 CSS 规则，不是真实 `DownloadDetailModal` 组件（`results.js:207-224`）。
    若组件结构/类名重构而测试 HTML 未同步，仍会绿（或反之）。
- 风险：这两个断言给了「已验证」的错觉；真实回归（面板挂错列、弹窗组件坏）不会被发现。
- 建议：去掉 `panelInMain` 的 fallback；弹窗改为真实路径：隔离实例无真实工单时，通过
  `window.__YH_OLAP_DEBUG__` 或暴露一个只读测试钩子打开真实 `dlDetail` state（或直接渲染组件用的
  最小 fixture 数据），断言真实 DOM 而不是自建 DOM。

### P2-6 `desktop-check.mjs`：未钉住桌面 origin，且「只读验证」不成立
- 证据：
  - 脚本从不检查 `location.origin === 'dsh-app://app'`（`desktop-check.mjs:42` 记录 `origin`，`:91` 只打印；
    所有 CORS 结论都建立在「当前页是桌面 App」的假设上）。若 CDP 选到 web 页面（`:16` 的 fallback
    `find(t=>t.type==='page')`），`http://127.0.0.1` 同源下 RPC 当然 200，脚本仍 PASS——**假绿**。
  - 文件头 `:1-8` 与 README:32 称「只读」，但 `:56-59` 会点击左侧入口挂载工作台 → 客户端
    `workbench.js` 初始化调用 `ws.workspace.list` → host `ensureWorkbench` 可能**真实迁移旧工作区并
    写 `~/.yh-olap/workspace/default/`**（`workspace-store.js:49-102`）、`migration.json`；
    还会发 `olap.datasource` 等真实网络请求、可能触发真实登录并写 session.json。
- 风险：桌面 CORS 这一「核心证据」可能测的是错页面；「只读」承诺不实（首次升级会写真实工作区，
  属于预期行为但脚本声明为只读，容易误判）。
- 建议：加 `check('页面 origin = dsh-app://app', v.origin === 'dsh-app://app')` 并在选 target 时按 origin
  过滤（`targets.filter(t => t.url.startsWith('dsh-app://'))`，选不到 exit 2）；文档改成「会挂载工作台，
  可能触发一次性工作区迁移」，或提供不点击入口的纯 RPC 模式（CDP 用 page.evaluate 直接 fetch）。

### P2-7 CORS 白名单/loopback 判定无单测，只有 2 个 curl 用例
- 证据：`verify.sh:146-151` 仅覆盖 `dsh-app://app` 预检 204 + `https://evil.example` 预检 403；
  `localhost`/`[::1]`/端口/大小写/子域名等白名单分支（`host.js:629` 正则）与 `isLoopbackRequest`
  （`:646-650`，含 `::ffff:127.0.0.1`）没有测试；非回环 403 也未测。
- 风险：安全相关正则的手滑（如未锚定、白名单过宽）不会被发现；与 P0-1 修复应一起补。
- 建议：把两个纯函数导出，配套单测矩阵；verify.sh 增加 `Origin: http://localhost:PORT` 预检 204、
  `Origin: http://127.0.0.1.evil.example` 403。

### P2-8 文档与实现不一致（逐条）
| # | 文档 | 实现 | 影响 |
|---|---|---|---|
| a | AGENTS.md:132「180s」 | 无 turn deadline（P1-7） | 契约失效 |
| b | AGENTS.md:107「不要再回退到相对路径」 | `plugin/src/client/rpc.js:8-18,37-39` 在无 `__DSH_TRANSPORT__` 时回退相对路径（文件注释也写明回退） | 文档与代码互相打脸；web profile 依赖该回退，desktop 不应依赖；建议文档改为「桌面必须绝对基址，web 同源可回退」 |
| c | AGENTS.md:105「所有响应带 CORS、`Vary: Origin`、`no-store`」 | `host.js:632-643`：非白名单/无 Origin 的响应没有 ACAO/Vary；预检 403 也无 | 表述过宽；按实际写清「白名单内带」 |
| d | AGENTS.md:200-201「`__YH_OLAP_DEBUG__` 是**只读**调试钩子」 | `workbench.js:136-141` 暴露的 `applyAction` 可**写**编辑器状态（verify.sh 正用它写） | 建议改称「测试钩子（可写），非业务 API」 |
| e | `docs/HISTORY.md:15`「2026-11 重构为『主 profile 右侧栏工具 + CodeMirror 6』」与 `:20`「## 2.0（2026-11）独立工作台」 | 两次 2026-11 重构（1.x 右侧栏 → 2.0 左侧工作台），时间线未区分版本 | 读者会误以为 2.0 还是右侧栏；建议补版本号与月份 |
| f | `AGENTS.md:122-123` UI 偏好列表（树宽/折叠、编辑器比例、助手开合） | 并发新增了 `activeTabId` 持久化（`store.js:173,207,218`、`workbench.js:124`） | 文档滞后；且该新功能无任何测试（verify 刷新恢复不校验 activeTab） |
| g | `plugin/README.md:11-12`「把本目录加入 profile 的 dsh.profile.bundles」 | 实际应加包名 `dsh-yh-olap-workstation`（根 README:26 正确） | 易把目录路径写进 bundles；按根 README 改 |

### P2-9 发布配置问题
| # | 问题 | 证据 | 建议 |
|---|---|---|---|
| a | `package-lock.json` 的 peer 范围过期：lock 记录 `@deepseek-ai/dsh": "^0.2.0-rc.1"`，package.json 已改 `>=0.2.1-rc.5 <0.3.0` | `plugin/package-lock.json:17` vs `plugin/package.json:42`（`npm ci --dry-run` 仍通过，但 lock 元数据已不一致） | 跑一次 `npm install --package-lock-only` 后提交 |
| b | 仓库无 `LICENSE` 文件，但 package.json `license: MIT`、根 README:90「MIT」、`plugin/THIRD_PARTY_NOTICES.md` 尾注「see repository LICENSE, if present」 | `ls LICENSE*` 无输出；根 `.gitignore`/files 均未含 | 补 MIT LICENSE；`plugin/package.json:14-22` files 增加 `LICENSE`（参考 media-desk 的 files） |
| c | 重复声明版本要求：`peerDependencies.@deepseek-ai/dsh` + `engines.dsh` | `package.json:41-43,68-71`；dsh-app-boot 逻辑：有 `engines.dsh` 时 peers 被忽略；参考插件 dsh-media-desk 只写 engines | 删 peerDependencies（或写清为何保留），减少 npm 解析噪音 |
| d | `test/chat-turn-probe.sh` 未跟踪（`??`），却被 README:80、AGENTS.md:65/235 引用 | `git ls-files` 无该文件；HEAD 里是已删的 `test/model-turn-probe.sh` | 提交时成对 add；否则新克隆按文档执行会报文件不存在 |
| e | `docs/preview-workbench-dark.png`、`docs/preview-workbench-light.png` 未跟踪且全仓无引用 | README/AGENTS 无 `![...]`/链接；文件 17:55 生成 | 要么在 README 增加截图段落并提交，要么删除，避免仓库垃圾 |
| f | 2.0 新源码/测试全部未跟踪（15 项） | `git status`：assistant*.js、workspace-store.js、shared/、client 4 个新文件、test/unit 4 个新测试、chat-turn-probe.sh | 提交前用 `git add -A`（或逐项）核对，别只 add 已修改文件 |
| g | dist 已落后（P1-6） | 见上 | 提交前 `npm run build` + `npm run check` |

### P2-10 助手循环的「失败不中断/工具次数上限」与提示词契约无测试
- 证据：`assistant.js:279-283` 把工具异常转 `ok:false` 继续、`:269-273` 12 次工具上限；单测
  `assistant-loop.test.mjs` 只测工具成功、轮次上限（6 轮）与模型错误，无「工具失败后仍把 isError
  tool 消息放回 messages 并继续」、无 12 次上限。`assistant-prompt.test.mjs` 对 buildSystemPrompt
  只做正则级断言（`/read_workspace/`、`/只读/`），不校验「先读后写/不编造/只读边界」等关键段。
- 风险：AGENTS.md:132 的失败语义与提示词边界是行为契约，回归无保护。
- 建议：补 2 条循环单测 + 1 条 prompt 关键段断言（或快照）。

## 5. P3（弱断言 / 低风险 / 可运维性）

1. **verify.sh 其它弱断言**
   - `:152-153` favicon 只验 `content-type` 含 svg，未验内容是 DSH 自带（插件可提供自己的 SVG 仍绿）；
     manifest 完全没测（AGENTS.md:15 声称不覆盖 manifest）。
   - `:131` `default: standard` 未匹配只 WARN 不 FAIL——「不劫持默认 preset」是红线，建议至少有条件失败。
   - `:496` `grep -q 'ndv'` 匹配整个 JSON（含 `docAfterTab`），不能区分「补全列表有 ndv」与「Tab 接受了」；
     `:501` 才是 Tab 断言。建议分开记录 `completion` 字段并 `grep '"completion=.*ndv'`。
   - `:512-513` 深色对比度阈值 3（正文 12px 应按 4.5）；`:526` `scrollH <= innerH+2` 的 2px 容差来源不明。
   - `:244` `botTabAiry` 里 `align === 'flex-end'`、`afterH==='3px'` 等取整/浮点假设在 DPR 变化下可能脆。
2. **checkReadOnly 的用例枚举不全**：`assistant-tools.js:67` 的 18 个禁用词只测了约一半；工具用例
   `tool-case-0.2.0.mjs:123-130` 与单测重复且更少。建议 table-driven 覆盖全部禁用词/多语句变体/注释/
   字符串/反引号标识符/CRLF/尾分号；并显式记录「`show create table`、`explain analyze` 会被误拒」是
   有意保守还是待改（实测二者均 `ok:false`）。
3. **`/chat/stop` 不清 `activeChats`**：`host.js:740-752` 只 `rec.abort.abort()`，不 delete；正常流程由
   `runChatRoute` 收尾释放（`:611`），但若 `runChatRoute` 在 `activeChats.set` 之后、进入 main try 之前
   抛错（如 `res.writeHead` 抛），条目会永久残留 → 后续请求全 409 且 stop 也清不掉。建议 stop 里
   `setTimeout/`.finally` 释放或把 set 放到 try 内；补单测。
4. **并发/残留**：`verify.sh` 用固定 `$TMPBASE/yh-olap-verify-{home,ws}`（`:25-26`）、硬编码
   `/tmp/yh-olap-unit.log`（`:70`）；两进程/两人同时跑会互删 home（本次按任务用 PORT=5305 避端口，
   但 home 仍冲突）。建议 `mktemp -d` + 本进程日志；增加端口占用预检（chat-turn-probe 有 `lsof`，
   verify 没有）。
5. **前置依赖未文档化**：README「开发」段落没写需要 `pnpm`、`python3`（verify.sh:93 用它造 workspace.json）、
   `dsh` CLI、`ego-browser`；`tool-case` 找不到 DSH 包时只报 `DSH_ROOT=<...>`（`tool-case-0.2.0.mjs:39`），
   README/AGENTS 未提这个兜底。
6. **无覆盖率工具**：`node --test` 未开 `--experimental-test-coverage`，没有函数级覆盖数字；host.js（759 行）
   在单测层覆盖接近 0（仅 tool-case 间接导入 3 个 RPC）。
7. **死代码/陈旧注释**：`host.js:15` 导入 `applySqlOp` 未使用；`assistant.js:306-314` `probeModel` 全仓无调用；
   `desktop-check.mjs:36` `SKIP` 数组从未 push；`editor.js:82-86` baseTheme 注释仍写 `tooltips({parent:document.body})`，
   实际宿主是自建 `.yh-olap-cm-tooltip-host`（`:453`）。
8. **`/tmp/yh-olap-unit.log` 残留**：verify.sh 每次留下该文件（本次运行后存在）；不清理也算轻微污染。
9. **`tool-case-0.2.0.mjs` 部分用例与单测重复**（只读边界）；其价值在真实 schema 断言器，建议保留但仍可精简。
10. **`AGENTS.md:91`「verify.sh 必须在无会话场景验证」**：verify.sh 事实上全程无会话，但没有断言
    「无会话/无过期会话」这一前提（也未模拟已有会话场景），属于「隐式满足」；建议断言侧栏无 active
    conversation 或显式注释说明。

## 6. 建议的最小补测集（按优先级，可直接排期）

1. **（P0）** CORS/guard 加固 + 单测矩阵 + verify 负向用例（evil origin 实际 POST → 403；text/plain → 403）。
2. **（P1）** 抽 `chat-runtime` 模块，单测覆盖：NO_MODEL、409、stop、断连、ack 超时、
   `write_sql` 成功/失败落盘；verify 增加「无模型时合法 /chat 请求 → 200 SSE NO_MODEL」。
3. **（P1）** verify.sh：`REQUIRE_BROWSER=0` 输出 PARTIAL 且默认 exit≠0；浏览器段加窄屏/light/树默认展开/
   去掉 panelInMain fallback / 真实 dlModal；前置 `olap.datasource` 健康检查与 SKIP 分流。
4. **（P1）** client 合并到 `shared/workbench-state.js` + 新增 `workbench-state.test.mjs`。
5. **（P1）** `scripts/check-dist.mjs`（内存构建比对）进 `npm run check`；提交前 rebuild。
6. **（P2）** `format.js` table-driven 单测；`workspace-store` 失败注入/别名/chat 上限测试；
   wsLoad 失败客户端的错误态与「不覆盖」测试；助手循环工具失败/12 次上限/prompt 关键段。
7. **（P2）** 发布清单：LICENSE、lock 重生成、删/加 peerDependencies、提交 chat-turn-probe、
   处理 preview png、AGENTS/README 修订（P2-8 表）。
8. **（人工，发布前一次）** `node test/desktop-check.mjs`（记录 origin=dsh-app://app）、
   `bash test/chat-turn-probe.sh`（建议改成要求 `write_sql` 以覆盖 ack 链路）、
   `bash test/verify.sh`（有 ego-browser，完整 71 条断言）。

## 7. 附录：复现命令与原始输出摘要

> 说明：`/tmp/yh-audit/*.mjs` 是本次审计的一次性探针脚本（只读/仅写 /tmp），在审计结束前被系统或
> 其他进程清理，关键输出已完整贴在下文。复现方法见文末「内联复现」。

```bash
# 1. 构建 + 语法
cd /Users/zhang3/yh_zhang3/Project/dsh插件/yh-olap-workstation/plugin
shasum -a 256 dist/client.js        # before: c396eebd…5989
npm run build && npm run check      # built 580.6 KiB；check ok
shasum -a 256 dist/client.js        # after : c396eebd…5989（当时一致）

# 2. 单测
cd .. && node --test test/unit/*.test.mjs   # tests 60 pass 60 fail 0

# 3. 工具用例
node test/tool-case-0.2.0.mjs       # ALL PASS（19 条）

# 4. 隔离实例
REQUIRE_BROWSER=0 PORT=5305 bash test/verify.sh
# PASS=29 FAIL=0；浏览器段 SKIP；ALL PASS；port 5305 清理干净

# 5. dist 新鲜度（只读，/tmp/yh-audit/build-compare.mjs）
node /tmp/yh-audit/build-compare.mjs
# fresh bytes 595693 / dist bytes 594764；DIST_UP_TO_DATE false
# grep 1180 dist/client.js => 1；grep 1080 fresh-client.js => 1

# 6. 跨源探针（桩 ctx + /tmp 工作区，/tmp/yh-audit/cors-probe*.mjs）
node /tmp/yh-audit/cors-probe.mjs
# OPTIONS evil origin => 403
# POST evil origin text/plain => 200 {"ok":true,...}；文件已写入
# non-loopback POST => 403
node /tmp/yh-audit/cors-probe2.mjs
# evil-origin ws.workspace.remove => 200；1.sql 已被删除 => true
# evil-origin chat.clear => 200
```

**内联复现（不依赖被清理的临时脚本）**

```bash
# dist 新鲜度：用 build.mjs 同参数在内存构建（write:false），与 dist/client.js 比对
cd plugin && node --input-type=module -e '
import { build } from "./node_modules/esbuild/lib/main.js"
import { readFile } from "node:fs/promises"
const HERE = process.cwd()
const PKG = JSON.parse(await readFile(HERE + "/package.json", "utf8"))
const BANNER = "window.__ModuleLoader__.load({\n  id: " + JSON.stringify(PKG.name) + ",\n  factory: (require) => {\n    var module = { exports: {} }; var exports = module.exports;"
const FOOTER = "    return module.exports\n  }\n})\n"
const r = await build({ entryPoints: [HERE + "/src/client/index.js"], bundle: true, write: false,
  format: "cjs", platform: "browser", target: ["chrome120"], external: ["react","react-dom"],
  loader: { ".css": "text" }, legalComments: "none", minify: true, charset: "utf8", logLevel: "warning" })
const fresh = BANNER + r.outputFiles[0].text + FOOTER
const dist = await readFile(HERE + "/dist/client.js", "utf8")
console.log("UP_TO_DATE", fresh === dist)   # 当前应输出 false
'
```

CORS 探针复现要点（约 40 行，node ESM）：`mkdtempSync` 建临时工作区并设 `YH_OLAP_WORKSPACE_ROOT` →
构造桩 `ctx`（`get/inject/on/logger` + `webServer.register` 收集 routes）→ `import host.js` → `apply(ctx,{})` →
用 `Readable.from([Buffer.from(JSON.stringify({method,args}))])` 伪造 `req`（`method:'POST'`、
`headers:{origin:'https://evil.example','content-type':'text/plain'}`、`socket:{remoteAddress:'127.0.0.1'}`）→
调用 `routes.get('/api/yh-olap/rpc')` → 观察 200 与临时工作区文件是否被写入；再以 `remoteAddress:'10.0.0.5'`
对照应得 403。

**宿主事实核对（用于判断测试选择器是否可信）**
- sidebar panellist 入口按钮确有 `aria-label: label`（`dsh-client-ui-sidebar/lib/client.js` 中
  `"aria-label": label`，`resolveSlotLabel(options.label)`），verify/desktop-check 的
  `button[aria-label="OLAP 工作台"]` 选择器成立。
- keyed `main` 面板的渲染锚点确为 `data-slot="main"`（`dsh-client-ui-renderer/lib/client.js`
  `SlotOutlet` 的 `"data-slot": slotKey` + layout `renderSlot("main", { entryKey })`），因此
  `panelInMain` 的**第一个**选择器有效——只是被 fallback 削弱了（P2-5）。
- 深色主题属性确为 `document.body[data-ds-dark-theme]`（`dsh-client-ui-theme/lib/index.js`
  `document.body.toggleAttribute('data-ds-dark-theme', dark)`），verify.sh 手动设置方式与线上一致。
- 桌面 App 默认带 `--remote-debugging-port=9222`（运行进程实测），README:32 描述成立；桌面版 0.2.2-rc.1、
  CLI 0.2.1-rc.5 均在 `engines` 范围内。
