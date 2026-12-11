# AGENTS.md

## 项目概况

- **定位**：面向本机多终端（`agy cli`、`agy app`、`codex cli`）与多托管平台（GitHub / 自建 Gitea / 纯本地目录）的异步 AI 领班协调器。
- **技术栈**：Node.js `>= 24.0.0`（原生 `node:sqlite` + TypeScript）、零外部依赖内核 `vendor/deepseek/core/`（衍生自 MIT 许可的 `deepseek-ai/dsh-superagent-prototype`）。
- **术语真源**：所有设计、代码标识符、接口、看板与文档必须严格沿用 [GLOSSARY.md](GLOSSARY.md) 中的 Super-agent 原生术语（`Source`、`Trigger`、`Thread`、`Channel`、`Policy`、`Eval`、`Decision`、`Mandate`、`Ticket`、`Assignment`、`Executor`、`Router`、`Coordinator`、`Worker`、`Watchdog`、`Outbox`、`Report`、`Attention`），禁止另造同义替代词。

## 工程与 Git 交付约定

- 仅修改当前工单授权路径内的文件，不得改动 `vendor/deepseek/core/` 内核边界。
- 变更完成并验证通过后，按语义分支（`feat/<slug>`、`fix/<slug>`、`docs/<slug>`、`refactor/<slug>`）+ 精确路径暂存（`git add -- <files>`）+ Conventional Commits 规范提交；并发改码使用独立 `git worktree` 隔离，并根据仓库 `origin` 分别路由 `gh`（GitHub）或 `tea`（Gitea）发起 PR。
- 类型校验命令：`./node_modules/.bin/tsc -p tsconfig.json --noEmit`。

## Agent skills

### Issue tracker

Local markdown files in `.scratch/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Canonical five-role triage vocabulary in `docs/agents/triage-labels.md`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at repo root). See `docs/agents/domain.md`.
