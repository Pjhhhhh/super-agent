# AGENTS.md

面向 macOS 本机三端（`agy cli`、`agy app`、`codex cli`）与双托管平台（GitHub / Gitea）的异步多代理协调器。

## 方案依据（Codex 与 AGY）

所有 Super Agent 方案统一以 [DeepSeek 原设计稿](docs/references/super-agent-design-original.txt)为首要设计依据，以 [DeepSeek 官方 GitHub 原型](https://github.com/deepseek-ai/dsh-superagent-prototype)的设计文档、源码和测试为实现依据。

1. 制定或审查方案时，先读原稿相关章节，区分设计目标、实验结果与开放问题。[工程对照笔记](docs/references/super-agent-design-exploration.md)用于定位本项目的对应实现。
2. 按[本仓库固定的上游版本](vendor/deepseek/README.md)核对相关文档、源码和测试。原稿与公开原型有差异时，保留原稿目标，说明原型覆盖范围和本地适配理由。
3. 逐项列出原稿章节、上游实现依据、本地满足情况和可观察的验收条件。未核实的标为待验证，与现有 ADR 冲突的明确指出。
4. 原稿、上游实现或用户已确认的决定能回答的问题，直接沿用。技术疑点先在授权范围内验证，只向用户询问仍需决定的取舍。

## 硬边界

- **术语真源**：所有代码标识符、接口、看板与文档必须沿用 [GLOSSARY.md](GLOSSARY.md) 原生术语，禁止另造同义词。
- **内核禁区**：禁止修改 `vendor/deepseek/core/`，仅改动当前工单授权路径。
- **并发与交付**：同仓并发写必须隔离 `git worktree`；按 `origin` 自动路由 `gh` 或 `tea` 创建 PR。
- **校验门禁**：改动后必须通过 `npm run typecheck && npm run verify`。

## 领域文档与跟踪索引

- 领域词汇与架构决策：[GLOSSARY.md](GLOSSARY.md)、[docs/adr/](docs/adr/)（规则见 [docs/agents/domain.md](docs/agents/domain.md)）
- 本地 Issue 跟踪：`docs/agents/issue-tracker.md`（`.scratch/`）与 `docs/agents/triage-labels.md`
