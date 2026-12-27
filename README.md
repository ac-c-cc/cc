# cc

DeepSeek Harness（DSH）插件集合。

## 插件

| 区域 | 插件 | 能力 |
|---|---|---|
| 用量与费用 | [`dsh-usage-ledger`](plugins/dsh-usage-ledger/README.md) | 逐轮 / 逐 Step token 费用账本、峰谷与调价计价、本会话费用面板、总账本、SSE 更新及删除冲减 |
| 会话管理 | [`dsh-session-delete-local`](plugins/dsh-session-delete-local/README.md) | 整会话回收站删除与恢复；已完成单轮删除、事件引用重映射、备份校验及原位视图同步 |
| 模型兼容 | [`dsh-effort-shim`](plugins/dsh-effort-shim/README.md) | 将模型不支持的推理强度转换为声明档位，避免恢复会话或请求上游时报错 |
| Shell 执行 | [`dsh-shell-router`](plugins/dsh-shell-router/README.md) | Git Bash / PowerShell 方言识别、路由排名、失败降级、执行遥测及路由诊断 |
| 跨智能体回忆 | [`dsh-bridge-recall`](plugins/dsh-bridge-recall/README.md) | 通过 Function Bridge 按需只读检索其他 Agent 的历史片段，不自动注入每轮上下文 |

各插件的版本、依赖、配置和测试方式见其 README 与 `package.json`。

用量账本的独立发布仓库为 [`ac-c-cc/dsh-usage-ledger-cc`](https://github.com/ac-c-cc/dsh-usage-ledger-cc)，一行安装：

```sh
dsh plugin --profile <name> add github:ac-c-cc/dsh-usage-ledger-cc
```

包名是 `dsh-usage-ledger-cc`：公共 npm 上的同名裸包 `dsh-usage-ledger` 属于另一维护者，不要按裸包名安装。


## 本地目录安装

这些目录都声明了 `dsh.bundle`，可直接作为组合包安装：

```sh
dsh plugin --profile <name> add <插件目录的绝对路径>
```

也可在侧栏 **插件 → 添加插件** 中输入同一绝对路径。安装使用 `link:` 依赖，启用后不要移动目录；需要换位置时先 `remove`，再从新位置 `add`。

以上目录安装方式已使用 DSH `0.4.0-rc.1`、Node `24.22.3` 在隔离 profile 中对全部五个插件实测，并通过 `--dump-config` 组合配置检查。

运行缓存、会话内容、上传材料、日志与凭据不进入版本库，具体排除规则见 [`.gitignore`](.gitignore)。
