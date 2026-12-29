/** @author Pjh */
import type {
  ChannelContext,
  OutboxRecord,
  TicketStatus,
  TicketSummaryView,
} from '../contracts.ts'
import { projectAttentionForView } from '../control-plane-ops.ts'
import type { Domain } from '../domain.ts'
import { isAttentionDeferredForChannel } from '../event-attention-gate.ts'
import { ticketMatchesWorkspaceScope } from '../nested-workspace.ts'
import { recentOutbox } from './panel-data.ts'
import {
  compactOutboxForRouter,
  compactTicketForRouter,
  type WaitRegistration,
  type WaitWakeReason,
} from './protocol.ts'

export interface WaitQueueContext {
  readonly domain: Domain
  readonly waitQueue: Set<WaitRegistration>
}

export interface WaitTargetEvaluation {
  readonly wake: boolean
  readonly wokenBy: WaitWakeReason
  readonly settled: boolean
  readonly remainingActiveIds: readonly string[]
  readonly tickets: readonly TicketSummaryView[]
  readonly attentions: readonly Record<string, unknown>[]
  readonly outbox: readonly OutboxRecord[]
}

export function evaluateWaitTargets(
  ctx: Pick<WaitQueueContext, 'domain'>,
  reg: Pick<WaitRegistration, 'ticketIds' | 'trackedTicketIds' | 'surface' | 'clientSessionId' | 'workspace'>,
): WaitTargetEvaluation {
  const allTickets = ctx.domain.listSummaries({ all: true })
  const terminalOrPaused = new Set<TicketStatus>(['completed', 'failed', 'cancelled', 'paused', 'needs_reconcile'])
  const blockedUpstream = new Set<TicketStatus>(['failed', 'cancelled', 'paused', 'needs_reconcile'])
  const idSet = reg.ticketIds?.length ? new Set(reg.ticketIds.map(id => id.toUpperCase())) : null
  const targets = allTickets.filter(t => {
    if (reg.surface && t.surface !== reg.surface) return false
    if (reg.clientSessionId && t.clientSessionId !== reg.clientSessionId) return false
    if (reg.workspace && !ticketMatchesWorkspaceScope(ctx.domain.store, { id: t.id, workspaceDir: t.workspace }, reg.workspace)) return false
    return idSet ? idSet.has(t.id) : (!terminalOrPaused.has(t.status) || Boolean(reg.trackedTicketIds?.has(t.id)))
  })

  const targetById = new Map(targets.map(t => [t.id, t]))
  const ticketById = new Map(allTickets.map(t => [t.id, t]))
  const revisions = ctx.domain.store.foregroundRevisions()
  const waitChannel: ChannelContext | undefined = reg.surface && reg.clientSessionId
    ? { surface: reg.surface, clientSessionId: reg.clientSessionId }
    : undefined
  const seenWaitAttIds = new Set<string>()
  const seenWaitAmbig = new Set<string>()
  const pendingAttentions: Array<Record<string, unknown>> = []
  for (const att of ctx.domain.store.listPendingAttentions()) {
    if (att.assignmentId.startsWith('ambiguous-event:')) {
      if (seenWaitAmbig.has(att.assignmentId)) continue
      if (isAttentionDeferredForChannel(att, waitChannel)) continue
      const projected = projectAttentionForView(att, {
        domain: ctx.domain,
        ticketById: targetById,
        revisions,
        normalizedWorkspace: reg.workspace,
        sessionChannel: waitChannel,
        all: !reg.surface && !reg.workspace,
      })
      if (!projected) continue
      seenWaitAmbig.add(att.assignmentId)
      pendingAttentions.push(projected)
      continue
    }
    if (seenWaitAttIds.has(att.id)) continue
    const targetTicket = targetById.get(att.ticketId)
    if (!targetTicket) continue
    seenWaitAttIds.add(att.id)
    pendingAttentions.push({ ...att, poolKey: targetTicket.poolKey, surface: targetTicket.surface, workspace: targetTicket.workspace })
  }
  const remainingActiveIds = targets.filter(t => !terminalOrPaused.has(t.status)).map(t => t.id)
  const outbox = recentOutbox(ctx, allTickets).filter(
    item => item.ticketId ? targets.some(t => t.id === item.ticketId) :
      !!reg.surface && !!reg.clientSessionId && !!reg.workspace &&
      item.channel.source === 'local:'+reg.surface && item.channel.thread === reg.clientSessionId &&
      item.channel.address.workspace === reg.workspace,
  )

  const basePayload = {
    remainingActiveIds,
    tickets: targets,
    attentions: pendingAttentions,
    outbox,
  }

  if (targets.length === 0) {
    return { wake: true, wokenBy: 'empty', settled: true, ...basePayload }
  }
  if (pendingAttentions.length > 0) {
    return { wake: true, wokenBy: 'attention', settled: false, ...basePayload }
  }
  if (remainingActiveIds.length === 0) {
    return { wake: true, wokenBy: 'settled', settled: true, ...basePayload }
  }
  const anyFailedOrReconcile = targets.some(t => t.status === 'failed' || t.status === 'needs_reconcile')
  const allRemainingDepBlocked = targets
    .filter(t => !terminalOrPaused.has(t.status))
    .every(t => t.dependencies.some(depId => {
      const upstream = ticketById.get(depId)
      return upstream !== undefined && (blockedUpstream.has(upstream.status) || (upstream.status === 'completed' && upstream.deliveryStage !== 'delivered'))
    }))
  if (anyFailedOrReconcile || allRemainingDepBlocked) {
    return { wake: true, wokenBy: 'blocked', settled: false, ...basePayload }
  }
  return { wake: false, wokenBy: 'timeout', settled: false, ...basePayload }
}

export function resolveWaiter(
  ctx: WaitQueueContext,
  reg: WaitRegistration,
  wokenBy: WaitWakeReason,
  evaluated?: WaitTargetEvaluation,
): void {
  if (reg.settled) return
  reg.settled = true
  clearTimeout(reg.timer)
  reg.cleanup?.()
  ctx.waitQueue.delete(reg)
  const snapshot = evaluated ?? evaluateWaitTargets(ctx, reg)
  const payload = {
    wokenBy,
    settled: wokenBy === 'settled' || wokenBy === 'empty',
    remainingActiveIds: snapshot.remainingActiveIds,
    attentions: snapshot.attentions,
    tickets: snapshot.tickets.map(compactTicketForRouter),
    outbox: compactOutboxForRouter(snapshot.outbox, 6),
  }
  reg.resolve({
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  })
}

export function evaluateWaiters(ctx: WaitQueueContext): void {
  for (const reg of [...ctx.waitQueue]) {
    const evaluated = evaluateWaitTargets(ctx, reg)
    if (evaluated.wake) {
      resolveWaiter(ctx, reg, evaluated.wokenBy, evaluated)
    }
  }
}

export function wakeAllWaiters(ctx: WaitQueueContext, reason: WaitWakeReason): void {
  for (const reg of [...ctx.waitQueue]) {
    resolveWaiter(ctx, reg, reason)
  }
}
