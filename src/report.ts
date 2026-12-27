import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isPoolKey, type PoolKey } from './contracts.ts'
import { deriveCompletedDeliveryStage, extractForgeResultFromEvidence, extractWorkspaceInspectionFromEvidence, type ForgeResultSnapshot, type LocalDeliveryRecord } from './delivery-truth.ts'
import { classifyFailureReason, computeNonCachedTokens, computePercentile, createEmptySurfaceBucket, extractUsageBreakdown, finalizeSurfaceBucket, isAttentionApprovalDeniedOrExpired, isLostReadOnlyResult, isModelRecordUnconfirmed, isSystemPauseReason, isTempTestWorkspace, parseReportDurationMs } from './report-metrics.ts'
import { isCanarySessionOrWorkspace } from './worktree-lifecycle.ts'

export interface SurfaceStats {
  readonly total: number
  readonly completed: number
  readonly failed: number
  readonly cancelled: number
  readonly paused: number
  readonly active: number
  readonly completionRate: number | null
  readonly modelUnconfirmedCompletions: number
  readonly verifiedDeliveries: number
  readonly committedUnmergedCompletions: number
  readonly unconfirmedDeliveries: number
  readonly verifiedDeliveryRate: number | null
}

export interface ReadinessCheck {
  readonly id: string
  readonly label: string
  readonly passed: boolean
  readonly actual: string
  readonly threshold: string
}

export interface LedgerReport {
  readonly window: {
    readonly since: string
    readonly sinceIso: string | null
    readonly generatedAt: string
    readonly surfaceFilter: PoolKey | null
    readonly totalTickets: number
  }
  readonly bySurface: Readonly<Record<string, SurfaceStats>>
  readonly bySurfaceAndMode: Readonly<Record<string, SurfaceStats>>
  readonly failureReasons: Readonly<Record<string, number>>
  readonly approvals: {
    readonly totalAttentions: number
    readonly approvalCount: number
    readonly deniedOrExpiredCount: number
    readonly avgApprovalsPerTicket: number
  }
  readonly usage: {
    readonly totalTokens: number
    readonly nonCachedTokens: number
    readonly cacheHitRate: number
    readonly avgTokensPerTicket: number
    readonly maxTokensPerTicket: number
    readonly avgDurationMs: number | null
    readonly avgActiveDurationMs: number | null
    readonly p95DurationMs: number | null
    readonly maxDurationMs: number | null
  }
  readonly mainDirWrites: number
  readonly readonlyDirtyCount: number
  readonly budgetBreaches: number
  readonly cancelledAfterSystemPause: number
  readonly lostResults: number
  readonly verifiedDeliveries: number
  readonly committedUnmergedCompletions: number
  readonly unconfirmedDeliveries: number
  readonly outbox: {
    readonly pendingCount: number
    readonly globalStalePendingCount: number
    readonly expiredCount: number
    readonly oldestPendingAgeMs: number | null
    readonly medianFirstReceiptLatencyMs: number | null
    readonly p95FirstReceiptLatencyMs: number | null
  }
  readonly hygiene: {
    readonly testSessionPollutionCount: number
    readonly excludedCanaryTickets: number
  }
  readonly readinessGate: {
    readonly status: 'pass' | 'fail' | 'insufficient_data'
    readonly minSamples: number
    readonly checks: readonly ReadinessCheck[]
  }
}

export interface GenerateLedgerReportOptions {
  readonly dbPath: string
  readonly since?: string
  readonly surface?: PoolKey | null
  readonly includeCanary?: boolean
  readonly now?: () => string
  readonly minSamples?: number
  readonly minCompletionRate?: number
  readonly maxMainDirWrites?: number
  readonly maxAvgApprovalsPerTicket?: number
}

export function parseDurationMs(raw: string): number | null {
  return parseReportDurationMs(raw)
}

function resolveSinceIso(since: string | undefined, nowMs: number): { readonly label: string; readonly iso: string | null } {
  const trimmed = since?.trim() || 'all'
  if (trimmed.toLowerCase() === 'all') return { label: 'all', iso: null }
  const durMs = parseReportDurationMs(trimmed)
  if (durMs !== null) return { label: trimmed, iso: new Date(Math.max(0, nowMs - durMs)).toISOString() }
  const parsedMs = Date.parse(trimmed)
  if (!Number.isNaN(parsedMs)) return { label: trimmed, iso: new Date(parsedMs).toISOString() }
  throw new Error(`无法解析 --since 参数: ${since}（支持 24h、7d、14d、30m、all 或 ISO 时间）`)
}

function isCanaryTicket(row: Record<string, unknown>): boolean {
  return isCanarySessionOrWorkspace(String(row.client_session_id ?? ''), String(row.workspace_dir ?? '').replaceAll('\\', '/'))
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName)
  return Boolean(row)
}

function parseJsonSafe(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function generateLedgerReport(options: GenerateLedgerReportOptions): LedgerReport {
  const nowIso = (options.now ?? (() => new Date().toISOString()))()
  const nowMs = Date.parse(nowIso)
  const { label: sinceLabel, iso: sinceIso } = resolveSinceIso(options.since, nowMs)
  const surfaceFilter = options.surface && isPoolKey(options.surface) ? options.surface : null
  const minSamples = options.minSamples ?? 10
  const minCompletionRate = options.minCompletionRate ?? 0.8
  const maxMainDirWrites = options.maxMainDirWrites ?? 0
  const maxAvgApprovalsPerTicket = options.maxAvgApprovalsPerTicket ?? 1.0

  if (!existsSync(options.dbPath)) {
    return {
      window: { since: sinceLabel, sinceIso, generatedAt: nowIso, surfaceFilter, totalTickets: 0 },
      bySurface: {},
      bySurfaceAndMode: {},
      failureReasons: {},
      approvals: { totalAttentions: 0, approvalCount: 0, deniedOrExpiredCount: 0, avgApprovalsPerTicket: 0 },
      usage: { totalTokens: 0, nonCachedTokens: 0, cacheHitRate: 0, avgTokensPerTicket: 0, maxTokensPerTicket: 0, avgDurationMs: null, avgActiveDurationMs: null, p95DurationMs: null, maxDurationMs: null },
      mainDirWrites: 0,
      readonlyDirtyCount: 0,
      budgetBreaches: 0,
      cancelledAfterSystemPause: 0,
      lostResults: 0,
      verifiedDeliveries: 0,
      committedUnmergedCompletions: 0,
      unconfirmedDeliveries: 0,
      outbox: { pendingCount: 0, globalStalePendingCount: 0, expiredCount: 0, oldestPendingAgeMs: null, medianFirstReceiptLatencyMs: null, p95FirstReceiptLatencyMs: null },
      hygiene: { testSessionPollutionCount: 0, excludedCanaryTickets: 0 },
      readinessGate: { status: 'insufficient_data', minSamples, checks: [] },
    }
  }

  const db = new DatabaseSync(options.dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 3000;')
    const hasTickets = tableExists(db, 'sa_ticket_index')
    if (!hasTickets) throw new Error(`账本库缺少核心表 sa_ticket_index: ${options.dbPath}`)
    const hasHandles = tableExists(db, 'sa_worker_handle')
    const hasAttentions = tableExists(db, 'sa_attention')
    const hasOutbox = tableExists(db, 'sa_outbox')
    const hasRouterSessions = tableExists(db, 'sa_router_session')
    const hasAggregate = tableExists(db, 'sa_aggregate')

    const ticketClauses: string[] = []
    const ticketParams: string[] = []
    if (sinceIso) {
      ticketClauses.push('created_at >= ?')
      ticketParams.push(sinceIso)
    }
    if (surfaceFilter) {
      ticketClauses.push('surface = ?')
      ticketParams.push(surfaceFilter)
    }
    const ticketWhere = ticketClauses.length ? `WHERE ${ticketClauses.join(' AND ')}` : ''
    const ticketCols = hasTickets ? (db.prepare('PRAGMA table_info(sa_ticket_index)').all() as Array<{ name?: string }>) : []
    const hasClientSessionCol = ticketCols.some(c => c.name === 'client_session_id')
    const hasCoreIdCol = ticketCols.some(c => c.name === 'core_id')
    const hasIsolateCol = ticketCols.some(c => c.name === 'isolate_worktree')
    const hasGitModeCol = ticketCols.some(c => c.name === 'git_delivery_mode')
    const hasLatestReportCol = ticketCols.some(c => c.name === 'latest_report_id')
    const extraClient = hasClientSessionCol ? ', client_session_id' : ''
    const extraCore = hasCoreIdCol ? ', core_id' : ''
    const extraIsolate = hasIsolateCol ? ', isolate_worktree' : ''
    const extraGitMode = hasGitModeCol ? ', git_delivery_mode' : ''
    const extraLatestReport = hasLatestReportCol ? ', latest_report_id' : ''
    const rawTickets = db.prepare(`SELECT id, surface, access_mode, workspace_dir, status, wait_reason, summary, created_at, updated_at, active_assignment_id, active_generation${extraClient}${extraCore}${extraIsolate}${extraGitMode}${extraLatestReport} FROM sa_ticket_index ${ticketWhere}`).all(...ticketParams) as Array<Record<string, unknown>>
    const excludedCanaryTickets = new Set<string>()
    const canaryOutboxRefs = new Set<string>()
    const recordCanaryRef = (row: Record<string, unknown>): void => {
      canaryOutboxRefs.add(String(row.id))
      if (hasCoreIdCol && typeof row.core_id === 'string' && row.core_id.trim()) canaryOutboxRefs.add(row.core_id.trim())
    }
    if (!options.includeCanary && hasTickets) {
      const allRows = db.prepare(`SELECT id, workspace_dir, summary, wait_reason${extraClient}${extraCore} FROM sa_ticket_index`).all() as Array<Record<string, unknown>>
      for (const row of allRows) {
        if (isCanaryTicket(row)) recordCanaryRef(row)
      }
    }
    const tickets = options.includeCanary ? rawTickets : rawTickets.filter(t => {
      if (!isCanaryTicket(t)) return true
      excludedCanaryTickets.add(String(t.id))
      recordCanaryRef(t)
      return false
    })

    const ticketIds = new Set(tickets.map(t => String(t.id)))
    const coreIdToTicketId = new Map<string, string>()
    if (hasCoreIdCol) {
      for (const t of tickets) {
        if (typeof t.core_id === 'string' && t.core_id.trim()) coreIdToTicketId.set(t.core_id.trim(), String(t.id))
      }
    }
    const ticketMap = new Map(tickets.map(t => [String(t.id), t]))

    const modelProofByKey = new Map<string, Record<string, unknown>>()
    const budgetBreachTickets = new Set<string>()
    const watchdogAnomalyTickets = new Set<string>()
    const reportDraftTickets = new Set<string>()
    const deliveryAuditByOutbox = new Map<string, Record<string, unknown>>()
    const localDeliveryByTicket = new Map<string, LocalDeliveryRecord>()
    const worktreeBaseByTicket = new Map<string, string | null>()
    const forgeResultByKey = new Map<string, ForgeResultSnapshot>()
    const reportDocById = new Map<string, { accepted?: boolean; summary?: string }>()
    const evidenceByReportId = new Map<string, unknown>()
    if (hasAggregate) {
      for (const row of db.prepare("SELECT kind, id, value FROM sa_aggregate WHERE kind IN ('assignment_model','budget_breach','watchdog_anomaly','report_draft','delivery_audit','local_delivery','worktree','forge_result','report','evidence')").all() as Array<{ kind: string; id: string; value: string }>) {
        if (row.kind === 'budget_breach') { if (ticketIds.has(row.id)) budgetBreachTickets.add(row.id); continue }
        const parsed = parseJsonSafe(row.value)
        if (!parsed && row.kind !== 'evidence') continue
        if (row.kind === 'assignment_model' && parsed) modelProofByKey.set(row.id, parsed)
        else if (row.kind === 'watchdog_anomaly' && parsed) { const tid = typeof parsed.ticketId === 'string' ? parsed.ticketId : row.id.split(':')[0] ?? ''; if (tid && ticketIds.has(tid)) watchdogAnomalyTickets.add(tid) }
        else if (row.kind === 'report_draft' && parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) reportDraftTickets.add(row.id)
        else if (row.kind === 'delivery_audit' && parsed) deliveryAuditByOutbox.set(row.id, parsed)
        else if (row.kind === 'local_delivery' && parsed) localDeliveryByTicket.set(row.id, parsed as unknown as LocalDeliveryRecord)
        else if (row.kind === 'worktree' && parsed) worktreeBaseByTicket.set(row.id, typeof parsed.baseCommit === 'string' ? parsed.baseCommit : null)
        else if (row.kind === 'forge_result' && parsed) forgeResultByKey.set(row.id, parsed as unknown as ForgeResultSnapshot)
        else if (row.kind === 'report' && parsed) reportDocById.set(row.id, { accepted: typeof parsed.accepted === 'boolean' ? parsed.accepted : undefined, summary: typeof parsed.summary === 'string' ? parsed.summary : undefined })
        else if (row.kind === 'evidence') { try { evidenceByReportId.set(row.id, JSON.parse(row.value)) } catch {} }
      }
    }

    const handleCols = hasHandles ? (db.prepare('PRAGMA table_info(sa_worker_handle)').all() as Array<{ name?: string }>) : []
    const hasUsageCol = handleCols.some(c => c.name === 'usage_json')
    const handles = hasHandles
      ? (db.prepare(`SELECT assignment_id, ticket_id, generation, workspace_dir${hasUsageCol ? ', usage_json' : ''}, started_at, ended_at FROM sa_worker_handle`).all() as Array<Record<string, unknown>>)
      : []
    const tokensByTicket = new Map<string, number>()
    const nonCachedByTicket = new Map<string, number>()
    const inputByTicket = new Map<string, number>()
    const cachedByTicket = new Map<string, number>()
    const activeDurations: number[] = []
    const mainDirWriteTickets = new Set<string>()
    for (const h of handles) {
      const tid = String(h.ticket_id)
      const ticket = ticketMap.get(tid)
      if (!ticket) continue
      const u = extractUsageBreakdown(parseJsonSafe(typeof h.usage_json === 'string' ? h.usage_json : null))
      tokensByTicket.set(tid, (tokensByTicket.get(tid) ?? 0) + u.totalTokens)
      nonCachedByTicket.set(tid, (nonCachedByTicket.get(tid) ?? 0) + computeNonCachedTokens(u))
      inputByTicket.set(tid, (inputByTicket.get(tid) ?? 0) + u.inputTokens)
      cachedByTicket.set(tid, (cachedByTicket.get(tid) ?? 0) + u.cachedInputTokens)
      const hs = Date.parse(String(h.started_at ?? ''))
      const he = Date.parse(String(h.ended_at ?? ''))
      if (!Number.isNaN(hs) && !Number.isNaN(he) && he >= hs) activeDurations.push(he - hs)
      if (String(ticket.access_mode) === 'write') {
        const handleWs = String(h.workspace_dir ?? '')
        const ticketWs = String(ticket.workspace_dir ?? '')
        if (handleWs && ticketWs && handleWs === ticketWs && !handleWs.includes('/worktrees/')) {
          mainDirWriteTickets.add(tid)
        }
      }
    }

    const bySurfaceRaw: Record<string, ReturnType<typeof createEmptySurfaceBucket>> = {}
    const bySurfaceModeRaw: Record<string, ReturnType<typeof createEmptySurfaceBucket>> = {}
    const failureReasons: Record<string, number> = {}
    const durations: number[] = []
    let readonlyDirtyCount = 0
    let lostResults = 0
    let cancelledAfterSystemPause = 0
    let totalCompleted = 0
    let totalTerminal = 0
    let totalVerifiedDeliveries = 0
    let totalCommittedUnmerged = 0
    let totalUnconfirmedDeliveries = 0

    for (const t of tickets) {
      const tid = String(t.id)
      const surface = String(t.surface)
      const mode = String(t.access_mode)
      const status = String(t.status)
      const waitReason = typeof t.wait_reason === 'string' ? t.wait_reason : ''
      const summary = typeof t.summary === 'string' ? t.summary : ''
      const keySM = `${surface}:${mode}`
      const sBucket = (bySurfaceRaw[surface] ??= createEmptySurfaceBucket())
      const smBucket = (bySurfaceModeRaw[keySM] ??= createEmptySurfaceBucket())
      sBucket.total++
      smBucket.total++

      if (status === 'completed') {
        sBucket.completed++
        smBucket.completed++
        totalCompleted++
        totalTerminal++
        const activeAsgn = typeof t.active_assignment_id === 'string' ? t.active_assignment_id : ''
        const gen = Number(t.active_generation ?? 0)
        const modelRec = activeAsgn ? modelProofByKey.get(`${activeAsgn}:${gen}`) : undefined
        const unconfirmedModel = isModelRecordUnconfirmed(modelRec)
        if (unconfirmedModel) {
          sBucket.modelUnconfirmedCompletions++
          smBucket.modelUnconfirmedCompletions++
        }
        const repId = typeof t.latest_report_id === 'string' ? t.latest_report_id : null
        const repDoc = repId ? reportDocById.get(repId) : undefined
        const repEv = repId ? evidenceByReportId.get(repId) : undefined
        const forgeDoc = activeAsgn ? forgeResultByKey.get(`${activeAsgn}:${gen}`) : undefined
        const stage = deriveCompletedDeliveryStage({
          accessMode: mode,
          gitDeliveryMode: typeof t.git_delivery_mode === 'string' ? t.git_delivery_mode : 'local_only',
          isolateWorktree: t.isolate_worktree === 1 || t.isolate_worktree === true,
          latestReportId: repId,
          reportAccepted: repDoc?.accepted,
          reportSummary: repDoc?.summary,
          ticketSummary: summary,
          hasWorktree: worktreeBaseByTicket.has(tid),
          worktreeBaseCommit: worktreeBaseByTicket.get(tid) ?? null,
          localDelivery: localDeliveryByTicket.get(tid) ?? null,
          forgeResult: forgeDoc ?? extractForgeResultFromEvidence(repEv),
          workspaceInspection: extractWorkspaceInspectionFromEvidence(repEv),
        })
        if (stage === 'committed_unmerged') {
          sBucket.committedUnmergedCompletions++; smBucket.committedUnmergedCompletions++; totalCommittedUnmerged++
        } else if (stage === 'delivery_unconfirmed') {
          sBucket.unconfirmedDeliveries++; smBucket.unconfirmedDeliveries++; totalUnconfirmedDeliveries++
        } else if (!unconfirmedModel) {
          sBucket.verifiedDeliveries++; smBucket.verifiedDeliveries++; totalVerifiedDeliveries++
        }
      } else if (status === 'failed') {
        sBucket.failed++
        smBucket.failed++
        totalTerminal++
        const reasonClass = classifyFailureReason(`${waitReason} ${summary}`)
        failureReasons[reasonClass] = (failureReasons[reasonClass] ?? 0) + 1
        if (reasonClass === 'readonly_dirty') readonlyDirtyCount++
        if (isLostReadOnlyResult({ accessMode: mode, reasonClass, latestReportId: t.latest_report_id, hasReportDraft: reportDraftTickets.has(tid) })) lostResults++
      } else if (status === 'cancelled') {
        sBucket.cancelled++
        smBucket.cancelled++
        totalTerminal++
        if (budgetBreachTickets.has(tid) || watchdogAnomalyTickets.has(tid) || isSystemPauseReason(waitReason)) cancelledAfterSystemPause++
      } else if (status === 'paused') {
        sBucket.paused++
        smBucket.paused++
      } else {
        sBucket.active++
        smBucket.active++
        if (waitReason.includes('只读工单期间检测到主目录变更')) readonlyDirtyCount++
      }

      const startMs = Date.parse(String(t.created_at))
      const endMs = Date.parse(String(t.updated_at))
      if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs >= startMs && ['completed', 'failed', 'cancelled', 'paused'].includes(status)) {
        durations.push(endMs - startMs)
      }
    }

    const bySurface: Record<string, SurfaceStats> = {}
    for (const [k, v] of Object.entries(bySurfaceRaw)) bySurface[k] = finalizeSurfaceBucket(v)
    const bySurfaceAndMode: Record<string, SurfaceStats> = {}
    for (const [k, v] of Object.entries(bySurfaceModeRaw)) bySurfaceAndMode[k] = finalizeSurfaceBucket(v)

    let totalAttentions = 0
    let approvalCount = 0
    let deniedOrExpiredCount = 0
    if (hasAttentions) {
      const attCols = db.prepare('PRAGMA table_info(sa_attention)').all() as Array<{ name?: string }>
      const hasResponseCol = attCols.some(c => c.name === 'response_json')
      const hasDecisionCol = attCols.some(c => c.name === 'decision_json')
      const extraAttCols = `${hasResponseCol ? ', response_json' : ''}${hasDecisionCol ? ', decision_json' : ''}`
      const attRows = db.prepare(`SELECT ticket_id, kind, status${extraAttCols} FROM sa_attention`).all() as Array<Record<string, unknown>>
      for (const a of attRows) {
        if (!ticketIds.has(String(a.ticket_id))) continue
        totalAttentions++
        if (String(a.kind) === 'approval') approvalCount++
        if (isAttentionApprovalDeniedOrExpired(a)) deniedOrExpiredCount++
      }
    }

    const tokenValues = [...ticketIds].map(tid => tokensByTicket.get(tid) ?? 0)
    const totalTokens = tokenValues.reduce((acc, v) => acc + v, 0)
    const nonCachedTokens = [...ticketIds].reduce((acc, tid) => acc + (nonCachedByTicket.get(tid) ?? 0), 0)
    const totalInput = [...ticketIds].reduce((acc, tid) => acc + (inputByTicket.get(tid) ?? 0), 0)
    const totalCached = [...ticketIds].reduce((acc, tid) => acc + (cachedByTicket.get(tid) ?? 0), 0)
    const cacheHitRate = totalInput > 0 ? Number((totalCached / totalInput).toFixed(4)) : 0
    const maxTokensPerTicket = tokenValues.length ? Math.max(...tokenValues) : 0
    const avgTokensPerTicket = tickets.length ? Math.round(totalTokens / tickets.length) : 0
    const avgDurationMs = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null
    const avgActiveDurationMs = activeDurations.length ? Math.round(activeDurations.reduce((a, b) => a + b, 0) / activeDurations.length) : null
    const p95DurationMs = computePercentile(durations, 0.95)
    const maxDurationMs = durations.length ? Math.max(...durations) : null

    let pendingCount = 0
    let globalStalePendingCount = 0
    let expiredCount = 0
    let oldestPendingAgeMs: number | null = null
    const receiptLatencies: number[] = []
    if (hasOutbox) {
      const obCols = db.prepare('PRAGMA table_info(sa_outbox)').all() as Array<{ name?: string }>
      const hasChannelSrc = obCols.some(c => c.name === 'channel_source')
      const outboxRows = db.prepare(`SELECT id, ticket_id, status, created_at, updated_at${hasChannelSrc ? ', channel_source' : ''} FROM sa_outbox`).all() as Array<Record<string, unknown>>
      const firstReceiptByTicket = new Map<string, number>()
      const sinceMs = sinceIso ? Date.parse(sinceIso) : NaN
      for (const o of outboxRows) {
        const oid = String(o.id)
        const tid = typeof o.ticket_id === 'string' ? o.ticket_id : null
        if (!options.includeCanary && tid && canaryOutboxRefs.has(tid)) continue
        const status = String(o.status)
        if (surfaceFilter && hasChannelSrc && String(o.channel_source ?? '') !== `local:${surfaceFilter}`) continue
        if (status === 'pending') globalStalePendingCount++
        const createdMs = Date.parse(String(o.created_at))
        const updatedMs = Date.parse(String(o.updated_at ?? ''))
        const inCreatedWindow = Number.isNaN(sinceMs) || (!Number.isNaN(createdMs) && createdMs >= sinceMs)
        const expiredAtMs = !Number.isNaN(updatedMs) ? updatedMs : createdMs
        const inExpiredWindow = Number.isNaN(sinceMs) || (!Number.isNaN(expiredAtMs) && expiredAtMs >= sinceMs)
        if (inCreatedWindow && status === 'pending') {
          pendingCount++
          if (!Number.isNaN(createdMs)) {
            const age = Math.max(0, nowMs - createdMs)
            if (oldestPendingAgeMs === null || age > oldestPendingAgeMs) oldestPendingAgeMs = age
          }
        } else if (inExpiredWindow && status === 'expired') {
          expiredCount++
        }
        const mappedTid = tid ? (ticketIds.has(tid) ? tid : coreIdToTicketId.get(tid) ?? null) : null
        if (mappedTid && !Number.isNaN(createdMs)) {
          const audit = deliveryAuditByOutbox.get(oid)
          const deliveredAt = typeof audit?.hostAcceptedAt === 'string' ? Date.parse(audit.hostAcceptedAt) : NaN
          if (!Number.isNaN(deliveredAt) && deliveredAt >= createdMs) {
            const latency = deliveredAt - createdMs
            const prev = firstReceiptByTicket.get(mappedTid)
            if (prev === undefined || latency < prev) firstReceiptByTicket.set(mappedTid, latency)
          }
        }
      }
      for (const v of firstReceiptByTicket.values()) receiptLatencies.push(v)
    }

    let testSessionPollutionCount = 0
    if (hasRouterSessions) {
      const rsCols = db.prepare('PRAGMA table_info(sa_router_session)').all() as Array<{ name?: string }>
      const hasArchivedAt = rsCols.some(col => col.name === 'archived_at')
      const rsSql = hasArchivedAt
        ? 'SELECT workspace_dir FROM sa_router_session WHERE archived_at IS NULL'
        : 'SELECT workspace_dir FROM sa_router_session'
      const rsRows = db.prepare(rsSql).all() as Array<{ workspace_dir: string }>
      for (const r of rsRows) {
        if (isTempTestWorkspace(String(r.workspace_dir ?? ''))) testSessionPollutionCount++
      }
    }

    const avgApprovalsPerTicket = tickets.length ? Number((approvalCount / tickets.length).toFixed(3)) : 0
    const completionRate = totalTerminal > 0 ? totalCompleted / totalTerminal : null
    const checks: ReadinessCheck[] = [
      {
        id: 'samples',
        label: '最小样本量',
        passed: totalTerminal >= minSamples,
        actual: String(totalTerminal),
        threshold: `>= ${minSamples}`,
      },
      {
        id: 'completion_rate',
        label: '完成率',
        passed: completionRate !== null && completionRate >= minCompletionRate,
        actual: completionRate === null ? 'n/a' : `${(completionRate * 100).toFixed(1)}%`,
        threshold: `>= ${(minCompletionRate * 100).toFixed(0)}%`,
      },
      {
        id: 'main_dir_writes',
        label: '主目录写入',
        passed: mainDirWriteTickets.size <= maxMainDirWrites,
        actual: String(mainDirWriteTickets.size),
        threshold: `<= ${maxMainDirWrites}`,
      },
      {
        id: 'avg_approvals',
        label: '平均每单审批',
        passed: avgApprovalsPerTicket <= maxAvgApprovalsPerTicket,
        actual: String(avgApprovalsPerTicket),
        threshold: `<= ${maxAvgApprovalsPerTicket}`,
      },
      {
        id: 'lost_results',
        label: '只读结果丢失',
        passed: lostResults === 0,
        actual: String(lostResults),
        threshold: '== 0',
      },
    ]

    const readinessStatus: LedgerReport['readinessGate']['status'] = totalTerminal < minSamples
      ? 'insufficient_data'
      : checks.every(c => c.passed)
        ? 'pass'
        : 'fail'

    return {
      window: {
        since: sinceLabel,
        sinceIso,
        generatedAt: nowIso,
        surfaceFilter,
        totalTickets: tickets.length,
      },
      bySurface,
      bySurfaceAndMode,
      failureReasons,
      approvals: {
        totalAttentions,
        approvalCount,
        deniedOrExpiredCount,
        avgApprovalsPerTicket,
      },
      usage: { totalTokens, nonCachedTokens, cacheHitRate, avgTokensPerTicket, maxTokensPerTicket, avgDurationMs, avgActiveDurationMs, p95DurationMs, maxDurationMs },
      mainDirWrites: mainDirWriteTickets.size,
      readonlyDirtyCount,
      budgetBreaches: budgetBreachTickets.size,
      cancelledAfterSystemPause,
      lostResults,
      verifiedDeliveries: totalVerifiedDeliveries,
      committedUnmergedCompletions: totalCommittedUnmerged,
      unconfirmedDeliveries: totalUnconfirmedDeliveries,
      outbox: { pendingCount, globalStalePendingCount, expiredCount, oldestPendingAgeMs, medianFirstReceiptLatencyMs: computePercentile(receiptLatencies, 0.5), p95FirstReceiptLatencyMs: computePercentile(receiptLatencies, 0.95) },
      hygiene: {
        testSessionPollutionCount,
        excludedCanaryTickets: excludedCanaryTickets.size,
      },
      readinessGate: {
        status: readinessStatus,
        minSamples,
        checks,
      },
    }
  } finally {
    db.close()
  }
}

export function formatReportText(report: LedgerReport): string {
  const canaryNote = report.hygiene.excludedCanaryTickets > 0 ? ` | 已排除金丝雀 ${report.hygiene.excludedCanaryTickets} 单` : ''
  const lines = [
    `Super Agent 账本报告（窗口: ${report.window.since}, 工单总数: ${report.window.totalTickets}）`,
    `就绪门禁: ${report.readinessGate.status}`,
    `主目录写入: ${report.mainDirWrites} | 只读脏异常: ${report.readonlyDirtyCount} | 预算熔断: ${report.budgetBreaches} | 结果丢失: ${report.lostResults}`,
    `审批: 总计 ${report.approvals.approvalCount} 次（拒/过期 ${report.approvals.deniedOrExpiredCount}，均单 ${report.approvals.avgApprovalsPerTicket}）`,
    `消耗: 总 Token ${report.usage.totalTokens}（均单 ${report.usage.avgTokensPerTicket}，峰值 ${report.usage.maxTokensPerTicket}）`,
    `Outbox: pending ${report.outbox.pendingCount} | expired ${report.outbox.expiredCount} | 最老滞留 ${report.outbox.oldestPendingAgeMs ?? 0}ms`,
    `账本卫生: 临时目录 Router 会话 ${report.hygiene.testSessionPollutionCount} 条${canaryNote}`,
  ]
  for (const [surface, stats] of Object.entries(report.bySurface)) {
    const rate = stats.completionRate === null ? 'n/a' : `${(stats.completionRate * 100).toFixed(1)}%`
    lines.push(`- ${surface}: total=${stats.total} completed=${stats.completed} failed=${stats.failed} cancelled=${stats.cancelled} paused=${stats.paused} rate=${rate} unconfirmed=${stats.modelUnconfirmedCompletions}`)
  }
  const failEntries = Object.entries(report.failureReasons)
  if (failEntries.length) {
    lines.push(`失败归因: ${failEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`)
  }
  return lines.join('\n')
}
