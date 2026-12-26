---
name: verify-formal-super-agent
description: "Exhaustive property-based invariant checks for Super Agent's highest-risk state machines: locked Orchestrator submodel proof, write lease quiescence safety, and approval/post-takeover Fast Path authorization. Use before changing model-proof, domain lease release, approval intent, or ResidentRouter Fast Path."
---

# Verify Formal Super Agent

采用轻量 TypeScript 穷举不变量检查（不引入重型 TLA+/Lean 外部工具链），直接执行仓库真实源码验证 8 条高危不变量：

1. **精确模型锁定结单不变量**：`modelLocked: true` 且配置了具体 `planner`/`executor` 子模型时，若真实转录仅含 `outer_only` 或 `alias_only`（如 T-36 双模型转录），`evaluateCompletionModelProof` 绝不允许返回 `ok: true`。
2. **写租约静默安全不变量**：`handle.status` 为 `launching`/`running`/`waiting` 且未确认静默（`confirmedQuiescent !== true`）时，`Domain.needsReconcile` 绝不释放写租约。
3. **审批与接管后控制不变量**：否定/拒绝/疑问/引用语料绝不产出 `allow: true`；合法持有窗口在 `foregroundRevision ∈ {0, 1, 2}` 下发送 `恢复重试`、暂停态精确标题 `恢复 t 任务` 或失败态精确标题 `恢复 t 任务` 全部命中 Fast Path，错标题 `恢复 其他任务 任务` 绝不误命中 Fast Path。
4. **升代边界元数据不变量**：`Domain.recordGenerationBoundary` 覆盖 `control('resume')`、`reconcile('retry')`、`safeAutoRecoverOrphan` 与门禁自动重试 4 条路径，统一单调推进 `budgetBaseGeneration` 并留存 `lastStopReason`。
5. **超时安全裕量与同仓并发写变基落盘不变量**：`HOOK_ROUTER_TURN_TIMEOUT_MS - DEFAULT_SOFT_TIMEOUT_MS >= 10_000` 且 `30_000 - HOOK_ROUTER_TURN_TIMEOUT_MS >= 5_000`；同仓并行独立文件 `local_only` 写工作树通过 `landLocalOnlyWorktree` 自动 `git rebase` + `--ff-only` 全部落入主分支，同文件冲突自动 `git rebase --abort` 保持工作树干净不误标合入，主目录存在未提交改动时绝不覆盖。
6. **跨执行面路径与敏感凭证隔离不变量**：跨 Hook `checkAdminIsolationBlock`（Worker 态）、`buildCodexSensitiveFilesystemMap`、`buildSeatbeltProfile` 与 `evaluateAgyWorkerPermission`（含 `apply_patch` 补丁头）4 个隔离执行面，穷举验证全部 9 项 `SENSITIVE_STATE_FILE_NAMES`、`auth.token`、`admin/admin.token`、`backups/`、`worker-claims/`、`direct-turns/` 全部阻断，而 Worker 自身 `--token-file` 与工作区内写入放行。
7. **人类回执卫生、三层祖先迁移冻结豁免与 AGY 模型匹配不变量**：`formatOutboxReceipts`、`formatInboxReceiptLines` 与 `OutboxRelay` 合并批次绝不泄露独立内部工单号、物理 `/worktrees/<8hex>/` 路径或 `sa_read outbox:` 提示，同时完整保留 GFM 表格与分支名；父→子→孙三层工单树在祖先 `takeover_migration` 冻结期间全部继承 `Domain.isMigrationFrozen` 与 `Watchdog` 巡检豁免；`agyModelsMatch(candidate, expectedModelId)` 在显示名别名与错模型矩阵下双向准确。
8. **常驻路由轮换连续性、Codex 自动放行安全与进程排除不变量**：`ResidentRouter` 在达到 `maxSessionTurns` 或 `maxSessionCachedTokens` 阈值轮换会话时，触发轮换的该回合必须重新注入前序滚动摘要、会话内续轮不重复注入、旧会话凭证立即失效且累计 Token 无损归档；`isCodexWriteCommandAutoApproved` 在原始与 `/bin/zsh -lc` / `/bin/sh -c` 包裹 × 工作区内/外矩阵下仅放行安全本地测试/提交，全部拒绝 `rm`、`git push/reset`、网络访问与越界 `cwd`；`scanAssignmentProcessTreeAsync` 永不返回 `process.pid` 或 `excludePids`；`resolvePoolRoleModel` 按复杂度与 `reviewer` 角色精确路由。

## Coverage & Sync Record

- `sync_commit`: `750121b`
- 覆盖文件与函数：
  - `src/model-proof.ts`：`evaluateAgyRuntimeEvidence`、`evaluateCompletionModelProof`
  - `src/model-router.ts`：`resolvePoolRoleModel`
  - `src/domain.ts`：`needsReconcile`、`checkAndTripHardBudget`、`tripAnomalyPause`、`dispatchStops`、`recordGenerationBoundary`、`isMigrationFrozen`
  - `src/workspace-guard.ts`：`classifyApprovalOptionIntent`、`evaluateAgyWorkerPermission`、`isCodexWriteCommandAutoApproved`
  - `src/receipt-format.ts`：`resolveFastControlTarget`
  - `src/resident-router.ts`：`DEFAULT_SOFT_TIMEOUT_MS`、`ResidentRouter.handleTurn`、`buildResidentRouterPrompt`
  - `src/adapters/agy-router-driver.ts` / `src/adapters/codex-router-driver.ts`：`RouterHostDriver` 接缝
  - `src/adapters/process-group.ts`：`scanAssignmentProcessTreeAsync`、`terminateProcessGroup`、`terminateAssignmentProcessTree`、`assertNoAssignmentProcessesSync`
  - `src/control-plane-ops.ts`：`CoordinatorControlPlane`
  - `src/window-session-ledger.ts`：`WindowSessionLedger`、`isPollutedInternalRouterSessionRow`
  - `src/hooks/auto-route-hook.ts`：`HOOK_ROUTER_TURN_TIMEOUT_MS`、`runAutoRouteHook`
  - `src/worktree-lifecycle.ts`：`landLocalOnlyWorktree`
  - `src/workspace-manager.ts`：`WorkspaceManager.tryFastForwardLocalOnly`
  - `src/path-isolation.ts`：`SENSITIVE_STATE_FILE_NAMES`、`collectWorkerProtectedHomePaths`、`buildCodexSensitiveFilesystemMap`、`extractToolWriteTargetPaths`
  - `src/hooks/admin-isolation.ts`：`checkAdminIsolationBlock`
  - `src/adapters/seatbelt.ts`：`buildSeatbeltProfile`
  - `src/adapters/agy-result.ts`：`resolveAgyBrainDirCandidates`、`resolveAgyTranscriptPath`、`checkAgyInputInHistory`、`collectAgyMissedResult`
  - `src/watchdog.ts`：`Watchdog.isNormalWaitExempt`
  - `src/outbox-relay.ts`：`OutboxRelay.consumeForHeartbeat`
  - `src/model-evidence.ts`：`agyModelsMatch`

## Run

```bash
node --import tsx .agents/skills/verify-formal-super-agent/scripts/check-invariants.ts
```

退出码 `0` 表示全部不变量成立；非 `0` 时 stderr 输出违反的不变量名称与最小反例输入。

## Bounds & Scope

- 不变量 1 覆盖 `modelLocked ∈ {true, false}` × `executor ∈ {gemini-helium-high, gemini-helium-low}` × T-36 真实双模型与具体执行模型转录矩阵。
- 不变量 2 覆盖 `handle.status ∈ {launching, running, waiting, stopped, failed}` × `confirmedQuiescent ∈ {false, true}` × 干净基线写工作树，以及 `checkAndTripHardBudget` / `tripAnomalyPause` → `dispatchStops` × `quiescent ∈ {false, true}` 的停机与写租约静默守卫。
- 不变量 3 覆盖 12 条肯定/否定/疑问/引用语料，以及 `foregroundRevision ∈ {0, 1, 2}` 下的 `恢复重试`、暂停态/失败态精确标题 `恢复 t 任务` 与错标题 `恢复 其他任务 任务`。
- 不变量 4 覆盖 `control('resume')`、`reconcile('retry')`、`safeAutoRecoverOrphan` 与门禁自动重试 4 条升代路径的 `budgetBaseGeneration` 单调递增与 `lastStopReason` 留存。
- 不变量 5 覆盖超时常数预算不等式（Hook 与 Router 软超时裕量 `>= 10_000ms`、宿主 Hook 上限 `30_000ms` 裕量 `>= 5_000ms`）以及不相交并发写 / 同文件冲突回滚 / 脏主目录保护 3 类 Git 状态矩阵。
- 不变量 6 覆盖 9 项敏感状态文件 + 5 类受保护路径 × 4 个执行面（Hook / Codex 沙箱映射 / Seatbelt SBPL / AGY ACP 权限与补丁头）的正反隔离矩阵。
- 不变量 7 覆盖回执卫生（含 7 条合并批次）、父→子→孙三层祖先迁移冻结豁免与 3 组 `agyModelsMatch` 正反矩阵。
- 不变量 8 覆盖 `ResidentRouter` 的轮次与缓存双阈值轮换（滚动摘要重注、旧凭证失效、累计 Token 归档）、`isCodexWriteCommandAutoApproved` 8×3×2 命令与路径矩阵、`scanAssignmentProcessTreeAsync` 的 `excludePids` 保护与 `resolvePoolRoleModel` 4 组路由矩阵。
- 不覆盖外部真实 AGY/Codex 远端服务行为、跨进程崩溃与网络分叉；改动上述覆盖文件后必须重新运行本检查，并用 `maintain-formal-verification-skill` 推进 `sync_commit`。
