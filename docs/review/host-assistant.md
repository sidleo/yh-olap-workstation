# Host / 助手正确性与安全审查

- 审查对象：`plugin/src/host.js`、`assistant.js`、`assistant-tools.js`、`workspace-store.js`、`shared/workbench-state.js`（含相关 client 契约与既有测试）
- 审查方式：静态阅读 + `node` 直接 import 纯函数跑矩阵 + 隔离 DSH 实例（端口 5304）真实 `curl` 请求 + 真实 `host.js` 路由 + 假 LLM 的本地 HTTP 探针（端口 5305/5306，验证 409/ack/abort/事件顺序）
- 结论先行：**存在 1 个 P0 级安全缺陷（本地 RPC 无 Origin 校验 → 任意网页可跨站驱动本地 OLAP RPC，执行任意 SQL/改工作区/改凭据文件）**；只读 SQL 守卫在注释/字符串语义差异下可构造绕过；助手循环有 4 处确认功能缺陷（newTab ack 同步失败、空 tool 名静默空回复、非 JSON 参数静默回退、模型错误被当正常历史持久化）。
- 所有探针只写 `/tmp`，未改源码、未重建 `dist/`、未提交；隔离实例与临时目录已清理（见文末）。

---

## P0

### P0-1 【确认 bug】本地 RPC/SSE 路由只校验 loopback、不校验 Origin → 任意网页可跨站发起写操作（CSRF）

- 证据（真实请求，隔离实例 5304，无需 DSH token）：
  ```
  $ curl -s -o /dev/null -w 'code=%{http_code}\n' -X POST http://127.0.0.1:5304/api/yh-olap/rpc \
      -H 'content-type: application/json' -d '{"method":"chat.bootstrap","args":{}}'
  code=200

  # 非法 Origin + text/plain（simple request，不触发预检）→ 请求被正常执行并落盘
  $ curl -s -D - -o body.txt -X POST http://127.0.0.1:5304/api/yh-olap/rpc \
      -H 'Origin: https://evil.example' -H 'content-type: text/plain' \
      --data-binary '{"method":"ws.workspace.save","args":{"workbenchId":"default","kind":"sql","name":"csrf-pwned","content":"select 42"}}'
  HTTP/1.1 200 OK            （响应头无 access-control-allow-origin —— 浏览器读不到响应，但副作用已发生）
  { "ok":true,"name":"csrf-pwned","kind":"sql" }
  $ ls /tmp/yh-audit/ws/default/sql/  →  csrf-pwned.sql ：select 42
  ```
- 根因（`plugin/src/host.js`）：
  - `guard()`（685-691 行）对**实际请求**只做 `isLoopbackRequest()` 判断；`corsHeadersFor()`（632-643 行）只在 `Origin` 命中白名单时附加 CORS 头，**不命中时并不拒绝请求**。
  - 只有 `OPTIONS` 预检走 `corsPreflight()` 并 403；而 `Content-Type: text/plain` / `application/x-www-form-urlencoded` 属 simple request，浏览器不发预检，直接送达。
  - 四条路由（rpc / chat / chat/ack / chat/stop，693-752 行）全部命中该模式；`readJsonBody()`（659-673 行）不检查 Content-Type，`text/plain` 也能解析。
  - 插件路由不经过 DSH 页面 token 鉴权（上例无 token 即 200），loopback 是唯一屏障。
- 影响（按攻击者只发送 simple POST、读不到响应也可达成）：
  - 调 `olap.run` / `olap.submit`（`host.js:378`，**无只读守卫**）→ 以用户缓存的 OLAP session 执行**任意 SQL（含 DDL/DML）**；
  - `olap.accounts.save/remove`（331-356 行）→ 改写 `~/.config/yh_bigdata/accounts.json`（含密码）；
  - `ws.workspace.save/remove` → 改写/删除用户工作区 SQL；
  - `chat`（SSE）→ 消耗用户模型额度、触发助手工具；
  - 若再命中 DNS rebinding（见 P1-1）响应还可被读取，升级为数据泄露。
- 修复建议：
  1. 所有非 `OPTIONS` 请求：若带 `Origin` 且不在白名单 → 直接 403；无 `Origin` 的请求仅限确实同源的 UI（浏览器 fetch POST 会带 Origin，可安全要求）；
  2. 增加自定义头要求（如 `x-yh-olap-rpc: 1`），跨源 simple request 无法携带自定义头；
  3. 校验 `Host`/`Sec-Fetch-Site`，叠加 DNS rebinding 防护；
  4. `olap.*` 写类方法加一次性 CSRF token（由页面注入）或至少校验 `Sec-Fetch-Site: same-origin`。
- 复现脚本要点：上述三条 curl 即可；完整矩阵见 `/tmp` 探针（已清理）。

---

## P1

### P1-1 【确认 bug（服务端前置条件）】不校验 Host 头 → DNS rebinding 可同源读取本地 RPC

- 证据：
  ```
  $ curl -s -D - -o out -X POST http://127.0.0.1:5304/api/yh-olap/rpc \
      -H 'Host: evil.example:5304' -H 'content-type: application/json' \
      -d '{"method":"chat.bootstrap","args":{}}'
  HTTP/1.1 200 OK
  {"ok":true,"messages":[...],"model":"deepseek-flash",...}

  $ curl -s -X POST http://127.0.0.1:5304/api/yh-olap/rpc \
      -H 'Host: evil.example:5304' -H 'Origin: http://evil.example:5304' \
      -H 'content-type: application/json' -d '{"method":"ws.workspace.list","args":{}}'
  {"ok":true,"root":"/tmp/yh-audit/ws","sql":[{"name":"csrf-pwned",...}],"params":[]}
  ```
- 影响：恶意页面把自有域名重绑定到 127.0.0.1 后，页面 origin 与服务同源（CORS 不生效、无需 ACAO），可读 `chat.bootstrap`（完整对话/SQL）、`ws.workspace.list`、`olap.accounts.list`（账号用户名/组织）等，并可继续 P0-1 的写操作。浏览器对 rebinding 有部分缓解，但服务端不应依赖。
- 修复建议：WebServer 层或本插件层校验 `Host` ∈ {`127.0.0.1:<port>`,`localhost:<port>`,`[::1]:<port>`}（与监听地址/端口比对），非白名单 403；同时按 P0-1 校验 Origin。

### P1-2 【确认 bug（守卫层）/ 风险（端到端需引擎语义配合）】`checkReadOnly` 可被注释、字符串、行结束符语义差异绕过

- 机制：守卫（`assistant-tools.js:129-144`）靠 `scanSql()`（71-123 行）自实现的词法扫描：`\'` 当转义、`--` 无条件当行注释、`#` 不认识、嵌套注释不识别；引擎语义与扫描器不一致时，`;` 或写关键字可被扫描器"吞掉"而引擎照常执行。
- 证据（`node --input-type=module` 直接 import `checkReadOnly`）：
  ```
  GAP ok=true want=false  ["反斜杠串（Impala 标准 SQL 字符串语义）"]  "select '\\' ; drop table t"
  GAP ok=true want=false  ["MySQL 可执行注释 /*! */"]               "select 1 /*!50000 ; drop table t */"
  GAP ok=true want=false  ["MySQL/Doris -- 后须空格才是注释"]        "select 1--0; drop table t"
  GAP ok=true want=false  ["同上，-- 后接非空白"]                    "select 1 --x; drop table t"
  GAP ok=true want=false  ["CR 作为行结束（扫描器只认 \\n）"]        "select 1 -- x\r; delete from t"
  ```
  扫描器的正确部分（已核实拒绝）：大小写混写、前置行/块注释、CTE 内 `INSERT/DELETE/UPDATE`、`SELECT ... INTO`、`WITH ... DELETE`、`SET`/`USE`、分号后再跟注释+写语句、普通多语句。
- 影响：助手 `run_sql` 的第一道也是唯一一道安全边界可被模型/诱导构造的 SQL 绕过。**端到端利用还要求平台 `runSql` 接受多语句**（Impala/Hive/Doris 的 `;` 分隔是否被 yh-olap-web 透传未实测，不能以此判定可利用）；但一旦引擎/驱动接受多语句，就是助手执行 DDL/DML。默认引擎是 impala（`assistant.js:74`），而 Impala 采用 SQL 标准字符串字面量（引号双写、无反斜杠转义），与扫描器假设相反。
- 修复建议（不要继续加黑名单/加正则）：
  1. 改为"白名单语法树"或"请求前拒绝含 `;` 的语句"——真正安全的做法是**只允许单条语句且禁止任何 `;`**（含结尾分号），把多语句完全从助手通道拿掉；
  2. 若要坚持扫描：对所有引擎统一按最严格语义处理（不认 `\'` 转义、`--` 必须后接空白、把 `#`/`/*!`/CR 都当代码区而非注释），并显式测试每个引擎方言；
  3. 端到端验证：在隔离环境用 `select 1; select 2` 型只读探针确认平台是否接受多语句（本次未做，避免触碰真实 OLAP 凭据）。
- 说明：本条"守卫可被构造绕过"是【确认 bug】；"助手真能借它执行写操作"取决于平台多语句行为，按【风险】处理。

---

## P2

### P2-1 【确认 bug】`write_sql` 新建标签时 Host 侧 turn 副本按 ack tabId 同步失败，回退到旧活动标签

- 证据（真实 `host.js` + 假 LLM 探针，客户端 ack 返回 `{tabId:7, created:true}`）：
  ```
  toolEnd: {"ok":true,"summary":"已写入新标签 #1（客户端已确认）"}
  requestedAction: {"kind":"set_sql","newTab":false,"sql":"select 42"}
  ```
  UI 实际新建了 `#7`，Host 的 summary 却报 `#1`。
- 根因：`assistant-tools.js:217-233` 按 ack 的 tabId 调 `applySqlOp(state, {tabId:7,newTab:false,...})`；`workbench-state.js:78` 对不存在的标签抛 `no tab #7`，被 `try/catch` 吞掉后 `applied=null`，于是 `findTab(state, a.tabId)` 回退到活动标签 #1。AGENTS.md「Host `write_sql` 同步本地 turn 副本必须按 ack 返回的 tabId 更新」的契约未真正满足。
- 影响：同一 turn 内后续 `read_workspace`/`run_sql{tabId:7}` 看到的仍是旧标签；模型被告知错误的标签 id，`run_sql` 省略 tabId 时可能对旧标签的 SQL 执行查询；summary 与实际不一致。
- 修复建议：ack 返回 `created:true` 时在 Host 副本上按返回 id 新建标签（`state.tabs.push(newTab(7))` 或 `applySqlOp(..., {newTab:true})` 后强制校正 id），成功后再更新 sql；若找不到目标 id 应返回工具错误而不是静默回退。补单测覆盖 created 分支。

### P2-2 【确认 bug】action ack 固定 3s 超时、迟到 ack 直接丢弃 → 客户端已写入但 Host 判定失败

- 证据：
  ```
  ### ack-timeout {"status":200,"ms":3005,"hasAction":true,
    "toolEnd":{"ok":false,"summary":"失败: 客户端确认超时","ms":2999},
    "lateAckResponse":{"ok":false,"error":"no pending action"}}
  ```
- 根因：`host.js:462-475` `askClient()` 3s 定时器；客户端 `chat-controller.js:137-141` 在收到 action 后**先应用动作再 ack**，主线程繁忙/后台标签页时可能 >3s；`handleChatAck()`（615-621 行）到迟到的 ack 时 `chatAcks` 已删，返回 `no pending action`，客户端不提示（`postAck` 忽略响应）。
- 影响：编辑器实际已被助手写入，但工具结果告诉模型"写入失败"，模型据此重复写入/道歉；后续 turn 的 Host 副本与 UI 不一致。反过来，ack 缺失时 Host 也不会假报成功（这点正确）。
- 修复建议：超时放宽（如 15s）并与 run 工具超时一致；迟到 ack 应回写状态或让客户端在 ack 失败时重放/提示；或改为 Host 单方幂等写入 + 客户端事件确认（无 ack 也以 SSE 顺序保证）。

### P2-3 【确认 bug】模型返回空 tool 名时静默产出空回复（无 error 事件）

- 证据（假 LLM 发 `tool-call-delta` 但 `name:''`）：
  ```
  ### empty-tool-name {"status":200,"types":["start","done"],"toolEvents":0,
    "doneMessage":{"role":"assistant","text":"",...},"storedDelta":1}
  ```
  最终 chat.json 只留 user 消息，assistant 空文本被 `saveChat` 过滤。
- 根因：`assistant.js:170-184` `content()`/`toolCalls()` 过滤掉无 name 的 tool-call → `out.toolCalls.length===0` → 直接 `return {text:''}`（256-257 行），`finish` 的 `tool-calls` 被忽略；Host 也不发 `error`。
- 影响：用户看到一个空白助手气泡（或什么都没有），无重试入口；排障困难。
- 修复建议：`finish.kind==='tool-calls'` 但无法解析出任何工具调用时抛 `MODEL_ERROR('模型返回了无效工具调用')`；或至少把空回复映射为可见错误。

### P2-4 【确认 bug】非 JSON 工具参数被静默当 `{}`，`run_sql` 因此回退执行"当前标签 SQL"

- 证据：
  ```
  ### bad-tool-args {"toolEnd":[{"name":"read_workspace","ok":true,...}]}   // 参数 'NOT-JSON{{{' 仍执行成功
  ### bad-tool-args-runsql {"toolEnd":{"name":"run_sql","ok":false,
    "summary":"失败: 只允许只读语句…当前以 \"drop\" 开头"}}          // 说明回退拿的是标签现有 SQL
  ```
- 根因：`assistant.js:215-219` `normalizeToolArgs()` 解析失败返回 `{}`；`assistant-tools.js:238` `run_sql` 在 `args.sql` 缺失时取 `tab.sql`。
- 影响：模型本意是 `run_sql{...}` 但参数损坏时，可能静默执行当前编辑器里的**另一条查询**（可能是重量级/非预期查询）；`write_sql` 参数损坏则报"sql 为空"尚可。
- 修复建议：参数解析失败直接返回 `isError` 工具结果（`"工具参数不是合法 JSON"`），不要用 `{}` 继续；或按工具 schema 做最小校验。

### P2-5 【确认 bug】模型调用失败的错误文本被作为普通 assistant 消息持久化，并回灌给模型

- 证据（真实隔离实例 + 假 LLM `finish.error` 双路径）：
  ```
  ### model-error-order-and-persistence {"types":["start","error","done"],
    "errorBeforeDone":true,"storedDelta":2,
    "storedLast":[{"role":"user","text":"SCEN_ERROR"},
                  {"role":"assistant","text":"mock model boom: provider detail","isError":true}]}

  # 真实实例（无 API key）chat.bootstrap 返回：
  {"role":"assistant","text":"llm-deepseek: no API key for provider route \"deepseek-official\"; ...","isError":true}
  ```
- 根因：`host.js:589-600` 失败时把错误文本塞进 `assistantMsg` 并在 603-608 行写入 chat.json；`workspace-store.js:174` 的过滤只要求 role+非空 text；`assistant.js:113-130` `historyMessages()` 不区分 `isError`，会把它当 assistant 内容回灌。
- 影响：历史污染（后续每轮 prompt 都带上一轮的 provider 报错），可能诱导模型复述报错；provider 路由/配置细节被落盘（本地文件）并展示。
- 修复建议：错误消息不要以 assistant 消息持久化（或持久化但 `isError:true` 且 `historyMessages` 跳过）；前端已有 error 状态可展示。

### P2-6 【确认 bug】对话历史只限条数不限大小 → 单条超大消息直接变成下一轮 prompt

- 证据：
  ```
  ### history-big-message {"promptChars":2097599,"chatFileBytes":2097677}
  # 真实实例：POST /chat 一条 2MB 消息 → chat.json 2,099,847 B；chat.bootstrap 响应 2,099,640 B
  ### history-300-trim {"savedBefore":200,"loadedIntoPromptCount":13,"promptChars":1781,"afterTurnStored":200}
  ```
- 根因：`workspace-store.js:177-186` `saveChat` 只 `slice(-200)`；`assistant.js:115` `historyMessages` 只 `slice(-12)`，无单条/总字符上限；`/chat` body 上限 16MB（`host.js:664`）。
- 影响：2MB 粘贴即造成每轮 2MB prompt（费用/上下文爆掉/可能请求失败）、每次打开工作台 bootstrap 拉 2MB、SSE 与内存放大；`chat.json` 无限增长。
- 修复建议：写入口按单条（如 8k/16k 字符）与总量（如 256KB）截断，历史回灌再按字符预算裁剪；超长直接提示用户"消息过长"。

### P2-7 【确认 bug（多进程场景）】`chat.json` 原子写使用固定临时文件名，跨进程并发 rename 竞态，写入大量失败且无日志

- 证据（3 个进程各写 80 次，`workspace-store.saveChat`）：
  ```
  {"tag":"A","errors":["ENOENT"...],"errCount":39}
  {"tag":"B","errors":["ENOENT"...],"errCount":54}
  {"tag":"C","errors":["ENOENT"...],"errCount":53}
  最终 chat.json：仅 1 条消息
  ```
- 根因：`workspace-store.js:182-184` 固定 `chat.json.tmp`：A 写 tmp → B 写 tmp → A rename（搬走 B 内容）→ B rename ENOENT。
- 影响：桌面 App 与 `dsh web` 等**两个实例**同时打开工作台助手时，历史大量丢失；单进程内因 409 有保护，但多进程无锁。Host 侧（`host.js:543/607`）对 saveChat 异常全部 `catch {}`，用户无感知。
- 修复建议：tmp 名带 `randomUUID()`；写入失败至少 `ctx.logger.warn` 一次并考虑把错误回给前端；可选加跨进程锁（`O_EXCL` lock 文件）或接受 last-write-wins 但保证文件不损坏。

### P2-8 【确认 bug】chat 路由与 workspace-store 对 workbenchId 清洗规则不一致 → 同一 chat 文件可被不同 key 并发打开，绕过 409

- 证据（假 LLM 双 turn 并发；`workbenchId:'default'` 与 `'..'`）：
  ```
  ### workbenchid-sanitize-collision {"firstStatus":200,"secondStatus":200,
    "fileMsgCount":19, ...}   // 两个 turn 同时跑，写同一个 default/chat.json，无 409
  # 真实实例：POST /chat {"workbenchId":"..","message":"dotdot-test"} → 落盘到 default/chat.json
  ```
- 根因：`host.js:518`（`runChatRoute`）与 747 行（`/chat/stop`）用 `replace(/[^a-zA-Z0-9._-]/g,'')`，**不剥离开头的点**；而 `workspace-store.js:14-17` `safeWorkbenchId('..') === 'default'`。于是 `activeChats` 的 key（`..`）与落盘目录（`default`）不一致：并发保护按 key、落盘按目录。
- 影响：两个 turn 同时写同一 chat.json（P2-7 的丢失场景可被单实例触发）；`/chat/stop` 用不同 key 也停不掉对应 turn。
- 修复建议：chat 路由统一调用 `safeWorkbenchId()`；若 `safeWorkbenchId(wid) !== wid` 直接 400；`activeChats` 用清洗后的 id。

### P2-9 【确认 bug（边界）】迁移在 default 只有 params、没有 SQL 文件时，会用旧会话 params 覆盖当前 params

- 证据（新进程、隔离工作区）：
  ```
  ### migration-overwrites-default-params {"defaultParamsName":"旧会话标签","displayName":"旧会话标签"}
  # 预置 default/params/1.json {"__name":"我当前的标签"}，old/sql/1.sql 存在
  ```
- 根因：`workspace-store.js:59-60` 只判断 `(existing.sql||[]).length`；`copyKind('params')`（92 行）无条件 copyFile 覆盖。
- 影响：用户新建工作区、只先改了标签参数/收藏 id（无 SQL 文件）时，首次打开会把旧会话 params 覆盖进来（`__name`/`__collectId`/`__sessionConfigs` 丢失）。
- 修复建议：params 逐文件 `COPYFILE_EXCL`（不覆盖已存在文件）；或者迁移以"目标文件不存在"为条件。

### P2-10 【确认 bug（与文档不一致）】没有 180s 的整体 turn 超时；模型流不结束时会话可无限挂起

- 证据：AGENTS.md 声明"循环上限：6 轮模型 / 12 次工具 / **180s**"。代码中 `assistant.js` 只有 `MAX_MODEL_ROUNDS=6`（243 行）/`MAX_TOOL_CALLS=12`（268-273 行）；`host.js:517-613` `runChatRoute` 无任何总时长计时器；`runSqlFull` 单次可 300s（`host.js:274`）。grep `180` 仅出现在 `curl --max-time` 默认值。
- 影响：provider 卡住或连续慢工具时，SSE 与 `activeChats` 长时间占用（后续请求 409），只能用户点停止。
- 修复建议：在 `runChatRoute` 起一个 `setTimeout(180s)` → `abort.abort()`，`finally` 清定时器；SSE 结束时明确 `interrupted`。

### P2-11 【确认 bug（安全）】登录密码经子进程 argv 传递；登录子进程无超时

- 代码：`host.js:49-65`
  ```js
  const child = spawn('python3', ['-c', code, acc.username, acc.password, acc.otp_key || ''])
  ```
- 证据：本机 `ps`/`pgrep -af python3` 可直接看到完整命令行（未实跑登录，避免触发真实登录；按 spawn 语义即可见）。
- 影响：同机其他用户/进程可通过进程列表读到 OLAP 明文密码与 OTP key；`python3` 挂起时 `olap.login`/`ensureAuth` 永久 pending（无 timeout、无 kill），RPC 请求悬挂。
- 修复建议：密码改走 stdin/env（如 `spawn(..., {env:{...}})` + stdin 写入），不要放 argv；子进程加超时（如 30s）并 kill；错误信息不回显密码。

### P2-12 【确认 bug（安全）】会话 `JSESSIONID` 落盘 0644；工作区聊天/SQL 文件同样 0644

- 证据：
  ```
  $ stat -f '%Sp %N' ~/.config/yh_bigdata/session.json
  -rw-r--r-- ~/.config/yh_bigdata/session.json      # 含 jsessionid + 用户名 + org
  $ node -e 'fs.writeFileSync(...)'                  # 验证 Node writeFile 新建文件默认 0644
  默认 writeFile 新建文件权限： 644
  ```
  `host.js:44-47` `writeJson()` 用默认 `writeFile`；102 行写 session；`workspace-store.js:144/183` 写 sql/chat 也用默认权限（隔离实例中 `chat.json`、`*.sql` 均为 `-rw-r--r--`）。
- 影响：多用户机器上会话令牌与业务 SQL、助手对话可被其他本地用户读取。
- 修复建议：`writeFile(..., { mode: 0o600 })`（已存在文件可用 `chmod`），目录 0700；`accounts.json` 同理（当前恰好是 0600，但插件重写时可能被放宽，见 `writeJson`）。

---

## P3

### P3-1 【确认 bug（功能）】只读守卫误杀合法只读 SQL：`replace()` 函数、`EXPLAIN ANALYZE`

- 证据：
  ```
  GAP ok=false want=true  "select replace(name,'a','b') from t"   → 拒绝理由"检测到写操作关键字 replace"
  GAP ok=false want=true  "explain analyze select 1"             → 拒绝理由"检测到写操作关键字 analyze"
  ```
- 根因：`assistant-tools.js:67` 对全部 token 做黑名单匹配，`replace`（Impala/Hive/CH/Doris 通用字符串函数）与 Hive `EXPLAIN ANALYZE` 命中 FORBIDDEN。
- 影响：助手无法执行常见只读查询/解释执行计划，用户被误导"只能手动执行"。
- 修复建议：黑名单只匹配**语句级关键字位置**（首个 CTE 之后的语句头）而非任意 token；或对已知函数名/EXPLAIN 修饰词做豁免；补单测。

### P3-2 【确认 bug】流式回合进行中"清空对话"，回合结束后旧消息被写回

- 证据（假 LLM）：
  ```
  ### clear-during-turn {"clearResp":{"ok":true},"afterClearCount":0,"afterTurnCount":2,
    "restored":["user:SCEN_SLOW clear-test","assistant:slow"]}
  ```
- 根因：`host.js:541-543` turn 开始保存 user 消息；603-608 结束前重新 loadChat + append；期间 `chat.clear` 已把文件清空 → 结束写回。客户端 `chat-controller.js:208-222` 清空后 `setMessages([])`，但刷新/重载又出现旧消息。
- 修复建议：turn 结束时若 `chatAcks`/clear 代际变化则不写回；或用 `chat.json` 版本号 CAS；或 clear 前先 abort 当前 turn（并等待完成）。

### P3-3 【确认 bug（UX）】客户端在等待 action ack 期间断开/停止后，~3s 内新 turn 被 409

- 证据（假 LLM + 客户端 abort）：`immediateSecondTurnStatus:409, elapsedAtImmediate:305`；约 3s 后 `laterTurnStatus:200`。
- 根因：断线 abort 时 `askClient()` 没有 signal 参数（`host.js:462-475`），仍等满 3s 才返回，`runChatTurn` 随后才抛 ABORTED，清理 `activeChats` 前新请求命中 409。用户点"停止"后立刻重发会看到"上一条还在回复中"。
- 修复建议：`askClient` 接收 abort signal，abort 时立即 reject 并清理 `chatAcks`；`/chat/stop` 同步删除 `activeChats` 条目（或标记 stopping）。

### P3-4 【确认 bug（边界）】迁移不是"只一次"：default 清空后重启进程会再次从旧会话迁入

- 证据（两次独立进程）：
  ```
  ### migration-repeats-after-restart-if-default-empty {"first":"select old",
    "resurrectedAfterRestart":"select old",
    "migrationJson":"{ \"from\": \"old\", ... }"}
  ```
- 根因：`ensureWorkbench` 只检查 default 是否有 sql（`workspace-store.js:59`），从不读 `migration.json`；`migration.json` 只写不读。
- 影响：用户删光 default 标签（或清空 SQL 文件）后重启，旧会话最新一份又被迁移回来，像"删不掉"。
- 修复建议：迁移前检查 `migration.json` 存在则跳过（或记录 `migratedAt`/版本）；提供显式"恢复旧会话"入口。

### P3-5 【确认 bug】文件名清洗碰撞：`a/b` 与 `a_b` 落到同一文件互相覆盖

- 证据：`saveWorkspace('default','sql','a/b','one')` 与 `'a_b','two'` 均返回 `name:'a_b'`，最终一个文件、内容 `two`。
- 根因：`workspace-store.js:20-23` 把 `/` 替换为 `_`，原始名信息丢失。
- 影响：RPC 可直接覆盖；UI 中标签 id 一般为纯数字，风险低但 API 层无提示。
- 修复建议：除清洗外返回/校验冲突（已存在且调用方期望新建时报错），或用编解码（如 percent-encode）保留原名字节。

### P3-6 【确认 bug（静默）】`saveChat/saveWorkspace` 写失败被 Host 全部吞掉，用户无感知

- 证据：只读目录下 `saveChat` 抛 `EACCES`（探针 `chat-save-failure-silent-loss`），Host 调用处 `host.js:543/607` 是 `catch {}`；`assistant-tools.js:260-261` 对 set_result ack 也是 `.catch(()=>null)`。
- 影响：磁盘满/权限错误时，对话与助手写入悄悄丢失，用户以为已保存。
- 修复建议：失败时至少 `ctx.logger.warn`；`chat` 路由把持久化失败作为 SSE warning/error 明确告知；成本低。

### P3-7 【确认 bug（加固）】RPC 方法分发走原型链：`toString`/`constructor` 返回 200 而非 404

- 证据：
  ```
  $ curl ... -d '{"method":"toString","args":{}}'   → 200 "[object Undefined]"
  $ curl ... -d '{"method":"constructor","args":{"x":1}}' → 200 {"x":1}
  ```
- 根因：`host.js:702-703` `allHandlers[body.method]` 未做 `Object.hasOwn` 判断。
- 影响：未知方法行为不符合契约（verify.sh 只测了 `no.such.method`）；`constructor` 可回显参数。无进一步利用链，但属可避免的怪异面。
- 修复建议：`Object.hasOwn(allHandlers, m)` 或 `Object.create(null)` 建表；同时对 `body.method` 长度/字符做白名单。

### P3-8 【确认 bug（语义）】`runSqlFull` 超时/checkState 失败时返回 `ok:true, finish:'run'`，无错误原因；abort 时 killJob 未 await

- 代码：`host.js:288-300`（deadline 到点跳出循环）、314 行 `return { ok:true, executeId, finish: state.finish, errMsg: state.errMsg || lastErr, ... }`；285-287 行 `abortKill` 为 async 但 289/291 行以 fire-and-forget 调用。
- 影响：助手把 `finish='run'` 报成"执行失败 finish=run"（无原因），用户无法区分超时/平台异常；进程若在 kill 请求发出前退出，SQL 仍占用集群。
- 修复建议：超时设 `errMsg='执行超时（N 秒）'`、finish='timeout'；`await abortKill()`（配短超时），失败也保留原会话状态提示。

### P3-9 【兼容/测试缺口】只读守卫、wiki 直连与运行时不匹配：CLI 0.2.1-rc.5 上 wiki 工具静默不可用，测试全跑在 CLI 上

- 证据：
  - `plugin/package.json` `peerDependencies: @deepseek-ai/dsh >=0.2.1-rc.5 <0.3.0`；本机 CLI `dsh --version` = `0.2.1-rc.5`，桌面 App 运行时（app.asar，即当前 GUI）为 **0.2.2-rc.1**。
  - 0.2.2 的 `dsh-tools` 有 `executable(name,scope,toolSet)` / `selectExecutor(scope)` / `executor.describe(defs)→{schemas}` / `execute({calls})→{results:[{callId,result:{isError,value}}]}`；0.2.1-rc.5 的 dsh-tools **没有** `executable`/`selectExecutor`（只有 `get/schemas/execute(exec)` 单调用形态）。
  - `assistant.js:35-58` `directWikiTools()` 因 `typeof tools.executable !== 'function'` 返回 []（`host.js:556`）；`host.js:477-497` `executeWikiTool()` 的 `{calls:[...]}`/`batch.results`/`result.value` 形状也只匹配 0.2.2。
- 影响：在 CLI/verify.sh/tool-case 环境，助手永远不带 wiki 工具（静默降级，与 AGENTS "wiki_* 仅在默认执行器能直接调用时透传"一致，但 CI 覆盖不到 app 运行时路径）；若 DSH 版本漂移，wiki 工具调用会静默失败。
- 修复建议：在 verify.sh/tool-case 增加对 app 运行时（0.2.2）版本的契约断言（或对两种 Tools API 都做适配层）；`directWikiTools` 命中/未命中时在 `chat.bootstrap` 返回一个可见能力标记。

### P3-10 【加固】其他小项

- `403` 预检响应缺 `Vary: Origin`/`cache-control: no-store`（`replyJson` 只在 cors 存在时带），缓存语义不严谨。
- SSE 无心跳/注释帧；`run_sql` 最长 300s 期间无事件，长连接完全静默（本地直连问题不大，但若经代理可能被断开）。
- `olap.schemas/tables/columns` 等把 `args.dsId/schemaId/tableId/engine` 直接拼进 URL（`host.js:366-369`），未做数字白名单；`olap.*` 参数整体没有校验层。由于 P0-1 已允许任意本机 RPC，此项主要是健壮性。
- `handleChatAck()`（615-621 行）`ok: body.ok !== false`：缺省视为成功；建议显式要求 `ok === true`。
- `/chat` 路由把客户端 `state` 深拷贝（`host.js:559`）作为 turn 副本；client `serializeState` 单 tab SQL 上限 200000 字符、body 上限 16MB（`host.js:664`），大状态会造成毫秒级到数十毫秒解析/内存放大，属可接受范围但建议在 body 上限外再加 state 字符预算。

---

## 已验证正常（未发现问题，供回归参考）

- 只读守卫正常拒绝：大小写混写写语句、前置注释、字符串内关键字、反引号标识符、CTE 内 INSERT/DELETE/UPDATE、`SELECT ... INTO`、`SET`/`USE`、多语句、分号后注释再写、`WITH ... DELETE`、`DROP/TRUNCATE/MERGE/GRANT/REFRESH/ANALYZE`。
- 并发保护：同 workbench 并发 turn 正常 409（10 并发 → 1×200 + 9×409）。
- 客户端断开：`res.on('close')` + `!writableEnded` 正常 abort，部分文本以 `interrupted:true` 落盘，服务无未捕获异常（探针 `uncaught []`），之后请求 200。
- SSE 事件顺序：成功为 `start→text…→done`；失败为 `start→error→done`（error 在前）；帧格式 `data: <json>\n\n` 合法。
- CORS：`OPTIONS` + `dsh-app://app` → 204 + ACAO + `Vary: Origin` + no-store；非法 Origin 预检 403；实际请求带白名单 Origin 时有 ACAO。
- 路由：无 token 的 RPC 按设计可用（隔离实例验证）；未知方法 404（普通名字）；GET 405；空 message/空白 message 400；非法 JSON body 400；>16MB body 400；ack 无 pending、stop 无 active 返回合理；SSE 不走 gzip（`Accept-Encoding: gzip, deflate, br` 下无 `content-encoding`）。
- 路径安全：`workbenchId`/`name` 的 `/`、`..`、NUL 清洗后无穿越（`../../../../tmp/evil` → `tmpevil` 目录且文件名 `____tmp_evil`，未写出 `/tmp/evil.sql`）。
- workspace：空目录首次 `ensureWorkbench` 会建 sql/params；default 已有 sql 时不迁移；旧目录无 sql 时跳过；同一进程并发 `ensureWorkbench` 去重；chat.json 损坏/非数组/空/字段类型错误均安全降级为空历史。
- 单测现状：`node --test test/unit/assistant-tools.test.mjs test/unit/assistant-loop.test.mjs test/unit/workspace-path.test.mjs` = 21 tests / 21 pass —— 但**未覆盖**上述 P2/P3 场景（空 tool 名、非 JSON 参数、ack 超时、created tabId、迁移覆盖/重复、跨进程 chat 竞态、CSRF）。

## 测试缺口建议

1. 把 P0-1 变成 verify.sh 断言：`Origin: https://evil.example` + `text/plain` 的 POST 必须 403（现在是 200）。
2. host 侧补一组"假 LLM + 真实 HTTP"单测（可复用本次探针思路）：空 tool 名、非 JSON args、ack 超时/迟到 ack、created tabId 同步、abort 后 409、error/done 顺序、clear-during-turn。
3. workspace-store 补迁移矩阵（default 仅 params、二次迁移、只读目录）、chat 跨进程写、chat 损坏与超大。
4. `checkReadOnly` 补"引擎方言"用例：Impala 字符串、MySQL `--` 空格、`/*!`、CR；以及 `replace()`/`EXPLAIN ANALYZE` 误报回归。

## 环境与清理

- 隔离实例：`DSH_HOME=/tmp/yh-audit/home`、`YH_OLAP_WORKSPACE_ROOT=/tmp/yh-audit/ws`、`dsh --profile yh-olap --port 5304 --no-open`（CLI 0.2.1-rc.5）；未触碰真实 `~/.dsh` 实例（60429）与真实 `~/.yh-olap/workspace`。
- 假 LLM 探针：直接 import 真实 `plugin/src/host.js` 注册到本地 `http` 服务（端口 5305/5306），工作区重定向到 `/tmp`。
- 只读矩阵/工作区探针：`node` 直接 import `assistant-tools.js` / `workspace-store.js`（`YH_OLAP_WORKSPACE_ROOT` 指向临时目录）。
- 局限：P1-2 端到端可利用性依赖 yh-olap-web 是否透传多语句，未对真实平台执行探针（避免用真实凭据做写风险测试）；`chat/turn` 的模型正常路径未跑（隔离实例无 API key），模型相关结论用假 LLM 验证。
- 清理：以上实例与 `/tmp` 探针脚本、临时工作区已全部删除；本文件是本次审查唯一写入文件。
