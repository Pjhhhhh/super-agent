/** @author Pjh */
import type { Ticket } from '../../vendor/deepseek/core/index.ts'
import { resolveEffectiveExecutionPool, type AssignmentView, type HostWorkerAdapter, type InputDeliveryView, type QuiescenceState, type TakeoverBatchResult, type TakeoverItemResult, type TicketStatus, type TicketView, type WorkerHandle } from '../contracts.ts'
import type { ReportInput } from '../domain.ts'
import type { Store, TicketIndexRow } from '../store.ts'
import { getTicketMeta } from '../subtasks.ts'
import { enforceMigrationStopBarrier, finalizeStoppedMigration } from './takeover-barrier.ts'
import type { TakeoverContext, TakeoverMigrationDoc, TakeoverOpDoc } from './takeover-entry.ts'

export type StoredInputDelivery = InputDeliveryView & {
  inFlightAttemptId?: string | null
  assignmentId?: string | null
  generation?: number | null
  sentAt?: string | null
}

export interface StartupReconcileContext {
  readonly store: Store
  readonly now: () => string
  readonly onGenerationEnded?: (assignmentId: string, generation: number) => void
  requireTicket(idOrCoreId: string): TicketIndexRow
  coreTicket(row: TicketIndexRow): Ticket
  takeoverCtx(): TakeoverContext
  needsReconcile(id: string, reason: string, assignmentId: string, generation: number, opts?: { readonly confirmedQuiescent?: boolean }): TicketView
  confirmLaunch(input: { ticketId: string; assignmentId: string; generation: number; launchAttemptId: string; handle: WorkerHandle }): AssignmentView | null
  getStoredInputDeliveries(ticketId: string): StoredInputDelivery[]
  reconcileUncertainInputs(ticketId: string, adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>): Promise<boolean>
  verifyMissedResult(id: string, report: ReportInput, adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>): Promise<TicketView>
  recordGenerationBoundary(row: TicketIndexRow, options?: { readonly clearMigration?: boolean; readonly stopReason?: string | null; readonly preserveHumanPriority?: boolean }): void
  ensurePendingAssignmentForResume(core: Ticket, reason: string): void
}

const TERMINAL_STATUSES = new Set<TicketStatus>(['cancelled', 'completed', 'failed'])

export function recordTakeoverItem(store: Store, now: () => string, opId: string, ticketId: string, item: TakeoverItemResult): void {
  const existing = store.getDoc<TakeoverOpDoc>('takeover_op', opId)
  if (!existing) return
  store.saveDoc('takeover_op', opId, {
    ...existing,
    resolvedItems: { ...(existing.resolvedItems ?? {}), [ticketId]: item },
    updatedAt: now(),
  })
}

function settleTakeoverOpIfDone(ctx: StartupReconcileContext, opId: string): void {
  const op = ctx.store.getDoc<TakeoverOpDoc>('takeover_op', opId)
  if (!op || op.status !== 'in_progress') return
  const remaining = ctx.store.listDocs<TakeoverMigrationDoc>('takeover_migration')
    .some(entry => entry.value.opId === opId)
  if (remaining) return
  const resolvedMap = op.resolvedItems ?? {}
  const orderedIds = op.orderedNodeIds ?? Object.keys(resolvedMap)
  const items = orderedIds
    .map(id => resolvedMap[id])
    .filter((item): item is TakeoverItemResult => item !== undefined)
  if (!items.length) return
  const first = items[0]!
  const targetSurface = op.targetSurface ?? first.toSurface
  const targetPool = op.targetPool ?? resolveEffectiveExecutionPool(targetSurface)
  const targetSessionId = op.targetSessionId ?? ctx.requireTicket(first.ticketId).clientSessionId
  const batchResult: TakeoverBatchResult = {
    opId: op.opId,
    targetSurface,
    targetPool,
    targetSessionId,
    items,
    summary: {
      takenOver: items.filter(i => i.outcome === 'taken_over').length,
      blocked: items.filter(i => i.outcome === 'blocked').length,
      skipped: items.filter(i => i.outcome === 'skipped').length,
    },
  }
  ctx.store.saveDoc('takeover_op', opId, {
    ...op,
    status: 'completed',
    result: batchResult,
    updatedAt: ctx.now(),
  })
}

export async function reconcileStartup(
  ctx: StartupReconcileContext,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
): Promise<string[]> {
  const reconciled: string[] = []
  const touchedOps = new Set<string>()
  for (const entry of ctx.store.listDocs<TakeoverMigrationDoc>('takeover_migration')) {
    const mig = entry.value
    touchedOps.add(mig.opId)
    const current = ctx.store.getTicketIndex(entry.id)
    if (!current || TERMINAL_STATUSES.has(current.status)) {
      if (current) {
        const curMeta = getTicketMeta(ctx.store, current.id)
        recordTakeoverItem(ctx.store, ctx.now, mig.opId, current.id, {
          ticketId: current.id,
          outcome: 'skipped',
          migrationState: 'skipped',
          reason: `工单已处于终态 (${current.status})，保留既有成果`,
          originSurface: curMeta.originSurface ?? current.surface,
          fromSurface: current.surface,
          toSurface: current.surface,
          fromPool: mig.fromPool,
          toPool: mig.fromPool,
          foregroundRevision: ctx.store.foregroundRevision(current.id),
          movedOutboxCount: 0,
          movedOutboxIds: [],
        })
      }
      ctx.store.deleteDoc('takeover_migration', entry.id)
      continue
    }
    if (mig.phase === 'stopped') {
      const item = finalizeStoppedMigration(ctx.takeoverCtx(), current.id, mig, { hadActiveRun: false, preservedVerifying: false })
      recordTakeoverItem(ctx.store, ctx.now, mig.opId, current.id, item)
      reconciled.push(current.id)
      continue
    }
    const barrier = await enforceMigrationStopBarrier(
      ctx.takeoverCtx(),
      current.id,
      adapters,
      'takeover_migration',
    )
    if (barrier.stopped) {
      const item = finalizeStoppedMigration(ctx.takeoverCtx(), current.id, mig, {
        hadActiveRun: barrier.hadActiveRun,
        preservedVerifying: barrier.preservedVerifying,
        handle: barrier.handle,
      })
      recordTakeoverItem(ctx.store, ctx.now, mig.opId, current.id, item)
    } else {
      const latestRow = ctx.requireTicket(current.id)
      const curMeta = getTicketMeta(ctx.store, latestRow.id)
      recordTakeoverItem(ctx.store, ctx.now, mig.opId, latestRow.id, {
        ticketId: latestRow.id,
        outcome: 'blocked',
        migrationState: 'needs_reconcile',
        reason: barrier.failureReason,
        originSurface: curMeta.originSurface ?? latestRow.surface,
        fromSurface: latestRow.surface,
        toSurface: latestRow.surface,
        fromPool: mig.fromPool,
        toPool: mig.fromPool,
        foregroundRevision: ctx.store.foregroundRevision(latestRow.id),
        movedOutboxCount: 0,
        movedOutboxIds: [],
      })
    }
    reconciled.push(current.id)
  }
  for (const opId of touchedOps) {
    settleTakeoverOpIfDone(ctx, opId)
  }
  const launching = ctx.store.listTicketIndices({ status: 'launching' })
  for (const row of launching) {
    if (!row.activeAssignmentId || !row.launchAttemptId) continue
    const handle = ctx.store.getWorkerHandle(row.activeAssignmentId)
    if (!handle) {
      ctx.store.atomic(() => {
        const fresh = ctx.requireTicket(row.id)
        if (fresh.status !== 'launching' || fresh.activeAssignmentId !== row.activeAssignmentId) return
        if (fresh.accessMode !== 'live_read' && fresh.launchAttemptId && ctx.store.getDoc('launch_requested', fresh.launchAttemptId)) {
          ctx.store.markLeaseDirty(fresh.id, row.activeAssignmentId!, fresh.activeGeneration, true)
          if (fresh.activeAssignmentId && fresh.activeGeneration > 0) {
            ctx.onGenerationEnded?.(fresh.activeAssignmentId, fresh.activeGeneration)
          }
          ctx.store.updateTicketIndex({ ...fresh, status: 'needs_reconcile',
            waitReason: '启动中断，未能确认原执行是否退出，保留租约等待核对', updatedAt: ctx.now() })
          reconciled.push(fresh.id)
          return
        }
        ctx.store.releaseLease(fresh.id, fresh.activeAssignmentId ?? undefined)
        if (fresh.activeAssignmentId) {
          ctx.onGenerationEnded?.(fresh.activeAssignmentId, fresh.activeGeneration)
        }
        ctx.store.updateTicketIndex({
          ...fresh,
          status: 'queued',
          activeAssignmentId: null,
          launchAttemptId: null,
          waitReason: '启动恢复：未检测到外部进程句柄，已重置排队',
          updatedAt: ctx.now(),
        })
        reconciled.push(fresh.id)
      })
      continue
    }

    const adapter = adapters[handle.adapter]
    const q: QuiescenceState = adapter
      ? await adapter.confirmQuiescence({
        adapter: handle.adapter,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        hostSessionId: handle.hostSessionId,
        hostTurnId: handle.hostTurnId,
        pgid: handle.pgid,
      })
      : { quiescent: false, unknown: true, reason:'执行端缺失' }

    if (q.unknown) {
      ctx.needsReconcile(row.id, q.reason ?? '启动恢复无法确认执行状态', handle.assignmentId, handle.generation)
      reconciled.push(row.id)
      continue
    }
    if (!q.quiescent) {
      const adopted = ctx.confirmLaunch({
        ticketId: row.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        launchAttemptId: row.launchAttemptId,
        handle: {
          adapter: handle.adapter,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          hostSessionId: handle.hostSessionId,
          hostTurnId: handle.hostTurnId,
          pgid: handle.pgid,
        },
      })
      if (adopted) reconciled.push(row.id)
    } else {
      ctx.store.atomic(() => {
        const fresh = ctx.requireTicket(row.id)
        if (fresh.status !== 'launching' || fresh.activeAssignmentId !== handle.assignmentId) return
        if (fresh.accessMode === 'write') {
          ctx.store.markLeaseDirty(fresh.id, handle.assignmentId, handle.generation, true)
          ctx.store.saveWorkerHandle({ ...handle, status: 'interrupted', endedAt: ctx.now() })
          ctx.onGenerationEnded?.(handle.assignmentId, handle.generation)
          ctx.store.updateTicketIndex({
            ...fresh,
            status: 'needs_reconcile',
            launchAttemptId: null,
            waitReason: '启动恢复：write 执行句柄已静默但未完成确权，需人工核对',
            updatedAt: ctx.now(),
          })
        } else {
          ctx.store.releaseLease(fresh.id, handle.assignmentId)
          ctx.store.saveWorkerHandle({ ...handle, status: 'interrupted', endedAt: ctx.now() })
          ctx.onGenerationEnded?.(handle.assignmentId, handle.generation)
          ctx.store.updateTicketIndex({
            ...fresh,
            status: 'queued',
            activeAssignmentId: null,
            launchAttemptId: null,
            waitReason: '启动恢复：已静默清理只读中断句柄并重排',
            updatedAt: ctx.now(),
          })
        }
        reconciled.push(fresh.id)
      })
    }
  }
  const uncertainTouched = new Set<string>()
  for (const row of [
    ...ctx.store.listTicketIndices({ status: 'running' }),
    ...ctx.store.listTicketIndices({ status: 'needs_reconcile' }),
  ]) {
    if (ctx.getStoredInputDeliveries(row.id).some(d => Boolean(d.inFlightAttemptId))) {
      uncertainTouched.add(row.id)
      const changed = await ctx.reconcileUncertainInputs(row.id, adapters)
      if (changed) reconciled.push(row.id)
    }
  }
  for (const row of ctx.store.listTicketIndices({ status: 'running' })) {
    if (uncertainTouched.has(row.id) || row.stopTarget || !row.activeAssignmentId) continue
    const handle = ctx.store.getWorkerHandle(row.activeAssignmentId)
    if (!handle || handle.generation !== row.activeGeneration) continue
    const adapter = adapters[handle.adapter]
    if (!adapter?.probeQuiescenceOnce) continue
    const wh: WorkerHandle = {
      adapter: handle.adapter,
      assignmentId: handle.assignmentId,
      generation: handle.generation,
      hostSessionId: handle.hostSessionId,
      hostTurnId: handle.hostTurnId,
      pgid: handle.pgid,
      startedAt: handle.startedAt,
    }
    const q: QuiescenceState = await adapter.probeQuiescenceOnce(wh)
    if (!q.quiescent || q.unknown) continue
    let recoveredMissed = false
    if (adapter.collectMissedResult) {
      try {
        const missed = await adapter.collectMissedResult(wh, {
          ticketId: row.id,
          accessMode: row.accessMode,
          gitDeliveryMode: row.gitDeliveryMode,
          workspaceDir: handle.workspaceDir,
        })
        if (
          missed
          && missed.assignmentId === handle.assignmentId
          && missed.generation === handle.generation
          && missed.accepted === true
        ) {
          await ctx.verifyMissedResult(row.id, {
            assignmentId: missed.assignmentId,
            generation: missed.generation,
            requirementsVersion: missed.requirementsVersion,
            threadId: missed.threadId,
            turnId: missed.turnId ?? null,
            summary: missed.summary,
            accepted: missed.accepted,
            evidence: missed.evidence,
          }, adapters)
          const afterMissed = ctx.store.getTicketIndex(row.id)
          if (afterMissed && afterMissed.status !== 'running') {
            reconciled.push(row.id)
            recoveredMissed = true
          }
        }
      } catch {}
    }
    if (recoveredMissed) continue
    ctx.store.atomic(() => {
      const fresh = ctx.requireTicket(row.id)
      if (
        fresh.status !== 'running'
        || fresh.stopTarget
        || fresh.activeAssignmentId !== handle.assignmentId
        || fresh.activeGeneration !== handle.generation
      ) {
        return
      }
      const curHandle = ctx.store.getWorkerHandle(handle.assignmentId)
      if (!curHandle || curHandle.generation !== handle.generation) return
      if (fresh.accessMode === 'live_read') {
        const reason = '启动恢复：只读执行进程已退出且无完工报告，已自动重排'
        ctx.recordGenerationBoundary(fresh, { clearMigration: false, preserveHumanPriority: true, stopReason: reason })
        ctx.store.releaseLease(fresh.id, handle.assignmentId)
        ctx.store.saveWorkerHandle({ ...curHandle, status: 'interrupted', endedAt: ctx.now() })
        ctx.onGenerationEnded?.(handle.assignmentId, handle.generation)
        ctx.ensurePendingAssignmentForResume(ctx.coreTicket(fresh), reason)
        ctx.store.updateTicketIndex({
          ...fresh,
          status: 'queued',
          activeAssignmentId: null,
          launchAttemptId: null,
          waitReason: reason,
          updatedAt: ctx.now(),
        })
        reconciled.push(fresh.id)
      } else {
        ctx.store.markLeaseDirty(fresh.id, handle.assignmentId, handle.generation, true)
        ctx.store.saveWorkerHandle({ ...curHandle, status: 'interrupted', endedAt: ctx.now() })
        ctx.onGenerationEnded?.(handle.assignmentId, handle.generation)
        ctx.store.updateTicketIndex({
          ...fresh,
          status: 'needs_reconcile',
          launchAttemptId: null,
          waitReason: '启动恢复：执行进程已退出且无完工报告，保留租约等待核对',
          updatedAt: ctx.now(),
        })
        reconciled.push(fresh.id)
      }
    })
  }
  return reconciled
}
