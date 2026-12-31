/** @author Pjh */
import {
  aggregateTokenUsage,
  EXECUTION_POOL_KEYS,
  isPoolKey,
  resolveEffectiveExecutionPool,
  type ChannelContext,
  type ExecutionPoolKey,
  type OutboxRecord,
  type PoolKey,
  type TicketSummaryView,
} from '../contracts.ts'
import { projectAttentionForView } from '../control-plane-ops.ts'
import type { Domain } from '../domain.ts'
import { isFeatureEnabled, resolveFeatureFlags } from '../features.ts'
import { ticketMatchesWorkspaceScope } from '../nested-workspace.ts'
import { listRouterWorkspaceTokenUsages, readRouterWorkspaceTokenUsage } from '../token-usage-accounting.ts'
import { listRecentWatchdogDiagnoses } from '../watchdog-semantic.ts'
import type { WindowSessionLedger } from '../window-session-ledger.ts'
import { RECENT_OUTBOX_LIMIT } from './protocol.ts'

export interface PanelDataContext {
  readonly domain: Domain
  readonly windowLedger: WindowSessionLedger
}

export function buildPanelStructuredContent(
  ctx: PanelDataContext,
  args: Record<string, unknown>,
  sessionChannel?: ChannelContext,
) {
  const all = args.all === true
  const includeArchived = args.includeArchived === true
  const surface: PoolKey | undefined = isPoolKey(args.surface) ? args.surface : sessionChannel?.surface
  let workspace: string | undefined
  if (args.workspace !== undefined && args.workspace !== null) {
    if (typeof args.workspace !== 'string' || !args.workspace.trim()) {
      throw new Error('工作目录 不能为空')
    }
    workspace = args.workspace.trim()
  }
  const allTickets = ctx.domain.listSummaries({ all: true, includeArchived })
  const normalizedWorkspace = workspace !== undefined ? ctx.domain.normalizeWorkspaceScope(workspace) : undefined
  const tickets = all
    ? allTickets
    : allTickets.filter(ticket => {
        if (normalizedWorkspace !== undefined && !ticketMatchesWorkspaceScope(ctx.domain.store, { id: ticket.id, workspaceDir: ticket.workspace }, normalizedWorkspace)) return false
        if (surface !== undefined && ticket.surface !== surface) return false
        return true
      })
  const archivedCount = ctx.domain.countArchived(all ? { all: true } : {
    ...(workspace !== undefined ? { workspace } : {}),
    ...(surface !== undefined ? { surface } : {}),
  })
  const ticketById = new Map(tickets.map(ticket => [ticket.id, ticket]))
  const revisions = ctx.domain.store.foregroundRevisions()
  const seenAttentionIds = new Set<string>()
  const seenAmbigEvents = new Set<string>()
  const attentions: Array<Record<string, unknown>> = []
  for (const pending of ctx.domain.store.listPendingAttentions()) {
    const projected = projectAttentionForView(pending, {
      domain: ctx.domain,
      ticketById,
      revisions,
      normalizedWorkspace,
      sessionChannel,
      all,
    })
    if (!projected) continue
    if (pending.assignmentId.startsWith('ambiguous-event:')) {
      if (seenAmbigEvents.has(pending.assignmentId)) continue
      seenAmbigEvents.add(pending.assignmentId)
    } else {
      if (seenAttentionIds.has(pending.id)) continue
      seenAttentionIds.add(pending.id)
    }
    attentions.push(projected)
  }
  const pools = buildPools(ctx, allTickets)
  const flags = resolveFeatureFlags(ctx.domain.getSettings())
  const routerData = ctx.windowLedger.buildRouterSessionsSnapshot(allTickets, { all, surface, workspace: normalizedWorkspace })
  const recentWatchdogDiagnoses = listRecentWatchdogDiagnoses(ctx.domain.store, 10)
    .filter(item => all || ticketById.has(item.ticketId))
  return {
    filter: all ? { all: true } : { surface: surface ?? null, workspace: workspace ?? null, ...(includeArchived ? { includeArchived: true } : {}) },
    features: {
      agyCliSurface: flags.agyCliSurface,
      codexSurface: flags.codexSurface,
      crossSurfaceTakeover: flags.crossSurfaceTakeover,
      watchdogSemantic: flags.watchdogSemantic,
      watchdogAutoStop: flags.watchdogAutoStop,
    },
    archiveRetentionDays: ctx.domain.getArchiveRetentionDays(),
    archivedCount,
    policy: ctx.domain.getAutoRoutePolicy(),
    pools,
    routerSessions: routerData.filteredRouterSessions,
    routerSelfTokenUsage: routerData.routerSelfTokenUsage,
    workspaceRouterTokenUsage: normalizedWorkspace !== undefined && !all
      ? readRouterWorkspaceTokenUsage(ctx.domain.store, normalizedWorkspace)
      : null,
    routerTokenUsageByWorkspace: listRouterWorkspaceTokenUsages(ctx.domain.store, !all ? normalizedWorkspace : undefined),
    workerPoolTokenUsage: routerData.workerPoolTokenUsage,
    totalTokenUsage: routerData.totalTokenUsage,
    tickets: tickets.map(ticket => ({ ...ticket, foregroundRevision: revisions.get(ticket.id) ?? 0 })),
    attentions,
    leases: ctx.domain.store.listLeases().filter(l => ticketById.has(l.ticketId)),
    workspaces: normalizedWorkspace && !all ? [normalizedWorkspace] : [...new Set([
      ...allTickets.map(ticket => ticket.workspace),
      ...routerData.allRouterSessions.map(session => session.workspace),
    ])],
    outbox: recentOutbox(ctx, allTickets).filter(item => all || (item.ticketId
      ? ticketById.has(item.ticketId)
      : (!surface || item.channel.source === 'local:'+surface) &&
        (!sessionChannel || item.channel.thread === sessionChannel.clientSessionId) &&
        (!normalizedWorkspace || item.channel.address.workspace === normalizedWorkspace))),
    ...(recentWatchdogDiagnoses.length > 0 ? { recentWatchdogDiagnoses } : {}),
    ...(routerData.watchdogTokenUsage ? { watchdogTokenUsage: routerData.watchdogTokenUsage } : {}),
  }
}

export function buildPools(
  ctx: Pick<PanelDataContext, 'domain'>,
  allTickets: readonly TicketSummaryView[] = ctx.domain.listSummaries({ all: true }),
) {
  const settings = ctx.domain.getSettings()
  return EXECUTION_POOL_KEYS.map((poolKey: ExecutionPoolKey) => {
    const poolTickets = allTickets.filter(t => resolveEffectiveExecutionPool(t.poolKey) === poolKey)
    return {
      poolKey,
      enabled: poolKey === 'codex-cli' ? isFeatureEnabled(settings, 'codexSurface') : true,
      maxWorkers: settings.pools[poolKey].maxWorkers,
      activeSlots: poolTickets.filter(t => t.holdsSlot).length,
      queuedCount: poolTickets.filter(t => t.status === 'queued').length,
      rateLimited: ctx.domain.isPoolRateLimited(poolKey),
      legacyDrainingCount: 0,
      quotaScope: 'local_slots_only' as const,
      tokenUsage: aggregateTokenUsage(poolTickets.map(t => t.tokenUsage)),
    }
  })
}

export function recentOutbox(
  ctx: Pick<PanelDataContext, 'domain'>,
  allTickets: readonly TicketSummaryView[] = ctx.domain.listSummaries({ all: true }),
): OutboxRecord[] {
  const idByCoreId = new Map(allTickets.map(ticket => [ticket.coreId, ticket.id]))
  return ctx.domain.store.listRecentOutbox(RECENT_OUTBOX_LIMIT).map(item => (
    item.ticketId !== undefined ? { ...item, ticketId: idByCoreId.get(item.ticketId) ?? item.ticketId } : item
  ))
}
