/** @author Pjh */
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  NO_WORKSPACE_SCOPE,
  isNoWorkspace,
  parsePoolKey,
  type DeliveryStage,
  type PoolKey,
} from '../contracts.ts'
import { isAttentionDeferredForChannel } from '../event-attention-gate.ts'
import { listenInbox } from '../inbox.ts'

export interface AwaitOutboxContext {
  readonly parsed: {
    readonly flags: ReadonlyMap<string, string>
    readonly booleans: ReadonlySet<string>
    readonly positionals: readonly string[]
  }
  readonly conn: {
    readonly port: number
    readonly authToken: string
  }
  readonly parseIntFlag: (
    raw: string,
    flagName: string,
    bounds: { min: number; max?: number },
  ) => number
  readonly callRouterMcpTool: (
    conn: { readonly port: number; readonly authToken: string },
    toolName: string,
    toolArgs: Record<string, unknown>,
    surface?: PoolKey,
    clientSessionId?: string,
    workspace?: string,
    signal?: AbortSignal,
  ) => Promise<unknown>
}

export async function runAwaitOutboxCommand(ctx: AwaitOutboxContext): Promise<void> {
  const { parsed, conn, parseIntFlag, callRouterMcpTool } = ctx
  const sessionId = parsed.flags.get('--session')?.trim()
  const surfaceRaw = parsed.flags.get('--surface')?.trim()
  const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
  const noWorkspace = parsed.booleans.has('--no-workspace')
  const explicitWorkspace = parsed.flags.get('--workspace')?.trim()
  if (noWorkspace && explicitWorkspace) {
    throw new Error('--no-workspace 与 --workspace 不能同时使用')
  }
  const ticketRaw = parsed.flags.get('--ticket')?.trim()
  const ticketSet = ticketRaw
    ? new Set(ticketRaw.split(',').map(s => s.trim().toUpperCase()).filter(Boolean))
    : null
  const timeoutRaw = parsed.flags.get('--timeout')
  const timeoutSec = timeoutRaw !== undefined
    ? parseIntFlag(timeoutRaw, '--timeout', { min: 1, max: 3600 })
    : 600
  const terminalOrPaused = new Set(['completed', 'failed', 'cancelled', 'needs_reconcile', 'paused'])
  const effectiveSurface: PoolKey = surface ?? 'codex-cli'
  const effectiveSessionId = sessionId || 'default'
  const scopeSurface: PoolKey | undefined = surface ?? (sessionId ? effectiveSurface : undefined)
  type WaitTicket = {
    id?: string
    status?: string
    deliveryStage?: DeliveryStage
    workspace?: string
    surface?: string
    clientSessionId?: string
    summary?: string | null
    waitReason?: string | null
    title?: string
  }
  type WaitCandidate = {
    ticketId?: string
    title?: string
    workspace?: string
    heldByCaller?: boolean
  }
  type WaitAttention = {
    id?: string
    ticketId?: string
    assignmentId?: string
    prompt?: string
    workspace?: string
    ambiguous?: boolean
    ambiguousEventId?: string
    ambiguousCandidates?: readonly WaitCandidate[]
    ticket?: WaitTicket
    response?: { deferred?: boolean; deferredChannels?: readonly string[] } | null
  }
  type PendingOutboxEntry = { id: string; ticketId: string | null; workspace: string }

  const formatTicketLine = (t: WaitTicket) => {
    const id = String(t.id ?? '')
    const status = String(t.status ?? '')
    const stage = typeof t.deliveryStage === 'string'
      && (t.deliveryStage === 'pending_delivery' || t.deliveryStage === 'needs_reconcile' || t.deliveryStage === 'committed_unmerged' || t.deliveryStage === 'delivery_unconfirmed')
      ? `/${t.deliveryStage}`
      : ''
    const ws = String(t.workspace ?? '')
    const summary = String(t.summary ?? t.waitReason ?? t.title ?? '').replace(/\s+/g, ' ').slice(0, 160)
    return `[Super Agent Wakeup] ${id} (${status}${stage}) [${ws}]: ${summary}`
  }
  const isAmbiguousAttention = (a: WaitAttention): boolean =>
    a.ambiguous === true || String(a.assignmentId ?? '').startsWith('ambiguous-event:')
  const isDeferredForWaiter = (a: WaitAttention): boolean =>
    isAttentionDeferredForChannel(a, scopeSurface && sessionId ? { surface: scopeSurface, clientSessionId: sessionId } : null)
  const formatAttentionLine = (a: WaitAttention, matchedCandidates?: readonly WaitCandidate[]) => {
    const id = String(a.id ?? '')
    if (isAmbiguousAttention(a) && matchedCandidates?.length) {
      const leadId = String(matchedCandidates[0]?.ticketId ?? '')
      const totalVisible = Array.isArray(a.ambiguousCandidates) ? a.ambiguousCandidates.length : 0
      const eventId = String(a.ambiguousEventId ?? String(a.assignmentId ?? '').replace(/^ambiguous-event:/, ''))
      const safePrompt = totalVisible > matchedCandidates.length
        ? `[多义事件待澄清] event:${eventId} 涉及当前有权候选工单 (${matchedCandidates.map(c => String(c.ticketId ?? '')).join(', ')})，请确认目标工单或暂缓/忽略`
        : String(a.prompt ?? '')
      return `[Super Agent Wakeup] ${leadId} (attention:${id}): ${safePrompt.replace(/\s+/g, ' ').slice(0, 160)}`
    }
    const ticketId = String(a.ticketId ?? '')
    const prompt = String(a.prompt ?? '').replace(/\s+/g, ' ').slice(0, 160)
    return `[Super Agent Wakeup] ${ticketId} (attention:${id}): ${prompt}`
  }
  const normalizeWs = (raw: string): string => {
    const resolved = resolve(raw)
    return existsSync(resolved) ? realpathSync(resolved) : resolved
  }
  const explicitScopeWorkspace = noWorkspace
    ? NO_WORKSPACE_SCOPE
    : explicitWorkspace
      ? normalizeWs(explicitWorkspace)
      : null
  let workspaceDomain: 'any' | 'physical' | 'no-workspace' = 'any'
  const matchesWorkspaceDomain = (ws: string): boolean => {
    if (workspaceDomain === 'physical') return !isNoWorkspace(ws)
    if (workspaceDomain === 'no-workspace') return isNoWorkspace(ws)
    return true
  }
  const matchesScope = (item: WaitTicket): boolean => {
    if (sessionId && item.clientSessionId !== sessionId) return false
    if (scopeSurface && item.surface !== scopeSurface) return false
    if (explicitScopeWorkspace && item.workspace !== explicitScopeWorkspace) return false
    if (!matchesWorkspaceDomain(String(item.workspace ?? ''))) return false
    return !ticketSet?.size || ticketSet.has(String(item.id ?? '').toUpperCase())
  }
  const watched = new Set<string>(ticketSet ?? [])
  let activeWatchedIds: string[] = []
  const matchAttentionCandidates = (
    a: WaitAttention,
    scopeById: Map<string, WaitTicket>,
    ids: Set<string>,
  ): WaitCandidate[] => {
    if (isDeferredForWaiter(a)) return []
    if (isAmbiguousAttention(a)) {
      const candidates = Array.isArray(a.ambiguousCandidates) ? a.ambiguousCandidates : []
      return candidates.filter(c => {
        const cid = String(c.ticketId ?? '').toUpperCase()
        if (!cid || !scopeById.has(cid)) return false
        if (sessionId && c.heldByCaller === false) return false
        if (ticketSet?.size && !ids.has(cid)) return false
        return true
      })
    }
    const tid = String(a.ticketId ?? '').toUpperCase()
    if (!tid || !ids.has(tid)) return []
    const host = scopeById.get(tid)
    if (!host) return []
    if (a.ticket && !matchesScope(a.ticket)) return []
    return [{ ticketId: tid, title: host.title, workspace: host.workspace }]
  }
  const fetchStatusSnapshot = async (signal?: AbortSignal) => {
    const statusArgs = explicitScopeWorkspace
      ? { ...(scopeSurface ? { surface: scopeSurface } : {}), workspace: explicitScopeWorkspace }
      : scopeSurface
        ? { surface: scopeSurface }
        : { all: true }
    return await callRouterMcpTool(
      conn,
      'sa_status',
      statusArgs,
      scopeSurface,
      sessionId,
      explicitScopeWorkspace ?? undefined,
      signal,
    ) as { tickets?: WaitTicket[]; attentions?: WaitAttention[] }
  }
  const fetchPendingOutbox = async (
    tickets: readonly WaitTicket[],
    signal?: AbortSignal,
  ): Promise<PendingOutboxEntry[]> => {
    if (ticketSet?.size || !sessionId || !scopeSurface) return []
    const scopeTickets = tickets.filter(matchesScope)
    const queryWorkspaces = explicitScopeWorkspace
      ? [explicitScopeWorkspace]
      : (() => {
          const unique = [...new Set(
            scopeTickets
              .map(t => (typeof t.workspace === 'string' && t.workspace.trim() ? t.workspace.trim() : ''))
              .filter(ws => ws && matchesWorkspaceDomain(ws)),
          )]
          if (unique.length > 0) return unique
          const fallbackWs = workspaceDomain === 'no-workspace' ? NO_WORKSPACE_SCOPE : normalizeWs(process.cwd())
          return matchesWorkspaceDomain(fallbackWs) ? [fallbackWs] : []
        })()
    const settled = await Promise.allSettled(queryWorkspaces.map(async ws => {
      const res = await callRouterMcpTool(
        conn,
        'sa_read',
        { ref: 'outbox:pending' },
        scopeSurface,
        sessionId,
        ws,
        signal,
      ) as { items?: Array<{ id?: string; ticketId?: string | null; workspace?: string | null }> }
      const out: PendingOutboxEntry[] = []
      for (const item of res?.items ?? []) {
        const id = typeof item?.id === 'string' ? item.id : ''
        if (!id) continue
        const ticketId = typeof item?.ticketId === 'string' && item.ticketId.trim()
          ? item.ticketId.trim().toUpperCase()
          : null
        const itemWs = typeof item?.workspace === 'string' && item.workspace.trim()
          ? item.workspace.trim()
          : ws
        if (itemWs !== ws || !matchesWorkspaceDomain(itemWs)) continue
        out.push({ id, ticketId, workspace: itemWs })
      }
      return out
    }))
    const entries: PendingOutboxEntry[] = []
    for (const r of settled) {
      if (r.status === 'fulfilled') entries.push(...r.value)
    }
    return entries
  }
  const observe = (
    items: readonly WaitTicket[],
    attentions: readonly WaitAttention[],
    pendingOutbox: readonly PendingOutboxEntry[],
  ): string | undefined => {
    const scope = items.filter(matchesScope)
    const scopeById = new Map<string, WaitTicket>(scope.map(t => [String(t.id ?? '').toUpperCase(), t]))
    const pendingTicketIds = new Set<string>()
    for (const entry of pendingOutbox) {
      if (entry.ticketId && scopeById.has(entry.ticketId)) pendingTicketIds.add(entry.ticketId)
    }
    if (!ticketSet?.size) {
      const hadWatched = watched.size > 0
      for (const id of [...watched]) {
        if (!scopeById.has(id)) watched.delete(id)
      }
      for (const ticket of scope) {
        const tid = String(ticket.id ?? '').toUpperCase()
        if (!tid) continue
        if (!terminalOrPaused.has(String(ticket.status ?? '')) || pendingTicketIds.has(tid)) watched.add(tid)
      }
      for (const a of attentions) {
        if (isDeferredForWaiter(a) || isAmbiguousAttention(a)) continue
        const tid = String(a.ticketId ?? '').toUpperCase()
        if (tid && scopeById.has(tid)) watched.add(tid)
      }
      if (hadWatched && watched.size === 0 && !attentions.some(a => matchAttentionCandidates(a, scopeById, watched).length > 0)) {
        return '[Super Agent Wakeup] 已无当前窗口归属的在途工作'
      }
    }
    for (const a of attentions) {
      const matched = matchAttentionCandidates(a, scopeById, watched)
      if (matched.length > 0) return formatAttentionLine(a, matched)
    }
    if (!watched.size) {
      for (const ticket of scope) {
        const tid = String(ticket.id ?? '').toUpperCase()
        if (tid) watched.add(tid)
      }
    }
    const batch = scope.filter(t => watched.has(String(t.id ?? '').toUpperCase()))
    if (batch.length && batch.length === watched.size && batch.every(t => terminalOrPaused.has(String(t.status ?? '')))) {
      activeWatchedIds = []
      return batch.map(formatTicketLine).join('\n')
    }
    activeWatchedIds = batch
      .filter(t => !terminalOrPaused.has(String(t.status ?? '')))
      .map(t => String(t.id ?? '').toUpperCase())
      .filter(Boolean)
    return undefined
  }
  const before = await fetchStatusSnapshot()
  if (!explicitScopeWorkspace && !ticketSet?.size) {
    const initialScope = (before.tickets ?? []).filter(matchesScope)
    const activeInitial = initialScope.filter(t => !terminalOrPaused.has(String(t.status ?? '')))
    const domainBasis = activeInitial.length ? activeInitial : initialScope
    if (domainBasis.some(t => !isNoWorkspace(String(t.workspace ?? '')))) {
      workspaceDomain = 'physical'
    } else if (domainBasis.length > 0) {
      workspaceDomain = 'no-workspace'
    }
  }
  const beforePending = await fetchPendingOutbox(before.tickets ?? [])
  const ready = observe(before.tickets ?? [], before.attentions ?? [], beforePending)
  if (ready) {
    process.stdout.write(ready + '\n')
    return
  }

  const inferredWorkspaces = explicitScopeWorkspace
    ? [explicitScopeWorkspace]
    : (() => {
        const scopedTickets = (before.tickets ?? []).filter(matchesScope)
        const scopeById = new Map<string, WaitTicket>(scopedTickets.map(t => [String(t.id ?? '').toUpperCase(), t]))
        const sourceTickets = watched.size > 0
          ? scopedTickets.filter(t => watched.has(String(t.id ?? '').toUpperCase()))
          : scopedTickets
        const wsSet = new Set<string>()
        const addWs = (raw: unknown) => {
          if (typeof raw !== 'string' || !raw.trim()) return
          const ws = raw.trim()
          if (!matchesWorkspaceDomain(ws)) return
          wsSet.add(ws)
        }
        for (const t of sourceTickets) addWs(t.workspace)
        for (const entry of beforePending) {
          if (!entry.ticketId || scopeById.has(entry.ticketId)) addWs(entry.workspace)
        }
        const unique = [...wsSet]
        if (unique.length > 0) return unique
        return [workspaceDomain === 'no-workspace' ? NO_WORKSPACE_SCOPE : normalizeWs(process.cwd())]
      })()

  const controller = new AbortController()
  let outputLine: string | undefined
  const deadlineMs = Date.now() + timeoutSec * 1000
  const timer = setTimeout(() => {
    if (outputLine === undefined) outputLine = '[Super Agent Wakeup] timeout'
    controller.abort()
  }, timeoutSec * 1000)

  let recheckRunning: Promise<void> | null = null
  let recheckPending = false
  let pendingTriggerItems: Array<{ ticketId?: string | null }> = []
  const runRecheckOnce = async (): Promise<void> => {
    if (outputLine !== undefined || controller.signal.aborted) return
    const triggerItems = pendingTriggerItems
    pendingTriggerItems = []
    const latest = await fetchStatusSnapshot(controller.signal)
    if (outputLine !== undefined || controller.signal.aborted) return
    const latestPending = await fetchPendingOutbox(latest.tickets ?? [], controller.signal)
    if (outputLine !== undefined || controller.signal.aborted) return
    const result = observe(latest.tickets ?? [], latest.attentions ?? [], latestPending)
    if (result) {
      outputLine = result
      controller.abort()
      return
    }
    if (ticketSet?.size && triggerItems.some(i => i.ticketId && ticketSet.has(i.ticketId.toUpperCase()))) {
      const matched = (latest.tickets ?? []).filter(t =>
        matchesScope(t)
        && ticketSet.has(String(t.id ?? '').toUpperCase())
        && terminalOrPaused.has(String(t.status ?? '')),
      )
      if (matched.length === ticketSet.size) {
        outputLine = matched.map(formatTicketLine).join('\n')
        controller.abort()
      }
    }
  }
  const recheck = (items?: ReadonlyArray<{ ticketId?: string | null }>): Promise<void> => {
    if (items?.length) pendingTriggerItems.push(...items)
    recheckPending = true
    if (recheckRunning) return recheckRunning
    recheckRunning = (async () => {
      try {
        while (recheckPending && outputLine === undefined && !controller.signal.aborted) {
          recheckPending = false
          await runRecheckOnce()
        }
      } catch (error) {
        if (!controller.signal.aborted) throw error
      } finally {
        recheckRunning = null
      }
    })()
    return recheckRunning
  }

  const waitForStatusChanges = async (): Promise<void> => {
    const seenImmediateKeys = new Set<string>()
    while (outputLine === undefined && !controller.signal.aborted) {
      if (recheckRunning) await recheckRunning.catch(() => {})
      if (outputLine !== undefined || controller.signal.aborted) break
      const targetIds = [...activeWatchedIds]
      if (targetIds.length === 0) break
      const remainingMs = deadlineMs - Date.now()
      if (remainingMs < 100) break
      const waitKey = targetIds.join(',')
      if (seenImmediateKeys.has(waitKey)) break
      let waitRes: { wokenBy?: string } | undefined
      try {
        const waitArgs: Record<string, unknown> = {
          ticketIds: targetIds,
          timeoutMs: Math.min(120_000, remainingMs),
          ...(sessionId && scopeSurface ? { surface: scopeSurface, clientSessionId: sessionId } : {}),
        }
        waitRes = await callRouterMcpTool(
          conn,
          'sa_wait',
          waitArgs,
          sessionId ? scopeSurface : undefined,
          sessionId,
          explicitScopeWorkspace ?? undefined,
          controller.signal,
        ) as { wokenBy?: string }
      } catch {
        break
      }
      if (outputLine !== undefined || controller.signal.aborted) break
      const wokenBy = waitRes?.wokenBy
      if (wokenBy === 'daemon_stopping' || wokenBy === 'cancelled') break
      await recheck().catch(() => {})
      if (outputLine !== undefined || controller.signal.aborted) break
      if (wokenBy !== 'timeout') {
        const nextKey = activeWatchedIds.join(',')
        if (activeWatchedIds.length === 0 || nextKey === waitKey) break
        seenImmediateKeys.add(waitKey)
      }
    }
  }

  try {
    await Promise.all([
      ...inferredWorkspaces.map(listenWorkspace => listenInbox({
        surface: effectiveSurface,
        clientSessionId: effectiveSessionId,
        workspace: listenWorkspace,
        once: false,
        signal: controller.signal,
        connect: () => conn,
        display: async items => {
          if (outputLine !== undefined || controller.signal.aborted) return null
          await recheck(items)
          return null
        },
      })),
      waitForStatusChanges(),
    ])
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  if (outputLine) {
    process.stdout.write(`${outputLine}\n`)
  }
}
