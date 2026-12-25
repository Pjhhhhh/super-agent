import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import {
  EXECUTION_POOL_KEYS,
  POOL_KEYS,
  resolveEffectiveExecutionPool,
  type AdapterKind,
  type HostWorkerAdapter,
  type LaunchContext,
  type PoolKey,
  type TicketSummaryView,
  type TicketView,
  type WorkerAsyncEvent,
} from './contracts.ts'
import type { DispatchSummary, Domain, ReportInput } from './domain.ts'
import type { SuperAgentPaths } from './paths.ts'
import { AgyCliAdapter, type AgyCliAsyncError } from './adapters/agy-cli.ts'
import {
  CodexAppServerAdapter,
  type CodexApprovalBridgeDecision,
  type CodexApprovalBridgeRequest,
} from './adapters/codex-app-server.ts'

export interface WorkerTokenRecord {
  readonly tokenHash: string
  readonly tokenPath: string
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
}

export interface AssignmentSupervisorOptions {
  readonly domain: Domain
  readonly paths: SuperAgentPaths
  readonly adapters: Partial<Record<AdapterKind, HostWorkerAdapter>>
  readonly onDrainOutbox: () => void
  readonly onNotifyChange: (type: string, data: unknown) => void
  readonly onNotifyTerminalDesktop: (view: TicketView) => void
  readonly onNotifyAttentionDesktop: (
    record: { readonly id: string; readonly ticketId: string; readonly kind: string; readonly prompt: string },
    ticket?: TicketSummaryView,
  ) => void
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export class AssignmentSupervisor {
  readonly nativeRequests = new Map<string, (decision: CodexApprovalBridgeDecision) => void>()

  private readonly domain: Domain
  private readonly paths: SuperAgentPaths
  private readonly adapters: Partial<Record<AdapterKind, HostWorkerAdapter>>
  private readonly onDrainOutbox: () => void
  private readonly onNotifyChange: (type: string, data: unknown) => void
  private readonly onNotifyTerminalDesktop: (view: TicketView) => void
  private readonly onNotifyAttentionDesktop: AssignmentSupervisorOptions['onNotifyAttentionDesktop']

  private readonly workerTokens = new Map<string, WorkerTokenRecord>()
  private readonly assignmentTokenIndex = new Map<string, string>()
  private readonly attentionQueues = new Map<string, Promise<void>>()
  private readonly poolActiveDispatch = new Map<HostWorkerAdapter | PoolKey, Promise<DispatchSummary>>()
  private readonly poolQueuedDispatch = new Map<HostWorkerAdapter | PoolKey, Promise<DispatchSummary>>()
  private readonly deliveryDispatches = new Set<Promise<DispatchSummary>>()
  private readonly controlDispatches = new Set<Promise<DispatchSummary>>()
  private readonly pendingVerifications = new Map<string, Promise<TicketView | undefined>>()
  private stopped = false

  constructor(options: AssignmentSupervisorOptions) {
    this.domain = options.domain
    this.paths = options.paths
    this.adapters = { ...options.adapters }
    this.onDrainOutbox = options.onDrainOutbox
    this.onNotifyChange = options.onNotifyChange
    this.onNotifyTerminalDesktop = options.onNotifyTerminalDesktop
    this.onNotifyAttentionDesktop = options.onNotifyAttentionDesktop
    for (const adapter of Object.values(this.adapters)) {
      if (adapter) this.bindAdapterCallbacks(adapter)
    }
  }

  getAdapters(): Partial<Record<AdapterKind, HostWorkerAdapter>> {
    return this.adapters
  }

  markRunning(): void {
    this.stopped = false
  }

  registerAdapter(kind: AdapterKind, adapter: HostWorkerAdapter): void {
    this.bindAdapterCallbacks(adapter)
    this.adapters[kind] = adapter
  }

  bindAdapterCallbacks(adapter: HostWorkerAdapter): void {
    if (adapter instanceof CodexAppServerAdapter && !adapter.hasExplicitAttentionBridge()) {
      adapter.setAttentionBridge(request => this.requestNativeAttention(request))
    }
    if (adapter instanceof AgyCliAdapter && !adapter.hasExplicitAttentionBridge()) {
      adapter.setAttentionBridge(request => {
        const handle = this.domain.store.getWorkerHandle(request.assignmentId)
        return this.requestNativeAttention({
          method: 'item/commandExecution/requestApproval',
          requestId: `agy-${request.assignmentId}-${request.generation}-${Date.now()}`,
          ticketId: request.ticketId,
          assignmentId: request.assignmentId,
          generation: request.generation,
          threadId: handle?.hostSessionId ?? '',
          turnId: handle?.hostTurnId ?? '',
          itemId: '',
          rawParams: {},
          kind: request.kind,
          prompt: request.prompt,
          options: request.options ?? [],
        })
      })
    }
    if (adapter instanceof AgyCliAdapter && !adapter.hasExplicitAsyncErrorCallback()) {
      adapter.setAsyncErrorCallback(info => {
        void this.handleAdapterAsyncError(adapter, info)
      })
    }
    if (typeof adapter.setAsyncEventCallback === 'function') {
      adapter.setAsyncEventCallback(event => {
        void this.handleWorkerAsyncEvent(adapter, event).catch(error => {
          if (!this.stopped) this.onNotifyChange('ticket.controlled', { error: String(error) })
        })
      })
    }
    if (
      (adapter instanceof AgyCliAdapter || adapter instanceof CodexAppServerAdapter)
      && !adapter.hasExplicitTokenUsageCallback()
    ) {
      adapter.setTokenUsageCallback((assignmentId, generation, usage) => {
        if (this.stopped) return
        try {
          const updated = this.domain.recordTokenUsage(assignmentId, generation, usage)
          if (updated && !this.stopped) {
            this.onNotifyChange('worker.usage', updated)
            this.onDrainOutbox()
            if (updated.status === 'pause_requested') {
              void this.scheduleControls().catch(() => {})
            }
          }
        } catch (error) {
          if (!this.stopped) throw error
        }
      })
    }
  }

  hasPendingNativeRequest(attentionId: string): boolean {
    return this.nativeRequests.has(attentionId)
  }

  resolveNativeRequest(attentionId: string, decision: CodexApprovalBridgeDecision): boolean {
    const respond = this.nativeRequests.get(attentionId)
    if (!respond) return false
    respond(decision)
    return true
  }

  cancelPendingNativeRequestsForTicket(ticketId: string, knownIds?: readonly string[]): void {
    const ids = knownIds
      ?? this.domain.store.listAttentions(ticketId).filter(a => a.status === 'pending').map(a => a.id)
    for (const id of ids) {
      const resolver = this.nativeRequests.get(id)
      if (resolver) {
        resolver({ allow: false })
      }
    }
  }

  requestNativeAttention(request: CodexApprovalBridgeRequest): Promise<CodexApprovalBridgeDecision> {
    const { ticketId, signal } = request
    const prior = this.attentionQueues.get(ticketId)
    let releaseQueue!: () => void
    const current = new Promise<void>(resolve => { releaseQueue = resolve })
    const chained = (prior ?? Promise.resolve()).then(() => current)
    this.attentionQueues.set(ticketId, chained)
    const run = async (): Promise<CodexApprovalBridgeDecision> => {
      if (prior) {
        await new Promise<void>(resolve => {
          const onAbort = () => resolve()
          signal?.addEventListener('abort', onAbort, { once: true })
          prior.then(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      }
      try {
        return await this.requestNativeAttentionSerial(request)
      } finally {
        releaseQueue()
        if (this.attentionQueues.get(ticketId) === chained) {
          this.attentionQueues.delete(ticketId)
        }
      }
    }
    return run()
  }

  private requestNativeAttentionSerial(request: CodexApprovalBridgeRequest): Promise<CodexApprovalBridgeDecision> {
    const { ticketId, assignmentId, generation, threadId, turnId, kind, prompt, options, signal } = request
    const handle = this.domain.store.getWorkerHandle(assignmentId)
    if (
      this.stopped || signal?.aborted || !handle || handle.ticketId !== ticketId
      || handle.hostSessionId !== threadId || handle.generation !== generation
      || (handle.hostTurnId && turnId && handle.hostTurnId !== turnId)
      || this.domain.store.getPendingAttentionForTicket(ticketId)
    ) {
      return Promise.resolve({ allow: false })
    }
    const record = this.domain.store.atomic(() => {
      const item = this.domain.raiseAttention({ id: ticketId, assignmentId, generation, kind, prompt, options })
      this.domain.store.saveDoc('native_request', item.id, { threadId, turnId, requestId: request.requestId })
      return item
    })
    const response = new Promise<CodexApprovalBridgeDecision>(resolve => {
      const expire = () => {
        if (!this.nativeRequests.has(record.id)) return
        this.nativeRequests.delete(record.id)
        this.domain.expireAttention(record.id)
        resolve({ allow: false })
        if (!this.stopped) this.onNotifyChange('attention.resolved', { ticket: this.domain.get(ticketId) })
      }
      signal?.addEventListener('abort', expire, { once: true })
      this.nativeRequests.set(record.id, decision => {
        signal?.removeEventListener('abort', expire)
        this.nativeRequests.delete(record.id)
        resolve(decision)
      })
    })
    this.onDrainOutbox()
    const attentionTicket = this.domain.get(ticketId)
    this.onNotifyChange('worker.attention', { ...record, ticket: attentionTicket })
    this.onNotifyAttentionDesktop(record, attentionTicket)
    return response
  }

  private matchesAsyncIdentity(
    adapter: HostWorkerAdapter,
    info: { ticketId: string; assignmentId: string; generation: number },
    opts?: { readonly allowWaiting?: boolean },
  ): boolean {
    const row = this.domain.store.getTicketIndex(info.ticketId)
    const handle = this.domain.store.getWorkerHandle(info.assignmentId)
    const statusOk = row?.status === 'running' || (opts?.allowWaiting === true && row?.status === 'waiting')
    return !!row
      && statusOk
      && row.activeAssignmentId === info.assignmentId
      && row.activeGeneration === info.generation
      && !!handle
      && handle.generation === info.generation
      && handle.ticketId === info.ticketId
      && handle.adapter === adapter.adapter
  }

  private async handleWorkerAsyncEvent(adapter: HostWorkerAdapter, event: WorkerAsyncEvent): Promise<void> {
    const allowWaiting = event.kind !== 'idle'
    if (this.stopped || !this.matchesAsyncIdentity(adapter, event, { allowWaiting })) return
    if (event.kind === 'idle') {
      const dispatch = await this.domain.dispatchDeliveries(this.adapters)
      if (!this.stopped) {
        this.onDrainOutbox()
        if (dispatch.delivered.length || dispatch.stopped.length || dispatch.errors.length) {
          this.onNotifyChange('dispatch.tick', dispatch)
        }
      }
      if (dispatch.delivered.includes(event.ticketId) || !this.matchesAsyncIdentity(adapter, event)) {
        void this.scheduleDispatch()
        return
      }
      await this.checkPendingResults()
      if (!this.matchesAsyncIdentity(adapter, event)) {
        return
      }
      const idleHandle = this.domain.store.getWorkerHandle(event.assignmentId)
      if (!idleHandle || typeof adapter.tryRecoverPrematureIdle !== 'function') {
        return
      }
      const recovery = adapter.tryRecoverPrematureIdle(idleHandle)
      if (recovery.recovered) {
        return
      }
      await adapter.requestStop(idleHandle, 'premature_idle_unreported').catch(() => {})
      const idleQuiescence = await adapter.confirmQuiescence(idleHandle)
        .catch(error => ({ quiescent: false, unknown: true, reason: String(error) }))
      if (this.stopped || !this.matchesAsyncIdentity(adapter, event)) return
      const observedIdleFailure: WorkerAsyncEvent = idleQuiescence.quiescent
        ? {
            ticketId: event.ticketId,
            assignmentId: event.assignmentId,
            generation: event.generation,
            kind: 'error',
            message: recovery.reason,
            ...(event.stopReason ? { stopReason: event.stopReason } : {}),
          }
        : {
            ticketId: event.ticketId,
            assignmentId: event.assignmentId,
            generation: event.generation,
            kind: 'timeout',
            message: recovery.reason + '；无法确认整个执行进程组已静默：' + (idleQuiescence.reason ?? '状态未知'),
            ...(event.stopReason ? { stopReason: event.stopReason } : {}),
          }
      const idleUpdated = this.domain.observeWorkerEvent(observedIdleFailure)
      if (idleUpdated) {
        this.onDrainOutbox()
        this.onNotifyChange('ticket.controlled', { ticket: idleUpdated })
        this.onNotifyTerminalDesktop(idleUpdated)
      }
      return
    }
    if (event.kind === 'rate_limit') {
      await this.finishObservedRateLimit(adapter, event)
      return
    }
    const handle = this.domain.store.getWorkerHandle(event.assignmentId)
    if (!handle) return
    if (event.kind !== 'exit') {
      await adapter.requestStop(handle, 'worker_async_' + event.kind).catch(() => {})
    }
    const quiescence = await (adapter.probeQuiescenceOnce?.(handle) ?? adapter.confirmQuiescence(handle))
      .catch(error => ({ quiescent: false, unknown: true, reason: String(error) }))
    if (this.stopped) return
    const observed = quiescence.quiescent
      ? event
      : {
          ...event,
          kind: 'timeout' as const,
          message: event.message + '；无法确认整个执行进程组已静默：' + (quiescence.reason ?? '状态未知'),
        }
    const prePendingAttIds = this.domain.store.listAttentions(event.ticketId)
      .filter(a => a.status === 'pending')
      .map(a => a.id)
    const updated = this.domain.observeWorkerEvent(observed)
    if (updated) {
      this.cancelPendingNativeRequestsForTicket(event.ticketId, prePendingAttIds)
      this.onDrainOutbox()
      this.onNotifyChange('ticket.controlled', { ticket: updated })
      this.onNotifyTerminalDesktop(updated)
    }
  }

  private async finishObservedRateLimit(
    adapter: HostWorkerAdapter,
    info: {
      ticketId: string
      assignmentId: string
      generation: number
      message: string
      retryAfterMs?: number | null
      model?: string | null
      account?: string | null
    },
  ): Promise<void> {
    if (!this.matchesAsyncIdentity(adapter, info)) return
    const handle = this.domain.store.getWorkerHandle(info.assignmentId)
    if (!handle) return
    const limit = this.domain.recordRateLimit(info.ticketId, info.assignmentId, info.generation, {
      retryAfterMs: info.retryAfterMs,
      model: info.model,
      account: info.account,
      message: info.message,
    })
    if (!limit) return
    await adapter.requestStop(handle, 'rate_limited_429').catch(() => {})
    const q = await adapter.confirmQuiescence(handle).catch(error => ({
      quiescent: false, unknown: true, reason: String(error),
    }))
    if (this.stopped) return
    this.domain.finishRateLimit(limit, q, info.message)
    const afterRateLimit = this.domain.get(info.ticketId)
    this.onDrainOutbox()
    this.onNotifyChange('ticket.controlled', { ticket: afterRateLimit })
    if (afterRateLimit) this.onNotifyTerminalDesktop(afterRateLimit)
  }

  private async handleAdapterAsyncError(adapter: HostWorkerAdapter, info: AgyCliAsyncError): Promise<void> {
    if (this.stopped) return
    if (info.isRateLimit429 === true) {
      await this.finishObservedRateLimit(adapter, info)
      return
    }
    if (!this.matchesAsyncIdentity(adapter, info)) return
    const updated = this.domain.observeWorkerEvent({
      ticketId: info.ticketId,
      assignmentId: info.assignmentId,
      generation: info.generation,
      kind: 'error',
      message: info.message,
    })
    if (updated) {
      this.onDrainOutbox()
      this.onNotifyChange('ticket.controlled', { ticket: updated })
      this.onNotifyTerminalDesktop(updated)
    }
  }

  private assignmentKey(assignmentId: string, generation: number): string {
    return `${assignmentId}:${generation}`
  }

  restoreActiveWorkerTokens(): void {
    const keepFiles = new Set<string>()
    const activeStatuses = new Set(['launching', 'running', 'waiting', 'verifying'])
    for (const row of this.domain.store.listTicketIndices()) {
      if (!activeStatuses.has(row.status) || !row.activeAssignmentId || row.activeGeneration <= 0) {
        continue
      }
      const expectedPath = this.domain.workerTokenPathFor(row.id, row.activeAssignmentId, row.activeGeneration)
      if (!existsSync(expectedPath)) continue
      const rawToken = readFileSync(expectedPath, 'utf8').trim()
      if (!rawToken) continue
      const tokenHash = sha256Hex(rawToken)
      this.workerTokens.set(tokenHash, {
        tokenHash,
        tokenPath: expectedPath,
        ticketId: row.id,
        assignmentId: row.activeAssignmentId,
        generation: row.activeGeneration,
      })
      this.assignmentTokenIndex.set(this.assignmentKey(row.activeAssignmentId, row.activeGeneration), tokenHash)
      keepFiles.add(basename(expectedPath))
    }
    for (const entry of readdirSync(this.paths.workerTokenDir)) {
      if (!entry.endsWith('.token') || keepFiles.has(entry)) continue
      try { unlinkSync(join(this.paths.workerTokenDir, entry)) } catch {}
    }
  }

  issueWorkerToken(ctx: LaunchContext): void {
    this.revokeWorkerToken(ctx.assignmentId, ctx.generation)
    const rawToken = randomBytes(24).toString('hex')
    const tokenHash = sha256Hex(rawToken)
    mkdirSync(dirname(ctx.workerTokenPath), { recursive: true, mode: 0o700 })
    writeFileSync(ctx.workerTokenPath, `${rawToken}\n`, { mode: 0o600 })
    chmodSync(ctx.workerTokenPath, 0o600)
    const record: WorkerTokenRecord = {
      tokenHash,
      tokenPath: ctx.workerTokenPath,
      ticketId: ctx.ticketId,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
    }
    this.workerTokens.set(tokenHash, record)
    this.assignmentTokenIndex.set(this.assignmentKey(ctx.assignmentId, ctx.generation), tokenHash)
  }

  revokeWorkerToken(assignmentId: string, generation: number): void {
    const keyStr = this.assignmentKey(assignmentId, generation)
    const tokenHash = this.assignmentTokenIndex.get(keyStr)
    const record = tokenHash ? this.workerTokens.get(tokenHash) : undefined
    if (tokenHash) {
      this.workerTokens.delete(tokenHash)
      this.assignmentTokenIndex.delete(keyStr)
    }
    if (record) {
      try { unlinkSync(record.tokenPath) } catch {}
    }
    const suffix = `-${assignmentId}-g${generation}.token`
    if (existsSync(this.paths.workerTokenDir)) {
      for (const entry of readdirSync(this.paths.workerTokenDir)) {
        if (!entry.endsWith(suffix)) continue
        const ticketPart = entry.slice(0, entry.length - suffix.length)
        if (!/^T-\d+$/.test(ticketPart)) continue
        try { unlinkSync(join(this.paths.workerTokenDir, entry)) } catch {}
      }
    }
    const safeId = assignmentId.replace(/[^A-Za-z0-9._-]/g, '_')
    try { unlinkSync(join(this.paths.homeDir, 'seatbelt', `${safeId}-g${generation}.sb`)) } catch {}
    try { rmdirSync(join(this.paths.homeDir, 'tmp', `${safeId}-g${generation}`)) } catch {}
  }

  resolveActiveWorkerToken(rawToken: string | null): WorkerTokenRecord | null {
    if (!rawToken) return null
    const tokenHash = sha256Hex(rawToken)
    const record = this.workerTokens.get(tokenHash)
    if (!record) return null
    const ticket = this.domain.store.getTicketIndex(record.ticketId)
    const active = ticket !== undefined
      && ticket.activeAssignmentId === record.assignmentId
      && ticket.activeGeneration === record.generation
      && ['launching', 'running', 'waiting', 'verifying'].includes(ticket.status)
    if (!active) {
      this.revokeWorkerToken(record.assignmentId, record.generation)
      return null
    }
    return record
  }

  private dispatchLaneKey(poolKey: PoolKey): HostWorkerAdapter | PoolKey {
    const adapterKind = this.domain.getSettings().pools[poolKey].adapter
    return this.adapters[adapterKind] ?? this.adapters.memory ?? poolKey
  }

  private async executePoolDispatch(poolKey?: PoolKey): Promise<DispatchSummary> {
    const summary = await this.domain.dispatchLaunches(this.adapters, poolKey)
    if (!this.stopped) {
      if (summary.launched.length && this.domain.runnable().some(ticket => !poolKey || ticket.poolKey === poolKey)) {
        if (poolKey) void this.schedulePoolDispatch(poolKey)
      }
      if (this.domain.store.listTicketIndices().some(t => t.status === 'pause_requested' || t.status === 'cancel_requested')) {
        void this.scheduleControls()
      }
      this.onDrainOutbox()
      if (summary.launched.length || summary.errors.length) {
        this.onNotifyChange('dispatch.tick', summary)
      }
    }
    return summary
  }

  private runPoolDispatch(poolKey: PoolKey): Promise<DispatchSummary> {
    const laneKey = this.dispatchLaneKey(poolKey)
    const active = this.poolActiveDispatch.get(laneKey)
    const sharedLane = typeof laneKey !== 'string'
      && POOL_KEYS.filter(p => this.dispatchLaneKey(p) === laneKey).length > 1
    const scopedPool = sharedLane ? undefined : poolKey
    if (!active) {
      const next = this.executePoolDispatch(scopedPool).finally(() => {
        if (this.poolActiveDispatch.get(laneKey) === next) this.poolActiveDispatch.delete(laneKey)
      })
      this.poolActiveDispatch.set(laneKey, next)
      return next
    }
    const queued = this.poolQueuedDispatch.get(laneKey)
    if (queued) return queued
    const nextQueued = active
      .catch(() => {})
      .then(() => {
        if (this.poolQueuedDispatch.get(laneKey) === nextQueued) this.poolQueuedDispatch.delete(laneKey)
        return this.runPoolDispatch(poolKey)
      })
    this.poolQueuedDispatch.set(laneKey, nextQueued)
    return nextQueued
  }

  private schedulePoolDispatch(poolKey: PoolKey): Promise<DispatchSummary | { scheduled: true }> {
    const dispatched = this.runPoolDispatch(poolKey).catch(error => {
      if (!this.stopped) this.onNotifyChange('dispatch.tick', { errors: [String(error)] })
      return { scheduled: true as const }
    })
    return Promise.race([dispatched, new Promise<{ scheduled: true }>(done => setImmediate(() => done({ scheduled: true })))])
  }

  async scheduleDeliveries(): Promise<DispatchSummary | { scheduled: true }> {
    const dispatched = this.domain.dispatchDeliveries(this.adapters).then(summary => {
      if (!this.stopped) {
        this.onDrainOutbox()
        if (summary.delivered.length || summary.stopped.length || summary.errors.length) {
          this.onNotifyChange('dispatch.tick', summary)
        }
        if (this.domain.store.listTicketIndices().some(t => t.status === 'pause_requested' || t.status === 'cancel_requested')) {
          void this.scheduleControls()
        }
        if (summary.stopped.some(id => this.domain.get(id)?.status === 'queued')) {
          void this.scheduleDispatch()
        }
      }
      return summary
    }).finally(() => this.deliveryDispatches.delete(dispatched))
    this.deliveryDispatches.add(dispatched)
    return Promise.race([dispatched, new Promise<{ scheduled: true }>(done => setImmediate(() => done({ scheduled: true })))])
  }

  async scheduleControls(): Promise<DispatchSummary | { scheduled: true }> {
    const dispatched = this.domain.dispatchStops(this.adapters).then(summary => {
      if (!this.stopped) {
        if (summary.stopped.length || summary.errors.length) this.onNotifyChange('dispatch.tick', summary)
        if (summary.stopped.some(id => this.domain.get(id)?.status === 'queued')) {
          void this.scheduleDispatch()
        }
      }
      return summary
    }).finally(() => this.controlDispatches.delete(dispatched))
    this.controlDispatches.add(dispatched)
    return Promise.race([dispatched, new Promise<{ scheduled: true }>(done => setImmediate(() => done({ scheduled: true })))])
  }

  async scheduleDispatch(): Promise<{ readonly scheduled: true }> {
    this.domain.evaluateDue()
    const runs: Array<Promise<unknown>> = []
    const queuedPools = new Set(
      this.domain.store.listTicketIndices({ status: 'queued' }).map(row => resolveEffectiveExecutionPool(row.poolKey)),
    )
    for (const pool of EXECUTION_POOL_KEYS) {
      if (queuedPools.has(pool)) {
        runs.push(this.runPoolDispatch(pool).catch(error => {
          if (!this.stopped) this.onNotifyChange('dispatch.tick', { errors: [String(error)] })
          return { launched: [], delivered: [], stopped: [], errors: [] }
        }))
      }
    }
    if (this.domain.store.listEffects('delivery').length) {
      runs.push(this.scheduleDeliveries())
    }
    if (this.domain.store.listTicketIndices().some(t =>
      t.status === 'pause_requested' || t.status === 'cancel_requested' || (t.status === 'needs_reconcile' && t.stopTarget === 'cancelled'))) {
      runs.push(this.scheduleControls())
    }
    for (const runPromise of this.collectReadyParentVerifications()) {
      runs.push(runPromise)
    }
    if (!runs.length) return { scheduled: true as const }
    return Promise.race([
      Promise.allSettled(runs).then(() => ({ scheduled: true as const })),
      new Promise<{ scheduled: true }>(done => setImmediate(() => done({ scheduled: true }))),
    ])
  }

  private collectReadyParentVerifications(): Array<Promise<TicketView | undefined>> {
    const verifications: Array<Promise<TicketView | undefined>> = []
    for (const parentId of this.domain.listReadyWaitingParents()) {
      const parentRow = this.domain.store.getTicketIndex(parentId)
      const parentHandle = parentRow ? this.domain.store.getWorkerHandle(parentRow.activeAssignmentId) : undefined
      if (!parentRow || parentRow.status !== 'verifying' || !parentHandle || parentHandle.generation !== parentRow.activeGeneration) {
        continue
      }
      verifications.push(this.verifyResult(
        parentRow.id,
        parentHandle.assignmentId,
        parentHandle.generation,
        'verifying',
        () => this.domain.resumeVerification(parentRow.id, this.adapters),
      ))
    }
    return verifications
  }

  async runDispatchTick(): Promise<DispatchSummary> {
    this.domain.evaluateDue()
    const seenLanes = new Set<HostWorkerAdapter | PoolKey>()
    const launchRuns: Array<Promise<DispatchSummary>> = []
    for (const pool of EXECUTION_POOL_KEYS) {
      const laneKey = this.dispatchLaneKey(pool)
      if (seenLanes.has(laneKey)) continue
      seenLanes.add(laneKey)
      launchRuns.push(this.runPoolDispatch(pool))
    }
    const [poolResults, deliveries] = await Promise.all([
      Promise.all(launchRuns),
      this.domain.dispatchDeliveries(this.adapters),
    ])
    const controls = await this.domain.dispatchStops(this.adapters)
    await Promise.all(this.collectReadyParentVerifications())
    const summary: DispatchSummary = {
      launched: poolResults.flatMap(r => r.launched),
      delivered: deliveries.delivered,
      stopped: [...deliveries.stopped, ...controls.stopped],
      errors: [...poolResults.flatMap(r => r.errors), ...deliveries.errors, ...controls.errors],
    }
    if (!this.stopped) {
      this.onDrainOutbox()
      if (summary.delivered.length || summary.stopped.length || summary.errors.length) {
        this.onNotifyChange('dispatch.tick', summary)
      }
    }
    return summary
  }

  private verificationPhaseKey(phase: 'running' | 'verifying', assignmentId: string, generation: number): string {
    return `${phase}:${this.assignmentKey(assignmentId, generation)}`
  }

  private verifyResult(
    id: string,
    assignmentId: string,
    generation: number,
    status: 'running' | 'verifying',
    work: () => Promise<TicketView | undefined>,
  ): Promise<TicketView | undefined> {
    const key = this.verificationPhaseKey(status, assignmentId, generation)
    const active = this.pendingVerifications.get(key)
    if (active) return active
    const pending = Promise.resolve().then(work).catch(error => {
      const current = this.domain.get(id)
      if (current?.assignmentId !== assignmentId || current.generation !== generation ||
          current.status !== status) return undefined
      return this.domain.needsReconcile(id, '执行轮验收异常 ' + String(error), assignmentId, generation)
    }).then(view => {
      if (!this.stopped && view) {
        this.onDrainOutbox()
        this.onNotifyChange('worker.report', view)
        this.onNotifyTerminalDesktop(view)
        if (view.status !== 'verifying' || this.domain.listReadyWaitingParents().length > 0 || this.domain.hasPendingReconcileWork()) {
          void this.scheduleDispatch()
        }
      }
      return view
    }).finally(() => this.pendingVerifications.delete(key))
    this.pendingVerifications.set(key, pending)
    return pending
  }

  async submitWorkerReport(
    tokenRecord: WorkerTokenRecord,
    reportInput: ReportInput,
  ): Promise<{ readonly view: TicketView; readonly asyncVerifying: boolean }> {
    const prepared = this.domain.prepareVerification(tokenRecord.ticketId, reportInput)
    let view = prepared.view
    if (prepared.proceed && prepared.handle) {
      const verifying = this.verifyResult(
        tokenRecord.ticketId,
        tokenRecord.assignmentId,
        tokenRecord.generation,
        'verifying',
        () => this.domain.finishVerification(prepared, reportInput, this.adapters),
      )
      if (prepared.handle.adapter === 'codex-app-server') {
        return { view, asyncVerifying: true }
      }
      view = await verifying ?? view
    }
    return { view, asyncVerifying: false }
  }

  async checkPendingResults(): Promise<void> {
    const checks: Promise<unknown>[] = []
    for (const row of this.domain.store.listTicketIndices()) {
      if (row.status !== 'running' && row.status !== 'verifying') continue
      const handle = this.domain.store.getWorkerHandle(row.activeAssignmentId)
      if (!handle || this.stopped || handle.generation !== row.activeGeneration) continue
      const { assignmentId, generation } = handle
      if (this.pendingVerifications.has(this.verificationPhaseKey(row.status, assignmentId, generation))) continue
      const adapter = this.adapters[handle.adapter]
      if (row.status === 'running' && (!adapter?.capabilities?.canCollectMissedResult || !adapter.collectMissedResult)) continue
      checks.push(this.verifyResult(row.id, assignmentId, generation, row.status, async () => {
        const candidate = row.status === 'running' && adapter?.collectMissedResult
          ? await adapter.collectMissedResult(handle, {
              ticketId: row.id,
              accessMode: row.accessMode,
              gitDeliveryMode: row.gitDeliveryMode,
              workspaceDir: row.workspaceDir,
            })
          : null
        const report = candidate
          ? {
              assignmentId: candidate.assignmentId,
              generation: candidate.generation,
              requirementsVersion: candidate.requirementsVersion,
              threadId: candidate.threadId,
              turnId: candidate.turnId ?? null,
              summary: candidate.summary,
              accepted: candidate.accepted,
              evidence: candidate.evidence,
            }
          : null
        if (!report && row.status === 'running') return
        if (!adapter) throw new Error('执行端缺失')
        if (adapter.probeQuiescenceOnce) {
          const observed = await adapter.probeQuiescenceOnce(handle)
          if (observed.unknown) throw new Error(observed.reason ?? '执行状态未知')
          if (!observed.quiescent) return
        } else if (report) return
        const current = this.domain.store.getTicketIndex(row.id)
        if (current?.status !== row.status || current.activeAssignmentId !== assignmentId ||
            current.activeGeneration !== generation || current.requirementsVersion !== row.requirementsVersion) return
        if (report) return this.domain.verifyMissedResult(row.id, report, this.adapters)
        return this.domain.resumeVerification(row.id, this.adapters)
      }))
    }
    if (checks.length) {
      await Promise.race([
        Promise.allSettled(checks),
        new Promise<void>(resolve => setTimeout(resolve, 50).unref()),
      ])
    }
  }

  async waitForPendingVerifications(): Promise<void> {
    while (this.pendingVerifications.size > 0) {
      await Promise.allSettled(this.pendingVerifications.values())
    }
  }

  beginStop(): void {
    this.stopped = true
    const entries = [...this.nativeRequests.entries()]
    this.nativeRequests.clear()
    for (const [id, finish] of entries) {
      finish({ allow: false })
      this.domain.expireAttention(id)
    }
  }

  async drainAndCloseAdapters(): Promise<void> {
    await this.waitForPendingVerifications()
    const drainTasks = [
      ...this.controlDispatches,
      ...this.deliveryDispatches,
      ...this.poolActiveDispatch.values(),
      ...this.poolQueuedDispatch.values(),
    ]
    if (drainTasks.length) {
      await Promise.race([
        Promise.allSettled(drainTasks),
        new Promise<void>(resolve => setTimeout(resolve, 2_000).unref()),
      ])
    }
    for (const adapter of Object.values(this.adapters)) {
      if (adapter instanceof AgyCliAdapter) adapter.close()
    }
    this.workerTokens.clear()
    this.assignmentTokenIndex.clear()
  }

  async stop(): Promise<void> {
    this.beginStop()
    await this.drainAndCloseAdapters()
  }
}
