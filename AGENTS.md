# AGENTS.md

## 硬边界与术语真源

- **定位**：面向本机多终端（`agy cli`、`agy app`、`codex cli`）与多托管平台（GitHub / 自建 Gitea / 纯本地目录）的异步多代理协调器。
- **术语真源**：所有设计、代码标识符、接口、看板与文档必须严格沿用 [GLOSSARY.md](GLOSSARY.md) 原生术语（`Source`、`Trigger`、`Thread`、`Channel`、`Policy`、`Eval`、`Decision`、`Mandate`、`Ticket`、`Assignment`、`Executor`、`Router`、`Coordinator`、`Worker`、`Watchdog`、`Outbox`、`Report`、`Attention`），禁止另造同义替代词。
- **内核禁区**：不得改动 `vendor/deepseek/core/` 内核边界，仅修改当前工单授权路径内的文件。

## 工程与校验命令

- 语义分支（`feat/<slug>`、`fix/<slug>`、`docs/<slug>`、`refactor/<slug>`）+ 精确路径暂存（`git add -- <files>`）+ Conventional Commits 提交；并发改码使用独立 `git worktree` 隔离，按 `origin` 自动路由 `gh` 或 `tea` 发起 PR。
- 类型与端到端校验：`npm run typecheck && npm run verify`。

## Agent skills

- Issue tracker: `docs/agents/issue-tracker.md` (`.scratch/`)
- Triage labels: `docs/agents/triage-labels.md`
- Domain docs: `docs/agents/domain.md` (`GLOSSARY.md`, `docs/adr/`)
