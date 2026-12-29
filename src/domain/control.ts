/** @author Pjh */
import { randomUUID } from 'node:crypto'
import { key, runningAssignment, type Engine, type Policy, type Ticket } from '../../vendor/deepseek/core/index.ts'
import type { AssignmentRateLimit, AssignmentStatus, ControlAction, QuiescenceState, TicketStatus, TicketView, VerificationFinding, WorkerAsyncEvent } from '../contracts.ts'
import type { ControlExpectedState, ProgressInput, ReportRecord } from '../domain.ts'
import type { PendingExternalInputDoc } from '../event-attention-gate.ts'
import type { Store, TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { listActiveChildren } from '../subtasks.ts'
import { resetRequeuedInputDeliveries } from './follow-inputs.ts'
import { ReconcileError } from './reconcile.ts'

const TERMINAL_STATUSES = new Set<TicketStatus>(['cancelled', 'completed', 'failed'])
const STOP_REQUESTED_STATUSES = new Set<TicketStatus>(['pause_requested', 'cancel_requested'])
const bounded = (text: string, length = 360): string => text.length > length ? `${text.slice(0, length)}…` : text
const evidenceList = (value: unknown): unknown[] => value === undefined || value === null ? [] : (Array.isArray(value) ? value : [value])
function rateLimitReason(limit: AssignmentRateLimit, detail: string): string {
  const action = limit.kind === 'backoff' ? '宿主限流退避' : '宿主限流降级'
  return `${action}: 429 ${limit.reason}。${detail}`
}

export interface ControlInput {
  opId: string
  id: string
  action: ControlAction
  expectedState?: ControlExpectedState
}

export interface ControlContext {
  readonly store: Store
  readonly engine: Engine
  readonly policy: Policy
  now(): string
  readonly onGenerationEnded?: (assignmentId: string, generation: number) => void
  requireTicket(id: string): TicketIndexRow
  coreTicket(row: TicketIndexRow): Ticket
  activeHandle(row: TicketIndexRow): WorkerHandleRow | undefined
  view(row: TicketIndexRow): TicketView
  get(id: string): TicketView | undefined
  operation<T>(opId: string, scope: string, apply: () => T, intent?: unknown): T
  isMigrationFrozen(ticketId: string): boolean
  hasUnapprovedExternalInputs(ticketId: string): boolean
  withdrawAttention(row: TicketIndexRow, status?: 'withdrawn' | 'expired'): void
  withdrawAllAttentions(row: TicketIndexRow, status?: 'withdrawn' | 'expired', includeAmbiguous?: boolean): void
  setManualPause(ticketId: string, paused: boolean): void
  advanceApprovedExternalInputs(ticketId: string, at?: string): TicketIndexRow
  ensurePendingAssignmentForResume(core: Ticket, reason: string): void
  recordGenerationBoundary(row: TicketIndexRow, options?: { readonly clearMigration?: boolean; readonly stopReason?: string | null; readonly preserveHumanPriority?: boolean }): void
  getPendingExternalInputs(ticketId: string): PendingExternalInputDoc[]
  savePendingExternalInputs(ticketId: string, items: readonly PendingExternalInputDoc[]): void
  finishAssessment(row: TicketIndexRow, summary: string): boolean
  scheduleCancelledWorktreeReclaim(ticketId: string): void
  saveVerificationFinding(ticketId: string, finding: VerificationFinding): void
  fail(id: string, reason: string, assignmentId: string, generation: number, opts?: { readonly confirmedQuiescent?: boolean }): TicketView
  needsReconcile(id: string, reason: string, assignmentId: string, generation: number, opts?: { readonly confirmedQuiescent?: boolean }): TicketView
  rateLimit(row: TicketIndexRow): AssignmentRateLimit | undefined
  saveReport(report: ReportRecord, evidence: readonly unknown[]): boolean
  checkAndTripHardBudget(ticketId: string, assignmentId: string, generation: number, observedSteps?: number): TicketView | null
}

export function control(ctx: ControlContext, { opId, id, action, expectedState }: ControlInput): TicketView {
  const initial = ctx.requireTicket(id)
  const ticketId = initial.id
  ctx.operation(opId, `control:${ticketId}:${action}`, () => {
    const row = ctx.requireTicket(ticketId)
    if (ctx.isMigrationFrozen(row.id)) {
      throw new Error(`工单 ${row.id} 正在执行体系迁移中，冻结期间禁止执行控制操作`)
    }
    if (expectedState) {
      if (
        (expectedState.surface !== undefined && row.surface !== expectedState.surface)
        || (expectedState.clientSessionId !== undefined && row.clientSessionId !== expectedState.clientSessionId)
        || (expectedState.workspaceDir !== undefined && row.workspaceDir !== expectedState.workspaceDir)
        || (expectedState.foregroundRevision !== undefined && ctx.store.foregroundRevision(row.id) !== expectedState.foregroundRevision)
        || (expectedState.activeAssignmentId !== undefined && row.activeAssignmentId !== expectedState.activeAssignmentId)
        || (expectedState.activeGeneration !== undefined && row.activeGeneration !== expectedState.activeGeneration)
        || (expectedState.status !== undefined && row.status !== expectedState.status)
      ) {
        throw new ReconcileError('state_drift', null, '核对期间工单持有者、工作区、前台版本或执行状态已变更')
      }
    }
    const activeHandle = ctx.activeHandle(row)
    if (row.status === 'needs_reconcile') {
      if (action === 'resume') throw new Error('执行状态待核对，无法直接恢复')
      for (const child of listActiveChildren(ctx.store, row.id)) {
        control(ctx, { opId: key('cascade', opId, child.id, action), id: child.id, action })
      }
      ctx.store.updateTicketIndex({...row, stopTarget:action === 'cancel' || row.stopTarget === 'cancelled'
        ? 'cancelled' : 'paused', updatedAt:ctx.now()})
      return ticketId
    }
    if (action === 'resume') {
      const pendingAttList = ctx.store.listAttentions(row.id).filter(a => a.status === 'pending')
      if (activeHandle || !['paused', 'failed'].includes(row.status)) {
        if (row.status === 'queued' || row.status === 'running' || row.status === 'launching') return ticketId
        throw new Error(`工单 ${row.id} 当前无法继续，状态为 ${row.status}`)
      }
      const core = ctx.coreTicket(row)
      if (!ctx.policy.revalidate(core.mandate)) {
        throw new Error(`工单 ${row.id} 的 Mandate 已不再受当前 Policy 授权`)
      }
      const pendingAtt = ctx.store.getPendingAttentionForTicket(row.id)
      if (
        ctx.hasUnapprovedExternalInputs(row.id)
        || pendingAttList.some(a => a.assignmentId.startsWith('event-approval:'))
      ) {
        throw new Error(`工单 ${row.id} 存在未审批的外部输入或待澄清事件，请先通过 Attention 决议后再恢复`)
      }
      if (pendingAtt) {
        ctx.withdrawAttention(row)
      }
      ctx.setManualPause(row.id, false)
      const advanced = ctx.advanceApprovedExternalInputs(row.id)
      if (advanced.status === 'queued') {
        return ticketId
      }
      ctx.ensurePendingAssignmentForResume(ctx.coreTicket(advanced), '人工恢复工单')
      ctx.recordGenerationBoundary(advanced, { clearMigration: false, ...(advanced.waitReason ? { stopReason: advanced.waitReason } : {}) })
      ctx.store.updateTicketIndex({
        ...advanced,
        status: 'queued',
        waitReason: null,
        updatedAt: ctx.now(),
      })
      return ticketId
    }

    if (action === 'pause' || action === 'cancel') {
      if (
        ['cancelled', 'completed', 'cancel_requested'].includes(row.status)
        || (row.status === 'failed' && action === 'pause')
      ) {
        return ticketId
      }
      const target = action === 'cancel' ? 'cancelled' : 'paused'
      if (row.stopTarget === 'cancelled') return ticketId
      const preserveWaitReason = target === 'paused'
      && Boolean(row.waitReason)
      && !row.waitReason!.startsWith('等待执行轮中断')
      && !row.waitReason!.startsWith('正在启动，收到执行句柄后')
    if (target === 'cancelled') {
        ctx.setManualPause(row.id, false)
        ctx.withdrawAllAttentions(row, 'withdrawn', false)
        const extItems = ctx.getPendingExternalInputs(row.id)
        if (extItems.some(i => i.status === 'pending' || i.status === 'approved_pending_stop')) {
          const nowAt = ctx.now()
          ctx.savePendingExternalInputs(
            row.id,
            extItems.map(i => (i.status === 'pending' || i.status === 'approved_pending_stop'
              ? { ...i, status: 'rejected' as const, decidedAt: i.decidedAt ?? nowAt }
              : i)),
          )
        }
      } else {
        ctx.setManualPause(row.id, true)
        ctx.withdrawAttention(row)
      }
      for (const child of listActiveChildren(ctx.store, row.id)) {
        control(ctx, { opId: key('cascade', opId, child.id, action), id: child.id, action })
      }
      if (row.status === 'launching' && row.launchAttemptId && !activeHandle) {
        if (ctx.store.getDoc('launch_requested', row.launchAttemptId)) {
          ctx.store.updateTicketIndex({...row, stopTarget: target, updatedAt:ctx.now(),
            waitReason:'正在启动，收到执行句柄后停止并确认静默'})
          return ticketId
        }
        ctx.recordGenerationBoundary(row)
        ctx.store.releaseLease(row.id)
        if (row.activeAssignmentId) ctx.onGenerationEnded?.(row.activeAssignmentId, row.activeGeneration)
      }
      if (activeHandle) {
        ctx.store.updateTicketIndex({
          ...row,
          status: action === 'cancel' ? 'cancel_requested' : 'pause_requested',
          stopTarget: target,
          waitReason: '等待执行轮中断并确认 Quiescence 后释放租约',
          updatedAt: ctx.now(),
        })
        return ticketId
      }
      if (target === 'cancelled') {
        ctx.finishAssessment(row, '')
        ctx.engine.stopTicket(row.coreId, '用户取消')
        ctx.recordGenerationBoundary(row)
        ctx.store.releaseLease(row.id)
        if (row.activeAssignmentId && row.activeGeneration > 0) {
          ctx.onGenerationEnded?.(row.activeAssignmentId, row.activeGeneration)
        }
      }
      ctx.store.updateTicketIndex({
        ...row,
        status: target,
        stopTarget: null,
        waitReason: null,
        updatedAt: ctx.now(),
      })
      return ticketId
    }
    throw new Error('工单控制动作无效')
  })
  if (action === 'cancel') {
    ctx.scheduleCancelledWorktreeReclaim(ticketId)
  }
  return ctx.view(ctx.requireTicket(ticketId))
}

export function endCoreAssignmentAndRetry(ctx: ControlContext, coreId: string, handle: WorkerHandleRow, status: AssignmentStatus, reason: string, retry = true): void {
  const now = ctx.now()
  ctx.store.saveWorkerHandle({ ...handle, status, endedAt: now })
  const core = ctx.store.tickets.get(coreId)
  if (core && !core.ended && runningAssignment(core)?.id === handle.assignmentId) {
    const beforeUndelivered = new Set(core.undelivered)
    ctx.engine.report(coreId, { state: 'failed', summary: reason })
    if (retry) {
      ctx.engine.retryTicket(coreId)
      const afterUndelivered = ctx.store.tickets.get(coreId)?.undelivered ?? []
      resetRequeuedInputDeliveries(ctx.store, handle.ticketId, handle.assignmentId, beforeUndelivered, afterUndelivered, now)
    }
  }
}

export function confirmStopped(ctx: ControlContext, id: string, assignmentId: string, generation: number): TicketView {
  const stoppedView = ctx.store.atomic(() => {
    const row = ctx.requireTicket(id)
    const handle = ctx.activeHandle(row)
    const target = row.stopTarget
    if (ctx.isMigrationFrozen(row.id)) return ctx.view(row)
    if (!STOP_REQUESTED_STATUSES.has(row.status) || !handle ||
        handle.assignmentId !== assignmentId || handle.generation !== generation || !target) {
      return ctx.view(row)
    }
    const preserveWaitReason = target === 'paused'
      && Boolean(row.waitReason)
      && !row.waitReason!.startsWith('等待执行轮中断')
      && !row.waitReason!.startsWith('正在启动，收到执行句柄后')
    if (target === 'cancelled') {
      ctx.store.saveWorkerHandle({ ...handle, status: 'stopped', endedAt: ctx.now() })
      ctx.finishAssessment(row, '')
      ctx.engine.stopTicket(row.coreId, '用户取消')
      ctx.setManualPause(row.id, false)
      const extItems = ctx.getPendingExternalInputs(row.id)
      if (extItems.some(i => i.status === 'pending' || i.status === 'approved_pending_stop')) {
        const at = ctx.now()
        ctx.savePendingExternalInputs(
          row.id,
          extItems.map(i => (i.status === 'pending' || i.status === 'approved_pending_stop'
            ? { ...i, status: 'rejected' as const, decidedAt: i.decidedAt ?? at }
            : i)),
        )
      }
    } else {
      endCoreAssignmentAndRetry(
        ctx,
        row.coreId,
        handle,
        'stopped',
        preserveWaitReason ? row.waitReason! : (target === 'paused' ? '用户暂停' : '访问模式变更重启'),
      )
    }
    ctx.store.releaseLease(row.id, assignmentId)
    ctx.onGenerationEnded?.(assignmentId, generation)
    ctx.store.updateTicketIndex({
      ...row,
      status: target,
      activeAssignmentId: target === 'queued' ? null : row.activeAssignmentId,
      launchAttemptId: null,
      stopTarget: null,
      waitReason: preserveWaitReason ? row.waitReason : null,
      updatedAt: ctx.now(),
    })
    if (target !== 'cancelled') {
      try {
        ctx.advanceApprovedExternalInputs(row.id)
      } catch (err) {
        const stoppedRow = ctx.requireTicket(row.id)
        ctx.store.updateTicketIndex({
          ...stoppedRow,
          waitReason: err instanceof Error ? err.message : String(err),
          updatedAt: ctx.now(),
        })
      }
    }
    return ctx.view(ctx.requireTicket(row.id))
  })
  if (stoppedView.status === 'cancelled') {
    ctx.scheduleCancelledWorktreeReclaim(stoppedView.id)
  }
  return stoppedView
}

export function observeWorkerEvent(ctx: ControlContext, event: WorkerAsyncEvent): TicketView | undefined {
  if (event.kind === 'rate_limit' || event.kind === 'idle') return ctx.get(event.ticketId)
  return ctx.store.atomic(() => {
    const row = ctx.store.getTicketIndex(event.ticketId)
    if (!row) return undefined
    const handle = ctx.store.getWorkerHandle(row.activeAssignmentId)
    if (
      !handle
      || handle.ticketId !== event.ticketId
      || handle.assignmentId !== event.assignmentId
      || handle.generation !== event.generation
      || row.activeAssignmentId !== event.assignmentId
      || row.activeGeneration !== event.generation
    ) {
      return ctx.view(row)
    }
    if (TERMINAL_STATUSES.has(row.status) || row.status === 'paused' || row.status === 'needs_reconcile' || ctx.isMigrationFrozen(row.id)) {
      return ctx.view(row)
    }
    const baseReason = event.message.trim() || '宿主异步执行失败'
    let reason = baseReason
    if (event.stopReason && !baseReason.includes(event.stopReason)) {
      reason = `${baseReason} (stopReason=${event.stopReason})`
    } else if (event.errorCategory && !baseReason.includes(event.errorCategory)) {
      reason = `${baseReason} [${event.errorCategory}]`
    }
    if (event.kind === 'exit' && row.accessMode !== 'write' && !row.stopTarget) {
      confirmInterrupted(ctx, row.id, event.assignmentId, event.generation, reason)
      return ctx.view(ctx.requireTicket(row.id))
    }
    if (event.kind === 'error') {
      ctx.saveVerificationFinding(row.id, {
        passed: false,
        source: 'report',
        satisfied: [],
        missing: [reason],
        at: ctx.now(),
      })
    }
    if (row.accessMode === 'live_read' && event.kind === 'error' && !row.stopTarget) {
      return ctx.fail(row.id, reason, event.assignmentId, event.generation)
    }
    return ctx.needsReconcile(row.id, reason, event.assignmentId, event.generation)
  })
}

export function finishRateLimit(ctx: ControlContext, limit: AssignmentRateLimit, quiescence: QuiescenceState, message: string): TicketView {
  const { ticketId, assignmentId, generation } = limit
  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(ticketId)
    const handle = ctx.activeHandle(row)
    if (row.status !== 'running' || !handle || handle.assignmentId !== assignmentId
      || handle.generation !== generation || !ctx.rateLimit(row)) return ctx.view(row)
    if (quiescence.unknown || quiescence.quiescent !== true) {
      return ctx.needsReconcile(ticketId, rateLimitReason(limit, '未能确认静默 ' + (quiescence.reason ?? message)),
        assignmentId, generation)
    }
    ctx.store.saveWorkerHandle({ ...handle, status: 'interrupted', endedAt: ctx.now() })
    ctx.store.releaseLease(ticketId, assignmentId)
    ctx.onGenerationEnded?.(assignmentId, generation)
    ctx.store.updateTicketIndex({
      ...row, status: 'queued', waitReason: rateLimitReason(limit, message), updatedAt: ctx.now(),
    })
    return ctx.view(ctx.requireTicket(ticketId))
  })
}

export function confirmInterrupted(ctx: ControlContext, id: string, assignmentId: string, generation: number, reason: string): TicketView {
  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(id)
    if (row.status === 'needs_reconcile' || ctx.isMigrationFrozen(row.id)) return ctx.view(row)
    if (row.stopTarget) return confirmStopped(ctx, id, assignmentId, generation)
    const handle = ctx.activeHandle(row)
    if (!handle || handle.assignmentId !== assignmentId || handle.generation !== generation) return ctx.view(row)
    endCoreAssignmentAndRetry(ctx, row.coreId, handle, 'interrupted', reason)
    ctx.store.releaseLease(row.id, assignmentId)
    ctx.onGenerationEnded?.(assignmentId, generation)
    ctx.store.updateTicketIndex({
      ...row,
      status: 'queued',
      activeAssignmentId: null,
      launchAttemptId: null,
      waitReason: reason,
      updatedAt: ctx.now(),
    })
    return ctx.view(ctx.requireTicket(row.id))
  })
}

export function progress(ctx: ControlContext, id: string, input: ProgressInput): TicketView {
  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(id)
    const handle = ctx.activeHandle(row)
    if (
      !handle
      || handle.assignmentId !== input.assignmentId
      || handle.generation !== input.generation
      || STOP_REQUESTED_STATUSES.has(row.status)
      || ['needs_reconcile', 'verifying'].includes(row.status)
      || ctx.isMigrationFrozen(row.id)
    ) {
      return ctx.view(row)
    }
    let summary = row.summary
    let latestReportId = row.latestReportId
    let checkpointAt = row.checkpointAt
    if (input.checkpoint !== undefined || input.evidence !== undefined) {
      checkpointAt = ctx.now()
      const stepKey = `${handle.assignmentId}:${handle.generation}`
      const prevSteps = ctx.store.getDoc<{ count: number }>('assignment_steps', stepKey)?.count ?? 0
      ctx.store.saveDoc('assignment_steps', stepKey, { count: prevSteps + 1 })
      const fullSummary = input.checkpoint ?? row.summary ?? '执行检查点'
      const reportId = randomUUID()
      ctx.saveReport({
        id: reportId,
        ticketId: row.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        threadId: handle.hostSessionId,
        turnId: handle.hostTurnId,
        requirementsVersion: handle.requirementsVersion,
        summary: fullSummary,
        accepted: false,
        state: 'progress',
        at: checkpointAt,
      }, evidenceList(input.evidence))
      summary = bounded(fullSummary)
      latestReportId = reportId
      const core = ctx.coreTicket(row)
      if (!core.ended && runningAssignment(core)?.id === handle.assignmentId) {
        ctx.engine.report(core.id, { state: 'progress', summary: fullSummary })
      }
    }
    ctx.store.updateTicketIndex({
      ...row,
      summary,
      latestReportId,
      checkpointAt,
      updatedAt: ctx.now(),
    })
    const tripped = ctx.checkAndTripHardBudget(row.id, handle.assignmentId, handle.generation)
    if (tripped) return tripped
    return ctx.view(ctx.requireTicket(row.id))
  })
}
