/** @author Pjh */
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  Engine, key, latestAssignment, runningAssignment, threadKey,
  type Assignment, type ChannelRef, type Policy, type ThreadRef, type Ticket, type Trigger,
} from '../vendor/deepseek/core/index.ts'
import {
  aggregateTokenUsage,
  DEFAULT_AUTO_ROUTE_POLICY,
  DEFAULT_HOST_ROUTING_SETTINGS,
  isNoWorkspace,
  isSameTokenUsage,
  NO_WORKSPACE_SCOPE,
  parseAccessMode,
  parseAgentRole,
  parseAutoRouteDecisionMode,
  parseAutoRouteMode,
  parseAutoRoutePolicy,
  parseGitDeliveryMode,
  parsePoolKey,
  poolSupportsNoWorkspace,
  type AccessMode,
  type AgentRole,
  type AssignmentStatus,
  type AssignmentView,
  type AttentionKind,
  type AttentionRecord,
  type AutoRouteDecisionMode,
  type AutoRouteMode,
  type AutoRoutePolicy,
  type ChannelContext,
  type ControlAction,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type LandingGateCheck,
  type LaunchContext,
  type LeaseRecord,
  type OutboxRecord,
  type PoolKey,
  type QuiescenceState,
  type ReadPage,
  type RoleModel,
  type TaskInput,
  type TicketStatus,
  type TicketSummaryView,
  type TicketView,
  type TokenUsageSummary,
  type WorkerHandle,
  type WorkerInput,
} from './contracts.ts'
import { Store, type TicketIndexRow, type WorkerHandleRow } from './store.ts'

interface EventRecord {
  readonly id: string
  readonly workspace: string
  readonly source: 'user' | 'event'
  readonly topic?: string
  readonly triggerId?: string
  readonly summary: string
  readonly text: string
  readonly at: string
}

interface RequirementRecord {
  readonly version: number
  readonly triggerId: string
  readonly mode: AccessMode
  readonly text: string
}

export interface ReportInput {
  readonly assignmentId: string
  readonly generation: number
  readonly threadId?: string
  readonly turnId?: string | null
  readonly requirementsVersion: number
  readonly summary: string
  readonly evidence?: unknown
  readonly accepted: boolean
}

interface ReportRecord {
  readonly id: string
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly threadId: string
  readonly turnId: string | null
  readonly requirementsVersion: number
  readonly summary: string
  readonly accepted: boolean
  readonly state: 'completed' | 'rejected' | 'stale' | 'progress'
  readonly at: string
}

export interface ProgressInput {
  readonly assignmentId: string
  readonly generation: number
  readonly checkpoint?: string
  readonly evidence?: unknown
}

export interface DispatchHandle {
  readonly ticketId: string
  readonly poolKey: PoolKey
  readonly ctx: LaunchContext
  readonly roleModel: RoleModel
}

export interface DispatchSummary {
  readonly launched: readonly string[]
  readonly delivered: readonly string[]
  readonly stopped: readonly string[]
  readonly errors: readonly { ticketId: string; message: string }[]
}

export interface PreparedVerification {
  readonly proceed: boolean
  readonly handle?: WorkerHandleRow
  readonly row: TicketIndexRow
  readonly view: TicketView
}

export interface DomainOptions {
  readonly dbPath: string
  readonly settings?: HostRoutingSettings
  readonly clock?: () => string
  readonly clockMs?: () => number
  readonly workerMcpUrl?: string
  readonly tokenDir?: string
  readonly landingGate?: LandingGateCheck
  readonly maxGateRetries?: number
  readonly rateLimitBackoffMs?: number
  readonly onLaunchPrepared?: (ctx: LaunchContext) => void
  readonly onWorkerHandleSaved?: (handle: WorkerHandle) => void
  readonly onGenerationEnded?: (assignmentId: string, generation: number) => void
}

const SLOT_HOLDING_STATUSES = new Set<TicketStatus>([
  'launching',
  'running',
  'verifying',
  'pause_requested',
  'cancel_requested',
])
const TERMINAL_STATUSES = new Set<TicketStatus>(['cancelled', 'completed', 'failed'])
const STOP_REQUESTED_STATUSES = new Set<TicketStatus>(['pause_requested', 'cancel_requested'])

const localThread = (id: string): ThreadRef => ({ source: 'local', id })
const topicThread = (workspace: string, topic: string): ThreadRef => ({
  source: 'local-event',
  id: key(workspace, topic),
})

export function parseThreadRef(raw: string): ThreadRef {
  if (typeof raw !== 'string') throw new Error('thread 必须为字符串')
  const trimmed = raw.trim()
  const idx = trimmed.indexOf(':')
  if (idx <= 0 || idx === trimmed.length - 1) {
    throw new Error(`无效的 thread 格式（须为 source:id，如 github:owner/repo#42）: ${raw}`)
  }
  const source = trimmed.slice(0, idx).trim()
  const id = trimmed.slice(idx + 1).trim()
  if (!source || !id) throw new Error(`无效的 thread 格式: ${raw}`)
  return { source, id }
}
const ticketRef = (id: string) => `ticket:${id}`
const eventRef = (id: string) => `event:${id}`
const reportRef = (id: string) => `report:${id}`
const attentionRef = (id: string) => `attention:${id}`
const bounded = (text: string, length = 360): string => text.length > length ? `${text.slice(0, length)}…` : text
const evidenceList = (value: unknown): unknown[] => value === undefined || value === null
  ? []
  : (Array.isArray(value) ? value : [value])

function requiredText(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 不能为空`)
}

function buildChannelRef(channel: ChannelContext, workspaceDir: string): ChannelRef {
  return {
    source: `local:${channel.surface}`,
    thread: channel.clientSessionId,
    address: {
      surface: channel.surface,
      clientSessionId: channel.clientSessionId,
      workspace: workspaceDir,
    },
  }
}

function defaultPolicy(): Policy {
  return {
    version: 'local-v1',
    paused: false,
    evalTimeoutMs: 60_000,
    gate: trigger => trigger.human
      ? { admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: 'direct' } }
      : { admissible: true, strength: 'inferred', basis: { via: 'bot', observation: { mode: 'auto' } } },
    revalidate: () => true,
    admitsInferred: rules => rules.length === 1 && rules[0] === 'local-precheck',
  }
}

export class Domain {
  readonly db: DatabaseSync
  readonly store: Store
  private readonly engine: Engine
  private readonly now: () => string
  private readonly clockMs: () => number
  private workerMcpUrl: string
  private readonly tokenDir: string
  private landingGate: LandingGateCheck
  private readonly maxGateRetries: number
  private readonly rateLimitBackoffMs: number
  private onLaunchPrepared?: (ctx: LaunchContext) => void
  private onWorkerHandleSaved?: (handle: WorkerHandle) => void
  private onGenerationEnded?: (assignmentId: string, generation: number) => void
  private readonly poolBackoffUntil = new Map<PoolKey, number>()
  private settings: HostRoutingSettings
  private policy: Policy

  getAutoRoutePolicy(): AutoRoutePolicy {
    const saved = this.store.getDoc<unknown>('policy', 'auto_route')
    if (!saved) return DEFAULT_AUTO_ROUTE_POLICY
    return parseAutoRoutePolicy(saved)
  }

  setAutoRoutePolicy(patch: {
    readonly defaultMode?: AutoRouteDecisionMode
    readonly surface?: PoolKey
    readonly mode?: AutoRouteMode
    readonly resetSurfaces?: boolean
  }): AutoRoutePolicy {
    return this.store.atomic(() => {
      const current = this.getAutoRoutePolicy()
      let defaultMode = current.defaultMode
      let surfaces = { ...current.surfaces }
      if (patch.defaultMode !== undefined) {
        defaultMode = parseAutoRouteDecisionMode(patch.defaultMode)
        if (patch.resetSurfaces !== false && patch.surface === undefined) {
          surfaces = {
            'agy-app': 'inherit',
            'agy-cli': 'inherit',
            'codex-cli': 'inherit',
          }
        }
      }
      if (patch.surface !== undefined && patch.mode !== undefined) {
        const s = parsePoolKey(patch.surface, 'surface')
        surfaces[s] = parseAutoRouteMode(patch.mode)
      }
      const next: AutoRoutePolicy = {
        version: current.version + 1,
        defaultMode,
        surfaces,
        updatedAt: this.now(),
      }
      this.store.saveDoc('policy', 'auto_route', next)
      return next
    })
  }

  constructor(options: DomainOptions) {
    this.now = options.clock ?? (() => new Date().toISOString())
    this.clockMs = options.clockMs ?? (() => Date.parse(this.now()))
    this.settings = options.settings ?? DEFAULT_HOST_ROUTING_SETTINGS
    this.workerMcpUrl = options.workerMcpUrl ?? 'http://127.0.0.1:0/mcp/worker'
    this.tokenDir = options.tokenDir ?? '.codex/tmp/worker-tokens'
    this.landingGate = options.landingGate ?? (async () => ({ passed: true }))
    this.maxGateRetries = options.maxGateRetries ?? 1
    this.rateLimitBackoffMs = options.rateLimitBackoffMs ?? 15_000
    this.onLaunchPrepared = options.onLaunchPrepared
    this.onWorkerHandleSaved = options.onWorkerHandleSaved
    this.onGenerationEnded = options.onGenerationEnded
    this.policy = defaultPolicy()
    this.store = new Store(options.dbPath, this.now)
    this.db = this.store.db
    try {
      this.engine = new Engine({
        repo: this.store,
        policy: () => this.policy,
        scope: { scope: () => ({ listened: true, observed: true }) },
        assessor: { request: () => {} },
        executor: this.store.executor,
        outbox: this.store.outbox,
        emit: event => this.store.emit(event),
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void { this.db.close() }

  getSettings(): HostRoutingSettings { return this.settings }

  updateSettings(next: HostRoutingSettings, policyVersion?: string): void {
    this.settings = next
    if (policyVersion && policyVersion !== this.policy.version) {
      const from = this.policy.version
      this.policy = { ...this.policy, version: policyVersion }
      this.engine.policyChanged(from, policyVersion)
    }
  }

  markPoolRateLimited(poolKey: PoolKey, backoffMs = this.rateLimitBackoffMs): void {
    this.poolBackoffUntil.set(poolKey, this.clockMs() + backoffMs)
  }

  isPoolRateLimited(poolKey: PoolKey): boolean {
    const until = this.poolBackoffUntil.get(poolKey) ?? 0
    return this.clockMs() < until
  }

  setWorkerEndpoint(workerMcpUrl: string): void {
    this.workerMcpUrl = workerMcpUrl
  }

  setLaunchLifecycleHandlers(handlers: {
    onLaunchPrepared?: (ctx: LaunchContext) => void
    onGenerationEnded?: (assignmentId: string, generation: number) => void
  }): void {
    this.onLaunchPrepared = handlers.onLaunchPrepared
    this.onGenerationEnded = handlers.onGenerationEnded
  }

  setLandingGate(gate: LandingGateCheck): void {
    this.landingGate = gate
  }

  workerTokenPathFor(ticketId: string, assignmentId: string, generation: number): string {
    return join(this.tokenDir, `${ticketId}-${assignmentId}-g${generation}.token`)
  }

  private normalizeWorkspace(path: string): string {
    requiredText(path, '工作目录')
    const trimmed = path.trim()
    if (isNoWorkspace(trimmed)) return NO_WORKSPACE_SCOPE
    try { return realpathSync(trimmed) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return resolve(trimmed)
    }
  }

  private resolveSubmitWorkspace(raw?: string | null): string {
    if (raw === undefined || raw === null || raw === NO_WORKSPACE_SCOPE) {
      return NO_WORKSPACE_SCOPE
    }
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error('工作目录 不能为空；无目录会话请省略 workspace 或传入 sa:no-workspace')
    }
    return this.normalizeWorkspace(raw)
  }

  private operation<T>(id: string, scope: string, apply: () => T): T {
    requiredText(id, '操作编号')
    return this.store.atomic(() => {
      const prior = this.store.getDoc<{ scope: string; value: T }>('op', id)
      if (prior) {
        if (prior.scope !== scope) throw new Error(`操作编号 ${id} 已用于其他请求`)
        return prior.value
      }
      const value = apply()
      this.store.saveDoc('op', id, { scope, value })
      return value
    })
  }

  private requireTicket(idOrCoreId: string): TicketIndexRow {
    const row = this.store.getTicketIndex(idOrCoreId)
    if (!row) throw new Error(`找不到工单 ${idOrCoreId}`)
    return row
  }

  private coreTicket(row: TicketIndexRow): Ticket {
    const ticket = this.store.tickets.get(row.coreId)
    if (!ticket) throw new Error(`找不到工单 ${row.id} 的 Engine 记录`)
    return ticket
  }

  private activeHandle(row: TicketIndexRow): WorkerHandleRow | undefined {
    const handle = this.store.getWorkerHandle(row.activeAssignmentId)
    if (!handle) return undefined
    return ['launching', 'running', 'waiting'].includes(handle.status) ? handle : undefined
  }

  private getEventRecord(id: string): EventRecord | undefined {
    return this.store.getDoc<EventRecord>('event', id)
  }

  private saveEventRecord(event: EventRecord, threads: readonly ThreadRef[]): void {
    this.store.saveDoc('event', event.id, event)
    this.store.saveDoc('event_threads', event.id, threads.map(threadKey))
  }

  private getRequirementHistory(ticketId: string): RequirementRecord[] {
    return this.store.getDoc<RequirementRecord[]>('req', ticketId) ?? []
  }

  private appendRequirement(ticketId: string, record: Omit<RequirementRecord, 'text'>): void {
    const existing = this.store.getDoc<Omit<RequirementRecord, 'text'>[]>('req', ticketId) ?? []
    this.store.saveDoc('req', ticketId, [...existing, record])
  }

  private resolveRequirementsWithText(ticketId: string): RequirementRecord[] {
    const existing = this.store.getDoc<Omit<RequirementRecord, 'text'>[]>('req', ticketId) ?? []
    return existing.map(item => ({
      ...item,
      text: this.triggerText(this.store.triggers.get(item.triggerId)),
    }))
  }

  private getReport(id: string): ReportRecord | undefined {
    return this.store.getDoc<ReportRecord>('report', id)
  }

  private saveReport(report: ReportRecord, evidence: readonly unknown[]): boolean {
    if (this.getReport(report.id)) return false
    this.store.saveDoc('report', report.id, report)
    this.store.saveDoc('evidence', report.id, evidence)
    const indexKey = `reports:${report.assignmentId}`
    const current = this.store.getDoc<string[]>(indexKey, report.assignmentId) ?? []
    if (!current.includes(report.id)) this.store.saveDoc(indexKey, report.assignmentId, [...current, report.id])
    return true
  }

  private listAssignmentReportIds(assignmentId: string): string[] {
    return this.store.getDoc<string[]>(`reports:${assignmentId}`, assignmentId) ?? []
  }

  private saveTurnRecord(assignmentId: string, turnId: string, version: number): void {
    const existing = this.store.getDoc<{ turnId: string; version: number; at: string }[]>('turn', assignmentId) ?? []
    if (existing.some(item => item.turnId === turnId && item.version === version)) return
    this.store.saveDoc('turn', assignmentId, [...existing, { turnId, version, at: this.now() }])
  }

  private listTurnRecords(assignmentId: string): { turnId: string; version: number; at: string }[] {
    return this.store.getDoc<{ turnId: string; version: number; at: string }[]>('turn', assignmentId) ?? []
  }

  private triggerText(trigger: Trigger | undefined): string {
    if (!trigger) return ''
    if (trigger.text) return trigger.text
    return typeof trigger.meta.eventId === 'string' ? this.getEventRecord(trigger.meta.eventId)?.text ?? '' : ''
  }

  private makeTrigger({
    id, threads, text, eventId, human, channel,
  }: {
    id: string
    threads: ThreadRef[]
    text: string
    eventId: string
    human: boolean
    channel?: ChannelRef
  }): Trigger {
    const source = human ? (channel?.source ?? `local:${this.settings.defaultSurface}`) : 'local-event'
    return {
      id,
      source,
      threads,
      text,
      human,
      at: this.now(),
      actor: { source, id: human ? 'owner' : 'local-source' },
      ...(human ? { addressed: 'direct' as const } : {}),
      ...(channel ? { channel } : {}),
      meta: { eventId },
    }
  }

  private blockedReason(row: TicketIndexRow): string | null {
    for (const depId of row.dependencies) {
      const upstream = this.requireTicket(depId)
      if (upstream.status !== 'completed' || !upstream.latestReportId) {
        return `等待 ${depId} 的验收产物（${upstream.status}）`
      }
    }
    return null
  }

  private view(row: TicketIndexRow): TicketView {
    const handle = this.store.getWorkerHandle(row.activeAssignmentId)
    const attention = this.store.getPendingAttentionForTicket(row.id)
    const blocked = row.status === 'queued' ? this.blockedReason(row) : null
    const workspaceWriter = row.status === 'queued' && row.accessMode !== 'live_read' && !isNoWorkspace(row.workspaceDir)
      ? this.store.listLeases(row.workspaceDir).find(lease => lease.ticketId !== row.id)?.ticketId ?? null
      : null
    const instructions = this.resolveRequirementsWithText(row.id).map(item => item.text).join('\n\n')
    const status: TicketStatus = blocked ? 'waiting' : row.status
    const assignmentView = handle ? this.toAssignmentView(handle) : null
    const tokenUsage = aggregateTokenUsage(this.store.listWorkerHandlesByTicket(row.id).map(item => item.tokenUsage))
    let clientSessionId = row.clientSessionId
    if (clientSessionId === 'default') {
      const coreTicket = this.store.tickets.get(row.coreId)
      const coreThread = coreTicket?.channels?.[0]?.thread?.trim()
      if (coreThread) clientSessionId = coreThread
    }
    return {
      id: row.id,
      coreId: row.coreId,
      surface: row.surface,
      poolKey: row.poolKey,
      clientSessionId,
      repoCommonDir: row.repoCommonDir,
      workspace: row.workspaceDir,
      isolateWorktree: row.isolateWorktree,
      title: row.title,
      instructions,
      mode: row.accessMode,
      role: row.role,
      gitDeliveryMode: row.gitDeliveryMode,
      status,
      holdsSlot: SLOT_HOLDING_STATUSES.has(row.status),
      requirementsVersion: row.requirementsVersion,
      executionRequirementsVersion: handle?.requirementsVersion ?? null,
      assignmentId: row.activeAssignmentId,
      generation: row.activeGeneration,
      threadId: handle?.hostSessionId ?? null,
      turnId: handle?.hostTurnId ?? null,
      summary: row.summary,
      waitReason: blocked ?? (workspaceWriter ? `等待 ${workspaceWriter} 释放工作区租约` : row.waitReason),
      dependencies: row.dependencies,
      checkpointAt: row.checkpointAt,
      stopTarget: row.stopTarget,
      tokenUsage,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ref: ticketRef(row.id),
      refs: {
        event: eventRef(row.eventId),
        thread: `thread:${row.threadKey}`,
        assignment: assignmentView?.ref ?? null,
        report: row.latestReportId ? reportRef(row.latestReportId) : null,
        attention: attention ? attentionRef(attention.id) : null,
      },
    }
  }

  private toAssignmentView(handle: WorkerHandleRow): AssignmentView {
    return {
      id: handle.assignmentId,
      ticketId: handle.ticketId,
      generation: handle.generation,
      adapter: handle.adapter,
      hostSessionId: handle.hostSessionId,
      turnId: handle.hostTurnId,
      pgid: handle.pgid,
      launchAttemptId: handle.launchAttemptId,
      requirementsVersion: handle.requirementsVersion,
      mode: handle.accessMode,
      workspace: handle.workspaceDir,
      status: handle.status,
      dependencyReports: handle.dependencyReports,
      tokenUsage: handle.tokenUsage ?? null,
      startedAt: handle.startedAt,
      endedAt: handle.endedAt,
      ref: `assignment:${handle.assignmentId}`,
    }
  }

  private blockedReasonFromLookup(
    row: TicketIndexRow,
    lookup: Map<string, TicketIndexRow | undefined>,
  ): string | null {
    for (const depId of row.dependencies) {
      let upstream = lookup.get(depId)
      if (upstream === undefined && !lookup.has(depId)) {
        upstream = this.store.getTicketIndex(depId)
        lookup.set(depId, upstream)
      }
      if (!upstream) throw new Error(`找不到工单 ${depId}`)
      if (upstream.status !== 'completed' || !upstream.latestReportId) {
        return `等待 ${depId} 的验收产物（${upstream.status}）`
      }
    }
    return null
  }

  private projectRows(rows: readonly TicketIndexRow[], includeInstructions: true): TicketView[]
  private projectRows(rows: readonly TicketIndexRow[], includeInstructions: false): TicketSummaryView[]
  private projectRows(
    rows: readonly TicketIndexRow[],
    includeInstructions: boolean,
  ): Array<TicketView | TicketSummaryView> {
    if (rows.length === 0) return []
    const handleByAssignmentId = new Map<string, WorkerHandleRow>()
    const handlesByTicketId = new Map<string, WorkerHandleRow[]>()
    for (const h of this.store.listAllWorkerHandles()) {
      handleByAssignmentId.set(h.assignmentId, h)
      const list = handlesByTicketId.get(h.ticketId)
      if (list) list.push(h)
      else handlesByTicketId.set(h.ticketId, [h])
    }
    const attentionByTicketId = new Map<string, AttentionRecord>()
    for (const att of this.store.listPendingAttentions()) {
      if (!attentionByTicketId.has(att.ticketId)) {
        attentionByTicketId.set(att.ticketId, att)
      }
    }
    const leasesByWorkspace = new Map<string, LeaseRecord[]>()
    for (const lease of this.store.listLeases()) {
      const list = leasesByWorkspace.get(lease.workspaceDir)
      if (list) list.push(lease)
      else leasesByWorkspace.set(lease.workspaceDir, [lease])
    }
    const rowById = new Map<string, TicketIndexRow | undefined>()
    for (const r of rows) rowById.set(r.id, r)

    return rows.map(row => {
      const handle = row.activeAssignmentId ? handleByAssignmentId.get(row.activeAssignmentId) : undefined
      const attention = attentionByTicketId.get(row.id)
      const blocked = row.status === 'queued' ? this.blockedReasonFromLookup(row, rowById) : null
      const workspaceWriter = row.status === 'queued' && row.accessMode !== 'live_read' && !isNoWorkspace(row.workspaceDir)
        ? (leasesByWorkspace.get(row.workspaceDir) ?? []).find(lease => lease.ticketId !== row.id)?.ticketId ?? null
        : null
      const status: TicketStatus = blocked ? 'waiting' : row.status
      const assignmentView = handle ? this.toAssignmentView(handle) : null
      const ticketHandles = handlesByTicketId.get(row.id) ?? []
      const tokenUsage = aggregateTokenUsage(ticketHandles.map(item => item.tokenUsage))
      let clientSessionId = row.clientSessionId
      if (clientSessionId === 'default') {
        const coreTicket = this.store.tickets.get(row.coreId)
        const coreThread = coreTicket?.channels?.[0]?.thread?.trim()
        if (coreThread) clientSessionId = coreThread
      }
      const base: TicketSummaryView = {
        id: row.id,
        coreId: row.coreId,
        surface: row.surface,
        poolKey: row.poolKey,
        clientSessionId,
        repoCommonDir: row.repoCommonDir,
        workspace: row.workspaceDir,
        isolateWorktree: row.isolateWorktree,
        title: row.title,
        mode: row.accessMode,
        role: row.role,
        gitDeliveryMode: row.gitDeliveryMode,
        status,
        holdsSlot: SLOT_HOLDING_STATUSES.has(row.status),
        requirementsVersion: row.requirementsVersion,
        executionRequirementsVersion: handle?.requirementsVersion ?? null,
        assignmentId: row.activeAssignmentId,
        generation: row.activeGeneration,
        threadId: handle?.hostSessionId ?? null,
        turnId: handle?.hostTurnId ?? null,
        summary: row.summary,
        waitReason: blocked ?? (workspaceWriter ? `等待 ${workspaceWriter} 释放工作区租约` : row.waitReason),
        dependencies: row.dependencies,
        checkpointAt: row.checkpointAt,
        stopTarget: row.stopTarget,
        tokenUsage,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ref: ticketRef(row.id),
        refs: {
          event: eventRef(row.eventId),
          thread: `thread:${row.threadKey}`,
          assignment: assignmentView?.ref ?? null,
          report: row.latestReportId ? reportRef(row.latestReportId) : null,
          attention: attention ? attentionRef(attention.id) : null,
        },
      }
      if (!includeInstructions) return base
      const instructions = this.resolveRequirementsWithText(row.id).map(item => item.text).join('\n\n')
      return { ...base, instructions }
    })
  }

  isArchivedRow(row: TicketIndexRow, nowMs = this.clockMs()): boolean {
    const days = this.settings.archiveRetentionDays ?? 14
    if (days <= 0 || !TERMINAL_STATUSES.has(row.status)) return false
    const updatedMs = Date.parse(row.updatedAt)
    if (!Number.isFinite(updatedMs)) return false
    return (nowMs - updatedMs) > days * 86_400_000
  }

  getArchiveRetentionDays(): number {
    return this.settings.archiveRetentionDays ?? 14
  }

  countArchived(filter?: string | { workspace?: string; surface?: PoolKey; all?: boolean }): number {
    const allFilter = typeof filter === 'string'
      ? { workspace: filter, includeArchived: true }
      : { ...filter, includeArchived: true }
    const rows = this.queryTicketRows(allFilter)
    const nowMs = this.clockMs()
    let count = 0
    for (const row of rows) {
      if (this.isArchivedRow(row, nowMs)) count += 1
    }
    return count
  }

  private queryTicketRows(
    filter?: string | { workspace?: string; surface?: PoolKey; all?: boolean; includeArchived?: boolean },
  ): TicketIndexRow[] {
    let rows: TicketIndexRow[]
    if (typeof filter === 'string') {
      const workspaceDir = this.normalizeWorkspace(filter)
      rows = this.store.listTicketIndices({ workspaceDir })
    } else if (filter?.all) {
      rows = this.store.listTicketIndices()
    } else {
      const workspaceDir = filter?.workspace !== undefined ? this.normalizeWorkspace(filter.workspace) : undefined
      rows = this.store.listTicketIndices({
        ...(workspaceDir !== undefined ? { workspaceDir } : {}),
        ...(filter?.surface !== undefined ? { surface: filter.surface } : {}),
      })
    }
    if (typeof filter === 'object' && filter?.includeArchived) {
      return rows
    }
    const nowMs = this.clockMs()
    return rows.filter(row => !this.isArchivedRow(row, nowMs))
  }

  normalizeWorkspaceScope(workspace: string): string {
    return this.normalizeWorkspace(workspace)
  }

  get(id: string): TicketView | undefined {
    const row = this.store.getTicketIndex(id)
    return row ? this.view(row) : undefined
  }

  list(filter?: string | { workspace?: string; surface?: PoolKey; all?: boolean; includeArchived?: boolean }): TicketView[] {
    return this.projectRows(this.queryTicketRows(filter), true)
  }

  listSummaries(
    filter?: string | { workspace?: string; surface?: PoolKey; all?: boolean; includeArchived?: boolean },
  ): TicketSummaryView[] {
    return this.projectRows(this.queryTicketRows(filter), false)
  }

  submit(input: {
    opId: string
    workspace?: string | null
    repoCommonDir?: string | null
    message: string
    tasks: readonly TaskInput[]
    channel?: ChannelContext
    eventRef?: string
    threads?: readonly string[]
  }): TicketView[] {
    const surface = input.channel ? parsePoolKey(input.channel.surface, 'surface') : this.settings.defaultSurface
    const workspaceDir = this.resolveSubmitWorkspace(input.workspace)
    let repoCommonDir: string
    if (isNoWorkspace(workspaceDir)) {
      if (!poolSupportsNoWorkspace(surface)) {
        throw new Error(`无目录会话仅支持 agy-app 与 agy-cli，当前接入端 ${surface} 不支持无目录工单`)
      }
      if (
        input.repoCommonDir !== undefined
        && input.repoCommonDir !== null
        && !(typeof input.repoCommonDir === 'string' && isNoWorkspace(input.repoCommonDir.trim()))
      ) {
        throw new Error('无目录工单禁止指定物理 repoCommonDir')
      }
      if (input.eventRef !== undefined) {
        throw new Error('无目录工单不支持关联本机目录事件 eventRef')
      }
      repoCommonDir = NO_WORKSPACE_SCOPE
    } else if (input.repoCommonDir !== undefined && input.repoCommonDir !== null) {
      requiredText(input.repoCommonDir, 'repoCommonDir')
      if (isNoWorkspace(input.repoCommonDir.trim())) {
        throw new Error('有目录工单的 repoCommonDir 不能为 sa:no-workspace')
      }
      repoCommonDir = this.normalizeWorkspace(input.repoCommonDir)
    } else {
      repoCommonDir = workspaceDir
    }
    const clientSessionId = input.channel?.clientSessionId?.trim() || 'default'
    const channelRef = buildChannelRef({ surface, clientSessionId }, workspaceDir)

    const ids = this.operation(input.opId, `submit:${workspaceDir}:${surface}:${clientSessionId}`, () => {
      const eventId = input.eventRef ? input.eventRef.replace(/^event:/, '') : key('message', input.opId)
      const event = input.eventRef ? this.getEventRecord(eventId) : undefined
      if (input.eventRef && (event?.source !== 'event' || event.workspace !== workspaceDir)) {
        throw new Error('预查工单需要关联同目录的本机事件')
      }
      if (event) {
        const existing = this.store.listTicketIndices()
          .filter(row => row.eventId === eventId)
          .map(row => row.id)
        if (existing.length) return existing
        const subscribed = event.triggerId && this.store.triggers.disposition(event.triggerId)?.fanout.length
        if (subscribed) throw new Error('事件已交给订阅工单')
      } else {
        requiredText(input.message, '原始消息')
        this.saveEventRecord({
          id: eventId,
          workspace: workspaceDir,
          source: 'user',
          summary: bounded(input.message),
          text: input.message,
          at: this.now(),
        }, [])
      }
      const submitThreads = (input.threads ?? []).map(parseThreadRef)
      return this.createTickets({
        workspaceDir,
        repoCommonDir,
        eventId,
        tasks: input.tasks,
        precheck: event !== undefined,
        surface,
        clientSessionId,
        channelRef,
        extraThreads: submitThreads,
      })
    })
    return ids.map(id => this.view(this.requireTicket(id)))
  }

  private resolveTargetPool(surface: PoolKey, role: AgentRole, accessMode: AccessMode, targetPool?: PoolKey): PoolKey {
    if (!targetPool) return surface
    const requested = parsePoolKey(targetPool, 'targetPool')
    if (requested === surface) return surface
    if (role !== 'reviewer' || accessMode !== 'live_read') {
      throw new Error('仅 live_read 模式的 reviewer 工单支持显式指定跨端 targetPool')
    }
    return requested
  }

  private createTickets({
    workspaceDir,
    repoCommonDir,
    eventId,
    tasks,
    precheck,
    surface,
    clientSessionId,
    channelRef,
    extraThreads = [],
  }: {
    workspaceDir: string
    repoCommonDir: string
    eventId: string
    tasks: readonly TaskInput[]
    precheck: boolean
    surface: PoolKey
    clientSessionId: string
    channelRef: ChannelRef
    extraThreads?: readonly ThreadRef[]
  }): string[] {
    if (!Array.isArray(tasks) || !tasks.length) throw new Error('至少需要一项工作')
    const firstSeq = this.store.nextTicketSeq()
    const ids = tasks.map((_task, index) => `T-${String(firstSeq + index).padStart(2, '0')}`)
    const aliases = new Map<string, string>()
    const noWorkspace = isNoWorkspace(workspaceDir)
    const parsedTasks = tasks.map((task, index) => {
      requiredText(task.title, '工单标题')
      requiredText(task.instructions, '工单要求')
      const accessMode = parseAccessMode(task.mode)
      const requestedRole = parseAgentRole(task.role)
      const role: AgentRole = precheck ? 'reviewer' : requestedRole
      if ((precheck || role === 'reviewer' || role === 'router' || role === 'watchdog') && accessMode !== 'live_read') {
        throw new Error('只读角色仅允许创建 live_read 工单')
      }
      const poolKey = this.resolveTargetPool(surface, role, accessMode, task.targetPool)
      let gitDeliveryMode
      let isolateWorktree: boolean
      if (noWorkspace) {
        if (!poolSupportsNoWorkspace(poolKey)) {
          throw new Error(`执行池 ${poolKey} 不支持无目录会话（仅支持 agy-app | agy-cli）`)
        }
        if (accessMode !== 'live_read') {
          throw new Error('无目录工单仅支持 live_read 访问模式')
        }
        if (task.isolateWorktree === true) {
          throw new Error('无目录工单不支持 isolateWorktree')
        }
        gitDeliveryMode = task.gitDeliveryMode === undefined
          ? 'local_only'
          : parseGitDeliveryMode(task.gitDeliveryMode)
        if (gitDeliveryMode !== 'local_only') {
          throw new Error('无目录工单仅支持 local_only 交付模式')
        }
        isolateWorktree = false
      } else {
        gitDeliveryMode = parseGitDeliveryMode(task.gitDeliveryMode)
        isolateWorktree = task.isolateWorktree === true
      }
      if (task.key !== undefined) {
        requiredText(task.key, '批内工单标识')
        if (/^T-\d+$/i.test(task.key) || aliases.has(task.key)) throw new Error(`不可用的批内工单标识 ${task.key}`)
        aliases.set(task.key, ids[index]!)
      }
      const deps = task.dependencies
      if (deps !== undefined && (!Array.isArray(deps) || deps.some((depId: unknown) => typeof depId !== 'string'))) {
        throw new Error('工单依赖应为工单标识数组')
      }
      const rawDependencies: string[] = deps ? [...deps] : []
      return {
        task,
        accessMode,
        role,
        poolKey,
        gitDeliveryMode,
        isolateWorktree,
        rawDependencies,
      }
    })

    const dependencies: string[][] = parsedTasks.map(({ rawDependencies }) => [...new Set(rawDependencies.map((dependency: string) => {
      const depId = aliases.get(dependency) ?? dependency.toUpperCase()
      if (ids.includes(depId)) return depId
      const existing = this.requireTicket(depId)
      if (noWorkspace !== isNoWorkspace(existing.workspaceDir)) {
        throw new Error(`禁止跨无目录会话与物理工作区建立工单依赖 (${depId})`)
      }
      if (!noWorkspace && existing.repoCommonDir !== repoCommonDir && existing.workspaceDir !== workspaceDir) {
        throw new Error(`依赖 ${depId} 属于其他仓库工作区`)
      }
      return depId
    }))])

    const incoming = new Map(ids.map((id, index) => [id, dependencies[index]!]))
    const visited = new Set<string>()
    const visiting = new Set<string>()
    const visit = (id: string) => {
      if (visiting.has(id)) throw new Error(`工单依赖形成循环 ${id}`)
      if (visited.has(id) || !incoming.has(id)) return
      visiting.add(id)
      for (const dependency of incoming.get(id)!) visit(dependency)
      visiting.delete(id)
      visited.add(id)
    }
    for (const id of ids) visit(id)

    const event = this.getEventRecord(eventId)
    for (const [index, entry] of parsedTasks.entries()) {
      const id = ids[index]!
      const thread = localThread(id)
      const taskThreads = (entry.task.threads ?? []).map(parseThreadRef)
      const allThreads = [thread, ...extraThreads, ...taskThreads].filter((ref, pos, arr) =>
        arr.findIndex(item => item.source === ref.source && item.id === ref.id) === pos,
      )
      const text = entry.task.instructions === event?.text ? '' : entry.task.instructions
      const trigger = this.makeTrigger({
        id: key('split', eventId, id),
        threads: allThreads,
        text,
        eventId,
        human: !precheck,
        channel: channelRef,
      })
      const existingThreads = this.store.getDoc<string[]>('event_threads', eventId) ?? []
      const updatedThreads = [...existingThreads]
      for (const ref of allThreads) {
        const tk = threadKey(ref)
        if (!updatedThreads.includes(tk)) updatedThreads.push(tk)
      }
      if (updatedThreads.length !== existingThreads.length) {
        this.store.saveDoc('event_threads', eventId, updatedThreads)
      }
      this.engine.receive(trigger)
      const decision = this.engine.decide(trigger.id, {
        kind: 'accept',
        title: entry.task.title,
        scope: entry.accessMode,
        reason: precheck ? '本机事件预查' : '用户明确派工',
        ...(precheck ? { rules: ['local-precheck'] } : {}),
      })
      if (!decision.ticketId) throw new Error(`Engine 未创建工单 ${id}`)
      const at = this.now()
      this.store.insertTicketIndex({
        seq: firstSeq + index,
        id,
        coreId: decision.ticketId,
        surface,
        poolKey: entry.poolKey,
        clientSessionId,
        repoCommonDir,
        workspaceDir,
        isolateWorktree: entry.isolateWorktree,
        title: entry.task.title,
        role: entry.role,
        accessMode: entry.accessMode,
        gitDeliveryMode: entry.gitDeliveryMode,
        status: 'queued',
        requirementsVersion: 1,
        activeAssignmentId: null,
        activeGeneration: 0,
        launchAttemptId: null,
        gateRetries: 0,
        dependencies: dependencies[index]!,
        stopTarget: null,
        waitReason: null,
        summary: null,
        latestReportId: null,
        eventId,
        threadKey: threadKey(thread),
        checkpointAt: null,
        createdAt: at,
        updatedAt: at,
      })
      this.appendRequirement(id, { version: 1, triggerId: trigger.id, mode: entry.accessMode })
    }
    return ids
  }

  private countPoolSlots(poolKey: PoolKey, rows: readonly TicketIndexRow[]): number {
    return rows.filter(row => row.poolKey === poolKey && SLOT_HOLDING_STATUSES.has(row.status)).length
  }

  private countExclusiveExec(rows: readonly TicketIndexRow[]): number {
    return rows.filter(row =>
      row.status === 'verifying' || (SLOT_HOLDING_STATUSES.has(row.status) && row.accessMode === 'exclusive_exec'),
    ).length
  }

  private canAcquireLease(
    candidate: TicketIndexRow,
    currentLeases: readonly LeaseRecord[],
    pendingExclusiveQueue: readonly TicketIndexRow[],
    reservedWorkspaces: ReadonlyMap<string, Set<AccessMode>>,
  ): boolean {
    if (isNoWorkspace(candidate.workspaceDir)) return true
    const activeOnWorkspace = currentLeases.filter(
      lease => lease.workspaceDir === candidate.workspaceDir && lease.ticketId !== candidate.id,
    )
    const batchModes = reservedWorkspaces.get(candidate.workspaceDir)
    const hasWriteOrExclusive = activeOnWorkspace.some(lease => lease.mode !== 'live_read')
      || (batchModes?.has('write') ?? false)
      || (batchModes?.has('exclusive_exec') ?? false)

    if (candidate.accessMode === 'live_read') {
      if (hasWriteOrExclusive) return false
      const olderWriterWaiting = pendingExclusiveQueue.some(
        other => other.workspaceDir === candidate.workspaceDir && other.seq < candidate.seq,
      )
      return !olderWriterWaiting
    }
    const anyLeaseActive = activeOnWorkspace.length > 0 || (batchModes !== undefined && batchModes.size > 0)
    return !anyLeaseActive
  }

  private selectRunnable(): TicketIndexRow[] {
    const allRows = this.store.listTicketIndices()
    const currentLeases = this.store.listLeases()
    const nowMs = this.clockMs()

    const poolFree: Record<PoolKey, number> = {
      'agy-app': this.settings.pools['agy-app'].maxWorkers - this.countPoolSlots('agy-app', allRows),
      'agy-cli': this.settings.pools['agy-cli'].maxWorkers - this.countPoolSlots('agy-cli', allRows),
      'codex-cli': this.settings.pools['codex-cli'].maxWorkers - this.countPoolSlots('codex-cli', allRows),
    }
    let exclusiveExecFree = this.settings.guardrails.maxExclusiveExec - this.countExclusiveExec(allRows)

    const queued = allRows.filter(row => row.status === 'queued')
    const runnableUnblocked = queued.filter(row => !this.blockedReason(row))
    const pendingExclusiveQueue = runnableUnblocked.filter(row => row.accessMode !== 'live_read')

    const reservedWorkspaces = new Map<string, Set<AccessMode>>()
    const selected: TicketIndexRow[] = []

    for (const candidate of runnableUnblocked) {
      const backoffUntil = this.poolBackoffUntil.get(candidate.poolKey) ?? 0
      if (nowMs < backoffUntil) continue
      if (poolFree[candidate.poolKey] <= 0) continue
      if (candidate.accessMode === 'exclusive_exec' && exclusiveExecFree <= 0) continue
      if (!this.canAcquireLease(candidate, currentLeases, pendingExclusiveQueue, reservedWorkspaces)) continue

      selected.push(candidate)
      poolFree[candidate.poolKey]--
      if (candidate.accessMode === 'exclusive_exec') exclusiveExecFree--
      if (!isNoWorkspace(candidate.workspaceDir)) {
        const modes = reservedWorkspaces.get(candidate.workspaceDir) ?? new Set<AccessMode>()
        modes.add(candidate.accessMode)
        reservedWorkspaces.set(candidate.workspaceDir, modes)
      }
    }
    return selected
  }

  runnable(): TicketView[] {
    return this.selectRunnable().map(row => this.view(row))
  }

  private resolveRoleModel(poolKey: PoolKey, role: AgentRole): RoleModel {
    const roles = this.settings.pools[poolKey].roles
    if (role === 'router') return roles.router
    if (role === 'reviewer') return roles.reviewer ?? roles.worker
    if (role === 'watchdog') return roles.watchdog
    return roles.worker
  }

  private buildLaunchInstructions(row: TicketIndexRow, dependencyReports: Record<string, string>): string {
    const base = this.resolveRequirementsWithText(row.id).map(item => item.text).join('\n\n')
    const deps = Object.entries(dependencyReports)
    if (!deps.length) return base
    const lines = deps.map(([depId, repRef]) => {
      const repId = repRef.startsWith('report:') ? repRef.slice('report:'.length) : repRef
      const summary = this.getReport(repId)?.summary
      return summary ? `- ${depId} (${repRef}): ${bounded(summary, 1200)}` : `- ${depId}: ${repRef}`
    }).join('\n')
    return `${base}\n\n[前置依赖产物]\n${lines}`
  }

  beginLaunch(ticketId: string): DispatchHandle | null {
    return this.store.atomic(() => {
      const row = this.requireTicket(ticketId)
      if (!this.selectRunnable().some(candidate => candidate.id === row.id)) return null
      const core = this.coreTicket(row)
      const assignment = latestAssignment(core)
      if (!assignment || assignment.state !== 'pending' || !this.store.hasEffect('launch', assignment.id)) {
        return null
      }
      const generation = row.activeGeneration + 1
      const launchAttemptId = randomUUID()
      const at = this.now()
      if (!isNoWorkspace(row.workspaceDir)) {
        this.store.acquireLease({
          workspaceDir: row.workspaceDir,
          ticketId: row.id,
          repoCommonDir: row.repoCommonDir,
          assignmentId: assignment.id,
          generation,
          mode: row.accessMode,
          dirty: false,
          acquiredAt: at,
        })
      }
      this.store.updateTicketIndex({
        ...row,
        status: 'launching',
        activeAssignmentId: assignment.id,
        activeGeneration: generation,
        launchAttemptId,
        waitReason: null,
        updatedAt: at,
      })
      const dependencyReports = Object.fromEntries(
        row.dependencies.map(depId => [depId, reportRef(this.requireTicket(depId).latestReportId!)]),
      )
      const ctx: LaunchContext = {
        ticketId: row.id,
        assignmentId: assignment.id,
        generation,
        launchAttemptId,
        role: row.role,
        accessMode: row.accessMode,
        repoCommonDir: row.repoCommonDir,
        workspaceDir: row.workspaceDir,
        instructions: this.buildLaunchInstructions(row, dependencyReports),
        workerMcpUrl: this.workerMcpUrl,
        workerTokenPath: this.workerTokenPathFor(row.id, assignment.id, generation),
      }
      this.onLaunchPrepared?.(ctx)
      return {
        ticketId: row.id,
        poolKey: row.poolKey,
        ctx,
        roleModel: this.resolveRoleModel(row.poolKey, row.role),
      }
    })
  }

  recordWorkerHandle(handle: WorkerHandle, ctx: LaunchContext): void {
    this.store.atomic(() => {
      const row = this.requireTicket(ctx.ticketId)
      const dependencyReports = Object.fromEntries(
        row.dependencies.map(depId => [depId, reportRef(this.requireTicket(depId).latestReportId!)]),
      )
      this.store.saveWorkerHandle({
        assignmentId: ctx.assignmentId,
        ticketId: ctx.ticketId,
        generation: ctx.generation,
        adapter: handle.adapter,
        hostSessionId: handle.hostSessionId,
        hostTurnId: handle.hostTurnId ?? null,
        pgid: handle.pgid ?? null,
        launchAttemptId: ctx.launchAttemptId,
        requirementsVersion: row.requirementsVersion,
        accessMode: ctx.accessMode,
        workspaceDir: ctx.workspaceDir,
        dependencyReports,
        status: 'launching',
        startedAt: this.now(),
        endedAt: null,
      })
    })
    this.onWorkerHandleSaved?.(handle)
  }

  recordTokenUsage(assignmentId: string, generation: number, usage: TokenUsageSummary): TicketView | null {
    return this.store.atomic(() => {
      const handle = this.store.getWorkerHandle(assignmentId)
      if (!handle || handle.generation !== generation) return null
      if (isSameTokenUsage(handle.tokenUsage, usage)) return null
      if (!this.store.updateWorkerUsage(assignmentId, generation, usage)) return null
      const row = this.store.getTicketIndex(handle.ticketId)
      return row ? this.view(row) : null
    })
  }

  confirmLaunch({
    ticketId,
    assignmentId,
    generation,
    launchAttemptId,
    handle,
  }: {
    ticketId: string
    assignmentId: string
    generation: number
    launchAttemptId: string
    handle: WorkerHandle
  }): AssignmentView | null {
    return this.store.atomic(() => {
      const row = this.requireTicket(ticketId)
      if (
        row.status !== 'launching'
        || row.activeAssignmentId !== assignmentId
        || row.activeGeneration !== generation
        || row.launchAttemptId !== launchAttemptId
      ) {
        return null
      }
      const core = this.coreTicket(row)
      const coreAssignment = latestAssignment(core)
      if (!coreAssignment || coreAssignment.id !== assignmentId || coreAssignment.state !== 'pending') return null
      if (!this.store.launched(assignmentId)) return null

      const dependencyReports = Object.fromEntries(
        row.dependencies.map(depId => [depId, reportRef(this.requireTicket(depId).latestReportId!)]),
      )
      const savedHandle: WorkerHandleRow = {
        assignmentId,
        ticketId: row.id,
        generation,
        adapter: handle.adapter,
        hostSessionId: handle.hostSessionId,
        hostTurnId: handle.hostTurnId ?? null,
        pgid: handle.pgid ?? null,
        launchAttemptId,
        requirementsVersion: row.requirementsVersion,
        accessMode: row.accessMode,
        workspaceDir: row.workspaceDir,
        dependencyReports,
        status: 'running',
        startedAt: this.now(),
        endedAt: null,
      }
      this.store.saveWorkerHandle(savedHandle)
      this.store.updateTicketIndex({
        ...row,
        status: 'running',
        launchAttemptId: null,
        waitReason: null,
        updatedAt: this.now(),
      })
      this.engine.assignmentStarted(core.id, assignmentId)
      if (handle.hostTurnId) {
        this.saveTurnRecord(assignmentId, handle.hostTurnId, row.requirementsVersion)
      }
      return this.toAssignmentView(savedHandle)
    })
  }

  abortLaunch({
    ticketId,
    poolKey,
    assignmentId,
    generation,
    launchAttemptId,
    reason,
    isRateLimit429 = false,
  }: {
    ticketId: string
    poolKey: PoolKey
    assignmentId: string
    generation: number
    launchAttemptId: string
    reason: string
    isRateLimit429?: boolean
  }): TicketView {
    return this.store.atomic(() => {
      const row = this.requireTicket(ticketId)
      if (
        row.status !== 'launching'
        || row.activeAssignmentId !== assignmentId
        || row.activeGeneration !== generation
        || row.launchAttemptId !== launchAttemptId
      ) {
        return this.view(row)
      }
      this.store.releaseLease(row.id, assignmentId)
      this.onGenerationEnded?.(assignmentId, generation)
      if (isRateLimit429) {
        this.markPoolRateLimited(poolKey)
        this.store.updateTicketIndex({
          ...row,
          status: 'queued',
          activeAssignmentId: null,
          launchAttemptId: null,
          waitReason: `宿主限流退避: ${reason}`,
          updatedAt: this.now(),
        })
      } else {
        const core = this.coreTicket(row)
        const existingHandle = this.store.getWorkerHandle(assignmentId)
        if (existingHandle) {
          this.store.saveWorkerHandle({ ...existingHandle, status: 'failed', endedAt: this.now() })
        }
        this.store.launched(assignmentId)
        if (runningAssignment(core)?.id === assignmentId) {
          this.engine.report(core.id, { state: 'failed', summary: reason })
        }
        this.store.updateTicketIndex({
          ...row,
          status: 'failed',
          launchAttemptId: null,
          waitReason: reason,
          updatedAt: this.now(),
        })
      }
      return this.view(this.requireTicket(row.id))
    })
  }

  async reconcileStartup(adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>): Promise<string[]> {
    const reconciled: string[] = []
    const launching = this.store.listTicketIndices({ status: 'launching' })
    for (const row of launching) {
      if (!row.activeAssignmentId || !row.launchAttemptId) continue
      const handle = this.store.getWorkerHandle(row.activeAssignmentId)
      if (!handle) {
        this.store.atomic(() => {
          const fresh = this.requireTicket(row.id)
          if (fresh.status !== 'launching' || fresh.activeAssignmentId !== row.activeAssignmentId) return
          this.store.releaseLease(fresh.id, fresh.activeAssignmentId ?? undefined)
          if (fresh.activeAssignmentId) {
            this.onGenerationEnded?.(fresh.activeAssignmentId, fresh.activeGeneration)
          }
          this.store.updateTicketIndex({
            ...fresh,
            status: 'queued',
            activeAssignmentId: null,
            launchAttemptId: null,
            waitReason: '启动恢复：未检测到外部进程句柄，已重置排队',
            updatedAt: this.now(),
          })
          reconciled.push(fresh.id)
        })
        continue
      }

      const adapter = adapters[handle.adapter]
      const q: QuiescenceState = adapter
        ? await adapter.confirmQuiescence({
          adapter: handle.adapter,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          hostSessionId: handle.hostSessionId,
          hostTurnId: handle.hostTurnId,
          pgid: handle.pgid,
        })
        : { quiescent: true }

      if (!q.quiescent) {
        const adopted = this.confirmLaunch({
          ticketId: row.id,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          launchAttemptId: row.launchAttemptId,
          handle: {
            adapter: handle.adapter,
            assignmentId: handle.assignmentId,
            generation: handle.generation,
            hostSessionId: handle.hostSessionId,
            hostTurnId: handle.hostTurnId,
            pgid: handle.pgid,
          },
        })
        if (adopted) reconciled.push(row.id)
      } else {
        this.store.atomic(() => {
          const fresh = this.requireTicket(row.id)
          if (fresh.status !== 'launching' || fresh.activeAssignmentId !== handle.assignmentId) return
          if (fresh.accessMode === 'write') {
            this.store.markLeaseDirty(fresh.id, handle.assignmentId, handle.generation, true)
            this.store.saveWorkerHandle({ ...handle, status: 'interrupted', endedAt: this.now() })
            this.onGenerationEnded?.(handle.assignmentId, handle.generation)
            this.store.updateTicketIndex({
              ...fresh,
              status: 'needs_reconcile',
              launchAttemptId: null,
              waitReason: '启动恢复：write 执行句柄已静默但未完成确权，需人工核对',
              updatedAt: this.now(),
            })
          } else {
            this.store.releaseLease(fresh.id, handle.assignmentId)
            this.store.saveWorkerHandle({ ...handle, status: 'interrupted', endedAt: this.now() })
            this.onGenerationEnded?.(handle.assignmentId, handle.generation)
            this.store.updateTicketIndex({
              ...fresh,
              status: 'queued',
              activeAssignmentId: null,
              launchAttemptId: null,
              waitReason: '启动恢复：已静默清理只读中断句柄并重排',
              updatedAt: this.now(),
            })
          }
          reconciled.push(fresh.id)
        })
      }
    }
    return reconciled
  }

  start(id: string, { hostSessionId, hostTurnId = null, adapter = 'memory' }: {
    hostSessionId: string
    hostTurnId?: string | null
    adapter?: WorkerHandle['adapter']
  }): AssignmentView {
    requiredText(hostSessionId, '执行线程')
    const dispatch = this.beginLaunch(id)
    if (!dispatch) throw new Error(`工单 ${id} 当前不可派发`)
    const handle: WorkerHandle = {
      adapter,
      assignmentId: dispatch.ctx.assignmentId,
      generation: dispatch.ctx.generation,
      hostSessionId,
      hostTurnId,
    }
    this.recordWorkerHandle(handle, dispatch.ctx)
    const confirmed = this.confirmLaunch({
      ticketId: dispatch.ticketId,
      assignmentId: dispatch.ctx.assignmentId,
      generation: dispatch.ctx.generation,
      launchAttemptId: dispatch.ctx.launchAttemptId,
      handle,
    })
    if (!confirmed) throw new Error(`工单 ${id} 两阶段启动确权失败`)
    return confirmed
  }

  setTurn(
    id: string,
    turnId: string,
    assignmentId?: string,
    generation?: number,
    requirementsVersion?: number,
  ): TicketView {
    requiredText(turnId, '执行轮')
    return this.store.atomic(() => {
      const row = this.requireTicket(id)
      const handle = this.activeHandle(row)
      if (!handle) return this.view(row)
      if (assignmentId !== undefined && handle.assignmentId !== assignmentId) return this.view(row)
      if (generation !== undefined && handle.generation !== generation) return this.view(row)
      const version = requirementsVersion ?? handle.requirementsVersion
      const known = this.listTurnRecords(handle.assignmentId).some(item => item.turnId === turnId)
      if ((known && handle.hostTurnId !== turnId) || version < handle.requirementsVersion) return this.view(row)
      if (!Number.isSafeInteger(version) || version > row.requirementsVersion) {
        throw new Error(`工单 ${row.id} 的要求版本无效`)
      }
      this.saveTurnRecord(handle.assignmentId, turnId, version)
      this.store.saveWorkerHandle({ ...handle, hostTurnId: turnId, requirementsVersion: version })
      this.store.updateTicketIndex({ ...row, updatedAt: this.now() })
      return this.view(this.requireTicket(row.id))
    })
  }

  pendingInputs(id: string): WorkerInput[] {
    const row = this.requireTicket(id)
    if (
      STOP_REQUESTED_STATUSES.has(row.status)
      || TERMINAL_STATUSES.has(row.status)
      || ['paused', 'needs_reconcile', 'verifying'].includes(row.status)
    ) {
      return []
    }
    const core = this.coreTicket(row)
    const versions = new Map(this.getRequirementHistory(row.id).map(item => [item.triggerId, item.version]))
    const inputs: WorkerInput[] = []
    for (const input of core.inputs) {
      if (!core.undelivered.includes(input.id)) continue
      if (input.kind === 'trigger') {
        const trigger = this.store.triggers.get(input.triggerId)
        if (!trigger) continue
        const requirementsVersion = versions.get(trigger.id)
        const text = this.triggerText(trigger)
        const ref = typeof trigger.meta.eventId === 'string' ? eventRef(trigger.meta.eventId) : `trigger:${trigger.id}`
        const kind: WorkerInput['kind'] = trigger.meta.attentionReply === true
          ? 'attention_reply'
          : (requirementsVersion ? 'follow' : 'event')
        inputs.push({
          id: input.id,
          attemptId: key('attempt', row.id, input.id, String(row.activeGeneration)),
          text,
          kind,
          ref,
          ...(requirementsVersion !== undefined ? { requirementsVersion } : {}),
        })
      } else if (input.kind === 'text' || input.kind === 'resumed') {
        const text = input.kind === 'text'
          ? input.text
          : `恢复工单执行，请结合补充消息 ${eventRef(this.store.triggers.get(input.triggerId)?.meta.eventId as string ?? input.triggerId)} 继续。`
        inputs.push({
          id: input.id,
          attemptId: key('attempt', row.id, input.id, String(row.activeGeneration)),
          text,
          kind: 'note',
          ref: `input:${row.id}:${input.id}`,
        })
      }
    }
    return inputs
  }

  markInputsDelivered(
    id: string,
    assignmentId: string,
    generation: number,
    inputIds: readonly string[],
    hostTurnId?: string,
  ): boolean {
    if (!inputIds.length) return false
    return this.store.atomic(() => {
      const row = this.requireTicket(id)
      const handle = this.activeHandle(row)
      if (!handle || handle.assignmentId !== assignmentId || handle.generation !== generation) return false
      const core = this.coreTicket(row)
      this.engine.inputsDelivered(core.id, assignmentId, [...inputIds])
      this.engine.inputsRead(core.id, [...inputIds])
      if (hostTurnId && !handle.hostTurnId) {
        this.saveTurnRecord(handle.assignmentId, hostTurnId, row.requirementsVersion)
        this.store.saveWorkerHandle({
          ...handle,
          hostTurnId,
          requirementsVersion: row.requirementsVersion,
        })
      }
      if (!this.coreTicket(row).undelivered.length) this.store.delivered(assignmentId)
      this.store.updateTicketIndex({ ...row, updatedAt: this.now() })
      return true
    })
  }

  private ensurePendingAssignmentForResume(core: Ticket, reason: string): void {
    const latest = latestAssignment(core)
    if (latest?.state === 'pending') return
    if (core.ended) return
    if (runningAssignment(core)) {
      this.engine.report(core.id, { state: 'failed', summary: reason })
      this.engine.retryTicket(core.id)
    }
  }

  follow({
    opId,
    id,
    text,
    mode,
  }: {
    opId: string
    id: string
    text: string
    mode?: AccessMode | 'read'
  }): TicketView {
    const initial = this.requireTicket(id)
    const ticketId = initial.id
    this.operation(opId, `follow:${ticketId}`, () => {
      requiredText(text, '补充要求')
      const row = this.requireTicket(ticketId)
      if (row.status === 'cancelled' || row.status === 'cancel_requested') {
        throw new Error(`工单 ${row.id} 已撤回执行授权`)
      }
      const nextMode = mode !== undefined ? parseAccessMode(mode) : row.accessMode
      if (isNoWorkspace(row.workspaceDir) && nextMode !== 'live_read') {
        throw new Error('无目录工单仅支持 live_read 访问模式，禁止升级为 write 或 exclusive_exec')
      }
      if ((row.role === 'reviewer' || row.role === 'router' || row.role === 'watchdog') && nextMode !== 'live_read') {
        throw new Error('只读角色仅允许 live_read 模式')
      }
      const core = this.coreTicket(row)
      const activeHandle = this.activeHandle(row)
      const at = this.now()
      if (row.status === 'waiting') {
        const pendingAttention = this.store.getPendingAttentionForTicket(row.id)
        if (pendingAttention) {
          this.store.saveAttention({ ...pendingAttention, status: 'withdrawn', resolvedAt: at })
        }
        if (!core.ended && runningAssignment(core)) {
          this.engine.report(core.id, { state: 'progress', summary: '补充要求替代挂起 Attention', question: null })
        }
        if (activeHandle && activeHandle.status === 'waiting') {
          this.store.saveWorkerHandle({ ...activeHandle, status: 'stopped', endedAt: at })
          const existingLease = this.store.listLeases(row.workspaceDir).find(
            lease => lease.ticketId === row.id && lease.assignmentId === activeHandle.assignmentId,
          )
          if (existingLease && !existingLease.dirty) {
            this.store.releaseLease(row.id, activeHandle.assignmentId)
          }
          this.onGenerationEnded?.(activeHandle.assignmentId, activeHandle.generation)
        }
      }
      const needsRestart = !activeHandle || row.status === 'paused' || row.status === 'failed' || row.status === 'waiting'
      if (needsRestart) {
        this.ensurePendingAssignmentForResume(core, '补充要求触发重新入池')
      }
      const eventId = key('follow', opId)
      const originTrigger = this.store.triggers.get(core.origin.triggerId)
      const thread = localThread(row.id)
      const trigger = this.makeTrigger({
        id: key('trigger', eventId),
        threads: [thread],
        text: '',
        eventId,
        human: true,
        channel: originTrigger?.channel ?? core.channels[0],
      })
      this.saveEventRecord({
        id: eventId,
        workspace: row.workspaceDir,
        source: 'user',
        summary: bounded(text),
        text,
        at: this.now(),
      }, [thread])
      this.engine.receive(trigger)
      const nextVersion = row.requirementsVersion + 1
      this.appendRequirement(row.id, { version: nextVersion, triggerId: trigger.id, mode: nextMode })

      let nextStatus = row.status
      let stopTarget = row.stopTarget
      let waitReason = row.waitReason
      if (
        activeHandle
        && (row.status === 'running' || row.status === 'verifying' || row.status === 'launching')
        && activeHandle.accessMode !== nextMode
        && !STOP_REQUESTED_STATUSES.has(row.status)
      ) {
        nextStatus = 'pause_requested'
        stopTarget = 'queued'
        waitReason = '等待旧执行退出并按新访问模式重新入池'
      } else if (['completed', 'failed', 'paused', 'waiting'].includes(row.status)) {
        nextStatus = 'queued'
        waitReason = null
      }

      this.store.updateTicketIndex({
        ...row,
        accessMode: nextMode,
        status: nextStatus,
        requirementsVersion: nextVersion,
        stopTarget,
        waitReason,
        summary: null,
        latestReportId: null,
        updatedAt: this.now(),
      })
      return ticketId
    })
    return this.view(this.requireTicket(ticketId))
  }

  subscribeThread({
    opId,
    ticketId,
    thread,
    contextOnly = false,
  }: {
    opId: string
    ticketId: string
    thread: string
    contextOnly?: boolean
  }): { readonly ticketId: string; readonly threadKey: string; readonly contextOnly: boolean } {
    const ref = parseThreadRef(thread)
    const initial = this.requireTicket(ticketId)
    return this.operation(opId, `subscribe:${initial.id}:${threadKey(ref)}`, () => {
      const row = this.requireTicket(initial.id)
      if (TERMINAL_STATUSES.has(row.status) && row.status !== 'completed') {
        throw new Error(`工单 ${row.id} 当前状态 (${row.status}) 不支持绑定 Thread`)
      }
      if (contextOnly) {
        this.engine.followForContext(row.coreId, ref)
      } else {
        this.engine.bindThread(row.coreId, ref, false)
      }
      return {
        ticketId: row.id,
        threadKey: threadKey(ref),
        contextOnly,
      }
    })
  }

  unsubscribeThread({
    opId,
    thread,
    ticketId,
    reason,
  }: {
    opId: string
    thread: string
    ticketId?: string
    reason?: string
  }): { readonly threadKey: string; readonly ticketId: string | null; readonly unsubscribed: boolean } {
    const ref = parseThreadRef(thread)
    const normalizedKey = threadKey(ref)
    return this.operation(opId, `unsubscribe:${ticketId ?? 'all'}:${normalizedKey}`, () => {
      if (ticketId) {
        const row = this.requireTicket(ticketId)
        this.engine.markUnrelated(row.coreId, normalizedKey, reason?.trim() || '用户取消订阅')
        return { threadKey: normalizedKey, ticketId: row.id, unsubscribed: true }
      }
      const unsubscribed = this.engine.unsubscribe(normalizedKey)
      return { threadKey: normalizedKey, ticketId: null, unsubscribed }
    })
  }

  ingestEvent(input: {
    opId: string
    source: string
    thread: string
    workspace?: string
    text: string
    human?: boolean
    actorId?: string
    metadata?: Record<string, unknown>
  }): {
    readonly route: 'fast_path_direct' | 'slow_path_router' | 'duplicate' | 'filtered'
    readonly eventRef: string
    readonly threadKey: string
    readonly fanoutTicketIds: readonly string[]
  } {
    requiredText(input.source, 'source')
    requiredText(input.text, 'text')
    const ref = parseThreadRef(input.thread)
    const normalizedThreadKey = threadKey(ref)
    const resolvedWorkspace = input.workspace?.trim()
      ? this.resolveSubmitWorkspace(input.workspace)
      : NO_WORKSPACE_SCOPE

    return this.operation(input.opId, `ingest:${input.source}:${normalizedThreadKey}`, () => {
      const eventId = key('evt', input.opId)
      const at = this.now()
      const human = input.human !== false
      const trigger: Trigger = {
        id: key('trigger', eventId),
        source: input.source.trim(),
        threads: [ref],
        text: input.text,
        human,
        at,
        actor: {
          source: input.source.trim(),
          id: input.actorId?.trim() || (human ? 'owner' : 'bot'),
        },
        addressed: 'direct',
        meta: {
          eventId,
          ...(input.metadata ?? {}),
        },
      }
      this.saveEventRecord({
        id: eventId,
        workspace: resolvedWorkspace,
        source: 'event',
        summary: bounded(input.text),
        text: input.text,
        triggerId: trigger.id,
        at,
      }, [ref])

      const received = this.engine.receive(trigger)
      if (received === 'duplicate' || received === 'filtered') {
        return {
          route: received,
          eventRef: eventRef(eventId),
          threadKey: normalizedThreadKey,
          fanoutTicketIds: [],
        }
      }

      const disposition = this.store.triggers.disposition(trigger.id)
      const fanoutCoreIds = disposition?.fanout ?? []
      if (fanoutCoreIds.length > 0) {
        const allRows = this.store.listTicketIndices()
        const byCoreId = new Map(allRows.map(row => [row.coreId, row]))
        const fanoutTicketIds: string[] = []
        for (const coreId of fanoutCoreIds) {
          const row = byCoreId.get(coreId)
          if (!row) continue
          fanoutTicketIds.push(row.id)
          const core = this.coreTicket(row)
          const canResume = human
            && core.ended?.by !== 'human'
            && ['completed', 'failed', 'paused', 'waiting'].includes(row.status)
            && !this.activeHandle(row)
          if (canResume) {
            const nextVersion = row.requirementsVersion + 1
            this.appendRequirement(row.id, { version: nextVersion, triggerId: trigger.id, mode: row.accessMode })
            this.ensurePendingAssignmentForResume(core, '订阅 Thread 收到新事件自动唤醒')
            this.store.updateTicketIndex({
              ...row,
              status: 'queued',
              requirementsVersion: nextVersion,
              waitReason: null,
              summary: null,
              latestReportId: null,
              updatedAt: at,
            })
          }
        }
        return {
          route: 'fast_path_direct',
          eventRef: eventRef(eventId),
          threadKey: normalizedThreadKey,
          fanoutTicketIds,
        }
      }

      const routerSessions = this.store.listRouterSessions()
        .filter(s => resolvedWorkspace === NO_WORKSPACE_SCOPE || s.workspaceDir === resolvedWorkspace)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      const targetRouter = routerSessions.find(s => s.status === 'active')
        ?? routerSessions[0]
        ?? this.store.listRouterSessions().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
      if (targetRouter) {
        this.store.enqueueOutbox({
          id: key('slow-event', eventId),
          channel: buildChannelRef({
            surface: targetRouter.surface,
            clientSessionId: targetRouter.clientSessionId,
          }, targetRouter.workspaceDir),
          kind: 'notice',
          text: `[新事件待评估] ${eventRef(eventId)} (${normalizedThreadKey}): ${bounded(input.text, 120)}（可调用 sa_submit 关联 eventRef 或 sa_read 展开）`,
        }, true)
      }

      return {
        route: 'slow_path_router',
        eventRef: eventRef(eventId),
        threadKey: normalizedThreadKey,
        fanoutTicketIds: [],
      }
    })
  }

  control({ opId, id, action }: { opId: string; id: string; action: ControlAction }): TicketView {
    const initial = this.requireTicket(id)
    const ticketId = initial.id
    this.operation(opId, `control:${ticketId}:${action}`, () => {
      const row = this.requireTicket(ticketId)
      const activeHandle = this.activeHandle(row)
      if (action === 'resume') {
        if (activeHandle || !['paused', 'failed', 'needs_reconcile'].includes(row.status)) {
          if (row.status === 'queued' || row.status === 'running' || row.status === 'launching') return ticketId
          throw new Error(`工单 ${row.id} 当前无法继续，状态为 ${row.status}`)
        }
        const core = this.coreTicket(row)
        if (!this.policy.revalidate(core.mandate)) {
          throw new Error(`工单 ${row.id} 的 Mandate 已不再受当前 Policy 授权`)
        }
        this.ensurePendingAssignmentForResume(core, '人工恢复工单')
        this.store.updateTicketIndex({
          ...row,
          status: 'queued',
          waitReason: null,
          updatedAt: this.now(),
        })
        return ticketId
      }

      if (action === 'pause' || action === 'cancel') {
        if (
          ['cancelled', 'completed', 'cancel_requested'].includes(row.status)
          || (row.status === 'failed' && action === 'pause')
        ) {
          return ticketId
        }
        const target = action === 'cancel' ? 'cancelled' : 'paused'
        if (activeHandle) {
          this.store.updateTicketIndex({
            ...row,
            status: action === 'cancel' ? 'cancel_requested' : 'pause_requested',
            stopTarget: target,
            waitReason: '等待执行轮中断并确认 Quiescence 后释放租约',
            updatedAt: this.now(),
          })
          return ticketId
        }
        if (target === 'cancelled') {
          this.engine.stopTicket(row.coreId, '用户取消')
          this.store.releaseLease(row.id)
        }
        this.store.updateTicketIndex({
          ...row,
          status: target,
          stopTarget: null,
          waitReason: null,
          updatedAt: this.now(),
        })
        return ticketId
      }
      throw new Error('工单控制动作无效')
    })
    return this.view(this.requireTicket(ticketId))
  }

  private endCoreAssignmentAndRetry(coreId: string, handle: WorkerHandleRow, status: AssignmentStatus, reason: string): void {
    this.store.saveWorkerHandle({ ...handle, status, endedAt: this.now() })
    const core = this.store.tickets.get(coreId)
    if (core && !core.ended && runningAssignment(core)?.id === handle.assignmentId) {
      this.engine.report(coreId, { state: 'failed', summary: reason })
      this.engine.retryTicket(coreId)
    }
  }

  confirmStopped(id: string, assignmentId: string, generation: number): TicketView {
    return this.store.atomic(() => {
      const row = this.requireTicket(id)
      const handle = this.activeHandle(row)
      const target = row.stopTarget
      if (!handle || handle.assignmentId !== assignmentId || handle.generation !== generation || !target) {
        return this.view(row)
      }
      if (target === 'cancelled') {
        this.store.saveWorkerHandle({ ...handle, status: 'stopped', endedAt: this.now() })
        this.engine.stopTicket(row.coreId, '用户取消')
      } else {
        this.endCoreAssignmentAndRetry(
          row.coreId,
          handle,
          'stopped',
          target === 'paused' ? '用户暂停' : '访问模式变更重启',
        )
      }
      this.store.releaseLease(row.id, assignmentId)
      this.onGenerationEnded?.(assignmentId, generation)
      this.store.updateTicketIndex({
        ...row,
        status: target,
        activeAssignmentId: target === 'queued' ? null : row.activeAssignmentId,
        launchAttemptId: null,
        stopTarget: null,
        waitReason: null,
        updatedAt: this.now(),
      })
      return this.view(this.requireTicket(row.id))
    })
  }

  confirmInterrupted(id: string, assignmentId: string, generation: number, reason: string): TicketView {
    return this.store.atomic(() => {
      const row = this.requireTicket(id)
      if (row.stopTarget) return this.confirmStopped(id, assignmentId, generation)
      const handle = this.activeHandle(row)
      if (!handle || handle.assignmentId !== assignmentId || handle.generation !== generation) return this.view(row)
      this.endCoreAssignmentAndRetry(row.coreId, handle, 'interrupted', reason)
      this.store.releaseLease(row.id, assignmentId)
      this.onGenerationEnded?.(assignmentId, generation)
      this.store.updateTicketIndex({
        ...row,
        status: 'queued',
        activeAssignmentId: null,
        launchAttemptId: null,
        waitReason: reason,
        updatedAt: this.now(),
      })
      return this.view(this.requireTicket(row.id))
    })
  }

  progress(id: string, input: ProgressInput): TicketView {
    return this.store.atomic(() => {
      const row = this.requireTicket(id)
      const handle = this.activeHandle(row)
      if (
        !handle
        || handle.assignmentId !== input.assignmentId
        || handle.generation !== input.generation
        || STOP_REQUESTED_STATUSES.has(row.status)
        || ['needs_reconcile', 'verifying'].includes(row.status)
      ) {
        return this.view(row)
      }
      let summary = row.summary
      let latestReportId = row.latestReportId
      let checkpointAt = row.checkpointAt
      if (input.checkpoint !== undefined || input.evidence !== undefined) {
        checkpointAt = this.now()
        const fullSummary = input.checkpoint ?? row.summary ?? '执行检查点'
        const reportId = randomUUID()
        this.saveReport({
          id: reportId,
          ticketId: row.id,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          threadId: handle.hostSessionId,
          turnId: handle.hostTurnId,
          requirementsVersion: handle.requirementsVersion,
          summary: fullSummary,
          accepted: false,
          state: 'progress',
          at: checkpointAt,
        }, evidenceList(input.evidence))
        summary = bounded(fullSummary)
        latestReportId = reportId
        const core = this.coreTicket(row)
        if (!core.ended && runningAssignment(core)?.id === handle.assignmentId) {
          this.engine.report(core.id, { state: 'progress', summary: fullSummary })
        }
      }
      this.store.updateTicketIndex({
        ...row,
        summary,
        latestReportId,
        checkpointAt,
        updatedAt: this.now(),
      })
      return this.view(this.requireTicket(row.id))
    })
  }

  raiseAttention(input: {
    id: string
    assignmentId: string
    generation: number
    kind: AttentionKind
    prompt: string
    options?: readonly string[]
    dirtyWorktree?: boolean
    expiresAt?: string
  }): AttentionRecord {
    requiredText(input.prompt, '提问或审批内容')
    return this.store.atomic(() => {
      const row = this.requireTicket(input.id)
      const handle = this.activeHandle(row)
      if (
        !handle
        || handle.assignmentId !== input.assignmentId
        || handle.generation !== input.generation
        || (row.status !== 'running' && row.status !== 'waiting')
        || row.stopTarget !== null
      ) {
        throw new Error(`工单 ${row.id} 当前执行代次已变更，拒绝创建 Attention`)
      }
      const previous = this.store.getPendingAttentionForTicket(row.id)
      const at = this.now()
      if (previous) {
        this.store.saveAttention({ ...previous, status: 'withdrawn', resolvedAt: at })
      }
      const core = this.coreTicket(row)
      this.engine.report(core.id, { state: 'waiting', summary: input.prompt, question: input.prompt })
      const reply = this.engine.reply({
        purpose: 'attention',
        ticketId: core.id,
        question: input.prompt,
        text: input.prompt,
      })
      this.store.markOutboxImmediate(reply.id)
      const coreAfter = this.coreTicket(row)
      const coreAttentionId = coreAfter.attention?.id ?? null
      this.engine.turnEnded(core.id, handle.assignmentId)

      const record: AttentionRecord = {
        id: randomUUID(),
        coreAttentionId,
        ticketId: row.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: input.kind,
        prompt: input.prompt,
        options: input.options ? [...input.options] : null,
        status: 'pending',
        response: null,
        createdAt: at,
        resolvedAt: null,
        expiresAt: input.expiresAt ?? null,
      }
      this.store.saveAttention(record)

      const keepDirtyWriteLease = row.accessMode === 'write' && input.dirtyWorktree !== false
      if (keepDirtyWriteLease) {
        this.store.markLeaseDirty(row.id, handle.assignmentId, handle.generation, true)
      } else {
        this.store.releaseLease(row.id, handle.assignmentId)
      }
      this.store.saveWorkerHandle({ ...handle, status: 'waiting' })
      this.store.updateTicketIndex({
        ...row,
        status: 'waiting',
        waitReason: keepDirtyWriteLease ? `等待人类处理 Attention (${reply.id})；脏工作树写锁保留` : `等待人类处理 Attention (${reply.id})`,
        summary: bounded(input.prompt),
        updatedAt: at,
      })
      return record
    })
  }

  resolveAttention(input: {
    opId: string
    attentionId: string
    reply?: string
    allow?: boolean
  }): TicketView {
    const attention = this.store.getAttention(input.attentionId)
    if (!attention) throw new Error(`找不到 Attention ${input.attentionId}`)
    const ticketId = attention.ticketId

    this.operation(input.opId, `attention-resolve:${attention.id}`, () => {
      const current = this.store.getAttention(input.attentionId)
      if (!current) throw new Error(`找不到 Attention ${input.attentionId}`)
      if (current.status !== 'pending') {
        throw new Error(`Attention ${current.id} 状态为 ${current.status}，无法重复处理`)
      }
      const row = this.requireTicket(current.ticketId)
      let answerText = input.reply?.trim() ?? ''
      if (!answerText && current.kind === 'approval') {
        answerText = input.allow ? '已批准继续执行' : '已拒绝该敏感操作'
      }
      if (current.kind === 'question' && !answerText) throw new Error('提问类 Attention 需要提供回复正文')

      const at = this.now()
      this.store.saveAttention({
        ...current,
        status: 'resolved',
        response: { ...(input.allow !== undefined ? { allow: input.allow } : {}), reply: answerText },
        resolvedAt: at,
      })

      const core = this.coreTicket(row)
      if (!core.ended && runningAssignment(core)) {
        this.engine.report(core.id, { state: 'progress', summary: `人类已响应: ${answerText}`, question: null })
        this.engine.report(core.id, { state: 'failed', summary: 'Attention 已回复，等待下一代次重新入池' })
        this.engine.retryTicket(core.id)
      }

      const handle = this.store.getWorkerHandle(current.assignmentId)
      if (handle && handle.status === 'waiting') {
        this.store.saveWorkerHandle({ ...handle, status: 'stopped', endedAt: at })
        this.onGenerationEnded?.(handle.assignmentId, handle.generation)
      }

      const eventId = key('attention-reply-event', input.opId)
      const originTrigger = this.store.triggers.get(core.origin.triggerId)
      const thread = localThread(row.id)
      const trigger: Trigger = {
        id: key('trigger', eventId),
        source: originTrigger?.source ?? `local:${row.surface}`,
        threads: [thread],
        text: '',
        human: true,
        at,
        actor: { source: originTrigger?.source ?? `local:${row.surface}`, id: 'owner' },
        addressed: 'direct',
        ...(originTrigger?.channel ? { channel: originTrigger.channel } : {}),
        meta: { eventId, attentionId: current.id, attentionReply: true },
      }
      this.saveEventRecord({
        id: eventId,
        workspace: row.workspaceDir,
        source: 'user',
        summary: bounded(answerText),
        text: answerText,
        at,
      }, [thread])
      this.engine.receive(trigger)

      this.store.updateTicketIndex({
        ...row,
        status: 'queued',
        launchAttemptId: null,
        waitReason: null,
        updatedAt: at,
      })
      return row.id
    })

    return this.view(this.requireTicket(ticketId))
  }

  private beginVerification(id: string, report: ReportInput): {
    proceed: boolean
    handle?: WorkerHandleRow
    row: TicketIndexRow
  } {
    requiredText(report.assignmentId, '执行记录')
    if (!Number.isSafeInteger(report.generation) || report.generation < 1) throw new Error('执行代次无效')
    if (!Number.isSafeInteger(report.requirementsVersion) || report.requirementsVersion < 1) throw new Error('回报的要求版本无效')
    requiredText(report.summary, '回报摘要')

    return this.store.atomic(() => {
      const row = this.requireTicket(id)
      const handle = this.store.getWorkerHandle(report.assignmentId)
      if (!handle || handle.ticketId !== row.id) throw new Error(`回报的执行记录不属于工单 ${row.id}`)
      const evidence = evidenceList(report.evidence)
      const turnConsistent = !handle.hostTurnId || !report.turnId || report.turnId === handle.hostTurnId
      const valid = (row.status === 'running' || row.status === 'waiting')
        && row.stopTarget === null
        && (handle.status === 'running' || handle.status === 'waiting')
        && row.activeAssignmentId === handle.assignmentId
        && report.generation === handle.generation
        && report.generation === row.activeGeneration
        && report.requirementsVersion === handle.requirementsVersion
        && report.requirementsVersion === row.requirementsVersion
        && turnConsistent

      const effectiveTurnId = report.turnId ?? handle.hostTurnId ?? null
      const effectiveThreadId = report.threadId ?? handle.hostSessionId
      let reportState: ReportRecord['state'] = 'stale'
      if (valid) reportState = report.accepted ? 'completed' : 'rejected'
      const reportId = key(
        'report',
        handle.assignmentId,
        String(handle.generation),
        effectiveThreadId,
        effectiveTurnId ?? '',
        String(report.requirementsVersion),
        report.summary,
        JSON.stringify(evidence),
        String(report.accepted),
        reportState,
      )
      const previous = this.getReport(reportId)
      if (previous && !(previous.state === 'stale' && valid)) return { proceed: false, row }
      const storedId = previous ? key('reconciled-report', reportId) : reportId

      if (!valid) {
        this.saveReport({
          id: storedId,
          ticketId: row.id,
          assignmentId: handle.assignmentId,
          generation: report.generation,
          threadId: effectiveThreadId,
          turnId: effectiveTurnId,
          requirementsVersion: report.requirementsVersion,
          summary: report.summary,
          accepted: false,
          state: 'stale',
          at: this.now(),
        }, evidence)
        return { proceed: false, row: this.requireTicket(row.id) }
      }

      let updatedHandle = handle
      if (report.turnId && !handle.hostTurnId) {
        this.saveTurnRecord(handle.assignmentId, report.turnId, report.requirementsVersion)
        updatedHandle = { ...handle, hostTurnId: report.turnId }
        this.store.saveWorkerHandle(updatedHandle)
      }

      if (!report.accepted) {
        this.saveReport({
          id: storedId,
          ticketId: row.id,
          assignmentId: updatedHandle.assignmentId,
          generation: updatedHandle.generation,
          threadId: effectiveThreadId,
          turnId: effectiveTurnId,
          requirementsVersion: report.requirementsVersion,
          summary: report.summary,
          accepted: false,
          state: 'rejected',
          at: this.now(),
        }, evidence)
        this.endCoreAssignmentAndRetry(row.coreId, updatedHandle, 'failed', report.summary)
        this.store.releaseLease(row.id, updatedHandle.assignmentId)
        this.onGenerationEnded?.(updatedHandle.assignmentId, updatedHandle.generation)
        this.store.updateTicketIndex({
          ...row,
          status: 'failed',
          summary: bounded(report.summary),
          waitReason: '执行方自行报告结果待回修',
          latestReportId: storedId,
          checkpointAt: this.now(),
          updatedAt: this.now(),
        })
        return { proceed: false, row: this.requireTicket(row.id) }
      }

      this.store.updateTicketIndex({
        ...row,
        status: 'verifying',
        waitReason: '正在确认进程静默与交付验收门禁',
        updatedAt: this.now(),
      })
      return { proceed: true, handle: updatedHandle, row: this.requireTicket(row.id) }
    })
  }

  prepareVerification(id: string, report: ReportInput): PreparedVerification {
    const start = this.beginVerification(id, report)
    return { ...start, view: this.view(start.row) }
  }

  async finishVerification(
    prepared: PreparedVerification,
    report: ReportInput,
    adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
  ): Promise<TicketView> {
    if (!prepared.proceed || !prepared.handle) return prepared.view
    const handle = prepared.handle
    const adapter = adapters[handle.adapter]

    const quiescence: QuiescenceState = adapter
      ? await adapter.confirmQuiescence({
        adapter: handle.adapter,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        hostSessionId: handle.hostSessionId,
        hostTurnId: handle.hostTurnId,
        pgid: handle.pgid,
      })
      : { quiescent: true }

    if (!quiescence.quiescent) {
      const pidText = quiescence.remainingPids?.length ? ` [${quiescence.remainingPids.join(',')}]` : ''
      return this.needsReconcile(
        prepared.row.id,
        `静默确权未通过: ${quiescence.reason ?? '仍有活跃子进程'}${pidText}`,
        handle.assignmentId,
        handle.generation,
      )
    }

    const stillVerifying = this.store.getTicketIndex(prepared.row.id)
    if (
      !stillVerifying
      || stillVerifying.status !== 'verifying'
      || stillVerifying.activeAssignmentId !== handle.assignmentId
      || stillVerifying.activeGeneration !== handle.generation
      || stillVerifying.stopTarget !== null
    ) {
      return this.view(stillVerifying ?? prepared.row)
    }

    const evidence = evidenceList(report.evidence)
    const gate = await this.landingGate({
      ticketId: stillVerifying.id,
      assignmentId: handle.assignmentId,
      generation: handle.generation,
      accessMode: handle.accessMode,
      gitDeliveryMode: stillVerifying.gitDeliveryMode,
      repoCommonDir: stillVerifying.repoCommonDir,
      workspaceDir: stillVerifying.workspaceDir,
      summary: report.summary,
      evidence,
    })

    return this.store.atomic(() => {
      const fresh = this.requireTicket(stillVerifying.id)
      const currentHandle = this.store.getWorkerHandle(handle.assignmentId)
      if (
        fresh.status !== 'verifying'
        || fresh.activeAssignmentId !== handle.assignmentId
        || fresh.activeGeneration !== handle.generation
        || fresh.requirementsVersion !== report.requirementsVersion
        || fresh.stopTarget !== null
        || !currentHandle
      ) {
        return this.view(fresh)
      }

      const at = this.now()
      const mergedEvidence = [...evidence, ...(gate.evidence ?? [])]
      const finalSummary = gate.summary ? `${report.summary}（${gate.summary}）` : report.summary
      const reportId = key(
        'report',
        currentHandle.assignmentId,
        String(currentHandle.generation),
        report.threadId ?? currentHandle.hostSessionId,
        report.turnId ?? currentHandle.hostTurnId ?? '',
        String(report.requirementsVersion),
        finalSummary,
        String(gate.passed),
      )

      if (!gate.passed) {
        this.saveReport({
          id: reportId,
          ticketId: fresh.id,
          assignmentId: currentHandle.assignmentId,
          generation: currentHandle.generation,
          threadId: report.threadId ?? currentHandle.hostSessionId,
          turnId: report.turnId ?? currentHandle.hostTurnId,
          requirementsVersion: report.requirementsVersion,
          summary: finalSummary,
          accepted: false,
          state: 'rejected',
          at,
        }, mergedEvidence)
        this.endCoreAssignmentAndRetry(fresh.coreId, currentHandle, 'failed', finalSummary)
        this.onGenerationEnded?.(currentHandle.assignmentId, currentHandle.generation)

        const canAutoRetry = fresh.gateRetries < this.maxGateRetries
        if (fresh.accessMode === 'write') {
          this.store.markLeaseDirty(fresh.id, currentHandle.assignmentId, currentHandle.generation, true)
        } else {
          this.store.releaseLease(fresh.id, currentHandle.assignmentId)
        }
        this.store.updateTicketIndex({
          ...fresh,
          status: canAutoRetry ? 'queued' : 'failed',
          gateRetries: fresh.gateRetries + 1,
          waitReason: canAutoRetry ? `验收门禁未通过，已安排升代重试: ${finalSummary}` : `验收门禁未通过: ${finalSummary}`,
          summary: bounded(finalSummary),
          latestReportId: reportId,
          checkpointAt: at,
          updatedAt: at,
        })
        return this.view(this.requireTicket(fresh.id))
      }

      this.saveReport({
        id: reportId,
        ticketId: fresh.id,
        assignmentId: currentHandle.assignmentId,
        generation: currentHandle.generation,
        threadId: report.threadId ?? currentHandle.hostSessionId,
        turnId: report.turnId ?? currentHandle.hostTurnId,
        requirementsVersion: report.requirementsVersion,
        summary: finalSummary,
        accepted: true,
        state: 'completed',
        at,
      }, mergedEvidence)

      const core = this.coreTicket(fresh)
      this.engine.report(core.id, { state: 'ready', summary: finalSummary })
      this.engine.reply({ purpose: 'result', ticketId: core.id, text: finalSummary })
      this.store.saveWorkerHandle({ ...currentHandle, status: 'completed', endedAt: at })
      this.store.releaseLease(fresh.id)
      this.onGenerationEnded?.(currentHandle.assignmentId, currentHandle.generation)
      this.store.updateTicketIndex({
        ...fresh,
        status: 'completed',
        summary: bounded(finalSummary),
        waitReason: null,
        latestReportId: reportId,
        checkpointAt: at,
        updatedAt: at,
      })
      return this.view(this.requireTicket(fresh.id))
    })
  }

  async verifyAndComplete(
    id: string,
    report: ReportInput,
    adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
  ): Promise<TicketView> {
    const prepared = this.prepareVerification(id, report)
    if (!prepared.proceed || !prepared.handle) return prepared.view
    return this.finishVerification(prepared, report, adapters)
  }

  async complete(id: string, report: ReportInput, adapter?: HostWorkerAdapter): Promise<TicketView> {
    const adapters = adapter ? { [adapter.adapter]: adapter } : {}
    return this.verifyAndComplete(id, report, adapters)
  }

  fail(id: string, reason: string, assignmentId: string, generation: number): TicketView {
    return this.store.atomic(() => {
      const row = this.requireTicket(id)
      const handle = this.activeHandle(row)
      if (TERMINAL_STATUSES.has(row.status) || row.status === 'paused') return this.view(row)
      if (!handle || handle.assignmentId !== assignmentId || handle.generation !== generation) return this.view(row)
      if (row.stopTarget) return this.confirmStopped(row.id, assignmentId, generation)
      this.endCoreAssignmentAndRetry(row.coreId, handle, 'failed', reason)
      this.store.releaseLease(row.id, assignmentId)
      this.onGenerationEnded?.(assignmentId, generation)
      const core = this.coreTicket(row)
      if (core.channels[0]) {
        this.store.enqueueOutbox({
          id: key('failed-alert', row.id, assignmentId, String(generation)),
          channel: core.channels[0],
          kind: 'notice',
          ticketId: row.id,
          text: `工单 ${row.id} 失败: ${reason}`,
        }, true)
      }
      this.store.updateTicketIndex({
        ...row,
        status: 'failed',
        waitReason: reason,
        updatedAt: this.now(),
      })
      return this.view(this.requireTicket(row.id))
    })
  }

  needsReconcile(id: string, reason: string, assignmentId: string, generation: number): TicketView {
    return this.store.atomic(() => {
      const row = this.requireTicket(id)
      const handle = this.store.getWorkerHandle(row.activeAssignmentId)
      if (TERMINAL_STATUSES.has(row.status) || row.status === 'paused') return this.view(row)
      if (!handle || handle.assignmentId !== assignmentId || handle.generation !== generation) return this.view(row)
      if (row.accessMode === 'write') {
        this.store.markLeaseDirty(row.id, assignmentId, generation, true)
      }
      this.onGenerationEnded?.(assignmentId, generation)
      this.store.updateTicketIndex({
        ...row,
        status: 'needs_reconcile',
        waitReason: reason,
        updatedAt: this.now(),
      })
      const core = this.coreTicket(row)
      if (core.channels[0]) {
        this.store.enqueueOutbox({
          id: key('reconcile-alert', row.id, assignmentId, String(generation)),
          channel: core.channels[0],
          kind: 'notice',
          ticketId: row.id,
          text: `工单 ${row.id} 需人工核对 (${reason})`,
        }, true)
      }
      return this.view(this.requireTicket(row.id))
    })
  }

  async reconcile({
    opId,
    id,
    action,
    adapters = {},
  }: {
    opId: string
    id: string
    action: 'retry' | 'cancel'
    adapters?: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>
  }): Promise<TicketView> {
    const initial = this.requireTicket(id)
    if (initial.status !== 'needs_reconcile') throw new Error(`工单 ${initial.id} 当前状态为 ${initial.status}，无需核对`)
    const handle = this.store.getWorkerHandle(initial.activeAssignmentId)
    if (handle) {
      const adapter = adapters[handle.adapter]
      if (adapter) {
        const q = await adapter.confirmQuiescence({
          adapter: handle.adapter,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          hostSessionId: handle.hostSessionId,
          hostTurnId: handle.hostTurnId,
          pgid: handle.pgid,
        })
        if (!q.quiescent) throw new Error(`工单 ${initial.id} 仍未静默，禁止恢复释放`)
      }
    }

    return this.operation(opId, `reconcile:${initial.id}:${action}`, () => {
      const row = this.requireTicket(initial.id)
      const currentHandle = this.store.getWorkerHandle(row.activeAssignmentId)
      if (action === 'cancel') {
        if (currentHandle) {
          this.store.saveWorkerHandle({ ...currentHandle, status: 'stopped', endedAt: this.now() })
          this.onGenerationEnded?.(currentHandle.assignmentId, currentHandle.generation)
        }
        this.engine.stopTicket(row.coreId, '人工核对后取消')
        this.store.releaseLease(row.id)
        this.store.updateTicketIndex({
          ...row,
          status: 'cancelled',
          stopTarget: null,
          waitReason: null,
          updatedAt: this.now(),
        })
        return this.view(this.requireTicket(row.id))
      }
      if (currentHandle) {
        this.endCoreAssignmentAndRetry(row.coreId, currentHandle, 'interrupted', '人工核对后重试')
        this.onGenerationEnded?.(currentHandle.assignmentId, currentHandle.generation)
      } else {
        this.ensurePendingAssignmentForResume(this.coreTicket(row), '人工核对后重试')
      }
      this.store.releaseLease(row.id)
      this.store.updateTicketIndex({
        ...row,
        status: 'queued',
        stopTarget: null,
        waitReason: null,
        updatedAt: this.now(),
      })
      return this.view(this.requireTicket(row.id))
    })
  }

  async dispatchTick(adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>): Promise<DispatchSummary> {
    this.engine.evaluateDue()
    const launched: string[] = []
    const delivered: string[] = []
    const stopped: string[] = []
    const errors: { ticketId: string; message: string }[] = []

    const candidates = this.selectRunnable()
    for (const candidate of candidates) {
      if (this.isPoolRateLimited(candidate.poolKey)) continue
      const plan = this.beginLaunch(candidate.id)
      if (!plan) continue
      const adapterKind = this.settings.pools[plan.poolKey].adapter
      const adapter = adapters[adapterKind] ?? adapters.memory
      if (!adapter) {
        this.abortLaunch({
          ticketId: plan.ticketId,
          poolKey: plan.poolKey,
          assignmentId: plan.ctx.assignmentId,
          generation: plan.ctx.generation,
          launchAttemptId: plan.ctx.launchAttemptId,
          reason: `缺少适配器 ${adapterKind}`,
        })
        errors.push({ ticketId: plan.ticketId, message: `缺少适配器 ${adapterKind}` })
        continue
      }

      try {
        const handle = await adapter.startAssignment(plan.ctx, plan.roleModel)
        this.recordWorkerHandle(handle, plan.ctx)
        const confirmed = this.confirmLaunch({
          ticketId: plan.ticketId,
          assignmentId: plan.ctx.assignmentId,
          generation: plan.ctx.generation,
          launchAttemptId: plan.ctx.launchAttemptId,
          handle,
        })
        if (confirmed) launched.push(plan.ticketId)
      } catch (error) {
        const status = typeof error === 'object' && error !== null && 'status' in error
          ? Number((error as { status: unknown }).status)
          : undefined
        const msg = error instanceof Error ? error.message : String(error)
        this.abortLaunch({
          ticketId: plan.ticketId,
          poolKey: plan.poolKey,
          assignmentId: plan.ctx.assignmentId,
          generation: plan.ctx.generation,
          launchAttemptId: plan.ctx.launchAttemptId,
          reason: msg,
          isRateLimit429: status === 429,
        })
        errors.push({ ticketId: plan.ticketId, message: msg })
      }
    }

    for (const effect of this.store.listEffects('delivery')) {
      const row = this.store.getTicketIndex(effect.ticketId)
      if (!row || row.status !== 'running' || row.activeAssignmentId !== effect.id) continue
      const handle = this.store.getWorkerHandle(effect.id)
      const adapter = handle ? adapters[handle.adapter] : undefined
      if (!handle || !adapter) continue
      const batch = this.pendingInputs(row.id)
      if (!batch.length) {
        this.store.atomic(() => this.store.delivered(handle.assignmentId))
        continue
      }
      const ack = await adapter.deliverInput({
        adapter: handle.adapter,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        hostSessionId: handle.hostSessionId,
        hostTurnId: handle.hostTurnId,
        pgid: handle.pgid,
      }, batch)
      if (ack.accepted) {
        const updated = this.markInputsDelivered(
          row.id,
          handle.assignmentId,
          handle.generation,
          batch.map(item => item.id),
          ack.hostTurnId,
        )
        if (updated) delivered.push(row.id)
      }
    }

    for (const status of ['pause_requested', 'cancel_requested'] as const) {
      for (const row of this.store.listTicketIndices({ status })) {
        const handle = this.activeHandle(row)
        if (!handle) continue
        const adapter = adapters[handle.adapter]
        if (!adapter) continue
        const workerHandle: WorkerHandle = {
          adapter: handle.adapter,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          hostSessionId: handle.hostSessionId,
          hostTurnId: handle.hostTurnId,
          pgid: handle.pgid,
        }
        await adapter.requestStop(workerHandle, row.waitReason ?? status)
        const q = await adapter.confirmQuiescence(workerHandle)
        if (q.quiescent) {
          this.confirmStopped(row.id, handle.assignmentId, handle.generation)
          stopped.push(row.id)
        } else {
          this.needsReconcile(
            row.id,
            `停止确认未静默: ${q.reason ?? '仍有残留子进程'}`,
            handle.assignmentId,
            handle.generation,
          )
          errors.push({ ticketId: row.id, message: `停止确认未静默: ${q.reason ?? '仍有残留子进程'}` })
        }
      }
    }

    return { launched, delivered, stopped, errors }
  }

  private chunks(kind: string, value: string): unknown[] {
    const size = 3000
    const parts = Math.ceil(value.length / size)
    return Array.from({ length: parts }, (_value, index) => ({
      kind,
      part: index + 1,
      text: value.slice(index * size, (index + 1) * size),
    }))
  }

  private describeTrigger(id: string): unknown[] | undefined {
    const trigger = this.store.triggers.get(id)
    if (!trigger) return undefined
    const { text, threads, ...info } = trigger
    return [
      {
        kind: 'trigger',
        ...info,
        summary: bounded(this.triggerText(trigger)),
        eventRef: typeof trigger.meta.eventId === 'string' ? eventRef(trigger.meta.eventId) : null,
        threadRefs: threads.map(thread => `thread:${threadKey(thread)}`),
      },
      ...this.chunks('text', text),
    ]
  }

  private describeEvent(id: string): unknown[] | undefined {
    const event = this.getEventRecord(id)
    if (!event) return undefined
    const { text, ...info } = event
    const threads = this.store.getDoc<string[]>('event_threads', id) ?? []
    return [
      { kind: 'event', ref: eventRef(id), ...info },
      ...threads.map(thread => ({ kind: 'thread', ref: `thread:${thread}` })),
      ...this.chunks('text', text),
    ]
  }

  private describeThread(id: string): unknown[] | undefined {
    const thread = this.store.threads.get(id)
    if (!thread) return undefined
    return [
      {
        kind: 'thread',
        ref: `thread:${id}`,
        source: thread.ref.source,
        createdAt: thread.createdAt,
        lastAt: thread.lastAt,
      },
      ...thread.subscriptions.flatMap(coreId => {
        const ticket = this.store.getTicketIndex(coreId)
        return ticket ? [{ kind: 'ticket', ref: ticketRef(ticket.id), title: ticket.title, status: ticket.status }] : []
      }),
      ...this.store.timeline(id).flatMap(triggerId => {
        const trigger = this.store.triggers.get(triggerId)
        if (!trigger) return []
        const eventId = trigger.meta.eventId
        return [{
          kind: 'trigger',
          ref: `trigger:${triggerId}`,
          at: trigger.at,
          eventRef: typeof eventId === 'string' ? eventRef(eventId) : null,
        }]
      }),
    ]
  }

  private describeTicket(id: string): unknown[] | undefined {
    const row = this.store.getTicketIndex(id)
    if (!row) return undefined
    const { instructions, ...summary } = this.view(row)
    const handles = this.store.listWorkerHandlesByTicket(row.id)
    const attentions = this.store.listAttentions(row.id)
    return [
      { kind: 'ticket', ...summary, instructions: bounded(instructions) },
      ...row.dependencies.map(dependency => ({ kind: 'dependency', ref: ticketRef(dependency) })),
      ...this.resolveRequirementsWithText(row.id).map(({ triggerId, text, version, mode }) => ({
        kind: 'requirements',
        version,
        mode,
        ref: `trigger:${triggerId}`,
        summary: bounded(text),
      })),
      ...handles.map(handle => ({
        kind: 'assignment',
        ref: `assignment:${handle.assignmentId}`,
        generation: handle.generation,
        status: handle.status,
      })),
      ...attentions.map(attention => ({
        kind: 'attention',
        ref: attentionRef(attention.id),
        status: attention.status,
        prompt: bounded(attention.prompt),
      })),
    ]
  }

  private describeAssignment(id: string): unknown[] | undefined {
    const handle = this.store.getWorkerHandle(id)
    if (!handle) return undefined
    const row = this.requireTicket(handle.ticketId)
    const turns = this.listTurnRecords(id)
    const reports = this.listAssignmentReportIds(id).flatMap(reportId => {
      const report = this.getReport(reportId)
      return report ? [{ kind: 'report', ref: reportRef(report.id), state: report.state, summary: bounded(report.summary), at: report.at }] : []
    })
    return [
      { kind: 'assignment', ...this.toAssignmentView(handle), ticketRef: ticketRef(row.id), threadRef: `thread:${row.threadKey}` },
      ...turns.map(turn => ({
        kind: 'turn',
        threadId: handle.hostSessionId,
        turnId: turn.turnId,
        requirementsVersion: turn.version,
        at: turn.at,
      })),
      ...this.coreTicket(row).inputs.flatMap(input =>
        input.kind === 'trigger' && input.deliveredTo === id ? [{ kind: 'input', ref: `trigger:${input.triggerId}` }] : [],
      ),
      ...reports,
    ]
  }

  private describeReport(id: string): unknown[] | undefined {
    const report = this.getReport(id)
    if (!report) return undefined
    const entries = this.store.getDoc<unknown[]>('evidence', id) ?? []
    return [
      {
        kind: 'report',
        ...report,
        summary: bounded(report.summary),
        assignmentRef: `assignment:${report.assignmentId}`,
        ticketRef: ticketRef(report.ticketId),
      },
      ...entries.map((_entry, position) => ({ kind: 'evidence', ref: `evidence:${id}:${position}` })),
      ...this.chunks('text', report.summary),
    ]
  }

  private describeEvidence(id: string): unknown[] | undefined {
    const [reportId, position] = id.split(':')
    if (!reportId || position === undefined || !/^\d+$/.test(position)) return undefined
    const entries = this.store.getDoc<unknown[]>('evidence', reportId)
    const idx = Number(position)
    if (!entries || idx >= entries.length) return undefined
    const value = entries[idx]
    return [
      {
        kind: 'evidence',
        ref: `evidence:${id}`,
        reportRef: reportRef(reportId),
        format: typeof value === 'string' ? 'text' : 'json',
      },
      ...this.chunks('value', typeof value === 'string' ? value : JSON.stringify(value) ?? 'null'),
    ]
  }

  private describeInput(id: string): unknown[] | undefined {
    const [ticketId, inputId] = id.split(':')
    const row = ticketId ? this.store.getTicketIndex(ticketId) : undefined
    if (!row || !inputId) return undefined
    const input = this.coreTicket(row).inputs.find(item => item.id === inputId)
    if (input?.kind !== 'text') return undefined
    return [{ kind: 'input', ticketRef: ticketRef(row.id), at: input.at }, ...this.chunks('text', input.text)]
  }

  private describeAttention(id: string): unknown[] | undefined {
    const attention = this.store.getAttention(id)
    if (!attention) return undefined
    const { kind: attentionKind, ...rest } = attention
    return [{ kind: 'attention', attentionKind, ref: attentionRef(id), ...rest }]
  }

  read(ref: string, { offset = 0, limit = 20 }: { offset?: number; limit?: number } = {}): ReadPage | undefined {
    requiredText(ref, '查询引用')
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('分页位置须为非负整数，每页须在 1 至 100 项之间')
    }
    const address = /^T-\d+$/i.test(ref) ? ticketRef(ref.toUpperCase()) : ref
    const separator = address.indexOf(':')
    if (separator < 0) return undefined
    const kind = address.slice(0, separator)
    const id = address.slice(separator + 1)
    let items: unknown[] | undefined
    switch (kind) {
      case 'event': items = this.describeEvent(id); break
      case 'thread': items = this.describeThread(id); break
      case 'ticket': items = this.describeTicket(id); break
      case 'assignment': items = this.describeAssignment(id); break
      case 'report': items = this.describeReport(id); break
      case 'evidence': items = this.describeEvidence(id); break
      case 'trigger': items = this.describeTrigger(id); break
      case 'input': items = this.describeInput(id); break
      case 'attention': items = this.describeAttention(id); break
      default: return undefined
    }
    if (!items) return undefined
    return {
      ref: address,
      items: items.slice(offset, offset + limit),
      nextOffset: offset + limit < items.length ? offset + limit : null,
    }
  }
}
