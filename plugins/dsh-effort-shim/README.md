# dsh-effort-shim

轻量的 DSH 推理强度兼容层。它在请求进入模型适配器前，把模型未声明的 `reasoningEffort`（例如恢复旧会话时留下的 `auto`）转换为安全值，避免 `UNSUPPORTED_REASONING_EFFORT` 或上游 400 错误。

## 行为

- 未设置推理强度：保持原样，由 provider 使用默认值。
- 模型明确支持当前值：保持原样。
- 当前值不受支持：优先改为模型声明的 `defaultEffort`。
- 默认值也不可用时：依次尝试 `high`、首个声明档位；模型未声明档位则删除该字段。
- 其他请求参数保持不变；卸载插件时恢复原适配器。

本插件不增加模型能力、不修改会话历史，也不提供客户端 UI。它只包装 `llm.adapters` 的 `prepareCall → stream` 调用缝；注册表不可用时会记录警告并跳过。

## 本地安装与配置

本目录是独立本地插件，无额外配置项，[cordis.patch.yml](cordis.patch.yml) 使用空配置。通过 DSH 的 **插件 → 添加插件** 添加本目录绝对路径即可；本机路径为 `E:\cc\plugins\dsh-effort-shim`。

本机以 `link:` 安装时，不要直接移动目录。需要换位置时先移除原安装，再从新位置添加。

## 测试

```powershell
node test-apply.mjs
node test-fix-effort.mjs
```

测试分别覆盖适配器包装/卸载恢复，以及推理强度转换规则。包信息与版本见 [package.json](package.json)，许可证为 MIT。
