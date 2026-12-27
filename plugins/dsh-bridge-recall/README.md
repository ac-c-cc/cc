# dsh-bridge-recall

把本机 Function Bridge 的 `POST /v2/recall` 封装为 DSH 按需工具 `bridge_recall`，让模型在需要时只读检索其他 Agent 的历史会话片段。

## 源码与依赖关系

- **Function 仓库是唯一开发源**；本目录是 `cc` 收录的本地使用快照，不作为另一份独立开发副本。
- Function Bridge 负责历史归档与检索，本插件只负责 DSH 工具注册、请求、限长和结果格式化。
- 本地快照版本见 [package.json](package.json)。Function 仓库的公开 URL 与对应源提交未记录在本快照中，不使用猜测链接代替。

## 本地安装：未加入市场时需要目录路径

本插件是标准 DSH 插件目录，但**尚未加入插件市场**。因此文档和实际安装都不能把 `dsh-bridge-recall` 当作已经可从市场解析的包名。

推荐使用 DSH 界面：侧栏 **插件 → 添加插件**，粘贴实际插件目录的绝对路径：

- 开发版：使用 Function 仓库中该插件的实际目录。
- `cc` 本地快照：当仓库位于 `E:\cc` 时，目录为 `E:\cc\plugins\dsh-bridge-recall`。

沿用现有 CLI 的 `plugin ... add` 安装方式时，同样把 `add` 的参数改为**插件目录绝对路径**，而不是仅传市场包名。未上架只改变安装来源，不需要改变插件结构或 `cordis.patch.yml`。

安装为 `link:` 依赖后不要直接移动目录；需要换位置时先移除原安装，再从新位置添加。

## 运行配置

默认配置见 [cordis.patch.yml](cordis.patch.yml)：

- 服务地址：`http://127.0.0.1:8765/v2/recall`
- Token 环境变量：`FUNCTION_BRIDGE_TOKEN`
- 默认检索 Agent：`workbuddy`、`trae`
- 可限制返回数量、片段长度、查询长度和超时；`redact` 默认关闭，需要时可在配置中开启。

Function Bridge 未运行、Token 缺失或请求失败时，工具会返回简短错误状态，不会伪造召回内容。

## 召回语义与测试

模型主动调用工具后才检索；没有每轮自动注入，也不会安装自动前置钩子。返回片段作为一次工具结果进入当前上下文，并明确标记为背景参考，不得覆盖当前用户指令。

```powershell
node test.mjs
```

测试使用模拟 `fetch`，覆盖 Token 解析、请求格式、失败状态、结果限长和工具注册；它不要求真实 Function Bridge，也不替代 Function 仓库中的真实服务集成测试。
