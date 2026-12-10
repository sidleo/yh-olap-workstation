# 2.0 全面测试审查 · 汇总与处置

审查日期：2026-11-10。5 个独立审查角色并行（视觉 / 产品交互 / 前端 Bug / Host 助手 / 测试文档），
全部使用隔离 DSH_HOME + `YH_OLAP_WORKSPACE_ROOT`，未触碰真实实例与真实工作区。

| 报告 | 角色 | 结论 |
|---|---|---|
| [ui-visual.md](ui-visual.md) | 视觉设计（Apple 风格） | P0×1 / P1×3 / P2×8 / P3×9 |
| [ux-product.md](ux-product.md) | 产品/交互设计 | P1×3 / P2×11 / P3×7 |
| [frontend-bugs.md](frontend-bugs.md) | 前端功能 Bug | P1×1 / P2×6 / P3×6 |
| [host-assistant.md](host-assistant.md) | Host/助手安全与正确性 | P0×1 / P1×2 / P2×12 / P3 |
| [test-coverage.md](test-coverage.md) | 测试覆盖/文档/配置 | P0×1 / P1×7 / P2×14 / P3×12 |

## 本轮已修复

**安全（P0/P1）**
- RPC/SSE 四条路由增加浏览器侧授权边界：`Host` 白名单（防 DNS rebinding）、`Origin`
  白名单、必带 `x-yh-olap-rpc: 1` 自定义头；client 4 个 fetch 全部带头；evil Origin /
  缺头 / 伪造 Host 均 403（verify + tool-case 断言）。
- 助手只读守卫改为**拒绝任何分号**（含结尾/字符串内分号），堵住注释/反斜杠/`/*! */`/CR
  语义差异的多语句绕过；错误的关键字触发不再依赖词法假设。
- 会话/账号/工作区/对话文件 0600；`chat.json` 临时文件名 randomUUID（防多进程 rename 竞态）。

**助手正确性**
- ack 超时 3s → 15s；`write_sql{newTab}` 按 ack `tabId` 在 Host 副本补建标签（此前错写活动标签）。
- 180s 硬超时（abort + `error{code:'TIMEOUT'}` + 释放 activeChats）。
- 空工具名 / 非 JSON 参数不再静默执行：返回 `isError` tool result；`tool-calls` 解析为空抛 MODEL_ERROR。
- 错误消息不再回灌模型（`historyMessages` 跳过 `isError`）；单条/总量上限（16k / 512KB / 200 条、
  回灌 4k/48k）。
- workbenchId 统一 `safeWorkbenchId()`；迁移 `COPYFILE_EXCL` 不覆盖已有 params；中断也落一条痕迹。
- 助手错误中文化 + 重试按钮；错误气泡与 alert 不再重复。

**状态与交互**
- 标签 `__engine`/`__dsId` 持久化（刷新后保持 hive/数据源）；`activeTabId` 持久化；标签按数字 id 恢复。
- 切账号不再清空 `${}` 参数，只回退当前账号不可用的数据源并 toast。
- 删标签确认；最后一个标签 × 禁用；运行中提示；活动标签自动滚入可视区。
- 自动保存 800ms → 250ms，并加 `pagehide`/`visibilitychange` flush。
- 工具栏「执行」传编辑器选区；空 SQL toast；`收藏` 按钮文案修正；收藏根菜单不再有重命名/删除。
- 树/收藏加载失败/加载中状态 + 重试；窄屏树抽屉与助手浮层互斥；chat head 可拖动窗口。
- 结果 0 行独立空态；编辑器 placeholder；复制快捷键提示修正；`Mod-/` 注释往返去空格。

**视觉（P0/P1）**
- 所有 `createPortal(...,body)` 弹窗/菜单包 `.yh-olap-portal`，`--yh-*` token 同时定义在
  `body`：弹窗/输入框/菜单恢复底色、边框、圆角、焦点环（深色/浅色均验证）。
- 浅色主题新增自适应 surface/ink/line token（不再依赖浅色下全白的 `layer-*`），
  topbar/树/标签条/助手 dock 有层级；信息文本对比度提高到 ≥4.5:1；warn 文本单独用浅色安全色。
- 深色弹层改用自适应 overlay（不再 #61666b 过亮）；focus-visible 不再改控件圆角；
  标签关闭 × 支持 `:focus-visible` 且不属于 Tab 序。

**测试/发布**
- `verify.sh`：RPC 安全头/CORS 断言、弹窗材质断言、引擎/活动标签持久化断言、
  单标签删除禁用断言、浏览器段跳过改为 `PARTIAL PASS` exit 2。
- `desktop-check.mjs`：钉住 `dsh-app://` 原点、说明会挂载工作台；`tool-case` 增加安全断言；
  新增 LICENSE、package-lock 同步、locale/README/AGENTS/HISTORY 更新、预览图入库。

## 明确未做 / 已知风险

- `loginAccount` 仍把 OLAP 密码放在 python 子进程 argv，且登录子进程无超时（P2，改动影响登录，未验证）。
- `verify.sh` 浏览器段仍读真实 `~/.config/yh_bigdata` 账号/网络（只读；登录过期可能刷新 session.json）。
- 结果/日志不跨刷新保留；标签顺序按 id（非用户拖拽顺序）；无「AI 修改 diff/一键撤销」；
  「引用到助手」仍只在标签右键菜单；无返回会话面包屑；401/登录失效只有重试/切账号入口。
- 视觉剩余：字号/圆角/栏高碎片化、编辑器 leading 1.62、深色弹层范围覆盖宿主侧栏、
  助手 dock 固定 368px、焦点环样式统一等（P2/P3）。
- 桌面 Electron 实机验证需重启 App 后跑 `node test/desktop-check.mjs`（本轮未重启用户 App）。

## 复跑

```bash
cd plugin && npm run build && npm run check && cd ..
node --test test/unit/*.test.mjs
node test/tool-case-0.2.0.mjs
bash test/verify.sh            # 需要 ego-browser；退出码 2 = 只跑了 PARTIAL
node test/desktop-check.mjs    # 重启桌面 App 后
bash test/chat-turn-probe.sh   # 可选：一次真实模型对话
```
