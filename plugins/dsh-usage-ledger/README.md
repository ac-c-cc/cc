# dsh-usage-ledger

DeepSeek Harness 的逐轮 / 逐 Step token 费用账本。本目录是 `cc` 中的**本机使用与修改副本**。

> 对外版本已另建独立仓库并接入插件市场。对外安装、发布和兼容性说明以独立仓库与市场页面为准；本文件只导航本地副本，不重复维护对外文档。

## 本地文档

- [完整中文说明](README.zh.md)：本地安装、计价、配置、账本格式、界面与开发测试。
- [package.json](package.json)：本地副本的包信息与版本。
- [cordis.patch.yml](cordis.patch.yml)：默认 bundle 配置。

## 本地使用与修改

- 默认账本写入 `~/.dsh/usage/token-ledger.jsonl`，不会改写 Session 日志。
- 金额默认在每轮结算时冻结；`cost: null` 可补算，只有显式开启 `repriceHistory` 才整批重算历史。
- 本机通过 `link:` 使用本目录时，不要直接移动或删除目录；需要换位置时先移除原安装，再从新位置添加。
- 修改计价语义时，同步检查投影 `stateVersion`、JSONL、详细文档与回归测试。

在插件目录运行本地测试：

```powershell
node --test test/usage-ledger.test.mjs test/client.test.mjs test/report.test.mjs
```
