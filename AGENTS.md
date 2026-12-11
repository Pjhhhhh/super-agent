# AGENTS.md

面向 macOS 本机三端（`agy cli`、`agy app`、`codex cli`）与双托管平台（GitHub / Gitea）的异步多代理协调器。

## 硬边界

- **术语真源**：所有代码标识符、接口、看板与文档必须沿用 [GLOSSARY.md](GLOSSARY.md) 原生术语，禁止另造同义词。
- **内核禁区**：禁止修改 `vendor/deepseek/core/`，仅改动当前工单授权路径。
- **并发与交付**：同仓并发写必须隔离 `git worktree`；按 `origin` 自动路由 `gh` 或 `tea` 创建 PR。
- **校验门禁**：改动后必须通过 `npm run typecheck && npm run verify`。

## 领域文档与跟踪索引

- 领域词汇与架构决策：[GLOSSARY.md](GLOSSARY.md)、[docs/adr/](docs/adr/)（规则见 [docs/agents/domain.md](docs/agents/domain.md)）
- 本地 Issue 跟踪：`docs/agents/issue-tracker.md`（`.scratch/`）与 `docs/agents/triage-labels.md`
