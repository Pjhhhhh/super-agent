# Super Agent 非云端实现与验收状态（单一进度真源）

本文档记录全部 17 项非云端目标的当前实现位置、验证入口、实测状态与剩余限制。

## 1. 运行环境与状态口径

- **正式策略默认值**：`DEFAULT_AUTO_ROUTE_POLICY.defaultMode === 'passthrough'`，三前台入口（`agy-app`、`agy-cli`、`codex-cli`）均为 `'inherit'`；后台执行收敛为 `agy-cli` 与 `codex-cli` 双执行池（`agy-app → agy-cli`、`agy-cli → agy-cli`、`codex-cli → codex-cli`）。离线验证均在独立隔离目录执行，不触碰正式账号与生产数据。
- **状态枚举**：`未实现` | `已实现待验证` | `隔离验证通过` | `真实宿主验证通过` | `外部条件阻塞` | `已关闭（开关 features.xxx）`。

## 2. 17 项非云端目标追踪矩阵

| 编号与目标 | 原始设计依据 | 实现模块 | 验证方式与核心入口 | 当前状态 | 剩余限制 / 阻塞原因 |
|---|---|---|---|---|---|
| **01 全局 Router 与连续协作** | 原文 §1、§2.1 | `resident-router.ts`, `adapters/*-router-driver.ts`, `window-session-ledger.ts`, `domain.ts`, `http-mcp.ts`, `hooks/*`, `bridges/*` | 常驻路由回合边界、Fast Path 与回执卫生单测 + 三端真机交互验收 | `真实宿主验证通过` | `codex-cli` 入口已关闭（开关 `features.codexSurface`）；`agy-cli` 前台入口已关闭（开关 `features.agyCliSurface`）；三级模型证明结单强门禁已关闭（开关 `features.modelProofGate`） |
| **02 Worker、Subagent 与 Agent Team** | 原文 §2.2 | `subtasks.ts`, `assignment-supervisor.ts`, `adapters/agy-cli.ts`, `adapters/agy-result.ts`, `adapters/agy-transcript.ts`, `adapters/process-group.ts` | 子工单权限收敛、父子 Token 分账与取消回收单测 + 真实 `agy acp` `invoke_subagent` 复验 | `真实宿主验证通过` | `allowSubagents` 落盘继承、父子 Token 归集与运行中取消回收已实证 |
| **03 并发和资源调度** | 原文 §2、§7；ADR 0003 | `domain.ts`, `execution-admission.ts`, `workspace-manager.ts`, `worktree-lifecycle.ts`, `prepare-worktree.ts`, `assignment-supervisor.ts` | 双池配额、持久化冷却、三态 worktree 自动变基合入、金丝雀/归档回收与受管 `node_modules` 软链过滤测试 | `真实宿主验证通过` | 隔离写单经 `prepareIsolatedWriteReport` 与 `LandingGate` 双层拦截零提交/脏工作树；主分支干净且无冲突时自动变基快进合入 |
| **04 计算、状态与执行环境分离（本机）** | 原文 §5；`ROADMAP.md` | `store.ts`, `domain.ts`, `input-evidence.ts`, `deploy.ts`, `backup.ts` | 崩溃恢复矩阵、安全核销与一致性备份清理测试（`verification/crash-matrix.test.ts` 等） | `隔离验证通过` | 云端托管与跨机器常驻按边界后置 |
| **05 两层事件过滤** | 原文 §3.1 | `source-poller.ts`, `local-source.ts`, `settings.ts` | 本机来源导入、过滤与撤回重放测试（`verification/local-source.test.ts`） | `已关闭（开关 features.sourcePolling）` | 外部来源轮询、`/sources/poll`、`/threads/lifecycle` 与外部 `/events` 已关闭 |
| **06 Thread 多对多订阅** | 原文 §3.2 | `domain.ts`, `local-source.ts`, `source-poller.ts` | 订阅扇出、退订与不唤醒暂停写单测试 | `已关闭（开关 features.sourcePolling）` | `sa_subscribe` 与 CLI `subscribe`/`unsubscribe` 已关闭；`local:T-*` Fast Path 仍保持开启 |
| **07 Inline、Spill 与链式召回** | 原文 §3.3 | `reference-reader.ts`, `domain.ts`, `delivery-audit.ts`, `http-mcp.ts`, `store.ts` | 摘要折叠、链式分页（含 `router-turn:` 与离线 `outbox:*`）与跨工作区可见范围测试 | `隔离验证通过` | 无新增离线缺口 |
| **08 主动行动和静默试修** | 原文 §3.4 | 未纳入当前主线 | — | `未实现` | 按本机聚焦边界延后，需要时按实际场景重建 |
| **09 三端原生全双工交互** | 原文 §4.1；ADR 0002、0004 | `resident-router.ts`, `inbox.ts`, `codex-inbox.ts`, `outbox-relay.ts`, `receipt-format.ts`, `hooks/*`, `adapters/*` | 三端矩阵、原窗回投与回执分段测试 + 三端真机交互验收 | `真实宿主验证通过` | 当前仅开放 AGY App 主入口；`agy-cli`（开关 `features.agyCliSurface`）与 `codex-cli`（开关 `features.codexSurface`）前台已关闭 |
| **10 多信道交付** | 原文 §4.2 | `delivery-ledger.ts`, `delivery-audit.ts`, `outbox-relay.ts`, `forge-channel.ts`, `forge-providers.ts`, `panel.ts`, `rex-observer.ts` | 6 级投递证据、SSE 去重、面板与观察器测试 | `隔离验证通过` | `delivery-ledger`/`delivery-audit`/`panel` 冻结开启；远端 PR 交付已关闭（开关 `features.forgeDelivery`）；`rex` 观察器已关闭（开关 `features.rexObserver`） |
| **11 人工介入和审批** | 原文 §8.2 | `event-attention-gate.ts`, `domain.ts`, `panel.ts`, `outbox-relay.ts`, `workspace-guard.ts`, `hooks/*`, `adapters/agy-cli.ts` | 应用内审批卡、多义事件门禁、幂等锁与服务端拒绝词拦截测试（`verification/agy-app-approval.test.ts`） | `隔离验证通过` | AGY App 仅限应用内审批（侧栏置顶卡 + 原窗快捷回复，零系统模态弹窗） |
| **12 前台接管和跨体系迁移** | ADR 0003 | `domain.ts`, `control-plane-ops.ts`, `http-mcp.ts`, `cli.ts` | 同池换窗、版本校验与跨池迁移测试（`verification/foreground.test.ts`） | `已关闭（开关 features.crossSurfaceTakeover）` | `sa_takeover`、`/router/foreground`、CLI `takeover` 与 `/sa takeover` 快捷分支已关闭 |
| **13 独立 Watchdog** | 原文 §6；`ROADMAP.md` | `independent-watchdog.ts`, `watchdog.ts`, `watchdog-anomaly.ts`, `watchdog-semantic.ts` | 零 LLM 快停、健康审计豁免与 L2 语义诊断测试 + 真实 `agy` 隔离语义冒烟 | `已关闭（开关 features.independentWatchdog / features.watchdogSemantic / features.watchdogAutoStop）` | 仅保留确定性静默探测与重启对账；语义巡检、自动暂停与 `sa_diagnose`/CLI `watchdog` 已关闭 |
| **14 性能、Token 与成本** | 原文 §7 | `model-evidence.ts`, `model-proof.ts`, `adapters/agy-model-session.ts`, `model-router.ts`, `report.ts`, `canary.ts` | 本地基准、三角色模型证明、结构化双端转录健康解析、非缓存预算与金丝雀排除测试（`npm run benchmark:local`） | `已关闭（开关 features.modelProofGate / features.hardBudget / features.canaryGate / features.ledgerReport）` | 保留 `assignment_model` 与 Token 用量累计；结单强门禁、硬预算熔断、金丝雀门禁与 CLI `report` 已关闭 |
| **15 长期记忆、Router 扩展与多模型协同** | 原文 §8.1 | `decision-memory.ts`, `model-router.ts`, `execution-admission.ts` | `project`/`session` 作用域、冲突记录与跨月查询测试（`verification/decision-memory.test.ts`） | `已关闭（开关 features.decisionMemory）` | `sa_memory` 与 `router-context-cache` 长期决定召回已关闭 |
| **16 A2A 多实例协作** | 原文 §8.3 | 未纳入当前主线 | — | `未实现` | 按本机单实例边界延后，有实际需求再启动 |
| **17 隐私、身份和权限隔离** | 原文 §8.4 | `privacy-guard.ts`, `path-isolation.ts`, `workspace-guard.ts`, `read-only-pipe.ts`, `hooks/admin-isolation.ts`, `adapters/seatbelt.ts`, `http-mcp.ts`, `decision-memory.ts` | 敏感路径护栏、Seatbelt 与隐私脱敏测试（`verification/worker-seatbelt-turbo.test.ts` 等） | `隔离验证通过` | 保留核心路径/凭证护栏；外层宿主 Seatbelt 已关闭（开关 `features.seatbelt`） |

## 3. 工程不变量与验证入口

- **全量回归**：`npm run check && npm run verify:isolated`（依次运行 `scripts/lint-guard.mjs`、Biome 静态检查、`tsc --noEmit` 与全量隔离测试）。
- **代码与文档门禁（`scripts/lint-guard.mjs` + `verification/repo-invariants.test.ts`）**：强制校验 `vendor/deepseek/core/` 不可变、`src/`/`bin/` 与 `verification/` 零抑制注释、`verification/` 禁止无参 `new WorkspaceManager()`、正式文档相对链接与架构图资产可达、禁止 `README.md` 堆砌源码目录树符号，以及现状文档零过时分支/波次残留或已移除功能表述。
- **形式化穷举不变量**：`node --import tsx .agents/skills/verify-formal-super-agent/scripts/check-invariants.ts`，覆盖 12 项核心不变量（锁定 Orchestrator 子模型证明、写租约静默安全、审批与接管后 Fast Path 授权、五路径代次边界与新代次预算重计、超时契约与只读快进门禁、跨执行面路径与凭证隔离、人类回执卫生与三层迁移豁免、常驻路由轮换与控制安全、回报准入预检与核销重放幂等、事件退回闭环与双端转录健康证明、交付四态与成果草稿及 SQLite 真契约、跨模块交付闭环与就绪门禁及异常回滚闭合）。
- **用户视角端到端与真实宿主门禁**：`.agents/skills/verify-super-agent/scripts/run-scenario.mjs`（10 场景：`01` 守护与 doctor、`02` Hook 路由与接管、`03` Seatbelt PTY 与工作树隔离、`04` 双池真实 Worker `--live-hosts` 强制主树落盘与双端转录、`05` 面板 Outbox 与预算守卫、`06` 发布回滚金丝雀与只读报告、`07` `auto-route` 并发双写变基合入与 Hook 拦截、`08` 生命周期 Fast Path 与空闲原窗回投恢复、`09` 多义澄清复杂度路由与 `sa_wait`/`sa_memory`、`10` Watchdog 零 LLM 快停恢复与 `sa_worker_handback` 退回重领）及 `verify-release-canary.mjs --surface all` 双端严格隔离金丝雀。

## 4. 关键环境与协议核验摘要

- **沙箱与环境变量**：`codex-cli` 与 `agy-cli` 外层宿主 Seatbelt 默认均为关闭（`useHostSeatbelt: false` / `useSeatbelt: false`），`codex-cli` 依赖内置 `workspaceWrite`/`readOnly` 沙箱与敏感路径只读映射并固定注入 `ARCHIFY_CHROME_NO_SANDBOX=1`；`agy-cli` 仅在 Opt-In 开启内核 Seatbelt 且 macOS 存在 `sandbox-exec` 时注入 `ARCHIFY_CHROME_NO_SANDBOX=1` 并双重封禁受管 `socketDir`。
- **离线真实二进制协议**：`verification/native-codex.test.ts` 与 `verification/native-agy.test.ts` 验证真实 `codex app-server` 与 `agy acp` 协议握手与能力声明；`npm run benchmark:local` 验证批处理与排空零误差。
- **真机交互基线**：三前台入口（`agy-app`、`agy-cli`、`codex-cli`）均已验证生态严格隔离、并发工作树写隔离、重启保留暂停态与空闲原窗零重模型回投，具体验收方法与退出判据见[本机可靠性验收指南](LOCAL-ACCEPTANCE.md)。
