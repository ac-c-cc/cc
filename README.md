# cc

本机（Windows）上与 DeepSeek Harness（DSH）相关的、可复用的脚本与自写插件。

## 目录分区

仓库根只保留 Git / 代理入口文件（`.gitignore`、`.agent-autopush.json`、`AGENTS.md`、`README.md`）和以下分类目录；原先散落在根目录的文档、脚本、日志与临时文件已按类别归位。

| 目录 | 存放内容 | 版本库 |
|---|---|---|
| [`plugins/`](plugins/) | 自写 DSH 插件源码，内部每个插件一个独立目录 | 入库 |
| [`docs/`](docs/) | 操作卡（`开始这里.md`）、后台优化报告、DSH Cookie 问题笔记等本机文档 | 本机忽略 |
| [`scripts/`](scripts/) | 独立维护脚本（目前有 `fix-dsh-cookies.cmd`） | 本机忽略 |
| [`logs/`](logs/) | 本机运行日志（如 `debug.log`） | 本机忽略 |
| [`tmp/`](tmp/) | 临时分析脚本、asar 解包结果与一次性产物；可安全清理 | 本机忽略 |
| [`tools/`](tools/) | 后台优化、游戏模式、视频摘要等本机工具集 | 本机忽略 |
| [`reports/`](reports/) | 本机硬件/进程审计与复核输出 | 本机忽略 |
| [`FA507UV-color-fix-20261017/`](FA507UV-color-fix-20261017/) | 2026-10-17 屏幕偏黄排查项目（自带 docs/logs/scripts 等子区） | 本机忽略 |
| [`trae-credits/`](trae-credits/) | 独立 Git 仓库的本地克隆 | 本机忽略（有自己的 `.git`） |
| [`workspace-scripts/`](workspace-scripts/) | 另一独立 Git 仓库（含它的脚本与 `dsh-shell-router` 开发副本） | 本机忽略（有自己的 `.git`） |

根目录的 `.git/`、`.agents/` 是 Git 和代理工作树元数据；不要移动。新根目录约定是：不再往 `E:\cc\` 根直接放散落文件，先按上表选择目录。

## 插件区域

每个本地插件在 `plugins/<插件名>/` 下独占一个目录；源码、测试和静态资源跟随插件，运行缓存与会话数据不放进仓库。

| 区域 | 目录 | 用途 |
|---|---|---|
| 用量与费用 | [`plugins/dsh-usage-ledger/`](plugins/dsh-usage-ledger/) | 逐轮 token/费用账本、本会话面板、设置页「总账本」、SSE 变更推送 |
| 会话管理 | [`plugins/dsh-session-delete-local/`](plugins/dsh-session-delete-local/) | 合一插件：侧栏删除会话（含子代理）并移入回收站/恢复；已完成轮次「删除本轮」永久移除单轮并顺延编号 |
| 模型兼容 | [`plugins/dsh-effort-shim/`](plugins/dsh-effort-shim/) | 把模型不支持的推理强度转为声明默认值，修复恢复会话报错 |
| Shell 执行 | [`plugins/dsh-shell-router/`](plugins/dsh-shell-router/) | Windows PowerShell/Git Bash 方言感知路由、降级重试与遥测 |
| 跨智能体回忆 | [`plugins/dsh-bridge-recall/`](plugins/dsh-bridge-recall/) | 只读 tool：按需查本机 Function bridge 的其他智能体历史片段 |

> `dsh-shell-router` 和 `dsh-bridge-recall` 的开发工作副本仍分别在 `workspace-scripts/` 与 Function 仓库；桌面 profile 当前也仍 link 到那里。`plugins/` 里是收进 cc 的源码版本，修改任一副本后需要手动同步。

## 用量与费用：`plugins/dsh-usage-ledger`

DSH 的逐轮 / 逐 Step token 费用账本插件（v0.7.1）：

- **底边栏**：输入框下方的「费用」胶囊显示本会话累计金额，点开是逐轮明细（金额、token、缓存命中率、价目日期、结束原因）；累计覆盖本会话全部已结算轮次，明细取最近 20 轮，多币种分列。
- **设置 → 总账本**：账本页图标、按会话汇总全部历史消耗、逐会话展开到每一轮；已不存在的会话归入「已删除」栏。页面通过 SSE 实时接收新账本行/标题/会话列表变更并自动刷新，也可手动刷新。手动刷新时按钮切换为三字「刷新中」、宽度由 50px 平滑过渡到 62px，带呼吸动画、按压缩放和悬停/焦点反馈，结果至少展示 520ms 避免瞬间闪回。
- **标题缓存与增量读取**：`~/.dsh/usage/token-ledger.titles.json` 是派生的会话标题索引；/ledger 不再同步回放所有会话日志取标题，冷缓存先显示短会话 id，后台补齐标题后经 SSE 刷新。`token-ledger.jsonl` 由 append-only 增量缓存读取（只解析新增字节，半行等待下次补齐，同一次请求里对账与报表复用快照）。
- **计价与文件**：每轮结束向 `~/.dsh/usage/token-ledger.jsonl` 追加一行，记录 `steps`（每个 Step 的结算时间、路由、四桶用量，JSONL 为可读对象、投影状态为 6 元紧凑元组）和可选的 `real`（上游真实金额）。多 Step 轮次按每个 Step 自己的结算时刻与路由选档，支持 `daily` 峰谷窗口、带生效时间的调价档位；上游上报 `usage.cost`/`costAmount` 时优先采信并带 `provider: true`，否则按当前价目表估算，长轮次全程不提前舍入。金额**结算即冻结**：改价只影响新结算的轮次，历史金额不变；写入时未配价的 `cost: null` 用当前价目补算，需要整批重算时打开 `repriceHistory: true`。
- **单轮删除冲减**：`dsh-session-delete-local`（已并入原 tidy 单轮能力）删除单轮后，按会话日志中仍存在的 `turn/end` 时间戳对账；被删除的轮次从总费用/token/总轮次扣除，原记录保留并以「已冲减」标注。整会话删除仍归「已删除」栏；`dsh-rewind-plugin` 的回退不冲减。
- **配置**：profile 的 `cordis.patch.yml` 可覆盖 `prices`、`path`、`includeSubagents` 等配置。
- **独立仓库**：[`ac-c-cc/dsh-usage-ledger`](https://github.com/ac-c-cc/dsh-usage-ledger)（v0.7.1，`engines.dsh: >=0.2.2-rc.5`）。本仓库的 `plugins/dsh-usage-ledger` 是 profile `link` 用的安装副本，代码/测试/locale 由 `npm run sync:cc` 镜像；版本号、`keywords`、`scripts` 两份各自维护，改动后跑 `npm run check:cc` 校验。

```powershell
dsh plugin --profile desktop add E:\cc\plugins\dsh-usage-ledger
cd plugins/dsh-usage-ledger
node --test test/usage-ledger.test.mjs test/client.test.mjs test/report.test.mjs
```

75 项测试：账本事件折叠/多步求和/重试替换/坏数据拒绝、投影状态与缓存、分档/峰谷/逐 Step 计价与改价重算、多路由 Step、长轮次一次舍入、上游真实金额优先、紧凑元组与 JSONL `steps` 可读格式、JSONL 增量读取与等长改写检测、总账本聚合与已删除归档、标题缓存冷热路径、SSE 变更推送、客户端底边栏与总账本视图/图标/箭头，刷新按钮三字状态、宽度过渡与动效，以及单轮删除后的同步冲减、审计保留、边车存储与 SSE 通知。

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

- [`dsh-session-delete-local`](plugins/dsh-session-delete-local/README.md)：v0.5.2-local.1，二合一本地插件：整会话移入回收站，单轮删除改写日志（支持 `requestSeq` 重映射、写前备份/写后重放校验）；旧 `dsh-session-tidy` 已并入并卸载。 删除单轮后在当前会话内原位 resync，不刷新侧栏列表、不重开主视图，并保持对话滚动位置（含恢复已加载的更早历史页）。
- `dsh-effort-shim`：v0.1.0，无 `engines.dsh` 上限；自动把 `auto` 等不支持的 `reasoning_effort` 降到模型声明的默认档位。
- `dsh-shell-router`：v0.1.1，提供 `bash` 工具（方言路由、失败翻译降级）与 `shell_routes` 诊断工具。
- `dsh-bridge-recall`：v0.1.0，提供 `bridge_recall` 只读按需召回工具；默认访问 `http://127.0.0.1:8765/v2/recall`。

每个插件的安装路径/配置细节见其自己的 README 或 `cordis.patch.yml`。本机以 `link:` 方式安装的插件，源码目录不要随意移动或删除。

## 说明

- 仓库只收录可公开的源码；含本机凭据、Cookie、会话记录与诊断报告的材料不入库（见 `.gitignore`）。
- `reports/`、`tools/`、`trae-credits/` 等本机材料不在版本库内。