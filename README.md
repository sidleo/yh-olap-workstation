# dsh-yh-olap-workstation

永辉 OLAP 的 **DSH 独立工作台**：左侧栏入口，打开后占据主区域（main 全局面板），
左侧是 SQL 编辑/执行/结果区，右侧自带 AI 助手。**不读写用户当前 DSH 会话**，打开就能用。
助手默认使用**隐藏的 DSH Agent**：每 OLAP 标签一个独立会话，不出现在 DSH 会话列表；
对话区按 DSH 原生会话外观重排（细头、无气泡助手消息、可展开工具行、浮起 composer）。

## 预览

![OLAP 工作台 · 浅色](docs/preview-workbench-light.png)

![OLAP 工作台 · 深色](docs/preview-workbench-dark.png)

![工作台模型选择](docs/preview-model-picker.png)

## 形态

- 一个普通 DSH 插件包（Host + Client 两半）：
  - Host（`plugin/src/host.js`）：OLAP/认证代理、单工作区文件持久化
    （`~/.yh-olap/workspace/default/{sql,params}`）、工作台助手
    （隐藏 DSH Agent 会话；`POST /api/yh-olap/chat` SSE，loopback + 桌面 CORS）。
  - Client（`plugin/src/client/**` → `plugin/dist/client.js`）：在左侧栏注册
    「OLAP 工作台」入口（`sidebar.panellist`），并在 `main` 全局面板渲染工作台。
- 不注册右侧栏工具 tab，不注入 `/olap` 模式 chip / `@olap` 引用源，不改 AppFrame、
  favicon/manifest、默认 preset。
- 本地 RPC/SSE 有浏览器侧授权边界：loopback + Host/Origin 白名单 + 自定义头
  `x-yh-olap-rpc`，跨站页面无法驱动助手/工作区写操作。
- 助手默认由**隐藏 DSH Agent**驱动：每标签一个 Session（`meta.origin='subagent'`、不挂
  workspace、无 cwd），不出现在 DSH 会话列表；会话日志仍落在 `~/.dsh/sessions`（已确认接受）。
  可用 env `YH_OLAP_ASSISTANT_RUNTIME=classic` 回退到插件自有的 `llm.prepareCall` 工具循环。

## 安装

需要 DSH `^0.4.0-alpha.1`。RPC/SSE 一律走同源相对路径：web 用 DSH 的 `dsh-auth` cookie 认证，
桌面（`dsh-app://app`）由协议代理转发到本机 Host 并注入认证。

```bash
# 1) 装依赖（link 安装，无需发布）
dsh plugin --profile desktop add link:"$PWD/plugin"
# 2) 把包名 "dsh-yh-olap-workstation" 加进
#    ~/.dsh/profiles/desktop/package.json 的 dsh.profile.bundles（放在 dsh-web-app 之后）
# 3) 重启 DeepSeek Harness.app（Host 改动必须重启；只改 client 时刷新页面即可）
```

`web` profile 同理（`dsh plugin --profile web add link:...`，然后重启 `dsh web`）。

安装后验证（需要 App 以默认的 9222 调试端口运行；会挂载工作台，首次可能触发一次性旧工作区迁移）：

```bash
node test/desktop-check.mjs
```

## 使用

1. 左侧栏点「**OLAP 工作台**」→ 主区域打开工作台（再次点会话可回到对话）。
2. 顶部：工作台标题 / 当前数据源与引擎 / 账号 / 打开助手。
3. 工具栏：库表树开关、数据源选择、执行（⌘/Ctrl+Enter，有选区只跑选区）、
   格式化（⌘/Ctrl+Alt+L，缩进统一 4 空格）、收藏；空间足够时查找 / 参数 / Session / 下载直接展示，
   窗口变窄才收进「更多」。
   标签的引擎/数据源随标签保存，刷新后保持；关闭标签不弹确认，关闭最后一个标签后自动新建空白标签，编号从 Tab1 重新开始。
   库表/收藏树默认在宽屏展开，窄屏收起；工具栏最左侧按钮可随时切换。
4. 编辑器：impala/hive 引擎词表与函数补全（Tab 接受补全）、行号/折叠/括号匹配/多光标、
   查找替换（⌘/Ctrl+F，面板中文化）、`${var}` 参数高亮、悬浮字段注释、双击 `(` 或 `)` 或
   括号内的空白选中括号内文本（括号内文字上双击仍是默认选词，嵌套取最内层）。
5. 结果区：日志 / 结果（行号、NULL 灰显、右键复制、快速下载/全量下载；单次最多 200 行）/ 历史 / 下载。
6. 右侧助手：
   - 直接说「把当前 SQL 改成 CTE 写法」「看下当前库有哪些表」「跑一下这条只读查询」；
   - 助手只执行 **只读查询**（select/with/show/describe/explain），DDL/DML 会提示你手动执行；
   - 可随时停止；对话历史落在本地，重启/刷新后恢复；可清空。
   - 头部模型芯片可直接切换工作台使用的模型（按 Provider 分组，含「跟随 DSH 默认」）；
     只影响工作台助手，不改 DSH 默认模型，选择保存在工作区 `settings.json`，刷新后保持。
   - 模型不可用/额度不足时给中文可操作提示 + 重试；错误消息不会回灌给模型。
7. 工作区按工作台持久化（不再按会话）：刷新/重启后恢复标签与 SQL。
   首次打开 2.0 时，会把旧版 `~/.yh-olap/workspace/<sessionId>/` 里**最近修改的一份**
   复制到 `~/.yh-olap/workspace/default/`（旧文件保留）。

工作区路径：`~/.yh-olap/workspace/default/{sql,params}/<id>.*`；
对话历史：默认在隐藏 DSH Session 里（每标签一份，重启 resume）；
经典回退模式用 `~/.yh-olap/workspace/default/chat.json`；
模型选择与标签→session 映射：`~/.yh-olap/workspace/default/settings.json`。
文件权限 0600。
测试/多实例可用 `YH_OLAP_WORKSPACE_ROOT` 重定向。

## 助手边界

- 只读 SQL：`run_sql` 工具会拒绝 DDL/DML/多语句；写 SQL 仍可写入编辑器但不会执行。
- 工具集：`read_workspace` / `write_sql` / `run_sql` / `list_metadata`；
  经典回退模式下若 DSH 装了可直接调用的 wiki 工具，会自动带上（Agent 模式暂未接入 wiki）。
  DSH 0.4 的 CUA 会给 Agent 注入 `cua_run_code`；工作台为隐藏 Agent 安装只放行上述 4 个工具的根，
  并在执行前按工具名再次拦截；模型只会看到这四个工具。工具边界安装或校验失败时，
  该助手不会启动（fail-closed）。
- 模型：工作台选择优先，未选择时跟随 DSH 当前默认模型；没有可用模型时助手显示明确提示，
  SQL 功能不受影响。
- 不做：shell/文件/网络工具、多工作区切换、附件。

## 开发

```bash
cd plugin
npm install
npm run build      # 产出 dist/client.js（必须提交）
npm run check      # host + dist 语法
cd ..
node --test test/unit/*.test.mjs
node test/tool-case-0.2.0.mjs
node test/agent-runtime.mjs         # fake LLM：隐藏 Agent / 每标签历史 / 工具 ack / 重启 resume
bash test/verify.sh                 # 隔离实例 + 浏览器断言（需要 ego-browser；跳过只算 PARTIAL）
node test/desktop-check.mjs         # 桌面 App 重启后验证（会挂载工作台，可能触发一次性迁移）
bash test/chat-turn-probe.sh        # 可选：一次真实模型对话
```

审查记录见 `docs/review/`。

## 从 1.x 升级（破坏性变更）

- 右侧栏 OLAP tab / 引导页卡片 / `/olap` 模式 chip / `@olap` 引用源 / 全局 `olap` 模型工具已移除；
  工作台助手是替代。
- 工作区从 per-session 改为单工作区 `default`，旧目录首次打开时自动迁移最近一份。
- 助手默认使用 DSH 隐藏 Agent 会话（依赖 DSH 0.4.x 的 `agents` + `sessionPersistence` 服务、
  `agent.model.select`、`agent/assistant-stream` 事件）；DSH 升级后先重跑
  `node test/agent-runtime.mjs` 与 `bash test/verify.sh`。需要回退旧自研循环时设
  `YH_OLAP_ASSISTANT_RUNTIME=classic`（经典模式对话历史在 `chat.json`）。
- 详细契约见 `AGENTS.md`。

## License

MIT
