# dsh-usage-ledger

给 DeepSeek Harness 装一本 **token 费用账本**，三个面：

- **底边栏**：输入框下方那排统计控件里多一枚「费用 ¥0.0035」，点开就是本会话**费用累计**与**逐轮明细**（每轮费用、token 四桶、缓存命中率、结算价目日期、结束原因）；累计覆盖全部已结算轮次，明细取最近 20 轮。
- **设置 → 总账本**：带账本页图标，按会话汇总全部历史消耗，可逐会话展开到每一轮；变更通过 SSE 实时推送并自动刷新；已经不存在的会话统一归入「已删除」栏，仍可展开查看逐轮明细。
- **文件**：每轮（Turn）结束追加一行 JSONL，记录这一轮实际用了哪些模型、四类 token 桶、逐 Step 结算时间/路由/用量、费用与耗时，方便 `jq`／报表／对账。

费用按**价目生效时间与峰谷时段**计：多 Step 的一轮按每个 Step 的结算时刻分别选档，金额在每轮结算时冻结；之后改价只影响新结算轮次，未计价行可补算，显式开启 `repriceHistory` 才整批重算历史。上游若直接上报了真实金额则优先采信。它不写 Session 日志、不改任何会话状态，卸载后只是不再追加与不再显示。

## 安装

本机 `desktop` profile 已经装好并启用（依赖为 `link:E:/cc/plugins/dsh-usage-ledger`）。改动 `client.js` 或宿主代码后，可以在插件页重新启用一次让它重组；未生效时重启应用。

其他 profile，或需要重装时，用 CLI：

```powershell
& 'E:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd' plugin --profile <name> add 'E:\cc\plugins\dsh-usage-ledger'
```

也可以用界面：侧栏 **插件** → **添加插件** → 粘贴上面的绝对路径。

> `dsh --profile desktop --dump-config` 会被应用拒绝（profile 由 Electron 独占管理），但 `dsh plugin --profile desktop add/remove` 是可用的。
> 安装用的是 `link:` 依赖，**不要删除或移动** `E:\cc\plugins\dsh-usage-ledger`，否则应用启动时解析不到这个组合包。要换位置就先 `remove` 再在新位置 `add`。

## 底边栏 UI

输入框下面（`conversation.composer.dock`）会多一个控件，`data-composer-stat="usage-ledger"`：

```
● 费用 ¥0.0035
```

点开是本会话面板：

- 顶部：`本会话费用` + 合计（合计覆盖本会话**全部**已结算轮次，不只面板里那 20 行；用了多个币种时按币种分别列出，如 `¥1.2 + $0.3`，不会把不同币种加成一个数）；下面一行是本会话的 token 四桶。
- 列表：**最近 20 轮**明细，新的在上。每行左边是 `第 N 轮 · ¥0.0035`，右边是 `31.6k tok · 缓存 92% · 价目 2026-10-01 · completed`。
- 金额最多显示到 6 位小数（和后端精度一致）：`0.00347` 显示 `¥0.0035`，`0.000036` 显示 `¥0.000036`，不会被四舍五入成一个假的 0。
- 没配价目、某个 Step 的路由缺少价目，或这一轮数据结构损坏时，对应行显示 `—`，面板底部会写清未计价数量；**不猜、不拿别的模型单价代替**。多路由轮次会在各 Step 价目齐全时正常合计。
- Escape 或点面板外关闭；`aria-haspopup="dialog"` / `aria-expanded` / `role="dialog"` 都在。

数据不走客户端折算：Host 侧注册一个客户端可见的会话投影 `usageLedger`（`stateVersion: 5`），投影状态里只有 token 与计价所需的输入，每个 Step 只保留计价必须字段，状态里写成定价元组 `[结算时刻, 路由下标, 未缓存输入, 缓存命中, 缓存写入, 输出]`（reasoning 与单步 total 留在轮级），JSONL 里写成 `{ at, route, tokens }` 便于 `jq`。**费用在每轮结束时算一次并冻结**：之后改价目只影响新结算的轮次，历史金额不会变；只有写入时还没配价目的轮次（`cost: null`）才会用当前价目补算。想把历史整批重算，显式打开 `repriceHistory: true`。视图给客户端的是「按币种汇总的会话合计 + 最近 20 轮明细」，合计覆盖本会话全部已结算轮次，明细只是最近 20 行。

## 设置 → 总账本

设置里新增了「总账本」页（`settings.section`），读取的是整份 JSONL，不再只限当前会话的最近 20 轮。打开速度做过专项优化：报表请求不再同步回放所有会话日志取标题，实测热打开约 **22ms**（接口约 7–10ms），此前约 **570ms**。账本文件的读取是 append-only 增量缓存——只解析上次读完之后新追加的字节，同一次请求里对账与报表复用同一份快照，后台 1.5s 的变更探测和 SSE 刷新也不会把整份文件重读一遍。

- 顶部显示全部费用、总 token 四桶、总轮次、现存/已删除会话数、整体缓存命中率。顶部「总 token」的大号数值把「亿/万」单位单独用 13px 小字显示；界面其余 token 计数也统一写作 `token`。每轮默认展示写入时冻结的 `cost`；只有 `cost: null` 或显式开启 `repriceHistory` 时，才按 JSONL 里的 Step 结算时间与路由、使用当前 `config.prices` 逐 Step 计价（有 `real` 时优先真实金额），和底边栏口径一致。
- **现存会话**按最近记账时间排序：每行显示标题（没有标题时退回短会话 id）、轮次、工作目录、最近时间、费用和 token 数；左侧展开箭头是 18px 描边 SVG（原来的文字小三角改为同尺寸容器），点开后可看该会话的 token 四桶与逐轮明细（每轮的时间、费用、路由、结束原因、耗时、缓存命中率、四桶）。
- **已删除**栏汇总所有当前会话库中已不存在的会话消耗。整栏合计 token/费用，展开后按已删除会话分组，每个会话仍可继续展开到逐轮。判断标准是 `sessionQuery.listSessions()` 里是否还存在这个 id；会话删除后账本行不删除，所以变更推到页面后消耗自动归入这里。
- 设置导航为「总账本」注册了单独的 `settings.section.icon`：一张带横线和两行金额的账本页，描边用 `currentColor`，跟随宿主亮/暗主题，不再回退成默认齿轮。
- **单轮删除同步冲减**：当本地会话删除插件 `dsh-session-delete-local`（已并入原 tidy 单轮能力）删除同一会话中的某一轮时，本插件通过 `sessionPersistence.list()` 的 revision/eventCount/sizeBytes 变化，以及 `session-tidy-backups` 下新出现的备份，识别被改写的会话并只重读该会话日志；按 `turn/end` 时间戳与账本行的 `(session, at, turn, token.total)` 对账。这套判定**不绑定某一个删除插件**：事件数变少、字节数变少，或事件数不变但字节数变化（等长改写）都会触发重读，任何按同样方式改写会话日志的插件都能被冲减。日志中已不存在的轮次写入同目录的 `~/.dsh/usage/token-ledger.voided.json` 冲减边车，不再计入总费用、总 token 与总轮次；会话卡显示「已冲减 N 轮」，展开明细仍保留原记录并弱化为「已冲减」。原始 `token-ledger.jsonl` 不删除也不改写。整会话删除仍归「已删除」栏，不冲减；`dsh-rewind-plugin` 只追加 replace 标记、没有删除 `turn/end`，也不会被冲减。
- **刷新反馈**：手动点「刷新」时按钮文字从二字「刷新」变为三字「刷新中」，按钮宽度从 50px 平滑过渡到 62px；刷新期间带呼吸动画与按压/悬停/焦点反馈，结果至少可见 520ms 再落回「刷新」，不会因为接口只有几毫秒而看不到状态。`prefers-reduced-motion` 下会关闭动效。
- 数据由 Host 的只读已认证路由 `GET /api/usage-ledger/ledger` 提供；它读取 JSONL 聚合，并按冻结、补算或显式重算规则返回金额，不写回日志，也不改会话。页面还在挂载期间订阅 `GET /api/usage-ledger/events`（SSE）：一轮成功写入 JSONL 后立即发送 `change` 失效通知，标题更新同样会通知；SSE 存续期间 Host 每 1.5 秒轻量比对一次现存会话 id，删除会话后发出通知，页面自动重读 `/ledger`。页面卸载即关闭 EventSource，不轮询；「刷新」按钮和窗口重新获得焦点仍作为手动兜底。
- **标题快路径**：会话标题缓存在 `~/.dsh/usage/token-ledger.titles.json`（与账本同目录的派生索引，可删可重建，不是用量数据）。`/ledger` 只读缓存，缺失标题先显示短会话 id，不再等待 `readTitleSnapshots()` 回放整份会话日志；后台预热补齐后写回缓存、通过 SSE 发 `title` 失效通知，页面自动刷新成标题。实时 `session/title` 事件也会更新缓存；已缓存标题的已删除会话会保留名称。

> 已删除会话优先使用标题缓存中的名称；缓存没有标题时，无法再从已删除的会话日志恢复，会用短会话 id 加原记账时间、目录和轮次标识。现存会话会用 `readTitleSnapshots()` 取当前标题。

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
- `from` / `until` 接受 `YYYY-MM-DD` 或完整 ISO 时间，也接受毫秒时间戳。日期边界按下方 `timezone` 配置解析，未配置时使用本机时区；写日期时建议直接写 `YYYY-MM-DD`，含义就是该时区当天 0 点。
- 峰谷/折扣时段：给某一档加 `daily: { from: '00:30', until: '08:30' }`，该档就只在每天这个窗口内生效；同一路由再配一档不带 `daily` 的峰价兜底。带 `daily` 的档优先于不带 `daily` 的档，与列表顺序无关。
- `daily` 允许跨午夜：`from` 晚于 `until` 表示环形窗口（如 `22:00`–`06:00`），区间半开 `[from, until)`，两个方向都不含结束那一分钟。
- 计价时区由 `timezone` 决定（IANA 名称，如 `Asia/Shanghai`），不写则用本机时区；`daily` 窗口、裸日期边界与 `excludeDates` 都按它解析，设置页会显示实际生效的时区。要跨机器对账就把它写死；时区变化会影响后续补算和显式历史重算，不会改写已经冻结的金额。
- 峰时段可以用 `daily.weekdays` 限定周几（1 = 周一 … 7 = 周日），再用 `excludeDates` 列法定节假日（`YYYY-MM-DD`，该时区的日期）——这两项配合就能表达官方「周一至周五 9–12、14–18 为高峰，其余含周末与节假日为空闲」的规则。
- 一轮跨过峰谷或调价边界时按 **Step** 计价：每个 Step 用它结算时刻生效的档位，不会整轮按结束时刻取一档。只有一个 Step 的轮次仍按该轮结束时刻计价。
- 上游若在 `usage` 里直接上报金额（`cost` 数字或 `{ amount, currency }`，或 `costAmount` 数字），账本**优先采信这个真实金额**，返回里带 `provider: true`；价目表估算退为兜底，用于代金券抵扣或上游没上报的轮次。
- 一轮结束时间落在任何档位之外（早于第一档）→ 该轮不计价，显示 `—`。
- 一轮跨了多个路由（中途换过模型）→ 每个 Step 用自己路由的价目分别计价后相加；只有当某个 Step 的路由没配价目时整轮才显示 `—`，`routes` 里保留路由供事后对账。
- 数据完整性优先于凑数：某轮的 `steps` 里只要有一步解析失败，这一轮直接标为数据结构异常并**整轮不计价**（不会拿残余 Step 算出偏低金额），原始行仍留在文件里待修。
- 总账本的增量读取会校验已消费区域的头（512 B）与尾（128 B）指纹：文件被截断、被轮转，或被等长内容原地改写都会立刻丢弃快照重读，不依赖文件大小或修改时间粒度。
- 只配价格、不配 `currency` 时按 CNY 记；未知币种照样显示代码前缀。
- 精度：逐 Step 用未舍入金额累加，整轮最后 `round6` 一次 —— 实测有单轮 114 个 Step 的会话，不会把上百次舍入误差带进合计。
- 实测上游 `usage` 只报 token（`inputTokens`/`outputTokens`/`totalTokens`/`cacheReadTokens`），所以「真实金额」是一条**若上报则采信**的通道；日常仍按价目估算，代金券抵扣期尤其如此。
- 价目写错（缺字段、负数、`until <= from`、日期解析不了、错键名）会在加载时报错，不会静默按 0 计。

改完价目**重启应用**即生效（宿主配置在启动时组合）。

> 走免费额度/代金券时，阿里云实际扣费为 0，但插件给的是「按价目估算的应付金额」；要看真实扣费以控制台账单为准。

## 账本

默认写入 `~/.dsh/usage/token-ledger.jsonl`（即 `C:\Users\<你>\.dsh\usage\token-ledger.jsonl`），目录会自动创建。真实样例：

```json
{"at":"2026-10-21T09:11:45.352Z","session":"session-7bfcbc46-6c65-4644-b129-de29305326e0","cwd":"E:\\cc","origin":null,"turn":1,"reason":"completed","routes":["local-proxy/deepseek-v4.1-flash-1017"],"tokens":{"uncachedInput":4980,"cacheRead":5120,"cacheWrite":0,"output":54,"reasoning":null,"total":10154},"steps":[{"at":"2026-10-21T09:11:43.100Z","route":"local-proxy/deepseek-v4.1-flash-1017","tokens":{"uncachedInput":4980,"cacheRead":5120,"cacheWrite":0,"output":54}}],"cost":{"amount":0.0037,"currency":"CNY","priceFrom":"2026-10-01T00:00:00.000Z"},"durationMs":2309}
```

| 字段 | 含义 |
|---|---|
| `session` | 会话 id（子代理会话是它自己的 id） |
| `cwd` / `origin` | 会话工作目录；子代理会带 `"origin":"subagent"` |
| `turn` / `reason` | 轮次序号；结束原因 `completed` / `aborted` / `blocked` / `error` / `max-tokens` / `interrupted` / `forked` |
| `routes` | 本轮实际路由到的 `provider/model`；换过模型就是多个 |
| `steps` | 每个 Step 的可读计价明细：`{ at, route, tokens }`，用于跨峰谷/调价边界逐 Step 计价；旧记录没有该字段时回退为整轮结束时刻计价 |
| `real` | 上游直接上报的整轮真实金额（各 Step 同币种时汇总）`{ amount, currency, provider: true }`；没有则省略 |
| `cost` | 写入时按当期价目与 Step 结算时刻估算的 `{amount, currency, priceFrom?}`；有 `real` 时优先它并带 `provider: true`；不可证明时为 `null` |
| `tokens.uncachedInput` | 未命中缓存的输入 |
| `tokens.cacheRead` / `tokens.cacheWrite` | 缓存读 / 写 |
| `tokens.output` | 输出（`reasoning` 已含在 output 内，单列仅供参考） |
| `tokens.total` | 四桶之和 |
| `durationMs` | 本轮墙钟时长 |

速查：

```powershell
# 今天的费用合计
Get-Content "$env:USERPROFILE\.dsh\usage\token-ledger.jsonl" |
  ConvertFrom-Json | Where-Object { $_.at -like '2026-10-21*' -and $_.cost } |
  ForEach-Object { $_.cost.amount } | Measure-Object -Sum
```

> 日志里的 `cost` 是写入时的快照；改了价目不会改历史行，界面默认也沿用这个金额。只有 `cost: null` 的未计价行会按当前价目补算；想按新价整批重算历史，显式开启 `repriceHistory: true`，或用 `tokens`、`routes` 与 `steps` 自行对账。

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
- 写入器只从完整的 `turn/start` 开始记账：若插件在某轮进行到一半时才被热重载，会等下一轮开始，避免把不全的用量写成一条看似完整的账本行。
- 底边栏的本会话面板给客户端的是**最近 20 轮明细**，但合计覆盖本会话全部已结算轮次（文件里也是全部）；「设置 → 总账本」读整份文件，同样不受这个限制。投影状态是可 JSON 序列化的，宿主缓存会 checkpoint 它，所以状态里保留的是每轮计价所需的最小字段（token 四桶、`steps`、`routes`、`endedAt`、结束原因、耗时），不做费用折算。`steps` 在投影状态里是 6 元定价元组（约 32 B/步，实测最长 114 步的轮次约 3.6 KB），在 JSONL 里是同字段的可读对象（约 145 B/步），两处都只保留计价必须字段。
- 改投影字段或折算语义时要同步 bump `stateVersion`（现在是 5），否则旧 checkpoint 会被当成新语义。
- 金额采用「结算即冻结」：每轮结束时按当时价目算一次并写入状态与 JSONL，之后改价目只影响新结算的轮次，历史金额不变；`cost: null`（写入时该路由还没配价）仍会用当前价目补算，想整批重算历史就显式打开 `repriceHistory: true`。
- 不是 Session 日志的一部分：删掉文件不影响会话；删掉插件只停记账与显示。
- Node 运行时由宿主提供，本包运行时零依赖；客户端半边只 `require('react')`，不 import 任何 Harness Client 包。

## 开发

```powershell
node --test test/usage-ledger.test.mjs test/client.test.mjs test/report.test.mjs
```

测试覆盖：宿主半边用假的 cordis context 喂合成 `session/event`（多步求和、重试替换、流式 usage 回退、坏数据拒绝、子代理过滤、单档/多档价目、跨档重算、`until` 边界、早于首档不计价、坏价目拒绝、路径不可写不炸、投影逐轮行/JSON 往返/忽略事件不重发/坏 checkpoint 拒绝/20 行上限、半途重载不写部分轮次）；客户端半边用假的 `window.__ModuleLoader__` + 假 `react` 装载 `client.js`，验清单字段、槽位注册、底边栏金额与逐轮细节、未计价显示 `—`、空会话兜底，总账本的会话汇总、已删除归档、展开明细和格式、`token` 文案与小号亿/万单位、18px SVG 展开箭头、导航图标 SVG、推送连接/重连状态；`report.test.mjs` 还覆盖 JSONL 坏行容错、按会话聚合、多币种合计、已删除判定、Host 已认证接口、SSE 首帧、写入后推送 `turn`、标题推送、断开退订，以及标题缓存不阻塞冷打开、后台预热后通过 SSE 刷新、缓存持久化与损坏容错；客户端另验刷新按钮三字状态、62px 宽度、过渡/呼吸动画、无障碍属性与已冲减标记。新测试还覆盖逐 Step 峰谷/调价边界计价、多路由 Step、长轮次一次舍入、上游真实金额优先、投影紧凑元组与 JSONL 可读 steps、等长日志改写的冲减触发、增量 JSONL 缓存只读新字节及总额多币种累计。`report.test.mjs` 同时覆盖缺失时间戳判定、冲减边车往返与损坏容错、会话日志改写后的总账扣减、SSE `voided` 通知。