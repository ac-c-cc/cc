# cc

本机（Windows）上与 DeepSeek Harness（DSH）相关的、可复用的脚本与自写插件。

## 目录

```
plugins/
  dsh-usage-ledger/     # 按轮计费 / 用量账本（自写）
```

## `plugins/dsh-usage-ledger`

DSH 的**按轮费用账本**插件（v0.3.0）：

- 宿主半身（`lib/index.js`）订阅会话事件，每轮结束落一条 JSONL：token 分桶、路由、轮次、结束原因、耗时，以及**按价目折算的费用**；
- 客户端半身（`client.js`）在输入框底边栏加一个「费用」控件：平时显示本会话累计金额，点开是逐轮明细（金额 + token + 缓存命中率 + 结束原因）；
- 价目按「生效时间档位」组织（`from` / `until`），每轮按该轮结束时刻生效的价格计价；改价后历史轮次自动按当时价格重算 —— `cost` 不进投影状态，就是为了这个；
- 数据落在 `~/.dsh/usage/token-ledger.jsonl`；价目与行为通过 profile 的 `cordis.patch.yml` 覆盖插件 `config`（`prices`、`path` 等）。

### 安装

```powershell
# 本机是 link 安装：改源码即时生效，改完重启 DSH 即可
dsh plugin --profile desktop add E:\cc\plugins\dsh-usage-ledger
```

> 以 `link:` 方式安装后，**源码目录不要移动或删除**，否则 profile 里的依赖链接会断。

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

需要保留历史价格时把单个价格改成档位列表：

```yaml
      local-proxy/deepseek-v4.1-flash-1017:
        - from: '2025-06-01'
          input: 2
          cacheRead: 0.04
          cacheWrite: 0
          output: 8
        - from: '2026-11-01'
          input: 2.5
          cacheRead: 0.05
          cacheWrite: 0
          output: 10
```

### 自测（不需要 DSH 运行）

```powershell
cd plugins/dsh-usage-ledger
node --test test/usage-ledger.test.mjs test/client.test.mjs
```

30 项：价目分档/边界、改价重算、未计价轮次、投影状态、客户端渲染与排序。

## 说明

- 仓库只收录可公开的源码；含本机凭据、Cookie、会话记录与诊断报告的材料不入库（见 `.gitignore`）。
- `reports/`、`tools/`、`trae-credits/` 等本机材料同样不在版本库内。