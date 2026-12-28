/** @author Pjh */
import type { Engine, Policy, Ticket } from '../../vendor/deepseek/core/index.ts'
import type { Tickets } from '../../vendor/deepseek/core/tickets.ts'
import {
  parseExecutionPoolKey,
  parsePoolKey,
  resolveDefaultExecutionPool,
  type AssignmentStatus,
  type ExecutionPoolKey,
  type HostWorkerAdapter,
  type PoolKey,
  type ReasoningEffort,
  type SurfaceKey,
  type TakeoverBatchResult,
  type TakeoverItemResult,
  type TakeoverScope,
  type TicketStatus,
  type TicketView,
  type WorkerHandle,
} from '../contracts.ts'
import type { Store, TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { getParentTicketId } from '../subtasks.ts'
import { executeTakeover } from './takeover-execute.ts'

export type TakeoverMigrationPhase = 'stopping' | 'stopped'

export interface TakeoverMigrationDoc {
  readonly opId: string
  readonly ticketId: string
  readonly rootId: string
  readonly fromSurface: PoolKey
  readonly fromPool: ExecutionPoolKey
  readonly fromSessionId: string
  readonly targetSurface: SurfaceKey
  readonly targetPool: ExecutionPoolKey
  readonly targetSessionId: string
  readonly phase: TakeoverMigrationPhase
  readonly frozen: boolean
  readonly originalStatus: TicketStatus
  readonly newModel?: string | null
  readonly newReasoningEffort?: ReasoningEffort | null
  readonly lockNewModel?: boolean
  readonly startedAt: string
  readonly updatedAt: string
}

export interface TakeoverOpDoc {
  readonly opId: string
  readonly fingerprint: string
  readonly status: 'in_progress' | 'completed' | 'failed'
  readonly targetSurface?: SurfaceKey
  readonly targetPool?: ExecutionPoolKey
  readonly targetSessionId?: string
  readonly orderedNodeIds?: readonly string[]
  readonly resolvedItems?: Readonly<Record<string, TakeoverItemResult>>
  readonly result?: TakeoverBatchResult
  readonly error?: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface MigrationCheckpointDoc {
  readonly opId: string
  readonly fromSurface: PoolKey
  readonly fromPool: ExecutionPoolKey
  readonly toSurface: SurfaceKey
  readonly toPool: ExecutionPoolKey
  readonly previousAssignmentId: string | null
  readonly previousGeneration: number
  readonly summary: string | null
  readonly latestReportId: string | null
  readonly worktreeDir: string | null
  readonly dirtyHint: string | null
  readonly at: string
}

export interface TakeoverExecutionInput {
  readonly opId: string
  readonly targetSurface: SurfaceKey
  readonly targetSessionId: string
  readonly workspace?: string | null
  readonly scope?: TakeoverScope
  readonly ticketIds?: readonly string[]
  readonly sourcePool?: ExecutionPoolKey
  readonly allowAllWorkspaces?: boolean
  readonly expectedRevision?: number
  readonly newModel?: string | null
  readonly newReasoningEffort?: ReasoningEffort | null
  readonly lockNewModel?: boolean
}

export interface TakeoverContext {
  readonly store: Store
  readonly engine: Engine
  readonly tickets: Pick<Tickets, 'dropSubscriptions' | 'followsDone' | 'restart'>
  readonly policy: Policy
  readonly activeTakeoverOps: Map<string, Promise<TakeoverBatchResult>>
  readonly now: () => string
  readonly onGenerationEnded?: (assignmentId: string, generation: number) => void
  normalizeWorkspaceScope(workspace: string): string
  requireTicket(idOrCoreId: string): TicketIndexRow
  coreTicket(row: TicketIndexRow): Ticket
  activeHandle(row: TicketIndexRow): WorkerHandleRow | undefined
  getReport(id: string): { readonly summary: string } | undefined
  waitingForChildren(row: TicketIndexRow): boolean
  recordTakeoverItem(opId: string, ticketId: string, item: TakeoverItemResult): void
  recordGenerationBoundary(
    row: TicketIndexRow,
    options?: {
      readonly clearMigration?: boolean
      readonly stopReason?: string | null
      readonly preserveHumanPriority?: boolean
    },
  ): void
  needsReconcile(
    id: string,
    reason: string,
    assignmentId: string,
    generation: number,
    opts?: { readonly confirmedQuiescent?: boolean },
  ): TicketView
  withdrawAttention(row: TicketIndexRow, status?: 'withdrawn' | 'expired'): void
  finishAssessment(row: TicketIndexRow, summary: string): boolean
  endCoreAssignmentAndRetry(coreId: string, handle: WorkerHandleRow, status: AssignmentStatus, reason: string, retry?: boolean): void
  hasUnapprovedExternalInputs(ticketId: string): boolean
  advanceApprovedExternalInputs(ticketId: string, at?: string): TicketIndexRow
  scheduleCancelledWorktreeReclaim(ticketId: string): void
}

function requiredText(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 不能为空`)
}

export function isMigrationFrozen(store: Store, ticketId: string): boolean {
  let cursor: string | null = ticketId
  const seen = new Set<string>()
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    if (store.getDoc<{ frozen?: boolean }>('takeover_migration', cursor)?.frozen === true) return true
    cursor = getParentTicketId(store, cursor)
  }
  return false
}

export async function takeOverExecution(
  ctx: TakeoverContext,
  input: TakeoverExecutionInput,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>> = {},
): Promise<TakeoverBatchResult> {
  requiredText(input.opId, '操作编号')
  requiredText(input.targetSessionId, '目标会话编号')
  const targetSurface = parsePoolKey(input.targetSurface, 'targetSurface')
  const targetPool = resolveDefaultExecutionPool(targetSurface)
  const targetSessionId = input.targetSessionId.trim()
  if (ctx.store.isKnownWorkerHostSessionId(targetSessionId)) {
    throw new Error('目标会话编号不能为后台 Worker 会话')
  }
  if (input.workspace !== undefined && input.workspace !== null && (typeof input.workspace !== 'string' || !input.workspace.trim())) {
    throw new Error('接管工作区不能为空')
  }
  if (input.expectedRevision !== undefined && (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)) {
    throw new Error('expectedRevision 必须为非负整数')
  }
  if (input.newModel !== undefined && input.newModel !== null && (typeof input.newModel !== 'string' || !input.newModel.trim())) {
    throw new Error('newModel 不能为空字符串')
  }
  if (input.scope !== undefined && input.scope !== 'ticket' && input.scope !== 'project' && input.scope !== 'pool') {
    throw new Error(`接管范围 scope 无效：${String(input.scope)}`)
  }
  const normalizedWorkspace = input.workspace ? ctx.normalizeWorkspaceScope(input.workspace) : null
  if (input.ticketIds !== undefined && !Array.isArray(input.ticketIds)) {
    throw new Error('ticketIds 必须为工单编号数组')
  }

  const validatePoolTakeoverScope = () => {
    if (!input.sourcePool) throw new Error('按执行池接管必须指定 sourcePool')
    parseExecutionPoolKey(input.sourcePool, 'sourcePool')
    if (!normalizedWorkspace && input.allowAllWorkspaces !== true) {
      throw new Error('按执行池接管必须指定 workspace 范围或显式授权 allowAllWorkspaces')
    }
    if (normalizedWorkspace && input.allowAllWorkspaces === true) {
      throw new Error('按执行池接管不能同时指定 workspace 与 allowAllWorkspaces')
    }
  }

  let scope: TakeoverScope
  if (input.scope !== undefined) {
    scope = input.scope
    if (scope === 'ticket') {
      if (input.sourcePool !== undefined) throw new Error('按工单接管禁止同时指定 sourcePool')
      if (input.allowAllWorkspaces === true) throw new Error('按工单接管禁止指定 allowAllWorkspaces')
      if (!input.ticketIds || input.ticketIds.length === 0) {
        throw new Error('按工单接管必须提供非空 ticketIds')
      }
    } else if (scope === 'project') {
      if (input.ticketIds !== undefined) throw new Error('按项目接管禁止同时指定 ticketIds')
      if (input.sourcePool !== undefined) throw new Error('按项目接管禁止同时指定 sourcePool')
      if (input.allowAllWorkspaces === true) throw new Error('按项目接管禁止指定 allowAllWorkspaces')
      if (!normalizedWorkspace) throw new Error('按项目接管必须指定合法 workspace')
    } else {
      if (input.ticketIds !== undefined) throw new Error('按执行池接管禁止同时指定 ticketIds')
      validatePoolTakeoverScope()
    }
  } else {
    if (input.ticketIds !== undefined && input.sourcePool !== undefined) {
      throw new Error('接管参数冲突：ticketIds 与 sourcePool 不能同时指定')
    }
    if (input.ticketIds !== undefined) {
      if (input.allowAllWorkspaces === true) throw new Error('按工单接管禁止指定 allowAllWorkspaces')
      if (input.ticketIds.length === 0) throw new Error('按工单接管必须提供非空 ticketIds')
      scope = 'ticket'
    } else if (input.sourcePool !== undefined) {
      validatePoolTakeoverScope()
      scope = 'pool'
    } else if (normalizedWorkspace) {
      if (input.allowAllWorkspaces === true) throw new Error('按项目接管禁止指定 allowAllWorkspaces')
      scope = 'project'
    } else {
      throw new Error('接管作用范围不明确：请明确指定 scope 与对应工单、项目或执行池范围')
    }
  }

  const normalizedTicketIds: string[] = []
  if (scope === 'ticket') {
    const seenTicketIds = new Set<string>()
    for (const rawId of input.ticketIds!) {
      if (typeof rawId !== 'string' || !/^T-\d+$/i.test(rawId.trim())) {
        throw new Error(`工单编号无效: ${String(rawId)}`)
      }
      const normalizedId = rawId.trim().toUpperCase()
      if (seenTicketIds.has(normalizedId)) continue
      seenTicketIds.add(normalizedId)
      ctx.requireTicket(normalizedId)
      normalizedTicketIds.push(normalizedId)
    }
  }

  const newModelNormalized = input.newModel?.trim() || null
  const lockNewModelNormalized = newModelNormalized ? (input.lockNewModel !== false) : false
  const fingerprint = JSON.stringify({
    targetSurface,
    targetPool,
    targetSessionId,
    scope,
    workspace: normalizedWorkspace,
    ticketIds: normalizedTicketIds,
    sourcePool: input.sourcePool ?? null,
    allowAllWorkspaces: input.allowAllWorkspaces === true,
    expectedRevision: input.expectedRevision ?? null,
    newModel: newModelNormalized,
    newReasoningEffort: input.newReasoningEffort ?? null,
    lockNewModel: lockNewModelNormalized,
  })

  const existingRaw = ctx.store.getDoc<TakeoverOpDoc | TakeoverBatchResult>('takeover_op', input.opId)
  if (existingRaw) {
    if ('fingerprint' in existingRaw) {
      if (existingRaw.fingerprint !== fingerprint) {
        throw new Error(`opId ${input.opId} 已存在但接管参数不一致，拒绝复用`)
      }
      if (existingRaw.status === 'completed' && existingRaw.result) {
        return existingRaw.result
      }
      if (existingRaw.status === 'failed') {
        throw new Error(existingRaw.error ?? `opId ${input.opId} 接管此前已失败`)
      }
    } else {
      return existingRaw
    }
  }

  const inFlight = ctx.activeTakeoverOps.get(input.opId)
  if (inFlight) return inFlight

  const run = executeTakeover(ctx, {
    opId: input.opId,
    targetSurface,
    targetPool,
    targetSessionId,
    normalizedWorkspace,
    scope,
    normalizedTicketIds,
    sourcePool: input.sourcePool,
    expectedRevision: input.expectedRevision,
    newModel: newModelNormalized,
    newReasoningEffort: input.newReasoningEffort ?? null,
    lockNewModel: lockNewModelNormalized,
    fingerprint,
    existingCreatedAt: existingRaw && 'createdAt' in existingRaw ? existingRaw.createdAt : undefined,
    isCrashResume: Boolean(existingRaw && 'status' in existingRaw && existingRaw.status === 'in_progress'),
  }, adapters)
  ctx.activeTakeoverOps.set(input.opId, run)
  try {
    return await run
  } finally {
    if (ctx.activeTakeoverOps.get(input.opId) === run) {
      ctx.activeTakeoverOps.delete(input.opId)
    }
  }
}
