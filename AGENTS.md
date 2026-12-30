# yh-olap-workstation 插件开发规范

本文件是本项目当前状态的唯一事实来源。改代码前先读它。

## 项目形态

- **不是独立 DSH 实例，也不再有自己的 profile。** 本项目是一个普通 DSH 插件包
  `dsh-yh-olap-workstation`，装进目标 profile（`desktop` / `web` 等）的
  `dsh.profile.bundles`。
- **运行形态 = 左侧栏入口 + main 全局面板**：`sidebar.panellist` 注册
  `id='olap-workbench'` 的入口，`main` keyed slot 注册同 key 的 `Workbench` 组件。
  打开工作台后占据主区域，**右侧栏不再注册 OLAP tab / 引导卡**。
- **不读写用户 DSH 会话**：工作台单实例（`WORKBENCH_ID='default'`），SQL/参数/UI 状态
  按工作台持久化；助手默认用**隐藏 DSH Agent Session**（每标签一份，不挂 workspace、
  不出现在会话列表），对话历史取该 Session 的派生消息，不碰用户当前会话。
- **不劫持 app 级行为**：不重排 AppFrame 三列、不覆盖 favicon/manifest、不改默认
  agent preset、不写 profile 级配置。`plugin/cordis.patch.yml` 只插入插件自身一行。
- **助手默认是隐藏 DSH Agent**：每 OLAP 标签一个 Session（`meta.origin='subagent'`、
  无 cwd、不加入 workspace），工具 scoped 注册收窄为工作台 4 个工具，SSE 协议不变。
  `YH_OLAP_ASSISTANT_RUNTIME=classic` 可回退旧的自研 `llm.prepareCall` 循环。
  `inject` 仍只有 `['webServer']`（client 只有 `['slots']`）。
- 1.x 的「右侧栏工具 / `/olap` 模式 / `@olap` 引用 / 全局 `olap` 模型工具」已删除；
  历史见 git log。

## 目录与构建

```
plugin/
  package.json        main=src/host.js；exports["./client"]=dist/client.js；dsh.bundle.patch
  cordis.patch.yml    只 insert 插件 entry
  build.mjs          esbuild 把 src/client/index.js 打成 dist/client.js（committed）
  src/host.js        Host 半（plain ESM，Node）：路由/CORS、OLAP 认证与 API 代理、
                     工作区持久化、助手 SSE 入口（agent/classic 双运行时）
  src/agent-assistant.js  隐藏 DSH Agent 运行时（每标签 Session、工具桥、模型选择、历史）
  src/assistant.js   经典回退：提示词/模型选择/自研流式工具循环（依赖注入，可单测）
  src/assistant-tools.js  助手工具 schema + 只读 SQL 校验 + 工具执行器
  src/workspace-store.js  单工作区文件、chat.json、旧 per-session 迁移
  src/shared/workbench-state.js  纯函数：newTab/nextTabId/applySqlOp/applyResultOp/compactState
  src/client/        Client 半（ESM 源码，构建成单 bundle）：
    index.js         loader 入口；main + sidebar.panellist 注册；样式注入
    workbench.js     工作台外壳：topbar、布局、响应式、UI 偏好、chat controller 挂载
    workspace.js     SQL 区：标签条/工具栏/树/编辑器/结果区/弹窗；对外 getState/applyAction
    chat.js          右侧助手展示层（消息/工具行/建议/输入框）
    chat-controller.js  SSE 解析、工具行、动作 ack、停止/清空/历史
    store.js         单工作区 store + ws 持久化 + UI 偏好 + serializeState
    editor.js        CodeMirror 6 编辑器（引擎 dialect、补全、悬浮、查找、格式化、快捷键、
                     双击括号选内容）
    editor-brackets.js 纯函数：圆括号配对 + 双击命中区间（括号字形/括号内空白，跳过字符串/注释；单测覆盖）
    resources.js     数据源/库/表/列懒加载 + 收藏 + 历史/下载列表
    run.js           执行/停止/轮询/下载
    results.js       结果表 / 日志 / 历史 / 下载视图 / 下载详情
    timefmt.js       时间展示纯函数（shortT；Node 单测覆盖）
    tree.js          库表树 / 收藏树 / 右键菜单 / 保存收藏弹窗
    modals.js        参数、Session 参数、账号管理、账号选择、通用对话框
    format.js        永辉风格 SQL 格式化（纯函数；缩进统一 4 空格、格式化幂等）
    rpc.js           /api/yh-olap/rpc + chat SSE/ack/stop 基址
    runtime.js       apply 期注入的 client ctx 访问
    util.js          h()/toArray/剪贴板等
    styles.css       全部样式（.yh-olap-* 命名空间；主题变量在面板根作用域）
  src/sql/
    engine-words.js  impala/hive 关键字、函数、类型（单一事实来源）
    completion-core.js 纯函数补全（上下文、别名、排序、候选）
  dist/client.js     构建产物（提交进 Git；linked 安装不依赖 node_modules）
  locale/*.json      插件管理器展示用 meta title/description
  icon.svg           插件图标
test/
  unit/              单测（词表/补全/时间/工作区路径/助手工具/助手循环/工具根边界/括号选区/格式化缩进）
  verify.sh          隔离实例 + 浏览器断言（主验证入口）
  agent-runtime.mjs  隔离实例 + fake LLM：隐藏 Agent、每标签历史、工具 ack、重启 resume
  fixtures/fake-llm/ 测试专用 llm/stream 拦截插件（仅测试 profile 加载）
  tool-case-0.2.0.mjs 真实 DSH 校验器校验助手工具 schema + 插件 RPC
  desktop-check.mjs  桌面 App 重启后只读验证
  chat-turn-probe.sh 可选：一次真实模型对话
```

**构建命令**：
```bash
cd plugin && npm install && npm run build     # 产出 dist/client.js
npm run check                                 # host.js + dist/client.js 语法
cd .. && node --test test/unit/*.test.mjs
node test/tool-case-0.2.0.mjs
bash test/verify.sh
```
`dist/client.js` 必须随源码提交；改 `src/client/**` 后要重新 build，否则线上仍是旧 bundle。

**构建约定**：esbuild `format=cjs` + banner/footer 包成
`window.__ModuleLoader__.load({ id:'dsh-yh-olap-workstation', factory:(require)=>{...} })`；
`react`/`react-dom` external（由 DSH 浏览器 seed 模块表提供）。client bundler 的 id 必须
等于 npm 包名，勿改。

## 关键契约

### 左侧栏入口 + main 全局面板（与 dsh-media-desk 同形态）

1. `ctx.slots.inject('main', () => ctx.slots.register({ name:'main', key:'olap-workbench' }, Workbench))`；
2. `ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name:'sidebar.panellist',
   id:'olap-workbench', order:10, label:()=> 'OLAP 工作台' }, WorkbenchIcon))`。
- `main` 的 key 必须等于 panellist 的 `id`；点击左侧入口由宿主切换 main 面板。
- 面板是 root-scoped：**没有选中会话也能打开**（verify.sh 必须在无会话场景验证）。
- 不再注入 `sidebarRight`/`sidebarRightTabs`/`remote`；`conversation.input.left`、
  `sidebar.right.pane.tab` 注册全部删除。
- 外壳根节点 `.yh-olap-panel.yh-olap-wb[data-yh-olap-root]`，`height:100%`、`min-height:0`、
  `overflow:clip`；topbar 用 `data-window-drag` 且左侧 padding 用
  `max(14px,var(--dsh-frame-leading-clearance,0px))`（与 media-desk 一致，不整页加 48px 顶留白）。

### Host RPC / SSE / CORS

- `POST /api/yh-olap/rpc`（JSON 方法分发）、`POST /api/yh-olap/chat`（SSE）、
  `POST /api/yh-olap/chat/ack`、`POST /api/yh-olap/chat/stop` 四条 exact 路由。
- **传输一律同源相对路径**（DSH 0.3.0）：client `rpc.js` 只拼 `/api/yh-olap/...`，不再读
  `window.__DSH_TRANSPORT__.streamBaseUrl` 之类的绝对基址——0.3.0 桌面页 origin 是
  `dsh-app://app`，绝对 http 跨源请求会被认证/信任围栏拒绝（`TypeError: Failed to fetch`）；
  同源相对路径由桌面协议代理到本机 Host 并注入认证，web 模式直连同源。
- 4 个 fetch（rpc / chat / ack / stop）用默认同源凭据 `credentials:'same-origin'`，
  **不要写 `omit`**：0.3.0 web 模式缺 `dsh-auth` cookie 会 401；`cache:'no-store'` 与
  `x-yh-olap-rpc: 1` 保留。
- 0.3.0 认证顺序：DSH 自己的认证（`dsh-auth` cookie；无 cookie → 401、跨源 Origin → 403）
  先于插件路由；插件的 Host / Origin / `x-yh-olap-rpc` 校验在其后仍然生效。
- host 侧 CORS 保留作纵深防御：OPTIONS 预检 204 + 白名单 Origin 回显 ACAO（`dsh-app://app` 与
  `http(s)://127.0.0.1|localhost|[::1]`，可带端口），白名单内响应带 CORS、
  `Vary: Origin`、`no-store`；非法 Origin 预检 403。
- **浏览器侧授权边界（2026-11 加固）**：仅 loopback 不足以挡住跨站简单请求。所有非
  OPTIONS 请求必须同时满足：
  1. `Host` ∈ `127.0.0.1` / `localhost` / `::1`（防 DNS rebinding）；
  2. 带 `Origin` 时必须在白名单（evil origin → 403）；
  3. 带自定义头 `x-yh-olap-rpc: 1`（跨站 simple request 无法携带，preflight 放行该头）。
  client 的 4 个 fetch（rpc / chat / ack / stop）都要带这个头。
- **不要回退到无校验的老逻辑**；也不要用 Typert/gateway 重写。
- SSE 不走压缩；响应头 `text/event-stream`、`no-store`、`x-accel-buffering:no`；
  客户端断开用 `res.on('close')` + `!res.writableEnded` 判定并 abort（**不要用
  `req.on('close')`：请求体读完就会触发，会把正常 turn 立刻 abort**）。

### 单工作区持久化

- `WORKBENCH_ID='default'`；路径 `YH_OLAP_WORKSPACE_ROOT（默认 ~/.yh-olap/workspace）/default/{sql,params}`，
  测试用 `YH_OLAP_WORKSPACE_ROOT` 重定向。
- 文件格式与保留键 `__name`/`__collectId`/`__sessionConfigs` 不变；2.0 追加
  `__engine`/`__dsId`（引擎/数据源随标签持久化；旧文件缺省回退 impala）。文件名是纯 id。
- 首次 `ws.workspace.list` 若 default 没有 SQL 文件：扫描旧 `workspace/<sessionId>/` 目录，
  按最新 mtime 复制一份 sql+params 到 default，写 `migration.json`；**不删除旧文件**；
  迁移用 `COPYFILE_EXCL`，不覆盖 default 已有 params。
- 对话历史：默认在隐藏 DSH Session 里（每标签一份，从 `session.deriveMessages()` 恢复，
  过滤 runtime context 与注入状态块前缀）。**0.3.0 的必需 runtime context 是
  `source.kind==='runtime-context'` 的 user 消息（文本形如 `<system-reminder>…your current
  session…`），不是用户发言，恢复 UI 历史时必须按该 kind 跳过**（旧文本前缀判断只作兜底）；
  标签→sessionId 映射存
  `default/settings.json` 的 `agents`。经典回退模式仍用 `default/chat.json`
  （`{version:1,messages:[...]}`，单条 ≤16000 字符、总 ≤512KB、最多 200 条；原子写 tmp）。
- 经典回退模式回灌模型时跳过 `isError` 消息、单条 ≤4k、总预算 48k；错误消息只展示不喂模型。
- 工作区/会话/对话文件一律 `0600`（`session.json`、`accounts.json`、sql/params/chat.json/
  settings.json）。
- 工作台模型选择存 `default/settings.json`（`{model:{provider,model}}` 或 `model:null`），
  **只影响工作台助手，不改 DSH 默认模型**；工作区 RPC 通过 `chat.models` 读取，
  `chat.selectModel` / `chat.resetModel` 写入（回复中 409 拒绝切换）。
- 工作区 `ws.workspace.*` / chat 路由的 RPC 参数统一经 `safeWorkbenchId()`（兼容旧 `sessionId`
  别名，`..` 等清洗后落 default，activeChats 与落盘 key 一致）。
- UI 偏好（树宽度/折叠、编辑器比例、助手开合、`activeTabId`）只存 localStorage
  `dsh-yh-olap-ui`，不进工作区文件。

### 助手循环 / 工具 / SSE 协议

- **运行时选择**：默认 Agent（`YH_OLAP_ASSISTANT_RUNTIME` 未设或 `agent`），
  `classic` 回退自研循环；`agentAssistantActive()` 还要求 Host 存在 `agents` +
  `sessionPersistence` 服务（单测 stub 自动走 classic）。SSE 客户端协议两种模式一致。
- **Agent 模式**：
  - 每 `(workbenchId, tabId)` 一个 Session；`agents.create({sessionId, meta:{origin:'subagent'}, agentOptions})`，
    不设 cwd、不加入 workspace；`settings.agents[tabId].sessionId` 持久化，重启 `agents.resume`。
    不预建：没聊过的标签 bootstrap 只返回空历史。
  - 工具：`setup(agentCtx, agent)` 是安全边界，必须 fail-closed：先用 `getAll(agent)` 列出当前
    可见工具（0.4 的 tools 服务没有 `schemas()`），`tools.restrict({deny: 全部继承工具除去
    run_code})`（restrict 不允许命名 PTC 程序入口 `run_code`，带它会整条抛错）；再
    `tools.guard` 只放行工作台工具，scoped `register` 4 个工作台工具（复用
    `assistant-tools.js` 的 `createToolExecutor` + SSE ack 桥），然后
    `tools.setRoot(createWorkbenchToolRoot())` 并复查 `getAll(agent)` 名称集合恰为这 4 个。
    **DSH 0.4 的 CUA 会把 `cua_run_code` 直接 include 进 Agent 自身作用域**，`restrict` 只收窄
    继承工具、管不到它，所以必须有最后这个只放行 4 个工具的轻量过滤 root（linked 安装无法
    import DSH 包）；root 的 `getAll` 不吞同名冲突（交 DSH 的 `resolveToolList` 报
    `ToolCompositionError`），`get` 遇同名多个定义抛错。**任意收窄/安装/复查失败都必须让
    setup 抛错，不得只记日志后继续启动 Agent。** 工具结果值必须 JSON 安全，失败抛 Error 让
    模型看到 isError。
  - 提示词：`systemPrompt.section({complete:true})` 用 `buildSystemPrompt` 替换 DSH
    coding-agent 全局提示词；`suppressRuntimeContext()` 只压 optional context
    （工作目录/沙箱是必需 context，仍在 session 里，UI 历史恢复时过滤）。
  - 模型：创建/恢复时用 `agentOptions` 定初始 route；之后在 `ensureAgent` 建好 handle 后与每轮
    `runTurn` followup 之前比较 `agent.model.current()` 与 `resolveSelectedRoute(ctx,
    settings.model)`，不同才 `agent.model.select({provider, model})`（effort 省略＝适配器默认），
    对下一个 step 生效＝下一轮对话生效，等值调用 no-op；select 抛错只记日志、不中断本轮。
    **不要再用 `agent/request` 覆盖模型**：0.3.0 在 step 准备时已固定 provider/model，
    listener 改这三者会直接拒绝整个 step。未选择回退 `agentDefaultModel`。模型选择器 / SSE
    start 字段不变。
  - 流式：订阅 `agent/assistant-stream` 的 `text-delta` → SSE `text`；工具行由工具
    execute 前后直接发 SSE `tool`；stop/断连 `agent.cancel({kind:'user'})`。
  - 历史：`bootstrap` 用 `session.deriveMessages()` 转 UI 消息；`chat.clear` 释放 Agent、
    删除映射并在下次新建；`chat.dropTab` 删标签时同做清理。
- 模型（经典回退模式）：优先 `default/settings.json` 里的工作台选择（`resolveSelectedRoute` → `resolveModelOption`
  校验 provider 已注册且 `resolveModelInfo` 成功），无效/未选择回退
  `ctx.get('agentDefaultModel')?.currentSelection()`；都无则 SSE `error{code:'NO_MODEL'}`。
  选择只影响工作台，不调用 `saveSelection`，不改 DSH 默认模型。模型目录
  `chat.models` = `llm.listProviders()` + 每 provider `llm.listModels()`（单 provider 5s 超时、
  进程内 60s 缓存，`refresh:true` 绕过）。
- `llm.prepareCall({provider,model,maxTokens:4096}, signal)` 每轮新建（prepared call 只能 dispatch 一次），
  `stream({...call.config, system, messages, tools, sessionId, signal})`。
- 消息用普通对象（`randomUUID()` id，assistant `source:{kind:'model'}`，tool `source:{kind:'tool',callId}`），
  不 import DSH 包（linked 安装解析不到）。
- 循环上限：6 轮模型 / 12 次工具；Host 侧另有 180s 硬超时（`runChatRoute` 的 `setTimeout`
  → abort + `error{code:'TIMEOUT'}`），异常时释放 SSE 与 `activeChats`。工具失败作为
  `isError` tool result 回给模型，不中断。
- 模型 finish 声称 tool-calls 但解析不出工具名/参数时，抛 `MODEL_ERROR`（不静默空回复）；
  工具参数非 JSON 时不执行工具，返回 `isError` tool result。
- SSE 事件（`data: {json}`）：`start` / `text{text}` / `tool{phase,id,name,label,ok,summary,ms}` /
  `action{id,action}` / `error{error,code}` / `done{message,interrupted}`。
- `action` 由客户端应用后 `POST /chat/ack {id,ok,data,error}`；Host 的 `write_sql` 等 ack（15s 超时），
  超时返回工具错误，不得谎称写入成功。客户端清空/停止时先 abort 当前流。
- 同一 workbench 同时只允许一个 turn；第二个请求 409；`/chat/stop` 或客户端断开 abort。
- 工具（两种模式共用 `src/assistant-tools.js`）：
  - `read_workspace{tabId?,lines?}`
  - `write_sql{tabId?,newTab?,lines?,sql}` → set_sql action + ack
  - `run_sql{tabId?,sql?,engine?,dsId?,timeoutSec?}` → 只读校验 → `runSqlFull` → set_result action
  - `list_metadata{kind:datasources|schemas|tables|columns,...}`
  - 只读校验（`checkReadOnly`）：**先拒绝任何分号**（含结尾/字符串内分号，彻底堵注释/反斜杠/
    `/*! */`/CR 语义差异造成的多语句绕过），再跳过字符串/注释扫描；首关键字必须
    select/with/show/describe/explain；出现 insert/update/delete/drop/create/alter/truncate/
    merge/replace/grant/revoke/load/msck/refresh/analyze/set/use/into → 拒绝。
    **这条是安全边界，不要放宽。**
  - 知识库工具（wiki_*）仅在经典回退模式接入（默认执行器能直接调用时通过
    `tools.execute({calls:[...]})` 透传；PTC 模式自动跳过）；Agent 模式暂只注册 4 个工具。
- Host `write_sql` 同步本地 turn 副本时，**必须按客户端 ack 返回的 `tabId` 更新**，不能按
  `newTab:true` 再新建（否则 id 错位）。

### CodeMirror 关键点（沿用 1.x，全部仍然有效）

- `highlightSelectionMatches` 来自 `@codemirror/search`（不是 view）。
- `HighlightStyle` 只能用真实存在的 tags：`tags.quotedIdentifier` 不存在（用
  `tags.special(tags.string)`），否则加载即抛 `reading 'id'`。
- 自定义快捷键（Mod-Enter/Mod-Alt-l/Mod-/）必须单独用
  `Prec.highest(keymap.of([...]))`，不能塞进外层 `keymap.of([...])`。
- 全局 `dispatch` 不用重写；doc 变更用 `EditorView.updateListener`。
- `tooltips({ parent })` 的宿主必须是 `editor.js` 自建的 `.yh-olap-cm-tooltip-host`（带
  `data-yh-theme`），配色走 `styles.css` 的两套 `--yh-tip-*` + `!important`。
  **`EditorView.theme` 的 `&` 规则不能写任何尺寸**（尤其 `height:100%`），否则 tooltip 容器
  被撑满屏、页面 scrollHeight 翻倍；编辑器尺寸由 `.yh-olap-cm-host .cm-editor{height:100%}` 负责。
- 补全列表类型列：`.cm-tooltip-autocomplete > ul > li` 必须 `display:flex`，
  `.cm-completionDetail{margin-left:auto}` 才右对齐；label `min-width:0` + ellipsis。
- 查找/替换面板：`EditorState.phrases.of(ZH_PHRASES)` 中文化；`.cm-panel.cm-search` 用
  **CSS grid 明确两行**（第 1 行查找 + 上一个/下一个/全部选中，第 2 行替换 + 替换/全部替换 +
  选项），不要用 flex+`<br>`；窄容器（≤620）选项移到第 3 行。前缀多一层 `.yh-olap-panel`
  压过 CM baseTheme。
- Tab / Shift-Tab 策略（`Prec.highest` 自定义 keymap）：补全打开 → 接受；有选区 → 整行缩进/
  反缩进；无选区 → 只补软缩进、Shift-Tab no-op。不要在普通 keymap 再绑 Tab。
- 双击 `(` / `)` 或括号内空白选括号内文本：监听 `mousedown`（`detail===2`）而**不是**
  `dblclick` —— 第二次 mousedown 落在语法高亮 span 上时 CM 会重绘该行，浏览器不再派发
  click/dblclick（实测）。触发范围 = 括号字形（`posAtCoords` + `coordsAtPos` 字形矩形判定）
  + 括号内任意空白（空格/制表同样按字形矩形；换行/行尾空白区要求点击在行尾最后一个字形右侧，
  否则点行尾文字右半边会误触发）；括号内文字保持浏览器默认选词；带 Alt/Ctrl/Meta 不触发；
  字符串/注释里的空白与括号不触发；嵌套取最内层包含点击位置的括号对；未配对/空/纯空白不触发。
  配对与命中判定都是纯函数（`editor-brackets.js` 的 `bracketPairs` / `bracketInnerRange` /
  `bracketHitRange`，单测 `test/unit/editor-brackets.test.mjs`）。
- 双击括号的「选区立即消失」修复：已有选区时（如 Ctrl/⌘+A 后）双击括号，浏览器会在第二次
  mouseup 的默认动作里清掉原生 DOM 选区，CM 的 selectionchange 观察者随后把状态同步成折叠
  （约 100ms；此时 CM 已没有 MouseSelection，没人 cancel 这个默认动作）。用 ViewPlugin 给
  `view.dom.ownerDocument.defaultView`（`view.win` 是 @internal）注册 bubble 阶段 mouseup
  （晚于 document 级 `MouseSelection.up`）：本次 mousedown
  刚 dispatch 的区间还挂起时 `preventDefault()` 跳过默认动作并保住原生选区，状态被改掉时再
  幂等重放一次；`detail<=1` 的 mousedown 清挂起状态；`destroy` 必须移除监听（标签切换/视图
  重建不泄漏）。挂起状态按 view 存 WeakMap，不要挂模块级单变量。
- `tab.sql` 是唯一事实源：docChanged → 立即写 tab.sql + 250ms 自动落盘（`pagehide` /
  `visibilitychange:hidden` 再 flush 一次）；外部写入由 props `sql` 变化触发一次 dispatch
  同步（助手 `set_sql` 也走这条）。
- `stateCache` 按 `sid|tabId` 缓存；当前 sid 是 `'default'`，切标签保留撤销栈/选区/滚动。

### SQL 格式化（format.js）

- `formatSql` 是纯函数，供工具栏「格式化」（Mod-Alt-l）调用；`src/client/format.js` 无 React/DOM 依赖。
- **缩进统一 4 空格**：顶层子句顶格；select 字段 / where 条件 / group by 字段缩进 4；CTE 体 4、
  嵌套 select 字段 8；多行片段（join 的 on、内联子查询）续行按代码区括号深度每层 +4。
  不允许出现 1/2/3 空格或制表符缩进。
- **逗号前置**：select 字段、group by 的表达式项、CTE 名称用行首逗号（`,字段`）；CTE 列表的
  逗号放在名称行首（`,b as (`），不放在上一个 CTE 的 `)` 行尾。
- **group by 换行规则**：只有数字或字段名（纯数字、`a`、`a.b`、反引号/双引号标识符）→ 单行
  `group by 1, 2` / `group by a, b`；含表达式（关键字/函数/运算）→ `group by` 换行，**表达式每项
  单独一行，相邻简单项合并成一行**（行首逗号，组内 `, ` 连接，如
  `    ,a.vendor_id, a.catg_m_id`）；函数参数内的逗号不拆。
- 输出与输入缩进无关（先去掉代码区行首缩进再重排），**格式化幂等**（连续格式化结果不变，
  不会越缩越深）。
- 不丢字符：select 字段以 `(` 开头时保留括号；`left semi/left anti/full outer join` 等复合关键字
  不拆行。
- 只在代码区压连续空格；字符串、双引号/反引号标识符、注释里的空白原样保留。
- 单测 `test/unit/format.test.mjs`（4 空格倍数、幂等、输入缩进无关、括号平衡、字符串保留）。

### 工作区 UI / 样式契约

- 单实例 store（`getStore()` 内部仍按 key 存，key 固定 `'default'`）；`useStore()` 订阅。
- 工作区文件读取在页面会话内缓存并去重并发请求（`wsMetaBySid.loaded/loading`）；插件 `apply` 预热工作区，
  `Workbench` 的 `ready` 初值取 `wsIsLoaded`，切换 `main` 面板重新挂载时直接渲染已载入的标签，
  不再重复请求、不再闪出「正在打开工作台…」。
- 根容器 `.yh-olap-panel`；槽位/JS 里使用的类名（`workspace.js`/`tree.js`/`results.js`/
  `modals.js`）是验证脚本的锚点，**改名要同步 test/verify.sh**：
  `.yh-olap-tabsbar` `.yh-olap-tab` `.yh-olap-fbtn` `.yh-olap-fsel` `.yh-olap-tree-toggle`
  `.yh-olap-left` `.yh-olap-resizer` `.yh-olap-editor-wrap` `.yh-olap-bot-tabs`
  `.yh-olap-btab` `.yh-olap-mask` `.yh-olap-modal` `.yh-olap-smodal` `.yh-olap-dlmodal`
  `.yh-olap-chat` `.yh-olap-chat-input` `.yh-olap-chat-send` `.yh-olap-chat-toggle`
  `.yh-olap-sidebar-open`（DSH 左侧栏折叠时顶栏的展开入口，verify.sh 有断言）。
- 编辑器/结果区上下分割：`.yh-olap-resizer` 10px 命中区、中间胶囊把手、拖动 1:1（不用过渡）、
  双击复位 `editorRatio=0.6`；约束编辑器 ≥96px、结果区 ≥140px；拖动期间
  `body.yh-olap-dragging-row` 全局 row-resize 并禁选。
- 结果区提示条：共 N 行（超过 200 行时注明仅显示前 200 行、单次最多 200 行），右侧放
  「快速下载」「全量下载」按钮（与历史页复用同一套 `downloadBlob('olap.history.fast')` /
  `HistoryDlBtn`）；**不再有「加载更多」**（结果接口最多 200 行）。
- 底部标签 `.yh-olap-tabs` / `.yh-olap-bot-tabs`：**40px 高、文字底部锚定
  (padding-bottom 13px)**，选中态 20×3px 圆角小指示条（bottom:5px）。verify.sh 有断言。
- 标签关闭**不二次确认**；关闭最后一个标签会删除它并自动新建空白标签，
  没有标签时编号从 Tab1 重新开始；关闭时清掉该标签的编辑器缓存与助手 session 映射。
- 树：默认宽屏展开（`width>=1080`）、窄屏收起；宽度 180–420，双击复位 240；
  `<1120` 助手浮层、`<880` 树抽屉 + 工具栏压缩；**不按宽度自动展开**；compact 下
  「树抽屉 + 助手浮层」互斥（聊天打开时树隐藏，打开树/引用时关树）。
- 颜色全部走 `--dsw-alias-*`（`bg-layer-*`、`label-primary/secondary/tertiary/caption`、
  `border-l1/l2`、`button-primary-fill/hover`、`interactive-bg-*`、`elevation-*`、`radius-*`）；
  品牌底文字用 `label-primary-inverted`，禁止白字白底。面板根再定义 `--yh-*` 设计变量。
- 材质：topbar/助手 dock 半透明 `color-mix(...)` + `backdrop-filter`；大面板不叠两层浅玻璃；
  `prefers-reduced-transparency` 时不透明，`prefers-reduced-motion` 时去动画。
- 弹窗/菜单统一 `createPortal(..., document.body)`；尺寸修饰类必须写成
  `.yh-olap-modal.yh-olap-xxx`（双类名），否则被基础 `.yh-olap-modal{width:400px}` 覆盖。
- 助手：消息/工具行/建议/composer 全部在 `.yh-olap-chat*` 命名空间；chips/气泡用语义 token；
  流式文本按 50ms 批量 flush；滚动只在接近底部时跟随。头部模型 chip 是下拉选择器
  （`.yh-olap-chat-model-btn` + portal 菜单 `.yh-olap-modelmenu`，分组显示 provider/模型，
  含「跟随 DSH 默认」、当前选择勾、不可用时的重试）；流式中禁用切换。
- `window.__YH_OLAP_DEBUG__ = { getState, applyAction }` 是挂载期暴露的**可写测试钩子**，
  verify.sh 用它验证助手 `set_sql`/`set_result` 动作路径；只用于测试，不要当业务 API。

### 模型/提示词

- 系统提示词在 `assistant.js: buildSystemPrompt`：角色、只读边界、引擎选择、永辉 SQL 风格、
  先读后写、工具用法、不编造结果；`hasWiki` 控制知识库段落。改提示词先看 `test/unit/assistant-prompt.test.mjs`。
- 状态块 `buildStateBlock` 通过 `compactState` 截断（单 tab 4k、总 14k），不要把全量结果塞进上下文。

## 安装 / 卸载

```bash
# 装进某个 profile（以 desktop 为例；web 同理）
dsh plugin --profile desktop add link:/绝对路径/plugin
# 再把 "dsh-yh-olap-workstation" 加进 ~/.dsh/profiles/<profile>/package.json 的
# dsh.profile.bundles（顺序放在 @deepseek-ai/dsh-web-app 之后），然后重启 App / dsh web。

# 或（当前 profile，需要权限）用 plugin_manager install_bundle target=<plugin 绝对路径>

# 卸载
dsh plugin --profile desktop remove dsh-yh-olap-workstation
# 并从 dsh.profile.bundles 删掉该行，重启
```
Host 改动需重启 App 生效；只改 client 时刷新页面也会拉新 bundle。
安装后用 `node test/desktop-check.mjs` 验证桌面 CORS/挂载。

## 验证流程（改代码后）

> DSH 0.4 CLI 不一定在 PATH：测试时用 `DSH_BIN` 指向一个 0.4.0-alpha.1 的 CLI 安装。
> `dsh web --port <p> --no-open` 启动后 stdout 打印 `http://127.0.0.1:<p>/?token=<TOKEN>`；GET
> 该 URL 返回 303 + `Set-Cookie: dsh-auth-<authority-hash>=…`，之后所有 `/api/*` 都要带这个
> cookie（无 cookie → 401，跨源 Origin → 403）。测试脚本要先用 token 换 cookie 再发请求。

1. `cd plugin && npm run build && npm run check`；提交前再确认 `git diff --exit-code -- dist/client.js`
   （dist 必须与源码同步）。
2. `cd .. && node --test test/unit/*.test.mjs`（词表/补全/时间/工作区/助手工具/助手循环）。
3. `node test/tool-case-0.2.0.mjs`（真实 dsh-tools 校验器 + 插件 RPC；工作区重定向到 /tmp；
   可用 `DSH_ROOT=<含 node_modules/@deepseek-ai 的 0.4 安装根>` 指定校验器）。
4. `bash test/verify.sh`：隔离 DSH_HOME + 临时 profile + 隔离工作区起 5275 实例，
   断言 profile 组合 / RPC 安全头 + CORS / boot graph / 左侧栏入口 / main 面板 / 树开关 /
   编辑器 / 自动保存 / 刷新恢复 / 模型菜单与选择持久化 / 补全 / 查找面板 / 深色弹层 /
   分割条 / 滚动回归；
   浏览器段需要 ego-browser。`REQUIRE_BROWSER=0` 或缺少 ego-browser 时输出
   `PARTIAL PASS` 且 exit 2，**不算完整验证**。浏览器段会读真实 `~/.config/yh_bigdata`
   账号并访问真实 OLAP（只读），登录过期时可能刷新真实 session.json —— 这是已知隔离缺口。
5. `node test/agent-runtime.mjs`：隔离实例 + fake LLM，验证隐藏 Agent 会话不在
   workspace、每标签独立历史、read_workspace/write_sql(ack) 工具桥、重启 resume、
   `settings.agents` 映射；不联网。
6. `bash test/chat-turn-probe.sh`（可选，一次真实模型调用）：打开工作台发一句要求调用
   `read_workspace` 的话，断言完成、无错误、对话落盘。
7. `node test/desktop-check.mjs`：桌面 App 重启后，CDP 只读验证 `dsh-app://app` 下同源相对
   路径 RPC（200）、左侧入口、main 面板/CM/助手挂载。

**红线**：
- 不要用 headless/CDP 直接驱动**真实用户实例**的编辑器（会自动落盘覆盖标签）。需要驱动
  编辑器时用隔离实例 + `YH_OLAP_WORKSPACE_ROOT`。
- `test/verify.sh` / `chat-turn-probe.sh` 只碰 `/tmp` 下的 home/workspace；不要在真实
  `~/.yh-olap/workspace` 上做写入测试。
- 改 shell 脚本时 `$VAR` 后紧跟中文必须写 `${VAR}`（macOS bash 3.2 + UTF-8 会把中文首字节
  当成变量名一部分 → `set -u` 报 unbound variable）。
- 助手工具只读边界不要放宽；`resolve`/`ack` 的失败不得被 UI 说成成功。

## 更新历史（要点，详细见 git log）

- **2026-12 2.2.1：修复重新打开工作台反复等待加载**
  - 工作区读取结果在页面会话内缓存并去重，client `apply` 预热；切走再打开直接渲染已缓存标签，
    不再每次显示「正在打开工作台…」。
- **2026-12 2.2：适配 DSH 0.4.0-alpha.1**
  - `engines.dsh` 改 `^0.4.0-alpha.1`，包版本 2.2.0。
  - 助手工具根：DSH 0.4 的 CUA 把 `cua_run_code` 注册进 Agent 自身作用域，`tools.restrict`
    只收窄继承工具；新增只放行工作台 4 个工具的轻量 tool root，保持模型工具面与 guard 边界。
    工具边界安装/校验失败让 Agent setup 失败（fail-closed）；root 不再吞同名冲突。
- **2026-11 2.1：适配 DSH 0.3.0**
  - 传输：client 改同源相对路径，删掉 `__DSH_TRANSPORT__.streamBaseUrl` 绝对基址；
    rpc/chat/ack/stop 四个 fetch 改同源默认凭据（web 需要 `dsh-auth` cookie）。
  - 助手：删除 `agent/request` 模型覆盖（0.3.0 在 step 准备后改 route 会拒绝 step），
    改 `agent.model.current()/select()`；工具收窄改用 `tools.getAll(agent)`（`schemas()` 已不存在）；
    `setup` 形参改 `(agentCtx, agent)`。
  - `engines.dsh` 改 `^0.3.0-rc.1`，包版本 2.1.0。
- **2026-11 助手切换隐藏 DSH Agent（C 方案）**
  - 默认每 OLAP 标签一个隐藏 Session（origin subagent、无 cwd、不挂 workspace），
    不出现在 DSH 会话列表；session 仍落盘（已确认接受）。
  - 工具收窄 + complete prompt + `agent/request` 模型 waterfall；每标签独立历史、重启 resume。
  - `YH_OLAP_ASSISTANT_RUNTIME=classic` 回退；新增 `test/agent-runtime.mjs`（fake LLM）。
  - 标签关闭改为无确认；最后一个标签关闭后自动新建空白标签。
  - 对话区按 DSH 原生 conversation 外观重排（无气泡正文/可展开工具行/浮起 composer/底部状态），
    模型选择器移入 composer；保留 `.yh-olap-chat*` 类名锚点。
- **2026-11 2.0：右侧栏工具 → 左侧栏独立工作台 + 右侧助手 + Apple 风格重构**
  - 入口/面板：`sidebar.panellist` + `main` keyed panel（media-desk 形态）；删除右侧栏
    tab/引导卡/`/olap` chip/`@olap` 引用/全局 `olap` 工具。
  - 工作台：单工作区 `default`、旧 per-session 最新工作区自动迁移、`chat.json` 持久化。
  - 助手：Host 侧 `llm.prepareCall` + 工具循环（读/写/只读执行/元数据/wiki 可选），
    SSE 流式 + action ack + stop/clear；不创建 DSH Agent/Session。
  - 视觉：全部样式重写（token 化、topbar/助手玻璃材质、响应式、reduced-motion/transparency、
    空状态、结果表/树/弹窗/查找面板重做）。
  - 构建/测试：新增 assistant/workspace 单测、tool-case 重写、verify.sh 重写、
    desktop-check 重写、chat-turn-probe 替代 model-turn-probe。
- 2026-11 审查加固：RPC Origin/Host/自定义头校验、只读守卫拒绝分号、ack 15s、180s 硬超时、
  chat 历史大小上限与错误不回灌、0600 文件权限、迁移不覆盖、引擎/活动标签持久化、
  删标签确认、切账号保参数、元数据错误态、compact 浮层互斥、助手错误中文化与重试；
  完整审查报告在 `docs/review/`（ui-visual / ux-product / frontend-bugs / host-assistant /
  test-coverage）。
- 1.x 历史（右侧栏版本、CM6 重构、RPC/CORS、工作区格式等）见 git log；本文件不再保留。
