<!-- agent-autopush:begin -->
## 会话结束前：提交并推送

本工作区已绑定 GitHub 仓库 `ac-c-cc/cc`（分支 `main`，remote `origin`）。

每次会话结束前，如 `git status` 有未提交变更：

1. `git add -A && git commit -m "<简述本次变更>"`
2. `git push`（首次或无 upstream 时 `git push -u origin main`）
3. push 被拒（落后远端 / 冲突）时不要 force push，报告用户处理。

标识文件：`.agent-autopush.json`（本机标识，已排除出 git）。
<!-- agent-autopush:end -->

<!-- pre-push-gate:begin -->
## 推送前审核

本仓库带一个 `pre-push` 钩子（`.githooks/pre-push`），首次克隆后执行一次：

```sh
git config core.hooksPath .githooks
```

它拦下：非快进推送（禁止 force push）、`.exe`/`.dll`/`.bak`/`.log`/`.env`/私钥类文件、单文件超过 1 MB、疑似密钥内容（`sk-`、`ghp_`、`AKIA`、私钥头、明文 password/token）。

临时绕过：`SKIP_PRE_PUSH=1 git push`。
<!-- pre-push-gate:end -->
