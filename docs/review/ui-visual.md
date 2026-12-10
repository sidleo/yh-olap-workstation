# OLAP 工作台 2.0 视觉设计审查（Apple 风格 / 主题 / 响应式）

- 审查对象：`dsh-yh-olap-workstation` 2.0 工作台（`plugin/src/client/**` + `styles.css`）。
- 审查基准：`apple-design` skill（响应/直接操作/可中断性、材质层级、字体光学尺寸与 tracking/leading、reduced-motion/transparency、克制与一致性）。
- 审查方式：
  1. 静态阅读 `AGENTS.md`、`README.md`、`styles.css`、`workbench.js`、`workspace.js`、`chat.js`，以及关联的 `results.js` / `tree.js` / `modals.js` / `editor.js`；
  2. **隔离实例实测**（`DSH_HOME=/tmp/yh-olap-review-home`、`YH_OLAP_WORKSPACE_ROOT=/tmp/yh-olap-review-ws`、`--profile review-ui --port 5301`），ego-browser 打开真实页面，用 `Emulation.setDeviceMetricsOverride` 切 1728/1440/1024/800 宽度、用 `Emulation.setEmulatedMedia` 切 light/dark（另测 reduced-motion / reduced-transparency / prefers-contrast: more），用 `page.evaluate` 读 `getComputedStyle` / `getBoundingClientRect` 取证，用 `window.__YH_OLAP_DEBUG__.applyAction({kind:'set_sql'|'set_result'})` 注入长 SQL 与假结果（不依赖真实模型、不执行真实查询）；
  3. 全程**未改源码、未重建 dist、未提交 git**，未驱动真实用户实例、未写 `~/.yh-olap/workspace`；实例与 `/tmp` 临时 home/ws 在报告完成后已清理，截图保留在 `/tmp/ui-review/`。
- **审查快照与时效说明**：页面实际加载的是隔离实例读到的 `plugin/dist/client.js`（构建时间 2026-11-10 18:10 前后，即 2.0 重构构建）。审查过程中工作区源码被并行修改（`styles.css` / `workbench.js` / `workspace.js` 等在 18:24–18:28 持续有改动），因此：
  - 本报告所有“现象/数值/截图”以**截图当时的运行态**为准；
  - 已在当前工作区源码里看到修复迹象的两条，在正文单独标注（P2-5 浮层互斥、P2-7 标签关闭键 `:focus-visible` 显示），需在新 build 上复验；
  - 其余条目的 CSS/组件写法在写报告时仍未变（已逐条核对当前 `styles.css`）。
- 说明：隔离实例加载了本机 DSH 凭据副本，因此数据源/库表清单与树展开读取的是真实 OLAP 的**只读元数据**；未执行任何 SQL。

## 结论先行

- **整体骨架与响应式策略是稳的**：4 个宽度下都没有页面级溢出（`document.scrollWidth == innerWidth`、`scrollHeight == innerHeight`），断点行为符合契约（1728 树展开 + 助手 dock；1440 树收起 + 助手 dock；<1120 助手浮层；<880 树抽屉 + 工具栏图标化），底部标签 40px/文字下锚/20×3 指示条等硬性视觉契约都达标；深色主界面完成度明显高于浅色。
- **1 个 P0**：所有 `createPortal(..., document.body)` 的弹窗/右键菜单落在 `.yh-olap-panel` 之外，拿不到面板根作用域定义的 `--yh-*` 设计变量 → 弹窗、参数框、右键菜单、确认框**全部透明无面**，输入框无边框无底色，按钮退化为纯文字；深色下尤其明显。这是全站弹层级的视觉事故，且 `:focus-visible` 规则同样因作用域失效，弹层里键盘焦点完全不可见。
- **3 个 P1**：① 浅色主题材质/层级整体塌陷（`bg`/`layer-1/2/3`/`card` 全为 `#fff`，玻璃 74%/72%/66% 白叠白无效果、0.5px/4% 分隔线近乎不可见，整屏“一张白纸”）；② 浅色下次级/三级文字被用作状态与数据语义，实测对比度 3.71:1 / 2.13:1（warn 状态 2.15:1），NULL、行号、结果状态、助手提示在浅色下难读；③ portal 弹层内键盘焦点完全不可见。
- 其余 P2/P3 集中在：深色弹层底色过亮（`--yh-overlay` = `#61666b`）、浅色 hover 无反馈（`layer2 == layer3 == #fff`）、字号/圆角/栏高碎片化、`:focus-visible` 改写控件圆角、标签关闭键仅 hover 可见（部分已修）、双浮层叠放（已修待复验）、编辑器行高/折行、空/加载态单薄等。
- 一句话：**结构像苹果，浅色材质与弹层作用域先把“苹果感”打掉了。**

## 分级定义

| 级别 | 含义 |
| --- | --- |
| P0 | 视觉/可用性阻断：弹层无面、输入不可辨、语义不可读，核心流程任何主题下都会撞到 |
| P1 | 大面积或核心链路的明显视觉缺陷，应在 2.0 稳定版前修 |
| P2 | 明显不协调、状态不清、无障碍缺失，上线前后尽快修 |
| P3 | 打磨、一致性、边界与无伤大雅的体验问题 |

## 分级总览

| 编号 | 级别 | 问题 | 主题 |
| --- | --- | --- | --- |
| P0-1 | P0 | body portal 弹窗/菜单丢失 `--yh-*` 变量：透明无面、无边框/阴影/圆角，输入框不可辨 | 弹层 / 两主题 |
| P1-1 | P1 | 浅色主题材质层级塌陷：所有 surface token = `#fff`，玻璃/分隔失效 | 材质 / 浅色 |
| P1-2 | P1 | 浅色次级文字对比度不足（3.71 / 2.13 / warn 2.15），用于状态、NULL、行号、提示 | 对比度 / 浅色 |
| P1-3 | P1 | portal 弹层内键盘焦点完全不可见（`:focus-visible` 规则作用域失效） | 无障碍 / 弹层 |
| P2-1 | P2 | 深色弹层底色过亮（`#61666b`）+ 白色 ring 阴影，材质与深色主界面不协调 | 材质 / 深色 |
| P2-2 | P2 | 浅色主题按钮/菜单项 hover 无视觉反馈（`layer3` 与 `layer2` 同为白） | 状态反馈 / 浅色 |
| P2-3 | P2 | 字号层级碎片化（14 档、含 10/10.5/11px 信息文本），面板比宿主小一档 | 字体层级 |
| P2-4 | P2 | 栏高 54/46/44/40、13 种圆角、输入框 8/9/10 混用，缺 4px 栅格节奏 | 间距/圆角 |
| P2-5 | P2 | 窄屏“树抽屉 + 助手浮层”可同时打开，树被遮罩压暗且不可点（旧构建；工作区已见互斥修复，待复验） | 窄屏浮层 |
| P2-6 | P2 | `:focus-visible` 里 `border-radius:4px` 会改变聚焦控件形状（9→4、圆形→方形） | 焦点 / 一致性 |
| P2-7 | P2 | 标签关闭 × 仅 `tab:hover` 显示，键盘聚焦不可见、无 hover 的触屏无法关闭（工作区已补 `:focus-visible`，待复验） | 无障碍 |
| P2-8 | P2 | 运行中状态色 warn 2.15:1（浅色）、错误红 4.50:1 临界，状态语义色偏弱 | 状态色 / 浅色 |
| P3-1 | P3 | 编辑器 leading 1.62 且自动换行，长 SQL 折行松散、行号与折行不等高 | 编辑器 |
| P3-2 | P3 | 空态/0 行/加载态单薄：字符图标、0 行只有表头无提示、无 skeleton | 空/加载态 |
| P3-3 | P3 | 顶栏窗口拖拽区 / macOS 窗口控件：机制在但未桌面实测；chat head 不可拖，两处不一致 | 顶栏 / 桌面 |
| P3-4 | P3 | 切换助手/树会瞬时改变主区宽度，无过渡；动效克制但缺连续性 | 动效 |
| P3-5 | P3 | 顶部 SQL 标签（整块卡片）与底部结果标签（小指示条）两套选中语言 | 一致性 |
| P3-6 | P3 | 浅色语法高亮注释色 3.65:1，低于 AA | 编辑器 / 对比度 |
| P3-7 | P3 | 长表名/长列名截断无省略号（树横向滚动）；标签条隐藏滚动条 | 溢出/细节 |
| P3-8 | P3 | 弹窗遮罩全窗口（含宿主侧栏）变暗模糊，视觉范围超出所属面板 | 弹层范围 |
| P3-9 | P3 | 助手 dock 固定 368px 不可调；1440 下 SQL 区仅 792px | 布局 |

---

## P0

### P0-1 body portal 弹窗/菜单丢失设计变量 → 透明无面、输入不可辨

**现象**

- 所有通过 `createPortal(..., document.body)` 渲染的弹层都“没有面”：`SQL 参数`、`Session 参数`、`账号管理`、`保存到收藏`、`下载工单详情`、通用确认框、`标签右键菜单`、`收藏/库表右键菜单`，背景透明、无边框、无圆角、无阴影；输入框只剩 placeholder 文字（无边框、无底色），按钮退化为纯文字（无底色/无描边/无主次区分）。
- 两个主题都中招；深色下最直观：半透明黑色遮罩 + 模糊背景之上，弹窗只剩漂浮的白字。浅色下则是灰色遮罩上漂浮的深色文字，用户看不出“这是一个弹窗”、也看不出“哪里能输入”。
- 反证：**面板内**的同类控件完全正常——`更多` 菜单（`/tmp/ui-review/05-light-1728-more-menu.png`）、账号下拉（`29-dark-1728-acc-menu.png`）、toast（`19-light-1728-toast.png`）都有完整材质。

**位置**

- `plugin/src/client/styles.css:6`：`.yh-olap-panel{ --yh-brand:…; --yh-overlay:…; --yh-ink:…; … }` —— 全部 `--yh-*` 设计变量只定义在面板根节点；
- `plugin/src/client/workspace.js:66`（`TabMenu` 直接 `createPortal(..., document.body)`）与 `workspace.js:433`（`portal()` 统一挂到 `document.body`，供 `modals.js` / `results.js` / `tree.js` 的弹窗与菜单使用）；
- 受影响选择器：`.yh-olap-mask / .yh-olap-modal / .yh-olap-smodal / .yh-olap-dlmodal / .yh-olap-coladd / .yh-olap-accmodal / .yh-olap-tmenu / .yh-olap-cmenu`，以及 `.yh-olap-modal` 内的 `h4 / input / select / textarea / .row button`。
- 证据截图：`/tmp/ui-review/13-light-1728-param-modal.png`（浅色 SQL 参数弹窗）、`/tmp/ui-review/21-dark-1728-param-modal.png`（深色同一弹窗）、`/tmp/ui-review/12b-light-1728-tabmenu.png`（浅色标签右键菜单）、`/tmp/ui-review/22-dark-1728-tabmenu.png`（深色标签右键菜单，白字直接叠在编辑器上）、`/tmp/ui-review/17-light-1728-collect-modal.png`（保存到收藏弹窗，目录列表/输入框全部不可见）。

**DOM 实测证据**

| 对象 | 实测值 |
| --- | --- |
| `getComputedStyle(document.body).getPropertyValue('--yh-overlay')` | `''`（空） |
| `getComputedStyle(panel).getPropertyValue('--yh-overlay')` | `#e9ecf2`（light）/ `#61666b`（dark） |
| `.yh-olap-tmenu` 的 `parentElement` | `BODY` |
| `.yh-olap-tmenu` | `background-color: rgba(0,0,0,0)`、`border-width: 0px`、`border-radius: 0px`、`box-shadow: none` |
| `.yh-olap-modal` | `background-color: rgba(0,0,0,0)`、`border-width: 0px`、`border-radius: 0px`、`box-shadow: none` |
| `.yh-olap-modal input` | `background: transparent`、`border-width: 0px`（placeholder 可见） |
| `.yh-olap-modal .row button` | `background: transparent`、`border-width: 0px`（“确定/取消”成为纯文字） |

（原因：`background: var(--yh-overlay)` 等声明在计算值时变量未定义 → 整条声明失效、回落初始值；`border: .5px solid var(--yh-line-strong)` 因含未定义变量整条 `border` 失效 → 宽度也变 0。）

**影响**

- 核心流程全部经过弹层：设置 `${}` 参数、Session 参数、保存收藏、下载工单、删除确认、标签右键“引用/重命名/删除”——用户看不到弹窗边界与输入框，只能凭文字猜测可交互区域；深色下白字浮层还可能与编辑器文字重叠（见 22 号截图），可读性显著下降。
- 这是“设计系统事故”而非单页样式：面板内一切正常、弹层内一切失效，会让用户觉得界面“坏了/没加载完”，直接侵蚀对 2.0 视觉重构的信任。

**修复建议（组件 + CSS，两层）**

1. 增加弹层专用的 token 宿主，并把 `:focus-visible` / `color-scheme` 规则一起扩过去：

```css
/* styles.css —— token 块选择器从单一面板根扩到 portal 包装层 */
.yh-olap-panel,
.yh-olap-portal { --yh-brand: …; /* 原 token 块原样保留 */ }

/* wrapper 不产生盒子，避免影响 body 布局；子节点的 fixed 遮罩不受影响 */
.yh-olap-portal { display: contents; }

body[data-ds-dark-theme] :is(.yh-olap-panel, .yh-olap-portal) { color-scheme: dark; }

.yh-olap-panel :focus-visible,
.yh-olap-portal :focus-visible { outline: 2px solid var(--yh-brand); outline-offset: 2px; }
```

2. 所有 portal 调用统一包一层持有 token 的 wrapper（`display:contents` 下 CSS 变量仍会按 DOM 继承到子节点）：

```js
// workspace.js
const PortalHost = function (comp) {
  return comp ? createPortal(h('div', { className: 'yh-olap-portal' }, comp), document.body) : null
}
// TabMenu 与 Workspace 里的 portal() 都改用它
```

> 备选（更省事但会全局泄漏变量）：把 token 块改为 `:root, .yh-olap-panel`；`--yh-*` 有前缀、风险可控，但不如 wrapper 干净。

3. 回归断言（建议加进 `test/verify.sh` 的浏览器段，现有断言只量了 dlmodal 的宽高布局，才漏掉本问题）：

```js
const cs = getComputedStyle(document.querySelector('.yh-olap-modal'))
assert(cs.backgroundColor !== 'rgba(0, 0, 0, 0)')
assert(parseFloat(cs.borderTopWidth) > 0)
assert(parseFloat(cs.borderTopLeftRadius) > 0)
const inp = document.querySelector('.yh-olap-modal input')
assert(parseFloat(getComputedStyle(inp).borderTopWidth) > 0)
```

---

## P1

### P1-1 浅色主题材质层级整体塌陷：所有 surface token = `#fff`，玻璃/分隔失效

**现象**

- 浅色下：背景、顶栏、标签条、左树、编辑器、结果区、右侧助手 dock **全部是同一个白色平面**；分隔只剩 0.5px 的 4% 黑线（`--yh-line: #0000000a`），`border-strong` 也只有 10%；顶栏/左栏/助手的半透明玻璃（74%/72%/66%）是“白色叠白色”，既看不到 tint 也看不到 blur 层次；整屏像一张白纸（见 `01/02/07/30/36` 系列截图）。
- 这与深色主题形成割裂：深色下 `#151517 → #232324 → #2c2c2e` 三层清楚、玻璃有可感知的提亮，dock/树/结果头都能分出层次（见 `20/24/28` 截图）。
- 额外一层原因：顶栏与 dock 是 flex 流内的固定条，内容并不会从它们下方滚过，`backdrop-filter` 在正常布局里没有可模糊的对象；浅色下这项“材质”只剩声明上的意义（窄屏助手浮层真正压在内容上时，blur 才可见——`33/42` 截图）。

**位置**

- `plugin/src/client/styles.css:6-55`（token）、`:74-79`（`.yh-olap-topbar` 玻璃 + 4% 分隔）、`:95`（`.yh-olap-tabsbar` 55% layer1）、`:134`（`.yh-olap-left` 72% layer1）、`:291`（`.yh-olap-chat` 66% layer2）、`:362`（`.yh-olap-fbtn`/`.yh-olap-fsel` 的 `layer2` 底）。
- 宿主 token 实测（light）：`--dsw-alias-bg-base/layer-1/layer-2/layer-3` 全部 `#fff`，`--dsw-alias-bg-overlay: #e9ecf2`，`--dsw-alias-border-l1: #0000000a`、`l2: #0000001a`。即“层”的语义在浅色下本身不成立，插件不能再指望 `layer-*` 提供层次。
- 证据截图：`/tmp/ui-review/01-light-1728-initial.png`、`/tmp/ui-review/02-light-1728-result-longsql.png`、`/tmp/ui-review/30-light-1440-default.png`、`/tmp/ui-review/36-light-800-default.png`；对照 `/tmp/ui-review/20-dark-1728-result.png`。

**影响**

- 用户无法通过底色判断“这是树 / 这是编辑器 / 这是结果 / 这是助手”，只能靠极细的分隔线和位置记忆；长时间使用（用户每天约 2 小时）分区识别成本高、易疲劳。
- 与 Apple 材质语义（结构层/交互层由不同重量的材质区分）和 2.0 宣称的“玻璃材质、Apple 风格重构”不一致；浅色用户看到的是“没上色的线框”。

**修复建议**

1. 在面板根补一层**自适应表面 token**（不依赖宿主 layer）：

```css
.yh-olap-panel{
  --yh-surface-sunken: color-mix(in srgb, var(--yh-ink) 3%, var(--yh-bg));   /* 左树 / 结果表头 */
  --yh-surface-raised: color-mix(in srgb, var(--yh-ink) 1.5%, var(--yh-bg)); /* 顶栏 / dock */
  --yh-hairline: color-mix(in srgb, var(--yh-ink) 8%, transparent);          /* 替代 4% 分隔 */
  --yh-glass: color-mix(in srgb, var(--yh-surface-raised) 86%, transparent);
}
```
   - `.yh-olap-left`、`.yh-olap-reswrap > .yh-olap-hint`、`.yh-olap-table thead th` 用 `--yh-surface-sunken`；
   - `.yh-olap-topbar`、`.yh-olap-chat` 用 `--yh-surface-raised`（深色下等价于现有 `layer2` 混色，浅色下得到 1.5% 墨色，肉眼可分）；
   - 顶栏/左右分隔线从 `--yh-line` 改为 `--yh-hairline`（浅色下 8% ≈ `#e8e8e8`）。
2. 若想保留真实玻璃：让顶栏/助手 dock 变成 `position: sticky/absolute` 覆盖层，使编辑器内容从其下方滚过，`blur` 才有对象（改动面大，可延后；至少不再“声明了材质却无效果”）。
3. 浅色下把“选中态”的层次也拉开：当前 tab 选中只是白卡片 + 极浅阴影，与其他白面几乎同色；建议选中 tab 用 `--yh-surface-sunken` 之外的 `color-mix(var(--yh-ink) 2%, var(--yh-bg))` 或把选中卡片抬升为带更强阴影的浮层。

### P1-2 浅色次级/三级文字对比度不足（3.71:1 / 2.13:1，warn 2.15:1）

**现象**

- 浅色下面板把 `label-tertiary`（`#81858c`）与 `label-caption`（`#adb2b8`）用在了**信息性文本**上：结果状态“结果 2387 行 / 失败”、结果区提示“共 2387 行（已加载 30 行）”、底部未选中标签、助手 intro 说明、助手 hint“Enter 发送”、上下文行、只读 chip、表格行号、NULL 占位、空态说明等；在纯白底上实测只有 **3.71:1** 或 **2.13:1**，均低于 WCAG AA 正常文本要求 4.5:1（这些字号最大 12.5px，不适用大字号 3:1 例外）。
- “执行中…”的运行态用 `state-warn #f59e0b` 叠白底，实测 **2.15:1**，比一般灰字还难读；错误红 `#ec1313` 4.50:1 恰好卡在临界。
- 深色主题对应位置多数在 4.9–8.5:1（可接受），于是出现“深色能读、浅色费劲”的明暗体验不一致。

**位置（均 `plugin/src/client/styles.css`，浅色 token）**

| 选择器 | 颜色（token） | 字号 | 实测对比度（对实际底色） |
| --- | --- | --- | --- |
| `.yh-olap-null`（NULL 占位） | `--yh-ink4` `#adb2b8` | 11px italic | **2.13:1** |
| `.yh-olap-th-idx` / `.yh-olap-td-idx`（行号） | `--yh-ink4` | 11px | **2.13:1** |
| `.yh-olap-empty p`（空态说明） | `--yh-ink4` | 11.5px | **2.13:1** |
| `.yh-olap-chat-hint`（Enter 发送提示） | `--yh-ink4` | 10.5px | **2.13:1** |
| `.yh-olap-chat-context-meta`（`#1 Tab1 · impala`） | `--yh-ink4` | 10.5px | **2.13:1** |
| `.yh-olap-chat-readonly`（“只读”） | `--yh-ink4` | 10px | **2.13:1** |
| `.yh-olap-bot-status`（结果/失败状态） | `--yh-ink3` `#81858c` | 11px | **3.71:1** |
| `.yh-olap-reswrap > .yh-olap-hint`（结果条数提示） | `--yh-ink3` | 12px | **3.71:1** |
| `.yh-olap-brand-text small`（顶栏副标题 impala） | `--yh-ink3` | 11px | **3.71:1** |
| `.yh-olap-btab:not(.on)`（未选中结果标签） | `--yh-ink3` | 12.5px | **3.71:1** |
| `.yh-olap-chat-model`（模型 chip） | `--yh-ink3` | 10.5px | **3.71:1** |
| `.yh-olap-chat-intro p`（助手说明） | `--yh-ink3` | 12.5px | **3.71:1** |
| `.yh-olap-bot-status.is-run`（执行中…） | `--yh-warn` `#f59e0b` | 11px | **2.15:1** |

- 证据截图：`/tmp/ui-review/01-light-1728-initial.png`（状态行/副标题/空态）、`/tmp/ui-review/03-light-1728-error-log.png`（失败状态）、`/tmp/ui-review/07-light-1728-result-30rows.png`（结果条数 + 行号 + NULL）、`/tmp/ui-review/15-light-1728-empty-result.png`（0 行提示）、`/tmp/ui-review/10-light-1728-chat-quote.png`（hint/上下文行）。

**影响**

- 状态、行号、NULL、条数、模型名这些**语义信息**在浅色下“看得见但读不清”，尤其 2.13:1 的 10–11px 文本；对长时间盯表的人，行号/NULL 难扫读会直接降低取数核对效率。
- 违反项目自身“深色不得出现浅灰不可读”的精神（浅色同样成立），也是无障碍（低视力/低质量屏）硬伤。

**修复建议**

按“装饰 vs 信息”重排 token 用法，不要全局抬高 `label-caption`（它是宿主 token，留给真正装饰/占位）：

```css
/* 信息文本最低 ink3，状态/数据语义用 ink2；caption 只留给 placeholder/纯装饰 */
.yh-olap-bot-status{ color: var(--yh-ink2); }                 /* 状态行 */
.yh-olap-reswrap > .yh-olap-hint{ color: var(--yh-ink2); }    /* 条数提示 */
.yh-olap-null{ color: var(--yh-ink3); }                       /* NULL：至少到 3.71，建议 ink2 */
.yh-olap-td-idx,.yh-olap-th-idx{ color: var(--yh-ink3); }     /* 行号 */
.yh-olap-empty p{ color: var(--yh-ink3); }
.yh-olap-chat-hint,.yh-olap-chat-context-meta,.yh-olap-chat-readonly{ color: var(--yh-ink3); }
.yh-olap-chat-model{ color: var(--yh-ink2); }
.yh-olap-btab:not(.on){ color: var(--yh-ink2); }              /* 未选中标签 */
/* 运行中：不要用低对比的纯橙文字，改“ink2 文本 + warn 小圆点/图标” */
.yh-olap-bot-status.is-run{ color: var(--yh-ink2); }
.yh-olap-bot-status.is-run::before{ content:''; display:inline-block; width:6px; height:6px; margin-right:6px; border-radius:50%; background: var(--yh-warn); vertical-align:1px; }
```

> 校验口径：浅色 `ink2 #61666b` = 5.80:1、`ink3 #81858c` = 3.71:1、`ink4 #adb2b8` = 2.13:1；`warn #f59e0b` = 2.15:1、`danger #ec1313` = 4.50:1（对白）。建议把“信息性文本 ≥ ink3、关键状态用 ink2、caption 只用于装饰/placeholder”写成注释级规范。

### P1-3 portal 弹层内键盘焦点完全不可见

**现象**

- 弹窗里的输入框/按钮、右键菜单项在键盘 Tab 导航时**没有任何焦点指示**：实测 `.yh-olap-modal input` 在 `:focus-visible` 为 true 时 `outline: none`、`border-color` 也不生效（因为 `.yh-olap-modal input:focus{border-color:var(--yh-brand)}` 里的变量同样未定义，且 `border` 宽度已被前面 P0-1 置 0）。
- 同一页面里，面板内的控件焦点环是正常的：按钮/标签页获得焦点时 `outline: 2px solid rgb(15,17,21)`、`offset: 2px`（见 `/tmp/ui-review/08-light-1728-focus-ring.png`、`/tmp/ui-review/25-dark-1728-focus.png`）。

**位置**

- `plugin/src/client/styles.css:62-63`：`:focus-visible` 规则被写成 `.yh-olap-panel :focus-visible`，而弹层 portal 在 `body` 下、不是 `.yh-olap-panel` 的后代；`plugin/src/client/workspace.js:66,433` 的 portal 目标。
- 证据截图：`/tmp/ui-review/13-light-1728-param-modal.png`（弹窗内输入框仅 placeholder，无焦点迹象）、`/tmp/ui-review/21-dark-1728-param-modal.png`。

**影响**

- 键盘/无障碍用户无法知道焦点在哪个输入框/按钮上；配合 P0-1 的“输入框无边框”，弹窗几乎不可操作。
- 违反项目自身“焦点环”与 Apple 的“反馈必须可见、连续”原则。

**修复建议**

- 与 P0-1 同一处修复：把焦点规则扩到 portal 宿主——`.yh-olap-panel :focus-visible, .yh-olap-portal :focus-visible`；
- 弹层输入框自身保留 `:focus` 视觉：`border-color: color-mix(in srgb, var(--yh-brand) 55%, var(--yh-line-strong)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--yh-brand) 12%, transparent);`（`--yh-brand` 在浅色是黑色，会呈现克制的中性焦点态，与面板内一致）；
- 建议把“焦点环可见”写进 `verify.sh`：打开 SQL 参数弹窗 → `input.focus()` → 断言 `:focus-visible` 且 `outline`/`box-shadow`/`border` 至少一项非 none。

---

## P2

### P2-1 深色弹层底色过亮（`#61666b`）+ 白色 ring 阴影，材质与深色主界面不协调

**现象**

- 面板内下拉（`更多`、账号菜单）在深色下底色是中途灰 `#61666b`（宿主 `bg-overlay` token），比主界面 `#151517` 和卡片 `#2c2c2e` 亮一大截，像“浅灰板贴在深色界面上”；`--dsh-elevation-prominent` 在深色下是 `0 0 0 .5px rgba(255,255,255,.2)` 的**白色描边光晕**，更强化“浮起的浅色块”观感。
- 证据截图：`/tmp/ui-review/28-dark-1728-more-menu.png`、`/tmp/ui-review/29-dark-1728-acc-menu.png`；DOM：`.yh-olap-mmenu` `background: rgb(97,102,107)`、`border: rgba(255,255,255,.12)`；`--yh-overlay = #61666b`。
- 该问题在 P0-1 修复后会扩散到全部弹窗（弹窗当前也是同样的 `var(--yh-overlay)`），所以建议一起改。

**位置**

- `plugin/src/client/styles.css:19`（`--yh-overlay: var(--dsw-alias-bg-overlay)`）、`:127`（`.yh-olap-mmenu`）、`:208`（`.yh-olap-tmenu/.yh-olap-cmenu`）、`:219`（`.yh-olap-modal`）、`:264`（`.yh-olap-accmenu`）、`:266` 无（accmenu 用 overlay）。

**影响**

- 深色下弹层“比主题更亮”，削弱浮层与背景的层级关系（Apple 深色材质应比背景亮一层，但不应跨到中灰），且白色 ring 与周围暗部冲突，显得廉价。

**修复建议**

```css
/* 弹层表面改用主题内可控的本地 token（浅色保留 #e9ecf2，深色回到 layer2/3） */
.yh-olap-panel, .yh-olap-portal{
  --yh-pop-bg: var(--dsw-alias-bg-layer-2, #fff);
  --yh-pop-shadow: var(--dsw-elevation-prominent);
}
body[data-ds-dark-theme] :is(.yh-olap-panel,.yh-olap-portal){
  --yh-pop-bg: var(--dsw-alias-bg-layer-3, #353638);
  --yh-pop-shadow: 0 12px 32px rgba(0,0,0,.56);   /* 深色靠暗影，不靠白 ring */
}
.yh-olap-mmenu,.yh-olap-tmenu,.yh-olap-cmenu,.yh-olap-accmenu,.yh-olap-modal{
  background: var(--yh-pop-bg); box-shadow: var(--yh-pop-shadow);
  border-color: color-mix(in srgb, var(--yh-ink) 10%, transparent);
}
```

### P2-2 浅色主题按钮/菜单项 hover 无视觉反馈

**现象**

- 浅色下 `更多` 工具栏按钮、结果区“加载更多/刷新”、账号按钮、助手开关、弹窗底部按钮的 hover 规则都是 `background: var(--yh-layer3)`，而实测 light 的 `--yh-layer2 == --yh-layer3 == #fff` → **hover 前后完全无变化**（DOM 实测 `beforeBg == afterBg`）；深色下 `layer3 #353638` 与 `layer2 #2c2c2e` 有差，hover 正常。
- 面板内真正有变化的 hover 只有用 `--yh-hover`（6% 墨色）的一类：SQL 标签、树节点、助手建议、`更多` 菜单项（截图 `05-light-1728-more-menu.png`），说明设计意图本身是“淡墨悬停”，只是按钮组没走这条 token。

**位置**

- `plugin/src/client/styles.css:119`（`.yh-olap-fbtn:hover`）、`:200`（`.yh-olap-mini:hover`）、`:228`（`.yh-olap-modal .row button:hover`）、`:262`（`.yh-olap-accbtn:hover`）、`:363`（`.yh-olap-chat-toggle:hover`）。

**影响**

- 鼠标用户得不到“可点/已悬停”的反馈，密集工具栏容易误点；也与 Apple 的“按下/悬停即时反馈”原则冲突（`:active` 的 `scale(.97)` 还在，但 hover 空档让点击前毫无预期）。

**修复建议**

```css
.yh-olap-fbtn:hover, .yh-olap-mini:hover, .yh-olap-accbtn:hover,
.yh-olap-chat-toggle:hover, .yh-olap-modal .row button:hover{
  background: var(--yh-hover);            /* 6% 墨，浅色/深色都可见 */
}
```

（`--yh-hover` 在浅色是 `#2631480f`、深色是 `#ffffff14`，两套主题都已有保障。）

### P2-3 字号层级碎片化 + 面板比宿主小一档，10–10.5px 信息文本

**现象**

- `styles.css` 共出现 **14 种 `font-size`**：10 / 10.5 / 11 / 11.5 / 12 / 12.5 / 13 / 13.5 / 14 / 15 / 16 / 18 / 24 / 26（其中 16/18/26 是图标字形，其余 11 档都是文字）。核心控件集中在 12–12.5px，信息文本出现 10、10.5、11、11.5 四个相邻半档（如“只读”10px、`chat-hint`/模型 chip/上下文 10.5px、行号/状态 11px）。
- 面板基线 `font-size: 13px`（`styles.css:51`），宿主侧栏导航按钮实测 **14px**（`--dsh-content-font-size: 14px`），面板整体比宿主小一档；在 DSH 侧栏与工作台并排时，文字大小跳变可见。
- tracking/leading：24px 标题 `-0.015em`、14px 标题 `-0.01em`（方向正确）；但 10–11.5px 小字一律 `normal`，且行高从 `line-height:16px` 到 `21px` 混用。
- 证据截图：`/tmp/ui-review/01-light-1728-initial.png`、`/tmp/ui-review/36-light-800-default.png`（顶栏/工具栏/树/助手同级出现 10–14px 六档）。

**位置**

- `plugin/src/client/styles.css:51`（面板 13px 基线）及全文散落的 14 档字号；示例：`:84`（brand 14px）、`:300`（chat-model 10.5px）、`:348`（readonly 10px）、`:345`（context-meta 10.5px）、`:361`（chat-hint 10.5px）、`:152/178`（树 10px 箭头、11px 行号）。

**影响**

- “层级”靠一堆 0.5px 微差硬碰，视觉上不是清晰的三级层次而是“每块都不太一样大”；小字过小，长时间使用与低 DPI 屏上可读性差。
- 与 Apple “用 weight + size + leading 成组建立层级、字号收敛到有限档位”的方法相悖。

**修复建议**

- 收敛为 5 档：**11（caption/装饰）/ 12（辅助）/ 13（正文/控件）/ 14（面板标题，与宿主对齐）/ 24（大标题）**；`13.5`、`12.5`、`11.5`、`10.5`、`10` 合并到最近档，信息文本不低于 11px（“只读”chip 10px → 11px）；
- 面板正文字号可改为 `font-size: var(--dsh-content-font-size, 13px)` 随宿主缩放；行高统一 1.5（13px→20px、14px→21px）；
- 小字（11–12px）加 `letter-spacing: .01em`，大标题保持负 tracking —— 落实 Apple 的“tracking 随字号”而不是全局 normal。

### P2-4 栏高/圆角/控件高度缺 4px 栅格节奏

**现象**

- 栏高：顶栏 **54px**、SQL 标签条 **44px**、工具栏 **46px**、底部结果标签 **40px**、助手头 **54px** —— 54/46 不是 4 的倍数，44 与 46 相邻却没有可见规律。
- 圆角：`border-radius` 共 **13 种**：2 / 5 / 6 / 7 / 8 / 9 / 10 / 12 / 16 / 20 / 24 / 28 / 999；相邻四档 7/8/9/10 同时存在（树节点 7、标签输入 8、按钮/下拉 9、建议按钮 10），输入框 8/9/10 混用。
- 控件高度：32（fbtn/fsel/accbtn/chat-toggle）、30（tab/chat-send）、28（mini/搜索/标签新增）、26（mini 部分）、34（弹窗 input）、40/44/46 混用。
- 证据：DOM 实测上述高度与圆角；截图 `01/30/36`（同屏能看到 3 种按钮圆角与 4 种控件高）。

**位置**

- `plugin/src/client/styles.css` 全文件；典型：`:75`（topbar 54）、`:95`（tabsbar 44）、`:111`（func 46）、`:170`（bot-tabs 40）、`:98`（tab 30/9px）、`:118`（fbtn 32/9px）、`:143`（树搜索 28/8px）、`:147`（node 7px）、`:306`（建议 10px）、`:344`（composer 20px）。

**影响**

- 组件间“差 1–2px”的对齐错误在小尺寸下肉眼可见（按钮圆角不齐、输入框高度不一致），整体像“手调出来的”，与 Apple“每个间距/圆角都可被辩护”的工艺感相悖。

**修复建议**

- 定 4px 栅格：栏高 56 / 48 / 44 / 40，控件高 32 / 28，内距 8/12/16；
- 圆角收敛到 **6 / 8 / 12 / 16 / 24**（小控件 8、按钮 8、卡片 12、弹窗 16、助手浮层 24），删掉 7/9/10 的相邻档；
- 用一张 `--yh-control-h` / `--yh-radius` 变量表驱动，避免逐处硬编码。

### P2-5 窄屏“树抽屉 + 助手浮层”可同时打开，树被遮罩压暗且不可点

**状态**：审查快照（旧构建）复现；当前工作区源码已加入互斥（`workbench.js` 的 `toggleChat` / `onQuote` 在 compact 下会收起左树），**待新构建复验**。

**现象**

- `is-narrow` 下打开助手浮层（400×880、`z-index:50`）会带全屏 scrim（`z-index:49`）；此时再打开树抽屉（300×830、`z-index:40`），树位于 scrim **之下**：视觉上被压暗、点击被遮罩吞掉，用户看到“一个打不开的树”，以为界面坏了（`/tmp/ui-review/34-light-1024-chat-and-tree.png`、`/tmp/ui-review/43-dark-1024-chat-and-tree.png`；单开状态见 `33/35`）。
- scrim 点击只关助手，树保持打开，需要再点 × 或工具栏开关才能退出，状态叠加没有清晰出口。

**位置**

- `plugin/src/client/styles.css:369-373`（`.is-narrow .yh-olap-chat` z 50、`.yh-olap-chat-scrim` z 49、`.is-compact .yh-olap-left` z 40）、`plugin/src/client/workbench.js:196-198`（scrim 渲染）。

**影响**

- 窄屏用户会遇到“两层面板互相遮挡 + 点了没反应”的迷惑状态；苹果的空间一致性要求“开/关沿同一路径、层级关系可预测”，此处层级被遮罩破坏。

**修复建议**

- 保持已做的互斥（打开助手时收起树）；如仍允许并存，则让树抽屉也进入同一浮层体系（z 高于 scrim、带自己的 scrim 与 Esc/点外关闭，参考弹层的层级阶梯），并保证 scrim 点击关闭最上层且一次只关一层。

### P2-6 `:focus-visible` 里 `border-radius:4px` 会改变聚焦控件形状

**现象**

- 全局焦点规则包含 `border-radius: var(--yh-r-xs)`（=4px），于是**任何控件在键盘聚焦时圆角都会被改成 4px**：SQL 标签 9→4、工具栏按钮 9→4、下拉框 9→4、树搜索输入 8→4；按同一规则，圆形发送按钮（`border-radius:50%`）聚焦时会变成 4px 圆角方块。焦点环本应只“描边”，不应该让控件形变。
- 证据：`/tmp/ui-review/08-light-1728-focus-ring.png`（按钮聚焦时轮廓为小圆角方框，与未聚焦的 9px 圆角不一致）；DOM 实测 `tab`：`beforeRadius 9px → focusRadius 4px`、`select 9→4`、`searchInput 8→4`、`primaryButton 9→4`。

**位置**

- `plugin/src/client/styles.css:62-63`：`.yh-olap-panel :focus-visible{outline:2px solid var(--yh-brand);outline-offset:2px;border-radius:var(--yh-r-xs)}`。

**影响**

- 键盘导航时控件外观跳动，视觉不稳定；也把“焦点”与“形状”两个无关信号耦合在一起（outline 本身会跟随元素既有圆角，不需要额外设置）。

**修复建议**

```css
.yh-olap-panel :focus-visible,
.yh-olap-portal :focus-visible{
  outline: 2px solid var(--yh-brand);
  outline-offset: 2px;
  /* 删除 border-radius：outline 自动跟随控件既有圆角 */
}
```

### P2-7 标签关闭 × 仅 hover 显示，键盘/触屏不可达（部分已修）

**状态**：当前工作区 `styles.css` 已加 `.yh-olap-tab-x:focus-visible{opacity:1}`（审查快照中无此规则，截图与 DOM 为旧行为），待新构建复验触屏与完整可达性。

**现象**

- 快照里 `.yh-olap-tab-x{opacity:0}`，仅 `.yh-olap-tab:hover .yh-olap-tab-x` 时显示；键盘 Tab 到关闭按钮时 `opacity` 仍为 0（DOM 实测 before/after 均 `0`），即焦点落在不可见按钮上；没有 hover 的触屏用户也无法关闭标签（只能右键菜单，但右键在触屏上也需要长按）。
- 证据：`/tmp/ui-review/01-light-1728-initial.png`（标签上无 ×）、`/tmp/ui-review/08-light-1728-focus-ring.png`。

**位置**

- `plugin/src/client/styles.css:103-105`、`plugin/src/client/workspace.js:148`（`yh-olap-tab-x` 按钮）；另：关闭按钮是嵌套在 `role="tab"` 的 `div` 内的 `button`，ARIA 结构本身是“tab 里放按钮”，语义不规范。

**影响**

- 键盘用户与触屏用户关闭标签的路径不完整；不可见但可聚焦的元素也会让 Tab 序列出现“空档”。

**修复建议**

- 补 `.yh-olap-tab:focus-within .yh-olap-tab-x{opacity:1}`（配合已加的 `:focus-visible`）；
- 触屏（`@media (hover:none)`）下让 × 常显或至少 40% 常显；
- 长期建议把关闭键移出 `role=tab` 元素（tab 自身保持可聚焦，× 作为独立按钮），或给 tab 增加 `aria-keyshortcuts`/删除快捷方式说明。

### P2-8 状态语义色偏弱：运行中 warn 2.15:1、错误红 4.50:1 临界

**现象**

- 浅色下 `.yh-olap-bot-status.is-run` 用 `--yh-warn #f59e0b` 文字，实测 2.15:1；错误 `.is-err` 用 `--yh-ui-danger #ec1313`，4.50:1（11px 文本，仅“刚好达标”）。深色下错误色变为 `#f25a5a` 5.55:1、正常。
- 证据：`/tmp/ui-review/03-light-1728-error-log.png`（失败红）、`/tmp/ui-review/27-dark-1728-error-log.png`（深色对照）。

**位置**

- `plugin/src/client/styles.css:176-177`（`.yh-olap-bot-status.is-err/.is-run`）、`:10`（`--yh-ui-danger`）、`:13`（`--yh-warn`）。

**影响**

- “执行中/失败”是用户最需要一眼看到的状态；浅色下低对比会延后“该不该等/有没有出错”的判断。

**修复建议**

- 状态条形如 P1-2 所示：文本走 ink2 + 色点/图标承载语义；或把 warn 文字色换成 `#b45309` 一类深琥珀（白底 ≈ 4.6:1）并把 danger 调深 5–8%（`#d40f0f` ≈ 4.8:1）。

---

## P3

### P3-1 编辑器 leading 1.62 + 自动换行

- 现象：`.cm-scroller{line-height:1.62}`（13px → 21.06px，界面正文则是 20px/1.54），同时 `EditorView.lineWrapping` 开启；长 SQL 折行后折行段没有缩进延续、行号与内容行高不等，整块 SQL 视觉松散，且“第几行”的感知会因折行变弱。
- 位置：`plugin/src/client/editor.js:88`（line-height 1.62）、`editor.js:425`（lineWrapping）。
- 影响：SQL 阅读/比对效率，长 SQL 时尤其明显；与 Apple 的“信息密集界面收紧 leading”相悖。
- 建议：`lineHeight: '1.5'`（19.5px）或 1.55；若要保留折行，给折行段加 `text-indent: 2ch` 式的续行缩进/视觉标记；或提供“自动换行”开关（More 菜单）。

### P3-2 空态/0 行/加载态单薄

- 现象：结果空态用字符 `▤`（`font-size:26px;opacity:.5`）当图标；0 行结果只有表头（“共 0 行（已加载 0 行）”+ 一条表头），结果区没有“没有数据”说明；加载态只有 `.yh-olap-wb-loading` 的文字 shimmer / 树的“目录加载中…”纯文字，无骨架。
- 位置：`styles.css:466-469`、`results.js:36-38,95`、`workbench.js:196`、`tree.js:137,201`。
- 影响：空态与加载态显得“没做完”，也降低“等多久”的预期。
- 建议：统一 SVG 图标系统；0 行时在表头下给一行“查询成功但没有数据”提示；树/结果首屏用 2–3 行 skeleton（reduced-motion 时静态）。

### P3-3 顶栏窗口拖拽区 / macOS 窗口控件

- 现状与证据：`.yh-olap-topbar` 带 `data-window-drag`（`workbench.js:178` 附近），DSH 的拖拽语义是“整行空白可拖、控件保持可点”（读宿主实现确认），面板内 account/助手按钮不受影响；顶栏左内距 `max(14px, var(--dsh-frame-leading-clearance, 0px))`——web 下该变量为空 → 14px；桌面 App 应由 frame 注入 clearance 挡住 macOS 红绿灯。`/tmp/ui-review/36-light-800-default.png` 显示窄窗时宿主侧栏折叠成 56px 图标轨，面板起点 56px；若桌面 App 同样把侧栏收到 56px，红绿灯（x≈12–76）会与面板顶栏左缘重叠，此时全靠 `--dsh-frame-leading-clearance` 兜底。
- 其他：`.yh-olap-chat-head` 与顶栏同高（54px）但没有 `data-window-drag`，窗口右半同一条高度带里一半可拖、一半不可拖（`ux-product.md` P3-6 也提到）。
- 影响：桌面 App 下低概率的窗口控件/拖拽不一致（web 不可复现）。
- 建议：在 `test/desktop-check.mjs` 加一条几何断言：`getBoundingClientRect(.yh-olap-topbar).left >= 红绿灯右缘`，并把 chat head 与 topbar 的拖拽能力对齐（要么都加 drag，要么都留空）。

### P3-4 切换助手/树会瞬时改变主区宽度，无过渡

- 现象：助手 dock 开/合、树展开/收起都是 flex 布局瞬时重排，没有宽度过渡或交叉淡入；Apple 的 fluid 原则下“布局变化也应可感知但不突兀”。当前入场动画只有 `.yh-olap-chat` 的 `translateX/opacity`（340ms），主区宽度是跳变的（截图无法体现，DOM 前后 `editor width` 830→1208）。
- 位置：`styles.css:291-292`（chat 入场）、`workbench.js`（flex 结构）。
- 建议：给 stage/chat 宽度加 200–260ms 缓动（或仅对 chat 做 opacity+微位移；`prefers-reduced-motion` 下直接切换）。

### P3-5 顶部 SQL 标签与底部结果标签两套选中语言

- 现象：SQL 标签选中 = 整块白卡片 + 阴影 + 500 字重（pill 语言）；结果标签（日志/结果/历史/下载）= 文字加粗 + 20×3px 底部小指示条（tab 语言）。同屏两层标签用两种选中语法，用户需要分别学习。
- 位置：`styles.css:100`（`.yh-olap-tab.on`）、`:171-174`（`.yh-olap-btab`）。
- 建议：统一为一种（推荐都保留小指示条 + 弱底色，或 SQL 标签也用小指示条），保持“同一控件同一语言”。

### P3-6 浅色语法高亮注释色 3.65:1

- 现象：浅色 SQL 注释 `--yh-c:#7c8794` 对白 3.65:1（13px code 文本），低于 AA；其余关键字/字符串/数字 5.3–6.2:1 正常（深色全部 4.99–12.58:1）。
- 位置：`styles.css:440`、实测 `rgb(124,135,148)`。
- 建议：浅色注释调到 `#6b7280`（≈5.0:1）或同 `--yh-x`。

### P3-7 长文本截断与滚动提示

- 现象：树行 `white-space:nowrap` + 容器 `overflow:auto`，长表名（如 `sjyy_vendor_arrival_satisf_rate_fi…`）在 240px 树宽里被硬切、无省略号，需横向滚动；SQL 标签条 `scrollbar-width:none` 隐藏滚动条，多标签时无滚动提示（当前 10 个标签未溢出，>14 个会溢出）。
- 位置：`styles.css:96-97`（tabs-wrap）、`:145,147`（树）、`tree.js nodeRow`。
- 建议：树节点 name 加 `min-width:0; overflow:hidden; text-overflow:ellipsis`；标签条保留窄滚动条或加左右渐变提示。

### P3-8 弹窗遮罩全窗口（含宿主侧栏）

- 现象：`.yh-olap-mask{position:fixed;inset:0}` 会同时压暗/模糊 DSH 左侧栏与宿主 chrome（截图 `13/21` 的侧栏也是暗的），视觉范围大于“工作台面板内的任务弹窗”。
- 位置：`styles.css:217`。
- 影响：观感上像全应用模态；与“面板级任务”的层级不完全匹配。若宿主弹窗同惯例则可保留。
- 建议：与宿主弹窗规范对齐；若只想覆盖面板，改为覆盖 `.yh-olap-panel` 的绝对定层（但 body portal 的层级优点会丢失，需权衡）。

### P3-9 助手 dock 固定 368px 不可调

- 现象：`--yh-dock: 368px`，1440 窗口下主区仅 792px（树还是收起的），14 列结果表基本只能横向滚动；dock 与编辑器之间没有 resize 手柄。
- 位置：`styles.css:41`、`workbench.js` chat dock 渲染。
- 建议：允许拖拽 dock 宽度（180–520），双击复位；或至少窄屏/中屏下略收（如 320/360 两档）。

---

## 已验证无问题（避免误改/回归时保留）

1. **页面级溢出**：1728/1440/1024/800 四宽度下 `document.scrollWidth == innerWidth`、`scrollHeight == innerHeight`；`.yh-olap-panel` `overflow:clip` 生效，无整页横滚。
2. **响应式断点行为符合契约**：1728（面板 1448）树展开 + 助手 dock；1440（1160）树收起 + 助手 dock；1024/800（面板 744，宿主侧栏 280/56）均为 `is-narrow is-compact`、树收、助手默认收；<880 工具栏压缩后 `func.scrollWidth == clientWidth`（无截断）。
3. **深色主界面完成度高**：主背景 `#151517`、卡片 `#2c2c2e`、顶栏/dock 玻璃有可感知提亮；primary 按钮反色正确（底 `#f9fafb` + 字 `#353638`，11.57:1）；语法色板 4.99–12.58:1；未见白底白字。
4. **硬性视觉契约达标**：底部标签 40px、文字 `padding-bottom:13px`、选中 20×3px 圆角指示条（DOM 实测 `3px/20px/2px`）；`.yh-olap-resizer` 10px 命中区、居中 44×4 胶囊、hover 拉长到 56px；编辑器/结果最小高约束在。
5. **动效降级**：`prefers-reduced-motion: reduce` 下全量 `.01ms` 且 `.yh-olap-chat{animation:none}`（实测 `animation-name:none`、transition `1e-05s`）；`prefers-reduced-transparency: reduce` 下去 blur 并转实色；`prefers-contrast: more` 把线色提到 12%/20%（实测 `--yh-line:#ffffff1f`、`--yh-line-strong:#fff3`）。
6. **面板内键盘可达**：按钮/标签页有 2px brand outline + 2px offset、按压 `scale(.97)`（除 P2-6 的圆角副作用）。
7. **面板内下拉/菜单/ toast 材质正常**（`05/19/28/29`），可作为 P0-1 修复后的对照基准；查找替换面板两行中文 grid、按钮/占位符完整（`06`）。
8. **焦点色**：`--yh-brand` 走宿主 `brand-primary`（浅色黑、深色白），焦点环两主题都清晰（除作用域/圆角问题）。

## 截图矩阵与路径（`/tmp/ui-review/`，临时目录，报告交付后若需长期留存请转存）

| 截图 | 主题 | 宽度 | 状态 |
| --- | --- | --- | --- |
| `01-light-1728-initial.png` | light | 1728 | 初始空态：树展开、助手 intro 开、结果空态 |
| `02-light-1728-result-longsql.png` | light | 1728 | 长 SQL（折行）+ 24 行结果、助手开 |
| `03-light-1728-error-log.png` | light | 1728 | **错误态**：日志视图、失败红字/红状态 |
| `05-light-1728-more-menu.png` | light | 1728 | 面板内“更多”菜单（材质正常，对照 P0-1） |
| `06-light-1728-findpanel.png` | light | 1728 | 查找替换面板（中文两行 grid） |
| `07-light-1728-result-30rows.png` | light | 1728 | 长 SQL + 30 行结果 + NULL/行号 |
| `08-light-1728-focus-ring.png` | light | 1728 | 面板内键盘焦点（Tab 序列；DOM 实测聚焦控件圆角 9→4） |
| `10-light-1728-chat-quote.png` | light | 1728 | 引用 SQL 到助手（quote chip + 聚焦 composer） |
| `11-light-1728-chat-closed.png` | light | 1728 | **助手收起**（topbar 出现“助手”按钮） |
| `12b-light-1728-tabmenu.png` | light | 1728 | **标签右键菜单：无面**（portal 问题） |
| `13-light-1728-param-modal.png` | light | 1728 | **SQL 参数弹窗：无面/输入框不可辨** |
| `15-light-1728-empty-result.png` | light | 1728 | **空结果（0 行）** + 树展开 |
| `16-light-1728-tree-expand.png` | light | 1728 | 树展开（54 节点） |
| `17-light-1728-collect-modal.png` | light | 1728 | 保存到收藏弹窗：无面 |
| `19-light-1728-toast.png` | light | 1728 | toast（面板内，正常） |
| `20-dark-1728-result.png` | dark | 1728 | 深色主界面 + 长 SQL + 结果、树展开 |
| `21-dark-1728-param-modal.png` | dark | 1728 | **深色 SQL 参数弹窗：无面** |
| `22-dark-1728-tabmenu.png` | dark | 1728 | **深色标签右键菜单：白字浮在编辑器上** |
| `23-dark-1728-empty-result.png` | dark | 1728 | 深色空结果 |
| `24-dark-1728-chat-closed.png` | dark | 1728 | 深色助手收起 |
| `25-dark-1728-focus.png` | dark | 1728 | 深色键盘焦点 |
| `26-light-1728-many-tabs.png` | light | 1728 | 10 个 SQL 标签 |
| `27-dark-1728-error-log.png` | dark | 1728 | 深色错误态 |
| `28-dark-1728-more-menu.png` | dark | 1728 | 深色“更多”菜单（`#61666b` 过亮） |
| `29-dark-1728-acc-menu.png` | dark | 1728 | 深色账号菜单（同上） |
| `30-light-1440-default.png` | light | 1440 | 树默认收起 + 助手 dock |
| `31-light-1440-tree-open.png` | light | 1440 | 1440 手动展开树 |
| `32-light-1024-default.png` | light | 1024 | narrow+compact 默认（树收/助手收/图标化） |
| `33-light-1024-chat-overlay.png` | light | 1024 | **窄屏助手浮层** 400×880 + scrim |
| `34-light-1024-chat-and-tree.png` | light | 1024 | 助手 + 树同开（树被 scrim 压暗，旧构建） |
| `35-light-1024-tree-drawer.png` | light | 1024 | 窄屏树抽屉 300×830 |
| `36-light-800-default.png` | light | 800 | 800 默认（宿主侧栏 56 图标轨，面板 744） |
| `37-light-800-chat-overlay.png` | light | 800 | 800 助手浮层 |
| `38-light-800-chat-and-tree.png` | light | 800 | 800 助手 + 树同开（旧构建） |
| `40-dark-1440-default.png` | dark | 1440 | 深色 1440 默认 |
| `41-dark-1024-default.png` | dark | 1024 | 深色窄屏默认 |
| `42-dark-1024-chat-overlay.png` | dark | 1024 | 深色窄屏助手浮层 |
| `43-dark-1024-chat-and-tree.png` | dark | 1024 | 深色助手 + 树同开（旧构建） |
| `44-dark-800-default.png` | dark | 800 | 深色 800 默认 |
| `45-dark-800-chat-overlay.png` | dark | 800 | 深色 800 助手浮层 |
| `46-dark-1728-reduced.png` | dark | 1728 | reduced-motion + reduced-transparency + more-contrast 同时开启 |
| `crop-focus-editor.png` | light | — | 08 的编辑器区裁剪：Tab 进入 CM 时焦点环被 `overflow` 裁掉 |

## DOM 取证摘要（可复用的关键值）

**设计 token（面板根 `getComputedStyle`）**

| token | light | dark |
| --- | --- | --- |
| `--yh-bg` | `#fff` | `#151517` |
| `--yh-layer1 / layer2 / layer3` | `#fff` / `#fff` / `#fff` | `#232324` / `#2c2c2e` / `#353638` |
| `--yh-overlay` | `#e9ecf2` | `#61666b` |
| `--yh-line` / `--yh-line-strong` | `#0000000a` / `#0000001a` | `#ffffff0f` / `#ffffff1f` |
| `--yh-ink / ink2 / ink3 / ink4` | `#0f1115` / `#61666b` / `#81858c` / `#adb2b8` | `#f9fafb` / `#cfd3d6` / `#adb2b8` / `#81858c` |
| `--yh-brand` | `#0f1115` | `#f9fafb` |
| `--yh-hover` / `--yh-active` | `#2631480f` / `#2631481a` | `#ffffff14` / `#ffffff24` |

**尺寸/排版实测**

- 栏高：topbar 54、tabsbar 44、func 46、bot-tabs 40、chat-head 54；控件：tab 30、fbtn/fsel 32、树搜索 28、node 26、表行 31、表头 31。
- 字体：面板基线 13/20；brand strong 14/16.8 `ls -0.14px`；chat title 14；intro h3 24/32 `ls -0.36px`；chat msg/input 13.5/21；表格 12/18；`chat-hint` 10.5；`只读` 10；宿主侧栏导航 14（`--dsh-content-font-size: 14px`）。
- 编辑器：`.cm-content` 13px / line-height **21.06px（1.62）**，`cm-lineWrapping`；activeLine 背景 = 5% 墨色。
- 焦点（面板内，键盘）：`outline: 2px solid rgb(15,17,21)`（dark: `rgb(249,250,251)`）、`offset: 2px`；实测 `border-radius` 被改为 4px（tab/fbtn/fsel：9→4；搜索框 8→4）。
- 弹层（portal，body 下）：`.yh-olap-tmenu` bg `rgba(0,0,0,0)`、border 0、radius 0、shadow none；`.yh-olap-modal` 同上；input bg transparent、border 0；`.yh-olap-modal input` 在 `:focus-visible=true` 时 `outline:none`。
- 窄屏浮层：chat `position:absolute; right:10; top:10; bottom:10; width:400px`；tree `left:8; top:8; bottom:8; width:300px`，z 顺序 chat 50 / scrim 49 / tree 40。

## 建议修复顺序（最小改动、按收益排序）

1. **P0-1 + P1-3 + P2-6**（同一处）：给 portal 加 token 宿主（`.yh-olap-portal`），移走 `:focus-visible` 里的 `border-radius`，把焦点规则扩到 portal。一次改动同时修好弹窗无面 + 弹层无焦点 + 控件形变，收益最大。
2. **P2-1**（与上条同一批）：深色弹层底色换 `--yh-pop-bg`，阴影换暗影。
3. **P1-2 + P2-8**：按“信息文本 ≥ ink3、关键状态 ink2、caption 只装饰”重排 token 用法；这属于纯 CSS 值调整，风险低。
4. **P1-1 + P2-2**：引入 `--yh-surface-*`/`--yh-hairline` 与 hover 统一走 `--yh-hover`；浅色观感提升最大，且不动组件结构。
5. P2-3 / P2-4：字号与栅格收敛（改动面广，建议单独一个 style-only PR，配截图回归）。
6. P3 项按需。

## 回归断言建议（补进 `test/verify.sh` 浏览器段）

现有验证脚本对“弹窗”只量了 `.yh-olap-dlmodal` 的宽高/布局（`width/flex/close`），这正是 P0-1 漏网的原因。建议补：

```js
// 1) 弹层有面、有边、有圆角
const modal = document.querySelector('.yh-olap-modal')
const mcs = getComputedStyle(modal)
assert(mcs.backgroundColor !== 'rgba(0, 0, 0, 0)')
assert(parseFloat(mcs.borderTopWidth) > 0)
assert(parseFloat(mcs.borderTopLeftRadius) >= 12)
// 2) 输入框可辨
const inp = modal.querySelector('input')
assert(parseFloat(getComputedStyle(inp).borderTopWidth) > 0)
// 3) 弹层内键盘焦点可见
inp.focus()
assert(inp.matches(':focus-visible'))
assert(getComputedStyle(inp).outlineStyle !== 'none' || getComputedStyle(inp).boxShadow !== 'none')
// 4) 焦点不改变控件圆角
const before = getComputedStyle(document.querySelector('.yh-olap-tab.on')).borderTopLeftRadius
document.querySelector('.yh-olap-tab.on').focus()
assert(getComputedStyle(document.querySelector('.yh-olap-tab.on')).borderTopLeftRadius === before)
// 5) 浅色 hover 有变化（对比 base / hover 的 background-color 不同）
// 6) 关键文字对比度 ≥ 3（新加的对比度工具函数，覆盖 bot-status / reswrap hint / td-idx / null）
```

## 局限与未覆盖

- **桌面 App（dsh-app://app）未实测**：macOS 红绿灯与 `--dsh-frame-leading-clearance` 的实际兜底、窗口拖拽行为属于桌面运行态，本报告只做机制审读（P3-3），建议并入 `node test/desktop-check.mjs` 的只读断言。
- **真实助手消息态（有消息/工具行/流式/错误 alert）未截图**：隔离实例未调用真实模型（避免额度/网络依赖），相关视觉仅做了源码审读；工具行/代码块/引用 chip 的样式已在 `10`、`17` 截图里部分覆盖。
- **动态/滚动截图**：结果表 sticky 表头 + 横向滚动、树大量节点滚动、CM 补全/悬浮弹层未逐帧截图；这些在 `verify.sh` 已有断言（补全对齐、tooltip 深色对比度等），本次不重复。
- **触屏**：无触摸设备，P2-7 的触屏结论来自 CSS 行为推断。
- **并发修改**：审查期间源码被并行修改（见文首“审查快照”），P2-5/P2-7 已在工作区看到修复痕迹，请在重新 `npm run build` 后按“截图矩阵”复跑一遍 1024/800 窄屏与标签焦点两个场景。
