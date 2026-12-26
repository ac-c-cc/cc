# plugins

> 所属仓库：\\\[ac-c-cc/cc](https://github.com/ac-c-cc/cc)

DSH 本地插件按区域分目录维护；每个目录都是独立的 npm 包（`type: module`，带 `cordis.patch.yml`）。

|区域|插件|版本|入口/能力|
|-|-|-|-|
|用量与费用|[dsh-usage-ledger](dsh-usage-ledger/README.zh.md)|0.7.0|逐 Step/峰谷计价与上游真实金额；底边栏费用胶囊、总账本、增量读取、SSE、标题缓存、刷新交互动效、单轮删除冲减|
|会话管理|[dsh-session-delete-local](dsh-session-delete-local/README.md)|0.5.2-local.1|删除会话到回收站/恢复；删除已完成单轮并顺延轮次；原位 resync 不刷新页面/侧栏、保持滚动位置；快速重写|
|模型兼容|[dsh-effort-shim](dsh-effort-shim/)|0.1.0|自动降级不支持的 reasoning\_effort|
|Shell 执行|[dsh-shell-router](dsh-shell-router/README.zh.md)|0.1.1|`bash` 方言路由工具、`shell\\\_routes` 诊断|
|跨智能体回忆|[dsh-bridge-recall](dsh-bridge-recall/)|0.1.0|`bridge\\\_recall` 按需只读召回|

约定：

* 只收源码/测试/文档/图标与 locale；`node\\\_modules/`、日志、会话内容、账本 JSONL、标题缓存与本地凭据不入库。
* 不把多个插件塞进同一个目录；每个区域一个插件目录，独立版本号、独立 README 与 `cordis.patch.yml`。
* `dsh-shell-router`、`dsh-bridge-recall` 仍从各自开发仓库工作；这里保留收编到 cc 的版本。

