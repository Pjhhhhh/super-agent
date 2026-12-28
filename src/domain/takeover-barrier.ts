/** @author Pjh */
import { latestAssignment, runningAssignment, type Ticket } from '../../vendor/deepseek/core/index.ts'
import type { HostWorkerAdapter, QuiescenceState, TakeoverItemResult, WorkerHandle } from '../contracts.ts'
import { assertModelAndEffortConsistent } from '../model-evidence.ts'
import type { TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { getTicketMeta, saveTicketMeta } from '../subtasks.ts'
import type { AllocatedWorktree } from '../workspace-manager.ts'
import type { MigrationCheckpointDoc, TakeoverContext, TakeoverMigrationDoc } from './takeover-entry.ts'

const waitingForThreads = (row: TicketIndexRow) => row.status === 'waiting' && row.activeAssignmentId === null
const bounded = (text: string, length = 360): string => text.length > length ? `${text.slice(0, length)}…` : text

export function saveMigrationCheckpoint(
  ctx: TakeoverContext,
  row: TicketIndexRow,
  meta: Omit<MigrationCheckpointDoc, 'summary' | 'latestReportId' | 'worktreeDir' | 'dirtyHint' | 'at'>,
): void {
  const summary = row.summary
    ?? (row.latestReportId ? ctx.getReport(row.latestReportId)?.summary : null)
    ?? row.waitReason
    ?? null
  const worktreeDoc = ctx.store.getDoc<AllocatedWorktree>('worktree', row.id)
  let dirtyHint: string | null = null
  if (worktreeDoc?.worktreePath) {
    dirtyHint = `工作树路径: ${worktreeDoc.worktreePath} (分支: ${worktreeDoc.branchName})`
  } else if (row.accessMode === 'write') {
    dirtyHint = `工作区目录: ${row.workspaceDir}`
  }
  ctx.store.saveDoc('migration_checkpoint', row.id, {
    ...meta,
    summary,
    latestReportId: row.latestReportId,
    worktreeDir: worktreeDoc?.worktreePath ?? null,
    dirtyHint,
    at: ctx.now(),
  } satisfies MigrationCheckpointDoc)
}

export function prepareNextPendingAssignmentForMigration(
  ctx: TakeoverContext,
  core: Ticket,
  reason: string,
  note: string,
): void {
  const latest = latestAssignment(core)
  if (latest?.state === 'pending') {
    if (!ctx.store.hasEffect('launch', latest.id)) {
      ctx.store.executor.start(core, latest)
    }
  } else {
    const running = runningAssignment(core)
    if (running) {
      ctx.tickets.restart(core, running, reason, note)
    } else if (!core.ended) {
      ctx.engine.retryTicket(core.id)
    }
  }
  const refreshed = ctx.store.tickets.get(core.id)
  const next = refreshed ? latestAssignment(refreshed) : undefined
  if (!next || next.state !== 'pending' || !ctx.store.hasEffect('launch', next.id)) {
    throw new Error(`迁移未能为工单 ${core.id} 准备下一个合法待派发 Assignment`)
  }
}

export async function enforceMigrationStopBarrier(
  ctx: TakeoverContext,
  ticketId: string,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
  reasonLabel: 'takeover_migration' | 'explicit_review_conflict',
): Promise<
  | { readonly stopped: true; readonly hadActiveRun: boolean; readonly preservedVerifying: boolean; readonly handle?: WorkerHandleRow }
  | { readonly stopped: false; readonly failureReason: string }
> {
  const row = ctx.requireTicket(ticketId)
  const rawHandle = ctx.activeHandle(row) ?? (row.activeAssignmentId ? ctx.store.getWorkerHandle(row.activeAssignmentId) : undefined)
  const unendedHandle = rawHandle && !['stopped', 'completed', 'failed', 'interrupted'].includes(rawHandle.status)
    ? rawHandle
    : undefined
  const handleRefOf = (h: WorkerHandleRow): WorkerHandle => ({
    adapter: h.adapter,
    assignmentId: h.assignmentId,
    generation: h.generation,
    hostSessionId: h.hostSessionId,
    hostTurnId: h.hostTurnId,
    pgid: h.pgid,
  })

  const safeProbeQuiescence = async (
    adapter: HostWorkerAdapter,
    ref: WorkerHandle,
  ): Promise<QuiescenceState> => {
    try {
      return await adapter.confirmQuiescence(ref)
    } catch (err) {
      return { quiescent: false, unknown: true, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  const safeRequestStop = async (
    adapter: HostWorkerAdapter,
    ref: WorkerHandle,
  ): Promise<string | null> => {
    try {
      await adapter.requestStop(ref, reasonLabel)
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }

  if (row.status === 'needs_reconcile') {
    let extraStopDetail = ''
    if (unendedHandle && adapters[unendedHandle.adapter]) {
      const ref = handleRefOf(unendedHandle)
      const stopErr = await safeRequestStop(adapters[unendedHandle.adapter]!, ref)
      const probe = await safeProbeQuiescence(adapters[unendedHandle.adapter]!, ref)
      if (stopErr) extraStopDetail = `（停止尝试失败: ${stopErr}）`
      else if (probe.reason) extraStopDetail = `（当前执行状态: ${probe.reason}）`
    }
    ctx.recordGenerationBoundary(row)
    return {
      stopped: false,
      failureReason: `${row.waitReason ?? '工单处于待人工核对状态，迁移前须先确认旧执行停稳并保留租约'}${extraStopDetail}`,
    }
  }

  if (row.status === 'launching' && !unendedHandle) {
    if (row.launchAttemptId && ctx.store.getDoc('launch_requested', row.launchAttemptId)) {
      ctx.store.atomic(() => {
        const fresh = ctx.requireTicket(row.id)
        if (fresh.accessMode !== 'live_read') {
          ctx.store.markLeaseDirty(fresh.id, fresh.activeAssignmentId ?? fresh.launchAttemptId!, fresh.activeGeneration, true)
        }
        if (fresh.activeAssignmentId && fresh.activeGeneration > 0) {
          ctx.onGenerationEnded?.(fresh.activeAssignmentId, fresh.activeGeneration)
        }
        ctx.store.updateTicketIndex({
          ...fresh,
          status: 'needs_reconcile',
          launchAttemptId: null,
          waitReason: '迁移时原启动请求结果不明，保留租约等待核对',
          updatedAt: ctx.now(),
        })
        ctx.store.deleteDoc('takeover_migration', fresh.id)
      })
      return { stopped: false, failureReason: '迁移时原启动请求结果不明，已保留租约等待核对' }
    }
    ctx.store.atomic(() => {
      const mig = ctx.store.getDoc<TakeoverMigrationDoc>('takeover_migration', row.id)
      if (mig) ctx.store.saveDoc('takeover_migration', row.id, { ...mig, phase: 'stopped', updatedAt: ctx.now() })
    })
    return { stopped: true, hadActiveRun: false, preservedVerifying: false }
  }

  if (row.status === 'verifying' && ctx.waitingForChildren(row)) {
    if (unendedHandle) {
      const oldAdapter = adapters[unendedHandle.adapter]
      if (!oldAdapter) {
        ctx.needsReconcile(
          row.id,
          `迁移前缺少执行端 ${unendedHandle.adapter}，无法确认静默，保留租约等待核对`,
          unendedHandle.assignmentId,
          unendedHandle.generation,
        )
        ctx.recordGenerationBoundary(row)
        return { stopped: false, failureReason: `迁移前缺少执行端 ${unendedHandle.adapter}，无法确认静默` }
      }
      const ref = handleRefOf(unendedHandle)
      let q = await safeProbeQuiescence(oldAdapter, ref)
      if (!q.quiescent && !q.unknown) {
        const stopErr = await safeRequestStop(oldAdapter, ref)
        if (stopErr) {
          ctx.needsReconcile(row.id, `迁移停止旧执行失败: ${stopErr}`, unendedHandle.assignmentId, unendedHandle.generation)
          ctx.recordGenerationBoundary(row)
          return { stopped: false, failureReason: `迁移停止旧执行失败: ${stopErr}` }
        }
        q = await safeProbeQuiescence(oldAdapter, ref)
      }
      if (q.unknown || !q.quiescent) {
        const blockReason = q.reason ?? '迁移前旧执行停稳未确认，已保留租约等待核对'
        ctx.needsReconcile(row.id, blockReason, unendedHandle.assignmentId, unendedHandle.generation)
        ctx.recordGenerationBoundary(row)
        return { stopped: false, failureReason: blockReason }
      }
    }
    ctx.store.atomic(() => {
      const mig = ctx.store.getDoc<TakeoverMigrationDoc>('takeover_migration', row.id)
      if (mig) ctx.store.saveDoc('takeover_migration', row.id, { ...mig, phase: 'stopped', updatedAt: ctx.now() })
    })
    return { stopped: true, hadActiveRun: false, preservedVerifying: true, ...(rawHandle ? { handle: rawHandle } : {}) }
  }

  const needsActiveStop = unendedHandle !== undefined || (
    ['running', 'launching', 'waiting', 'verifying', 'pause_requested', 'cancel_requested'].includes(row.status)
    && !waitingForThreads(row)
  )
  if (!needsActiveStop) {
    ctx.store.atomic(() => {
      const mig = ctx.store.getDoc<TakeoverMigrationDoc>('takeover_migration', row.id)
      if (mig) ctx.store.saveDoc('takeover_migration', row.id, { ...mig, phase: 'stopped', updatedAt: ctx.now() })
    })
    return { stopped: true, hadActiveRun: false, preservedVerifying: false }
  }

  if (!unendedHandle) {
    ctx.store.atomic(() => {
      const fresh = ctx.requireTicket(row.id)
      if (fresh.accessMode !== 'live_read') {
        ctx.store.markLeaseDirty(fresh.id, fresh.activeAssignmentId ?? 'missing-handle', fresh.activeGeneration, true)
      }
      if (fresh.activeAssignmentId && fresh.activeGeneration > 0) {
        ctx.onGenerationEnded?.(fresh.activeAssignmentId, fresh.activeGeneration)
      }
      ctx.store.updateTicketIndex({
        ...fresh,
        status: 'needs_reconcile',
        waitReason: '迁移时缺失有效执行句柄，无法确认原执行已退出，保留租约等待核对',
        updatedAt: ctx.now(),
      })
      ctx.store.deleteDoc('takeover_migration', fresh.id)
    })
    return { stopped: false, failureReason: '迁移时缺失有效执行句柄，无法确认停稳，已转人工核对' }
  }

  const oldAdapter = adapters[unendedHandle.adapter]
  if (!oldAdapter) {
    ctx.needsReconcile(
      row.id,
      `迁移前缺少执行端 ${unendedHandle.adapter}，无法确认停稳，保留租约等待核对`,
      unendedHandle.assignmentId,
      unendedHandle.generation,
    )
    ctx.recordGenerationBoundary(row)
    return { stopped: false, failureReason: `迁移前缺少执行端 ${unendedHandle.adapter}，无法确认停稳` }
  }

  const ref = handleRefOf(unendedHandle)
  const stopErr = await safeRequestStop(oldAdapter, ref)
  if (stopErr) {
    const reason = `迁移停止旧执行失败: ${stopErr}`
    ctx.needsReconcile(row.id, reason, unendedHandle.assignmentId, unendedHandle.generation)
    ctx.recordGenerationBoundary(row)
    return { stopped: false, failureReason: reason }
  }

  const q = await safeProbeQuiescence(oldAdapter, ref)
  if (q.unknown || !q.quiescent) {
    const reason = q.reason ?? '迁移前旧执行停稳未确认，已保留租约等待核对'
    ctx.needsReconcile(row.id, reason, unendedHandle.assignmentId, unendedHandle.generation)
    ctx.recordGenerationBoundary(row)
    return { stopped: false, failureReason: reason }
  }

  ctx.store.atomic(() => {
    const fresh = ctx.requireTicket(row.id)
    const at = ctx.now()
    ctx.store.saveWorkerHandle({ ...unendedHandle, status: 'interrupted', endedAt: at })
    ctx.withdrawAttention(fresh)
    ctx.store.releaseLease(fresh.id, unendedHandle.assignmentId)
    ctx.onGenerationEnded?.(unendedHandle.assignmentId, unendedHandle.generation)
    const mig = ctx.store.getDoc<TakeoverMigrationDoc>('takeover_migration', fresh.id)
    if (mig) ctx.store.saveDoc('takeover_migration', fresh.id, { ...mig, phase: 'stopped', updatedAt: at })
  })
  return { stopped: true, hadActiveRun: true, preservedVerifying: false, handle: unendedHandle }
}

export function finalizeStoppedMigration(
  ctx: TakeoverContext,
  ticketId: string,
  mig: TakeoverMigrationDoc,
  opts: { readonly hadActiveRun: boolean; readonly preservedVerifying: boolean; readonly handle?: WorkerHandleRow },
): TakeoverItemResult {
  const migrationResult = ctx.store.atomic<TakeoverItemResult>(() => {
    const row = ctx.requireTicket(ticketId)
    const meta = getTicketMeta(ctx.store, row.id)
    const originSurface = meta.originSurface ?? mig.fromSurface
    const at = ctx.now()

    const previousModelLock = meta.specifiedModel || meta.modelLocked
      ? {
          poolKey: mig.fromPool,
          model: meta.specifiedModel ?? null,
          reasoningEffort: meta.specifiedReasoningEffort ?? null,
          replacedAt: at,
        }
      : meta.previousModelLock ?? null
    if (mig.newModel?.trim()) {
      assertModelAndEffortConsistent(mig.newModel.trim(), mig.newReasoningEffort ?? null)
      saveTicketMeta(ctx.store, row.id, {
        previousModelLock,
        specifiedModel: mig.newModel.trim(),
        specifiedProvider: null,
        specifiedReasoningEffort: mig.newReasoningEffort ?? null,
        modelLocked: mig.lockNewModel !== false,
      })
    } else {
      saveTicketMeta(ctx.store, row.id, {
        previousModelLock,
        specifiedModel: null,
        specifiedProvider: null,
        specifiedReasoningEffort: null,
        modelLocked: false,
      })
    }

    if (row.stopTarget === 'cancelled' || mig.originalStatus === 'cancel_requested') {
      const lingering = row.activeAssignmentId ? ctx.store.getWorkerHandle(row.activeAssignmentId) : undefined
      if (lingering && !['stopped', 'completed', 'failed', 'interrupted'].includes(lingering.status)) {
        ctx.store.saveWorkerHandle({ ...lingering, status: 'stopped', endedAt: at })
        ctx.onGenerationEnded?.(lingering.assignmentId, lingering.generation)
      }
      ctx.finishAssessment(row, '')
      ctx.engine.stopTicket(row.coreId, '用户取消')
      ctx.store.releaseLease(row.id)
      ctx.recordGenerationBoundary(row)
      const moved = ctx.store.transferTicketForeground({
        ticketId: row.id,
        targetSurface: mig.targetSurface,
        targetPool: mig.targetPool,
        targetSessionId: mig.targetSessionId,
        allowCrossSurface: true,
      })
      ctx.store.updateTicketIndex({
        ...ctx.requireTicket(row.id),
        status: 'cancelled',
        activeAssignmentId: null,
        launchAttemptId: null,
        stopTarget: null,
        waitReason: null,
        updatedAt: at,
      })
      return {
        ticketId: row.id,
        outcome: 'taken_over',
        migrationState: 'preserved_state',
        reason: `已完成从 ${mig.fromPool} 到 ${mig.targetPool} 的停稳取消与前台交接（未复活取消工单）`,
        originSurface,
        fromSurface: mig.fromSurface,
        toSurface: mig.targetSurface,
        fromPool: mig.fromPool,
        toPool: mig.targetPool,
        foregroundRevision: moved.revision,
        movedOutboxCount: moved.moved.length,
        movedOutboxIds: moved.moved,
        keptExecution: false,
      }
    }

    if (row.stopTarget === 'paused' || mig.originalStatus === 'pause_requested') {
      const lingering = row.activeAssignmentId ? ctx.store.getWorkerHandle(row.activeAssignmentId) : undefined
      if (lingering && !['stopped', 'completed', 'failed', 'interrupted'].includes(lingering.status)) {
        ctx.endCoreAssignmentAndRetry(row.coreId, lingering, 'stopped', '用户暂停后跨池交接')
        ctx.onGenerationEnded?.(lingering.assignmentId, lingering.generation)
      }
      ctx.store.releaseLease(row.id)
      ctx.recordGenerationBoundary(row)
      const moved = ctx.store.transferTicketForeground({
        ticketId: row.id,
        targetSurface: mig.targetSurface,
        targetPool: mig.targetPool,
        targetSessionId: mig.targetSessionId,
        allowCrossSurface: true,
      })
      ctx.store.updateTicketIndex({
        ...ctx.requireTicket(row.id),
        status: 'paused',
        activeAssignmentId: null,
        launchAttemptId: null,
        stopTarget: null,
        waitReason: `已在停稳后保持暂停并迁移至 ${mig.targetPool}`,
        updatedAt: at,
      })
      return {
        ticketId: row.id,
        outcome: 'taken_over',
        migrationState: 'preserved_state',
        reason: `已完成从 ${mig.fromPool} 到 ${mig.targetPool} 的停稳暂停迁移（保持暂停，未自动重排）`,
        originSurface,
        fromSurface: mig.fromSurface,
        toSurface: mig.targetSurface,
        fromPool: mig.fromPool,
        toPool: mig.targetPool,
        foregroundRevision: moved.revision,
        movedOutboxCount: moved.moved.length,
        movedOutboxIds: moved.moved,
        keptExecution: false,
      }
    }

    if ((row.status === 'paused' && !opts.hadActiveRun && mig.originalStatus === 'paused') || waitingForThreads(row) || ctx.hasUnapprovedExternalInputs(row.id)) {
      ctx.recordGenerationBoundary(row)
      const moved = ctx.store.transferTicketForeground({
        ticketId: row.id,
        targetSurface: mig.targetSurface,
        targetPool: mig.targetPool,
        targetSessionId: mig.targetSessionId,
        allowCrossSurface: true,
      })
      if (!ctx.hasUnapprovedExternalInputs(row.id)) {
        ctx.advanceApprovedExternalInputs(row.id, at)
      }
      return {
        ticketId: row.id,
        outcome: 'taken_over',
        migrationState: 'preserved_state',
        reason: `已完成从 ${mig.fromPool} 到 ${mig.targetPool} 的停稳迁移（保留既有暂停/等待状态）`,
        originSurface,
        fromSurface: mig.fromSurface,
        toSurface: mig.targetSurface,
        fromPool: mig.fromPool,
        toPool: mig.targetPool,
        foregroundRevision: moved.revision,
        movedOutboxCount: moved.moved.length,
        movedOutboxIds: moved.moved,
        keptExecution: false,
      }
    }

    const preservedVerifying = opts.preservedVerifying
      || (row.status === 'verifying' && ctx.waitingForChildren(row))
    if (preservedVerifying) {
      saveMigrationCheckpoint(ctx, row, {
        opId: mig.opId,
        fromSurface: mig.fromSurface,
        fromPool: mig.fromPool,
        toSurface: mig.targetSurface,
        toPool: mig.targetPool,
        previousAssignmentId: opts.handle?.assignmentId ?? row.activeAssignmentId ?? null,
        previousGeneration: opts.handle?.generation ?? row.activeGeneration,
      })
      ctx.recordGenerationBoundary(row)
      const moved = ctx.store.transferTicketForeground({
        ticketId: row.id,
        targetSurface: mig.targetSurface,
        targetPool: mig.targetPool,
        targetSessionId: mig.targetSessionId,
        allowCrossSurface: true,
      })
      return {
        ticketId: row.id,
        outcome: 'taken_over',
        migrationState: 'preserved_state',
        reason: `已完成从 ${mig.fromPool} 到 ${mig.targetPool} 的停稳迁移（保留既有验收等待状态）`,
        originSurface,
        fromSurface: mig.fromSurface,
        toSurface: mig.targetSurface,
        fromPool: mig.fromPool,
        toPool: mig.targetPool,
        foregroundRevision: moved.revision,
        movedOutboxCount: moved.moved.length,
        movedOutboxIds: moved.moved,
        keptExecution: false,
      }
    }

    if (opts.hadActiveRun || mig.originalStatus !== 'queued' || row.activeGeneration > 0 || row.summary || row.latestReportId) {
      saveMigrationCheckpoint(ctx, row, {
        opId: mig.opId,
        fromSurface: mig.fromSurface,
        fromPool: mig.fromPool,
        toSurface: mig.targetSurface,
        toPool: mig.targetPool,
        previousAssignmentId: opts.handle?.assignmentId ?? row.activeAssignmentId ?? null,
        previousGeneration: opts.handle?.generation ?? row.activeGeneration,
      })
    }

    const checkpointSummary = row.summary ?? (row.latestReportId ? ctx.getReport(row.latestReportId)?.summary : null) ?? ''
    const restartNote = [
      `工单已从 ${mig.fromPool} 安全迁移至 ${mig.targetPool}。`,
      ...(checkpointSummary ? [`上一代检查点摘要: ${bounded(checkpointSummary, 600)}`] : []),
      '请基于既有进展与工作区现状继续执行原任务。',
    ].join(' ')
    const lingering = row.activeAssignmentId ? ctx.store.getWorkerHandle(row.activeAssignmentId) : undefined
    if (lingering && !['stopped', 'completed', 'failed', 'interrupted'].includes(lingering.status)) {
      ctx.store.saveWorkerHandle({ ...lingering, status: 'interrupted', endedAt: at })
      ctx.onGenerationEnded?.(lingering.assignmentId, lingering.generation)
    }
    ctx.store.releaseLease(row.id)
    const core = ctx.coreTicket(row)
    prepareNextPendingAssignmentForMigration(ctx, core, `从 ${mig.fromPool} 迁移至 ${mig.targetPool}`, restartNote)

    ctx.recordGenerationBoundary(row)
    const moved = ctx.store.transferTicketForeground({
      ticketId: row.id,
      targetSurface: mig.targetSurface,
      targetPool: mig.targetPool,
      targetSessionId: mig.targetSessionId,
      allowCrossSurface: true,
    })
    ctx.store.updateTicketIndex({
      ...ctx.requireTicket(row.id),
      status: 'queued',
      activeAssignmentId: null,
      launchAttemptId: null,
      stopTarget: null,
      waitReason: `已从 ${mig.fromPool} 停稳迁移至 ${mig.targetPool}，等待目标池调度`,
      updatedAt: at,
    })
    ctx.advanceApprovedExternalInputs(row.id, at)
    return {
      ticketId: row.id,
      outcome: 'taken_over',
      migrationState: 'stopped_queued',
      reason: `已完成从 ${mig.fromPool} 到 ${mig.targetPool} 的停稳迁移`,
      originSurface,
      fromSurface: mig.fromSurface,
      toSurface: mig.targetSurface,
      fromPool: mig.fromPool,
      toPool: mig.targetPool,
      foregroundRevision: moved.revision,
      movedOutboxCount: moved.moved.length,
      movedOutboxIds: moved.moved,
      keptExecution: false,
    }
  })
  if (migrationResult.outcome === 'taken_over' && ctx.store.getTicketIndex(ticketId)?.status === 'cancelled') {
    ctx.scheduleCancelledWorktreeReclaim(ticketId)
  }
  return migrationResult
}
