/** @author Pjh */
import { key, type Engine, type Ticket } from '../../vendor/deepseek/core/index.ts'
import type { AssignmentStatus, ChannelContext, ControlAction, HostWorkerAdapter, LeaseRecord, PoolKey, QuiescenceState, ReconcileAuditMode, ReconcileAuditRecord, ReconcileProbeState, TicketView, WorkerHandle } from '../contracts.ts'
import type { ControlExpectedState } from '../domain.ts'
import type { PendingExternalInputDoc } from '../event-attention-gate.ts'
import { ticketMatchesWorkspaceScope } from '../nested-workspace.ts'
import type { Store, TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { listActiveChildren } from '../subtasks.ts'

export type ReconcileErrorCode = 'active_execution' | 'quiescence_conflict' | 'quiescence_unconfirmed' | 'no_handle' | 'state_drift' | 'precondition_failed'

export class ReconcileError extends Error {
  readonly code: ReconcileErrorCode
  readonly probeState: ReconcileProbeState | null
  constructor(code: ReconcileErrorCode, probeState: ReconcileProbeState | null, message: string) {
    super(message)
    this.name = 'ReconcileError'
    this.code = code
    this.probeState = probeState
  }
}

export interface ReconcileSnapshot {
  readonly ticketId: string; readonly surface: PoolKey; readonly clientSessionId: string; readonly workspaceDir: string
  readonly foregroundRevision: number; readonly activeAssignmentId: string | null; readonly activeGeneration: number
  readonly stopTarget: TicketIndexRow['stopTarget']; readonly requirementsVersion: number
}

export interface ReconcileInput {
  opId: string; id: string; action: 'retry' | 'cancel'
  adapters?: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>
  confirmNoActiveExecution?: boolean; adminAuthorized?: boolean
  expectedAssignmentId?: string; expectedGeneration?: number; ackDirtyLease?: boolean
  expectedChannel?: ChannelContext; expectedWorkspace?: string; expectedRevision?: number
  reason?: string; actor?: Partial<ChannelContext>; beforeCommit?: () => void
}

export interface ReconcileContext {
  readonly store: Store; readonly engine: Engine; readonly now: () => string
  readonly onGenerationEnded?: (assignmentId: string, generation: number) => void
  requireTicket(idOrCoreId: string): TicketIndexRow
  coreTicket(row: TicketIndexRow): Ticket
  view(row: TicketIndexRow): TicketView
  isMigrationFrozen(ticketId: string): boolean
  normalizeWorkspaceScope(workspace: string): string
  intentFingerprint(intent: unknown): string | undefined
  operation<T>(id: string, scope: string, apply: () => T, intent?: unknown): T
  recordGenerationBoundary(row: TicketIndexRow, options?: { readonly clearMigration?: boolean; readonly stopReason?: string | null; readonly preserveHumanPriority?: boolean }): void
  setManualPause(ticketId: string, paused: boolean): void
  withdrawAllAttentions(row: TicketIndexRow, status?: 'withdrawn' | 'expired', includeAmbiguous?: boolean): void
  getPendingExternalInputs(ticketId: string): PendingExternalInputDoc[]
  savePendingExternalInputs(ticketId: string, items: readonly PendingExternalInputDoc[]): void
  control(input: { opId: string; id: string; action: ControlAction; expectedState?: ControlExpectedState }): TicketView
  finishAssessment(row: TicketIndexRow, summary: string): boolean
  endCoreAssignmentAndRetry(coreId: string, handle: WorkerHandleRow, status: AssignmentStatus, reason: string, retry?: boolean): void
  ensurePendingAssignmentForResume(core: Ticket, reason: string): void
  advanceApprovedExternalInputs(ticketId: string, at?: string): TicketIndexRow
  scheduleCancelledWorktreeReclaim(ticketId: string): void
}

const bounded = (text: string, length = 360): string => (text.length > length ? `${text.slice(0, length)}…` : text)
function requiredText(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 不能为空`)
}

function isReconcileSnapshotCurrent(ctx: ReconcileContext, row: TicketIndexRow | undefined, snapshot: ReconcileSnapshot): boolean {
  if (!row || row.status !== 'needs_reconcile' || ctx.isMigrationFrozen(row.id)) return false
  return (
    row.surface === snapshot.surface
    && row.clientSessionId === snapshot.clientSessionId
    && row.workspaceDir === snapshot.workspaceDir
    && ctx.store.foregroundRevision(row.id) === snapshot.foregroundRevision
    && row.activeAssignmentId === snapshot.activeAssignmentId
    && row.activeGeneration === snapshot.activeGeneration
    && row.stopTarget === snapshot.stopTarget
    && row.requirementsVersion === snapshot.requirementsVersion
  )
}

export function persistReconcileProbeReason(ctx: ReconcileContext, snapshot: ReconcileSnapshot, reason: string): boolean {
  const trimmed = bounded(reason.trim(), 500)
  return ctx.store.atomic(() => {
    const fresh = ctx.store.getTicketIndex(snapshot.ticketId)
    if (!isReconcileSnapshotCurrent(ctx, fresh, snapshot)) return false
    if (!trimmed || fresh!.waitReason === trimmed) return true
    ctx.store.updateTicketIndex({ ...fresh!, waitReason: trimmed, updatedAt: ctx.now() })
    return true
  })
}

function failReconcileWithSnapshotGuard(
  ctx: ReconcileContext, snapshot: ReconcileSnapshot, code: ReconcileErrorCode,
  probeState: ReconcileProbeState | null, persistReason: string, errorMessage: string,
): never {
  const stillCurrent = persistReconcileProbeReason(ctx, snapshot, persistReason)
  if (!stillCurrent) {
    throw new ReconcileError('state_drift', probeState, '核对期间工单持有者、工作区、前台版本或执行状态已变更')
  }
  throw new ReconcileError(code, probeState, errorMessage)
}

function verifyExecutionAndLeaseConsistency(row: TicketIndexRow, handle: WorkerHandleRow | undefined, lease: LeaseRecord | undefined): string | null {
  if (handle && (handle.assignmentId !== row.activeAssignmentId || handle.generation !== row.activeGeneration)) {
    return `工单 ${row.id} 当前执行句柄与工单活动执行代次不一致，拒绝核销`
  }
  if (lease) {
    if (handle && (lease.assignmentId !== handle.assignmentId || lease.generation !== handle.generation)) {
      return `工单 ${row.id} 租约归属或代次与当前执行句柄不一致，拒绝释放`
    }
    if (!handle && !row.activeAssignmentId) {
      return `工单 ${row.id} 缺少可核实的活动执行编号，拒绝释放租约`
    }
    if (!handle && row.activeAssignmentId && (lease.assignmentId !== row.activeAssignmentId || lease.generation !== row.activeGeneration)) {
      return `工单 ${row.id} 无句柄但租约归属或代次与当前活动执行不一致，拒绝释放`
    }
  }
  return null
}

function releaseVerifiedLease(ctx: ReconcileContext, row: TicketIndexRow, handle: WorkerHandleRow | undefined, lease: LeaseRecord | undefined): void {
  if (!lease) return
  const expectedAssignmentId = handle?.assignmentId ?? row.activeAssignmentId
  if (!expectedAssignmentId) {
    throw new ReconcileError('precondition_failed', null, `工单 ${row.id} 缺少可核实的活动执行编号，拒绝释放租约`)
  }
  ctx.store.releaseLease(row.id, expectedAssignmentId)
}

export function getReconcileAudit(store: Store, ticketId: string): readonly ReconcileAuditRecord[] {
  const row = store.getTicketIndex(ticketId.trim().toUpperCase())
  if (!row) return []
  return store.getDoc<ReconcileAuditRecord[]>('reconcile_audit', row.id) ?? []
}

export async function reconcile(ctx: ReconcileContext, {
  opId, id, action, adapters = {}, confirmNoActiveExecution = false, adminAuthorized = false,
  expectedAssignmentId, expectedGeneration, ackDirtyLease = false, expectedChannel,
  expectedWorkspace, expectedRevision, reason, actor, beforeCommit,
}: ReconcileInput): Promise<TicketView> {
  requiredText(opId, '操作编号')
  const initial = ctx.requireTicket(id)
  const scope = `reconcile:${initial.id}:${action}`
  const normalizedNote = typeof reason === 'string' && reason.trim() ? bounded(reason.trim(), 300) : null
  const normalizedExpectedAsgn = expectedAssignmentId?.trim() || null
  const normalizedExpectedWs = expectedWorkspace ? ctx.normalizeWorkspaceScope(expectedWorkspace) : null
  const intent = {
    confirmNoActiveExecution: confirmNoActiveExecution === true,
    adminAuthorized: adminAuthorized === true,
    expectedAssignmentId: normalizedExpectedAsgn,
    expectedGeneration: expectedGeneration ?? null,
    ackDirtyLease: ackDirtyLease === true,
    expectedSurface: expectedChannel?.surface ?? null,
    expectedClientSessionId: expectedChannel?.clientSessionId ?? null,
    expectedWorkspace: normalizedExpectedWs,
    expectedRevision: expectedRevision ?? null,
    note: normalizedNote,
  }
  const priorOp = ctx.store.getDoc<{ scope: string; value: TicketView; fingerprint?: string }>('op', opId)
  if (priorOp) {
    const expectedFingerprint = ctx.intentFingerprint(intent)
    if (priorOp.scope !== scope || priorOp.fingerprint !== expectedFingerprint) {
      throw new Error(`操作编号 ${opId} 已用于其他请求`)
    }
    return priorOp.value
  }
  if (ctx.isMigrationFrozen(initial.id)) {
    throw new ReconcileError('precondition_failed', null, `工单 ${initial.id} 正在执行体系迁移中，冻结期间禁止执行核对操作`)
  }
  if (initial.status !== 'needs_reconcile') {
    throw new ReconcileError('precondition_failed', null, `工单 ${initial.id} 当前状态为 ${initial.status}，无需核对`)
  }
  const initialRevision = ctx.store.foregroundRevision(initial.id)
  const snapshot: ReconcileSnapshot = {
    ticketId: initial.id,
    surface: initial.surface,
    clientSessionId: initial.clientSessionId,
    workspaceDir: initial.workspaceDir,
    foregroundRevision: initialRevision,
    activeAssignmentId: initial.activeAssignmentId,
    activeGeneration: initial.activeGeneration,
    stopTarget: initial.stopTarget,
    requirementsVersion: initial.requirementsVersion,
  }
  if (expectedChannel && (expectedChannel.surface !== initial.surface || expectedChannel.clientSessionId !== initial.clientSessionId)) {
    throw new ReconcileError('precondition_failed', null, '当前前台不持有该工单，持有者不匹配')
  }
  if (normalizedExpectedWs !== null && !ticketMatchesWorkspaceScope(ctx.store, initial, normalizedExpectedWs)) {
    throw new ReconcileError('precondition_failed', null, '目标工单工作区与指定目录不匹配')
  }
  if (expectedRevision !== undefined && expectedRevision !== initialRevision) {
    throw new ReconcileError('precondition_failed', null, '前台版本已变化，请核对当前持有者')
  }
  if (confirmNoActiveExecution === true && initialRevision > 0 && expectedRevision !== initialRevision) {
    throw new ReconcileError('precondition_failed', null, '前台版本已变化，人工核销必须传入当前 foregroundRevision')
  }
  const handle = ctx.store.getWorkerHandle(initial.activeAssignmentId)
  const initialLease = ctx.store.listLeases().find(l => l.ticketId === initial.id)
  if (confirmNoActiveExecution === true && adminAuthorized === true && handle && normalizedExpectedAsgn !== handle.assignmentId) {
    throw new ReconcileError('precondition_failed', null, `工单 ${initial.id} 人工核销有句柄工单必须通过 --assignment 明确绑定当前 assignmentId (${handle.assignmentId})`)
  }
  if (normalizedExpectedAsgn !== null && (!handle || handle.assignmentId !== normalizedExpectedAsgn)) {
    throw new ReconcileError('precondition_failed', null, '指定 assignmentId 与工单当前执行句柄不匹配')
  }
  if (expectedGeneration !== undefined && ((handle && handle.generation !== expectedGeneration) || initial.activeGeneration !== expectedGeneration)) {
    throw new ReconcileError('precondition_failed', null, '指定代次与工单当前执行代次不匹配')
  }
  const initialConsistencyErr = verifyExecutionAndLeaseConsistency(initial, handle, initialLease)
  if (initialConsistencyErr) {
    failReconcileWithSnapshotGuard(ctx, snapshot, 'precondition_failed', null, initialConsistencyErr, initialConsistencyErr)
  }
  if (action === 'retry' && initial.stopTarget === 'cancelled') {
    throw new ReconcileError('precondition_failed', null, '已撤回执行授权')
  }
  if (action === 'retry' && handle && ctx.store.getDoc('forge_requested', handle.assignmentId + ':' + handle.generation)) {
    throw new ReconcileError('precondition_failed', null, '已发出远端交付请求，需先核对远端结果，禁止直接重试')
  }

  let probeState: ReconcileProbeState
  let probeReason: string
  let auditMode: ReconcileAuditMode

  if (!handle) {
    probeState = 'no_handle'
    probeReason = '缺少外部句柄，无法确认原执行已退出'
    if (confirmNoActiveExecution !== true) {
      failReconcileWithSnapshotGuard(
        ctx,
        snapshot,
        'no_handle',
        probeState,
        probeReason,
        '缺少外部句柄，无法确认原执行已退出（请核实无残留宿主执行后传入 confirmNoActiveExecution: true）',
      )
    }
    if (adminAuthorized === true && initialLease?.dirty === true && ackDirtyLease !== true) {
      const dirtyErr = '当前工单持有脏写租约（dirty=true），必须显式传入 --ack-dirty-lease 确认写租约风险后方可核销'
      failReconcileWithSnapshotGuard(ctx, snapshot, 'precondition_failed', probeState, dirtyErr, dirtyErr)
    }
    auditMode = 'manual_no_handle'
  } else {
    const adapter = adapters[handle.adapter]
    if (!adapter) {
      probeState = 'adapter_missing'
      probeReason = `缺少执行端 (${handle.adapter})，无法确认静默`
    } else {
      let q: QuiescenceState
      try {
        q = await adapter.confirmQuiescence({
          adapter: handle.adapter,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          hostSessionId: handle.hostSessionId,
          hostTurnId: handle.hostTurnId,
          pgid: handle.pgid,
        }, { allowOfflineHistory: true })
      } catch (error) {
        q = {
          quiescent: false,
          unknown: true,
          conflict: true,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
      if (Array.isArray(q.remainingPids) && q.remainingPids.length > 0) {
        probeState = 'active'
        probeReason = q.reason?.trim() || `仍存在残留进程 (${q.remainingPids.join(',')})`
      } else if (q.conflict === true) {
        probeState = 'conflict'
        probeReason = q.reason?.trim() || '静默探测返回不可人工覆盖的冲突状态'
      } else if (q.quiescent === true && q.unknown !== true) {
        probeState = 'quiescent'
        probeReason = q.reason?.trim() || '执行端已确认静默'
      } else if (q.unknown === true) {
        probeState = 'unknown'
        probeReason = q.reason?.trim() || '执行端无法确认静默状态'
      } else {
        probeState = 'active'
        probeReason = q.reason?.trim() || '执行端确认仍在运行'
      }
    }

    if (probeState === 'active') {
      failReconcileWithSnapshotGuard(
        ctx,
        snapshot,
        'active_execution',
        probeState,
        probeReason,
        `工单 ${initial.id} 仍未静默（已确认存在活跃执行：${probeReason}），即使传入 confirmNoActiveExecution 也禁止强制核销或释放租约`,
      )
    }
    if (probeState === 'conflict') {
      failReconcileWithSnapshotGuard(
        ctx,
        snapshot,
        'quiescence_conflict',
        probeState,
        probeReason,
        `工单 ${initial.id} 存在不可人工覆盖的静默冲突（${probeReason}），禁止核销或释放租约`,
      )
    }
    if (probeState === 'unknown' || probeState === 'adapter_missing') {
      if (action === 'retry') {
        failReconcileWithSnapshotGuard(
          ctx,
          snapshot,
          'quiescence_unconfirmed',
          probeState,
          probeReason,
          `工单 ${initial.id} 外部执行状态不可确认（${probeReason}），禁止自动重试；如已人工核实无残留执行，请通过独立管理员 CLI 使用 cancel 配合 --confirm-no-active-execution 执行受控核销`,
        )
      }
      if (confirmNoActiveExecution !== true) {
        failReconcileWithSnapshotGuard(
          ctx,
          snapshot,
          'quiescence_unconfirmed',
          probeState,
          probeReason,
          `工单 ${initial.id} 外部执行状态不可确认（${probeReason}），禁止恢复释放；如已人工核实无残留宿主执行，请通过独立管理员 CLI 传入 --confirm-no-active-execution --assignment ${handle.assignmentId} 执行受控取消核销`,
        )
      }
      if (adminAuthorized !== true) {
        failReconcileWithSnapshotGuard(
          ctx,
          snapshot,
          'precondition_failed',
          probeState,
          probeReason,
          `工单 ${initial.id} 有外部句柄的未知执行禁止通过普通 Router MCP 核销，请使用独立管理员 CLI（super-agent cancel ${initial.id} --confirm-no-active-execution --assignment ${handle.assignmentId}）`,
        )
      }
      if (initial.stopTarget !== 'cancelled') {
        const stopErr = `工单 ${initial.id} 人工核销已有未知句柄前必须先发起取消意图（stopTarget 须为 cancelled）`
        failReconcileWithSnapshotGuard(ctx, snapshot, 'precondition_failed', probeState, stopErr, stopErr)
      }
      if (ctx.store.getDoc('forge_requested', handle.assignmentId + ':' + handle.generation)) {
        const forgeErr = `工单 ${initial.id} 已发出远端交付请求（forge_requested），须先核对远端结果，禁止人工核销`
        failReconcileWithSnapshotGuard(ctx, snapshot, 'precondition_failed', probeState, forgeErr, forgeErr)
      }
      if (normalizedExpectedAsgn !== handle.assignmentId) {
        const asgnErr = `工单 ${initial.id} 人工核销有句柄工单必须通过 --assignment 明确绑定当前 assignmentId (${handle.assignmentId})`
        failReconcileWithSnapshotGuard(ctx, snapshot, 'precondition_failed', probeState, asgnErr, asgnErr)
      }
      if (initialLease?.dirty === true && ackDirtyLease !== true) {
        const dirtyErr = `工单 ${initial.id} 当前持有脏写租约（dirty=true），必须显式传入 --ack-dirty-lease 确认写租约风险后方可核销`
        failReconcileWithSnapshotGuard(ctx, snapshot, 'precondition_failed', probeState, dirtyErr, dirtyErr)
      }
      auditMode = 'manual_unknown_handle'
    } else {
      auditMode = 'quiescent_verified'
    }
  }

  beforeCommit?.()

  const reconciledView = ctx.operation(opId, scope, () => {
    const row = ctx.requireTicket(initial.id)
    if (ctx.isMigrationFrozen(row.id)) {
      throw new ReconcileError('state_drift', probeState, `工单 ${row.id} 正在执行体系迁移中，冻结期间禁止执行核对操作`)
    }
    if (row.status !== 'needs_reconcile') {
      throw new ReconcileError('state_drift', probeState, '核对期间工单状态已变更')
    }
    if (
      row.surface !== initial.surface
      || row.clientSessionId !== initial.clientSessionId
      || row.workspaceDir !== initial.workspaceDir
      || ctx.store.foregroundRevision(row.id) !== initialRevision
    ) {
      throw new ReconcileError('state_drift', probeState, '核对期间工单持有者、工作区或前台版本已变更')
    }
    if (
      row.activeAssignmentId !== initial.activeAssignmentId
      || row.activeGeneration !== initial.activeGeneration
      || row.stopTarget !== initial.stopTarget
      || row.requirementsVersion !== initial.requirementsVersion
    ) {
      throw new ReconcileError('state_drift', probeState, '核对期间工单已变更')
    }
    if (auditMode === 'manual_unknown_handle' && row.stopTarget !== 'cancelled') {
      throw new ReconcileError('precondition_failed', probeState, '人工核销已有未知句柄前必须先发起取消意图（stopTarget 须为 cancelled）')
    }
    const currentHandle = ctx.store.getWorkerHandle(row.activeAssignmentId)
    if (Boolean(currentHandle) !== Boolean(handle)) {
      throw new ReconcileError('state_drift', probeState, '核对期间执行句柄状态已变更')
    }
    if (currentHandle && handle && (
      currentHandle.assignmentId !== handle.assignmentId
      || currentHandle.generation !== handle.generation
      || currentHandle.adapter !== handle.adapter
      || currentHandle.hostSessionId !== handle.hostSessionId
      || currentHandle.hostTurnId !== handle.hostTurnId
      || currentHandle.pgid !== handle.pgid
      || currentHandle.status !== handle.status
    )) {
      throw new ReconcileError('state_drift', probeState, '核对期间执行句柄已变更')
    }
    if (auditMode === 'manual_unknown_handle') {
      if (!currentHandle || currentHandle.assignmentId !== normalizedExpectedAsgn) {
        throw new ReconcileError('state_drift', probeState, '核对期间执行句柄已变更')
      }
      if (ctx.store.getDoc('forge_requested', currentHandle.assignmentId + ':' + currentHandle.generation)) {
        throw new ReconcileError('precondition_failed', probeState, '核对期间出现远端交付请求（forge_requested），禁止人工核销')
      }
    }
    if (!currentHandle && confirmNoActiveExecution !== true) {
      throw new ReconcileError('no_handle', probeState, '缺少外部句柄，无法确认原执行已退出')
    }
    const currentLease = ctx.store.listLeases().find(l => l.ticketId === row.id)
    if (Boolean(currentLease) !== Boolean(initialLease)) {
      throw new ReconcileError('state_drift', probeState, '核对期间租约状态已变更')
    }
    if (currentLease && initialLease && (
      currentLease.assignmentId !== initialLease.assignmentId
      || currentLease.generation !== initialLease.generation
      || currentLease.mode !== initialLease.mode
      || currentLease.dirty !== initialLease.dirty
      || currentLease.workspaceDir !== initialLease.workspaceDir
    )) {
      throw new ReconcileError('state_drift', probeState, '核对期间租约状态或归属已变更')
    }
    const consistencyErr = verifyExecutionAndLeaseConsistency(row, currentHandle, currentLease)
    if (consistencyErr) {
      throw new ReconcileError('precondition_failed', probeState, consistencyErr)
    }
    if (currentLease?.dirty === true && (auditMode === 'manual_unknown_handle' || adminAuthorized === true) && ackDirtyLease !== true) {
      throw new ReconcileError('precondition_failed', probeState, '当前工单持有脏写租约（dirty=true），必须显式传入 --ack-dirty-lease 确认写租约风险后方可核销')
    }
    const nowAt = ctx.now()
    const handleFinalStatus: 'stopped' | 'interrupted' | null = currentHandle
      ? (action === 'cancel'
          ? (auditMode === 'manual_unknown_handle' ? 'interrupted' : 'stopped')
          : 'interrupted')
      : null
    const auditRecord: ReconcileAuditRecord = {
      id: key('reconcile-audit', row.id, opId),
      opId,
      ticketId: row.id,
      action,
      mode: auditMode,
      assignmentId: currentHandle?.assignmentId ?? row.activeAssignmentId ?? null,
      generation: currentHandle?.generation ?? row.activeGeneration,
      adapter: currentHandle?.adapter ?? null,
      hostSessionId: currentHandle?.hostSessionId ?? null,
      hostTurnId: currentHandle?.hostTurnId ?? null,
      leaseMode: currentLease?.mode ?? null,
      leaseDirty: currentLease?.dirty ?? false,
      ackDirtyLease: ackDirtyLease === true,
      adminAuthorized: adminAuthorized === true,
      handleFinalStatus,
      probeState,
      probeReason,
      confirmNoActiveExecution: confirmNoActiveExecution === true,
      actorSurface: actor?.surface ?? null,
      actorSessionId: actor?.clientSessionId ?? null,
      note: normalizedNote,
      at: nowAt,
    }
    const prevAudits = ctx.store.getDoc<ReconcileAuditRecord[]>('reconcile_audit', row.id) ?? []
    ctx.store.saveDoc('reconcile_audit', row.id, [...prevAudits, auditRecord])

    if (action === 'cancel') {
      ctx.recordGenerationBoundary(row)
      ctx.setManualPause(row.id, false)
      ctx.withdrawAllAttentions(row, 'withdrawn', false)
      const extItems = ctx.getPendingExternalInputs(row.id)
      if (extItems.some(i => i.status === 'pending' || i.status === 'approved_pending_stop')) {
        ctx.savePendingExternalInputs(
          row.id,
          extItems.map(i => (i.status === 'pending' || i.status === 'approved_pending_stop'
            ? { ...i, status: 'rejected' as const, decidedAt: i.decidedAt ?? nowAt }
            : i)),
        )
      }
      for (const child of listActiveChildren(ctx.store, row.id)) {
        ctx.control({ opId: key('cascade', opId, child.id, 'cancel'), id: child.id, action: 'cancel' })
      }
      if (currentHandle) {
        ctx.store.saveWorkerHandle({ ...currentHandle, status: handleFinalStatus!, endedAt: nowAt })
        ctx.onGenerationEnded?.(currentHandle.assignmentId, currentHandle.generation)
      } else if (row.activeAssignmentId) {
        ctx.onGenerationEnded?.(row.activeAssignmentId, row.activeGeneration)
      }
      ctx.finishAssessment(row, '')
      const stopReason = auditMode === 'quiescent_verified'
        ? '人工核对后取消'
        : auditMode === 'manual_unknown_handle'
          ? '管理员核实无残留执行后核销取消'
          : '人工核实无残留执行后取消'
      ctx.engine.stopTicket(row.coreId, stopReason)
      releaseVerifiedLease(ctx, row, currentHandle, currentLease)
      ctx.store.updateTicketIndex({
        ...row,
        status: 'cancelled',
        activeAssignmentId: currentHandle ? row.activeAssignmentId : null,
        launchAttemptId: null,
        stopTarget: null,
        waitReason: null,
        updatedAt: nowAt,
      })
      return ctx.view(ctx.requireTicket(row.id))
    }
    if (currentHandle) {
      ctx.endCoreAssignmentAndRetry(row.coreId, currentHandle, 'interrupted', '人工核对后重试')
      ctx.onGenerationEnded?.(currentHandle.assignmentId, currentHandle.generation)
    } else {
      if (row.activeAssignmentId) {
        ctx.onGenerationEnded?.(row.activeAssignmentId, row.activeGeneration)
      }
      ctx.ensurePendingAssignmentForResume(ctx.coreTicket(row), '人工核实无残留执行后重试')
    }
    ctx.recordGenerationBoundary(row)
    releaseVerifiedLease(ctx, row, currentHandle, currentLease)
    ctx.store.updateTicketIndex({
      ...row,
      status: 'queued',
      activeAssignmentId: currentHandle ? row.activeAssignmentId : null,
      launchAttemptId: null,
      stopTarget: null,
      waitReason: null,
      updatedAt: nowAt,
    })
    ctx.advanceApprovedExternalInputs(row.id)
    return ctx.view(ctx.requireTicket(row.id))
  }, intent)
  if (reconciledView.status === 'cancelled') {
    ctx.scheduleCancelledWorktreeReclaim(reconciledView.id)
  }
  return reconciledView
}
