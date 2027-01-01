# plugins

| 插件 | 能力 |
|---|---|
| [`dsh-usage-ledger`](dsh-usage-ledger/README.md) | 逐 Step / 峰谷计价、真实金额优先、费用面板、总账本、增量读取、SSE 与单轮删除冲减 |
| [`dsh-session-delete-local`](dsh-session-delete-local/README.md) | 会话/单轮回收站删除与恢复、事件引用重映射、原子改写、原位 resync 与滚动位置恢复 |
| [`dsh-effort-shim`](dsh-effort-shim/README.md) | 不支持的 reasoning effort 自动降级，保留其他请求参数并在卸载时恢复适配器 |
| [`dsh-shell-router`](dsh-shell-router/README.md) | `bash` 方言路由、历史成功率学习、失败翻译降级与 `shell_routes` 诊断 |
| [`dsh-bridge-recall`](dsh-bridge-recall/README.md) | `bridge_recall` 按需只读召回、Token 认证、结果限长与错误降级 |

每个插件都有独立 `package.json`、`README.md` 和 `cordis.patch.yml`。版本以 `package.json` 为准；通用本地目录安装方式见[根 README](../README.md#本地目录安装)。
