# dsh-session-delete-local

> 本地合一插件：基于 `@hualiong/dsh-session-delete@0.4.4`（MIT）的精简回收站版，并整合 `dsh-session-tidy`（作者：大肥鲸，MIT）的单轮删除能力。一个插件负责整会话删除与单轮删除，不再需要同时安装 `dsh-session-tidy`。

## 本地安装

通过 DSH 的 **插件 → 添加插件** 添加本目录绝对路径；本机路径为 `E:\cc\plugins\dsh-session-delete-local`。桌面 profile 只安装并链接本目录，不要同时启用旧 `dsh-session-tidy`。

本插件无额外配置项。安装为 `link:` 依赖后不要直接移动目录；需要换位置时先移除原安装，再从新位置添加。

## 功能

- **删除会话**：侧栏会话行 `…` → 「删除会话」，确认后先停止该会话及子代理的运行中任务，再把会话日志、投影缓存、工作区记账与 pin 移入 `$DSH_HOME/session-trash/` 回收站，可在「设置 → 回收站」恢复或彻底删除。
- **删除本轮**：任意已完成轮次尾部有「删除本轮」按钮，确认后从会话日志永久移除该轮的用户消息、步骤、工具调用与回答，后续轮次保留并自动顺延编号；删除前自动停止当前工作并备份原始日志到 `$DSH_HOME/session-tidy-backups/`，写后经宿主 Session 重放校验。
- 删除单轮是日志改写而非回收站删除，**不可通过回收站恢复**；只移除日志事件，不清理附件、spill 文件或子代理会话。
- 单轮删除成功后只对当前 Session 做原位 `resync()`：不调用整表 `sessions.refresh()`、不 `clearMain/openSession`，侧栏不重排、主视图不重挂。重同步前保存对话滚动位置，若用户此前已加载更早历史页则用 `session.loadOlder()` 补回并恢复原偏移（文档变短时只钳制到新底部）；底部位置直接沿用原生尾随，中间位置只需数帧确认，不再等待长时间稳定。
- **速度**：重写日志时使用带校验和的 zstd 1 级压缩；写后以“落盘字节与已验证产物逐字节一致”代替再次全量解码/重放，失败仍回滚原文。这样在约 1.1 万事件、4MB 级日志上 Host 重写耗时从约 685ms 降到约 506ms，客户端原位重载另约 0.1–0.3s。
- 单轮删除的日志改写在宿主侧原子执行，校验/重写/重放出错会回滚原日志；分叉会话、正在运行的轮次及存在无法安全重映射的后续压缩等记录时会拒绝删除并保持原样。
- 单轮删除会对账后续事件引用：`sourceEventSeqs`、`surfaceOp`、`headerSeq`、`throughSeq`、`messageSeqs` 以及翻译插件的 `plugin:translator/result.data.requestSeq`；现在会按删除区间正确重映射，真正指向被删事件的引用仍会被安全拒绝。
- 整会话删除的客户端入口仍为会话行菜单；单轮删除入口为轮次尾部；二者共用同一确认弹层与错误反馈。

## 文件

- `src/index.js`：Host — 整会话回收站删除/恢复/彻底清理、HTTP 路由。
- `src/turn-delete.js`：Host — 单轮删除、重放校验、原子改写。
- `host/log.js`、`host/delete-session.js`：从 `dsh-session-tidy` 并入的日志重映射与会话辅助（MIT，见 `LICENSE.dsh-session-tidy`）。
- `src/client.js`：Web 客户端 — 会话菜单项、轮次尾部按钮、共用的确认弹窗、回收站设置页。
- `host/log.test.mjs`：单轮删除逻辑的合成回归测试；真实样本测试在缺少私有 fixture 时跳过。

## 接口

- `POST /__session-delete/delete`：整会话移入回收站。
- `POST /__session-delete/delete-turn`：删除单轮（JSON `{sessionId, turn}`，并带 `x-dsh-session-delete: delete-turn` 确认头）。
- `GET /__session-delete/trash/list`、`POST /__session-delete/trash/restore`、`POST /__session-delete/trash/purge`、`POST /__session-delete/trash/clear`：回收站操作。

## 兼容与测试

避免引用旧 `dsh-session-tidy` 插件；桌面 profile 只安装并链接本目录。客户端只使用宿主 `react`，不引入 npm 客户端依赖；宿主文件使用 Node 内置 `zlib` 的 zstd 能力。

本机宿主测试：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE --test host/log.test.mjs
```

具备 Node zstd 支持的开发环境也可直接运行：

```powershell
node --test host/log.test.mjs
```

缺少私有 `.refs/test-data/sample.jsonl.zstd` 时，真实样本用例会明确跳过，合成日志回归用例仍会执行；不要把跳过误记为真实样本验证通过。
