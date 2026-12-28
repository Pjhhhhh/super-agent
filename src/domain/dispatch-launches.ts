/** @author Pjh */
import type { Engine } from '../../vendor/deepseek/core/index.ts'
import {
  isNoWorkspace,
  resolveEffectiveExecutionPool,
  type AccessMode,
  type AssignmentRateLimit,
  type AssignmentView,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type InputDeliveryView,
  type LaunchContext,
  type PoolKey,
  type WorkerHandle,
  type WorkerInput,
} from '../contracts.ts'
import type { DispatchHandle, DispatchSummary } from '../domain.ts'
import { parseRetryAfterMs } from '../execution-admission.ts'
import type { Store, TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { isDescendantOf } from '../subtasks.ts'
import type { AllocatedWorktree, WorkspaceManager } from '../workspace-manager.ts'
import type { ReconcileContext } from './reconcile.ts'

export type StoredInputDeliveryRecord = InputDeliveryView & {
  inFlightAttemptId?: string | null
  assignmentId?: string | null
  generation?: number | null
  sentAt?: string | null
}

export interface DispatchContext {
  readonly store: Store
  readonly engine: Engine
  readonly settings: HostRoutingSettings
  readonly workspaces?: WorkspaceManager
  readonly delivering: Map<string, Promise<void>>
  readonly stopping: Map<string, Promise<void>>
  readonly deferredInputUntilMs: Map<string, number>
  readonly now: () => string
  readonly requireTicket: (idOrCoreId: string) => TicketIndexRow
  readonly activeHandle: (row: TicketIndexRow) => WorkerHandleRow | undefined
  readonly ticketAccount: (row: TicketIndexRow) => string
  readonly resolveIsolateWorktreeMode: (row: TicketIndexRow) => 'auto' | 'always' | 'never'
  readonly findRepoOccupations: (row: TicketIndexRow) => { workspaceDir: string; repoCommonDir: string; accessMode: AccessMode }[]
  readonly isSameOrSubpath: (candidatePath: string, containerPath: string) => boolean
  readonly evaluateChildBlockers: (parentId: string) => {
    readonly activeBlockers: readonly unknown[]
    readonly terminalBlockers: readonly unknown[]
  }
  readonly isRateLimited: (row: TicketIndexRow) => boolean
  readonly rateLimit: (row: TicketIndexRow) => AssignmentRateLimit | undefined
  readonly recordRateLimit: (ticketId: string, assignmentId: string, generation: number) => AssignmentRateLimit | undefined
  readonly selectRunnable: () => TicketIndexRow[]
  readonly isMigrationFrozen: (ticketId: string) => boolean
  readonly beginLaunch: (ticketId: string) => DispatchHandle | null
  readonly recordWorkerHandle: (handle: WorkerHandle, ctx: LaunchContext) => void
  readonly confirmLaunch: (input: {
    ticketId: string
    assignmentId: string
    generation: number
    launchAttemptId: string
    handle: WorkerHandle
  }) => AssignmentView | null
  readonly abortLaunch: (input: {
    ticketId: string
    poolKey: PoolKey
    assignmentId: string
    generation: number
    launchAttemptId: string
    reason: string
    isRateLimit429?: boolean
    retryAfterMs?: number | null
    model?: string | null
    account?: string | null
  }) => { readonly rateLimit?: AssignmentRateLimit; readonly waitReason: string | null }
  readonly getStoredInputDeliveries: (ticketId: string) => StoredInputDeliveryRecord[]
  readonly saveStoredInputDeliveries: (ticketId: string, records: readonly StoredInputDeliveryRecord[]) => void
  readonly buildCorePendingWorkerInputs: (row: TicketIndexRow, activeGeneration: number) => WorkerInput[]
  readonly pendingInputs: (id: string) => WorkerInput[]
  readonly markInputsDelivered: (
    id: string,
    assignmentId: string,
    generation: number,
    inputIds: readonly string[],
    hostTurnId?: string,
  ) => boolean
  readonly needsReconcile: (
    id: string,
    reason: string,
    assignmentId: string,
    generation: number,
    opts?: { readonly confirmedQuiescent?: boolean },
  ) => unknown
  readonly confirmInterrupted: (id: string, assignmentId: string, generation: number, reason: string) => unknown
  readonly confirmStopped: (id: string, assignmentId: string, generation: number) => unknown
  readonly resumeVerification: (
    id: string,
    adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
  ) => Promise<unknown>
  readonly reconcileCtx: () => ReconcileContext
}

export function isRateLimitError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error
    && (error.status === 429 || error.status === '429')
}

export async function prepareExecution(
  ctx: DispatchContext,
  launchCtx: LaunchContext,
  row: TicketIndexRow,
  adapter?: HostWorkerAdapter,
): Promise<LaunchContext> {
  const manager = ctx.workspaces
  if (!manager || isNoWorkspace(row.workspaceDir) || launchCtx.accessMode !== 'write') return launchCtx
  const rawIsolateMode = ctx.resolveIsolateWorktreeMode(row)
  const hasPendingVirtualLease = ctx.store.listLeases().some(
    lease => lease.ticketId === row.id && lease.workspaceDir === `sa:worktree-pending:${row.id}`,
  )
  const isolateMode = (
    hasPendingVirtualLease
    && rawIsolateMode !== 'never'
    && manager.inspectWorkspace(row.workspaceDir).isGitRepo
  )
    ? 'always'
    : rawIsolateMode
  const otherOccupations = ctx.findRepoOccupations(row)
  const existing = ctx.store.getDoc<AllocatedWorktree>('worktree', row.id)
  ctx.store.saveDoc('prepare_workspace_started', launchCtx.launchAttemptId, true)
  const {tree, workspaceDir, repoCommonDir} = await manager.prepareWrite({
    workspaceDir: row.workspaceDir,
    ticketId: row.id,
    generation: launchCtx.generation,
    ...(row.title ? { title: row.title } : {}),
    isolateMode,
    ...(existing ? { existing } : {}),
    otherOccupations,
  })
  ctx.store.atomic(() => {
    const current = ctx.requireTicket(row.id)
    if (current.launchAttemptId !== launchCtx.launchAttemptId || current.status !== 'launching') throw new Error('工单已变更')
    if (!tree) {
      const overlapsWorkspace = (otherDir: string) =>
        !otherDir.startsWith('sa:worktree-pending:')
        && (ctx.isSameOrSubpath(otherDir, workspaceDir) || ctx.isSameOrSubpath(workspaceDir, otherDir))
      const overlappingLease = ctx.store.listLeases().find(
        lease => lease.ticketId !== row.id && overlapsWorkspace(lease.workspaceDir),
      )
      if (overlappingLease) {
        throw new Error(`回退原工作目录失败：目录 ${workspaceDir} 已被工单 ${overlappingLease.ticketId} 租约占用`)
      }
      for (const parentRow of ctx.store.listTicketIndices({ status: 'verifying' })) {
        if (parentRow.id === row.id) continue
        const join = ctx.store.getDoc<{ workspaceDir?: string; workspaceProtected?: boolean }>('parent_join', parentRow.id)
        if (join?.workspaceProtected && join.workspaceDir && overlapsWorkspace(join.workspaceDir) && !isDescendantOf(ctx.store, row.id, parentRow.id)) {
          throw new Error(`回退原工作目录失败：目录 ${workspaceDir} 受父工单 ${parentRow.id} 汇聚保护`)
        }
      }
    }
    if (tree) ctx.store.saveDoc('worktree', row.id, tree)
    const launchBaseCommit = tree?.baseCommit ?? manager.currentCommit(workspaceDir)
    if (launchBaseCommit) {
      ctx.store.saveDoc('launch_base_commit', launchCtx.launchAttemptId, launchBaseCommit)
    }
    ctx.store.updateTicketIndex({
      ...current,
      repoCommonDir,
      ...(tree ? { isolateWorktree: true } : {}),
    })
    ctx.store.releaseLease(row.id, launchCtx.assignmentId)
    ctx.store.acquireLease({workspaceDir, repoCommonDir, ticketId: row.id,
      assignmentId:launchCtx.assignmentId, generation:launchCtx.generation, mode:launchCtx.accessMode, dirty:false, acquiredAt:ctx.now()})
  })
  return {...launchCtx, repoCommonDir, workspaceDir, instructions: tree
    ? launchCtx.instructions + '\n只在隔离目录 ' + workspaceDir + ' 工作（分支 ' + tree.branchName + '）；' + (adapter?.adapter === 'codex-app-server'
      ? 'Codex 沙箱保护 .git 只读，请勿自行执行 git add/commit/push，修改就绪后直接调用 sa_worker_report 由 Coordinator 统一提交合入。'
      : '调用 sa_worker_report 前必须精确 git add 目标文件并完成本地 git commit（严禁 git add -A 与 git push）。')
    : launchCtx.instructions}
}

export function evaluateDue(ctx: DispatchContext): void {
  ctx.engine.evaluateDue()
}

export function listReadyWaitingParents(ctx: DispatchContext): string[] {
  const ready: string[] = []
  for (const row of ctx.store.listTicketIndices({ status: 'verifying' })) {
    if (!row.activeAssignmentId) continue
    const join = ctx.store.getDoc<{ assignmentId: string; generation: number }>('parent_join', row.id)
    if (join && join.assignmentId === row.activeAssignmentId && join.generation === row.activeGeneration) {
      if (ctx.evaluateChildBlockers(row.id).activeBlockers.length === 0) {
        ready.push(row.id)
      }
    }
  }
  return ready
}

export function hasPendingReconcileWork(ctx: DispatchContext): boolean {
  if (ctx.store.threads.active().some(t => t.pending.length > 0 || t.evaluating !== undefined)) return true
  if (ctx.store.listEffects('delivery').length > 0) return true
  if (listReadyWaitingParents(ctx).length > 0) return true
  return ctx.store.listTicketIndices().some(t =>
    (t.status === 'queued' && !ctx.isRateLimited(t))
    || t.status === 'pause_requested'
    || t.status === 'cancel_requested'
    || (t.status === 'needs_reconcile' && t.stopTarget === 'cancelled'))
}

export async function dispatchLaunches(
  ctx: DispatchContext,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
  poolFilter?: PoolKey,
): Promise<DispatchSummary> {
  ctx.engine.evaluateDue()
  const launched: string[] = []
  const errors: { ticketId: string; message: string }[] = []

  const poolScope = poolFilter ? resolveEffectiveExecutionPool(poolFilter) : undefined
  const candidates = ctx.selectRunnable().filter(
    candidate => (!poolScope || resolveEffectiveExecutionPool(candidate.poolKey) === poolScope)
      && !ctx.isMigrationFrozen(candidate.id),
  )
  const executorFor = (pool: PoolKey) => adapters[ctx.settings.pools[resolveEffectiveExecutionPool(pool)].adapter] ?? adapters.memory
  const executors = new Set(candidates.map(candidate => executorFor(candidate.poolKey)))
  await Promise.all([...executors].map(async executor => {
    for (const candidate of candidates.filter(item => executorFor(item.poolKey) === executor)) {
      let plan: DispatchHandle | null
      try {
        plan = ctx.beginLaunch(candidate.id)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const latest = ctx.store.getTicketIndex(candidate.id)
        if (latest && latest.status === 'queued') {
          ctx.store.updateTicketIndex({ ...latest, status: 'paused', waitReason: msg, updatedAt: ctx.now() })
        }
        errors.push({ ticketId: candidate.id, message: msg })
        continue
      }
      if (!plan) continue
      const adapterKind = ctx.settings.pools[resolveEffectiveExecutionPool(plan.poolKey)].adapter
      const adapter = adapters[adapterKind] ?? adapters.memory
      if (!adapter || adapterKind === 'agy-app') {
        const reason = adapterKind === 'agy-app' ? 'AGY App 已退出后台执行池，禁止启动 App Worker' : `缺少适配器 ${adapterKind}`
        ctx.abortLaunch({
          ticketId: plan.ticketId,
          poolKey: plan.poolKey,
          assignmentId: plan.ctx.assignmentId,
          generation: plan.ctx.generation,
          launchAttemptId: plan.ctx.launchAttemptId,
          reason,
        })
        errors.push({ ticketId: plan.ticketId, message: reason })
        continue
      }

      try {
        const launchCtx = await prepareExecution(ctx, plan.ctx, candidate, adapter)
        const current = ctx.requireTicket(plan.ticketId)
        if (current.status !== 'launching' || current.launchAttemptId !== launchCtx.launchAttemptId) continue
        ctx.store.saveDoc('launch_requested', launchCtx.launchAttemptId, true)
        const handle = await adapter.startAssignment(launchCtx, plan.roleModel)
        ctx.recordWorkerHandle(handle, launchCtx)
        const confirmed = ctx.confirmLaunch({
          ticketId: plan.ticketId,
          assignmentId: launchCtx.assignmentId,
          generation: launchCtx.generation,
          launchAttemptId: launchCtx.launchAttemptId,
          handle,
        })
        if (confirmed) launched.push(plan.ticketId)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const rate429 = isRateLimitError(error)
        const aborted = ctx.abortLaunch({
          ticketId: plan.ticketId,
          poolKey: plan.poolKey,
          assignmentId: plan.ctx.assignmentId,
          generation: plan.ctx.generation,
          launchAttemptId: plan.ctx.launchAttemptId,
          reason: msg,
          isRateLimit429: rate429,
          retryAfterMs: rate429 ? parseRetryAfterMs(msg) : undefined,
          model: plan.roleModel.model,
          account: ctx.ticketAccount(candidate),
        })
        errors.push({ ticketId: plan.ticketId, message: aborted.rateLimit ? aborted.waitReason ?? msg : msg })
      }
    }
  }))

  return { launched, delivered: [], stopped: [], errors }
}
