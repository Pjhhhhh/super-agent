/** @author Pjh */
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isNoWorkspace,
  resolveEffectiveExecutionPool,
  type AccessMode,
  type AssignmentRateLimit,
  type ExecutionPoolKey,
  type HostRoutingSettings,
  type LeaseRecord,
  type PoolKey,
  type RoleModel,
  type TicketStatus,
  type TicketView,
} from '../contracts.ts'
import { selectModelForDispatch } from '../execution-admission.ts'
import { readReleaseMeta } from '../paths.ts'
import type { Store, TicketIndexRow } from '../store.ts'
import { getTicketMeta, isDescendantOf, type TicketSchedulingMeta } from '../subtasks.ts'
import type { AllocatedWorktree, WorkspaceManager } from '../workspace-manager.ts'

export interface SchedulingContext {
  readonly store: Store
  readonly workspaces?: WorkspaceManager
  readonly selfRepoDirs: readonly string[]
  readonly settings: HostRoutingSettings
  readonly clockMs: () => number
  readonly manualPoolBackoff: ReadonlyMap<PoolKey, number>
  readonly ticketHoldsSlot: (row: TicketIndexRow) => boolean
  readonly waitingForChildren: (row: TicketIndexRow) => boolean
  readonly isSameOrSubpath: (candidatePath: string, containerPath: string) => boolean
  readonly blockedReason: (row: TicketIndexRow) => string | null
  readonly isRateLimited: (row: TicketIndexRow) => boolean
  readonly view: (row: TicketIndexRow) => TicketView
  readonly modelRequest: (row: TicketIndexRow) => {
    readonly baseModel: RoleModel
    readonly locked: boolean
  }
  readonly ticketAccount: (row: TicketIndexRow) => string
  readonly rateLimit: (row: TicketIndexRow) => AssignmentRateLimit | undefined
}

export function countPoolSlots(
  ctx: Pick<SchedulingContext, 'ticketHoldsSlot'>,
  poolKey: PoolKey,
  rows: readonly TicketIndexRow[],
): number {
  const execPool = resolveEffectiveExecutionPool(poolKey)
  return rows.filter(row => resolveEffectiveExecutionPool(row.poolKey) === execPool && ctx.ticketHoldsSlot(row)).length
}

export function countExclusiveExec(
  ctx: Pick<SchedulingContext, 'waitingForChildren' | 'ticketHoldsSlot'>,
  rows: readonly TicketIndexRow[],
): number {
  return rows.filter(row =>
    (row.status === 'verifying' && !ctx.waitingForChildren(row))
    || (ctx.ticketHoldsSlot(row) && row.accessMode === 'exclusive_exec'),
  ).length
}

export function resolveIsolateWorktreeMode(
  ctx: Pick<SchedulingContext, 'store'>,
  row: TicketIndexRow,
  meta: TicketSchedulingMeta = getTicketMeta(ctx.store, row.id),
): 'auto' | 'always' | 'never' {
  if (meta.isolateWorktreeMode === 'auto' || meta.isolateWorktreeMode === 'always' || meta.isolateWorktreeMode === 'never') {
    return meta.isolateWorktreeMode
  }
  return row.isolateWorktree ? 'always' : 'auto'
}

function ticketTransitivelyDependsOn(
  ctx: Pick<SchedulingContext, 'store'>,
  candidateId: string,
  targetId: string,
): boolean {
  if (candidateId === targetId) return false
  const visited = new Set<string>()
  const stack = [candidateId]
  while (stack.length > 0) {
    const currentId = stack.pop()!
    if (visited.has(currentId)) continue
    visited.add(currentId)
    const current = ctx.store.getTicketIndex(currentId)
    if (!current) continue
    for (const depId of current.dependencies) {
      if (depId === targetId) return true
      if (!visited.has(depId)) stack.push(depId)
    }
  }
  return false
}

export function findRepoOccupations(
  ctx: Pick<SchedulingContext, 'store' | 'workspaces' | 'isSameOrSubpath'>,
  row: TicketIndexRow,
): { workspaceDir: string; repoCommonDir: string; accessMode: AccessMode }[] {
  if (!ctx.workspaces || isNoWorkspace(row.workspaceDir)) return []
  const inspection = ctx.workspaces.inspectWorkspace(row.workspaceDir)
  if (!inspection.isGitRepo) return []
  const matchesRepo = (otherWorkspaceDir: string, otherRepoCommonDir: string): boolean => {
    if (isNoWorkspace(otherWorkspaceDir)) return false
    if (otherRepoCommonDir === row.repoCommonDir || otherRepoCommonDir === inspection.repoCommonDir) return true
    if (ctx.isSameOrSubpath(otherWorkspaceDir, row.workspaceDir)) return true
    if (inspection.topLevelDir && (otherWorkspaceDir === inspection.topLevelDir || otherWorkspaceDir.startsWith(inspection.topLevelDir + sep))) {
      return true
    }
    return false
  }
  const occupations: { workspaceDir: string; repoCommonDir: string; accessMode: AccessMode }[] = []
  const activeStatuses = new Set<TicketStatus>([
    'queued',
    'launching',
    'running',
    'waiting',
    'verifying',
    'pause_requested',
    'cancel_requested',
    'needs_reconcile',
  ])
  for (const other of ctx.store.listTicketIndices()) {
    if (other.id === row.id) continue
    if (!activeStatuses.has(other.status)) continue
    if (ticketTransitivelyDependsOn(ctx, other.id, row.id)) continue
    if (matchesRepo(other.workspaceDir, other.repoCommonDir)) {
      occupations.push({ workspaceDir: other.workspaceDir, repoCommonDir: other.repoCommonDir, accessMode: other.accessMode })
    }
  }
  for (const lease of ctx.store.listLeases()) {
    if (lease.ticketId === row.id) continue
    const owner = ctx.store.getTicketIndex(lease.ticketId)
    if (owner && ticketTransitivelyDependsOn(ctx, owner.id, row.id)) continue
    if (matchesRepo(lease.workspaceDir, lease.repoCommonDir)) {
      occupations.push({ workspaceDir: lease.workspaceDir, repoCommonDir: lease.repoCommonDir, accessMode: lease.mode })
    }
  }
  return occupations
}

export function isSelfCoordinatorRepo(
  ctx: Pick<SchedulingContext, 'workspaces' | 'selfRepoDirs'>,
  workspaceDir: string,
): boolean {
  if (!ctx.workspaces || isNoWorkspace(workspaceDir)) return false
  const target = ctx.workspaces.inspectWorkspace(workspaceDir)
  if (!target.isGitRepo) return false
  const meta = readReleaseMeta()
  const candidates = [
    ...ctx.selfRepoDirs,
    ...(process.env.SUPER_AGENT_SOURCE_REPO?.trim() ? [process.env.SUPER_AGENT_SOURCE_REPO.trim()] : []),
    ...(meta?.sourceRepoDir ? [meta.sourceRepoDir] : []),
    resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
  ]
  for (const candidate of candidates) {
    const info = ctx.workspaces.inspectWorkspace(candidate)
    if (info.isGitRepo && info.repoCommonDir === target.repoCommonDir) return true
  }
  return false
}

export function shouldUseIsolatedWorktree(
  ctx: Pick<SchedulingContext, 'store' | 'workspaces' | 'isSameOrSubpath'>,
  row: TicketIndexRow,
): boolean {
  if (isNoWorkspace(row.workspaceDir) || row.accessMode !== 'write' || !ctx.workspaces) return false
  if (ctx.store.getDoc<AllocatedWorktree>('worktree', row.id)) return true
  if (ctx.workspaces.inspectWorkspace(row.workspaceDir).isGitRepo) return true
  const mode = resolveIsolateWorktreeMode(ctx, row)
  if (mode === 'always') return true
  if (mode === 'never') return false
  return findRepoOccupations(ctx, row).length > 0
}

export function effectiveLeaseWorkspace(
  ctx: Pick<SchedulingContext, 'store' | 'workspaces' | 'isSameOrSubpath'>,
  row: TicketIndexRow,
): string {
  if (shouldUseIsolatedWorktree(ctx, row)) {
    const existing = ctx.store.getDoc<AllocatedWorktree>('worktree', row.id)
    if (existing) return existing.worktreePath
    return `sa:worktree-pending:${row.id}`
  }
  return row.workspaceDir
}

function canAcquireLease(
  ctx: Pick<SchedulingContext, 'store' | 'workspaces' | 'isSameOrSubpath'>,
  candidate: TicketIndexRow,
  currentLeases: readonly LeaseRecord[],
  pendingExclusiveQueue: readonly TicketIndexRow[],
  reservedWorkspaces: ReadonlyMap<string, Set<AccessMode>>,
): boolean {
  if (isNoWorkspace(candidate.workspaceDir)) return true
  const base = effectiveLeaseWorkspace(ctx, candidate)
  const pathsOverlap = (a: string, b: string) => (
    a === b || a.startsWith(b === '/' ? '/' : b + '/') || b.startsWith(a === '/' ? '/' : a + '/')
  )
  const overlaps = (dir: string) => pathsOverlap(base, dir)
  const previous = currentLeases.find(lease => lease.ticketId === candidate.id)
  if (previous && ctx.store.getWorkerHandle(previous.assignmentId)?.status !== 'failed') return false

  for (const parentRow of ctx.store.listTicketIndices({ status: 'verifying' })) {
    if (parentRow.id === candidate.id) continue
    const join = ctx.store.getDoc<{ workspaceDir?: string; workspaceProtected?: boolean }>('parent_join', parentRow.id)
    if (join?.workspaceProtected && join.workspaceDir && overlaps(join.workspaceDir) && !isDescendantOf(ctx.store, candidate.id, parentRow.id)) {
      return false
    }
  }
  const activeOnWorkspace = currentLeases.filter(lease => overlaps(lease.workspaceDir) && lease.ticketId !== candidate.id)
  const batchModes = new Set<AccessMode>()
  for (const [dir, modes] of reservedWorkspaces) if (overlaps(dir)) for (const mode of modes) batchModes.add(mode)
  const hasWriteOrExclusive = activeOnWorkspace.some(lease => lease.mode !== 'live_read')
    || (batchModes?.has('write') ?? false)
    || (batchModes?.has('exclusive_exec') ?? false)

  if (candidate.accessMode === 'live_read') {
    if (hasWriteOrExclusive) return false
    const olderWriterWaiting = pendingExclusiveQueue.some(other => {
      if (other.seq >= candidate.seq) return false
      const otherDir = effectiveLeaseWorkspace(ctx, other)
      return overlaps(otherDir)
    })
    return !olderWriterWaiting
  }
  const anyLeaseActive = activeOnWorkspace.length > 0 || (batchModes !== undefined && batchModes.size > 0)
  return !anyLeaseActive
}

export function selectRunnable(ctx: SchedulingContext): TicketIndexRow[] {
  const allRows = ctx.store.listTicketIndices()
  const currentLeases = ctx.store.listLeases()
  const nowMs = ctx.clockMs()

  const poolFree: Record<ExecutionPoolKey, number> = {
    'agy-cli': ctx.settings.pools['agy-cli'].maxWorkers - countPoolSlots(ctx, 'agy-cli', allRows),
    'codex-cli': ctx.settings.pools['codex-cli'].maxWorkers - countPoolSlots(ctx, 'codex-cli', allRows),
  }
  let exclusiveExecFree = ctx.settings.guardrails.maxExclusiveExec - countExclusiveExec(ctx, allRows)

  const queued = allRows.filter(row => row.status === 'queued')
  const unblocked = queued.filter(row => !ctx.blockedReason(row) && !ctx.isRateLimited(row)
    && nowMs >= (ctx.manualPoolBackoff.get(resolveEffectiveExecutionPool(row.poolKey)) ?? 0))
  const metas = new Map(unblocked.map(row => [row.id, getTicketMeta(ctx.store, row.id)]))
  const runnableUnblocked = unblocked.sort((a, b) => {
    const metaA = metas.get(a.id)
    const metaB = metas.get(b.id)
    const humanDiff = (metaB?.humanPriority ?? 0) - (metaA?.humanPriority ?? 0)
    if (humanDiff !== 0) return humanDiff
    const ageA = Math.max(0, (nowMs - Date.parse(a.createdAt)) / 60_000)
    const ageB = Math.max(0, (nowMs - Date.parse(b.createdAt)) / 60_000)
    const scoreA = (metaA?.priority ?? 0) + ageA
    const scoreB = (metaB?.priority ?? 0) + ageB
    if (scoreB !== scoreA) return scoreB - scoreA
    return a.seq - b.seq
  })
  const pendingExclusiveQueue = runnableUnblocked.filter(row => row.accessMode !== 'live_read')

  const waitingParentRows = ctx.store.listTicketIndices({ status: 'verifying' })
    .filter(parentRow => {
      if (!parentRow.activeAssignmentId) return false
      const join = ctx.store.getDoc<{ assignmentId: string; generation: number }>('parent_join', parentRow.id)
      return Boolean(join && join.assignmentId === parentRow.activeAssignmentId && join.generation === parentRow.activeGeneration)
    })
  const unblocksWaitingParent = (candidate: TicketIndexRow) =>
    waitingParentRows.some(parentRow => isDescendantOf(ctx.store, candidate.id, parentRow.id))
  const reservedWorkspaces = new Map<string, Set<AccessMode>>()
  const selected: TicketIndexRow[] = []
  const hasAdmissibleWriter = (poolKey: ExecutionPoolKey) => runnableUnblocked.some(other =>
    resolveEffectiveExecutionPool(other.poolKey) === poolKey && other.accessMode !== 'live_read' && !selected.includes(other)
      && canAcquireLease(ctx, other, currentLeases, pendingExclusiveQueue, reservedWorkspaces))

  for (const candidate of runnableUnblocked) {
    const execPool = resolveEffectiveExecutionPool(candidate.poolKey)
    if (poolFree[execPool] <= 0) continue
    if (candidate.accessMode === 'live_read' && poolFree[execPool] <= 1
      && !unblocksWaitingParent(candidate) && hasAdmissibleWriter(execPool)) continue
    if (candidate.accessMode === 'exclusive_exec' && exclusiveExecFree <= 0) continue
    if (!canAcquireLease(ctx, candidate, currentLeases, pendingExclusiveQueue, reservedWorkspaces)) continue

    selected.push(candidate)
    poolFree[execPool]--
    if (candidate.accessMode === 'exclusive_exec') exclusiveExecFree--
    if (!isNoWorkspace(candidate.workspaceDir)) {
      const leaseKey = effectiveLeaseWorkspace(ctx, candidate)
      const modes = reservedWorkspaces.get(leaseKey) ?? new Set<AccessMode>()
      modes.add(candidate.accessMode)
      reservedWorkspaces.set(leaseKey, modes)
    }
  }
  return selected
}

export function runnable(ctx: SchedulingContext): TicketView[] {
  return selectRunnable(ctx).map(row => ctx.view(row))
}

export function explainQueueReason(ctx: SchedulingContext, row: TicketIndexRow): string | null {
  if (row.status !== 'queued') return null
  const blocked = ctx.blockedReason(row)
  if (blocked) return blocked
  const nowMs = ctx.clockMs()
  const execPool = resolveEffectiveExecutionPool(row.poolKey)
  const req = ctx.modelRequest(row)
  const admission = selectModelForDispatch(ctx.store, {
    ticketId: row.id,
    adapter: ctx.settings.pools[execPool].adapter,
    account: ctx.ticketAccount(row),
    roleModel: req.baseModel,
    locked: req.locked,
    nowMs,
    commit: false,
  })
  if (!admission.admitted) return admission.reason
  const limit = ctx.rateLimit(row)
  if (limit?.kind === 'backoff' && nowMs < limit.retryAtMs) {
    return `429 ${limit.reason}`
  }
  const backoffUntil = ctx.manualPoolBackoff.get(execPool) ?? 0
  if (nowMs < backoffUntil) {
    return `执行池 ${execPool} 限流退避中（429），等待至 ${new Date(backoffUntil).toISOString()}`
  }
  const allRows = ctx.store.listTicketIndices()
  const poolLimit = ctx.settings.pools[execPool].maxWorkers
  if (countPoolSlots(ctx, execPool, allRows) >= poolLimit) {
    return `执行池 ${execPool} 并发已满 (${poolLimit}/${poolLimit})`
  }
  if (row.accessMode === 'exclusive_exec' && countExclusiveExec(ctx, allRows) >= ctx.settings.guardrails.maxExclusiveExec) {
    return `全机 exclusive_exec 护栏已满 (${ctx.settings.guardrails.maxExclusiveExec})`
  }
  const currentLeases = ctx.store.listLeases()
  const runnableUnblocked = allRows.filter(r => r.status === 'queued' && !ctx.blockedReason(r) && !ctx.isRateLimited(r))
  const pendingExclusiveQueue = runnableUnblocked.filter(r => r.accessMode !== 'live_read')
  if (!canAcquireLease(ctx, row, currentLeases, pendingExclusiveQueue, new Map())) {
    return '等待目录或父子目录租约占用释放'
  }
  return '就绪待派发'
}
