/** @author Pjh */
import { key } from '../../vendor/deepseek/core/index.ts'
import type {
  AssignmentRateLimit,
  HostWorkerAdapter,
  TicketStatus,
  WorkerHandle,
  WorkerInput,
} from '../contracts.ts'
import type { DispatchSummary } from '../domain.ts'
import { dispatchLaunches, isRateLimitError, listReadyWaitingParents, type DispatchContext } from './dispatch-launches.ts'
import { persistReconcileProbeReason, type ReconcileSnapshot } from './reconcile.ts'

const STOP_REQUESTED_STATUSES = new Set<TicketStatus>(['pause_requested', 'cancel_requested'])

function rateLimitReason(limit: AssignmentRateLimit, detail: string): string {
  const action = limit.kind === 'backoff' ? '宿主限流退避' : '宿主限流降级'
  return `${action}: 429 ${limit.reason}。${detail}`
}

export async function reconcileUncertainInputs(
  ctx: DispatchContext,
  ticketId: string,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
): Promise<boolean> {
  const row = ctx.store.getTicketIndex(ticketId)
  if (!row || !row.activeAssignmentId) return false
  const handle = ctx.store.getWorkerHandle(row.activeAssignmentId)
  if (!handle || handle.generation !== row.activeGeneration) return false
  const deliveries = ctx.getStoredInputDeliveries(row.id)
  const uncertain = deliveries.filter(d => Boolean(d.inFlightAttemptId))
  if (uncertain.length === 0) return false
  const adapter = adapters[handle.adapter]
  const candidateInputs = ctx.buildCorePendingWorkerInputs(row, handle.generation).map(item => ({
    ...item,
    assignmentId: handle.assignmentId,
    generation: handle.generation,
  }))
  const workerHandle: WorkerHandle = {
    adapter: handle.adapter,
    assignmentId: handle.assignmentId,
    generation: handle.generation,
    hostSessionId: handle.hostSessionId,
    hostTurnId: handle.hostTurnId,
    pgid: handle.pgid,
  }
  let changed = false
  let needsHuman = false
  let canResumeRunning = false
  const foundIds: string[] = []
  const nextDeliveries = [...deliveries]
  for (let i = 0; i < nextDeliveries.length; i += 1) {
    const rec = nextDeliveries[i]!
    if (!rec.inFlightAttemptId) continue
    const baseInput = candidateInputs.find(w => w.id === rec.inputId)
    const inputItem: WorkerInput | undefined = baseInput
      ? {
          ...baseInput,
          attemptId: rec.inFlightAttemptId ?? rec.attemptId,
          assignmentId: rec.assignmentId ?? handle.assignmentId,
          generation: rec.generation ?? handle.generation,
          sentAt: rec.sentAt ?? rec.updatedAt,
          hostTurnId: rec.hostTurnId ?? handle.hostTurnId ?? null,
        }
      : undefined
    if (!inputItem || !adapter?.checkInputInHistory) {
      nextDeliveries[i] = { ...rec, state: 'unknown', updatedAt: ctx.now() }
      needsHuman = true
      changed = true
      continue
    }
    let probe: 'found' | 'missing' | 'unknown'
    try {
      probe = await adapter.checkInputInHistory(workerHandle, inputItem)
    } catch {
      probe = 'unknown'
    }
    if (probe === 'found') {
      nextDeliveries[i] = { ...rec, state: 'in_history', inFlightAttemptId: null, updatedAt: ctx.now() }
      foundIds.push(rec.inputId)
      canResumeRunning = true
      changed = true
    } else if (probe === 'missing') {
      nextDeliveries[i] = { ...rec, state: 'queued', inFlightAttemptId: null, updatedAt: ctx.now() }
      canResumeRunning = true
      changed = true
    } else {
      nextDeliveries[i] = { ...rec, state: 'unknown', updatedAt: ctx.now() }
      needsHuman = true
      changed = true
    }
  }
  ctx.store.atomic(() => {
    const fresh = ctx.store.getTicketIndex(row.id)
    if (!fresh || fresh.activeAssignmentId !== handle.assignmentId || fresh.activeGeneration !== handle.generation) {
      changed = false
      return
    }
    if (changed) ctx.saveStoredInputDeliveries(fresh.id, nextDeliveries)
    if (!needsHuman && canResumeRunning && fresh.status === 'needs_reconcile') {
      ctx.store.outbox.withdraw(key('reconcile-alert', fresh.id, handle.assignmentId, String(handle.generation)))
      ctx.store.updateTicketIndex({ ...fresh, status: 'running', waitReason: null, updatedAt: ctx.now() })
    }
    if (foundIds.length > 0) {
      ctx.markInputsDelivered(fresh.id, handle.assignmentId, handle.generation, foundIds, handle.hostTurnId ?? undefined)
    }
    if (needsHuman) {
      ctx.needsReconcile(fresh.id, '断连重启后未能确认追加输入是否进入宿主历史，禁止盲目重发', handle.assignmentId, handle.generation)
    }
  })
  return changed
}

export async function dispatchDeliveries(
  ctx: DispatchContext,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
  options?: { readonly clearDeferKey?: string },
): Promise<DispatchSummary> {
  if (options?.clearDeferKey) ctx.deferredInputUntilMs.delete(options.clearDeferKey)
  const delivered: string[] = []
  const stopped: string[] = []
  const errors: { ticketId: string; message: string }[] = []

  const effects = ctx.store.listEffects('delivery')
  await Promise.all(effects.map(async effect => {
    let curRow = ctx.store.getTicketIndex(effect.ticketId)
    if (!curRow || curRow.status !== 'running' || curRow.activeAssignmentId !== effect.id || ctx.rateLimit(curRow) || ctx.isMigrationFrozen(curRow.id)) return
    let curHandle = ctx.store.getWorkerHandle(effect.id)
    let curAdapter = curHandle ? adapters[curHandle.adapter] : undefined
    if (!curHandle || !curAdapter) return
    let curDeferKey = `${curHandle.assignmentId}:${curHandle.generation}`
    const previous = ctx.delivering.get(curHandle.assignmentId)
    if (previous) {
      if (options?.clearDeferKey !== curDeferKey) return previous
      await previous.catch(() => {})
      ctx.deferredInputUntilMs.delete(curDeferKey)
      curRow = ctx.store.getTicketIndex(effect.ticketId)
      if (!curRow || curRow.status !== 'running' || curRow.activeAssignmentId !== effect.id || ctx.rateLimit(curRow) || ctx.isMigrationFrozen(curRow.id)) return
      curHandle = ctx.store.getWorkerHandle(effect.id)
      curAdapter = curHandle ? adapters[curHandle.adapter] : undefined
      if (!curHandle || !curAdapter) return
      curDeferKey = `${curHandle.assignmentId}:${curHandle.generation}`
      const concurrent = ctx.delivering.get(curHandle.assignmentId)
      if (concurrent) return concurrent
    }
    const row = curRow
    const handle = curHandle
    const adapter = curAdapter
    const deferKey = curDeferKey

    const run = (async () => {
      if (ctx.getStoredInputDeliveries(row.id).some(d => Boolean(d.inFlightAttemptId))) {
        await reconcileUncertainInputs(ctx, row.id, adapters)
        const refreshed = ctx.requireTicket(row.id)
        if (refreshed.status !== 'running' || refreshed.activeAssignmentId !== handle.assignmentId) return
      }
      const batch = ctx.pendingInputs(row.id)
      if (ctx.isMigrationFrozen(row.id)) return
      if (!batch.length) {
        ctx.store.atomic(() => ctx.store.delivered(handle.assignmentId))
        return
      }
      const hasInterrupt = batch.some(item => item.kind === 'follow' && item.interrupt !== false)
      const deferUntil = ctx.deferredInputUntilMs.get(deferKey) ?? 0
      if (!hasInterrupt && deferUntil > Date.now()) return
      if (hasInterrupt) ctx.deferredInputUntilMs.delete(deferKey)
      const batchIds = new Set(batch.map(item => item.id))
      const attemptId = batch[0]!.attemptId
      const sendAt = ctx.now()
      ctx.store.atomic(() => {
        const existing = ctx.getStoredInputDeliveries(row.id)
        const updated = existing.map(d => (
          batchIds.has(d.inputId)
            ? {
                ...d,
                attemptId: batch.find(item => item.id === d.inputId)?.attemptId ?? d.attemptId,
                attempts: d.attempts + 1,
                inFlightAttemptId: attemptId,
                assignmentId: handle.assignmentId,
                generation: handle.generation,
                sentAt: sendAt,
                updatedAt: sendAt,
              }
            : d
        ))
        for (const item of batch) {
          if (!updated.some(d => d.inputId === item.id)) {
            updated.push({
              inputId: item.id,
              attemptId: item.attemptId,
              kind: item.kind,
              textPreview: item.text.replace(/\s+/g, ' ').trim().slice(0, 80),
              state: 'queued',
              attempts: 1,
              hostTurnId: null,
              inFlightAttemptId: attemptId,
              assignmentId: handle.assignmentId,
              generation: handle.generation,
              sentAt: sendAt,
              updatedAt: sendAt,
            })
          }
        }
        ctx.saveStoredInputDeliveries(row.id, updated)
      })
      const enrichedBatch = batch.map(item => ({
        ...item,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        sentAt: sendAt,
        hostTurnId: handle.hostTurnId ?? null,
      }))
      let ack: Awaited<ReturnType<HostWorkerAdapter['deliverInput']>>
      try {
        ack = await adapter.deliverInput({
          adapter: handle.adapter,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          hostSessionId: handle.hostSessionId,
          hostTurnId: handle.hostTurnId,
          pgid: handle.pgid,
        }, enrichedBatch)
      } catch (error) {
        const current = ctx.requireTicket(row.id)
        if (current.status === 'running' && current.activeAssignmentId === handle.assignmentId
          && current.activeGeneration === handle.generation) {
          const existing = ctx.getStoredInputDeliveries(row.id)
          const at = ctx.now()
          ctx.saveStoredInputDeliveries(
            row.id,
            existing.map(d => (batchIds.has(d.inputId) ? { ...d, state: 'unknown' as const, updatedAt: at } : d)),
          )
          const limit = isRateLimitError(error)
            ? ctx.recordRateLimit(row.id, handle.assignmentId, handle.generation) : undefined
          const detail = '无法确认追加输入是否送达 ' + String(error)
          const reason = limit ? rateLimitReason(limit, detail) : detail
          ctx.needsReconcile(row.id, reason, handle.assignmentId, handle.generation)
          errors.push({ ticketId: row.id, message: limit ? reason : String(error) })
        }
        return
      }
      const after = ctx.requireTicket(row.id)
      if (after.status !== 'running' || after.activeAssignmentId !== handle.assignmentId ||
          after.activeGeneration !== handle.generation) return
      if (ack.attemptId !== batch[0]!.attemptId) {
        ctx.needsReconcile(row.id, '追加输入的回执编号不匹配', handle.assignmentId, handle.generation)
        return
      }
      if (ack.accepted) {
        ctx.deferredInputUntilMs.delete(deferKey)
        const existing = ctx.getStoredInputDeliveries(row.id)
        const at = ctx.now()
        ctx.saveStoredInputDeliveries(
          row.id,
          existing.map(d => (
            batchIds.has(d.inputId)
              ? { ...d, state: 'host_accepted' as const, hostTurnId: ack.hostTurnId ?? d.hostTurnId ?? null, inFlightAttemptId: null, updatedAt: at }
              : d
          )),
        )
        const updated = ctx.markInputsDelivered(
          row.id,
          handle.assignmentId,
          handle.generation,
          batch.map(item => item.id),
          ack.hostTurnId,
        )
        if (updated) delivered.push(row.id)
      } else {
        if (ack.unavailable !== true) ctx.deferredInputUntilMs.set(deferKey, Date.now() + 15_000)
        const existing = ctx.getStoredInputDeliveries(row.id)
        const at = ctx.now()
        ctx.saveStoredInputDeliveries(
          row.id,
          existing.map(d => (
            batchIds.has(d.inputId)
              ? {
                  ...d,
                  state: 'queued' as const,
                  attempts: ack.unavailable === true ? d.attempts : Math.max(0, d.attempts - 1),
                  inFlightAttemptId: null,
                  updatedAt: at,
                }
              : d
          )),
        )
        if (ack.unavailable === true) {
          const fresh = ctx.requireTicket(row.id)
          if (fresh.activeAssignmentId !== handle.assignmentId || fresh.activeGeneration !== handle.generation
            || fresh.status !== 'running') return
          const reason = ack.reason?.trim() || '宿主无法向当前 Assignment 追加输入'
          if (fresh.accessMode === 'live_read' || adapter.capabilities?.canStopHard === true) {
            ctx.store.updateTicketIndex({
              ...fresh, status: 'pause_requested', stopTarget: 'queued', waitReason: reason, updatedAt: ctx.now(),
            })
          } else {
            ctx.needsReconcile(row.id, reason, handle.assignmentId, handle.generation)
          }
        } else if (!adapter.capabilities?.canSteerInFlight || adapter.probeQuiescenceOnce) {
          const q = await (!adapter.capabilities?.canSteerInFlight
            ? (adapter.probeQuiescenceOnce?.(handle) ?? adapter.confirmQuiescence(handle))
            : adapter.probeQuiescenceOnce!(handle))
          const current = ctx.requireTicket(row.id)
          if (current.activeAssignmentId !== handle.assignmentId || current.activeGeneration !== handle.generation
            || current.status !== 'running') return
          if (q.unknown) {
            ctx.needsReconcile(row.id, q.reason ?? '追加时原执行状态未知', handle.assignmentId, handle.generation)
          } else if (q.quiescent) {
            ctx.confirmInterrupted(row.id, handle.assignmentId, handle.generation, '原执行已退出，携带未确认输入重新调度')
            stopped.push(row.id)
          } else {
            ctx.store.updateTicketIndex({ ...current, waitReason: ack.reason?.trim() || '追加输入等待执行端确认' })
          }
        } else {
          const fresh = ctx.requireTicket(row.id)
          if (fresh.status === 'running' && fresh.activeAssignmentId === handle.assignmentId) {
            ctx.store.updateTicketIndex({ ...fresh, waitReason: ack.reason?.trim() || '追加输入等待执行端确认' })
          }
        }
      }
    })().finally(() => ctx.delivering.delete(handle.assignmentId))

    ctx.delivering.set(handle.assignmentId, run)
    return run
  }))

  return { launched: [], delivered, stopped, errors }
}

export async function dispatchTick(
  ctx: DispatchContext,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
): Promise<DispatchSummary> {
  const launches = await dispatchLaunches(ctx, adapters)
  const deliveries = await dispatchDeliveries(ctx, adapters)
  const controls = await dispatchStops(ctx, adapters)
  for (const parentId of listReadyWaitingParents(ctx)) {
    await ctx.resumeVerification(parentId, adapters).catch(() => {})
  }
  return {
    launched: launches.launched,
    delivered: deliveries.delivered,
    stopped: [...deliveries.stopped, ...controls.stopped],
    errors: [...launches.errors, ...deliveries.errors, ...controls.errors],
  }
}

export async function dispatchStops(
  ctx: DispatchContext,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
): Promise<DispatchSummary> {
  const stopped: string[] = []
  const errors: { ticketId:string; message:string }[] = []
  const requests = ctx.store.listTicketIndices().filter(
    row => !ctx.isMigrationFrozen(row.id)
      && (STOP_REQUESTED_STATUSES.has(row.status) || (row.status === 'needs_reconcile' && row.stopTarget === 'cancelled')),
  )
  await Promise.all(requests.map(async row => {
    const handle = ctx.activeHandle(row)
    if (!handle || handle.generation !== row.activeGeneration) return
    const id = handle.assignmentId
    const previous = ctx.stopping.get(id)
    if (previous) return previous
    const stopSnapshot: ReconcileSnapshot = {
      ticketId: row.id,
      surface: row.surface,
      clientSessionId: row.clientSessionId,
      workspaceDir: row.workspaceDir,
      foregroundRevision: ctx.store.foregroundRevision(row.id),
      activeAssignmentId: id,
      activeGeneration: handle.generation,
      stopTarget: row.stopTarget,
      requirementsVersion: row.requirementsVersion,
    }
    const stop = async () => {
      const adapter = adapters[handle.adapter]
      if (!adapter) throw new Error('停止时无法连接执行端')
      if (!ctx.store.getDoc('stop_requested', id)) {
        await adapter.requestStop(handle, row.waitReason ?? (row.stopTarget === 'cancelled' ? 'cancel' : row.status))
        ctx.store.saveDoc('stop_requested', id, true)
      }
      if (row.status === 'needs_reconcile') return
      const nonHardStop = adapter.capabilities?.canStopHard === false
      const q = nonHardStop && adapter.probeQuiescenceOnce
        ? await adapter.probeQuiescenceOnce(handle) : await adapter.confirmQuiescence(handle)
      if (q.unknown) throw new Error(q.reason ?? '停止结果未知')
      if (!q.quiescent && nonHardStop) return
      if (!q.quiescent) throw new Error(q.reason ?? '仍有残留子进程')
      const current = ctx.requireTicket(row.id)
      if (current.activeAssignmentId !== id || current.activeGeneration !== handle.generation ||
          !STOP_REQUESTED_STATUSES.has(current.status)) return
      ctx.confirmStopped(row.id, id, handle.generation)
      stopped.push(row.id)
    }
    const pending = stop().catch(error => {
      const message = '停止确认未静默 ' + String(error)
      const latest = ctx.requireTicket(row.id)
      if (STOP_REQUESTED_STATUSES.has(latest.status)) {
        ctx.needsReconcile(row.id, message, id, handle.generation)
        errors.push({ticketId:row.id, message})
      } else if (latest.status === 'needs_reconcile') {
        persistReconcileProbeReason(ctx.reconcileCtx(), stopSnapshot, message)
        errors.push({ticketId:row.id, message})
      }
    }).finally(()=>ctx.stopping.delete(id))
    ctx.stopping.set(id, pending)
    return pending
  }))
  return {launched:[], delivered:[], stopped, errors}
}
