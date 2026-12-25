# Super Agent 非云端实现与验收状态（单一进度真源）

本文档记录当前分支上全部 17 项非云端目标的实现位置、测试入口、实测状态与剩余限制。

## 1. 运行环境与状态口径

- **正式策略默认值**：`DEFAULT_AUTO_ROUTE_POLICY.defaultMode === 'passthrough'`，三前台入口（`agy-app`、`agy-cli`、`codex-cli`）均为 `'inherit'`；后台执行收敛为 `agy-cli` 与 `codex-cli` 双执行池（`agy-app → agy-cli`、`agy-cli → agy-cli`、`codex-cli → codex-cli`）。离线验证均在独立隔离目录执行，不触碰正式账号与生产数据。
- **状态枚举（五选一）**：`未实现` | `已实现待验证` | `隔离验证通过` | `真实宿主验证通过` | `外部条件阻塞`。

## 2. 17 项非云端目标追踪矩阵

| 编号与目标 | 原始设计章节 / 依据 | 实现位置与涉及模块 | 测试入口与实测结果 | 当前状态 | 剩余限制 / 阻塞原因 |
|---|---|---|---|---|---|
| **01 全局 Router 与连续协作** | 原文 §1、§2.1 | `src/resident-router.ts`, `src/domain.ts`, `src/http-mcp.ts`（`POST /router/turn`、`sa_takeover`）, `src/hooks/*`, `src/bridges/*`, `bin/auto-route-hook.mjs` | `verification/l1-resident-router-c01-c10.test.ts`, `verification/f1-f5-core.test.ts`, `verification/f6-model-proof-and-accounting.test.ts`, `verification/f7-tuning-and-subagent.test.ts`, `verification/model-proof.test.ts`, `verification/receipt-and-t-id-hygiene.test.ts`；三端 `30/30` + 严格真机复验 | `真实宿主验证通过` | 支持按标题精确控制 Fast Path；指定精确模型/档位结单强制校验本次真实推理记录（缺失置 `failed` + `model_unconfirmed`，不自动重跑） |
| **02 Worker、Subagent 与 Agent Team** | 原文 §2.2 | `src/subtasks.ts`, `src/assignment-supervisor.ts`, `src/domain.ts`, `src/contracts.ts`, `src/adapters/agy-cli.ts`, `src/adapters/agy-transcript.ts`, `src/adapters/process-group.ts` | `verification/subtasks-and-scheduling.test.ts`, `verification/w1-w5-repair.test.ts`, `verification/w2-verification.test.ts`, `verification/f7-tuning-and-subagent.test.ts`；真实 `agy acp` `invoke_subagent` 取消与分账复验 | `真实宿主验证通过` | `allowSubagents` 落盘继承、父子 Token 归集（零误差）与运行中取消回收已实证 |
| **03 并发和资源调度** | 原文 §2、§7；ADR 0003 | `src/domain.ts`, `src/execution-admission.ts`, `src/workspace-manager.ts`, `src/prepare-worktree.ts`, `src/assignment-supervisor.ts` | `verification/w1-decouple.test.ts`, `verification/worktree-forge.test.ts`, `verification/l0-worktree-and-review-removal.test.ts`, `verification/dogfooding-p0-p2.test.ts` | `真实宿主验证通过` | 同仓并发自动三态 worktree 隔离（语义分支 slug）并过滤指向主仓的受管 `node_modules` 软链；隔离写单双层拦截零提交/脏工作树 |
| **04 计算、状态与执行环境分离（本机）** | 原文 §5；`LOCAL-RELIABILITY-PLAN.md` | `src/store.ts`, `src/domain.ts`, `src/input-evidence.ts`, `src/workspace-manager.ts`, `src/deploy.ts`, `src/backup.ts` | `verification/crash-matrix.test.ts`, `verification/w1-w4-audit-e2e.test.ts`, `verification/p01-safe-reconcile.test.ts`, `verification/p02-backup-cleanup.test.ts` | `隔离验证通过` | 云端托管与跨机器常驻按边界后置 |
| **05 两层事件过滤** | 原文 §3.1 | `src/source-poller.ts`, `src/local-source.ts`, `src/settings.ts` | `verification/local-source.test.ts`, `verification/w1-w5-repair.test.ts`, `verification/w5-continuity-and-acceptance.test.ts` | `隔离验证通过` | 真实 GitHub/Gitea/邮件/群聊/日程账号联调后置 |
| **06 Thread 多对多订阅** | 原文 §3.2 | `src/domain.ts`, `src/local-source.ts`, `src/source-poller.ts` | `verification/local-source.test.ts`, `verification/assignment-policy.test.ts`, `verification/w1-w5-repair.test.ts` | `隔离验证通过` | 无新增离线缺口 |
| **07 Inline、Spill 与链式召回** | 原文 §3.3 | `src/domain.ts`, `src/delivery-audit.ts`, `src/http-mcp.ts`, `src/store.ts` | `verification/tri-surface-matrix.test.ts`, `verification/w1-w4-audit-e2e.test.ts`, `verification/w5-continuity-and-acceptance.test.ts` | `隔离验证通过` | 无新增离线缺口 |
| **08 主动行动和静默试修** | 原文 §3.4 | 未纳入当前主线 | — | `未实现` | 按本机聚焦边界延后，需要时按实际场景重建 |
| **09 三端原生全双工交互** | 原文 §4.1；ADR 0002、0004 | `src/resident-router.ts`, `src/inbox.ts`, `src/codex-inbox.ts`, `src/outbox-relay.ts`, `src/receipt-format.ts`, `src/hooks/*`, `src/hooks-config.ts`, `src/adapters/*` | `verification/f1-f5-core.test.ts`, `verification/l1-resident-router-c01-c10.test.ts`, `verification/tri-surface-matrix.test.ts`, `verification/receipt-and-t-id-hygiene.test.ts`；三端 `30/30` 真机验收全绿 | `真实宿主验证通过` | AGY App 空闲原窗经 `/router/push-claim` 零重模型渲染；`receipt-format` 统一 `\n\n` 分段防折叠、隐藏内部路径/编号与套话 |
| **10 多信道交付** | 原文 §4.2 | `src/delivery-ledger.ts`, `src/delivery-audit.ts`, `src/outbox-relay.ts`, `src/forge-channel.ts`, `src/panel.ts`, `src/rex-observer.ts` | `verification/tri-surface-matrix.test.ts`, `verification/w1-w5-repair.test.ts`, `verification/w4-interactive.test.ts`, `verification/outbox-delivery.test.ts`, `verification/observer-panel.test.ts` | `隔离验证通过` | 真实外部消息/邮件/PR 发送按边界禁止 |
| **11 人工介入和审批** | 原文 §8.2 | `src/domain.ts`, `src/panel.ts`, `src/outbox-relay.ts`, `src/workspace-guard.ts`, `src/hooks/*`, `src/http-mcp.ts`, `src/adapters/agy-cli.ts` | `verification/agy-app-approval.test.ts`, `verification/w1-w5-repair.test.ts`, `verification/w1-w4-audit-e2e.test.ts` | `隔离验证通过` | AGY App 仅限应用内审批（侧栏置顶审批卡 + 原窗快捷回复，零系统模态弹窗）；服务端拦截 `allow: true + reject_once` |
| **12 前台接管和跨体系迁移** | ADR 0003 | `src/domain.ts`, `src/http-mcp.ts`（`sa_takeover`）, `src/cli.ts` | `verification/w1-w4-audit-e2e.test.ts`, `verification/w4-interactive.test.ts`, `verification/foreground.test.ts` | `隔离验证通过` | 跨机与网页/SSH 接管按边界后置 |
| **13 独立 Watchdog** | 原文 §6；`LOCAL-RELIABILITY-PLAN.md` | `src/independent-watchdog.ts`, `src/watchdog.ts`, `src/watchdog-anomaly.ts`, `src/watchdog-semantic.ts` | `verification/independent-watchdog.test.ts`, `verification/watchdog.test.ts`, `verification/watchdog-semantic.test.ts`, `verification/watchdog-failfast-and-audit.test.ts`；真实 `agy` 隔离语义冒烟通过 | `真实宿主验证通过` | 零 LLM 致命 PTY/EPERM/沙箱/连读空转即时自动暂停并经 `dispatchStops` 安全停机；写单零编辑规则区分非缓存 Token 与真实改动数豁免健康多文件审计；L2 只读语义诊断独立 `watchdogTokenUsage` 分账 |
| **14 性能、Token 与成本** | 原文 §7 | `src/model-evidence.ts`, `src/model-proof.ts`, `src/model-router.ts`, `src/report.ts`, `src/canary.ts`, `verification/local-benchmark.ts`, `verification/real-model-benchmark.ts` | `npm run benchmark:local`, `verification/real-model-benchmark.ts`, `verification/dogfooding-p0-p2.test.ts`, `verification/reliability-p0-p1-fixes.test.ts` | `真实宿主验证通过` | 硬预算上限默认关闭（选配启用时按非缓存 Token `nonCachedTokenCount` 核算并在人工恢复时按新代次重计）；`formatCompactReceiptFooter` 展示有效非缓存 Token；`report` 排除金丝雀污染 |
| **15 长期记忆、Router 扩展与多模型协同** | 原文 §8.1 | `src/decision-memory.ts`, `src/model-router.ts`, `src/execution-admission.ts` | `verification/decision-memory.test.ts`, `verification/w5-continuity-and-acceptance.test.ts`, `verification/memory-and-watchdog-deep.test.ts` | `隔离验证通过` | 真实跨月模型召回质量与专项微调待后续授权评估 |
| **16 A2A 多实例协作** | 原文 §8.3 | 未纳入当前主线 | — | `未实现` | 按本机单实例边界延后，有实际需求再启动 |
| **17 隐私、身份和权限隔离** | 原文 §8.4 | `src/privacy-guard.ts`, `src/workspace-guard.ts`, `src/hooks/admin-isolation.ts`, `src/adapters/seatbelt.ts`, `src/http-mcp.ts`, `src/decision-memory.ts` | `verification/privacy-and-joint-acceptance.test.ts`, `verification/codex-adapter.test.ts`, `verification/worker-seatbelt-turbo.test.ts`, `verification/workspace-guard.test.ts` | `隔离验证通过` | `codex-cli` 默认启用内核 Seatbelt，`agy-cli` 默认关闭内核 Seatbelt 保留 Opt-In 与 ACP 兜底护栏；生产云端凭据隔离待上线阶段验证 |

## 3. 工程不变量与验证入口

- **全量回归**：`npm run check && npm run verify:isolated`（依次运行 `scripts/lint-guard.mjs`、Biome 静态检查、`tsc --noEmit` 与全量隔离测试，覆盖 A/01–E/12 历史反例与核心域回归）。
- **代码与文档棘轮（`scripts/lint-guard.mjs` + `verification/repo-invariants.test.ts`）**：强制校验 `vendor/deepseek/core/` 不可变、`src/`/`bin/` 与 `verification/` 零抑制注释与注释行数单向收紧基线、新增源码体积上限、`store.saveDoc` 与 `any` 基线、正式文档相对链接与架构图资产可达、README 模块树同步及现状文档零过时表述残留。
- **形式化穷举不变量**：`node --import tsx .agents/skills/verify-formal-super-agent/scripts/check-invariants.ts`，覆盖锁定 Orchestrator 子模型证明、写租约静默安全（含选配硬预算与异常暂停 `dispatchStops`）及审批/接管后 Fast Path 授权。
- **用户视角端到端与真实宿主门禁**：`.agents/skills/verify-super-agent/scripts/run-scenario.mjs`（6 场景：`01` 守护与 doctor、`02` Hook 路由与接管、`03` Seatbelt PTY 与工作树隔离、`04` 双池真实 Worker `--live-hosts`、`05` 面板 Outbox 与预算守卫、`06` 发布回滚金丝雀与只读报告），配套 `doctor.mjs` 与 `verify-release-canary.mjs`。

## 4. 当前已实证真机与离线基线摘要

- **三端原生全双工与双执行池隔离**：AGY App（`agy --hub`）、AGY CLI（`super-agent agy`）与 Codex CLI（`super-agent codex`）均已通过单窗 `C-01` 至 `C-10` 纯自然语言真机验收（`30/30`），验证生态严格隔离（`agy-app`/`agy-cli → agy-cli`，`codex-cli → codex-cli`）、并发工作树写隔离、重启保留暂停态与空闲原窗零重模型回投。
- **模型证明、Subagent 取消与 Token 计量**：实证锁定模型显示名匹配（`agyModelsMatch`）、疑问/引用句防 Fast Path 误触、快速连续多回合 `Router` 独立推理证明、显式模型覆盖池默认档位，以及内部 Subagent 进入独立步骤后取消父单实现零残留 PID 与父子分账零误差。
- **沙箱策略、Watchdog 零误杀、交付闭环与回执卫生**：`AgyCliAdapter` 默认关闭内核 Seatbelt 并按真实 `seatbeltActive` 报告 `capabilities.isolation`（保留 Opt-In 并双重封禁受管 `socketDir`），双池注入 `ARCHIFY_CHROME_NO_SANDBOX=1`；`Watchdog` 排除 `exit_code=0` 误判与受管 `node_modules` 软链污染，按非缓存 Token 与真实改动数豁免健康多文件审计；隔离写单双层拦截零提交/脏工作树并在人工恢复时保留 `lastStopReason`、推进 `budgetBaseGeneration`；`receipt-format` 统一 `\n\n` 分段、隐藏内部路径/编号与正常通过套话并输出紧凑弱化页脚。
- **离线真实二进制协议**：`verification/native-codex.test.ts` 与 `verification/native-agy.test.ts` 验证真实 `codex app-server` 与 `agy acp` 协议握手与能力声明；`npm run benchmark:local` 与 `verification/real-model-benchmark.ts` 验证批处理与排空零误差。
