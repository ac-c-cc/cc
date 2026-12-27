# dsh-shell-router

把 Windows 上的 Git Bash 和 PowerShell 变成**一个带方言感知的路由器**：分类命令方言 → 按能力/身份/历史成功率排序候选 worker → 执行 → 校验结果 → 失败就降级换 worker 重试，并把每次路由的遥测折回排序和系统提示。

对应三个设计来源：

| 来源 | 这里落地的部分 |
|---|---|
| **OpenJEV**（把 shell 当 Worker：过滤排名 → 执行 → 验证 → 降级重试，遥测优化） | 路由循环在 `routeCommand()`：`scoreRoutes` 排名 → `runOnce` 执行 → `classifyFailure` 验证 → 失败降级；每次尝试写 JSONL 遥测，`learnFromRows` 汇总后回灌排名 |
| **nova**（Windows 上同时注册 bash 与 powershell 两个独立工具） | `bash` 工具由本插件注册，原生 `pwsh` 工具保持不变；模型清楚看到两个选择，`bash` 会自己判断该走哪个 worker 并在结果第一行写明 |
| **dsh-gitbash-shell**（方言/翻译层开关，而非切二进制；按代理身份分流；`system-prompt/assemble` 追加路由提示） | `classifyDialect` + `translateToPosix`/`translateToPwsh` 翻译层；`preferBashForMainAgent` 与 `subagentDialect: native`（子代理自动回到原生 Windows 语义）；`ctx.systemPrompt.section()` 动态注入路由提示 |

## 工具

### `bash`

跑一条命令，返回第一行就写明谁执行的：

```
路由：Git Bash · posix 方言（把握 100%） · 签名 git:status
过程：
1. Git Bash · 退出码 0 · 312ms
命令：git status --short
stdout:
 M src/a.ts
[exit code: 0]
```

降级时过程会列出两次尝试：

```
路由：PowerShell · posix 方言（把握 100%） · 签名 ls:list
过程：
1. Git Bash · 退出码 127 · 35ms
2. PowerShell · 已翻译（ls -> Get-ChildItem）· 退出码 0 · 201ms
```

参数：`command`（必填）、`cwd`、`timeoutMs`、`dialect`（`auto`/`posix`/`pwsh`，强制方言）、`fallback`（默认 true）。

### `shell_routes`

- `action: stats` —— 观测数、每个命令签名在两条路由上的成功率、当前提示
- `action: explain` + `command` —— 对一条命令重新排名，解释每条的得分理由
- `action: reset` —— 清空学习状态（遥测日志保留）

## 路由打分（`scoreRoutes`）

1. **能力过滤**：找不到 Git Bash 时该 worker 直接出局（`-Infinity`）。
2. **方言匹配**：命中本方言 +40；方言中性 +10；方言相反且无安全翻译 -45，有翻译 -12。
3. **代理身份**：主代理偏好 Git Bash +8；子代理且 `subagentDialect: native` 时 PowerShell +18、Git Bash -12。
4. **历史成功率**：按 `(签名, 路由)` 做 Beta 平滑 `(ok+1)/(ok+fail+2)`，偏离 0.5 最多 ±40。

## 配置（`cordis.patch.yml` 里的 row config）

| 键 | 默认 | 说明 |
|---|---|---|
| `mode` | `active` | `active` 按排名路由；`shadow` 只记录决策、始终用 PowerShell 执行；`off` 不写遥测 |
| `bashPath` | 自动 | 显式 Git Bash 路径；留空则依次探测 `bashCandidates` → PATH → `git` 所在安装目录的 `../bin/bash.exe` → 常见安装位 |
| `bashCandidates` | `[]` | 额外候选路径 |
| `preferBashForMainAgent` | `true` | 主代理优先 Git Bash 方言 |
| `subagentDialect` | `native` | 子代理回到原生 Windows 语义 |
| `loginShell` | `false` | 用 `bash -l -c`（会加载 profile，较慢） |
| `telemetryPath` / `statePath` | `~/.dsh/shell-router/…` | 遥测 JSONL 与优化器状态 |
| `maxOutputBytes` | `32000` | 单流输出上限 |
| `timeoutMs` / `maxTimeoutMs` | `120000` / `600000` | 单次尝试与硬上限 |
| `retries` | `1` | 降级重试次数 |
| `optimizeEvery` | `10` | 每 N 条遥测重算一次排名统计 |

## 安装

通过 DSH 侧栏 **插件 → 添加插件** 粘贴本插件目录的绝对路径，或执行：

```sh
dsh plugin --profile <name> add <插件目录的绝对路径>
```

重启应用生效。安装后模型多出 `bash` 与 `shell_routes` 两个工具，原生 `pwsh` 工具不受影响。

## 前台执行、超时与取消

`bash` 工具**只做前台执行**，不提供后台任务：

- 模型传 `run_in_background: true` 会被**明确拒绝**并给出替代方案（用 `pwsh` 的后台能力，或 `terminal_open` + `terminal_send`），不会静默退化成前台阻塞调用；
- 超时（`timeoutMs`，默认 120s）到点后用 `taskkill /F /T /PID` 终止**整棵进程树**——Git Bash 是 Cygwin 进程，`child.kill()` 常常杀不掉；
- 结算同时监听 `exit` 与 `close`：被杀的子进程即使不关闭 stdio 管道，调用也会返回；
- 终止请求后 5 秒仍未确认退出，会带着「进程可能仍在运行」的警告返回，而不是无限等待（否则本轮工具调用会一直挂着，用户点取消也排在它后面）；
- 取消（abort）同样走终止进程树，结果标记 `[aborted]`。
## 安全边界

- 命令默认走本插件的执行路径（`node:child_process.spawn`），与原生 shell 工具同权限。
- 当组合里挂载了沙箱策略（`ctx.sandboxPolicy`）且模式不是 `danger-full-access` 时，会先经 `ctx.sandbox.confine()` 拿受限 argv 再执行；拿不到 `ctx.sandbox` 时**拒绝执行**而不是静默降级为无隔离。
- 超时会杀进程树（Windows 用 `taskkill /T /F`），单流输出有字节上限并标注截断。

## 测试

```powershell
node --test test/core.test.mjs   # 17 项：方言分类、翻译层、签名、排名、优化器、失败分类
node test/e2e.mjs                # 真跑 Git Bash 与 PowerShell：路由、降级、遥测、优化器状态
```

E2E 覆盖：POSIX 命令进 Git Bash、PowerShell 原生命令进 PowerShell、强制错方言后降级成功、真实失败不盲目重试（退出码 3 原样返回）、遥测与状态落盘。

## 已知边界

- Linux/macOS 上没有两根独立 worker，`bash` 只会在一个 worker 上跑，路由退化为单路由（仍会记录遥测）。
- 翻译层只处理**单条简单命令**（不做管道/多行/脚本的改写），置信度不足时宁可原样执行并在结果里如实写明，不猜。
- `pwsh` 7 不存在时会自动退到 `powershell.exe`（Windows PowerShell 5.1），结果里的 worker 仍是 PowerShell。
- 原生 `pwsh` 工具与本插件的 `bash` 是两条独立执行路径：前者走 `ctx.shell`（官方沙箱执行器），后者走本插件。若希望单一入口，用 `bash` 并传 `dialect: 'pwsh'`。