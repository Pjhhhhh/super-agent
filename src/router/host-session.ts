/** @author Pjh */
import type { RouterHostTurnOutput } from '../adapters/agy-router-driver.ts'
import type { TokenUsageSummary } from '../contracts.ts'
import { buildRouterContinuityLines } from '../router-context-cache.ts'
import {
  buildLocalChannelRef,
  buildResidentRouterPrompt,
  turnEnvelopeKey,
} from './helpers.ts'
import type {
  LiveRouterHostSlot,
  PersistedRouterTriggerDoc,
  QueuedTurnItem,
  ResidentRouterHandlerInput,
  ResidentRouterHandlerResult,
  ResidentRouterOptions,
  RouterReconcileSummary,
  TurnEnvelope,
} from './types.ts'

export interface RouterStartupReconcileContext {
  readonly domain: ResidentRouterOptions['domain']
  readonly queue: QueuedTurnItem[]
  readonly reconciledTriggerIds: Set<string>
  readonly persistTrigger: (
    triggerId: string,
    envelope: TurnEnvelope,
    text: string,
    status: string,
    extra?: Record<string, unknown>,
  ) => void
  readonly enqueueAsyncReplyFallback: (
    envelope: TurnEnvelope,
    triggerId: string,
    reply: string,
    ticketId?: string,
  ) => void
  readonly triggerDrain: () => void
}

export interface RouterHostSessionContext {
  readonly domain: ResidentRouterOptions['domain']
  readonly hardTimeoutMs: number
  readonly maxSessionTurns: number
  readonly maxSessionCachedTokens: number
  readonly ensureEmptyCwd: () => string
  readonly rotateSessionToken: (slot: LiveRouterHostSlot) => string
  readonly invalidateSessionToken: (slot: LiveRouterHostSlot) => void
  readonly archiveCurrentSessionUsage: (slot: LiveRouterHostSlot) => void
  readonly recordUsageFromPayload: (
    slot: LiveRouterHostSlot,
    payload: unknown,
    source: 'agy-cli' | 'codex-app-server',
    inFlight: boolean,
  ) => void
  readonly recordTokenUsage: (usage: TokenUsageSummary) => void
  readonly terminateLiveProcess: (slot: LiveRouterHostSlot) => Promise<void>
  readonly persistState: () => void
}

export function enqueueRouterAsyncReplyFallback(
  options: Pick<ResidentRouterOptions, 'domain' | 'onAsyncReply'>,
  envelope: TurnEnvelope,
  triggerId: string,
  reply: string,
  ticketId?: string,
): void {
  if (options.onAsyncReply) {
    options.onAsyncReply(envelope, triggerId, reply, ticketId)
    return
  }
  if (envelope.kind !== 'window') return
  options.domain.store.enqueueOutbox({
    id: `router-async:${triggerId}`,
    channel: buildLocalChannelRef(
      { surface: envelope.surface, clientSessionId: envelope.clientSessionId },
      envelope.workspace,
    ),
    kind: 'reply',
    ...(ticketId ? { ticketId } : {}),
    text: reply,
  }, true)
}

export function reconcileRouterStartup(
  ctx: RouterStartupReconcileContext,
): RouterReconcileSummary {
  const docs = ctx.domain.store.listDocs<PersistedRouterTriggerDoc>('router_trigger')
  let requeued = 0
  let reconciled = 0
  let needsReconcile = 0
  const queuedIds = new Set(ctx.queue.map(item => item.triggerId))
  for (const { id, value } of docs) {
    if (!value || value.envelope?.kind !== 'window') continue
    const triggerId = value.triggerId || id
    if (ctx.reconciledTriggerIds.has(triggerId) || queuedIds.has(triggerId)) continue
    const appliedOps = Array.isArray(value.appliedOps) ? value.appliedOps : []
    if (value.status === 'received' || value.status === 'queued' || value.status === 'accepted_async') {
      if (appliedOps.length > 0) {
        ctx.reconciledTriggerIds.add(triggerId)
        const opsSummary = appliedOps.map(op => op.ticketId ? `${op.toolName}(${op.ticketId})` : op.toolName).join(', ')
        const receipt = `服务重启后已完成对账，以下操作已生效（未重复执行）：${opsSummary}。`
        ctx.persistTrigger(triggerId, value.envelope, value.text, 'reconciled_after_restart', {
          appliedOps,
          reply: receipt,
        })
        ctx.enqueueAsyncReplyFallback(value.envelope, triggerId, receipt, appliedOps.find(op => op.ticketId)?.ticketId)
        reconciled += 1
        continue
      }
      ctx.reconciledTriggerIds.add(triggerId)
      ctx.queue.push({
        envelope: value.envelope,
        envelopeKey: turnEnvelopeKey(value.envelope),
        triggerId,
        text: value.text,
        receivedAt: value.updatedAt || new Date().toISOString(),
        snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
        resolve: () => {},
        reject: () => {},
        timedOut: true,
      })
      queuedIds.add(triggerId)
      requeued += 1
      continue
    }
    if (value.status === 'in_progress') {
      ctx.reconciledTriggerIds.add(triggerId)
      if (appliedOps.length > 0) {
        const opsSummary = appliedOps.map(op => {
          const parts = [op.toolName]
          if (op.ticketId) parts.push(op.ticketId)
          if (op.attentionId) parts.push(op.attentionId)
          if (op.opId) parts.push(`opId=${op.opId}`)
          return parts.join(' ')
        }).join('; ')
        const receipt = `服务重启后已对账：先前请求已有生效操作（${opsSummary}），未重复派单。`
        ctx.persistTrigger(triggerId, value.envelope, value.text, 'reconciled_after_restart', {
          appliedOps,
          reply: receipt,
        })
        ctx.enqueueAsyncReplyFallback(value.envelope, triggerId, receipt, appliedOps.find(op => op.ticketId)?.ticketId)
        reconciled += 1
      } else {
        const notice = '服务重启时该请求正在处理中且无已确认操作记录，已暂停自动重派；请核对状态后按需重发。'
        ctx.persistTrigger(triggerId, value.envelope, value.text, 'needs_reconcile', {
          appliedOps: [],
          reply: notice,
        })
        ctx.enqueueAsyncReplyFallback(value.envelope, triggerId, notice)
        needsReconcile += 1
      }
    }
  }
  if (requeued > 0) {
    ctx.triggerDrain()
  }
  return { requeued, reconciled, needsReconcile }
}

export function shouldRotateRouterSession(
  slot: LiveRouterHostSlot,
  maxSessionTurns: number,
  maxSessionCachedTokens: number,
): boolean {
  return slot.sessionTurnCount >= maxSessionTurns
    || slot.sessionCachedTokens >= maxSessionCachedTokens
}

export async function executeWithRouterHostSession(
  ctx: RouterHostSessionContext,
  input: ResidentRouterHandlerInput,
  slot: LiveRouterHostSlot,
): Promise<ResidentRouterHandlerResult> {
  if (slot.driver.isLive() && shouldRotateRouterSession(slot, ctx.maxSessionTurns, ctx.maxSessionCachedTokens)) {
    await ctx.terminateLiveProcess(slot)
    slot.rotationCount += 1
    ctx.persistState()
  }
  const previousClientSessionId = slot.lastClientSessionId
  const isFirstSessionTurn = !slot.driver.isLive() || slot.sessionTurnCount === 0
  const continuityLines = buildRouterContinuityLines({
    domain: ctx.domain,
    envelope: input.envelope,
    includeTurnDigest: isFirstSessionTurn,
  })
  const prompt = buildResidentRouterPrompt({
    envelope: input.envelope,
    items: input.items,
    snapshot: input.snapshot,
    routerHost: slot.host,
    previousClientSessionId,
    continuityLines,
    includeStaticInstructions: isFirstSessionTurn,
    features: ctx.domain.getSettings().features,
  })
  if (input.envelope.kind === 'window') {
    slot.lastClientSessionId = input.envelope.clientSessionId
  }
  slot.latestAgyTurnUsage = null
  try {
    const result: RouterHostTurnOutput = await slot.driver.executeTurn({
      mcpUrl: input.mcpUrl,
      prompt,
      model: slot.model,
      hardTimeoutMs: ctx.hardTimeoutMs,
      emptyCwd: ctx.ensureEmptyCwd(),
      rotateSessionToken: () => ctx.rotateSessionToken(slot),
      onSessionSpawned: (sessionId, modelStatus) => {
        slot.hostSessionId = sessionId
        slot.modelStatus = modelStatus
        ctx.persistState()
      },
      onModelStatusChange: modelStatus => {
        slot.modelStatus = modelStatus
        ctx.persistState()
      },
      onUsagePayload: (payload, source, inFlight) => {
        ctx.recordUsageFromPayload(slot, payload, source, inFlight)
      },
      onUnexpectedExit: () => {
        ctx.archiveCurrentSessionUsage(slot)
        ctx.invalidateSessionToken(slot)
        slot.hostSessionId = null
        slot.sessionTurnCount = 0
        slot.sessionCachedTokens = 0
        ctx.persistState()
      },
    })
    slot.hostSessionId = result.hostSessionId
    slot.modelStatus = result.modelStatus
    slot.sessionTurnCount += 1
    if (slot.host === 'codex-cli') {
      slot.sessionCachedTokens = slot.currentSessionTokenUsage?.cachedInputTokens ?? slot.sessionCachedTokens
    } else {
      const readLatestAgyUsage = (): TokenUsageSummary | null => slot.latestAgyTurnUsage
      const cachedDelta = readLatestAgyUsage()?.cachedInputTokens ?? 0
      slot.sessionCachedTokens = Math.max(slot.sessionCachedTokens, slot.currentSessionTokenUsage?.cachedInputTokens ?? 0) + cachedDelta
    }
    ctx.persistState()
    return { reply: result.reply || '已完成处理。' }
  } catch (error) {
    await ctx.terminateLiveProcess(slot)
    throw error
  } finally {
    if (slot.latestAgyTurnUsage) {
      const usage = slot.latestAgyTurnUsage
      slot.latestAgyTurnUsage = null
      ctx.recordTokenUsage(usage)
    }
  }
}
