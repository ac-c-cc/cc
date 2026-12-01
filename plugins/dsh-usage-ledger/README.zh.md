# dsh-usage-ledger

给 DeepSeek Harness 装一本 **token 费用账本**，两个面：

- **界面**：输入框下方那排统计控件里多一枚「费用 ¥0.0035」，点开就是本会话**费用累计**与**逐轮明细**（每轮费用、token 四桶、缓存命中率、结算价目日期、结束原因）。
- **文件**：每轮（Turn）结束追加一行 JSONL，记录这一轮实际用了哪个模型、四类 token 桶、按当期价目算出的费用、耗时，方便 `jq`／报表／对账。

费用按**价目生效时间**计：每一轮都用「该轮结束那一刻生效的价格」算，调价以后历史轮次会各自按自己的时段重算，不会一辈子锁死一个单价。它不写 Session 日志、不改任何会话状态，卸载后只是不再追加与不再显示。

## 安装

本机 `desktop` profile 已经装好并启用（依赖为 `link:E:/cc/workspace-scripts/dsh-usage-ledger`）。**客户端半边随应用启动装载，装好或改完要重启应用才看得到**（只有 `pnpm run dev:web` 起着的开发环境才能热换）。

其他 profile，或需要重装时，用 CLI：

```powershell
& 'E:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd' plugin --profile <name> add 'E:\cc\workspace-scripts\dsh-usage-ledger'
```

也可以用界面：侧栏 **插件** → **安装** → 粘贴上面的绝对路径。

> `dsh --profile desktop --dump-config` 会被应用拒绝（profile 由 Electron 独占管理），但 `dsh plugin --profile desktop add/remove` 是可用的。
> 安装用的是 `link:` 依赖，**不要删除或移动** `E:\cc\workspace-scripts\dsh-usage-ledger`，否则应用启动时解析不到这个组合包。要换位置就先 `remove` 再在新位置 `add`。

## 底边栏 UI

输入框下面（`conversation.composer.dock`）会多一个控件，`data-composer-stat="usage-ledger"`：

```
● 费用 ¥0.0035
```

点开是本会话面板：

- 顶部：`本会话费用` + 合计；下面一行是本会话的 token 四桶。
- 列表：**最近 20 轮**，新的在上。每行左边是 `第 N 轮 · ¥0.0035`，右边是 `31.6k tok · 缓存 92% · 价目 2026-10-01 · completed`。
- 没配价目、或者这一轮跨了多个模型时，那一行显示 `—`，面板底部会写清「N 轮未计价」；**不猜、不拿别的模型单价代替**。
- Escape 或点面板外关闭；`aria-haspopup="dialog"` / `aria-expanded` / `role="dialog"` 都在。

数据不走客户端折算：Host 侧注册一个客户端可见的会话投影 `usageLedger`（`stateVersion: 2`），投影状态里只有 token，**费用在 `wire.view` 里按当前价目表实时算**。所以改价目只影响显示、不改历史日志；重启后所有保留的轮次都按新表重算。

## 价目与费用（价格波动）

`config.prices` 按 `provider/model` 配，每个路由可以是**一个价目**，也可以是**一串带生效时间的价目**：

```yaml
- id: usage-ledger
  name: dsh-usage-ledger
  config:
    prices:
      local-proxy/deepseek-v4.1-flash-1017:
        currency: CNY            # 可省，默认 CNY
        # 2026-10-01 起的新价格，旧的自动作废
        - from: '2025-06-01'
          input: 0.5             # 元 / 百万 token，未命中缓存的输入
          cacheRead: 0.05        # 元 / 百万 token，缓存命中
          cacheWrite: 0.5        # 元 / 百万 token，缓存写入
          output: 2              # 元 / 百万 token，输出
        - from: '2026-10-01'
          input: 0.8
          cacheRead: 0.08
          cacheWrite: 0.8
          output: 3.2
```

规则：

- 生效区间 `from <= 该轮结束时间 < until`；`until` 可不写（一直有效），`from` 也可不写（从纪元起有效，等价于单档价）。
- `from` / `until` 接受 `YYYY-MM-DD` 或完整 ISO 时间，也接受毫秒时间戳。**按你的本地时区解析**——写日期时建议直接写 `YYYY-MM-DD`，含义就是当天 0 点。
- 一轮结束时间落在任何档位之外（早于第一档）→ 该轮不计价，显示 `—`。
- 一轮跨了多个路由（中途换过模型）→ 无法用单一价目证明，不计价，`routes` 里保留路由供事后对账。
- 只配价格、不配 `currency` 时按 CNY 记；未知币种照样显示代码前缀。
- 价目写错（缺字段、负数、`until <= from`、日期解析不了、错键名）会在加载时报错，不会静默按 0 计。

改完价目**重启应用**即生效（宿主配置在启动时组合）。

> 走免费额度/代金券时，阿里云实际扣费为 0，但插件给的是「按价目估算的应付金额」；要看真实扣费以控制台账单为准。

## 账本

默认写入 `~/.dsh/usage/token-ledger.jsonl`（即 `C:\Users\<你>\.dsh\usage\token-ledger.jsonl`），目录会自动创建。真实样例：

```json
{"at":"2026-10-21T09:11:45.352Z","session":"session-7bfcbc46-6c65-4644-b129-de29305326e0","cwd":"E:\\cc","origin":null,"turn":1,"reason":"completed","routes":["local-proxy/deepseek-v4.1-flash-1017"],"tokens":{"uncachedInput":4980,"cacheRead":5120,"cacheWrite":0,"output":54,"reasoning":null,"total":10154},"cost":{"amount":0.0037,"currency":"CNY","priceFrom":"2026-10-01T00:00:00.000Z"},"durationMs":2309}
```

| 字段 | 含义 |
|---|---|
| `session` | 会话 id（子代理会话是它自己的 id） |
| `cwd` / `origin` | 会话工作目录；子代理会带 `"origin":"subagent"` |
| `turn` / `reason` | 轮次序号；结束原因 `completed` / `aborted` / `blocked` / `error` / `max-tokens` / `interrupted` / `forked` |
| `routes` | 本轮实际路由到的 `provider/model`；换过模型就是多个 |
| `tokens.uncachedInput` | 未命中缓存的输入 |
| `tokens.cacheRead` / `tokens.cacheWrite` | 缓存读 / 写 |
| `tokens.output` | 输出（`reasoning` 已含在 output 内，单列仅供参考） |
| `tokens.total` | 四桶之和 |
| `cost` | 写入那一刻按当期价目算出的 `{amount, currency, priceFrom}`；不可证明时为 `null` |
| `durationMs` | 本轮墙钟时长 |

速查：

```powershell
# 今天的费用合计
Get-Content "$env:USERPROFILE\.dsh\usage\token-ledger.jsonl" |
  ConvertFrom-Json | Where-Object { $_.at -like '2026-10-21*' -and $_.cost } |
  ForEach-Object { $_.cost.amount } | Measure-Object -Sum
```

> 日志里的 `cost` 是写入时的快照；改了价目不会改历史行。要按新价重算历史，用 `tokens` 与 `routes` 自己乘——界面里的数字就是这么算的。

## 配置

在 profile 的 `cordis.patch.yml` 里按 id 覆盖（`id: usage-ledger`，`name: dsh-usage-ledger`）：

```yaml
- id: usage-ledger
  name: dsh-usage-ledger
  config:
    path: '~/.dsh/usage/token-ledger.jsonl'   # 绝对路径或 ~ 开头；相对路径按主目录解析
    includeSubagents: true                     # 子代理会话的轮次是否记账
    includeZeroTurns: false                    # 没调模型的轮次是否留空行
    log: true                                  # 每轮在宿主日志里打一行摘要（含费用）
    prices: { ... }                            # 见上一节
```

## 边界

- 只统计 provider 真的上报了 usage 的结算；provider 不报 usage 的轮次不记账（不估）。
- 一轮里被重试的尝试按“后者取代前者”计一次，不会重复累加。
- 界面只保留最近 20 轮（文件里有全部）；投影状态是可 JSON 序列化的，宿主缓存会 checkpoint 它。
- 改投影字段或折算语义时要同步 bump `stateVersion`（现在是 2），否则旧 checkpoint 会被当成新语义。
- 不是 Session 日志的一部分：删掉文件不影响会话；删掉插件只停记账与显示。
- Node 运行时由宿主提供，本包运行时零依赖；客户端半边只 `require('react')`，不 import 任何 Harness Client 包。

## 开发

```powershell
node --test test/usage-ledger.test.mjs test/client.test.mjs
```

30 项：宿主半边用假的 cordis context 喂合成 `session/event`（多步求和、重试替换、流式 usage 回退、坏数据拒绝、子代理过滤、单档/多档价目、跨档重算、`until` 边界、早于首档不计价、坏价目拒绝、路径不可写不炸、投影逐轮行/JSON 往返/忽略事件不重发/坏 checkpoint 拒绝/20 行上限）；客户端半边用假的 `window.__ModuleLoader__` + 假 `react` 装载 `client.js`，验清单字段、slot 注册、渲染树里的金额与 token 细节、未计价轮显示 `—`、以及空会话兜底。