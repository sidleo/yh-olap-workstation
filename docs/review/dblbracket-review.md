# 双击括号选区 · 第 1 轮只读审查

- 审查人：agent-3（审查角色，task-3）
- 审查时间：2026-12-09（Asia/Shanghai）
- 基线：`HEAD = 99a4c14` + 未提交的 2.0 工作树（`git status` 26 个已跟踪修改 + 删除 + 未跟踪新文件；全部为任务开始前现状）
- 审查范围：`plugin/src/client/editor.js` 的双击括号实现（`bracketDblHandlers` / `charBox` /
  `bracketIndexAtPoint` / 选区守卫 ViewPlugin）、`plugin/src/client/editor-brackets.js`、
  `test/unit/editor-brackets.test.mjs`、`test/verify.sh` 新增断言、`AGENTS.md` / `README.md` 一致性。
- 只读声明：**未修改仓库内任何源码/测试/文档**（唯一写入是本报告）。全部复跑在 `/tmp` 的
  仓库副本 + 隔离 `DSH_HOME` / `YH_OLAP_WORKSPACE_ROOT` 上进行，未触碰真实实例与真实工作区，
  未执行任何 git 破坏性命令。

## 0. 结论

| 项 | 结论 |
|---|---|
| 功能实现 | **PASS**：需求基线逐条满足，独立复跑 + 额外浏览器探针均未发现功能性缺陷 |
| 测试有效性 | **部分证明**：核心路径（括号字形、相邻空白、默认选词/括号外、已有选区不被清掉）有端到端断言且回归测试**有牙齿**（变异实验验证）；但 Alt/Ctrl/Meta、嵌套、字符串/注释、行尾空白区没有端到端断言 |
| 裁决 | **pass**（无阻塞缺陷）；下列 P2/P3 建议在收尾前一并处理 |

一句话：这个功能是好的，`dblclick → mousedown` 的取舍、守卫的生命周期、纯函数边界都做对了；
剩下的是「测试只覆盖了主路径」和一处 CM `@internal` API 依赖。

## 1. 独立复核结果（命令 + 原始结论）

| # | 命令 | 结果 |
|---|---|---|
| 1 | `node --test test/unit/*.test.mjs`（仓库内，只读） | `tests 89 / pass 89 / fail 0`；其中 `editor-brackets.test.mjs` 22 条全过 |
| 2 | 内存构建对比 dist（只读脚本，复用 `plugin/build.mjs` 同参数，`write:false`） | **dist 与源码同步**：fresh build 与 `plugin/dist/client.js` **逐字节相同**（621,777 B） |
| 3 | 拷贝仓库到 `/tmp`，隔离环境跑完整 `bash test/verify.sh`（PORT=5299） | `PASS=105 FAIL=1`；唯一失败 = `底部标签文字仍紧贴下划线`（botTabAiry，用户已声明已知无关）；10 条双击括号断言全部 PASS |
| 4 | 变异：在副本里删掉 `editor.js:530` 的 `bracketSelectionGuard,` 后重建复跑 | `PASS=104 FAIL=2`；新增失败恰为 `全选后双击 ( 选区被清掉（dblAfterSelectAllSel=""）` → **守卫必要，回归断言有效** |
| 5 | 额外浏览器探针（副本实例 + ego-browser，端口 5301/5302） | 见 §2 明细，覆盖 verify.sh 未覆盖的边界 |

第 3/4 项与测试报告一致：报告里的 `PASS=105 FAIL=1`、唯一失败 `botTabAiry`、浏览器段真实执行，
均复核属实（本审查独立重跑，不是转述）。

## 2. 需求逐条对照（实现 + 端到端证据）

「端到端」= 真实 Chromium 里 CDP 双击 + `window.getSelection()`/键入结果；「单测」= 纯函数单测。

| 需求 | 实现 | 证据 | 结论 |
|---|---|---|---|
| 双击 `(` / `)` 字形选中括号内全部文本（不含括号） | `editor.js:283-296`（mousedown detail===2 → `bracketIndexAtPoint` → `bracketHitRange` → dispatch） | verify.sh:497/500 `aa+bb`；探针多行 `\n  a,\n  b\n`、行首 `(` → `a` | ✅ |
| 双击括号内空白选中同一段 | `glyphIndexAtPoint`（空格/制表字形）+ 行尾空白区分支 `editor.js:375-382` | verify.sh:559（`(` 后空格）；探针：aa 与 + 之间的中间空白、`)` 前空格、制表符 `\ta\t`、跨行行尾空白、两行行尾空白区均命中 | ✅ |
| 括号内文字上双击仍是默认选词 | 不拦截（返回 false，走 CM 自带 groupAt） | verify.sh:503 `aa`；探针行尾文字右半边 → `abcd`（未被误判为行尾空白区） | ✅ |
| 括号外不触发 | `bracketHitRange` 返回 null | verify.sh:506 `cc`；探针最后一行行尾空白区 → `t` | ✅ |
| Alt/Ctrl/Meta 不触发 | `editor.js:285` | 探针 CDP `modifiers`：Ctrl → `(`、Alt → `""`、Meta → `(`，均不是 ` aa + bb ` | ✅（无自动化断言，见 P2-3） |
| 字符串里的空白/括号不触发 | `editor-brackets.js:28-44` 字符串扫描 | 探针：字符串内 `(` → 默认 `('(`、字符串内空格 → `" "`、`(b)` 真括号 → `b` | ✅ |
| 注释里的空白/括号不触发 | `editor-brackets.js:45-58`（`--`、`/* */`） | 探针：块注释内 `(`/空格 → 默认、真括号 → `c`；块注释跨行行尾 → null | ✅（`//` 例外，见 P2-2） |
| 未配对/空内容/纯空白不触发 | `pairInnerRange` 返回 null | 探针：`select f(a` 的 `(` → 默认 `f`；`f()` → `f`；纯空白括号 → `""`；单测 75-97/185-191 | ✅ |
| 嵌套取最内层 | `innermostOpenIndex`（左括号最靠右且包含点击位） | 探针：内层 `(` → ` a `；外层 `(` → ` g( a ) , b `；内层 `)` 后空格 → 外层 | ✅ |
| 双击后选区不被立即清掉（含已有选区路径） | `bracketSelectionGuard`（`editor.js:308-334`） | verify.sh:581（400ms 后仍为 ` aa + bb `）；变异实验去掉守卫即失败；探针额外验证**状态级**：双击后键入 `X` → `select (X) as cc from t`（说明 CM state 选区正确，不只是 DOM 选区） | ✅ |
| 生命周期：多标签重建不泄漏 | `ViewPlugin` + destroy 移除监听（`editor.js:320-325`）；CM `setState` 会 destroy 旧插件（`@codemirror/view` 6.43.15 `setState` 实现已核对） | 静态核对；挂起状态按 view 存 WeakMap | ✅ |
| 不依赖 `dblclick` | 用 `mousedown(detail===2)` | 与已知 CM 事实一致 | ✅ |
| 不误伤 Tab/多光标/搜索/悬停 | 只拦截括号/空白的第二次 mousedown | verify.sh 全量：Tab 接受补全、软缩进、有选区缩进、查找面板、补全类型列等全部 PASS；Alt 双击不触发（多光标路径保持） | ✅ |

## 3. 问题清单（按严重度）

### P2-1 依赖 CodeMirror `@internal` 成员 `view.win`（无公开契约）

- 位置：`plugin/src/client/editor.js:309`（`const win = view.win`），说明见 `:302-305`。
- 现象：安装版 `@codemirror/view@6.43.15` 里 `get win()` 标注 `@internal`，**不在 `dist/index.d.ts`
  的公开声明里**（公开 API 文档也无该属性）。当前能用，但升级到移除/改名的版本时 `win` 为
  undefined，`if (win)` 会**静默跳过**监听（不抛错）→ 「选区被清掉」的 bug 无声回归；
  届时只有复跑 verify.sh 的 `dblAfterSelectAllHolds` 才能发现。
- 建议：改成公开等价写法（一行）：
  `const win = view.dom.ownerDocument.defaultView || window`
  （`view.dom` 是公开属性；该写法在 shadow DOM/iframe 下也成立）。若坚持用 `view.win`，
  在注释和 AGENTS.md 里写明「已知 @internal、升级时需回归」的理由。

### P2-2 `//` 注释：高亮算注释、双击扫描不算，行为不一致

- 位置：`plugin/src/client/editor.js:69`（`slashComments: true`）与
  `plugin/src/client/editor-brackets.js:19-69`（`scanSql` 只跳过 `--` 与 `/* */`）。
- 现象（浏览器实测）：`select f(a // ) x\n, b) from t` 中 `// ) x` 被 CM 词法高亮成**注释**
  （class/颜色与 `-- zz` 注释完全相同，`rgb(124,135,148)`），但双击该注释里的 `)` 会触发括号
  选区，选中 `a // `。与需求「注释内的括号/空白不触发」在用户视角冲突。
- 影响面：Impala/Hive/CK/Doris 都不支持 `//` 行注释，属于「高亮器自己认作注释」的边缘输入；
  `slashComments: true` 是 1.0.0 就有的既有配置，不是本次引入。
- 建议（二选一）：`scanSql` 增加 `//` 行注释分支（与高亮对齐，改动最小）；或去掉
  `slashComments: true`（更高亮正确，但属独立改动）。至少应在 AGENTS.md 里注明这一不一致。

### P2-3 测试覆盖：显式需求里有一半没有端到端断言，`bracketIndexAtPoint` 完全无测试

- 位置：`test/verify.sh:508-582`（新增浏览器段）、`:803-812`（新增 shell 断言）。
- 现状：新增的 10 条断言覆盖「括号字形 / 相邻空白 / 默认选词 / 括号外 / 已有选区不被清掉」，
  且回归断言经变异实验证明有效；**但没有覆盖**：
  1. **Alt/Ctrl/Meta 不触发**——这条是需求基线明写的，目前**没有任何自动化测试**（单测覆盖不到，
     浏览器段也没发带修饰键的事件）；
  2. 字符串 / 注释内不触发（只有纯函数单测，DOM 层未验证）；
  3. 嵌套取最内层（只有纯函数单测）；
  4. 行尾空白区 / 跨行空白（只有纯函数单测；`bracketIndexAtPoint` 的行尾分支
     `editor.js:375-382` 是整个实现里唯一**没有任何测试**的分支，而它正是 AGENTS.md 特意
     说明的易误触发点）；
  5. 断言只读 `window.getSelection()`（原生选区），没有断言 CM **state** 选区正确
     （可加「双击后键入字符应替换括号内文本」一条，探针已证明这样能区分）。
- 建议：在 `dblClickAt` 上加 `modifiers`（CDP Alt=1 / Ctrl=2 / Meta=4）补 2-3 条反向断言；
  补「嵌套内层」「字符串内括号」「行尾空白区」「双击后键入替换」各 1 条（共约 6 条，脚本增量很小）。

### P3-1 `--` 行注释行的「行尾空白区」会选中括号内文本（含注释）

- 位置：`plugin/src/client/editor-brackets.js:45-50` + `editor.js:375-382`。
- 现象（实测）：`select f(a, -- note\n b) from t`，双击第 1 行注释文字右侧的空白区 →
  选中 `a, -- note\n b`。点击位在注释「之后」（换行符不在注释区间），不算严格违约，
  但视觉上是在注释行空白处，容易意外触发。
- 建议：如不希望触发，可在行尾分支里判断「行尾最后一个字形之前是否有未结束的行注释」并跳过；
  或在 AGENTS.md 注明这是有意行为。优先级低。

### P3-2 折行（lineWrapping）视觉行的行尾空白区不在判定范围

- 位置：`plugin/src/client/editor.js:377-382`。
- 现象：判定要求 `pos === line.to`（文档行尾）。开启 `EditorView.lineWrapping` 后，长行被折成
  多个视觉行；点击某个**折行视觉行**右侧的空白不会触发（pos 是折行边界，不是 `line.to`）。
  与「文档行尾空白区」行为不一致，属规则缺口而非误伤。
- 建议：在 AGENTS.md 把「行尾空白区」明确为文档行尾；如需支持折行行尾，单独加判定与测试。

### P3-3 守卫的 `event.detail !== 2` 判断冗余，且有跨浏览器风险

- 位置：`plugin/src/client/editor.js:314`。
- 现象：挂起状态只可能由紧邻的第二次 mousedown 设置，mouseup 若不删挂起就应保护选区；
  用 `detail` 再过滤一次是冗余条件。个别浏览器/环境对 `mouseup` 的 `detail` 语义不完全一致
  （Chromium 已实测为 2；Safari/Firefox 未验证），若不为 2 会**静默跳过** protectDefault，
  退回「选区被清掉」。建议改为 `event.button !== 0` 过滤（或直接信任挂起状态），
  并保留「非左键不处理」即可。

### P3-4 文档/注释小疵

- `AGENTS.md:234-235`：把 `bracketInnerRange` 写成「配对与命中判定」的实现在用函数；实际生产代码
  只 import `bracketHitRange`（`editor.js:28`），`bracketInnerRange`/`bracketPairs` 只被单测使用
  （dist 里已被 tree-shake，无包体影响）。
- `AGENTS.md:232` / `editor.js:281` 说「括号内文字保持浏览器默认选词」；实际是 CodeMirror 自带的
  双击选词（`groupAt`），CM 会对 mousedown 做 `preventDefault`，浏览器默认不会执行。措辞应改为
  「CM 默认双击选词」。
- `test/unit/editor-brackets.test.mjs:175` 注释写「内层 ) 后空格 → 外层」，该索引 7 实际是
  逗号后的空格（内层 `)` 后没有空格）；断言本身正确，注释有误。
- 测试报告称「9 条双击括号断言」，实际 shell 断言是 10 条（`:803-812`，含 `dblAfterSelectAllPrecondition`）。
- 影响均为可读性，无功能影响。

### P3-5 每次双击做全文 `toString()` + 扫描

- 位置：`editor.js:289`（`view.state.doc.toString()`）→ `editor-brackets.js:122-133`。
- 现象：每次 mousedown(detail=2) 都全量取文档字符串并线性扫描。普通 SQL（几 KB）无感；
  MB 级脚本会有一次性毫秒级开销（双击本身是低频操作）。
- 建议：不急着改；如要优化，可按 `doc.length` 设阈值或缓存扫描结果（docChanged 失效）。

## 4. 测试有效性评估（verify.sh 新断言到底证明了什么）

**证明了的**：
- 括号字形命中（开/闭）与「不含括号、含括号内两侧空格」的精确选区（`:497`、`:559`、`:566`）；
- 括号内文字/括号外仍是默认选词（负向断言，`aa` / `cc`，`:503`、`:506`）；
- 「已有选区时双击括号，选区不被清掉」的回归：**变异实验**（删 `bracketSelectionGuard`）后
  该断言由 PASS 变 FAIL，其余 104 条不变 → 断言与修复强相关，不是恒真断言；
- 浏览器段真实执行、断言定位链路（`.cm-content` 文本节点拼接 → 偏移 → 字矩形）写得稳，
  `dblAfterSelectAllPrecondition` 先证明全选前置成立，避免假阴性。

**没有证明的**：见 P2-3 的 1-5。其中 Alt/Ctrl/Meta 是完全空白项，嵌套/字符串/注释/行尾空白区
只证明了纯函数、没证明 DOM 接线；`bracketIndexAtPoint` 的行尾分支无任何测试。

## 5. 生命周期 / 与 CM 内部行为的关系

- 监听注册在 `ViewPlugin` 的 view 实例上，`destroy` 同步 `removeEventListener`（`editor.js:322-325`）；
  CM `setState`（切标签走 `view.setState(cached.state)`）会先 destroy 旧 state 的所有插件再建新插件，
  监听不会累积；挂起状态是 `WeakMap<view>`，destroy 时删除，不存在模块级单变量泄漏。
- 唯一「依赖 CM 内部」之处是 `view.win`（P2-1）；其余 `posAtCoords` / `coordsAtPos` /
  `EditorView.domEventHandlers` / `ViewPlugin` 均为公开 API。守卫能生效依赖
  「`MouseSelection.up` 挂在 document 冒泡、晚于它的 window 冒泡能 preventDefault」这一事实，
  已在注释与 AGENTS.md 说明，并在 CM 6.43.15 源码里核对属实；升级 CM 时属于必回归点。

## 6. 与文档的一致性

- `AGENTS.md:228-241`、`README.md:62-63` 对行为（mousedown/detail=2、触发范围、嵌套、未配对、
  字符串/注释、守卫与 WeakMap）描述与实现一致；差异只有 P3-4 的措辞小疵与 P2-2 的 `//` 未说明。
- `plugin/README.md` 未描述编辑器细节，无需同步。

## 7. 残余风险 / 未覆盖

- 只验证了 Chromium（ego-browser）；Safari/Firefox 的 `mouseup.detail` 语义未验证（P3-3）。
- 触摸设备双击/双击缩放未验证（`detail` 语义不同；桌面 App 场景可忽略）。
- 折行场景、RTL/双向文本、超大文档未做专项验证（P3-2/P3-5）。
- `verify.sh` 浏览器段依赖 ego-browser，`REQUIRE_BROWSER=0` 时只输出 `PARTIAL PASS`（既有约定），
  本功能的所有端到端断言只在完整跑时生效。

## 8. 复跑方式（审查用，不影响真实实例）

```bash
# 仓库内只读
node --test test/unit/*.test.mjs
# dist 同步检查（内存构建，不写文件）：见本报告审查时的 /tmp/check-dist.mjs 思路
cd plugin && node build.mjs && cd ..   # 注意：会重写 dist；本审查未在仓库内执行

# 隔离复跑（在 /tmp 副本里）
rsync -a --exclude .git <repo>/ /tmp/copy/
cd /tmp/copy && YH_VERIFY_HOME=/tmp/verify-home YH_VERIFY_WS=/tmp/verify-ws PORT=5299 bash test/verify.sh
```
