# cc

本机（Windows）上与 DeepSeek Harness（DSH）相关的、可复用的脚本与自写插件。

## 插件区域

每个本地插件在 `plugins/<插件名>/` 下独占一个目录；源码、测试和静态资源跟随插件，运行缓存与会话数据不放进仓库。

| 区域 | 目录 | 用途 |
|---|---|---|
| 用量与费用 | [`plugins/dsh-usage-ledger/`](plugins/dsh-usage-ledger/) | 逐轮 token/费用账本、本会话面板、设置页「总账本」、SSE 变更推送 |
| 会话管理 | [`plugins/dsh-session-delete-local/`](plugins/dsh-session-delete-local/) | 侧栏删除会话（含子代理）并移入回收站，可恢复或彻底删除 |
| 模型兼容 | [`plugins/dsh-effort-shim/`](plugins/dsh-effort-shim/) | 把模型不支持的推理强度转为声明默认值，修复恢复会话报错 |
| Shell 执行 | [`plugins/dsh-shell-router/`](plugins/dsh-shell-router/) | Windows PowerShell/Git Bash 方言感知路由、降级重试与遥测 |
| 跨智能体回忆 | [`plugins/dsh-bridge-recall/`](plugins/dsh-bridge-recall/) | 只读 tool：按需查本机 Function bridge 的其他智能体历史片段 |

> `dsh-shell-router` 和 `dsh-bridge-recall` 的开发工作副本仍分别在 `workspace-scripts/` 与 Function 仓库；桌面 profile 当前也仍 link 到那里。`plugins/` 里是收进 cc 的源码版本，修改任一副本后需要手动同步。

## 用量与费用：`plugins/dsh-usage-ledger`

DSH 的逐轮费用账本插件（v0.5.2）：

- **底边栏**：输入框下方的「费用」胶囊显示本会话累计金额，点开是逐轮明细（金额、token、缓存命中率、价目日期、结束原因）。
- **设置 → 总账本**：账本页图标、按会话汇总全部历史消耗、逐会话展开到每一轮；已不存在的会话归入「已删除」栏。页面通过 SSE 实时接收新账本行/标题/会话列表变更并自动刷新，也可手动刷新。手动刷新时按钮切换为三字「刷新中」、宽度由 50px 平滑过渡到 62px，带呼吸动画、按压缩放和悬停/焦点反馈，结果至少展示 520ms 避免瞬间闪回。
- **标题缓存**：`~/.dsh/usage/token-ledger.titles.json` 是派生的会话标题索引；/ledger 不再同步回放所有会话日志，冷缓存先显示短会话 id，后台补齐标题后经 SSE 刷新。热打开约 20ms 级。
- **文件**：每轮结束向 `~/.dsh/usage/token-ledger.jsonl` 追加一行；费用按每轮结束时刻生效的价目档位计算，改价后历史轮次自动重算。
- **配置**：profile 的 `cordis.patch.yml` 可覆盖 `prices`、`path`、`includeSubagents` 等配置。

```powershell
dsh plugin --profile desktop add E:\cc\plugins\dsh-usage-ledger
cd plugins/dsh-usage-ledger
node --test test/usage-ledger.test.mjs test/client.test.mjs test/report.test.mjs
```

47 项测试：账本事件折叠/多步求和/重试替换/坏数据拒绝、投影状态与缓存、分档与改价重算、总账本聚合与已删除归档、标题缓存冷热路径、SSE 变更推送、客户端底边栏与总账本视图/图标/箭头，以及刷新按钮三字状态、宽度过渡与动效。

### 计价配置示例（profile 的 `cordis.patch.yml`）

```yaml
- id: usage-ledger
  name: dsh-usage-ledger
  config:
    prices:
      local-proxy/deepseek-v4.1-flash-1017:
        currency: CNY
        input: 2          # 元 / 百万 token：输入（缓存未命中）
        cacheRead: 0.04   # 输入（缓存命中）
        cacheWrite: 0
        output: 8
```

需要保留历史价格时把单个价格改成带 `from` / `until` 的档位列表。

## 其他本地插件

- [`dsh-session-delete-local`](plugins/dsh-session-delete-local/README.md)：v0.4.4-local.1，本地精简分支；无第三方依赖，不改上游。
- `dsh-effort-shim`：v0.1.0，无 `engines.dsh` 上限；自动把 `auto` 等不支持的 `reasoning_effort` 降到模型声明的默认档位。
- `dsh-shell-router`：v0.1.1，提供 `bash` 工具（方言路由、失败翻译降级）与 `shell_routes` 诊断工具。
- `dsh-bridge-recall`：v0.1.0，提供 `bridge_recall` 只读按需召回工具；默认访问 `http://127.0.0.1:8765/v2/recall`。

每个插件的安装路径/配置细节见其自己的 README 或 `cordis.patch.yml`。本机以 `link:` 方式安装的插件，源码目录不要随意移动或删除。

## 说明

- 仓库只收录可公开的源码；含本机凭据、Cookie、会话记录与诊断报告的材料不入库（见 `.gitignore`）。
- `reports/`、`tools/`、`trae-credits/` 等本机材料不在版本库内。
