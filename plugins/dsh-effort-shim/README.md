# dsh-effort-shim

轻量的 DSH 推理强度兼容层。它在请求进入模型适配器前，把模型未声明的 `reasoningEffort`（例如恢复旧会话时留下的 `auto`）转换为安全值，避免 `UNSUPPORTED_REASONING_EFFORT` 或上游 400 错误。

## 行为

- 未设置推理强度或模型支持当前值：保持原样。
- 当前值不受支持：优先改为模型声明的 `defaultEffort`。
- 默认值不可用时：依次尝试 `high`、首个声明档位；模型未声明档位则删除该字段。
- 其他请求参数保持不变；卸载插件时恢复原适配器。
- 不增加模型能力、不修改会话历史，也不提供客户端 UI。
- 无额外配置项；只依赖 `llm.adapters` 的 `prepareCall → stream` 调用缝。

## 测试

```powershell
node test-apply.mjs
node test-fix-effort.mjs
```

测试覆盖适配器包装、卸载恢复和推理强度转换规则。版本见 [package.json](package.json)，许可证为 MIT。
