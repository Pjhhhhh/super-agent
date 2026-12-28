# 模块测绘与巨型文件职责图

本文件为 [L0 任务卡 T0.2](L0-freeze-and-switches.md#t02-测绘巨型文件与模块接线) 测绘产物，基于 `origin/main`（提交 `5624346`）只读统计生成。所有术语遵循 [GLOSSARY.md](../../GLOSSARY.md)，分类定义见 [开发路线 §4](../ROADMAP.md#4-模块分类)。

- **A 核心**：AGY App 主线必需，当前层可修改。
- **D 基础设施**：共用底座，必要时可修改。
- **F 冻结**：保持开启、回归必须通过，不改不扩。
- **B 后置入口**：默认关闭，L4/L5 再接回。
- **C 暂缓**：默认关闭，L6 以后按需接回。

---

## 1. 巨型文件职责簇表

### 1.1 `src/domain.ts`（总计 8423 行）

| 职责簇名称 | 行号范围 | 约行数 | 主要方法 | 分类 | 来源 | 建议拆出的目标文件 | 耦合风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 领域类型、常量与通用辅助 | L1-L431 | 431 | `ReconcileError`、`parseThreadRef`、`buildChannelRef`、`defaultPolicy`、`isRateLimitError`、`evidenceList`、`requiredText` | A | 部分沿用 `vendor/deepseek/core/*`（`ThreadRef`、`Policy`），其余为本项目适配 | `src/domain/types.ts` | 无私有状态；被本文件全部簇调用 |
| `Domain` 门面构造、`Policy` 门控与限流退避 | L432-L724 | 293 | `constructor`、`getAutoRoutePolicy`、`setAutoRoutePolicy`、`updateSettings`、`cleanupLegacyAgyAppState`、`markPoolRateLimited`、`isRateLimited`、`recordRateLimit`、`decideRateLimit`、`setWorkerEndpoint`、`setLaunchLifecycleHandlers`、`setLandingGate` | A | 原稿 §2.1/§3.1 + 本项目新增（双池限流准入） | 保留在 `src/domain.ts`（限流子集可入 `src/domain/rate-limit.ts`） | 持有全部 25 个私有字段（`store`、`engine`、`tickets`、`settings`、`policy`、`manualPoolBackoff` 等） |
| 存储辅助、派生状态与 `Ticket` 视图投影 | L725-L1492 | 768 | `operation`、`requireTicket`、`coreTicket`、`makeTrigger`、`blockedReason`、`evaluateChildBlockers`、`computeDeliveryStage`、`computeStopState`、`recordRetainedService`、`buildTicketSummaryView`、`view`、`toAssignmentView`、`projectRows`、`queryTicketRows`、`get`、`list`、`listSummaries`、`countArchived` | A | 原稿 §3.3（Inline & Spill 紧凑视图）+ 本项目新增（`deliveryStage`/`stopState` 投影） | `src/domain/views.ts`（另拆 `src/domain/store-helpers.ts` 控 ≤600 行） | 共享 `store`、`now`、`clockMs`、`workspaces`、`settings`；被全部业务簇调用 |
| `Ticket` 受理、工作区租约调度与子工单 | L1493-L2260 | 768 | `submit`、`resolveTargetPool`、`createTickets`、`countPoolSlots`、`resolveIsolateWorktreeMode`、`findRepoOccupations`、`shouldUseIsolatedWorktree`、`canAcquireLease`、`selectRunnable`、`runnable`、`explainQueueReason`、`spawnChildTicket`、`getSubtaskTree` | A | `vendor/deepseek/core/tickets.ts`、`intake.ts` + 原稿 §2.2/§5 + 本项目新增（worktree 租约与子工单） | `src/domain/submit.ts`（L1493-L1851）+ `src/domain/scheduling.ts`（L1852-L2260） | 共享 `store`、`engine`、`workspaces`、`selfRepoDirs`、`manualPoolBackoff`、`settings`；被 `http-mcp`、`dispatchLaunches` 调用 |
| `Assignment` 启动准备、指令构建与句柄记录 | L2261-L2587 | 327 | `modelRequest`、`buildLaunchInstructions`、`beginLaunch`、`recordWorkerHandle` | A | `vendor/deepseek/core/assignments.ts` + 原稿 §2.2 | `src/domain/launch.ts` | 共享 `store`、`engine`、`workerMcpUrl`、`workspaces`、`agyAppConfigPath`、`agyCliSettingsPath`、`onLaunchPrepared`、`onWorkerHandleSaved`；被 `dispatchLaunches` 调用 |
| `Watchdog` 异常自动暂停与硬预算熔断 | L2588-L2746 | 159 | `tripAnomalyPause`、`budgetUsageSinceReset`、`resolveEffectiveBudget`、`tripBudgetBreaker`、`emitBudgetWarningIfNeeded`、`checkAndTripHardBudget` | C | 本项目新增（硬预算熔断 + 自动暂停，原稿无硬预算） | `src/domain/budget-and-anomaly.ts` | 共享 `store`、`engine`、`now`、`clockMs`、`settings`；被 `recordTokenUsage`、`progress`、`watchdog`、`watchdog-anomaly` 调用 |
| Token 统计、启动确认与启动回滚 | L2747-L3069 | 323 | `recordTokenUsage`、`confirmLaunch`、`abortLaunch` | A（`recordTokenUsage` 调 `checkAndTripHardBudget` 可旁路） | `vendor/deepseek/core/assignments.ts` + 本项目新增 | `src/domain/launch-settle.ts` | 共享 `store`、`engine`、`onGenerationEnded`、`workspaces`；被 `dispatchLaunches`、`AssignmentSupervisor` 调用 |
| 重启对账（`reconcileStartup` 与未完接管收口） | L3070-L3392 | 323 | `recordTakeoverItem`、`settleTakeoverOpIfDone`、`reconcileStartup` | A（含 B 类接管断点恢复分支） | 原稿 §5/§6 + 本项目新增 | `src/domain/startup-reconcile.ts` | 共享 `store`、`now`、`onGenerationEnded`；仅 `CoordinatorServer.start` 调用 |
| `Input` 追问、`Thread` 订阅与 `Trigger` 接入 | L3393-L4460 | 1068 | `start`、`setTurn`、`buildCorePendingWorkerInputs`、`pendingInputs`、`markInputsDelivered`、`follow`、`escalateFollow`、`subscribeThread`、`threadClosed`、`unsubscribeThread`、`markEventRetracted`、`requestAssessment`、`finishAssessment`、`claimEvents`、`ingestEvent` | A（核心 `follow`/`pendingInputs`/`markInputsDelivered` 与 `local:T-*` Fast Path；外部 `Thread` 订阅/评估属 C 边缘） | `vendor/deepseek/core/intake.ts`、`evals.ts` + 原稿 §3.1/§3.2 | `src/domain/follow-inputs.ts`（L3393-L3737）+ `src/domain/events-threads.ts`（L3738-L4460，超 600 行需再按订阅/事件拆分） | 共享 `store`、`engine`、`tickets`、`settings`、`policy`；被 `http-mcp`、`resident-router`、`local-source`、`source-poller` 调用 |
| 工单控制（暂停/取消/恢复）与进度回报 | L4461-L4834 | 374 | `control`、`endCoreAssignmentAndRetry`、`confirmStopped`、`observeWorkerEvent`、`finishRateLimit`、`confirmInterrupted`、`progress` | A（`progress` 内调 `checkAndTripHardBudget` 可旁路） | `vendor/deepseek/core/assignments.ts` + 原稿 §4.1/§8.2 | `src/domain/control.ts` | 共享 `store`、`engine`、`now`、`onGenerationEnded`、`policy`；被 `control-plane-ops`、`AssignmentSupervisor`、`http-mcp` 调用 |
| `Attention` 提出、答复与外部事件门控桥接 | L4835-L5223 | 389 | `referenceReaderCtx`、`eventGateCtx`、`parkForActiveChildren`、`withdrawAttention`、`expireAttention`、`raiseAttention`、`resolveAttention` | A | 原稿 §8.2 + 本项目新增（外部事件审批门控） | `src/domain/attention.ts` | 共享 `store`、`engine`、`now`、`clockMs`、`policy`；被 `http-mcp`、`control-plane-ops`、`AssignmentSupervisor` 调用 |
| 完工验收门禁、提交结果与失败处理 | L5224-L5980 | 757 | `beginVerification`、`prepareVerification`、`finishVerification`、`commitResult`、`dependenciesCurrent`、`recoverCodexAnswer`、`recoverMissedAnswer`、`verifyMissedResult`、`resumeVerification`、`verifyAndComplete`、`complete`、`captureReportDraftOnFailure`、`fail` | A（含 C 类 `evaluateCompletionModelProof` L5443、`isCanarySessionOrWorkspace` L5656，B 类 `codex-app-server` 预处理 L5525、`recoverCodexAnswer` L5755，均可旁路） | `vendor/deepseek/core/replies.ts` + 原稿 §2.2/§4.2 + 本项目新增（模型证明/交付门禁/草稿抢救） | `src/domain/completion-gate.ts`（L5224-L5754）+ `src/domain/recovery-fail.ts`（L5755-L5980） | 共享 `store`、`engine`、`workspaces`、`landingGate`、`maxGateRetries`、`agyBrainDirs`、`onGenerationEnded`、`verifyingInFlight`；被 `AssignmentSupervisor`、`watchdog` 调用 |
| 人工核销（`reconcile`）、`handback` 与孤儿安全自愈 | L5981-L6731 | 751 | `needsReconcile`、`verifyExecutionAndLeaseConsistency`、`releaseVerifiedLease`、`getReconcileAudit`、`reconcile`、`handbackTrigger`、`maybeAutoReclaimCancelledWorktree`、`canSafelyAutoRecoverRow`、`safeAutoRecoverOrphan` | A（核心 `needsReconcile`/`reconcile`/`safeAutoRecoverOrphan`；`handbackTrigger` 为外部事件退回，可旁路） | 原稿 §6 + 本项目新增（安全核销与工作树回收） | `src/domain/reconcile.ts`（L5981-L6546）+ `src/domain/handback-autorecover.ts`（L6547-L6731） | 共享 `store`、`engine`、`workspaces`、`onGenerationEnded`、`policy`；被 `control-plane-ops`、`watchdog`、`http-mcp` 调用 |
| 调度循环（`dispatchTick`）与链式召回代理 | L6732-L7297 | 566 | `prepareExecution`、`evaluateDue`、`listReadyWaitingParents`、`hasPendingReconcileWork`、`dispatchLaunches`、`reconcileUncertainInputs`、`dispatchDeliveries`、`dispatchTick`、`dispatchStops`、`canReadReference`、`getTicketCheckpoint`、`read` | A | `vendor/deepseek/core/engine.ts` + 原稿 §3.3/§4.1 | `src/domain/dispatch.ts` | 共享 `store`、`engine`、`workspaces`、`deferredInputUntilMs`、`settings`；被 `AssignmentSupervisor`、`http-mcp` 调用 |
| 跨窗/跨池执行接管与迁移停止屏障 | L7298-L8423 | 1126 | `takeOverExecution`、`executeTakeover`、`isMigrationFrozen`、`saveMigrationCheckpoint`、`prepareNextPendingAssignmentForMigration`、`enforceMigrationStopBarrier`、`finalizeStoppedMigration` | B（路线 §8 明确跨窗和跨池接管放到 L4/L5 以后） | 原稿 §8.2 扩展（本项目新增跨池迁移协议） | `src/domain/takeover-entry.ts` + `src/domain/takeover-barrier.ts`（各 ≤600 行） | 仅共享 `store`、`engine`、`tickets`、`onGenerationEnded`、`activeTakeoverOps`、`policy`；外部仅被 `control-plane-ops`、`resident-router`、`http-mcp` 调用 |

- **按分类汇总行数（总计 8423 行）**：
  - A 核心：**7138 行**（84.7%，含少量内嵌可旁路的 C 类外部订阅与模型证明门禁判断）
  - B 后置入口：**1126 行**（13.4%，簇 15 跨窗/跨池接管迁移）
  - C 暂缓：**159 行**（1.9%，簇 6 异常自动暂停与硬预算熔断）
- **建议拆分顺序（面向 L1 T1.2，目标 `src/domain.ts ≤ 3000` 行，新文件均 ≤ 600 行）**：
  1. 簇 15 跨窗/跨池接管迁移（预计 -1126 行，耦合最低且属 B 类，拆 2 文件）→ 约 7297 行
  2. 簇 6 异常暂停与硬预算（预计 -159 行，C 类独立）→ 约 7138 行
  3. 簇 8 重启对账（预计 -323 行，仅启动时调用）→ 约 6815 行
  4. 簇 13 人工核销/`handback`/自愈（预计 -751 行，拆 2 文件）→ 约 6064 行
  5. 簇 12 完工验收门禁与失败恢复（预计 -757 行，拆 2 文件）→ 约 5307 行
  6. 簇 11 `Attention`（-389 行）+ 簇 10 控制与进度（-374 行）→ 约 4544 行
  7. 簇 14 调度循环 `dispatch`（预计 -566 行）→ 约 3978 行
  8. 簇 9 `follow`/事件/订阅（预计 -1068 行，拆 2～3 文件）→ 约 2910 行（达标 ≤3000 行；若需进一步瘦身可再拆簇 3 视图投影 -768 行或簇 4 调度选单 -409 行）
- **疑似重复逻辑或死代码**：
  - `recoverCodexAnswer`（`src/domain.ts:L5755-L5758`）：4 行纯透传别名包装 `recoverMissedAnswer`，仅遗留给旧 Codex 测试与调用方。
  - `cleanupLegacyAgyAppState`（`src/domain.ts:L560-L575`）：历史 `agy-app` 独立池迁移期遗留清理逻辑，现行双池已合并 `agy-app` → `agy-cli`。
  - `tokenDir` 默认值（`src/domain.ts:L506`）：仍硬编码 `'.codex/tmp/worker-tokens'`，与 AGY App 主入口约定不一致（仅在未传 `options.tokenDir` 时生效）。
  - `buildChannelRef`（`src/domain.ts:L407-L418`）与 `src/resident-router.ts:L55` 的 `buildLocalChannelRef` 功能重复。

### 1.2 `src/http-mcp.ts`（总计 3853 行）

| 职责簇名称 | 行号范围 | 约行数 | 主要方法 | 分类 | 来源 | 建议拆出的目标文件 | 耦合风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MCP 工具声明（`ROUTER_TOOLS`/`WORKER_TOOLS`）与协议/解析辅助 | L1-L855 | 855 | `ROUTER_TOOLS`（L200-L515）、`WORKER_TOOLS`（L516-L576）、`sha256Hex`、`timingSafeHexEqual`、`readJsonBody`、`sendJson`、`compactTicketForRouter`、`compactOutboxForRouter`、`parseTaskInputs`、`AdminBackupAbortError` | A（`ROUTER_TOOLS` 含 C 类 `sa_memory`/`sa_diagnose`/`sa_subscribe`、B 类 `sa_takeover`、F 类 `sa_open_panel` 声明） | 原稿 §2.1/§3.3 + 本项目新增 | `src/http/tool-schemas.ts`（L200-L576）+ `src/http/protocol.ts`（L577-L855） | 无私有状态；供全部 HTTP/MCP 处理器复用 |
| `CoordinatorServer` 构造、生命周期、守护锁与定时器 | L856-L1619 | 764 | `constructor`、`start`、`stop`、`acquireDaemonLock`、`writeDaemonInfo`、`syncAutoRoutePolicyMirror`、`reconcileAutoRoutePolicyFromDisk`、`syncWorkerSessionsMirror`、`notifyChange`、`runDispatchTick`、`runWatchdogTick`、`notifyTerminalDesktop`、`notifyAttentionDesktop` | A（构造与 `start` 内接线 B 类 `CodexAppServerAdapter` L911，C 类 `ForgeChannel` L938、`SourcePoller` L1094/L1472、`WatchdogSemantic` L1065-L1072、`IndependentWatchdog` L1061） | 原稿 §5/§6 + 本项目新增 | 保留核心在 `src/http-mcp.ts`，锁/镜像/桌面通知拆至 `src/http/daemon-state.ts`（约 260 行） | 持有全部 33 个实例字段；全文件耦合中枢 |
| HTTP 总路由表、鉴权与管理员/备份端点 | L1620-L1967 | 348 | `checkHostAndOrigin`、`handleHttp`、`verifyRouterAuth`、`verifyAdminAuth`、`handleAdminReconcileCancel`、`handleBackupEndpoint` | A（302 行）+ D（`/backup` L1922-L1967，46 行）；`handleHttp` 分发 C 类 `/sources/poll` L1682、`/watchdog/explain` L1718 及 F 类 `/router/delivery-audit` L1742 | 本项目新增（安全护栏与运维端点） | 路由表保留在 `src/http-mcp.ts`；管理员/备份拆至 `src/http/admin-routes.ts` | 依赖 `domain`、`supervisor`、`paths`、`authToken`、`adminToken`、`stopped` |
| `Router` MCP 传输层（SSE/Session）与 `Channel` 绑定 | L1968-L2293 | 326 | `handleRouterEndpoint`、`parseChannelArgs`、`assertChannelConsistent`、`resolveSessionChannel`、`peekSubmitChannel` | A（含 F 类面板资源读取 `resources/list`/`resources/read`） | 原稿 §4.1/§4.2 + 本项目新增 | `src/http/router-mcp-transport.ts` | 共享 `sessions`、`outboxRelay`、`residentRouter`、`panelHtmlProvider`、`domain` |
| 看板投影、轮询触发、`sa_wait` 队列与前台接管端点 | L2294-L2674 | 381 | `refreshTranscriptUsagesThrottled`（L2294-L2299）、`runSourcePollOnce`（L2300-L2314）、`buildPanelStructuredContent`/`buildPools`/`recentOutbox`（L2315-L2417）、`evaluateWaitTargets`/`resolveWaiter`/`evaluateWaiters`/`wakeAllWaiters`（L2418-L2547）、`handleForeground`（L2548-L2664）、`checkForeground`（L2665-L2674） | A（146 行）+ F（看板投影 103 行）+ B（`handleForeground` 117 行）+ C（`runSourcePollOnce` 15 行） | 原稿 §4.1/§8.2 + 本项目新增 | `src/http/panel-data.ts` + `src/http/wait-queue.ts` + `src/http/foreground-routes.ts` | 共享 `waitQueue`、`domain`、`controlPlane`、`windowLedger`、`sourcePoller` |
| `Router` HTTP 控制面端点与调用者鉴权 | L2675-L3020 | 346 | `buildResidentRouterSession`、`executeResidentRouterTool`、`invokeToolForResidentRouter`、`handleRouterTurn`、`handleRouterHeartbeat`、`handleEventsEndpoint`（L2811-L2884）、`handleThreadLifecycleEndpoint`（L2885-L2926）、`handlePolicyEndpoint`、`resolveExplicitCallerIdentity` | A（230 行）+ C（`handleEventsEndpoint` 74 行含外部来源与本地直通、`handleThreadLifecycleEndpoint` 42 行） | 原稿 §2.1/§3.1/§3.2 + 本项目新增 | `src/http/router-routes.ts` | 共享 `domain`、`residentRouter`、`supervisor`、`windowLedger`、`stopped` |
| `Router` MCP 工具分发（`executeRouterTool`） | L3021-L3628 | 608 | `executeRouterTool`（14 个 `sa_*` 工具：`sa_memory`、`sa_policy`、`sa_wait`、`sa_submit`、`sa_follow`、`sa_subscribe`、`sa_status`、`sa_read`、`sa_takeover`、`sa_spawn_subtask`、`sa_control`、`sa_diagnose`、`sa_resolve_attention`、`sa_open_panel`） | A（471 行）+ C（`sa_memory` L3059-L3077 19 行、`sa_subscribe` L3271-L3307 37 行、`sa_diagnose` L3561-L3574 14 行）+ B（`sa_takeover` L3407-L3456 50 行）+ F（`sa_open_panel` L3610-L3626 17 行） | 原稿 §2.1/§3.2/§3.3/§4.1 + 本项目新增 | `src/http/router-tools-query.ts` + `src/http/router-tools-control.ts`（各 ≤600 行） | 共享 `domain`、`supervisor`、`outboxRelay`、`controlPlane`、`waitQueue`、`paths` |
| `Worker` MCP 回调端点与 AGY App 回执领取 | L3629-L3853 | 225 | `handleWorkerEndpoint`（`sa_worker_progress`/`sa_worker_attention`/`sa_worker_report`/`sa_worker_handback`）、`recordAgyAppEndpoint`、`handleRouterPushClaim`、`drainOutbox` | A | 原稿 §2.2/§4.1 + 本项目新增（`/router/push-claim`） | `src/http/worker-mcp.ts` + `src/http/push-claim.ts` | 共享 `domain`、`supervisor`、`outboxRelay`、`windowLedger`、`residentRouter`、`stopped` |

- **按分类汇总行数（总计 3853 行，按子段精确核算）**：
  - A 核心：**3319 行**（86.1%）
  - C 暂缓：**201 行**（5.2%，`runSourcePollOnce` + `handleEventsEndpoint` 整体暂按 C 计 + `handleThreadLifecycleEndpoint` + `sa_memory`/`sa_subscribe`/`sa_diagnose`）
  - B 后置入口：**167 行**（4.3%，`handleForeground` + `sa_takeover`）
  - F 冻结：**120 行**（3.1%，看板投影 + `sa_open_panel`）
  - D 基础设施：**46 行**（1.2%，`/backup` 端点）
- **建议拆分顺序（面向 L1 T1.3，目标 `src/http-mcp.ts ≤ 1000` 行）**：
  1. 工具声明与协议辅助（L200-L855，预计 -656 行，零状态耦合）→ 约 3197 行
  2. `Router` 工具分发 `executeRouterTool`（L3021-L3628，预计 -608 行，拆 2 文件）→ 约 2589 行
  3. `Worker` MCP 与 `push-claim`（L3629-L3853，预计 -225 行）→ 约 2364 行
  4. `Router` HTTP 控制面端点（L2675-L3020，预计 -346 行）→ 约 2018 行
  5. 看板/等待队列/前台接管端点（L2294-L2674，预计 -381 行）→ 约 1637 行
  6. `Router` MCP 传输层（L1968-L2293，预计 -326 行）+ 管理员/备份路由（L1799-L1967，预计 -169 行）→ 约 1142 行
  7. 守护锁/镜像/桌面通知（预计 -260 行）→ 约 882 行（达标 ≤1000 行）
- **疑似重复逻辑或死代码**：
  - **确认死代码**：`private requestCodexAttention`（`src/http-mcp.ts:L1238-L1239`），全文件与全仓零调用。
  - **跨文件重复工具函数**：`sha256Hex`（`L577-L580`，与 `resident-router.ts:L342`、`assignment-supervisor.ts:L44`、`hooks/state.ts:L37` 重复）；`timingSafeHexEqual`（`L581-L586`，与 `resident-router.ts:L346` 重复）；`isPidAlive`（`L620-L629`，与 `cli.ts:L267`、`hooks/state.ts:L414` 重复）；`truncateText`（`L687-L690`，与 `outbox-relay.ts:L128` 重复）；`asObj`（`L587-L591`，与多处 `asRecord` 重复）。
  - **重复等待代码**：`stop()` 中 `if (this.watchdogInFlight) { try { await this.watchdogInFlight } catch {} }` 在 `L1510-L1512` 与 `L1537-L1539` 出现两次（关 HTTP 服务前后各一次）。

### 1.3 `src/cli.ts`（总计 2780 行）

| 职责簇名称 | 行号范围 | 约行数 | 主要方法 | 分类 | 来源 | 建议拆出的目标文件 | 耦合风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 参数解析、守护进程探活与 HTTP/MCP 客户端辅助 | L1-L716 | 716 | `BOOLEAN_FLAGS`、`VALUE_FLAGS`、`parseCliArgs`、`probePidState`、`readAutoRoutePolicyReadOnly`、`loadDaemonConnection`、`inspectCoordinatorState`、`assertNotBackgroundWorkerEnvironment`、`loadAdminConnection`、`callRouterMcpTool`、`callWorkerMcpTool`、`usage` | A | 本项目新增 | 保留 `parseCliArgs`/`usage` 在 `src/cli.ts`，客户端辅助拆至 `src/cli/client.ts`（约 420 行） | 无类状态；被全部子命令共用 |
| 直连宿主会话接管与 AGY App 端点同步 | L717-L831 | 115 | `runCli` 入口、`takeover <id>` 直连宿主分支（L726-L813，含 `codex resume` 与 `agy --conversation` 软链）、`saveAgyAppEndpointInfo` 同步（L814-L831） | B（97 行，L717-L813 含入口头与直连接管）+ A（18 行，L814-L831） | 原稿 §8.2 + 本项目新增 | `src/cli/takeover-commands.ts` | 仅依赖 `parseCliArgs`、`resolvePaths`、`Domain` |
| `Worker` 回调子命令与守护进程启动 | L832-L921 | 90 | `worker-progress`/`worker-attention`/`worker-report`（L832-L902）、`daemon`（L903-L921） | A | 原稿 §2.2/§5 | `src/cli/worker-and-daemon.ts` | 依赖 `callWorkerMcpTool`、`CoordinatorServer` |
| 运维与观测子命令 | L922-L1121 | 200 | `watchdog`（L922-L990）、`rex`（L991-L1000）、`watch`（L1001-L1024）、`report`（L1025-L1044）、`doctor`（L1045-L1105）、`canary`（L1106-L1121） | A（`watchdog` 基础 69 行 + `watch` 24 行 + `doctor` 61 行）+ C（`rex` 10 行 + `report` 20 行 + `canary` 16 行；注：`watchdog` 含独立守护/调参子分支） | 原稿 §6 + 本项目新增 | `src/cli/ops-observe.ts` | 调用 `IndependentWatchdog`、`rex-observer`、`report`、`canary`、`deploy` |
| 安装、发布与备份子命令 | L1122-L1302 | 181 | `deploy`（L1122-L1189，含可选 `--canary`）、`install-launchd`（L1190-L1204）、`install-hooks`（L1205-L1220）、`backup`（L1221-L1302） | F（`deploy` 68 行）+ D（`install-launchd` 15 行 + `backup` 82 行）+ A（`install-hooks` 16 行） | 本项目新增 | `src/cli/install-deploy.ts` | 调用 `deployRelease`、`installLaunchdAgents`、`installHostHooks`、`createConsistencyBackup` |
| 自动路由开关、状态查询与来源轮询 | L1303-L1530 | 228 | `on`/`off`/`policy`（L1303-L1407）、`status`（L1408-L1477）、`poll-sources`（L1478-L1508）、`read`（L1509-L1530） | A（197 行）+ C（`poll-sources` 31 行） | 原稿 §3.1/§3.3 + 本项目新增 | `src/cli/policy-query.ts` | 调用 `/policy`、`sa_status`、`sa_read`、`/sources/poll` |
| 后置 CLI 前台包装器与收件箱 | L1531-L1923 | 393 | `inbox`（L1531-L1582）、`agy`/`codex` 前台包装器（L1583-L1923） | B | 原稿 §4.1/§4.2 + 本项目新增（双 CLI 包装器） | `src/cli/surface-wrappers.ts` | 调用 `listenInbox`、`socketDisplay`、`auto-route-hook`；与 AGY App 主线完全解耦 |
| 工单控制、事件注入与子工单 | L1924-L2350 | 427 | 管理员核销 `cancel --confirm-no-active-execution`（L1924-L2009）、连接检查（L2010-L2012）、协调面 `takeover`（L2013-L2096）、`submit`（L2097-L2156）、`follow`（L2157-L2173）、`event`（L2174-L2212）、`subscribe`/`unsubscribe`（L2213-L2244）、`spawn-subtask`（L2245-L2275）、普通 `pause`/`cancel`/`resume`（L2276-L2307）、`approve`（L2308-L2350） | A（272 行）+ B（`takeover` 84 行）+ C（`event` 39 行 + `subscribe` 17 行 + `unsubscribe` 15 行 = 71 行） | 原稿 §2.1/§3.2/§8.2 + 本项目新增 | `src/cli/ticket-commands.ts` | 调用 `callRouterMcpTool`、`/admin/reconcile-cancel`、`/events` |
| 阻塞等待回执（`await-outbox`）与入口启动 | L2351-L2780 | 430 | `await-outbox`（L2351-L2766）、`isEntrypoint`（L2767-L2780） | B（`await-outbox` 416 行，默认 `surface ?? 'codex-cli'`）+ A（`isEntrypoint` 14 行） | 本项目新增 | `src/cli/await-outbox.ts` | 独立调用 `/mcp` SSE 与 `sa_status` |

- **按分类汇总行数（总计 2780 行，按子命令块精确求和）**：
  - A 核心：**1477 行**（53.1%，含 `watchdog` 69 行中基础单次巡检与独立守护子分支）
  - B 后置入口：**990 行**（35.6%，`inbox` 52 + `agy`/`codex` 341 + `await-outbox` 416 + 两处 `takeover` 97+84）
  - C 暂缓：**148 行**（5.3%，`rex` 10 + `report` 20 + `canary` 16 + `poll-sources` 31 + `event`/`subscribe`/`unsubscribe` 71）
  - D 基础设施：**97 行**（3.5%，`install-launchd` 15 + `backup` 82）
  - F 冻结：**68 行**（2.4%，`deploy` 68）
- **建议拆分顺序（面向 L1 T1.4，目标 `src/cli.ts ≤ 600` 行）**：
  1. 簇 9 `await-outbox`（预计 -416 行，B 类独立）→ 约 2364 行
  2. 簇 7 `inbox`/`agy`/`codex` 包装器（预计 -393 行，B 类独立）→ 约 1971 行
  3. 簇 8 工单控制/事件/接管命令（预计 -427 行）→ 约 1544 行
  4. 簇 1 客户端与连接辅助（预计 -420 行）→ 约 1124 行
  5. 簇 4+5 运维/安装/发布/备份（预计 -381 行）→ 约 743 行
  6. 簇 6+3+2 开关查询/`Worker`/`daemon`/直连接管（预计 -300 行）→ 约 443 行（达标 ≤600 行）
- **疑似重复逻辑或死代码**：
  - `pause`/`cancel`/`resume` 命令被拆成**两处独立 `if` 块**（`src/cli.ts:L1924-L2009` 处理管理员核销，`src/cli.ts:L2276-L2307` 处理普通控制），中间 `--workspace`/`--no-workspace` 校验逻辑（`L1955-L1965` 与 `L2279-L2289`）完全重复。
  - `takeover` 命令同样被拆成**两处独立 `if` 块**（`src/cli.ts:L726-L813` 直连宿主会话，`src/cli.ts:L2013-L2096` 调协调面 `sa_takeover`）。
  - `isPidAlive`（`src/cli.ts:L267-L270`）与 `src/http-mcp.ts:L620`、`src/hooks/state.ts:L414` 重复。

### 1.4 `src/store.ts`（总计 1174 行，目标 ≤ 1000 行）

| 职责簇名称 | 行号范围 | 约行数 | 主要符号 | 分类 | 来源 | 建议拆出的目标文件 | 耦合风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 行类型定义、SQLite 列解码器与 `Outbox` 作用域归一化 | L21-L255 | 235 | `TicketIndexRow`、`WorkerHandleRow`、`RouterSessionRow`、`EngineEffectRow`、`AfterCommitErrorRecord`、`OutboxScope`、`outboxWorkspace`、`textCol`/`nullableTextCol`/`numCol`/`nullableNumCol`/`parseJson`、`toTicketIndexRow`/`toRouterSessionRow`/`toWorkerHandleRow`/`toAttentionRecord`/`toLeaseRecord`/`toOutboxRecord` | D | 本项目新增 | `src/store/rows.ts` | 纯函数与类型；`src/store.ts` 保留全部对外 re-export |

- **建议拆分顺序（面向 L1 T1.5）**：
  1. 簇 1 行类型与解码器（预计 -220 行）→ 约 955 行（1 PR 达标 ≤1000 行）。

### 1.5 `src/workspace-manager.ts`（总计 1254 行，目标 ≤ 1000 行）

| 职责簇名称 | 行号范围 | 约行数 | 主要符号 | 分类 | 来源 | 建议拆出的目标文件 | 耦合风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 验证命令解析与默认 `LandingGate` | L139-L154、L999-L1254 | 270 | `CommandRunResult`、`WorkspaceLandingGateOptions`、`defaultRunCommand`、`assertValidVerifyCommand`、`verificationCommands`、`resolveVerificationCommands`、`createWorkspaceLandingGate` | A | 原稿 §5 + 本项目新增 | `src/workspace/landing-gate.ts` | 通过回调工厂注入默认 `WorkspaceManager` 实例，避免反向 runtime import |
| 路径/分支名规范化、原子写 JSON 与 porcelain 解析 | L155-L274 | 120 | `normalizeExistingOrResolved`、`sha256Hex`、`sanitizeSegment`、`sanitizeBranchSlug`、`validateBranchName`、`atomicWriteJson`、`extractStderrText`、`parsePorcelainStatus`、`parsePorcelainPath`、`isManagedWorktreeNodeModulesSymlink`、`filterManagedPorcelainFiles`、`countUserDirtyWorktreeFiles` | A | 原稿 §5 + 本项目新增 | `src/workspace/git-helpers.ts` | 无类状态；`src/workspace-manager.ts` 保留 `countUserDirtyWorktreeFiles` re-export |

- **建议拆分顺序（面向 L1 T1.5）**：
  1. 簇 1 `LandingGate` 与验证命令解析（预计 -250 行）→ 约 1005 行
  2. 簇 2 路径/分支/porcelain 辅助（预计 -125 行）→ 约 880 行（达标 ≤1000 行）。

### 1.6 `src/workspace-guard.ts`（总计 2119 行，目标 ≤ 1000 行）

| 职责簇名称 | 行号范围 | 约行数 | 主要符号 | 分类 | 来源 | 建议拆出的目标文件 | 耦合风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Shell 分词、语法校验与路径/测试参数守卫辅助 | L335-L680 | 346 | `stripHarmlessStderrRedirect`、`detectUnsupportedShellSyntax`、`splitAndTokens`、`isTokenSafeInsideWorkspace`、`isRelativeSafeWorkspacePath`、`isSafeGitRev`/`isSafeGitRevRange`、`stripSafeGitLeadingC`、`isAllowedNodeLoaderSpec`、`isSafePytestArgs`、`isSafeGoPackageArg`、`hasRecursiveRmCommand`、`isExactWorkerCallbackTool`、`isAllowedNodeTestArg`、`isSafeLocalScriptArg` | A | 原稿 §8.4 + 本项目新增 | `src/workspace-guard/shell-helpers.ts` | 纯函数，零类状态 |
| Git 段命令白名单规则 | L681-L987 | 307 | `isAllowedGitSegment` | A | 原稿 §8.4 + 本项目新增 | `src/workspace-guard/git-rules.ts` | 依赖 `shell-helpers.ts` |
| 只读命令段与 Codex 写命令自动放行规则 | L988-L1237 | 250 | `isSafeReadOnlyPathArg`、`isAllowedReadOnlySegment`、`isScopedReadOnlyWorkspaceCommandAllowed`、`isCodexWriteCommandAutoApproved` | A | 原稿 §8.4 + 本项目新增 | `src/workspace-guard/readonly-commands.ts` | 依赖 `shell-helpers.ts` 与 `git-rules.ts` |
| 本地 worktree 写命令白名单 | L1238-L1653 | 416 | `isScopedLocalWorktreeCommandAllowed` | A | 原稿 §8.4 + 本项目新增 | `src/workspace-guard/worktree-commands.ts` | 依赖 `shell-helpers.ts`、`git-rules.ts`、`readonly-commands.ts` |

- **建议拆分顺序（面向 L1 T1.5）**：
  1. 簇 1 Shell 与参数守卫辅助（预计 -340 行）→ 约 1780 行
  2. 簇 4 本地 worktree 写命令白名单（预计 -410 行）→ 约 1370 行
  3. 簇 2 Git 段规则 + 簇 3 只读与自动放行规则（预计 -550 行）→ 约 820 行（达标 ≤1000 行）。

### 1.7 `src/resident-router.ts`（总计 1866 行，目标 ≤ 1000 行）

| 职责簇名称 | 行号范围 | 约行数 | 主要符号 | 分类 | 来源 | 建议拆出的目标文件 | 耦合风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 公开与内部类型接口 | L84-L339 | 256 | `TurnEnvelope`、`ResidentRouterModelStatus`、`AppliedRouterOp`、`RouterTurnBinding`、`PersistedRouterTriggerDoc`、`RouterReconcileSummary`、`ResidentRouterContextSnapshot`、`ResidentRouterTurnRequest`/`Response`、`ResidentRouterHandler*`、`ResidentRouterOptions`、`QueuedTurnItem`、`PersistedResidentRouterState`、`LiveRouterHostSlot`、`FastPathMatch` | A | 原稿 §2.1 + 本项目新增 | `src/router/types.ts` | 纯类型定义；`src/resident-router.ts` 保留全部对外类型 re-export |
| Prompt 构造、信封参数注入与纯辅助函数 | L53-L83、L340-L609 | 300 | `buildLocalChannelRef`、`sha256Hex`、`timingSafeHexEqual`、`isMutatingToolCall`、`extractOpMetadata`、`parseSoftTimeoutEnv`、`extractUsageCandidate`、`turnEnvelopeKey`、`applyTurnEnvelopeToToolArgs`、`buildResidentRouterPrompt` | A | 原稿 §2.1 + 本项目新增 | `src/router/helpers.ts` | 纯函数；保留 `turnEnvelopeKey`/`applyTurnEnvelopeToToolArgs`/`buildResidentRouterPrompt` re-export |
| 零模型 Fast Path 判定 | L979-L1264 | 286 | `tryFastPath` | A | 原稿 §3.2 + 本项目新增 | `src/router/fast-path.ts` | 通过上下文对象注入只读查询与控制回调 |

- **建议拆分顺序（面向 L1 T1.5）**：
  1. 簇 1 类型接口（预计 -240 行）→ 约 1625 行
  2. 簇 2 Prompt 构造与纯辅助（预计 -290 行）→ 约 1335 行
  3. 簇 3 零模型 Fast Path（预计 -280 行）→ 约 1055 行（含少量 `export` 收敛预计降至 ~970 行达标 ≤1000 行）。

### 1.8 `src/adapters/agy-cli.ts`（总计 1630 行，目标 ≤ 1000 行）

| 职责簇名称 | 行号范围 | 约行数 | 主要符号 | 分类 | 来源 | 建议拆出的目标文件 | 耦合风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 接口类型、环境清理、429 判定与 Worker Prompt 构造 | L89-L322 | 234 | `AgyCliAsyncError`、`AgyCliAttentionBridge*`、`AgyCliAdapterOptions`、`PendingRpc`、`ManagedAgyCliSession`、`stripInheritedHostEnv`、`isRateLimitSignal`、`withStatus429`、`validateRelativeDirFlags`、`buildAgyCliResumeCommand`、`buildAgyCliWorkerPrompt` | A | 原稿 §2.2 + 本项目新增 | `src/adapters/agy-cli-helpers.ts` | 纯函数与类型；保留公开导出 re-export |
| ACP 权限桥接、入站行协议分发、模型切换与异步提示流 | L491-L540、L674-L876、L965-L1103 | 390 | `handlePermissionRequest`、`handleInboundLine`、`tryApplyRoleModel`、`startAsyncPrompt` | A | 原稿 §2.2 + 本项目新增 | `src/adapters/agy-cli-protocol.ts` | 通过上下文接口回调 `AgyCliAdapter` 的 RPC/状态/事件方法；排在 T1.5 最后以便衔接 T1.6 实跑宿主验收 |

- **建议拆分顺序（面向 L1 T1.5）**：
  1. 簇 1 类型与纯辅助（预计 -220 行）→ 约 1410 行
  2. 簇 2 ACP 协议与异步提示流（预计 -380 行）→ 约 1030 行（按需外提 `resolveAgyLogDirCandidates`/timer/usage 同步辅助降至 ~940 行达标 ≤1000 行）。

---

## 2. AGY App 主线调用链

每跳标注 `文件:函数:行号`。链路中涉及的 **B 类** 与 **C 类** 模块均标明“硬依赖”或“可旁路”（**F 类**冻结项亦标出）。

### 2.1 主线：输入一句话 → 下单 → 执行 → 回报 → 完工门禁 → `Outbox` → 回执到达

1. **Hook 拦截与端点同步**：`bin/auto-route-hook.mjs` → `src/hooks/auto-route-hook.ts:runAutoRouteHookCli:L577` → `runHook:L60` → `src/hooks/agy-runtime.ts:maybeSyncAgyAppEndpoint:L106`（调用处 `L79`）→ `fetch POST /router/turn`（`src/hooks/auto-route-hook.ts:L506`）。
2. **`Router` 受理与推理**：`src/http-mcp.ts:handleHttp:L1637`（分支 `L1658`）→ `handleRouterTurn:L2726` → `src/resident-router.ts:handleTurn:L1265` →（未命中 Fast Path）`drain:L1566` → `executeBatch:L1589` → `executeWithHostSession:L1758` → `src/router-context-cache.ts:buildRouterContinuityLines:L76`（调用处 `L1766`；内部调 `src/decision-memory.ts:callDecisionMemory` **【C 类，可旁路】**）→ `src/adapters/agy-router-driver.ts:executeTurn:L440`（`session/prompt` 回连 HTTP `/mcp`）。
3. **下单入队**：`src/http-mcp.ts:handleRouterEndpoint:L1968` → `executeResidentRouterTool:L2700` → `executeRouterTool:L3021`（`sa_submit` 分支 `L3173`）→ `src/domain.ts:submit:L1493` → `createTickets:L1617` → `src/assignment-supervisor.ts:scheduleDispatch:L534`。
4. **后台派发与启动**：`src/assignment-supervisor.ts:executePoolDispatch:L450` → `src/domain.ts:dispatchTick:L7208` → `dispatchLaunches:L6835` → `beginLaunch:L2384`（`modelRequest:L2261` 调 `src/model-router.ts:selectRoleModel:L128` **【F 类，硬依赖（只读模型选型）】**）→ `prepareExecution:L6732`（`worker_threads` 跑 `src/prepare-worktree.ts`）→ `src/adapters/agy-cli.ts:startAssignment:L1108`（默认 `this.useSeatbelt = false` `L353`，`src/adapters/seatbelt.ts` **【B 类，可旁路】**）→ `src/domain.ts:confirmLaunch:L2764`。
5. **`Worker` 回报**：`bin/worker-mcp-bridge.mjs` → `src/bridges/worker-mcp-bridge.ts:runWorkerMcpBridge:L24` → `POST /mcp/worker` → `src/http-mcp.ts:handleWorkerEndpoint:L3629`（`sa_worker_report` 分支 `L3728`）→ `src/assignment-supervisor.ts:submitWorkerReport:L661`。
6. **完工门禁与落账**：`src/domain.ts:prepareVerification:L5328` → `beginVerification:L5224` → `finishVerification:L5337`：
   - 静默确认：`src/adapters/agy-cli.ts:confirmQuiescence:L1442`；
   - 三级模型证明：`src/domain.ts:L5443` 调 `src/model-proof.ts:evaluateCompletionModelProof:L700` + `src/adapters/agy-cli.ts:verifyRuntimeModelEvidence:L637` **【C 类，可旁路】**；
   - 交付门禁：`src/domain.ts:L5536` 调 `this.landingGate(ctx)`（定义于 `src/http-mcp.ts:L961-L1011` → `src/forge-delivery-runner.ts:runForgeDeliveryWithReconcile:L18` + `src/forge-channel.ts` **【C 类，可旁路：`local_only` 不调远端；关闭 `forgeDelivery` 时强制仅走本地 `verify`】**）；
   - 本地快速合入：`src/domain.ts:L5587` 调 `src/workspace-manager.ts:tryFastForwardLocalOnly:L986` + `src/delivery-truth.ts:buildLocalDeliveryRecord:L49`；
   - 金丝雀清理判断：`src/domain.ts:L5656` 调 `src/worktree-lifecycle.ts:isCanarySessionOrWorkspace:L22` **【C 类，可旁路】**；
   - 提交落账入 `Outbox`：`src/domain.ts:commitResult:L5667` → `store.enqueueOutbox`（写 `src/delivery-audit.ts:recordDeliveryGenerated:L34` **【F 类，硬依赖（防丢回执）】**）。
7. **回执回到原窗口（双路径）**：
   - **路径 A（空闲主动推送 `/router/push-claim`）**：`src/http-mcp.ts:drainOutbox:L3850` → `src/outbox-relay.ts:drainOutbox:L794` → `scheduleAgyAppIdlePushes:L655` → `pushAgyAppOutboxIfIdle:L705` → `sendSyncTrigger:L91`（注入 `[后台回执] <nonce>`）→ `src/hooks/auto-route-hook.ts:L212`（`pushClaimMatch`）→ `POST /router/push-claim` → `src/http-mcp.ts:handleRouterPushClaim:L3797` → `src/outbox-relay.ts:consumePushClaim:L599` → Hook `confirmOutbox`（`L262`）→ `POST /router/heartbeat` → `src/window-session-ledger.ts:handleHeartbeatRequest:L256` → `src/outbox-relay.ts:acknowledge:L296` → `src/delivery-ledger.ts:ackOutboxBatchWithIsolation:L140` **【F 类，硬依赖（防重复/越级确认）】**。
   - **路径 B（下次发话自动补收）**：用户下次发话 → `POST /router/turn` → `src/window-session-ledger.ts:registerWindowForRouterTurn:L167` → `src/outbox-relay.ts:consumeForHeartbeat:L500` → 返回 `deliveredOutbox` → `src/hooks/auto-route-hook.ts:L559-L570`（`formatOutboxReceipts` 展示并异步 `ackOutbox` 确认）。

### 2.2 暂停链路（Pause）

Hook `POST /router/turn`（`src/hooks/auto-route-hook.ts:L506`）→ `src/resident-router.ts:handleTurn:L1265` → 零模型 Fast Path `tryFastPath:L979`（按编号 `L1053` 或按标题 `L1181`）或 Slow Path `sa_control(action='pause')`（`src/http-mcp.ts:L3492`）→ `src/control-plane-ops.ts:controlOrReconcile:L260` → `src/domain.ts:control:L4461` → `src/assignment-supervisor.ts:scheduleControls:L520` → `src/domain.ts:dispatchStops:L7225` → `src/adapters/agy-cli.ts:requestStop:L1378` + `confirmQuiescence:L1442` → `src/domain.ts:confirmStopped:L4621`。**无 B/C 硬依赖**。

### 2.3 恢复链路（Resume）

Hook `POST /router/turn`（`src/hooks/auto-route-hook.ts:L506`）→ `src/resident-router.ts:tryFastPath:L979` 或 Slow Path `sa_control(action='resume')`（`src/http-mcp.ts:L3492`）→ `src/control-plane-ops.ts:controlOrReconcile:L260` → `src/domain.ts:control:L4461`（`ensurePendingAssignmentForResume:L3530`）→ `src/assignment-supervisor.ts:scheduleDispatch:L534` → `src/domain.ts:dispatchLaunches:L6835` → `src/adapters/agy-cli.ts:resumeSession:L1554` / `startAssignment:L1108`。**无 B/C 硬依赖**。

### 2.4 追问链路（Follow / 定向追加）

- **显式 `/t T-x` 或 `/sa-follow T-x`**：`src/resident-router.ts:tryFastPath:L979`（`followMatch` 分支 `L1102`；直通模式由 `src/hooks/auto-route-hook.ts:L292` → `POST /events`）→ `src/domain.ts:ingestEvent:L4101`（命中 `local:T-x` Fast Path）→ `src/assignment-supervisor.ts:scheduleDispatch:L534`。（注：`ingestEvent` 内含外部事件/多义评估分支 **【C 类，可旁路】**。）
- **自然语言追问**：`src/resident-router.ts:executeBatch:L1589` → `sa_follow`（`src/http-mcp.ts:L3236`）→ `src/domain.ts:follow:L3544` → `src/assignment-supervisor.ts:scheduleDeliveries:L500` → `src/domain.ts:dispatchDeliveries:L7011` → `src/adapters/agy-cli.ts:deliverInput:L1337`。

### 2.5 `Attention` 答复链路

- **提出**：`sa_worker_attention`（`src/http-mcp.ts:L3704`）→ `src/domain.ts:raiseAttention:L5007` → 入 `Outbox`；或原生权限桥接 `src/adapters/agy-cli.ts:handlePermissionRequest:L495` → `src/assignment-supervisor.ts:requestNativeAttention:L140` → `src/domain.ts:raiseAttention:L5007`。
- **原窗答复**：Hook `POST /router/turn` → `src/resident-router.ts:tryFastPath:L979`（显式 `答复 ATT-...` `L1139` 或单待决短答 `L1225`）或 Slow Path `sa_resolve_attention`（`src/http-mcp.ts:L3575`）→ `src/control-plane-ops.ts:resolveAttention:L433` → `src/domain.ts:resolveAttention:L5083` → 原生审批走 `src/assignment-supervisor.ts:resolveNativeRequest:L122`，否则 `scheduleDispatch:L534` 派发答复输入。**无 B/C 硬依赖**。

### 2.6 重启对账链路（Startup Reconcile）

`src/cli.ts:runCli:L717`（`daemon` 分支 `L903`）→ `new CoordinatorServer`（构造前执行升级一致性备份与 worktree 清理）→ `src/http-mcp.ts:start:L1428`：
1. `reconcileAutoRoutePolicyFromDisk` + `syncWorkerSessionsMirror`；
2. `src/domain.ts:reconcileStartup:L3116`（恢复/校验未完 `verifying`/`running`/`pause_requested`/`cancel_requested`；内含未完接管迁移恢复 **【B 类，可旁路】** 与 `codex-app-server` 句柄分支 **【B 类，可旁路】**）；
3. `src/resident-router.ts:reconcileStartup:L1455`（恢复未决 trigger）；
4. `src/window-session-ledger.ts:reconcileStaleActiveRouterSessions:L451`；
5. 过期残留 `native_request` `Attention`（`src/http-mcp.ts:L1459`）+ `src/assignment-supervisor.ts:restoreActiveWorkerTokens:L357`；
6. 启动定时器：
   - `watchdogTimer`（`src/http-mcp.ts:L1464` → `runWatchdogTick` → `src/watchdog.ts:inspectOnce:L640`，其中 `checkAndTripHardBudget` `L773`、`semanticProbe` `L780-L781`、`handleAutoStopSuspect` `L785`/`L1004`、`diagnose` `L791` 均为 **【C 类，可旁路】**）；
   - `sourcePollerTimer`（`src/http-mcp.ts:L1472` **【C 类，可旁路】**）。

---

## 3. 模块接线清单（`src/` 全部 77 个 `.ts` 文件）

| 文件 | 行数 | 功能 | 在哪里启动 | 是否已有开关 | 来源 | 分类 |
| --- | --- | --- | --- | --- | --- | --- |
| `src/adapters/agy-cli.ts` | 1634 | AGY CLI `Executor` 适配器（AGY App 后台 `Worker` 池） | daemon 启动（`http-mcp.ts` 构造） | 无（`useSeatbelt` 默认 `false`） | 原稿 §2.2 + 本项目新增 | A |
| `src/adapters/agy-model-session.ts` | 291 | AGY 会话模型应用 RPC 辅助 | 被 `agy-cli`、`agy-router-driver`、`model-proof` 调用 | 无 | 本项目新增 | A |
| `src/adapters/agy-report-draft.ts` | 162 | 从 AGY 转录提取最新报告草稿与退避时间 | 被 `agy-cli` 调用 | 无 | 本项目新增 | A |
| `src/adapters/agy-result.ts` | 332 | AGY 转录路径解析、输入历史核对与漏报收集 | 被 `agy-cli`、`canary`、`watchdog-*` 调用 | 无 | 原稿 §5/§6 + 本项目新增 | A |
| `src/adapters/agy-router-driver.ts` | 523 | AGY 常驻 `Router` 驱动 | 被 `resident-router` 调用 | 无 | 原稿 §2.1 + 本项目新增 | A |
| `src/adapters/agy-transcript.ts` | 556 | AGY 转录 Token 用量与子代理树统计 | 被 `agy-cli`、`agy-router-driver`、`http-mcp`、`model-proof`、`watchdog-semantic`、`window-session-ledger` 调用 | 无 | 本项目新增 | A |
| `src/adapters/codex-app-server.ts` | 2001 | Codex 后台 `Executor` 适配器 | daemon 启动（`http-mcp.ts:L911`） | 无（拟增 `features.codexSurface`） | 本项目新增 | B |
| `src/adapters/codex-router-driver.ts` | 432 | Codex 常驻 `Router` 驱动 | 被 `resident-router` 调用 | 无（拟增 `features.codexSurface`） | 本项目新增 | B |
| `src/adapters/codex-transcript.ts` | 473 | Codex rollout 转录解析与健康统计 | 被 `codex-*`、`http-mcp`、`canary`、`model-proof`、`watchdog-*`、`window-session-ledger` 调用 | 无（拟增 `features.codexSurface`） | 本项目新增 | B |
| `src/adapters/process-group.ts` | 295 | 进程组存活探测与安全终止 | 被适配器与 `watchdog` 调用 | 无 | 原稿 §4.1/§6 + 本项目新增 | A |
| `src/adapters/seatbelt.ts` | 324 | macOS `sandbox-exec` Seatbelt 沙箱构建 | 被 `agy-cli`（Opt-In）、`codex-app-server`（默认）调用 | `useSeatbelt` 默认 `false`（AGY） | 本项目自增（原稿/原型无） | B |
| `src/assignment-supervisor.ts` | 777 | `Assignment` 派发调度、Worker Token 与原生审批桥接 | daemon 启动（`http-mcp.ts`） | 无 | 原稿 §2.2/§4.1 + 本项目新增 | A |
| `src/backup.ts` | 397 | SQLite 一致性备份与启动 SHA 探测 | daemon 启动升级备份、`/backup` 路由、CLI `backup` | 无 | 本项目新增 | D |
| `src/bridges/router-mcp-bridge.ts` | 415 | `Router` MCP stdio→HTTP 桥接 | `bin/router-mcp-bridge.mjs` | 无 | 原稿 §2.1 + 本项目新增 | A |
| `src/bridges/worker-mcp-bridge.ts` | 94 | `Worker` MCP stdio→HTTP 桥接 | `bin/worker-mcp-bridge.mjs` | 无 | 原稿 §2.2 + 本项目新增 | A |
| `src/canary.ts` | 593 | 金丝雀发布自检套件与诊断汇总 | CLI `canary`、`deploy --canary` | `--no-canary`（默认开；拟增 `features.canaryGate`） | 本项目自增（原稿/原型无） | C |
| `src/cli-contracts.ts` | 159 | `doctor`/`policy`/`report` CLI 输出 JSON 契约校验 | 被 `cli`、`canary` 与校验脚本导入 | 无 | 本项目新增 | D |
| `src/cli.ts` | 2780 | 全部 `super-agent` CLI 子命令入口 | `bin/super-agent.mjs` | 无 | 原稿 §4 + 本项目新增 | A |
| `src/codex-inbox.ts` | 80 | Codex 前台 Unix Socket 回执注入客户端 | CLI `inbox --codex-socket` | 无（拟增 `features.codexSurface`） | 本项目新增 | B |
| `src/codex-result.ts` | 501 | Codex 回答分类、输入历史与漏报回收 | 被 `codex-app-server`、`http-mcp` 调用 | 无（拟增 `features.codexSurface`） | 本项目新增 | B |
| `src/contracts.ts` | 1389 | 全局领域类型、枚举、错误与接口契约 | 被 51 个 `src/` 模块导入 | 无 | `vendor/deepseek/core/*` 扩展 | A |
| `src/control-plane-ops.ts` | 468 | 控制/核销、接管与 `Attention` 答复协调操作 | daemon 启动（`http-mcp.ts`） | 无 | 原稿 §4.1/§8.2 + 本项目新增 | A |
| `src/decision-memory.ts` | 321 | 跨月长期决策记忆工具（`sa_memory`） | MCP 工具 `sa_memory`、`router-context-cache` | 无（拟增 `features.decisionMemory`） | 原稿 §3.3 远期/§8.1 + 本项目新增 | C |
| `src/delivery-audit.ts` | 116 | `Outbox` 投递生命周期审计记录 | 被 `delivery-ledger`、`outbox-relay`、`store`、`http-mcp`、`reference-reader` 调用 | 无 | 本项目自增（配套 6 级证据） | F |
| `src/delivery-ledger.ts` | 217 | `Outbox` 6 级投递证据校验与隔离确认 | 被 `outbox-relay`、`window-session-ledger`、`http-mcp`、`inbox` 调用 | 无 | 本项目自增（原稿/原型无） | F |
| `src/delivery-truth.ts` | 158 | 本地交付记录与 `deliveryStage` 派生计算 | 被 `domain`、`report` 调用 | 无 | 本项目新增 | A |
| `src/deploy.ts` | 489 | 发布目录切换、回滚与版本列表 | CLI `deploy` | 无 | 本项目新增 | F |
| `src/domain.ts` | 8423 | 领域核心状态机门面（含 15 个职责簇） | daemon 启动、CLI `takeover` 直连分支 | 无 | `vendor/deepseek/core/*` + 本项目新增 | A（含 B/C 子簇） |
| `src/event-attention-gate.ts` | 466 | 外部事件审批门控、多义事件与 `Attention` 缓冲 | 被 `domain`、`control-plane-ops`、`http-mcp`、`cli` 调用 | 无 | 原稿 §3.1/§3.2 + 本项目新增 | A |
| `src/event-stream.ts` | 151 | 面板与观察器 SSE/Unix Socket 事件流 | daemon 启动（`http-mcp.ts`） | 无 | 本项目新增 | D |
| `src/execution-admission.ts` | 298 | 模型准入冷却（429/故障退避）与单次降级 | 被 `domain` 调用 | 无 | 本项目新增 | A |
| `src/forge-channel.ts` | 994 | 远端 Git 托管 PR 交付与对账通道 | daemon 启动（`http-mcp.ts:L938`） | 无（拟增 `features.forgeDelivery`） | 原稿 §4.2 异步信道 + 本项目新增 | C |
| `src/forge-delivery-runner.ts` | 193 | `landingGate` 内远端交付与工作树校验编排 | daemon `landingGate`（`http-mcp.ts:L1001`） | 无（拟增 `features.forgeDelivery`） | 本项目新增 | C |
| `src/forge-providers.ts` | 492 | GitHub（`gh`）与 Gitea（`tea`）Provider 实现 | 被 `forge-channel` 调用 | 无（拟增 `features.forgeDelivery`） | 本项目新增 | C |
| `src/hooks-config.ts` | 504 | AGY/Codex 宿主 Hooks 安装与 PreTool 守卫辅助 | CLI `install-hooks`、`deploy` | 无 | 原稿 §3.1 + 本项目新增 | A |
| `src/hooks/admin-isolation.ts` | 416 | `admin/` 与 `backups/` 目录写读隔离守卫 | Hook `PreToolUse`（`auto-route-hook.ts`） | 无 | 原稿 §8.4 + 本项目新增 | A |
| `src/hooks/agy-runtime.ts` | 502 | AGY App LS 端点同步、转录尾检与重复拦截状态 | Hook `PreInvocation`（`auto-route-hook.ts`） | 无 | 本项目新增 | A |
| `src/hooks/auto-route-hook.ts` | 593 | 双宿主 Hook 主分发（分流、直通、回执领取） | `bin/auto-route-hook.mjs` | `policy`（默认 `passthrough`） | 原稿 §3.1/§4.1 + 本项目新增 | A |
| `src/hooks/coordinator-client.ts` | 322 | Hook 调用 `Coordinator` HTTP 与回执格式化 | 被 `auto-route-hook` 调用 | 无 | 本项目新增 | A |
| `src/hooks/shell-parser.ts` | 492 | Shell 只读命令与写目标路径词法解析 | 被 `auto-route-hook`、`admin-isolation`、`coordinator-client` 调用 | 无 | 原稿 §8.4 + 本项目新增 | A |
| `src/hooks/state.ts` | 439 | Hook 会话识别、`/direct` 临时租约与策略读 | 被 `hooks/*` 调用 | `policy`（默认 `passthrough`） | 本项目新增 | A |
| `src/hooks/types.ts` | 154 | Hook 共享类型与工具集合常量 | 被 `hooks/*` 导入 | 无 | 本项目新增 | A |
| `src/host-version.ts` | 101 | AGY 宿主版本解析与兼容性探测 | daemon 启动、CLI `doctor` | `SA_ENFORCE_AGY_VERSION_GUARD` | 本项目新增 | D |
| `src/http-mcp.ts` | 3853 | `Coordinator` HTTP/MCP 守护服务主控 | CLI `daemon` | 无 | 原稿 §2/§4/§5 + 本项目新增 | A（含 B/C/D/F 接线） |
| `src/inbox.ts` | 257 | CLI 前台收件箱监听与 Codex 前台显示 | CLI `inbox`、`agy`、`codex`、`canary` | 无（拟增 `features.agyCliSurface`/`codexSurface`） | 本项目新增 | B |
| `src/independent-watchdog.ts` | 363 | 独立 `Watchdog` 守护进程、调参策略与解释器 | CLI `watchdog`、`GET /watchdog/explain`、`sa_diagnose`、`resident-router` 快捷解释 | 无（拟增 `features.independentWatchdog`） | 原稿 §6 + 本项目新增 | C |
| `src/input-evidence.ts` | 729 | `Input` 信封格式与宿主历史身份核对 | 被 `agy-cli`、`agy-result`、`codex-result`、`contracts` 调用 | 无 | 本项目新增 | A |
| `src/launchd.ts` | 232 | macOS `launchd` plist 生成与安装卸载 | CLI `install-launchd`、`deploy` | 无 | 本项目新增 | D |
| `src/local-source.ts` | 197 | 本机目录事件源（`source:local`）准入过滤 | `POST /events`（`http-mcp.ts`） | `sources.local` 配置（默认空；拟增 `features.sourcePolling`） | 原稿 §3.1 + 本项目新增 | C |
| `src/model-evidence.ts` | 414 | 模型名归一化、目录枚举与推理强度一致性检查 | 被 `settings`、`model-router`、`model-proof`、`domain`、`agy-*`、`codex-router-driver` 调用 | 无 | 本项目新增 | D |
| `src/model-proof.ts` | 805 | 三级模型证明链与结单强制校验 | `domain.ts:L5443`、`agy-cli`、`agy-router-driver`、`codex-*` | 无（拟增 `features.modelProofGate`） | 本项目自增（原稿/原型无） | C |
| `src/model-router.ts` | 194 | `RoleModel` 四角色模型路由选型 | 被 `domain.ts:modelRequest` 调用 | 无 | 本项目新增 | F |
| `src/outbox-relay.ts` | 866 | `Outbox` 防抖合并、SSE 推流、AGY App 主动推送与 `push-claim` | daemon 启动（`http-mcp.ts`） | `SA_DISABLE_NOTIFICATIONS` | 原稿 §4.1/§4.2 + 本项目新增 | A |
| `src/panel.ts` | 2333 | MCP App 看板 HTML 视图与前端脚本 | `http-mcp.ts` 资源端点与 `sa_open_panel` | 无 | 原稿 §4.2 + 本项目新增 | F |
| `src/path-isolation.ts` | 313 | 敏感目录/文件规范化路径与隔离判定 | 被 `hooks/admin-isolation`、`hooks/shell-parser`、`workspace-guard`、`workspace-manager` 调用 | 无 | 原稿 §8.4 + 本项目新增 | A |
| `src/paths.ts` | 598 | 状态目录、Socket、备份与隔离目录解析 | 被 24 个 `src/` 模块导入 | `SUPER_AGENT_HOME` | 本项目新增 | D |
| `src/prepare-worktree.ts` | 36 | `worker_threads` 异步准备隔离 git worktree | 被 `domain.ts:prepareExecution` 拉起 | 无 | 本项目新增 | A |
| `src/privacy-guard.ts` | 100 | 密钥脱敏扫描与摘要清洗 | 被 `store`、`domain`、`http-mcp`、`decision-memory`、`local-source`、`window-session-ledger` 调用 | 无 | 原稿 §8.4 + 本项目新增 | D |
| `src/read-only-pipe.ts` | 170 | 只读 Shell 管道过滤器白名单求值 | 被 `workspace-guard` 调用 | 无 | 原稿 §8.4 + 本项目新增 | D |
| `src/receipt-format.ts` | 154 | 回执正文清洗、快捷控制目标匹配 | 被 `outbox-relay`、`resident-router`、`inbox`、`hooks/coordinator-client`、`watchdog-anomaly` 调用 | 无 | 原稿 §4.2 + 本项目新增 | A |
| `src/reference-reader.ts` | 579 | `sa_read` 分页引用读取（Inline & Spill 链式召回） | 被 `domain.ts:read` 调用 | 无 | 原稿 §3.3 + 本项目新增 | A |
| `src/report-metrics.ts` | 229 | 账本报表统计与失败归因指标辅助 | 被 `report.ts` 调用 | 无（拟增 `features.ledgerReport`） | 本项目新增 | C |
| `src/report.ts` | 563 | `super-agent report` 账本就绪报表生成 | CLI `report` | 无（拟增 `features.ledgerReport`） | 本项目新增 | C |
| `src/resident-router.ts` | 1866 | 双生态常驻轻量 `Router`、Fast Path 与合批调度 | daemon 启动（`http-mcp.ts`） | `SA_DISABLE_FAST_PATH` | 原稿 §2.1/§3.2 + 本项目新增 | A |
| `src/rex-observer.ts` | 413 | `super-agent rex` 终端只读看板观察器 | CLI `rex` | 无（拟增 `features.rexObserver`） | 本项目新增 | C |
| `src/router-context-cache.ts` | 129 | `Router` 近期轮次摘要与长期决策连续性注入 | 被 `resident-router.ts:L1766` 调用 | 无（长期决策部分拟随 `features.decisionMemory` 关） | 原稿 §3.3 + 本项目新增 | A |
| `src/settings.ts` | 569 | `settings.json` 白名单解析与宿主模型配置读取 | daemon 启动、CLI `doctor`/`on`/`off`/`policy` | 无 | 本项目新增 | D |
| `src/source-poller.ts` | 317 | GitHub/Gitea 外部事件源轮询器 | daemon 定时器（`http-mcp.ts:L1472`）、`POST /sources/poll`、CLI `poll-sources` | `sources.enabled` 默认未设/`false` | 原稿 §3.1 + 本项目新增 | C |
| `src/store.ts` | 1174 | SQLite WAL 聚合、事务、索引、`Outbox` 与文档存储 | 被 16 个 `src/` 模块导入 | 无 | 上游 `src/app/store.ts` + 本项目新增 | D |
| `src/subtasks.ts` | 264 | 父子 `Ticket` 层级、优先级与环依赖检查 | 被 `domain`、`event-attention-gate` 调用 | 无 | 原稿 §2.2 扩展 + 本项目新增 | A |
| `src/watchdog-anomaly.ts` | 589 | `Watchdog` 异常检测与零模型自动暂停 | 被 `watchdog`、`watchdog-semantic` 调用 | 无（拟增 `features.watchdogAutoStop`） | 原稿 §6 + 本项目新增 | C |
| `src/watchdog-semantic.ts` | 790 | `Watchdog` L2 只读语义偏离诊断钩子 | daemon 启动（`http-mcp.ts:L1065-L1072`） | `diagnoseStalls` 默认 `false` | 原稿 §6 + 本项目新增 | C |
| `src/watchdog.ts` | 1026 | `Watchdog` 巡检引擎（静默探测、重启对账、语义钩子宿主） | daemon 定时器（`http-mcp.ts:L1464`）、`POST /watchdog/once` | `watchdogIntervalMs` 默认 30s | 原稿 §6 + 本项目新增 | A（仅静默探测与重启对账） |
| `src/window-session-ledger.ts` | 581 | 前台窗口心跳、活跃 `Router` 会话与 `Outbox` 补收账本 | daemon 启动（`http-mcp.ts`） | 无 | 本项目新增 | A |
| `src/workspace-guard.ts` | 2119 | 权限选项分类、ACP 兜底权限守卫与只读命令判定 | 被 `domain`、`panel`、`resident-router`、适配器调用 | 无 | 原稿 §8.4 + 本项目新增 | A |
| `src/workspace-manager.ts` | 1254 | Git worktree 分配、租约镜像、提交预处理与快进合入 | daemon 启动、被 7 个 `src/` 模块导入 | 无 | 原稿 §5 + 本项目新增 | A |
| `src/worktree-lifecycle.ts` | 317 | 隔离 worktree 取消/合入/过期清理与金丝雀判定 | daemon 启动清理、`domain` 验收/取消后 | 无（金丝雀分支拟随 `features.canaryGate` 关） | 本项目新增 | A |

**`bin/` 薄入口说明（共 4 个文件、17 行）**：
- `bin/super-agent.mjs`（7 行）→ `src/cli.ts:runCli`
- `bin/auto-route-hook.mjs`（4 行）→ `src/hooks/auto-route-hook.ts:runAutoRouteHookCli`
- `bin/router-mcp-bridge.mjs`（3 行）→ `src/bridges/router-mcp-bridge.ts:runRouterMcpBridge`
- `bin/worker-mcp-bridge.mjs`（3 行）→ `src/bridges/worker-mcp-bridge.ts:runWorkerMcpBridge`

---

## 4. 关闭方案（供 T0.3 实施）

### 4.1 建议的 `settings.json` `features` 开关清单（默认全 `false`）

| 开关键（`features.<key>`） | 分类 | 关闭效果（代码保留不删） |
| --- | --- | --- |
| `codexSurface` | B | 不初始化 `CodexAppServerAdapter` 与 `CodexRouterHostDriver`；Hook 忽略 `host === 'codex'`；CLI `codex`、`inbox --codex-socket` 返回已关闭提示；`install-hooks` 跳过写入 Codex hooks |
| `agyCliSurface` | B | CLI `agy` 与 `inbox` 返回已关闭提示；Hook 对 `surface === 'agy-cli'` 保持直通（**不影响 AGY App 后台 Worker 使用 `AgyCliAdapter`**） |
| `crossSurfaceTakeover` | B | 不注册 `sa_takeover`；`/router/foreground` 与 CLI `takeover` 返回已关闭提示；`ResidentRouter` 跳过 `/sa takeover` 快捷分支 |
| `seatbelt` | B | 强制关闭 `adapters/seatbelt.ts` 沙箱包裹（AGY Opt-In 保持关闭；Codex 随 `codexSurface` 关闭） |
| `watchdogSemantic` | C | 忽略 `diagnoseStalls`；`http-mcp.ts` 不注入 `semanticProbe` 与 `diagnose` 钩子 |
| `watchdogAutoStop` | C | 关闭 `watchdog-anomaly.ts` 的 `handleAutoStopSuspect` 自动暂停（保留静默/孤儿确定性探测与重启对账） |
| `independentWatchdog` | C | 关闭 `sa_diagnose`、`GET /watchdog/explain`、CLI `watchdog` 独立守护/调参子命令及 `ResidentRouter`“为什么卡住”快捷诊断；`Watchdog` 改用静态默认策略 |
| `canaryGate` | C | 关闭 CLI `canary` 与 `deploy --canary`，跳过 `domain.ts:L5656` 金丝雀即时清理特判 |
| `ledgerReport` | C | 关闭 CLI `report` |
| `decisionMemory` | C | 不注册 `sa_memory` 工具；`router-context-cache.ts` 不拉取长期决策快照 |
| `sourcePolling` | C | 不启动 `sourcePollerTimer`；关闭 `POST /sources/poll`、`POST /threads/lifecycle`、`sa_subscribe`、CLI `poll-sources`/`event`/`subscribe`/`unsubscribe` 及 `POST /events` 外部来源分支（仅保留 `local:T-*` Fast Path） |
| `forgeDelivery` | C | 不初始化远端 `ForgeChannel` 推送；`landingGate` 仅执行本地校验与 `local_only` 快进合入，远端 PR/自动合入请求返回已关闭提示 |
| `rexObserver` | C | 关闭 CLI `rex` |
| `modelProofGate` | C | 跳过 `domain.ts:L5443` `evaluateCompletionModelProof` 的结单强制拒绝（保留 `assignment_model` 与 Token 记录） |
| `hardBudget` | C | 跳过 `domain.ts:L2720` `checkAndTripHardBudget` 自动熔断（保留 Token 用量累计） |

> [!NOTE]
> 已按 15 键方案经用户确认定稿。

### 4.2 最小接线点表

| 文件:行号 | 接入开关 | 最小改动说明 |
| --- | --- | --- |
| `src/settings.ts:L65` | 全部 | 在 `ALLOWED_TOP_LEVEL_KEYS` 新增 `'features'`，解析为默认全 `false` 的布尔字典 |
| `src/http-mcp.ts:L911` | `codexSurface` | 关闭时不构造 `CodexAppServerAdapter` |
| `src/http-mcp.ts:L938`、`L1001` | `forgeDelivery` | 关闭时不实例化远端 `ForgeChannel`，`landingGate` 仅执行本地校验 |
| `src/http-mcp.ts:L1061`、`L1718`、`L3561` | `independentWatchdog` | 关闭时改用静态策略；`/watchdog/explain` 与 `sa_diagnose` 返回关闭提示 |
| `src/http-mcp.ts:L1065-L1072` | `watchdogSemantic` | 关闭时不传 `semanticProbe` 与 `diagnose` |
| `src/http-mcp.ts:L1094`、`L1472`、`L1682`、`L2885`、`L3271` | `sourcePolling` | 关闭时不启 `sourcePollerTimer`；`/sources/poll`、`/threads/lifecycle`、`sa_subscribe` 拒绝并提示 |
| `src/http-mcp.ts:L1657`、`L2548`、`L3407` | `crossSurfaceTakeover` | 关闭时 `/router/foreground` 与 `sa_takeover` 返回关闭提示 |
| `src/http-mcp.ts:L201`、`L3059` | `decisionMemory` | 关闭时不注册 `decisionMemoryTool`（`sa_memory`） |
| `src/domain.ts:L2720` | `hardBudget` | 关闭时直接返回 `null` |
| `src/domain.ts:L5443` | `modelProofGate` | 关闭时仅写入审计字段，不因缺少运行态证明拒绝结单 |
| `src/domain.ts:L5656` | `canaryGate` | 关闭时跳过金丝雀即时清理特判 |
| `src/watchdog.ts:L785`、`L1004` | `watchdogAutoStop` | 关闭时不调用 `handleAutoStopSuspect` 自动暂停 |
| `src/router-context-cache.ts:L99` | `decisionMemory` | 关闭时跳过 `callDecisionMemory` |
| `src/resident-router.ts:L997`、`L1004` | `independentWatchdog` / `crossSurfaceTakeover` | 关闭时跳过“为什么卡住”与 `/sa takeover` 快捷分支 |
| `src/resident-router.ts:L654`、`L696` | `codexSurface` | 关闭时不启动 `CodexRouterHostDriver` |
| `src/adapters/agy-cli.ts:L353` | `seatbelt` | 关闭时强制 `this.useSeatbelt = false` |
| `src/hooks/auto-route-hook.ts:L60`（`host`/`surface` 判定后） | `codexSurface` / `agyCliSurface` | 对应入口直接输出直通结果 |
| `src/hooks-config.ts:L168` | `codexSurface` | 关闭时 `install-hooks` 跳过修改 Codex `hooks.json` |
| `src/cli.ts:L726`、`L922`、`L991`、`L1025`、`L1106`、`L1151`、`L1478`、`L1531`、`L1583`、`L2013`、`L2174`、`L2213`、`L2230`、`L2351` | 对应 B/C 键 | 调用已关闭子命令时返回“功能已关闭，见 docs/ROADMAP.md” |

### 4.3 关闭后受影响的现有测试（`verification/`）

T0.3 关闭开关后，需在以下测试的配置中显式打开对应 `features.*` 开关以保持既有回归覆盖：

- **`codexSurface`**：`codex-adapter.test.ts`、`native-codex.test.ts`、`tri-surface-matrix.test.ts`、`auto-route-and-session-usage.test.ts`、`f6-model-proof-and-accounting.test.ts`、`f7-tuning-and-subagent.test.ts`、`foreground.test.ts`、`w3-execution.test.ts`、`real-entrypoint-acceptance.test.ts`（注：其余引用 `codex-cli` 字符串作为池名夹具的测试按需逐个核对）。
- **`agyCliSurface`**：`foreground.test.ts`、`tri-surface-matrix.test.ts`、`auto-route-and-session-usage.test.ts`、`native-agy.test.ts`、`r2-core-interaction.test.ts`。
- **`crossSurfaceTakeover`**：`r2-core-interaction.test.ts`、`r3-remediation.test.ts`、`w4-interactive.test.ts`、`w5-continuity-and-acceptance.test.ts`、`l1-resident-router-c01-c10.test.ts`、`seam-admission-and-handback.test.ts`。
- **`seatbelt`**：`worker-seatbelt-turbo.test.ts`、`codex-adapter.test.ts`、`workspace-guard.test.ts`、`p01-safe-reconcile.test.ts`。
- **`watchdogSemantic`**：`watchdog-semantic.test.ts`、`architecture-deepening.test.ts`、`dogfooding-p0-p2.test.ts`、`seam-admission-and-handback.test.ts`、`agy-app-approval.test.ts`。
- **`watchdogAutoStop`**：`watchdog-failfast-and-audit.test.ts`、`audit-remediation.test.ts`、`architecture-deepening.test.ts`、`receipt-and-t-id-hygiene.test.ts`、`seam-admission-and-handback.test.ts`。
- **`independentWatchdog`**：`independent-watchdog.test.ts`、`memory-and-watchdog-deep.test.ts`、`live-defects-fix.test.ts`、`review-hardening.test.ts`、`w5-continuity-and-acceptance.test.ts`、`watchdog-failfast-and-audit.test.ts`。
- **`canaryGate`**：`verification-pipeline.test.ts`、`delivery-consumers-and-readiness.test.ts`、`audit-remediation.test.ts`、`reliability-p0-p1-fixes.test.ts`。
- **`ledgerReport`**：`verification-pipeline.test.ts`、`delivery-consumers-and-readiness.test.ts`、`audit-remediation.test.ts`、`reliability-p0-p1-fixes.test.ts`。
- **`decisionMemory`**：`decision-memory.test.ts`、`memory-and-watchdog-deep.test.ts`、`r1-remediation.test.ts`、`w5-continuity-and-acceptance.test.ts`、`architecture-deepening.test.ts`、`real-entrypoint-acceptance.test.ts`。
- **`sourcePolling`**：`local-source.test.ts`、`delivery-policy.test.ts`、`delivery-consumers-and-readiness.test.ts`、`perf-and-compact.test.ts`、`review-hardening.test.ts`、`w1-w5-repair.test.ts`、`live-defects-fix.test.ts`。
- **`forgeDelivery`**：`worktree-forge.test.ts`、`delivery-policy.test.ts`、`w2-verification.test.ts`、`assignment-policy.test.ts`、`subtasks-and-scheduling.test.ts`。
- **`rexObserver`**：`observer-panel.test.ts`、`f7-tuning-and-subagent.test.ts`。
- **`modelProofGate`**：`model-proof.test.ts`、`f6-model-proof-and-accounting.test.ts`、`f7-tuning-and-subagent.test.ts`、`seam-admission-and-handback.test.ts`、`watchdog-semantic.test.ts`。
- **`hardBudget`**：`audit-remediation.test.ts`、`reliability-p0-p1-fixes.test.ts`、`watchdog-semantic.test.ts`。

### 4.4 关闭 C 类功能时的数据记录保留结论

- **必须保留写入（核心回执、账本与排查依赖）**：
  1. `assignment_model` 与 Token 用量累计（关闭 `modelProofGate`/`hardBudget` 后仍需记录模型与成本）。
  2. `delivery_audit` 与 `outbox_ack`（支撑 F 类 `delivery-ledger` 6 级证据，防丢回执与重复确认）。
  3. `watchdog` 确定性状态（静默探测、重启对账与 `alertMap` 恢复通知）。
  4. `local_delivery`（区分“已合入主工作区”与“仅提交隔离分支未合入”，保障 10 步验收第 10 步真实性）。
- **可随对应开关停止写入**：`decision_memory` 记录、`source_cursor` 轮询游标、`forge_requested`/`forge_steps`/`forge_result` 远端交付文档、`watchdog_diagnosis` 语义诊断记录、`canary` 状态产物。

### 4.5 6 项本项目自增机制来源与定性（对照 [开发路线 §8](../ROADMAP.md#8-与原设计稿对照)）

| 自增机制 | 对应模块 | 定性 | 依据 |
| --- | --- | --- | --- |
| 三级模型证明 | `src/model-proof.ts` | **C 暂缓** | 原稿/原型无；关闭结单强制拒绝，保留 `assignment_model` 记录 |
| 6 级投递证据 | `src/delivery-ledger.ts`、`src/delivery-audit.ts` | **F 冻结** | 对应已复现的多窗丢回执、越级确认与重复投递故障；保持开启、不改不扩 |
| 金丝雀发布门禁 | `src/canary.ts` | **C 暂缓** | 原稿/原型无；L6 按需接回 |
| 形式化不变量 | `.agents/skills/verify-formal-super-agent/` | **F 冻结** | 不在 `src/` 运行时路径内；按硬规则 7 不再扩充，仅随现有门禁保留 |
| 硬预算熔断 | `src/domain.ts:L2642-L2746` | **C 暂缓** | 原稿无硬预算；关闭自动熔断，保留 Token 用量累计 |
| 宿主 Seatbelt | `src/adapters/seatbelt.ts` | **B 后置入口** | AGY 默认已关（`useSeatbelt=false`），主要保护 Codex；随 L5 `codex-cli` 接回 |

---

## 5. 对 `docs/ROADMAP.md` §4 的分类修订摘要

相对初版分类表，共 5 处修订，已同步更新至 [开发路线 §4](../ROADMAP.md#4-模块分类)并经用户确认定稿：

1. **`store`**：从 **A 核心** 移除，仅保留在 **D 基础设施**（消除初版重复列名）。
2. **`delivery-ledger`**：从 **A 核心** 移入 **F 冻结**（与 `delivery-audit` 同组，对应防丢回执/越级确认故障，保持开启、不改不扩）。
3. **`model-evidence` / `model-proof` 拆清职责**：将 `model-evidence`（模型名归一化、目录枚举与推理强度一致性检查）归入 **D 基础设施**；**C 暂缓** 仅写 `model-proof`（三级模型证明结单强制门禁）。
4. **B 后置入口补全遗漏范围**：显式补入 `domain.ts` 跨窗/跨池接管迁移（`takeOverExecution`、`sa_takeover`、`/router/foreground`）、`super-agent inbox`、`super-agent await-outbox`（与路线 §8 “核心只做暂停、恢复、答复”一致）。
5. **§4 备注定稿数据保留原则**：明确关闭 C 类时保留 `assignment_model`/Token、`delivery_audit`/`outbox_ack`、`watchdog` 确定性状态与 `local_delivery` 四类记录，其余随开关停止写入。
