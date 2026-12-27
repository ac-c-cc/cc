# plugins

> 所属仓库：[ac-c-cc/cc](https://github.com/ac-c-cc/cc)

DSH 本地插件按区域分目录维护；每个目录都是独立的 npm 包（`type: module`，带 `cordis.patch.yml`）。这里的 README 以**本机使用、修改入口和源码同步关系**为主；已有独立仓库或市场页面的插件，其对外文档不在这里重复维护。

|区域|插件|本地版本|入口/能力|
|-|-|-|-|
|用量与费用|[dsh-usage-ledger](dsh-usage-ledger/README.md)|0.7.1|本地使用与修改副本；对外版本在独立仓库及市场。逐 Step/峰谷计价、总账本、SSE 与单轮删除冲减|
|会话管理|[dsh-session-delete-local](dsh-session-delete-local/README.md)|0.5.2-local.1|删除会话到回收站/恢复；删除已完成单轮并顺延轮次；原位 resync 与快速重写|
|模型兼容|[dsh-effort-shim](dsh-effort-shim/README.md)|0.1.0|自动降级不支持的 reasoning_effort|
|Shell 执行|[dsh-shell-router](dsh-shell-router/README.md)|0.1.1|`bash` 方言路由工具、`shell_routes` 诊断|
|跨智能体回忆|[dsh-bridge-recall](dsh-bridge-recall/README.md)|0.1.0|`bridge_recall` 按需只读召回；未加入市场，本地目录安装|

约定：

* 只收源码/测试/文档/图标与 locale；`node_modules/`、日志、会话内容、账本 JSONL、标题缓存与本地凭据不入库。
* 不把多个插件塞进同一个目录；每个区域一个插件目录，独立版本号、默认 `README.md` 入口与 `cordis.patch.yml`。
* 本地版本以各目录 `package.json` 为准；表格用于核对收录快照。
* `dsh-usage-ledger` 的对外发布源是独立仓库及市场，这里保留本机使用与修改副本。
* `dsh-bridge-recall` 以 Function 仓库为唯一开发源；`dsh-shell-router` 当前开发工作副本在 `workspace-scripts/`。这里保留对应源码快照，修改后按各自来源同步。

