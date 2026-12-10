# dsh-yh-olap-workstation（插件包）

DSH 插件：左侧栏「OLAP 工作台」入口 + main 全局面板。左侧是 SQL 编辑/执行/结果/历史/下载，
右侧自带 AI 助手；不依赖 DSH 会话。Host 半为 `src/host.js`（另有 `assistant.js` /
`assistant-tools.js` / `workspace-store.js`），Client 半源码在 `src/client/`，构建产物
`dist/client.js`。

- 构建：`npm install && npm run build`
- 语法：`npm run check`
- 单测：`node --test ../test/unit/*.test.mjs`
- 安装：`dsh plugin --profile <p> add link:<本目录>`，再把包名 `dsh-yh-olap-workstation`
  加入目标 profile 的 `dsh.profile.bundles`，重启 DSH。

详见仓库根 `README.md` 与 `AGENTS.md`。
