# dsh-shell-router

Windows 上带方言感知的 Shell 路由器：在 Git Bash 与 PowerShell 之间选择执行器，必要时翻译简单命令并降级重试。

[完整中文说明](README.zh.md) · [包信息](package.json)

## 功能

- 注册 `bash`：分类命令方言，按能力、Agent 身份和历史成功率选择路由。
- 注册 `shell_routes`：查看统计、解释排名或重置学习状态。
- 执行后校验结果，只在失败可能来自方言差异时翻译并重试。
- 记录执行遥测，将历史成功率反馈到后续排名和路由提示。
- 沙箱不可用且策略要求隔离时拒绝执行；超时与取消会处理进程树。

完整功能以 Windows 双 Shell 环境为目标。Linux/macOS 没有两条独立 worker，路由会退化；Windows 专属 E2E 应在目标环境运行。
