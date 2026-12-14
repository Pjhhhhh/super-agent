# AGENTS.md

面向 macOS 本机三端（`agy cli`、`agy app`、`codex cli`）与双托管平台（GitHub / Gitea）的异步多代理协调器。

## 方案依据（Codex 与 AGY）

方案以 [DeepSeek 原设计稿](docs/references/super-agent-design-original.txt)为设计依据，以 [DeepSeek 官方原型](https://github.com/deepseek-ai/dsh-superagent-prototype)（仓库固定版本见 [vendor/deepseek/README.md](vendor/deepseek/README.md)）的文档、源码与测试为实现依据，并通过 [工程对照笔记](docs/references/super-agent-design-exploration.md)定位本地实现。

1. 制定或审查方案前，先核对原稿对应章节与上游实现，区分已落地能力、原型差异与待验证项；与现有 ADR 冲突时显式标出。
2. 原稿、上游实现或已确认决定可回答的问题直接沿用；仅向用户询问仍需拍板的取舍。

## 硬边界

- **术语真源**：所有代码、接口、看板与文档必须沿用 [GLOSSARY.md](GLOSSARY.md) 原生术语，禁止另造同义词。
- **内核禁区**：禁止修改 `vendor/deepseek/core/`。
- **并发与交付**：同仓并发写必须隔离 `git worktree`；按 `origin` 自动路由 `gh` 或 `tea` 创建 PR。
- **校验门禁**：改动后必须通过 `npm run typecheck && npm run verify`。

## 领域与跟踪索引

- 词汇与架构决策：[GLOSSARY.md](GLOSSARY.md)、[docs/adr/](docs/adr/)（约定见 [docs/agents/domain.md](docs/agents/domain.md)）
- 本地 Issue 跟踪：[docs/agents/issue-tracker.md](docs/agents/issue-tracker.md)（`.scratch/`）与 [docs/agents/triage-labels.md](docs/agents/triage-labels.md)
