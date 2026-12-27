# dsh-bridge-recall

把 Function Bridge 的 `POST /v2/recall` 封装为 DSH 按需工具 `bridge_recall`，只读检索其他 Agent 的历史会话片段。Function 仓库是唯一开发源。

## 功能与边界

- 模型主动调用工具后才检索，不自动向每轮上下文注入历史。
- 返回片段作为一次工具结果进入当前上下文，并标记为背景参考，不得覆盖当前用户指令。
- 支持 Token 认证、Agent 白名单、结果数量与长度限制、超时及可选敏感信息脱敏。
- Function Bridge 不可用、Token 缺失或请求失败时返回错误状态，不伪造召回内容。

## 安装与配置

本插件尚未加入市场，通过 DSH 的 **插件 → 添加插件** 添加插件目录绝对路径，或执行：

```sh
dsh plugin --profile <name> add <插件目录的绝对路径>
```

这里的参数是本地目录，不是市场包名；插件结构和 `cordis.patch.yml` 不需要改变。该方式已在 DSH `0.4.0-rc.1` 的隔离 profile 中实测，并通过组合配置检查。

默认配置见 [cordis.patch.yml](cordis.patch.yml)：服务地址为 `http://127.0.0.1:8765/v2/recall`，Token 环境变量为 `FUNCTION_BRIDGE_TOKEN`，默认检索 `workbuddy` 与 `trae`。`redact` 默认关闭，需要时可开启。

## 测试

```powershell
node test.mjs
```

测试使用模拟 `fetch`，覆盖 Token 解析、请求格式、失败状态、结果限长和工具注册；真实服务集成测试由 Function 仓库负责。
