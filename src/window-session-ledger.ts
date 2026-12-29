/** @author Pjh */
import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { readAgySessionTreeUsage, readAgyTranscriptUsage } from './adapters/agy-transcript.ts'
import { readCodexRolloutUsage } from './adapters/codex-transcript.ts'
import { collectHeartbeatAttentions, type HeartbeatAttentionView } from './control-plane-ops.ts'
import {
  aggregateTokenUsage,
  isNoWorkspace,
  isSameTokenUsage,
  NO_WORKSPACE_SCOPE,
  resolveSurfaceAutoRoute,
  subtractTokenUsage,
  type PoolKey,
  type RouterSessionView,
  type TicketSummaryView,
  type TokenUsageSummary,
} from './contracts.ts'
import { parseDeliveryProof, type DeliveryProof } from './delivery-ledger.ts'
import type { Domain } from './domain.ts'
import { getTicketChannelWorkspace } from './nested-workspace.ts'
import type { HeartbeatOutboxItem, OutboxRelay } from './outbox-relay.ts'
import type { SuperAgentPaths } from './paths.ts'
import { sanitizeCompactSummary } from './privacy-guard.ts'
import type {
  ResidentRouter,
  ResidentRouterContextSnapshot,
  ResidentRouterTurnRequest,
} from './resident-router.ts'
import { outboxWorkspace } from './store.ts'
import { aggregateWatchdogTokenUsage } from './watchdog-semantic.ts'

export const ACTIVE_ROUTER_SESSION_TTL_MS = 5 * 60 * 1000
export const INTERNAL_ROUTER_PROMPT_PREFIX = '你是 Super Agent 全局常驻轻量只读 Router'
export const ROUTER_EMPTY_CWD_SUFFIX = '/router-empty-cwd'

export function isPollutedInternalRouterSessionRow(row: {
  readonly workspaceDir: string
  readonly title: string | null
}): boolean {
  if (row.workspaceDir.endsWith(ROUTER_EMPTY_CWD_SUFFIX)) return true
  return typeof row.title === 'string' && row.title.trimStart().startsWith(INTERNAL_ROUTER_PROMPT_PREFIX)
}

function truncateText(value: string, maxLen: number): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length <= maxLen ? flat : `${flat.slice(0, Math.max(0, maxLen - 1))}…`
}

export interface WindowSessionLedgerDeps {
  readonly domain: Domain
  readonly paths: SuperAgentPaths
  readonly outboxRelay: OutboxRelay
  readonly residentRouter: ResidentRouter
  readonly clockFn: () => string
  readonly isStopped: () => boolean
  readonly drainOutbox: () => void
  readonly notifyChange: (type: string, data: unknown) => void
  readonly recordAgyAppEndpoint: (surface: PoolKey, clientSessionId: string, lsEndpoint: unknown) => void
  readonly flushIdleSseSessions: (surface: PoolKey, clientSessionId: string, workspaces: readonly string[]) => void
}

export interface HeartbeatHttpResult {
  readonly statusCode: number
  readonly body: Record<string, unknown>
}

export class WindowSessionLedger {
  private readonly transcriptPollAt = new Map<string, number>()
  private readonly directTurnSessions = new Set<string>()
  private readonly domain: Domain
  private readonly paths: SuperAgentPaths
  private readonly outboxRelay: OutboxRelay
  private readonly residentRouter: ResidentRouter
  private readonly clockFn: () => string
  private readonly isStopped: () => boolean
  private readonly drainOutbox: () => void
  private readonly notifyChange: (type: string, data: unknown) => void
  private readonly recordAgyAppEndpoint: (surface: PoolKey, clientSessionId: string, lsEndpoint: unknown) => void
  private readonly flushIdleSseSessions: (surface: PoolKey, clientSessionId: string, workspaces: readonly string[]) => void

  constructor(deps: WindowSessionLedgerDeps) {
    this.domain = deps.domain
    this.paths = deps.paths
    this.outboxRelay = deps.outboxRelay
    this.residentRouter = deps.residentRouter
    this.clockFn = deps.clockFn
    this.isStopped = deps.isStopped
    this.drainOutbox = deps.drainOutbox
    this.notifyChange = deps.notifyChange
    this.recordAgyAppEndpoint = deps.recordAgyAppEndpoint
    this.flushIdleSseSessions = deps.flushIdleSseSessions
  }

  normalizeRouterWorkspace(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed || isNoWorkspace(trimmed)) return NO_WORKSPACE_SCOPE
    try {
      return this.domain.normalizeWorkspaceScope(trimmed)
    } catch {
      return resolvePath(trimmed)
    }
  }

  private resolveCandidateWorkspaces(rawWorkspace: string, extraWorkspaces: unknown): {
    readonly workspace: string
    readonly candidateWorkspaces: string[]
    readonly candidateSet: Set<string>
  } {
    const workspace = this.normalizeRouterWorkspace(rawWorkspace)
    const candidateWorkspaces: string[] = [workspace]
    if (!isNoWorkspace(workspace) && Array.isArray(extraWorkspaces)) {
      for (const item of extraWorkspaces) {
        if (candidateWorkspaces.length >= 16) break
        if (typeof item !== 'string' || !item.trim()) continue
        const normalized = this.normalizeRouterWorkspace(item)
        if (isNoWorkspace(normalized)) continue
        if (!candidateWorkspaces.includes(normalized)) candidateWorkspaces.push(normalized)
      }
    }
    return { workspace, candidateWorkspaces, candidateSet: new Set(candidateWorkspaces) }
  }

  isInternalOrWorkerClientSession(clientSessionId: string): boolean {
    return clientSessionId.startsWith('cli-')
      || clientSessionId.startsWith('bridge-')
      || this.domain.store.isKnownWorkerHostSessionId(clientSessionId)
      || this.residentRouter.isActiveResidentSession(clientSessionId)
  }

  private ticketScope(id: string, workspaceDir: string): string { return getTicketChannelWorkspace(this.domain.store, { id, workspaceDir }) }
  private buildHeldIdsByWorkspace(surface: PoolKey, clientSessionId: string, candidateSet: ReadonlySet<string>): Map<string, Set<string>> {
    const heldIdsByWorkspace = new Map<string, Set<string>>()
    for (const row of this.domain.store.listTicketIndices({ surface })) {
      const scopeWs = getTicketChannelWorkspace(this.domain.store, row)
      if (row.clientSessionId !== clientSessionId || !candidateSet.has(scopeWs)) continue
      let bucket = heldIdsByWorkspace.get(scopeWs)
      if (!bucket) { bucket = new Set<string>(); heldIdsByWorkspace.set(scopeWs, bucket) }
      bucket.add(row.id)
      bucket.add(row.coreId)
    }
    return heldIdsByWorkspace
  }

  private collectRecentTerminalTickets(sessionTickets: readonly TicketSummaryView[]) {
    const sorted = sessionTickets
      .filter(t => t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled')
      .sort((a, b) => {
        const cmp = b.updatedAt.localeCompare(a.updatedAt)
        return cmp !== 0 ? cmp : b.id.localeCompare(a.id)
      })
    const items = sorted.slice(0, 3).map(t => {
      const rawSummary = t.summary ?? t.waitReason ?? (t.status === 'cancelled' ? '已取消' : null)
      return {
        id: t.id,
        title: t.title,
        status: t.status,
        workspace: t.workspace,
        foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id),
        summary: rawSummary ? sanitizeCompactSummary(rawSummary, 160) : null,
        updatedAt: t.updatedAt,
      }
    })
    return { items, truncated: sorted.length > 3 }
  }

  registerWindowForRouterTurn(req: ResidentRouterTurnRequest): {
    readonly deliveredOutbox: readonly HeartbeatOutboxItem[]
    readonly ackIds: readonly string[]
    readonly snapshot: ResidentRouterContextSnapshot
    readonly isWorker: boolean
  } {
    const { surface, clientSessionId } = req
    if (this.isInternalOrWorkerClientSession(clientSessionId)) {
      return {
        deliveredOutbox: [],
        ackIds: [],
        snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
        isWorker: true,
      }
    }
    const { workspace, candidateWorkspaces, candidateSet } = this.resolveCandidateWorkspaces(req.workspace, req.workspaces)
    const existing = this.domain.store.getRouterSession(surface, clientSessionId)
    const nowIso = new Date().toISOString()
    this.domain.store.upsertRouterSession({
      surface,
      clientSessionId,
      workspaceDir: workspace,
      status: 'active',
      transcriptPath: req.transcriptPath ?? existing?.transcriptPath ?? null,
      title: req.text.trim().slice(0, 120) || existing?.title || null,
      baselineUsage: existing?.baselineUsage ?? null,
      tokenUsage: existing?.tokenUsage ?? null,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    })
    const allSurfaceTickets = this.domain.listSummaries({ surface })
    const heldIdsByWorkspace = this.buildHeldIdsByWorkspace(surface, clientSessionId, candidateSet)
    const sessionTickets = allSurfaceTickets.filter(t => t.clientSessionId === clientSessionId && candidateSet.has(this.ticketScope(t.id, t.workspace)))
    const activeTickets = sessionTickets
      .filter(t => !['completed', 'cancelled', 'failed'].includes(t.status))
      .slice(-6)
      .map(t => ({
        id: t.id,
        title: t.title,
        status: t.status,
        mode: t.mode,
        workspace: t.workspace,
        foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id),
        ...(t.waitReason ? { waitReason: truncateText(t.waitReason, 160) } : {}),
      }))
    const recentTerminalTickets = this.collectRecentTerminalTickets(sessionTickets).items
    const authorizedWorkspaces = [
      workspace,
      ...candidateWorkspaces.filter(ws => ws !== workspace && heldIdsByWorkspace.has(ws)),
    ]
    const seenAttIds = new Set<string>()
    const pendingAttentions: HeartbeatAttentionView[] = []
    for (const ws of authorizedWorkspaces) {
      const wsTickets = sessionTickets.filter(t => this.ticketScope(t.id, t.workspace) === ws)
      for (const att of collectHeartbeatAttentions(this.domain, wsTickets, ws, { surface, clientSessionId })) {
        if (seenAttIds.has(att.id)) continue
        seenAttIds.add(att.id)
        pendingAttentions.push(att)
      }
    }
    const allIndexRows = this.domain.store.listTicketIndices()
    const idByCoreId = new Map(allIndexRows.map(t => [t.coreId, t.id]))
    const titleByTicketId = new Map(allIndexRows.map(t => [t.id, t.title]))
    const deliveredOutbox: HeartbeatOutboxItem[] = []
    for (const ws of authorizedWorkspaces) {
      const batch = this.outboxRelay.consumeForHeartbeat(
        surface,
        clientSessionId,
        idByCoreId,
        ws,
        'explicit',
        {
          allowedTicketIds: heldIdsByWorkspace.get(ws) ?? new Set<string>(),
          requireOwnedTicket: ws !== workspace,
          titleByTicketId,
          untruncated: 'inline_only',
        },
      )
      deliveredOutbox.push(...batch)
    }
    const ackIds = deliveredOutbox.map(item => item.ackId).filter(Boolean)
    return {
      deliveredOutbox,
      ackIds,
      snapshot: { activeTickets, recentTerminalTickets, pendingAttentions },
      isWorker: false,
    }
  }

  handleHeartbeatRequest(surface: PoolKey, clientSessionId: string, obj: Record<string, unknown>, res: import('node:http').ServerResponse): HeartbeatHttpResult {
    if (this.isInternalOrWorkerClientSession(clientSessionId)) {
      return {
        statusCode: 200,
        body: {
          isWorker: true,
          policy: this.domain.getAutoRoutePolicy(),
          effectiveMode: 'passthrough',
          activeTickets: [],
          pendingAttentions: [],
          deliveredOutbox: [],
        },
      }
    }
    const rawWorkspace = typeof obj.workspace === 'string' && obj.workspace.trim() ? obj.workspace.trim() : NO_WORKSPACE_SCOPE
    const { workspace, candidateWorkspaces, candidateSet } = this.resolveCandidateWorkspaces(rawWorkspace, obj.workspaces)
    const primaryIsNoWorkspace = isNoWorkspace(workspace)
    if (Array.isArray(obj.ackOutbox)) {
      const ids = obj.ackOutbox.filter((v): v is string => typeof v === 'string')
      const rawStages = obj.deliveryStages && typeof obj.deliveryStages === 'object' ? obj.deliveryStages as Record<string, unknown> : undefined
      let proof: DeliveryProof | undefined
      try {
        if (obj.deliveryProof !== undefined) proof = parseDeliveryProof(obj.deliveryProof)
        const acknowledged = this.outboxRelay.acknowledge(surface, clientSessionId, workspace, ids, {
          ...(proof ? { proof } : {}),
          ...(rawStages ? { rawStages } : {}),
        })
        return { statusCode: 200, body: { acknowledged } }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        return { statusCode: msg.includes('跨工作区') || msg.includes('跨会话') ? 403 : 400, body: { error: msg } }
      }
    }

    const status: 'active' | 'idle' = obj.status === 'active' ? 'active' : 'idle'
    const passthroughDrainOnly = obj.passthroughDrainOnly === true
    const transcriptPath = typeof obj.transcriptPath === 'string' && obj.transcriptPath.trim() ? obj.transcriptPath.trim() : null
    const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 120) : null
    const isSessionStart = obj.isSessionStart === true
    const nowIso = new Date().toISOString()
    this.recordAgyAppEndpoint(surface, clientSessionId, obj.lsEndpoint)

    const existing = this.domain.store.getRouterSession(surface, clientSessionId)
    const policy = this.domain.getAutoRoutePolicy()
    const resolvedPolicy = resolveSurfaceAutoRoute(policy, surface)
    const sessionKey = `${surface}\0${clientSessionId}`
    if (obj.isDirectTurn === true) this.directTurnSessions.add(sessionKey)
    else if (status === 'active') this.directTurnSessions.delete(sessionKey)
    const skipSelfUsage = obj.isDirectTurn === true || resolvedPolicy.effective === 'passthrough'
    const cumulativeUsage = skipSelfUsage
      ? null
      : this.sampleRouterSessionUsage({ surface, clientSessionId, transcriptPath: transcriptPath ?? existing?.transcriptPath })
    const baselineUsage = existing?.baselineUsage !== undefined && existing?.baselineUsage !== null
      ? existing.baselineUsage
      : (isSessionStart || skipSelfUsage ? null : cumulativeUsage)
    const selfUsage = skipSelfUsage
      ? (existing?.tokenUsage ?? null)
      : (subtractTokenUsage(cumulativeUsage, baselineUsage) ?? existing?.tokenUsage ?? null)
    const changed = !existing
      || existing.status !== status
      || existing.workspaceDir !== workspace
      || (transcriptPath !== null && existing.transcriptPath !== transcriptPath)
      || !isSameTokenUsage(existing.tokenUsage, selfUsage)
    if (changed && !passthroughDrainOnly) {
      this.domain.store.upsertRouterSession({
        surface,
        clientSessionId,
        workspaceDir: workspace,
        status,
        transcriptPath: transcriptPath ?? existing?.transcriptPath ?? null,
        title: title ?? existing?.title ?? null,
        baselineUsage: baselineUsage ?? null,
        tokenUsage: selfUsage,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      })
      this.notifyChange('router.updated', { surface, clientSessionId, status })
    }

    const allSurfaceTickets = this.domain.listSummaries({ surface })
    const heldIdsByWorkspace = this.buildHeldIdsByWorkspace(surface, clientSessionId, candidateSet)
    const allSessionSurfaceTickets = allSurfaceTickets.filter(t => t.clientSessionId === clientSessionId)
    const sessionTickets = allSessionSurfaceTickets.filter(t => candidateSet.has(this.ticketScope(t.id, t.workspace)))
    const allActiveSessionTickets = sessionTickets.filter(t => !['completed', 'cancelled', 'failed'].includes(t.status))
    const inFlightCount = sessionTickets.filter(t => !['completed', 'failed', 'cancelled', 'needs_reconcile', 'paused'].includes(t.status)).length
    const activeTickets = allActiveSessionTickets.slice(-6).map(t => ({
      id: t.id, status: t.status, title: t.title, mode: t.mode, workspace: t.workspace,
      foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id),
    }))
    const terminalSummary = this.collectRecentTerminalTickets(sessionTickets)
    const authorizedSessionWorkspaces = [
      workspace,
      ...candidateWorkspaces.filter(ws => ws !== workspace && heldIdsByWorkspace.has(ws)),
    ]
    const seenSessionAttIds = new Set<string>()
    const pendingAttentions: HeartbeatAttentionView[] = []
    for (const ws of authorizedSessionWorkspaces) {
      for (const att of collectHeartbeatAttentions(this.domain, sessionTickets.filter(t => this.ticketScope(t.id, t.workspace) === ws), ws, { surface, clientSessionId })) {
        if (seenSessionAttIds.has(att.id)) continue
        seenSessionAttIds.add(att.id)
        pendingAttentions.push(att)
      }
    }
    let hasBlockingAttention = pendingAttentions.some(att => att.deferred !== true)
    if (!hasBlockingAttention) {
      const extraSessionWorkspaces = [...new Set(
        allSessionSurfaceTickets
          .filter(t => isNoWorkspace(t.workspace) === primaryIsNoWorkspace && !authorizedSessionWorkspaces.includes(this.ticketScope(t.id, t.workspace)))
          .map(t => this.ticketScope(t.id, t.workspace)),
      )]
      for (const ws of extraSessionWorkspaces) {
        if (collectHeartbeatAttentions(this.domain, allSessionSurfaceTickets.filter(t => this.ticketScope(t.id, t.workspace) === ws), ws, { surface, clientSessionId }).some(att => att.deferred !== true)) {
          hasBlockingAttention = true
          break
        }
      }
    }
    const rolloverTickets = !isNoWorkspace(workspace)
      ? allSurfaceTickets.filter(t => this.ticketScope(t.id, t.workspace) === workspace && t.clientSessionId !== clientSessionId && !['completed', 'cancelled', 'failed'].includes(t.status))
      : []
    const workspaceActiveTickets = rolloverTickets.slice(-6).map(t => ({
      id: t.id, status: t.status, title: t.title, mode: t.mode, workspace: t.workspace,
      foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id),
    }))
    const workspacePendingAttentions = collectHeartbeatAttentions(this.domain, rolloverTickets, workspace)
    if (status === 'active' && !passthroughDrainOnly) this.domain.claimEvents(workspace, { surface, clientSessionId })
    if (status === 'idle') {
      this.flushIdleSseSessions(surface, clientSessionId, authorizedSessionWorkspaces.map(ws => outboxWorkspace(ws)))
      if (surface === 'agy-app') {
        for (const ws of authorizedSessionWorkspaces) {
          void this.outboxRelay.pushAgyAppOutboxIfIdle({ surface, clientSessionId }, ws).catch(() => {})
        }
      }
    }
    const deliveredOutbox: HeartbeatOutboxItem[] = status === 'active' || passthroughDrainOnly
      ? (() => {
          const allIndexRows = this.domain.store.listTicketIndices()
          const idByCoreId = new Map(allIndexRows.map(t => [t.coreId, t.id]))
          const titleByTicketId = new Map(allIndexRows.map(t => [t.id, t.title]))
          const deliveryMode = obj.requireOutboxAck === true ? 'explicit' : res
          const collected: HeartbeatOutboxItem[] = []
          for (const ws of authorizedSessionWorkspaces) {
            collected.push(...this.outboxRelay.consumeForHeartbeat(surface, clientSessionId, idByCoreId, ws, deliveryMode, {
              allowedTicketIds: heldIdsByWorkspace.get(ws) ?? new Set<string>(),
              requireOwnedTicket: ws !== workspace,
              titleByTicketId,
            }))
          }
          return collected
        })()
      : []

    const related = new Map(allSurfaceTickets.filter(t => this.ticketScope(t.id, t.workspace) === workspace && t.clientSessionId !== clientSessionId).map(t => [t.coreId, t]))
    const unread = new Map<string, string>()
    if (!isNoWorkspace(workspace)) {
      for (const item of this.domain.store.listOutbox('pending')) {
        const t = item.ticketId ? related.get(item.ticketId) : undefined
        if (!t || item.kind !== 'reply' || item.channel.thread !== t.clientSessionId || item.channel.source !== 'local:' + surface) continue
        unread.set(t.coreId, item.text)
      }
    }
    const workspaceResults = [...unread].map(([key, body], index) => {
      const t = related.get(key)!
      const ref = { ticketId: t.id, status: t.status, ref: t.ref, foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id) }
      return index < unread.size - 6 ? ref : { ...ref, title: truncateText(t.title, 60), text: truncateText(body, 120) }
    })
    return {
      statusCode: 200,
      body: {
        isWorker: false,
        workspaceResults,
        policy,
        effectiveMode: resolvedPolicy.effective,
        activeTickets,
        activeTicketsTruncated: allActiveSessionTickets.length > 6,
        inFlightCount,
        recentTerminalTickets: terminalSummary.items,
        recentTerminalTicketsTruncated: terminalSummary.truncated,
        pendingAttentions,
        hasBlockingAttention,
        workspaceActiveTickets,
        workspacePendingAttentions,
        deliveredOutbox,
      },
    }
  }

  sampleRouterSessionUsage(options: { readonly surface: PoolKey; readonly clientSessionId: string; readonly transcriptPath?: string | null }): TokenUsageSummary | null {
    if (options.surface === 'codex-cli') {
      return readCodexRolloutUsage({ ...(options.transcriptPath ? { transcriptPath: options.transcriptPath } : {}), threadId: options.clientSessionId })
    }
    const brainDir = options.surface === 'agy-cli' ? join(homedir(), '.gemini', 'antigravity-cli', 'brain') : join(homedir(), '.gemini', 'antigravity', 'brain')
    return readAgyTranscriptUsage({ ...(options.transcriptPath ? { transcriptPath: options.transcriptPath } : {}), brainDir, conversationId: options.clientSessionId, source: options.surface })
  }

  reconcileStaleActiveRouterSessions(options?: { readonly startup?: boolean; readonly nowMs?: number }): void {
    const startup = options?.startup === true
    const parsedClock = Date.parse(this.clockFn())
    const nowMs = options?.nowMs ?? (Number.isFinite(parsedClock) ? parsedClock : Date.now())
    for (const row of this.domain.store.listRouterSessions()) {
      if (row.status !== 'active') continue
      if (!startup && this.residentRouter.hasActiveWindowTurn(row.surface, row.clientSessionId)) continue
      const updatedMs = Date.parse(row.updatedAt)
      if (startup || !Number.isFinite(updatedMs) || (nowMs - updatedMs) > ACTIVE_ROUTER_SESSION_TTL_MS) {
        this.domain.store.upsertRouterSession({ ...row, status: 'idle', updatedAt: row.updatedAt })
      }
    }
  }

  markWindowRouterSessionIdle(surface: PoolKey, clientSessionId: string): void {
    const existing = this.domain.store.getRouterSession(surface, clientSessionId)
    if (!existing || existing.status !== 'active') return
    this.domain.store.upsertRouterSession({ ...existing, status: 'idle', updatedAt: new Date().toISOString() })
    if (!this.isStopped()) this.drainOutbox()
  }

  refreshTranscriptUsagesThrottled(scheduleControls: () => void): void {
    const parsedClock = Date.parse(this.clockFn())
    const nowMs = Number.isFinite(parsedClock) ? parsedClock : Date.now()
    this.reconcileStaleActiveRouterSessions({ nowMs })
    const policy = this.domain.getAutoRoutePolicy()
    for (const row of this.domain.store.listRouterSessions()) {
      if (isPollutedInternalRouterSessionRow(row)) continue
      if (resolveSurfaceAutoRoute(policy, row.surface).effective === 'passthrough') continue
      if (this.directTurnSessions.has(`${row.surface}\0${row.clientSessionId}`)) continue
      if (row.status !== 'active' && !row.transcriptPath) continue
      if (row.status !== 'active') {
        const updatedMs = Date.parse(row.updatedAt)
        if (row.tokenUsage !== null && Number.isFinite(updatedMs) && (nowMs - updatedMs) > 60_000) continue
      }
      const key = `router:${row.surface}:${row.clientSessionId}`
      if (nowMs - (this.transcriptPollAt.get(key) ?? 0) < (row.status === 'active' ? 2000 : 30_000)) continue
      this.transcriptPollAt.set(key, nowMs)
      const cumulative = this.sampleRouterSessionUsage({ surface: row.surface, clientSessionId: row.clientSessionId, transcriptPath: row.transcriptPath })
      const selfUsage = subtractTokenUsage(cumulative, row.baselineUsage)
      if (selfUsage && !isSameTokenUsage(row.tokenUsage, selfUsage)) {
        this.domain.store.upsertRouterSession({ ...row, tokenUsage: selfUsage, updatedAt: new Date().toISOString() })
      }
    }
    for (const ticket of this.domain.store.listTicketIndices()) {
      const isActive = ticket.status === 'running' || ticket.status === 'waiting'
      const updatedMs = Date.parse(ticket.updatedAt)
      if (!isActive && !(Number.isFinite(updatedMs) && (nowMs - updatedMs) <= 300_000)) continue
      if (!ticket.activeAssignmentId) continue
      const handle = this.domain.store.getWorkerHandle(ticket.activeAssignmentId)
      if (!handle || handle.adapter !== 'agy-cli' || (!isActive && handle.tokenUsage !== null)) continue
      const key = `worker:${handle.assignmentId}:${handle.generation}`
      if (nowMs - (this.transcriptPollAt.get(key) ?? 0) < (isActive ? 2000 : 30_000)) continue
      this.transcriptPollAt.set(key, nowMs)
      const usage = readAgySessionTreeUsage({ brainDir: join(this.paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain'), conversationId: handle.hostSessionId, source: 'agy-cli' })
        ?? readAgySessionTreeUsage({ brainDir: join(homedir(), '.gemini', 'antigravity-cli', 'brain'), conversationId: handle.hostSessionId, source: 'agy-cli' })
      if (usage && !isSameTokenUsage(handle.tokenUsage, usage)) {
        const updated = this.domain.recordTokenUsage(handle.assignmentId, handle.generation, usage)
        if (updated) {
          this.drainOutbox()
          if (updated.status === 'pause_requested') scheduleControls()
        }
      }
    }
    if (this.transcriptPollAt.size > 500) {
      for (const [k, polledAt] of this.transcriptPollAt) {
        if (nowMs - polledAt > 120_000) this.transcriptPollAt.delete(k)
      }
    }
  }

  buildRouterSessionsSnapshot(
    allTickets: readonly TicketSummaryView[],
    filter?: { readonly surface?: PoolKey; readonly workspace?: string; readonly all?: boolean },
  ): {
    readonly allRouterSessions: RouterSessionView[]
    readonly filteredRouterSessions: RouterSessionView[]
    readonly routerSelfTokenUsage: TokenUsageSummary | null
    readonly workerPoolTokenUsage: TokenUsageSummary | null
    readonly watchdogTokenUsage: TokenUsageSummary | null
    readonly totalTokenUsage: TokenUsageSummary | null
  } {
    this.reconcileStaleActiveRouterSessions()
    const workerHostSessions = new Set(this.domain.store.listAllWorkerHostSessionIds(5000))
    const ticketsBySessionKey = new Map<string, TicketSummaryView[]>()
    for (const t of allTickets) {
      const k = `${t.surface}\0${t.clientSessionId}`
      const list = ticketsBySessionKey.get(k)
      if (list) list.push(t)
      else ticketsBySessionKey.set(k, [t])
    }
    const allRouterSessions: RouterSessionView[] = []
    const ledgerSelfUsages: Array<TokenUsageSummary | null> = []
    for (const row of this.domain.store.listRouterSessions()) {
      if (!row.clientSessionId || this.isInternalOrWorkerClientSession(row.clientSessionId) || workerHostSessions.has(row.clientSessionId) || isPollutedInternalRouterSessionRow(row)) continue
      ledgerSelfUsages.push(row.tokenUsage)
      const ownedTickets = ticketsBySessionKey.get(`${row.surface}\0${row.clientSessionId}`) ?? []
      const activeTicketCount = ownedTickets.filter(t => !['completed', 'cancelled', 'failed', 'paused'].includes(t.status)).length
      if (!(row.status === 'active' || activeTicketCount > 0)) continue
      const spawnedWorkerTokenUsage = aggregateTokenUsage(ownedTickets.map(t => t.tokenUsage))
      allRouterSessions.push({
        surface: row.surface,
        clientSessionId: row.clientSessionId,
        workspace: row.workspaceDir,
        status: row.status,
        title: row.title,
        selfTokenUsage: row.tokenUsage,
        spawnedWorkerTokenUsage,
        attributedTokenUsage: aggregateTokenUsage([row.tokenUsage, spawnedWorkerTokenUsage]),
        isPartial: row.tokenUsage === null && spawnedWorkerTokenUsage !== null,
        ticketIds: ownedTickets.map(t => t.id),
        activeTicketCount,
        updatedAt: row.updatedAt,
      })
    }
    const filteredRouterSessions = filter?.all
      ? allRouterSessions
      : allRouterSessions.filter(item => (filter?.surface === undefined || item.surface === filter.surface) && (filter?.workspace === undefined || item.workspace === filter.workspace))
    const routerSelfTokenUsage = this.residentRouter.hasHandledTurn() ? this.residentRouter.getTokenUsage() : aggregateTokenUsage(ledgerSelfUsages)
    const workerPoolTokenUsage = aggregateTokenUsage(allTickets.map(t => t.tokenUsage))
    const watchdogTokenUsage = aggregateWatchdogTokenUsage(this.domain.store)
    return {
      allRouterSessions,
      filteredRouterSessions,
      routerSelfTokenUsage,
      workerPoolTokenUsage,
      watchdogTokenUsage,
      totalTokenUsage: aggregateTokenUsage([routerSelfTokenUsage, workerPoolTokenUsage, watchdogTokenUsage]),
    }
  }
}
