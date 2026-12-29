# Super Agent 非云端实现与验收状态（单一进度真源）

本文档记录全部 17 项非云端目标按当前 `settings.json` `features` 开关实况的分类与位置。

## 1. 运行环境与状态口径

- **当前主入口**：仅开放 **AGY App**（`agy-app` 前台入口，后台 `Worker` 走 `agy-cli` 执行池 `AgyCliAdapter`）。默认策略 `DEFAULT_AUTO_ROUTE_POLICY.defaultMode === 'passthrough'`。
- **开关状态**：全部 15 个 B/C 类 `features` 键默认为 `false`（代码保留不删除），可在 `~/.config/super-agent/settings.json` 按需开启。
- **L2 核心闭环验收**：已于 `2026-12-29` 在版本 `63a4a7f` 完成 AGY App 10 步用户亲手验收（原窗收件达“完整可用”），当前进入 **L3 稳定使用**阶段。
- **状态枚举**：`核心（当前层）` | `已关闭（features.xxx）` | `未实现`。其中 F 类冻结模块保持开启但不改不扩。

## 2. 17 项非云端目标追踪矩阵

| 编号与目标 | 原始设计依据 | 实现模块 | 当前状态 | 备注 |
|---|---|---|---|---|
| **01 全局 Router 与连续协作** | 原文 §1、§2.1 | `resident-router.ts`, `adapters/agy-router-driver.ts`, `window-session-ledger.ts`, `domain.ts`, `http-mcp.ts`, `hooks/*`, `bridges/*` | `核心（当前层）` | 仅开放 `agy-app` 前台与 `agy-cli` 槽位；其余入口与结单门禁已关闭 |
| **02 Worker、Subagent 与 Agent Team** | 原文 §2.2 | `subtasks.ts`, `assignment-supervisor.ts`, `adapters/agy-cli.ts`, `adapters/agy-result.ts`, `adapters/agy-transcript.ts`, `adapters/process-group.ts` | `核心（当前层）` | 后台 `agy-cli` 执行池与父子工单权限单调收敛 |
| **03 并发和资源调度** | 原文 §2、§7；ADR 0003 | `domain.ts`, `execution-admission.ts`, `workspace-manager.ts`, `worktree-lifecycle.ts`, `prepare-worktree.ts`, `assignment-supervisor.ts` | `核心（当前层）` | 隔离写单、三态 `git worktree` 与本地快进合入 |
| **04 计算、状态与执行环境分离（本机）** | 原文 §5；`ROADMAP.md` | `store.ts`, `domain.ts`, `input-evidence.ts`, `deploy.ts`（F 冻结）, `backup.ts` | `核心（当前层）` | 本机 SQLite WAL 单真源与重启对账；云端托管后置 |
| **05 两层事件过滤** | 原文 §3.1 | 见文末“已关闭功能”表 | `已关闭（features.sourcePolling）` | 外部来源轮询与过滤已关闭 |
| **06 Thread 多对多订阅** | 原文 §3.2 | 见文末“已关闭功能”表 | `已关闭（features.sourcePolling）` | 仅保留 `local:T-*` Fast Path；外部订阅工具与 CLI 已关闭 |
| **07 Inline、Spill 与链式召回** | 原文 §3.3 | `reference-reader.ts`, `domain.ts`, `delivery-audit.ts`（F 冻结）, `http-mcp.ts`, `store.ts` | `核心（当前层）` | 紧凑摘要与 `sa_read` 分页展开 |
| **08 主动行动和静默试修** | 原文 §3.4 | 未纳入当前主线 | `未实现` | L6 以后按需重建 |
| **09 原生全双工交互（AGY App 主线）** | 原文 §4.1；ADR 0002、0004 | `resident-router.ts`, `outbox-relay.ts`, `receipt-format.ts`, `hooks/*`, `adapters/agy-cli.ts` | `核心（当前层）` | 仅开放 AGY App 原窗 `/router/push-claim` 与下次发话补收 |
| **10 多信道交付** | 原文 §4.2 | `delivery-ledger.ts`（F 冻结）, `delivery-audit.ts`（F 冻结）, `outbox-relay.ts`, `panel.ts`（F 冻结） | `核心（当前层）` | 远端 PR 交付与 `rex` 观察器已关闭 |
| **11 人工介入和审批** | 原文 §8.2 | `event-attention-gate.ts`, `domain.ts`, `panel.ts`（F 冻结）, `outbox-relay.ts`, `workspace-guard.ts`, `hooks/*`, `adapters/agy-cli.ts` | `核心（当前层）` | AGY App 应用内侧栏置顶卡与原窗快捷回复（零系统模态弹窗） |
| **12 前台接管和跨体系迁移** | ADR 0003 | 见文末“已关闭功能”表 | `已关闭（features.crossSurfaceTakeover）` | 跨窗接管、`/router/foreground` 与跨池迁移已关闭 |
| **13 独立 Watchdog** | 原文 §6；`ROADMAP.md` | `watchdog.ts`（仅静默探测与重启对账）；其余见文末“已关闭功能”表 | `已关闭（features.independentWatchdog / features.watchdogSemantic / features.watchdogAutoStop）` | 仅保留确定性静默探测与重启对账 |
| **14 性能、Token 与成本** | 原文 §7 | `model-evidence.ts`, `adapters/agy-model-session.ts`, `model-router.ts`（F 冻结）；其余见文末“已关闭功能”表 | `已关闭（features.modelProofGate / features.hardBudget / features.canaryGate / features.ledgerReport）` | 保留 `assignment_model` 与 Token 累计；强制门禁、硬预算与报表已关闭 |
| **15 长期记忆、Router 扩展与多模型协同** | 原文 §8.1 | 见文末“已关闭功能”表 | `已关闭（features.decisionMemory）` | 长期决策记忆工具与召回已关闭 |
| **16 A2A 多实例协作** | 原文 §8.3 | 未纳入当前主线 | `未实现` | 单实例边界延后 |
| **17 隐私、身份和权限隔离** | 原文 §8.4 | `privacy-guard.ts`, `path-isolation.ts`, `workspace-guard.ts`, `read-only-pipe.ts`, `hooks/admin-isolation.ts`, `http-mcp.ts` | `核心（当前层）` | 保留核心路径与凭证护栏；外层宿主沙箱包裹已关闭 |

## 3. 工程不变量与验证入口

- **全量回归**：`npm run check && npm run verify:isolated`（依次运行 `scripts/lint-guard.mjs`、Biome 静态检查、`tsc --noEmit` 与全量隔离测试）。已关闭功能的测试保留在仓库内，由测试显式打开对应 `features.*` 开关覆盖。
- **代码与文档门禁（`scripts/lint-guard.mjs` + `verification/repo-invariants.test.ts`）**：强制校验 `vendor/deepseek/core/` 不可变、`src/`/`bin/` 与 `verification/` 零抑制注释、巨型文件体积棘轮只减不增、`verification/` 禁止无参 `new WorkspaceManager()`、正式文档相对链接与架构图资产可达，以及现状文档零过时残留。
- **形式化穷举不变量**：`node --import tsx .agents/skills/verify-formal-super-agent/scripts/check-invariants.ts`，覆盖 12 项核心不变量（脚本保留完整执行；其中仅覆盖已关闭功能的条目已在 `.agents/skills/verify-formal-super-agent/SKILL.md` 标为“已关闭，不跑”）。
- **用户视角端到端场景**：`.agents/skills/verify-super-agent/scripts/run-scenario.mjs` 当前核心场景为 `01`、`02`、`07`、`08`；改动沙箱、Hook 或执行适配器后按 `AGENTS.md` 要求加跑 `03` 与 `04 --live-hosts`。其余仅覆盖已关闭功能的场景已在技能文档中标为“已关闭，不跑”。

## 4. 已关闭功能

以下模块代码保留在仓库中、默认由 `settings.json` 的 `features` 开关关闭（全为 `false`），按[开发路线](ROADMAP.md)分层接回：

| 模块 | 开关 | 分类 | 接回层 |
|---|---|---|---|
| `src/adapters/codex-app-server.ts` | `features.codexSurface` | B | L5 |
| `src/adapters/codex-router-driver.ts` | `features.codexSurface` | B | L5 |
| `src/adapters/codex-transcript.ts` | `features.codexSurface` | B | L5 |
| `src/codex-result.ts` | `features.codexSurface` | B | L5 |
| `src/codex-inbox.ts` | `features.codexSurface` | B | L5 |
| `src/inbox.ts`（及 `super-agent agy` / `codex` / `inbox` / `await-outbox`） | `features.agyCliSurface` / `features.codexSurface` | B | L4 / L5 |
| `domain.ts` 跨窗接管（`sa_takeover`、`/router/foreground`、`takeover`） | `features.crossSurfaceTakeover` | B | L4 / L5 |
| `src/adapters/seatbelt.ts` | `features.seatbelt` | B | L4 / L5 |
| `src/watchdog-semantic.ts` | `features.watchdogSemantic` | C | L6 以后 |
| `src/watchdog-anomaly.ts` | `features.watchdogAutoStop` | C | L6 以后 |
| `src/independent-watchdog.ts`（`sa_diagnose`、`watchdog` CLI） | `features.independentWatchdog` | C | L6 以后 |
| `src/canary.ts`（`canary` CLI、`deploy --canary`） | `features.canaryGate` | C | L6 以后 |
| `src/report.ts` / `src/report-metrics.ts`（`report` CLI） | `features.ledgerReport` | C | L6 以后 |
| `src/decision-memory.ts`（`sa_memory`） | `features.decisionMemory` | C | L6 以后 |
| `src/source-poller.ts` / `src/local-source.ts`（`sa_subscribe`、`/sources/poll`、`/threads/lifecycle`） | `features.sourcePolling` | C | L6 以后 |
| `src/forge-channel.ts` / `src/forge-providers.ts` / `src/forge-delivery-runner.ts` | `features.forgeDelivery` | C | L6 以后 |
| `src/rex-observer.ts`（`rex` CLI） | `features.rexObserver` | C | L6 以后 |
| `src/model-proof.ts`（三级模型证明结单强门禁） | `features.modelProofGate` | C | L6 以后 |
| `domain.ts` 硬预算熔断（`checkAndTripHardBudget`） | `features.hardBudget` | C | L6 以后 |
