# OLAP 工作台前端功能/交互 Bug 审查报告

- 审查对象：`dsh-yh-olap-workstation` 2.0 工作台（`plugin/src/client/**` → `plugin/dist/client.js`）
- 审查方式：隔离 DSH 实例（`DSH_HOME=/tmp/fbh-frontend/home`、临时 profile `review-fe`、端口 5303、`YH_OLAP_WORKSPACE_ROOT=/tmp/fbh-frontend/ws`），ego-browser 真实交互 + DOM/console 断言；不触碰真实实例/真实工作区（`~/.yh-olap/workspace`）
- **测试基线（重要）**：`plugin/dist/client.js` 为 **2026-11-10 18:10 构建**，`sha256=c396eebd7b5cb4a1d5ba869f83ff77266e109ebb170a61d486d8a75a68225989`，页面实际加载 `rev=6c3d2ff47b48`。测试期间（18:24–18:28）`plugin/src/**` 被并行修改（RPC 安全头、activeTab/引擎持久化、compact 浮层互斥等加固），**dist 未重建**，因此：
  - 本报告的行为结论对应上述基线 dist；
  - 部分条目已在最新源码中修复但 **dist 尚未生效**（见每条的「源码状态」）；
  - 18:24 起 host 要求 `x-yh-olap-rpc: 1` 且 dist 仍为旧 bundle，导致隔离实例后续轮次在测试脚本中临时注入该请求头（只影响测试环境，不涉及产品行为结论）。
- 证据目录：`/tmp/fbh-evidence/`（截图，保留不删）；测试脚本：`/tmp/fbh-scripts/round*.js`
- 严重度：P0 崩溃/数据损坏/安全；P1 核心功能不可用；P2 明显功能/数据缺陷；P3 轻微体验/边缘场景

## 汇总

| # | 严重度 | 现象 | 源码状态 |
|---|--------|------|----------|
| 1 | **P1** | 标签多到横向溢出后「+ 新建标签」按钮滚出可视区、新建的标签不可见 | 未修 |
| 2 | P2 | 刷新/关页面会丢最后 ≤800ms 内的输入（无 unload flush） | 未修 |
| 3 | P2 | 刷新后标签顺序按 mtime 乱序、活动标签不恢复 | **源码已修**（dist 未重建） |
| 4 | P2 | 工具栏「执行」忽略编辑器选区（快捷键只跑选区，与 README 不一致） | 未修 |
| 5 | P2 | 库表过滤框按「字段」过滤无结果（placeholder 承诺可过滤字段） | 未修 |
| 6 | P2 | 收藏根「我的收藏」右键菜单含「重命名/删除」，删除会对 id=0 发删除请求（可能误删全部收藏） | 未修 |
| 7 | P2 | 窄屏（<1120）下树抽屉与助手浮层可同时打开，scrim 罩住树抽屉导致树不可操作 | **源码已修**（dist 未重建） |
| 8 | P3 | 展开库/表/字段加载失败、加载中均无任何提示（静默失败/空白展开） | 部分修（仅数据源/收藏有错误态） |
| 9 | P3 | `Mod-/` 注释切换往返不保真：再取消注释后每行残留 1 个前导空格 | 未修 |
| 10 | P3 | 空 SQL 执行只把状态改成「失败」，不切日志/不 toast，用户看不到原因 | 未修 |
| 11 | P3 | 结果「加载更多」页号按已加载行数/200 计算，非整页时重复拉第 1 页造成重复行 | 未修 |
| 12 | P3 | `Ctrl/Cmd+Enter` 仅在 CodeMirror 聚焦时生效（焦点在树/结果/输入框时无效且无反馈） | 未修 |
| 13 | P3 | 助手错误提示条在「切会话再回来」后消失，但错误消息仍留在对话里（状态不一致） | 未修 |

---

## P1（核心功能不可用）

### 1. 标签溢出后无法「+ 新建标签」，新建标签不可见

- **现象**：标签数超过一行宽度后，标签条不会自动滚动；「+」按钮位于滚动容器最右端被挤出可视区，新建/切换的标签也不会滚入视野。用户点「+」后界面没有任何可见变化（新标签在视口外），也无法看到或点回「+」。
- **复现步骤**：
  1. 打开工作台（1920 视口），连续点 `.yh-olap-tab-add` 12 次，得到 13 个标签；
  2. 观察 `.yh-olap-tabs-wrap`：`scrollWidth=1045 > clientWidth=820`，`scrollLeft=0`；
  3. `.yh-olap-tab-add` 的 `getBoundingClientRect()` 已到 `x≈1547`，在 wrap 右边界 `1350` 之外；活动标签 `Tab13` 同样不可见。
- **期望**：新建后自动把活动标签滚入视野；「+」固定在可视区（不随标签滚动），或提供横向滚动条/溢出指示。
- **实际**：`addVisibleInWrap=false`、`activeVisible=false`；截图 `07-many-tabs.png` 中只能看到 Tab1–Tab11，无「+」，无高亮活动标签；`08-after-reload-many-tabs.png` 同样不可见。1024 宽下约 8 个标签即触发。
- **证据**：`/tmp/fbh-evidence/07-many-tabs.png`、`/tmp/fbh-evidence/08-after-reload-many-tabs.png`；DOM 快照（round2）：`{"count":13,"scrollW":1045,"clientW":820,"scrollLeft":0,"addVisibleInWrap":false,"activeVisible":false,"activeName":"Tab13"}`
- **定位**：`plugin/src/client/workspace.js` `SqlTabsBar`——`+` 按钮与标签同处 `.yh-olap-tabs-wrap` 内；`plugin/src/client/styles.css:96-97` `.yh-olap-tabs-wrap{overflow-x:auto;scrollbar-width:none}`（隐藏滚动条）；`addTab`/`onClick` 切标签后均未做 `scrollIntoView`。

## P2（明显功能/数据缺陷）

### 2. 刷新/关闭页面丢失最后 ≤800ms 的输入

- **现象**：编辑器输入后 800ms 防抖才写盘，页面刷新/关闭时没有 `beforeunload/pagehide` 强制落盘，最后一次输入（防抖窗口内）直接丢失；刷新后恢复的是旧内容。
- **复现步骤**：
  1. 编辑器写入 `select "saved_before" as a`，等 1.4s（已落盘）；
  2. 光标移到末尾，快速输入 ` -- tail_unsaved_marker`，**立即**刷新页面（<800ms）；
  3. 重新打开工作台：内存里（刷新前）该 SQL 含 marker，落盘/恢复后的文件不含 marker。
- **期望**：刷新/关闭前 flush 未落盘的 doc（`beforeunload`/`visibilitychange` 或缩短/同步保存）。
- **实际**：`memBeforeReload="select \"saved_before\" as a -- tail_unsaved_marker"`，刷新后 `tabs[].sql` 中无该 marker（round8 结果 `quickReloadLost:true`）。
- **证据**：round8 控制台 JSON（`/tmp/fbh-scripts/round8.js` 输出）；相关状态随 `ws/default/sql/*.sql` 可复现。
- **定位**：`plugin/src/client/editor.js` `onDocChanged` → `store.js wsScheduleSave(sid, 800)`；全客户端无 unload 落盘逻辑（`grep beforeunload|pagehide|visibilitychange` 无命中）。

### 3. 刷新后标签顺序乱序、活动标签不恢复

- **现象**：多标签时刷新，标签顺序按文件 mtime 重排（表现为乱序甚至整体反转），并且活动标签被重置为「恢复后的第一个」，不是刷新前用户所在的标签。
- **复现步骤**：
  1. 建 4 个标签并在不同标签编辑（文件 mtime 分散）；
  2. 切到第 2 个标签 `Tab3`，刷新并重新打开工作台；
  3. 顺序从 `[测试标签, Tab3(on), Tab4, Tab5]` 变为 `[Tab5(on), 测试标签, Tab4, Tab3]`，活动标签变成 `Tab5`。
- **期望**：标签顺序按创建/固定顺序恢复，并恢复刷新前的活动标签。
- **实际**：`wsLoad` 依赖 `ws.workspace.list` 的 mtime 降序；`wsApplyToStore` 固定 `st.activeTab = st.tabs[0].id`（基线 dist）。
- **证据**：round7 输出 `beforeReload.tabs` vs `afterReload.tabs`；`/tmp/fbh-evidence/10-after-refresh-2tabs.png`、`/tmp/fbh-evidence/08-after-reload-many-tabs.png`（13 个标签刷新后整体反序 Tab13→Tab1）。
- **定位**：`plugin/src/client/store.js` `wsLoad`/`wsApplyToStore`；`plugin/src/workspace-store.js` `listWorkspace` 按 mtime 排序（基线）。
- **源码状态**：**当前源码已修**——`store.js` 恢复后按数字 id 排序（`st.tabs.sort((a,b)=>id)`），并持久化 `activeTabId` 到 `dsh-yh-olap-ui`。dist 未重建，线上仍是旧行为；重建后需回归验证。

### 4. 工具栏「执行」忽略编辑器选区

- **现象**：编辑器有选区时，`Ctrl/Cmd+Enter` 只执行选区（正确），但点工具栏「执行」按钮执行整条 SQL。README 宣称「有选区只跑选区」，两种入口行为不一致，容易误跑大 SQL。
- **复现步骤**：编辑器内容两行；选中第一行 `select 111 as aaa`；分别用快捷键与工具栏「执行」提交。抓包 payload：
  - 快捷键：`{"sql":"select 111 as aaa",...}`
  - 工具栏：`{"sql":"select 111 as aaa\nselect 222 as bbb",...}`
- **期望**：工具栏「执行」与快捷键一致（有选区先取选区；或明确文档/提示只跑整条）。
- **实际**：`Toolbar` 的 `onClick: doRun(st, sid, bump)` 未传选区；只有 `editor.js runKey` 通过 `getSelection` 传 `sqlText`。
- **证据**：round4b 控制台 JSON（`runSelKeyboard` vs `runSelToolbar`）。
- **定位**：`plugin/src/client/workspace.js` `Toolbar` 执行按钮；`plugin/src/client/editor.js` `runKey`。

### 5. 库表过滤框按「字段」过滤无结果

- **现象**：过滤框 placeholder 是「过滤库 / 表 / 字段」，但输入已展开表里的字段名（如 `order_setl_sys`）后，整棵树变成「没有匹配的库表」（节点数 0），无法按字段过滤。
- **复现步骤**：展开 `sjyy` → 展开 `sjyy_dim_shop`（字段已加载）→ 过滤框输入 `order_setl_sys`；结果 `nodes=0`、hint=「没有匹配的库表」。
- **期望**：能按字段名/注释命中并显示对应库/表/字段（placeholder 的承诺）。
- **实际**：`SchemaTree` 的 schema 匹配只看 schema 名与表名；字段匹配只在「表已渲染」后对 `.yh-olap-field` 行生效，表名不匹配时整棵子树被过滤掉。
- **证据**：`/tmp/fbh-evidence/19-tree-filter-field.png`；round5a2 输出 `filterField:{"q":"order_setl_sys","nodes":0,"hint":"没有匹配的库表"}`。按表名过滤正常（`sjyy_dim_sho` → 命中 sjyy / analyse_tmp 等）。
- **定位**：`plugin/src/client/tree.js` `SchemaTree`（`schemas = (...).filter(...)` 与 `tbls.list.filter` 两处 `match`）。

### 6. 收藏根节点右键菜单含「删除」/「重命名」，存在误删全部收藏风险

- **现象**：收藏树根节点「我的收藏」右键菜单为 `["新建子目录","重命名","删除","刷新"]`。点「删除」会把 `{id:0,name:'我的收藏',nodeType:2}` 交给 `olap.collect.delete`（`/user/collect/deleteNode/0`）。代码注释明确写「根节点右键可新建子目录/刷新（不提供重命名/删除）」，实现与注释不符。
- **复现步骤**：左栏切「收藏」→ 右键「我的收藏」→ 菜单含「重命名」「删除」（截图 `15-collect-root-menu.png`）。**未点击执行**，避免对生产收藏数据造成不可逆影响。
- **期望**：根节点只提供「新建子目录/刷新」；或后端明确拒绝 id=0 并给出错误提示。
- **实际**：菜单项存在；`CollectMenu` 对所有 `nodeType===2` 节点无差别 push 重命名/删除。
- **证据**：`/tmp/fbh-evidence/15-collect-root-menu.png`；round5a 输出 `collectRootMenu:["新建子目录","重命名","删除","刷新"]`。
- **定位**：`plugin/src/client/tree.js` `CollectTree` rootRow（node id=0）+ `CollectMenu`（无根节点分支）；`plugin/src/client/resources.js` `collectDelete`。

### 7. 窄屏下树抽屉与助手浮层可同时打开（浮层互斥缺失）

- **现象**：宽度 <1120（面板 <1120，实测窗口 800 / 1024）时助手为浮层、<880 时树为抽屉；此时树抽屉与助手浮层可同时存在，助手 scrim 罩在树抽屉之上，树可见但不可操作，也没有点击关闭。
- **复现步骤**：窗口 800 宽 → 打开工作台（树开、助手关）→ 顶栏打开助手；DOM：`.yh-olap-left` 与 `.yh-olap-chat`、`.yh-olap-chat-scrim` 同时存在（`bothOpen:{tree:true,chat:true,scrim:true}`）。
- **期望**：compact 下两者互斥（开助手自动收树 / 开树自动收助手），或抽屉提供 scrim/点击外部关闭。
- **实际**：基线 dist 无互斥逻辑；1024×900 下同样两者并存。
- **证据**：`/tmp/fbh-evidence/33-narrow-800-chat-open.png`、`/tmp/fbh-evidence/38-narrow-two-overlays.png`、`/tmp/fbh-evidence/39-width-1024.png`；round6c 输出 `narrowOverlays.bothOpen`。
- **定位**：`plugin/src/client/workbench.js`（`narrow/compact` 与 `toggleChat/chatOpen`）、`plugin/src/client/workspace.js` LeftArea。
- **源码状态**：**当前源码已加互斥**（`workbench.js` 打开助手时 `if (!chatOpen && compact) { st.leftCollapsed = true }`）。dist 未重建。

## P3（轻微/边缘）

### 8. 展开库/表/字段时无加载态、加载失败静默

- **现象**：点开库/表时没有 loading 占位（立即显示为已展开但空）；`olap.tables`/`olap.columns` 请求失败时无任何 toast/错误行/重试入口，用户看到「展开后什么都没有」，只能再点一次收起/展开碰运气重试。
- **复现步骤**：拦截 `olap.tables` 返回 `{ok:false,error:'mock network fail'}`，点击未展开的库 `online_cp`；观察 3s：无 toast、无 hint、`toasts=[]`、`hints=[]`，节点已展开但无表行。
- **期望**：展开时显示「正在加载…」；失败显示「加载失败 + 重试」。
- **实际**：`loadTables`/`loadColumns` 失败直接 `return`（静默）；`SchemaTree` 只有数据源级 loading/error 提示，没有库/表级。
- **证据**：round5a2 输出 `loadFail:{toasts:[],hints:[],caret:"▾"}`；当前源码 `components/schema` 仍无表级 loading/error 分支。
- **定位**：`plugin/src/client/resources.js` `loadTables`/`loadColumns`；`plugin/src/client/tree.js` `SchemaTree`。

### 9. `Mod-/` 注释切换往返不保真

- **现象**：对多行执行 `Ctrl/Cmd+/` 注释后再执行一次取消注释，每行残留 1 个前导空格（`select a` → `-- select a` → ` select a`），多次往返会不断累积空格/破坏缩进。
- **复现步骤**：编辑器全选 `select a\nfrom t\nwhere x = 1` → `Ctrl/Cmd+/` → 再 `Ctrl/Cmd+/`；读 `getState().tabs[active].sql` 得到 `" select a\n from t\n where x = 1"`（与原文不等）。
- **期望**：二次切换完全还原原文（注释时插入 `-- `，取消时同时去掉 `-- ` 的尾随空格）。
- **实际**：取消注释只删 `--` 两个字符（`plugin/src/client/editor.js` `commentKey`）。
- **证据**：round4b 输出 `commentAll` / `uncommentAll`、`commentRoundTripLossless:false`。

### 10. 空 SQL 执行无可见原因

- **现象**：清空编辑器后点「执行」，底部状态变「失败」，但底部标签仍停在「结果」（看不到写好的 `无 SQL` 日志），也没有 toast；用户只看到空结果 + 失败。
- **复现步骤**：清空编辑器（真正清空）→ 点「执行」；DOM：`.yh-olap-bot-status`=「失败」、`.yh-olap-btab.on`=「结果」、`.yh-olap-log` 为空（未切换）。
- **期望**：切到日志视图显示「无 SQL」或 toast 提示。
- **实际**：`run.js doRun` 空 SQL 分支只写 `tab.log`/`tab.finish`，未设置 `bottomTab='log'`，也无 `showToast`。
- **证据**：round4b 输出 `emptyRun:{"status":"失败","log":"","onTab":"结果","payloads":0}`。
- **定位**：`plugin/src/client/run.js` `doRun` 空 SQL 分支。

### 11. 「加载更多」页号计算导致重复行

- **现象**：`pageNo = Math.floor(rows.length / 200) + 1`，当结果行数不是 200 整数倍时（例如助手 `set_result` 注入 5 行、total=1000，或后端返回非整页），点「加载更多」请求 `pageNo=1`，把第一页重新追加，出现重复行，hint 的「已加载 N 行」也被污染。
- **复现步骤**：`applyAction({kind:'set_result', result:{list:5 行, total:1000, ...}})` → 点「加载更多」；抓包 `pageNo=1`，表格从 5 行变 205 行（含重复）。
- **期望**：按「已加载行数 / 本次实际 pageSize」或服务端偏移翻页；重复拉取时去重。
- **实际**：正常 200 行 + total 1000 场景 `pageNo=2` 正确（一次抓包验证通过），非整页场景重复。
- **证据**：`/tmp/fbh-evidence/22-load-more.png`；round5b 输出 `loadMore5.reqs:[{"pageNo":1}]`、`rows:205`。
- **定位**：`plugin/src/client/results.js` `ResultView.loadMore`。

### 12. `Ctrl/Cmd+Enter` 仅编辑器聚焦时生效

- **现象**：焦点在库表过滤框/结果区/顶栏时按 `Ctrl/Cmd+Enter` 不执行、无提示；只有编辑器聚焦时由 CodeMirror keymap 触发。
- **复现步骤**：焦点放到 `.yh-olap-tree-search-inp`，按 `Ctrl/Cmd+Enter`；`olap.submit` 请求数不变（before=4, after=4）；工具栏「执行」按钮仍可用。
- **期望**：执行快捷键全局可用（至少切换到编辑器/提示先聚焦编辑器），与「执行（⌘/Ctrl+Enter）」文案一致。
- **实际**：无全局 keydown 绑定。
- **证据**：round4 输出 `globalShortcutOutsideEditor:{before:4,after:4}`。
- **定位**：`plugin/src/client/editor.js` `buildExtensions` 的 `runKey`（仅 CM keymap）；`plugin/src/client/workbench.js` 仅绑定了 Escape。

### 13. 助手错误提示条在切面板返回后消失

- **现象**：「切会话 → 点 OLAP 工作台」返回后，对话里的错误消息仍在，但顶部错误 alert 条（`.yh-olap-chat-alert`）消失（错误状态未随历史恢复）；模型 chip 的 is-down 状态保留。
- **复现步骤**：真实调用模型（余额不足）得到错误 → 新建会话 → 点「OLAP 工作台」返回；`chat.msgs=2`（含错误消息），`chat.alert=[]`。
- **期望**：错误状态与历史一致（要么都清掉，要么都保留并可重试）。
- **实际**：`chat-controller` 的 `error` state 在 remount 后为空；错误只留在消息文本里。
- **证据**：round10b 输出 `back.chat`。
- **定位**：`plugin/src/client/chat-controller.js` `bootstrap`/`error` state。

---

## 已验证通过（不重复报）

以下项在基线上实测通过，无需再报：

- 标签：新建多个/切换/双击重命名（Enter、blur 提交、Esc 取消、空名保持原名）/右键菜单三项（引用到助手/重命名/删除标签）/删除标签/删到只剩一个/删除后刷新不复活/超长名 180px 省略号。
- 持久化：SQL 输入 ≥1s 后刷新恢复；新标签内容独立；重命名后刷新保持；切会话再回来标签/SQL/对话保留；重复点击入口不重复挂载（`[data-yh-olap-root]`、`.cm-editor` 各 1）；关页面另开新页状态一致；工作区文件 `default/{sql,params}` 与 `__name` 正确；旧目录迁移：取 mtime 最新一份、写 `migration.json`、旧文件保留、default 非空时重启不重复迁移（会话目录与文件实测）。
- 编辑器：`Ctrl/Cmd+Enter` 无选区跑全量、有选区只跑选区（快捷键路径）；格式化（快捷键/工具栏输出一致、可撤销）；查找面板中文化两行布局、Esc 关闭；Tab/Shift-Tab 策略；补全（`nd`→`ndv` 函数、类型列、Tab 接受）；外部 `set_sql`（整条/按行替换/newTab）写入、撤销/重做、光标越界收缩正常；切标签保留选区。
- 树：展开库/表/字段；按库名/表名过滤；右键复制库名/表名/字段名（剪贴板内容与 toast 正确）；收藏树结构/右键菜单/重命名弹窗；树收起再展开保留展开状态；宽度拖拽 clamp 180、双击复位 240。
- 结果区：空态；结果表渲染（列/行号/NULL 灰显）；右键复制单元格/整行 + 点击外部关闭；正常 200 行翻页（pageNo=2、追加 400 行）；日志 tab 错误行标红；历史 tab 加载/插入到编辑器；下载 tab 列表/详情弹窗（1000px 宽、可滚动、× 与 mask 关闭）；底部 4 tab 切换。
- 助手：开合（宽屏收起出现顶栏入口）；无模型分支（stub `chat.bootstrap` 返回 `model:null`）：chip「未配置模型」、输入框禁用且 placeholder「配置模型后可用」、建议按钮全禁用、提示条「还没有可用模型」，SQL 区不受影响；真实调用失败（Insufficient Balance）→ 错误提示 + 可重试；慢流停止 →「已中断」+ 光标消失 + `/chat/stop` 1 次 + 后续文本冻结；清空确认（取消/清空）与 `chat.json` 清空；刷新后对话历史恢复；tab 右键「引用到助手」→ 引用 chip/上下文标签/输入框聚焦；窄屏引用自动打开助手 + scrim（树关闭状态）。
- 布局/状态：1920/1024/800 三档无页面横纵滚动（`scrollHeight==innerHeight`）；1024/800 出现 `is-narrow`/`is-compact`、工具栏 label 收起、`primary` 保持文字；树宽度/编辑器比例/树折叠/助手开合偏好落 `localStorage dsh-yh-olap-ui` 且刷新保持；全程 `window.onerror`/`unhandledrejection`/`console.error` 无产品报错（唯一 console.warn 为测试环境 `/tmp` 软链导致的 session 创建失败，修正 workspace 路径后消失，非产品问题）。

## 未覆盖 / 受环境限制

- 助手**成功路径**（模型返回文本、`write_sql` action + ack、工具行渲染）：当前 credentials 余额不足（`Insufficient Balance`），真实成功链路未跑通；`set_sql`/`set_result` 动作路径已用 `window.__YH_OLAP_DEBUG__` 验证。
- 「无模型」真实实例：DSH base 默认模型选择无法仅靠不复制 `settings.yaml/.credentials.yaml` 清空，改用 stub `chat.bootstrap` 验证 UI 分支；Host 端 `NO_MODEL` SSE 路径未端到端跑通。
- 收藏根节点「删除」的实际后端后果：为避免误删生产收藏未执行，仅按代码路径与菜单断言报告。
- 迁移的极端二次触发（default 被清空后重启）未测；正常「default 非空则不重迁」已验证。

## 修复优先级建议

1. 重建 `dist/client.js` 并重跑本清单（第 3、7 条源码已修，dist 未生效；发布前必须 `npm run build` 并核对 `git diff -- dist/client.js`）。
2. P1-1 标签溢出：`+` 独立于滚动容器 + 新建/切换后 `scrollIntoView({inline:'nearest'})` + 恢复可见滚动条/溢出渐隐。
3. P2-2 unload flush、P2-4 工具栏执行选区、P2-6 收藏根菜单、P2-5 字段过滤。
4. P3 批量修：树加载态、`Mod-/` 保真、空 SQL 反馈、加载更多页号、全局执行快捷键。
