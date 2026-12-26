/** @author Pjh */
import { randomUUID } from 'node:crypto'
import type { AssignmentSupervisor } from './assignment-supervisor.ts'
import {
  isNoWorkspace,
  type ChannelContext,
  type ControlAction,
  type ExecutionPoolKey,
  type PoolKey,
  type ReasoningEffort,
  type TakeoverBatchResult,
  type TakeoverScope,
  type TicketSummaryView,
  type TicketView,
} from './contracts.ts'
import { ReconcileError, type AmbiguousEventDoc, type DispatchSummary, type Domain } from './domain.ts'
import { isAttentionDeferredForChannel } from './event-attention-gate.ts'
import type { OutboxRelay } from './outbox-relay.ts'

export function parseTakeoverScope(rawScope: unknown): TakeoverScope | undefined {
  if (rawScope === undefined) return undefined
  if (rawScope === 'ticket' || rawScope === 'project' || rawScope === 'pool') return rawScope
  throw new Error(`接管范围 scope 无效：${String(rawScope)}`)
}

export function parseTakeoverTicketIds(rawTicketIds: unknown, rawId: unknown): string[] | undefined {
  let fromId: string | undefined
  if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
    const normalized = String(rawId).trim().toUpperCase()
    if (!/^T-\d+$/.test(normalized)) {
      throw new Error(`工单编号无效: ${String(rawId)}`)
    }
    fromId = normalized
  }
  if (rawTicketIds !== undefined) {
    if (!Array.isArray(rawTicketIds)) {
      throw new Error('ticketIds 必须为工单编号数组')
    }
    const normalized: string[] = []
    const seen = new Set<string>()
    for (const entry of rawTicketIds) {
      if (typeof entry !== 'string' || !/^T-\d+$/i.test(entry.trim())) {
        throw new Error(`工单编号无效: ${String(entry)}`)
      }
      const upper = entry.trim().toUpperCase()
      if (!seen.has(upper)) {
        seen.add(upper)
        normalized.push(upper)
      }
    }
    if (fromId !== undefined && (normalized.length !== 1 || normalized[0] !== fromId)) {
      throw new Error('接管参数冲突：id 与 ticketIds 不一致')
    }
    return normalized
  }
  return fromId !== undefined ? [fromId] : undefined
}

export interface ProjectAttentionOptions {
  readonly domain: Domain
  readonly ticketById: ReadonlyMap<string, TicketSummaryView>
  readonly revisions: ReadonlyMap<string, number>
  readonly normalizedWorkspace: string | undefined
  readonly sessionChannel: ChannelContext | undefined
  readonly all: boolean
}

export function projectAttentionForView(
  att: ReturnType<Domain['store']['listPendingAttentions']>[number],
  opts: ProjectAttentionOptions,
): Record<string, unknown> | null {
  if (!att.assignmentId.startsWith('ambiguous-event:')) {
    const ticket = opts.ticketById.get(att.ticketId)
    if (!ticket) return null
    return { ...att, ticketTitle: ticket.title, poolKey: ticket.poolKey, surface: ticket.surface, workspace: ticket.workspace }
  }
  const eventId = att.assignmentId.slice('ambiguous-event:'.length)
  const ambig = opts.domain.store.getDoc<AmbiguousEventDoc>('ambiguous_event', eventId)
  if (
    !ambig
    || (ambig.status !== 'pending' && ambig.status !== 'deferred')
    || opts.domain.isEventRetracted(eventId)
    || opts.domain.isEventHandled(eventId)
  ) {
    return null
  }
  if (
    opts.normalizedWorkspace !== undefined
    && ambig.workspace
    && !isNoWorkspace(ambig.workspace)
    && ambig.workspace !== opts.normalizedWorkspace
  ) {
    return null
  }
  const liveRows = opts.domain.getAmbiguousLiveCandidates(ambig)
  const visibleRows = liveRows.filter(r => {
    if (!opts.ticketById.has(r.id)) return false
    if (opts.all) return true
    const scope = opts.normalizedWorkspace ?? r.workspaceDir
    return opts.domain.canReadReference(r.id, scope, opts.sessionChannel)
  })
  if (visibleRows.length === 0) return null
  const lead = opts.ticketById.get(visibleRows[0]!.id)!
  const ambiguousCandidates = visibleRows.map(r => {
    const view = opts.ticketById.get(r.id)!
    return {
      ticketId: r.id,
      title: view.title,
      status: view.status,
      surface: r.surface,
      clientSessionId: r.clientSessionId,
      poolKey: view.poolKey,
      foregroundRevision: opts.revisions.get(r.id) ?? 0,
      ...(opts.sessionChannel
        ? { heldByCaller: r.surface === opts.sessionChannel.surface && r.clientSessionId === opts.sessionChannel.clientSessionId }
        : {}),
    }
  })
  const redacted = visibleRows.length < liveRows.length || liveRows.length < ambig.candidateTicketIds.length
  const options = [...visibleRows.map(r => `转入 ${r.id}`), '暂不处理', '忽略事件']
  const prompt = redacted
    ? `[多义事件待澄清] event:${eventId} (${ambig.threadKey}) 涉及当前有权候选工单 (${visibleRows.map(r => r.id).join(', ')})，请确认目标工单或暂缓/忽略`
    : att.prompt
  return {
    ...att,
    ticketId: lead.id,
    ticketTitle: lead.title,
    poolKey: lead.poolKey,
    surface: lead.surface,
    workspace: lead.workspace,
    prompt,
    options,
    ambiguous: true,
    ambiguousEventId: eventId,
    ambiguousCandidates,
  }
}

export interface HeartbeatAttentionView {
  readonly id: string
  readonly ticketId: string
  readonly title: string
  readonly kind: string
  readonly prompt: string
  readonly options: readonly string[] | null
  readonly workspace: string
  readonly foregroundRevision: number
  readonly deferred?: boolean
}

export function collectHeartbeatAttentions(
  domain: Domain,
  tickets: readonly TicketSummaryView[],
  workspace: string,
  sessionChannel?: ChannelContext,
): HeartbeatAttentionView[] {
  const ticketById = new Map(tickets.map(t => [t.id, t]))
  const revisions = domain.store.foregroundRevisions()
  const seenIds = new Set<string>()
  const result: HeartbeatAttentionView[] = []
  for (const pending of domain.store.listPendingAttentions()) {
    const projected = projectAttentionForView(pending, {
      domain,
      ticketById,
      revisions,
      normalizedWorkspace: workspace,
      sessionChannel,
      all: false,
    })
    if (!projected) continue
    const keyId = pending.assignmentId.startsWith('ambiguous-event:') ? pending.assignmentId : pending.id
    if (seenIds.has(keyId)) continue
    seenIds.add(keyId)
    const deferred = isAttentionDeferredForChannel(pending, sessionChannel)
    const projectedTicketId = String(projected.ticketId)
    result.push({
      id: String(projected.id),
      ticketId: projectedTicketId,
      title: String(projected.ticketTitle ?? ticketById.get(projectedTicketId)?.title ?? projectedTicketId),
      kind: String(projected.kind),
      prompt: String(projected.prompt),
      options: Array.isArray(pending.options) ? pending.options : null,
      workspace: String(projected.workspace ?? workspace),
      foregroundRevision: revisions.get(projectedTicketId) ?? 0,
      ...(deferred ? { deferred: true } : {}),
    })
  }
  return result
}

export interface ControlOrReconcileRequest {
  readonly opId: string
  readonly id: string
  readonly action: ControlAction
  readonly confirmNoActiveExecution?: boolean
  readonly expectedRevision?: number
  readonly expectedChannel?: ChannelContext
  readonly expectedWorkspace?: string
  readonly reason?: string
  readonly actor?: ChannelContext
  readonly checkConfirmPrecondition?: boolean
}

export interface TakeoverExecutionRequest {
  readonly opId: string
  readonly targetSurface: PoolKey
  readonly targetSessionId: string
  readonly workspace?: string
  readonly scope?: TakeoverScope
  readonly ticketIds?: readonly string[]
  readonly sourcePool?: ExecutionPoolKey
  readonly allowAllWorkspaces?: boolean
  readonly expectedRevision?: number
  readonly newModel?: string
  readonly newReasoningEffort?: ReasoningEffort
  readonly lockNewModel?: boolean
  readonly notifyAttentions?: boolean
  readonly notifyChange?: boolean
}

export interface ResolveAttentionControlRequest {
  readonly opId: string
  readonly attentionId: string
  readonly allow?: boolean
  readonly defer?: boolean
  readonly scope?: 'once'
  readonly reply?: string
  readonly targetTicketId?: string
  readonly callerChannel?: ChannelContext
  readonly callerWorkspace?: string
  readonly expectedRevision?: number
}

export interface CoordinatorControlPlaneDeps {
  readonly domain: Domain
  readonly supervisor: AssignmentSupervisor
  readonly outboxRelay: OutboxRelay
  readonly drainOutbox: () => void
  readonly notifyChange: (type: string, data: unknown) => void
  readonly notifyPendingAttentions: (ticketIds?: Iterable<string>) => void
}

export class CoordinatorControlPlane {
  private readonly domain: Domain
  private readonly supervisor: AssignmentSupervisor
  private readonly outboxRelay: OutboxRelay
  private readonly drainOutbox: () => void
  private readonly notifyChange: (type: string, data: unknown) => void
  private readonly notifyPendingAttentions: (ticketIds?: Iterable<string>) => void

  constructor(deps: CoordinatorControlPlaneDeps) {
    this.domain = deps.domain
    this.supervisor = deps.supervisor
    this.outboxRelay = deps.outboxRelay
    this.drainOutbox = deps.drainOutbox
    this.notifyChange = deps.notifyChange
    this.notifyPendingAttentions = deps.notifyPendingAttentions
  }

  async controlOrReconcile(req: ControlOrReconcileRequest): Promise<{
    readonly ticket: TicketView
    readonly dispatch: DispatchSummary | { readonly scheduled: true }
  }> {
    const { action, opId } = req
    const confirmNoActiveExecution = req.confirmNoActiveExecution === true
    const rawTicketId = req.id.trim()
    const ticketId = /^T-\d+$/i.test(rawTicketId) ? rawTicketId.toUpperCase() : rawTicketId
    const existing = this.domain.get(ticketId)
    const expectedReconcileScope = existing && (action === 'cancel' || action === 'resume')
      ? `reconcile:${existing.id}:${action === 'resume' ? 'retry' : 'cancel'}`
      : null
    const priorReconcileOp = this.domain.store.getDoc<{ scope: string }>('op', opId)
    const priorCancelIntent = this.domain.store.getDoc<{ scope: string }>('op', `${opId}:cancel-intent`)
    if (priorCancelIntent) {
      if (action !== 'cancel' || confirmNoActiveExecution) {
        throw new Error(`操作号 ${opId} 已绑定取消意图，禁止跨动作复用`)
      }
      const dispatch = await this.supervisor.scheduleControls()
      return { ticket: this.domain.get(ticketId)!, dispatch }
    }
    if (priorReconcileOp && existing && priorReconcileOp.scope.startsWith(`reconcile:${existing.id}:`) && expectedReconcileScope !== priorReconcileOp.scope) {
      throw new Error(`操作号 ${opId} 已用于 ${priorReconcileOp.scope}，禁止跨动作复用`)
    }
    const isReconcileReplay = Boolean(priorReconcileOp && expectedReconcileScope && priorReconcileOp.scope === expectedReconcileScope)

    if (confirmNoActiveExecution && req.checkConfirmPrecondition !== false) {
      if (!existing) throw new Error('工单不存在')
      if (existing.status !== 'needs_reconcile' && !isReconcileReplay) {
        throw new Error(`工单 ${existing.id} 当前状态为 ${existing.status}，仅 needs_reconcile 状态允许使用 confirmNoActiveExecution`)
      }
    }

    let controlled: TicketView
    if (existing?.status === 'needs_reconcile' || isReconcileReplay) {
      if (action === 'pause') {
        controlled = this.domain.control({ opId, id: ticketId, action: 'pause' })
      } else if (action === 'resume') {
        controlled = await this.domain.reconcile({
          opId,
          id: ticketId,
          action: 'retry',
          adapters: this.supervisor.getAdapters(),
          confirmNoActiveExecution,
          adminAuthorized: false,
          ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
          ...(confirmNoActiveExecution && req.expectedChannel ? { expectedChannel: req.expectedChannel } : {}),
          ...(confirmNoActiveExecution && req.expectedWorkspace ? { expectedWorkspace: req.expectedWorkspace } : {}),
          ...(req.reason !== undefined ? { reason: req.reason } : {}),
          ...(req.actor ? { actor: req.actor } : {}),
        })
      } else if (confirmNoActiveExecution) {
        controlled = await this.domain.reconcile({
          opId,
          id: ticketId,
          action: 'cancel',
          adapters: this.supervisor.getAdapters(),
          confirmNoActiveExecution: true,
          adminAuthorized: false,
          ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
          ...(req.expectedChannel ? { expectedChannel: req.expectedChannel } : {}),
          ...(req.expectedWorkspace ? { expectedWorkspace: req.expectedWorkspace } : {}),
          ...(req.reason !== undefined ? { reason: req.reason } : {}),
          ...(req.actor ? { actor: req.actor } : {}),
        })
      } else {
        const preRow = this.domain.store.getTicketIndex(ticketId)
        const preRevision = preRow ? this.domain.store.foregroundRevision(preRow.id) : 0
        try {
          controlled = await this.domain.reconcile({
            opId,
            id: ticketId,
            action: 'cancel',
            adapters: this.supervisor.getAdapters(),
            confirmNoActiveExecution: false,
            adminAuthorized: false,
            ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
            ...(req.expectedChannel ? { expectedChannel: req.expectedChannel } : {}),
            ...(req.expectedWorkspace ? { expectedWorkspace: req.expectedWorkspace } : {}),
            ...(req.actor ? { actor: req.actor } : {}),
          })
        } catch (error) {
          if (
            preRow
            && error instanceof ReconcileError
            && (
              error.code === 'active_execution'
              || ((error.code === 'quiescence_unconfirmed' || error.code === 'quiescence_conflict') && preRow.stopTarget !== 'cancelled')
            )
          ) {
            this.domain.control({
              opId: `${opId}:cancel-intent`,
              id: ticketId,
              action: 'cancel',
              expectedState: {
                surface: preRow.surface,
                clientSessionId: preRow.clientSessionId,
                workspaceDir: preRow.workspaceDir,
                foregroundRevision: preRevision,
                activeAssignmentId: preRow.activeAssignmentId,
                activeGeneration: preRow.activeGeneration,
                status: 'needs_reconcile',
              },
            })
            await this.supervisor.scheduleControls()
            controlled = this.domain.get(ticketId)!
          } else {
            throw error
          }
        }
      }
    } else {
      controlled = this.domain.control({ opId, id: ticketId, action })
    }

    const dispatch = action === 'resume' ? await this.supervisor.scheduleDispatch() : await this.supervisor.scheduleControls()
    const ticket = this.domain.get(controlled.id) ?? controlled
    this.notifyChange('ticket.controlled', { ticket, dispatch })
    return { ticket, dispatch }
  }

  async takeover(req: TakeoverExecutionRequest): Promise<TakeoverBatchResult> {
    const batch = await this.domain.takeOverExecution({
      opId: req.opId || randomUUID(),
      targetSurface: req.targetSurface,
      targetSessionId: req.targetSessionId,
      ...(req.workspace ? { workspace: req.workspace } : {}),
      ...(req.scope !== undefined ? { scope: req.scope } : {}),
      ...(req.ticketIds !== undefined ? { ticketIds: req.ticketIds } : {}),
      ...(req.sourcePool !== undefined ? { sourcePool: req.sourcePool } : {}),
      ...(req.allowAllWorkspaces === true ? { allowAllWorkspaces: true } : {}),
      ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
      ...(req.newModel !== undefined ? { newModel: req.newModel } : {}),
      ...(req.newReasoningEffort !== undefined ? { newReasoningEffort: req.newReasoningEffort } : {}),
      ...(req.lockNewModel !== undefined ? { lockNewModel: req.lockNewModel } : {}),
    }, this.supervisor.getAdapters())
    this.outboxRelay.releaseTransferred(batch.items.flatMap(item => item.movedOutboxIds ?? []))
    this.drainOutbox()
    if (req.notifyAttentions !== false) {
      this.notifyPendingAttentions(batch.items.map(item => item.ticketId))
    }
    void this.supervisor.scheduleDispatch()
    if (req.notifyChange !== false) {
      this.notifyChange('ticket.controlled', { takeover: batch })
    }
    return batch
  }

  takeoverSingleTicket(input: {
    readonly id: string
    readonly surface: PoolKey
    readonly workspace: string
    readonly clientSessionId: string
    readonly expectedRevision: number
  }): { readonly id: string; readonly foregroundRevision: number; readonly pending: number } {
    const change = this.domain.store.takeOverTicket(
      input.id,
      input.surface,
      input.workspace,
      input.clientSessionId,
      input.expectedRevision,
    )
    this.outboxRelay.releaseTransferred(change.moved)
    this.drainOutbox()
    const ticketView = this.domain.get(input.id)
    this.notifyChange('ticket.controlled', { ticket: ticketView })
    return {
      id: input.id,
      foregroundRevision: change.revision,
      pending: change.moved.length,
    }
  }

  async resolveAttention(req: ResolveAttentionControlRequest): Promise<{
    readonly ticket: TicketView
    readonly dispatch: DispatchSummary | { readonly scheduled: true }
  }> {
    const hasNative = this.supervisor.hasPendingNativeRequest(req.attentionId)
    if (
      !hasNative
      && this.domain.store.getDoc('native_request', req.attentionId)
      && this.domain.store.getAttention(req.attentionId)?.status === 'pending'
    ) {
      this.domain.expireAttention(req.attentionId)
      throw new Error('原生审批请求已失效')
    }
    const resolved = this.domain.resolveAttention({
      native: hasNative,
      opId: req.opId || randomUUID(),
      attentionId: req.attentionId,
      ...(typeof req.allow === 'boolean' ? { allow: req.allow } : {}),
      ...(typeof req.defer === 'boolean' ? { defer: req.defer } : {}),
      ...(req.scope === 'once' ? { scope: 'once' as const } : {}),
      ...(typeof req.reply === 'string' ? { reply: req.reply } : {}),
      ...(req.targetTicketId !== undefined ? { targetTicketId: req.targetTicketId } : {}),
      ...(req.callerChannel ? { callerChannel: req.callerChannel } : {}),
      ...(req.callerWorkspace !== undefined ? { callerWorkspace: req.callerWorkspace } : {}),
      ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
    })
    this.supervisor.resolveNativeRequest(req.attentionId, {
      allow: req.allow === true,
      ...(typeof req.reply === 'string' ? { reply: req.reply } : {}),
    })
    const dispatch = await this.supervisor.scheduleDispatch()
    const ticket = this.domain.get(resolved.id) ?? resolved
    this.notifyChange('attention.resolved', { ticket, dispatch })
    return { ticket, dispatch }
  }
}
