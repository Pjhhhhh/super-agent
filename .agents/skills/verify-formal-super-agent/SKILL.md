---
name: verify-formal-super-agent
description: "Exhaustive property-based invariant checks for Super Agent's highest-risk state machines: locked Orchestrator submodel proof, write lease quiescence safety, and approval/post-takeover Fast Path authorization. Use before changing model-proof, domain lease release, approval intent, or ResidentRouter Fast Path."
---

# Verify Formal Super Agent

采用轻量 TypeScript 穷举不变量检查（不引入重型 TLA+/Lean 外部工具链），直接执行仓库真实源码验证 5 条高危不变量：

1. **精确模型锁定结单不变量**：`modelLocked: true` 且配置了具体 `planner`/`executor` 子模型时，若真实转录仅含 `outer_only` 或 `alias_only`（如 T-36 双模型转录），`evaluateCompletionModelProof` 绝不允许返回 `ok: true`。
2. **写租约静默安全不变量**：`handle.status` 为 `launching`/`running`/`waiting` 且未确认静默（`confirmedQuiescent !== true`）时，`Domain.needsReconcile` 绝不释放写租约。
3. **审批与接管后控制不变量**：否定/拒绝/疑问/引用语料绝不产出 `allow: true`；合法持有窗口在 `foregroundRevision ∈ {0, 1, 2}` 下发送 `恢复重试`、暂停态精确标题 `恢复 t 任务` 或失败态精确标题 `恢复 t 任务` 全部命中 Fast Path，错标题 `恢复 其他任务 任务` 绝不误命中 Fast Path。
4. **升代边界元数据不变量**：`Domain.recordGenerationBoundary` 覆盖 `control('resume')`、`reconcile('retry')`、`safeAutoRecoverOrphan` 与门禁自动重试 4 条路径，统一单调推进 `budgetBaseGeneration` 并留存 `lastStopReason`。
5. **超时安全裕量与同仓并发写变基落盘不变量**：`HOOK_ROUTER_TURN_TIMEOUT_MS - DEFAULT_SOFT_TIMEOUT_MS >= 10_000` 且 `30_000 - HOOK_ROUTER_TURN_TIMEOUT_MS >= 5_000`；同仓并行独立文件 `local_only` 写工作树通过 `landLocalOnlyWorktree` 自动 `git rebase` + `--ff-only` 全部落入主分支，同文件冲突自动 `git rebase --abort` 保持工作树干净不误标合入，主目录存在未提交改动时绝不覆盖。

## Coverage & Sync Record

- `sync_commit`: `9204736`
- 覆盖文件与函数：
  - `src/model-proof.ts`：`evaluateAgyRuntimeEvidence`、`evaluateCompletionModelProof`
  - `src/domain.ts`：`needsReconcile`、`checkAndTripHardBudget`、`tripAnomalyPause`、`dispatchStops`、`recordGenerationBoundary`
  - `src/workspace-guard.ts`：`classifyApprovalOptionIntent`
  - `src/receipt-format.ts`：`resolveFastControlTarget`
  - `src/resident-router.ts`：`DEFAULT_SOFT_TIMEOUT_MS`、`ResidentRouter.handleTurn`、`buildResidentRouterPrompt`
  - `src/hooks/auto-route-hook.ts`：`HOOK_ROUTER_TURN_TIMEOUT_MS`、`runAutoRouteHook`
  - `src/worktree-lifecycle.ts`：`landLocalOnlyWorktree`
  - `src/workspace-manager.ts`：`WorkspaceManager.tryFastForwardLocalOnly`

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
- 不覆盖外部真实 AGY/Codex 远端服务行为、跨进程崩溃与网络分叉；改动上述覆盖文件后必须重新运行本检查，并用 `maintain-formal-verification-skill` 推进 `sync_commit`。
