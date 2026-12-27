# dsh-usage-ledger-cc

DeepSeek Harness 的逐轮 / 逐 Step token 费用账本。

[独立发布仓库](https://github.com/ac-c-cc/dsh-usage-ledger-cc) · [完整中文说明](README.zh.md) · [包信息](package.json)

> 包名是 `dsh-usage-ledger-cc`；公共 npm 上的裸包名 `dsh-usage-ledger` 属于另一维护者，不是本插件，不要按裸包名安装。

## 安装

一行装好（DSH 直接从 GitHub 拉取，不必先 clone）：

```sh
dsh plugin --profile <name> add github:ac-c-cc/dsh-usage-ledger-cc
```

本仓库内是安装副本，也可以 `dsh plugin --profile <name> add <本目录绝对路径>`；从旧包名升级时先 `remove` 再 `add`。

## 功能

- **本会话费用**：底边栏显示累计金额，展开查看逐轮费用、token、缓存命中率、价目日期与结束原因。
- **总账本**：按会话聚合历史消耗，支持多币种、已删除会话归档、标题缓存、SSE 实时更新和手动刷新。
- **计价**：支持逐 Step 路由、峰谷窗口、 weekdays / excludeDates、调价档位和配置时区；上游真实金额优先。
- **金额语义**：结算时冻结，未计价行可补算；显式开启 `repriceHistory` 才整批重算历史。
- **数据文件**：追加写入 JSONL，增量读取并检测截断、轮转和等长改写，不改写 Session 日志。
- **删除冲减**：会话单轮被安全删除后，账本保留审计记录并从合计中冲减。

## 测试

```powershell
node --test test/usage-ledger.test.mjs test/client.test.mjs test/report.test.mjs
```
