# AGENTS.md

面向 Antigravity（`agy app`、`agy cli`）与 Codex（`codex cli`）的 macOS 本地 Super-agent，统一协调前台连续交互、后台多任务并行执行与代码仓按需交付。

## 方案依据（Codex 与 AGY）

方案以 [DeepSeek 原设计稿](docs/references/super-agent-design-original.txt)为设计依据，以 [DeepSeek 官方原型](https://github.com/deepseek-ai/dsh-superagent-prototype)（仓库固定版本见 [vendor/deepseek/README.md](vendor/deepseek/README.md)）的文档、源码与测试为实现依据，并通过 [工程对照笔记](docs/references/super-agent-design-exploration.md)定位本地实现。

1. 制定或审查方案前，先核对原稿对应章节与上游实现，区分已落地能力、原型差异与待验证项；与现有 ADR 冲突时显式标出。
2. 原稿、上游实现或已确认决定可回答的问题直接沿用；仅向用户询问仍需拍板的取舍。

## 硬边界

- **开发路线**：动手前必须先读 [docs/ROADMAP.md](docs/ROADMAP.md) 及其中“当前层”任务卡，只做当前层任务卡列出的事；新功能或范围变化须先写入路线并经用户确认。主入口为 AGY App，暂缓功能经 `features` 开关关闭而不删除。
- **术语真源**：所有代码、接口、看板与文档必须沿用 [GLOSSARY.md](GLOSSARY.md) 原生术语，禁止另造同义词。
- **内核禁区**：禁止修改 `vendor/deepseek/core/`。
- **并发与交付**：同仓并发写必须隔离 `git worktree`；需要远端 PR 交付时按 `origin` 自动路由 `gh` 或 `tea` 创建 PR。
- **校验门禁**：改动后必须通过 `npm run check && npm run verify`（先运行 `npm run hooks:install` 启用 `.githooks/` 自动门禁）；文档改动后须运行 `npm run check` 与 `node --import tsx --test verification/repo-invariants.test.ts`。

## 验证纪律

1. **真样本优先**：宿主转录（`transcript.jsonl` / `transcript_full.jsonl`）、配置与 Hook 载荷解析必须使用脱敏真实宿主产物夹具（`verification/fixtures/`），禁止仅凭手写理想 JSON 结案。
2. **全链路不插桩**：修复业务链路缺陷时，回归测试必须从外部真实入口触发完整状态迁移，禁止在测试中手工 `store.saveDoc(...)` 跳过故障发生段。
3. **成对写对抗反例**：模型证明、权限审批、跨窗隔离与并发租约改动必须附带必败反例（同转录换错子模型必拒、否定词必拒、接管后 `v1/v2` 必覆盖、跨窗多轮仍受限）。
4. **先红后绿 + 真实宿主门禁**：真实故障先写复现用例确认失败，修复变绿后再执行 `.agents/skills/verify-super-agent/scripts/run-scenario.mjs` 对应场景验收并留存证据；**改动沙箱（`src/adapters/seatbelt.ts`）、Hook（`src/hooks/`、`bin/auto-route-hook.mjs`）或执行适配器（`src/adapters/`）后，必须实跑 `--scenario 03` 与 `--scenario 04 --live-hosts`**。
5. **全量回归留存完整汇总**：执行 `npm run verify:isolated` 必须使用后台运行或 `>= 1200s` 长超时以获取完整汇总（`tests` / `pass` / `fail`），严禁因命令超时截断而仅凭定向用例结案。

## 领域与跟踪索引

- 词汇与架构决策：[GLOSSARY.md](GLOSSARY.md)、[docs/adr/](docs/adr/)（约定见 [docs/agents/domain.md](docs/agents/domain.md)）
- 任务卡跟踪：[docs/agents/issue-tracker.md](docs/agents/issue-tracker.md)（`docs/roadmap/`）与 [docs/agents/triage-labels.md](docs/agents/triage-labels.md)
