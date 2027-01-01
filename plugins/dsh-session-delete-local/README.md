# dsh-session-delete-local

> 本地合一插件：基于 `@hualiong/dsh-session-delete@0.4.4`（MIT）的精简回收站版，并整合 `dsh-session-tidy`（作者：大肥鲸，MIT）的单轮删除能力。一个插件负责整会话删除与单轮删除，不再需要同时安装 `dsh-session-tidy`。

## 功能

- **删除会话**：侧栏会话行 `…` → 「删除会话」，确认后先停止该会话及子代理的运行中任务，再把会话日志、投影缓存、工作区记账与 pin 移入 `$DSH_HOME/session-trash/` 回收站，可在「设置 → 回收站」恢复或彻底删除。
- **删除本轮**：任意已完成轮次尾部有「删除本轮」按钮，确认后将该轮的用户消息、步骤、工具调用与回答从会话日志移除，并把删除前的原始日志快照移入 `$DSH_HOME/session-trash/` 回收站；后续轮次保留并自动顺延编号。删除前自动停止当前工作，同时保留 `$DSH_HOME/session-tidy-backups/` 安全备份，写后经宿主 Session 重放校验。
- 单轮删除条目可在「设置 → 回收站」恢复：恢复时把该轮事件插回原位置并还原轮次编号，删除后新增的轮次会保留并自动顺延。若会话在删除后又发生其他改写、无法安全合并，恢复会明确拒绝并保留回收站条目。删除只移除日志事件，不清理附件、spill 文件或子代理会话。
- 单轮删除成功后只对当前 Session 做原位 `resync()`：不调用整表 `sessions.refresh()`、不 `clearMain/openSession`，侧栏不重排、主视图不重挂。重同步前保存对话滚动位置，若用户此前已加载更早历史页则用 `session.loadOlder()` 补回并恢复原偏移（文档变短时只钳制到新底部）；底部位置直接沿用原生尾随，中间位置只需数帧确认，不再等待长时间稳定。
- **速度**：重写日志时使用带校验和的 zstd 1 级压缩；写后以“落盘字节与已验证产物逐字节一致”代替再次全量解码/重放，失败仍回滚原文。这样在约 1.1 万事件、4MB 级日志上 Host 重写耗时从约 685ms 降到约 506ms，客户端原位重载另约 0.1–0.3s。
- 单轮删除的日志改写在宿主侧原子执行，校验/重写/重放出错会回滚原日志；分叉会话、正在运行的轮次及存在无法安全重映射的后续压缩等记录时会拒绝删除并保持原样。
- 单轮删除会对账后续事件引用：`sourceEventSeqs`、`surfaceOp`、`headerSeq`、`throughSeq`、`messageSeqs` 以及翻译插件的 `plugin:translator/result.data.requestSeq`；现在会按删除区间正确重映射，真正指向被删事件的引用仍会被安全拒绝。
- 整会话删除的客户端入口仍为会话行菜单；单轮删除入口为轮次尾部；二者共用同一确认弹层与错误反馈。

## 文件

- `src/index.js`：Host — 整会话回收站删除/恢复/彻底清理、HTTP 路由。
- `src/turn-delete.js`：Host — 单轮删除、回收站快照与恢复、重放校验、原子改写。
- `host/log.js`、`host/delete-session.js`：从 `dsh-session-tidy` 并入的日志重映射与会话辅助（MIT，见 `LICENSE.dsh-session-tidy`）。
- `src/client.js`：Web 客户端 — 会话菜单项、轮次尾部按钮、共用的确认弹窗、回收站设置页。
- `host/log.test.mjs`：单轮删除/恢复逻辑的合成回归测试；真实样本测试在缺少私有 fixture 时跳过。
- `host/turn-trash.test.mjs`：单轮回收站条目落盘、列表、恢复、恢复冲突与彻底删除的集成测试。

## 接口

- `POST /__session-delete/delete`：整会话移入回收站。
- `POST /__session-delete/delete-turn`：删除单轮并移入回收站（JSON `{sessionId, turn}`，并带 `x-dsh-session-delete: delete-turn` 确认头）。
- `GET /__session-delete/trash/list`、`POST /__session-delete/trash/restore`、`POST /__session-delete/trash/purge`、`POST /__session-delete/trash/clear`：回收站操作。

## 兼容与测试

避免与旧 `dsh-session-tidy` 插件同时启用。客户端只使用宿主 `react`，不引入 npm 客户端依赖；宿主文件使用 Node 内置 `zlib` 的 zstd 能力。

```powershell
$env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE --test host/log.test.mjs host/turn-trash.test.mjs
```
