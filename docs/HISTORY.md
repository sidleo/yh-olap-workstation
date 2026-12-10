# 历史：1.0 之前的独立实例（已废弃）

1.0.0 重构之前本项目是一个**独立 DSH 实例**：

- `profile/` 模板 + `start.sh`/`stop.sh` 把插件安装到仓库隔离的 `$DSH_HOME`（默认 `.dsh-home/`），
  以 `dsh --profile yh-olap --port 5175` 运行；
- Client 半用 `!important` 把 AppFrame 重排成三列（sidebar | OLAP | 会话），并遮蔽
  DSH 官方 rightbar 内容；
- bundle patch 还会插入 `yh-data` agent preset、把默认 preset 改成它、覆盖 `/favicon.svg`
  与 `/manifest.webmanifest`；
- 编辑器是「透明 textarea + 自绘高亮覆盖层」，包含自写软换行测量、自绘选区、自写多光标、
  自写查找替换等大量补偿逻辑。

该形态的问题：与主 profile 割裂、需要维护独立实例/端口、劫持 app 级行为、编辑器上限明显。
2026-11（1.x）重构为「主 profile 右侧栏工具 + CodeMirror 6」，上述机制全部删除。旧设计的完整踩坑
记录（三列布局反查、软换行/选区错位、DSH 版本兼容、prompt 变量等）不再随仓库公开；
本仓库为 1.0.0 重建后的干净历史基线，如需查阅旧版请向维护者索取归档。


## 2.0（2026-11）独立工作台

- 入口从「右侧栏 tab」改为「左侧栏 `sidebar.panellist` + `main` 全局面板」，与
  dsh-media-desk 同形态；删除右侧栏 tab/引导卡、`/olap` 模式 chip、`@olap` 引用源、
  全局 `olap` 模型工具与面板心跳/命令队列。
- 工作台自带右侧助手：Host 侧 `llm.prepareCall` + 自有工具循环（读/写 SQL、只读执行、
  元数据、可选 wiki 透传），SSE 流式 + action ack + stop/clear，不创建 DSH Agent/Session。
- 工作区从 per-session 改为单工作区 `default`；首次打开自动迁移最近一份旧工作区；
  对话历史落 `chat.json`。
- 样式整体重写：语义 token、玻璃材质 topbar/助手 dock、响应式（<1120 助手浮层、
  <880 树抽屉）、reduced-motion/transparency、空状态、结果表/树/弹窗/查找面板重做。
- 测试：新增 assistant/workspace 单测；verify.sh/desktop-check/tool-case 重写；
  `chat-turn-probe.sh` 替代 `model-turn-probe.sh`。

## 2026-11 助手切换隐藏 DSH Agent（C 方案）

- 默认运行时从插件自有 `llm.prepareCall` 循环换成隐藏 DSH Agent：
  - 每 OLAP 标签一个 Session，`meta:{origin:'subagent'}`、不挂 workspace、无 cwd，
    因此不出现在 DSH 会话列表；Session 仍落盘（用户已确认接受）。
  - 标签→sessionId 映射存 `default/settings.json` 的 `agents`，重启 resume；
    对话历史从 DSH Session 派生，每标签独立。
  - Agent 工具收窄为工作台 4 个工具（deny 所有继承工具后 scoped 注册），
    系统提示词用 complete 段替换 DSH 全局 coding-agent 提示词。
  - 模型选择经 `agent/request` waterfall 每轮读取工作台设置；模型选择器行为不变。
  - 新增 `chat.dropTab`：删标签时释放 Agent 并清理映射。
- 回退：`YH_OLAP_ASSISTANT_RUNTIME=classic` 恢复旧循环（chat.json 历史）。
- 测试：新增 `test/agent-runtime.mjs`（隔离实例 + fake LLM，覆盖隐藏会话、每标签历史、
  工具 ack、重启 resume）与 agent history 单测；verify.sh 88 项全通过。
- 结果区移除无效的「加载更多」，增加与历史页一致的快速下载/全量下载按钮。
- 标签关闭改为无二次确认；关闭最后一个标签时删除并自动新建空白标签，编号从 Tab1 重新开始。
- 修复：模型选择菜单贴底时向上展开并限制高度，避免溢出窗口。
- 修复：DSH 左侧栏折叠后，原生展开按钮被工作台 topbar 覆盖/移出可视区；工作台顶栏
  检测 `data-sidebar-collapsed` 并渲染 `.yh-olap-sidebar-open`，点击调 `layout.toggleSidebar()`。
- 对话区 UI 按 DSH 原生 conversation 外观重排：细头 + 「DSH 会话」标识、助手无气泡正文、
  右对齐浅色用户气泡、可展开工具行、浮起 composer（只读/模型/发送）、底部状态条；
  Markdown 支持标题/列表/加粗/行内代码，模型选择器移入 composer。
