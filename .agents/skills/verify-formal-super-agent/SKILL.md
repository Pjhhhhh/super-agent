---
name: verify-formal-super-agent
description: "Exhaustive property-based invariant checks for Super Agent's highest-risk state machines: locked Orchestrator submodel proof, write lease quiescence safety, approval/post-takeover Fast Path authorization, report admission preflight, reference resolution, reconcile idempotency, handback re-eval, and Codex 0.180.0 rollout health."
---

# Verify Formal Super Agent

采用轻量 TypeScript 穷举不变量检查（不引入重型 TLA+/Lean 外部工具链），直接执行仓库真实源码验证 12 条高危不变量（脚本保留完整执行；仅覆盖已关闭功能的条目已标为“已关闭，不跑”）：

1. **精确模型锁定结单不变量**（**已关闭，不跑**：`features.modelProofGate`）：`modelLocked: true` 且配置了具体 `planner`/`executor` 子模型时，若真实转录仅含 `outer_only` 或 `alias_only`（如双模型转录夹具），`evaluateCompletionModelProof` 绝不允许返回 `ok: true`。
2. **写租约静默安全不变量**：`handle.status` 为 `launching`/`running`/`waiting` 且未确认静默（`confirmedQuiescent !== true`）时，`Domain.needsReconcile` 绝不释放写租约。
3. **审批与接管后控制不变量**：否定/拒绝/疑问/引用语料绝不产出 `allow: true`；合法持有窗口在 `foregroundRevision ∈ {0, 1, 2}` 下发送 `恢复重试`、暂停态/失败态/`needs_reconcile` 精确标题 `恢复 t 任务` 全部命中 Fast Path，错标题 `恢复 其他任务 任务` 绝不误命中，且未静默控制报错直接零 LLM 返回控制失败原因。
4. **升代边界元数据不变量**：`Domain.recordGenerationBoundary` 覆盖 `control('resume')`、`reconcile('retry')`、`safeAutoRecoverOrphan`、门禁自动重试与 `reconcileStartup` 只读孤儿重排（含过期 `collectMissedResult` 回落）5 条路径，统一单调推进 `budgetBaseGeneration` 并留存 `lastStopReason`。
5. **超时安全裕量与同仓并发写变基落盘不变量**：`HOOK_ROUTER_TURN_TIMEOUT_MS - DEFAULT_SOFT_TIMEOUT_MS >= 10_000` 且 `30_000 - HOOK_ROUTER_TURN_TIMEOUT_MS >= 5_000`；同仓并行独立文件 `local_only` 写工作树通过 `landLocalOnlyWorktree` 自动 `git rebase` + `--ff-only` 全部落入主分支，同文件冲突自动 `git rebase --abort` 保持工作树干净不误标合入，主目录存在未提交改动时绝不覆盖。
6. **跨执行面路径与敏感凭证隔离不变量**：跨 Hook `checkAdminIsolationBlock`（Worker 态）、`buildCodexSensitiveFilesystemMap`、`buildSeatbeltProfile` 与 `evaluateAgyWorkerPermission`（含 `apply_patch` 补丁头）4 个隔离执行面，穷举验证全部 `SENSITIVE_STATE_FILE_NAMES`、`auth.token`、`admin/admin.token`、`backups/`、`worker-claims/`、`direct-turns/` 全部阻断，而 Worker 自身 `--token-file` 与工作区内写入放行。
7. **人类回执卫生、三层祖先迁移冻结豁免与 AGY 模型匹配不变量**：`formatOutboxReceipts`、`formatInboxReceiptLines` 与 `OutboxRelay` 合并批次绝不泄露独立内部工单号、物理 `/worktrees/<8hex>/` 路径或 `sa_read outbox:` 提示，同时完整保留 GFM 表格与分支名；父→子→孙三层工单树在祖先 `takeover_migration` 冻结期间全部继承 `Domain.isMigrationFrozen` 与 `Watchdog` 巡检豁免；`agyModelsMatch(candidate, expectedModelId)` 在显示名别名与错模型矩阵下双向准确。
8. **常驻路由轮换连续性、Codex 自动放行安全与进程排除不变量**：`ResidentRouter` 在达到 `maxSessionTurns` 或 `maxSessionCachedTokens` 阈值轮换会话时，触发轮换的该回合必须重新注入前序滚动摘要、会话内续轮不重复注入、旧会话凭证立即失效且累计 Token 无损归档；`isCodexWriteCommandAutoApproved` 在原始与 `/bin/zsh -lc` / `/bin/sh -c` 包裹 × 工作区内/外矩阵下仅放行安全本地测试/提交，全部拒绝 `rm`、`git push/reset`、网络访问与越界 `cwd`；`scanAssignmentProcessTreeAsync` 永不返回 `process.pid` 或 `excludePids`；`resolvePoolRoleModel` 按复杂度与 `reviewer` 角色精确路由。
9. **回报准入预检、引用完整性与核销取消重放幂等不变量**：`Domain.prepareVerification(..., { preflightIsolatedWrite: true })` 在旧代次、旧版本、`stopTarget` 或迁移冻结矩阵下绝不触发隔离写工作树 `git commit`，合法零提交在进入 `verifying` 前抛错拦截；`ReferenceReader` 经 `Domain.canReadReference` 放行的引用（含 `router-turn:`、`outbox:pending`、`outbox:<id>`）必可经 `Domain.read` 解析；`isAttentionDeferredForChannel` 与 `isPollutedInternalRouterSessionRow`（对照真实 `buildResidentRouterPrompt`）无语义漂移；`CoordinatorControlPlane.controlOrReconcile` 在 `unknown`/`active` 下 `:cancel-intent` 同 `opId` 重放幂等且保锁，跨动作复用 `opId` 必拒。
10. **事件退回闭环、Codex 0.180.0 转录健康与 Watchdog 模型证明不变量**（**已关闭，不跑**：`features.sourcePolling` / `features.codexSurface` / `features.watchdogSemantic` / `features.modelProofGate`）：`Domain.handbackTrigger` 拒绝错代次与重复退回，`queuedForEval: true` 时清除 `event_handled` 且支持经 `Domain.submit({ eventRef })` 重新认领；真实脱敏 `verification/fixtures/codex-0.180.0-rollout.jsonl` 下 `inspectTranscriptExecutionHealth` 仅将实际执行记为 `shellExecuted: true`（`additional_tools`-only 为 `false`），`inspectTranscriptForAnomalies` 对 `exit_code: 0` 数组输出零误报且计入 `tools.apply_patch`；`createWatchdogSemanticDiagnoseHook` 在 `modelMismatch: true` 时阻断通知与 `autoStopRecommended`，`reconcileRouterTurnModelStatus` 对缺运行时记录回合强制置 `modelUnconfirmed: true`。
11. **交付四态、成果草稿保留、Watchdog 死锁防护、回执代码块保真、SQLite 真契约与测试覆盖不变量**：`finishVerification` 在模型证明拒收时对 `agy-cli` 与 `codex-app-server` 均将 `report.summary` 落盘 `report_draft`；`DeliveryStage` 如实区分 `waiting`（无 `parent_join` 为 `working`）、未合入主工作区提交（`committed_unmerged`）、零提交/缺证据（`delivery_unconfirmed`）与终态中止（`aborted`）；`buildLocalDeliveryRecord` 禁止零提交反算 `merged: true`；`Store.updateTicketIndex` 完整写回 `pool_key`/`repo_common_dir`/`isolate_worktree`，`Store.upsertRouterSession` 冲突更新必重置 `archived_at=NULL`；`generateLedgerReport` 真库读取 `response_json`（仅 `kind='approval' && status='resolved'` 计拒绝）且不豁免主目录直写；`runCanarySuite({ verifyRealExecution: true })` 缺库必 Fail-Closed；连续 5 次相同进度在 `hasDiagnoseHook: true` 下强制 `autoStop: true`，`needs_reconcile` 存活句柄命中 L2 `autoStopRecommended` 时 `tripAnomalyPause` 生效并入队告警；`formatReceiptBody` 对 fenced code block 字节级无损；`report-metrics.ts` 正确归因中文模型不一致与 `nonCachedTokens`；`verification/e2e.ts` 100% 覆盖全部 `verification/*.test.ts`。
12. **跨模块交付闭环、就绪门禁与异常回滚闭合不变量**：`deriveCompletedDeliveryStage` 严格正向白名单（`reportAccepted !== true`、缺失布尔 `merged`、纯文本伪造合入一律 `delivery_unconfirmed`）；隔离写子单 `committed_unmerged` 阻断父单自动完成与外部 Thread 关闭/退订；上游 `committed_unmerged` 阻断下游派发并立即以 `wokenBy: 'blocked'` 唤醒 `sa_wait`；10 单零提交/未合入/缺报告在 `generateLedgerReport` 下必判定 `readinessGate.status === 'fail'`（10 单真实交付必为 `'pass'`）；金丝雀缺库时 `outbox_drain` 必阻断 `-1` 查询失败哨兵，`deployRelease` 在 `canaryFn` 抛异常时必自动回滚、保留 `canaryOk: false` 并通过 `/healthz` 旧版验活；`ingestLocalSource` `draftFor` 拒绝非 `delivered` 只读单，`runCanarySuite` 真机模式拒绝 `deliveryStage: null`，`evaluateDoctorTechnicalHealth`（5 项）与 `buildReadinessChecks`（7 项）全部单点故障翻转敏感。

## Coverage & Sync Record

- `sync_commit`: `db6faad`
- 覆盖文件与被验证符号（在 `scripts/check-invariants.ts` 中直接导入，或经真实公开方法与源码常量断言）：
  - `src/model-proof.ts`：`evaluateAgyRuntimeEvidence`、`evaluateCompletionModelProof`、`reconcileRouterTurnModelStatus`
  - `src/model-router.ts`：`resolvePoolRoleModel`
  - `src/model-evidence.ts`：`agyModelsMatch`
  - `src/domain.ts`：`needsReconcile`、`checkAndTripHardBudget`、`tripAnomalyPause`、`dispatchStops`、`recordGenerationBoundary`、`isMigrationFrozen`、`reconcileStartup`、`prepareVerification`、`handbackTrigger`、`canReadReference`、`read`、`evaluateChildBlockers`、`finishReadyTicket`、`dependenciesCurrent`
  - `src/control-plane-ops.ts`：`CoordinatorControlPlane.controlOrReconcile`
  - `src/event-attention-gate.ts`：`isAttentionDeferredForChannel`
  - `src/window-session-ledger.ts`：`isPollutedInternalRouterSessionRow`
  - `src/workspace-guard.ts`：`classifyApprovalOptionIntent`、`evaluateAgyWorkerPermission`、`isCodexWriteCommandAutoApproved`
  - `src/resident-router.ts`：`DEFAULT_SOFT_TIMEOUT_MS`、`ResidentRouter.handleTurn`、`buildResidentRouterPrompt`
  - `src/adapters/process-group.ts`：`scanAssignmentProcessTreeAsync`
  - `src/adapters/codex-transcript.ts`：`inspectTranscriptExecutionHealth`
  - `src/adapters/seatbelt.ts`：`buildSeatbeltProfile`
  - `src/hooks/auto-route-hook.ts`：`HOOK_ROUTER_TURN_TIMEOUT_MS`
  - `src/hooks/admin-isolation.ts`：`checkAdminIsolationBlock`
  - `src/hooks/coordinator-client.ts`：`formatOutboxReceipts`
  - `src/inbox.ts`：`formatInboxReceiptLines`
  - `src/path-isolation.ts`：`SENSITIVE_STATE_FILE_NAMES`、`SENSITIVE_ISOLATED_DIR_NAMES`、`buildCodexSensitiveFilesystemMap`
  - `src/watchdog.ts`：`Watchdog.isNormalWaitExempt`
  - `src/watchdog-anomaly.ts`：`detectWatchdogAnomaly`、`inspectTranscriptForAnomalies`
  - `src/receipt-format.ts`：`formatReceiptBody`
  - `src/delivery-truth.ts`：`buildLocalDeliveryRecord`、`deriveCompletedDeliveryStage`
  - `src/store.ts`：`updateTicketIndex`、`upsertRouterSession`、`archiveStaleRouterSessions`
  - `src/report.ts`：`generateLedgerReport`
  - `src/canary.ts`：`runCanarySuite`
  - `src/report-metrics.ts`：`classifyFailureReason`、`computeNonCachedTokens`、`isLostReadOnlyResult`、`buildReadinessChecks`
  - `src/deploy.ts`：`deployRelease`
  - `src/http-mcp.ts`：`CoordinatorServer`（`sa_wait` 依赖阻塞唤醒）
  - `src/local-source.ts`：`ingestLocalSource`（`draftFor` 交付真值门禁）
  - `src/panel.ts`：`renderPanelHtml`（总览 `doneCount`/`pendingDeliveryCount` 交付真值对齐）
  - `src/cli-contracts.ts`：`parseDoctorOutput`、`evaluateDoctorTechnicalHealth`、`parsePolicyStatusOutput`、`parseLedgerReportOutput`、`parseDeployOutput`、`parseCanarySuiteOutput`
  - `src/watchdog-semantic.ts`：`createWatchdogSemanticDiagnoseHook`
  - `src/outbox-relay.ts`：`OutboxRelay.consumeForHeartbeat`
  - `src/workspace-manager.ts`：`WorkspaceManager.tryFastForwardLocalOnly`

## Run

```bash
node --import tsx .agents/skills/verify-formal-super-agent/scripts/check-invariants.ts
```

退出码 `0` 表示全部 12 条不变量成立；非 `0` 时 stderr 输出违反的不变量名称与最小反例输入。

## Bounds & Scope

- 不变量 1–8 保留既有穷举矩阵，其中不变量 3 增补 `needs_reconcile` 标题控制与报错不吞，不变量 4 增补第 5 条路径 `reconcileStartup`（含过期 `collectMissedResult`）。
- 不变量 9 覆盖 12 组非法回报矩阵 + 合法零提交预检拦截、5 类核心引用可达性、`isAttentionDeferredForChannel` 未绑定回退、`INTERNAL_ROUTER_PROMPT_PREFIX` 漂移检查及 `unknown`/`active` 两态取消意图重放与冲突矩阵。
- 不变量 10 覆盖 `handbackTrigger` 错代次/重复退回/重领闭环、真实脱敏 Codex `0.180.0` rollout 与仅工具声明对比矩阵、`modelMismatch` 诊断阻断与 `reconcileRouterTurnModelStatus` 缺实证投影。
- 不变量 11 覆盖成果草稿保留、交付四态与 `buildLocalDeliveryRecord`、SQLite 写回契约与 `response_json` 真库审批口径、缺库金丝雀 Fail-Closed、5 次重复进展强制停与代码块保真、`e2e.ts` 测试全注册。
- 不变量 12 覆盖跨模块闭环：`deriveCompletedDeliveryStage` 3×3 正向白名单 + 伪造文本阻断、未合入写子单阻断父单结单与 Thread 关闭/退订、未合入上游阻塞下游并唤醒 `sa_wait`、10 单三态 `readinessGate` 判定、金丝雀缺库 `outbox_drain` `-1` 阻断及 `deployRelease` 抛错回滚 `/healthz` 验活。
- 不覆盖外部真实 AGY/Codex 远端服务行为、跨进程崩溃与网络分叉；改动上述覆盖文件后必须重新运行本检查，并用 `maintain-formal-verification-skill` 推进 `sync_commit`。
