/** @author Pjh */
import { threadKey, type Ticket, type Trigger } from '../vendor/deepseek/core/index.ts'
import {
  isNoWorkspace,
  NO_WORKSPACE_SCOPE,
  type AssignmentView,
  type ChannelContext,
  type OutboxRecord,
  type ReadPage,
  type ReconcileAuditRecord,
  type TicketView,
} from './contracts.ts'
import { getDeliveryAudit } from './delivery-audit.ts'
import { ticketMatchesWorkspaceScope } from './nested-workspace.ts'
import type { Store, TicketIndexRow, WorkerHandleRow } from './store.ts'
import type { AllocatedWorktree } from './workspace-manager.ts'

export interface ReferenceEventRecord {
  readonly id: string
  readonly workspace: string
  readonly text: string
  readonly source: string
  readonly summary: string
  readonly at: string
  readonly topic?: string
  readonly triggerId?: string
  readonly actorId?: string
  readonly precheckChannel?: ChannelContext
  readonly workspaceExplicit?: boolean
}

export interface ReferenceReportRecord {
  readonly id: string
  readonly ticketId: string
  readonly assignmentId: string
  readonly summary: string
  readonly state: string
  readonly at: string
  readonly generation: number
  readonly threadId: string
  readonly turnId: string | null
  readonly requirementsVersion: number
  readonly accepted: boolean
}

export interface ReferenceReadScope {
  readonly workspace?: string
  readonly workspaceBound?: boolean
  readonly channel?: ChannelContext
  readonly pendingClientSessionId?: boolean
  readonly forbidWindowOutbox?: boolean
}

export interface ReferenceReadOptions {
  readonly offset?: number
  readonly limit?: number
  readonly scope?: ReferenceReadScope
}

export interface ReferenceReaderContext {
  readonly store: Store
  normalizeWorkspaceScope(workspace: string): string
  getEventRecord(id: string): ReferenceEventRecord | undefined
  getReport(id: string): ReferenceReportRecord | undefined
  getReconcileAudit(id: string): readonly ReconcileAuditRecord[]
  resolveRequirementsWithText(id: string): readonly {
    readonly triggerId: string
    readonly text: string
    readonly version: number
    readonly mode: string
  }[]
  triggerText(trigger: Trigger): string
  view(row: TicketIndexRow): TicketView
  toAssignmentView(handle: WorkerHandleRow): AssignmentView
  listTurnRecords(assignmentId: string): readonly { readonly turnId: string; readonly version: number; readonly at: string }[]
  listAssignmentReportIds(assignmentId: string): readonly string[]
  coreTicket(row: TicketIndexRow): Ticket
  requireTicket(id: string): TicketIndexRow
}

const ticketRef = (id: string) => `ticket:${id}`
const eventRef = (id: string) => `event:${id}`
const reportRef = (id: string) => `report:${id}`
const attentionRef = (id: string) => `attention:${id}`
const bounded = (text: string, length = 360): string => (text.length > length ? `${text.slice(0, length)}…` : text)

function chunks(kind: string, value: string): unknown[] {
  const size = 3000
  const parts = Math.ceil(value.length / size)
  return Array.from({ length: parts }, (_value, index) => ({
    kind,
    part: index + 1,
    text: value.slice(index * size, (index + 1) * size),
  }))
}

function serializeOutboxItem(ctx: ReferenceReaderContext, rec: OutboxRecord, audit?: unknown) {
  const ticketId = rec.ticketId ? (ctx.store.getTicketIndex(rec.ticketId)?.id ?? rec.ticketId) : null
  const pendingAtt = ticketId ? ctx.store.getPendingAttentionForTicket(ticketId) : undefined
  return {
    id: rec.id,
    kind: rec.kind,
    ticketId,
    workspace: rec.channel.address.workspace ?? null,
    text: rec.text,
    status: rec.status,
    createdAt: rec.createdAt,
    ...(audit !== undefined ? { updatedAt: rec.updatedAt, audit } : {}),
    pendingAttention: pendingAtt
      ? {
          id: pendingAtt.id,
          kind: pendingAtt.kind,
          prompt: pendingAtt.prompt,
          options: pendingAtt.options,
          status: pendingAtt.status,
        }
      : null,
  }
}

export function canReadReference(
  ctx: ReferenceReaderContext,
  ref: string,
  workspace: string,
  channel?: ChannelContext,
): boolean {
  const scope = ctx.normalizeWorkspaceScope(workspace)
  const owns = (row?: TicketIndexRow) => Boolean(
    row
    && ticketMatchesWorkspaceScope(ctx.store, row, scope)
    && (!channel || (row.surface === channel.surface && (!isNoWorkspace(scope) || row.clientSessionId === channel.clientSessionId))),
  )
  const ticket = (id?: string) => Boolean(id && owns(ctx.store.getTicketIndex(id)))
  const event = (id: string) => {
    const rec = ctx.getEventRecord(id)
    if (!rec) return false
    if (rec.workspace === scope && !isNoWorkspace(scope)) return true
    return ctx.store.listTicketIndices().some(row => owns(row) && row.eventId === id)
  }
  const trigger = (id: string) => {
    const value = ctx.store.triggers.get(id)
    return typeof value?.meta.eventId === 'string' && event(value.meta.eventId)
      && (!isNoWorkspace(scope) || value.channel?.thread === channel?.clientSessionId)
  }
  if (/^T-\d+$/i.test(ref)) return ticket(ref.toUpperCase())
  const pos = ref.indexOf(':')
  if (pos < 0) return false
  const id = ref.slice(pos + 1)
  switch (ref.slice(0, pos)) {
    case 'ticket': return ticket(id)
    case 'event': return event(id)
    case 'trigger': return trigger(id)
    case 'router-turn': {
      const doc = ctx.store.getDoc<{ envelope?: { kind?: string; surface?: string; clientSessionId?: string; workspace?: string } }>('router_trigger', id)
      if (!doc?.envelope || doc.envelope.kind !== 'window') return false
      if (ctx.normalizeWorkspaceScope(doc.envelope.workspace ?? '') !== scope) return false
      return !channel || (doc.envelope.surface === channel.surface && (!isNoWorkspace(scope) || doc.envelope.clientSessionId === channel.clientSessionId))
    }
    case 'assignment': return ticket(ctx.store.getWorkerHandle(id)?.ticketId)
    case 'report': return ticket(ctx.getReport(id)?.ticketId)
    case 'report-draft': return ticket(id.toUpperCase())
    case 'evidence': return ticket(ctx.getReport(id.split(':')[0]!)?.ticketId)
    case 'input': return ticket(id.split(':')[0])
    case 'attention': return ticket(ctx.store.getAttention(id)?.ticketId)
    case 'checkpoint': return ticket(id.toUpperCase())
    case 'reconcile-audit': return ticket(id.toUpperCase())
    case 'delivery': {
      const audit = getDeliveryAudit(ctx.store, id)
      if (!audit) return false
      if (audit.ticketId) return ticket(audit.ticketId)
      return audit.workspace === scope && (!channel || audit.source === 'local:' + channel.surface)
    }
    case 'outbox': {
      if (id === 'pending') return true
      const rec = ctx.store.getOutboxById(id.trim())
      if (!rec) return false
      const ws = rec.channel.address.workspace
      if (ws && ctx.normalizeWorkspaceScope(ws) !== scope) return false
      return !channel || (rec.channel.source === 'local:' + channel.surface && rec.channel.thread === channel.clientSessionId)
    }
    case 'thread': {
      const thread = ctx.store.threads.get(id)
      if (!thread) return false
      const timeline = ctx.store.timeline(id)
      return Boolean(thread.subscriptions.length || timeline.length)
        && thread.subscriptions.every(ticket)
        && timeline.every(trigger)
    }
    default: return false
  }
}

export function getTicketCheckpoint(ctx: ReferenceReaderContext, id: string) {
  const row = ctx.store.getTicketIndex(id.toUpperCase())
  if (!row) return undefined
  const v = ctx.view(row)
  const latestReport = row.latestReportId ? ctx.getReport(row.latestReportId) : undefined
  const migrationCheckpoint = ctx.store.getDoc<Record<string, unknown>>('migration_checkpoint', row.id) ?? null
  const worktree = ctx.store.getDoc<AllocatedWorktree>('worktree', row.id)
  const pendingAtt = ctx.store.getPendingAttentionForTicket(row.id)
  return {
    kind: 'checkpoint',
    ref: `checkpoint:${row.id}`,
    ticketId: row.id,
    title: row.title,
    status: row.status,
    surface: row.surface,
    poolKey: row.poolKey,
    role: row.role,
    mode: row.accessMode,
    gitDeliveryMode: row.gitDeliveryMode,
    requirementsVersion: row.requirementsVersion,
    workspace: row.workspaceDir,
    summary: row.summary,
    latestReportId: row.latestReportId,
    latestReportSummary: latestReport?.summary ?? null,
    verification: v.verification ?? null,
    migrationCheckpoint,
    worktree: worktree ? { path: worktree.worktreePath, branchName: worktree.branchName } : null,
    pendingAttention: pendingAtt
      ? { id: pendingAtt.id, kind: pendingAtt.kind, prompt: pendingAtt.prompt, options: pendingAtt.options }
      : null,
    childBlockers: v.childBlockers ?? [],
    updatedAt: row.updatedAt,
  }
}

function describeTrigger(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const trigger = ctx.store.triggers.get(id)
  if (!trigger) return undefined
  const { text, threads, ...info } = trigger
  return [
    {
      kind: 'trigger',
      ...info,
      summary: bounded(ctx.triggerText(trigger)),
      eventRef: typeof trigger.meta.eventId === 'string' ? eventRef(trigger.meta.eventId) : null,
      threadRefs: threads.map(thread => `thread:${threadKey(thread)}`),
    },
    ...chunks('text', text),
  ]
}

function describeEvent(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const event = ctx.getEventRecord(id)
  if (!event) return undefined
  const { text, ...info } = event
  const threads = ctx.store.getDoc<string[]>('event_threads', id) ?? []
  return [
    { kind: 'event', ref: eventRef(id), ...info },
    ...threads.map(thread => ({ kind: 'thread', ref: `thread:${thread}` })),
    ...chunks('text', text),
  ]
}

function describeThread(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const thread = ctx.store.threads.get(id)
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
      const ticket = ctx.store.getTicketIndex(coreId)
      return ticket ? [{ kind: 'ticket', ref: ticketRef(ticket.id), title: ticket.title, status: ticket.status }] : []
    }),
    ...ctx.store.timeline(id).flatMap(triggerId => {
      const trigger = ctx.store.triggers.get(triggerId)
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

function describeTicket(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const row = ctx.store.getTicketIndex(id)
  if (!row) return undefined
  const { instructions, ...summary } = ctx.view(row)
  const handles = ctx.store.listWorkerHandlesByTicket(row.id)
  const attentions = ctx.store.listAttentions(row.id)
  const reportDraft = ctx.store.getDoc<{
    summary?: string
    accepted?: boolean
    deniedReason?: string | null
    assignmentId?: string
    generation?: number
    hostSessionId?: string
    savedAt?: string
  }>('report_draft', row.id)
  return [
    { kind: 'ticket', ...summary, instructions: bounded(instructions) },
    ...(reportDraft?.summary ? [{
      kind: 'report_draft',
      ref: `report-draft:${row.id}`,
      status: 'unverified_draft',
      verified: false,
      assignmentId: reportDraft.assignmentId ?? null,
      generation: reportDraft.generation ?? null,
      hostSessionId: reportDraft.hostSessionId ?? null,
      accepted: reportDraft.accepted !== false,
      deniedReason: reportDraft.deniedReason ?? null,
      totalChars: reportDraft.summary.length,
      truncated: reportDraft.summary.length > 4000,
      summary: bounded(reportDraft.summary, 4000),
      savedAt: reportDraft.savedAt ?? null,
    }] : []),
    ...row.dependencies.map(dependency => ({ kind: 'dependency', ref: ticketRef(dependency) })),
    ...ctx.resolveRequirementsWithText(row.id).map(({ triggerId, text, version, mode }) => ({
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
    ...ctx.getReconcileAudit(row.id).map(audit => ({
      kind: 'reconcile_audit',
      ref: `reconcile-audit:${row.id}`,
      ...audit,
    })),
  ]
}

function describeReportDraft(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const row = ctx.store.getTicketIndex(id)
  if (!row) return undefined
  const reportDraft = ctx.store.getDoc<{
    summary?: string
    accepted?: boolean
    deniedReason?: string | null
    assignmentId?: string
    generation?: number
    hostSessionId?: string
    requirementsVersion?: number
    savedAt?: string
  }>('report_draft', row.id)
  if (!reportDraft?.summary) return undefined
  return [
    {
      kind: 'report_draft',
      ref: `report-draft:${row.id}`,
      ticketId: row.id,
      status: 'unverified_draft',
      verified: false,
      assignmentId: reportDraft.assignmentId ?? null,
      generation: reportDraft.generation ?? null,
      hostSessionId: reportDraft.hostSessionId ?? null,
      requirementsVersion: reportDraft.requirementsVersion ?? null,
      accepted: reportDraft.accepted !== false,
      deniedReason: reportDraft.deniedReason ?? null,
      totalChars: reportDraft.summary.length,
      savedAt: reportDraft.savedAt ?? null,
    },
    ...chunks('text', reportDraft.summary),
  ]
}

function describeAssignment(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const handle = ctx.store.getWorkerHandle(id)
  if (!handle) return undefined
  const row = ctx.requireTicket(handle.ticketId)
  const turns = ctx.listTurnRecords(id)
  const reports = ctx.listAssignmentReportIds(id).flatMap(reportId => {
    const report = ctx.getReport(reportId)
    return report ? [{ kind: 'report', ref: reportRef(report.id), state: report.state, summary: bounded(report.summary), at: report.at }] : []
  })
  return [
    { kind: 'assignment', ...ctx.toAssignmentView(handle), ticketRef: ticketRef(row.id), threadRef: `thread:${row.threadKey}` },
    ...turns.map(turn => ({
      kind: 'turn',
      threadId: handle.hostSessionId,
      turnId: turn.turnId,
      requirementsVersion: turn.version,
      at: turn.at,
    })),
    ...ctx.coreTicket(row).inputs.flatMap(input =>
      input.kind === 'trigger' && input.deliveredTo === id ? [{ kind: 'input', ref: `trigger:${input.triggerId}` }] : [],
    ),
    ...reports,
  ]
}

function describeReport(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const report = ctx.getReport(id)
  if (!report) return undefined
  const entries = ctx.store.getDoc<unknown[]>('evidence', id) ?? []
  return [
    {
      kind: 'report',
      ...report,
      summary: bounded(report.summary),
      assignmentRef: `assignment:${report.assignmentId}`,
      ticketRef: ticketRef(report.ticketId),
    },
    ...entries.map((_entry, position) => ({ kind: 'evidence', ref: `evidence:${id}:${position}` })),
    ...chunks('text', report.summary),
  ]
}

function describeEvidence(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const [reportId, position] = id.split(':')
  if (!reportId || position === undefined || !/^\d+$/.test(position)) return undefined
  const entries = ctx.store.getDoc<unknown[]>('evidence', reportId)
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
    ...chunks('value', typeof value === 'string' ? value : JSON.stringify(value) ?? 'null'),
  ]
}

function describeInput(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const [ticketId, inputId] = id.split(':')
  const row = ticketId ? ctx.store.getTicketIndex(ticketId) : undefined
  if (!row || !inputId) return undefined
  const input = ctx.coreTicket(row).inputs.find(item => item.id === inputId)
  if (input?.kind !== 'text') return undefined
  return [{ kind: 'input', ticketRef: ticketRef(row.id), at: input.at }, ...chunks('text', input.text)]
}

function describeAttention(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const attention = ctx.store.getAttention(id)
  if (!attention) return undefined
  const onceBinding = ctx.store.getDoc('approval_once', id)
  const { kind: attentionKind, ...rest } = attention
  return [{ kind: 'attention', attentionKind, ref: attentionRef(id), ...rest, ...(onceBinding ? { onceBinding } : {}) }]
}

function describeRouterTurn(ctx: ReferenceReaderContext, id: string): unknown[] | undefined {
  const doc = ctx.store.getDoc<Record<string, unknown>>('router_trigger', id)
  if (!doc) return undefined
  const text = typeof doc.text === 'string' ? doc.text : ''
  return [
    { kind: 'router_turn', ref: `router-turn:${id}`, ...doc, ...(typeof doc.text === 'string' ? { text: bounded(text) } : {}) },
    ...(text ? chunks('text', text) : []),
  ]
}

function readOutboxReference(
  ctx: ReferenceReaderContext,
  refStr: string,
  id: string,
  scope?: ReferenceReadScope,
): ReadPage | undefined {
  if (scope?.forbidWindowOutbox) {
    throw new Error('external_source 信封禁止读取用户窗口 Outbox 回执')
  }
  if (id === 'pending') {
    const wsScope = scope?.workspace ?? NO_WORKSPACE_SCOPE
    let pending: OutboxRecord[]
    if (scope?.channel) {
      pending = ctx.store.pendingOutbox({
        source: 'local:' + scope.channel.surface,
        thread: scope.channel.clientSessionId,
        workspace: wsScope,
      }).filter(rec => {
        if (!rec.ticketId) return true
        const row = ctx.store.getTicketIndex(rec.ticketId)
        if (!row) return false
        return row.surface === scope.channel!.surface
          && row.clientSessionId === scope.channel!.clientSessionId
          && ticketMatchesWorkspaceScope(ctx.store, row, wsScope)
      })
    } else if (scope?.pendingClientSessionId || (scope?.workspaceBound && scope.workspace && isNoWorkspace(scope.workspace))) {
      pending = []
    } else {
      const allPending = ctx.store.listOutbox('pending')
      pending = scope?.workspaceBound && scope.workspace
        ? allPending.filter(rec => {
            const ws = rec.channel.address.workspace
            return Boolean(ws && ctx.normalizeWorkspaceScope(ws) === scope.workspace)
          })
        : allPending
    }
    return { ref: refStr, items: pending.map(item => serializeOutboxItem(ctx, item)), nextOffset: null }
  }
  const rec = ctx.store.getOutboxById(id.trim())
  if (!rec) return undefined
  if (scope?.workspaceBound && scope.workspace && rec.channel.address.workspace
      && ctx.normalizeWorkspaceScope(rec.channel.address.workspace) !== scope.workspace) {
    throw new Error('找不到当前工作区内的引用')
  }
  if (scope?.channel && (
    rec.channel.source !== 'local:' + scope.channel.surface
    || rec.channel.thread !== scope.channel.clientSessionId
  )) {
    throw new Error('无权读取非当前持有窗口的 Outbox 消息')
  }
  const audit = ctx.store.getDoc('delivery_audit', rec.id) ?? null
  return { ref: refStr, items: [serializeOutboxItem(ctx, rec, audit)], nextOffset: null }
}

export function readReference(
  ctx: ReferenceReaderContext,
  ref: string,
  options: ReferenceReadOptions = {},
): ReadPage | undefined {
  if (typeof ref !== 'string' || !ref.trim()) throw new Error('查询引用 不能为空')
  const offset = options.offset ?? 0
  const limit = options.limit ?? 20
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('分页位置须为非负整数，每页须在 1 至 100 项之间')
  }
  const address = /^T-\d+$/i.test(ref) ? ticketRef(ref.toUpperCase()) : ref
  const separator = address.indexOf(':')
  if (separator < 0) return undefined
  const kind = address.slice(0, separator)
  const id = address.slice(separator + 1)
  if (kind === 'outbox') {
    return readOutboxReference(ctx, address, id, options.scope)
  }
  if (options.scope?.workspaceBound && options.scope.workspace
      && !canReadReference(ctx, address, options.scope.workspace, options.scope.channel)) {
    throw new Error('找不到当前工作区内的引用')
  }
  let items: unknown[] | undefined
  switch (kind) {
    case 'event': items = describeEvent(ctx, id); break
    case 'thread': items = describeThread(ctx, id); break
    case 'ticket': items = describeTicket(ctx, id); break
    case 'assignment': items = describeAssignment(ctx, id); break
    case 'report': items = describeReport(ctx, id); break
    case 'report-draft': items = describeReportDraft(ctx, id.toUpperCase()); break
    case 'evidence': items = describeEvidence(ctx, id); break
    case 'trigger': items = describeTrigger(ctx, id); break
    case 'input': items = describeInput(ctx, id); break
    case 'attention': items = describeAttention(ctx, id); break
    case 'router-turn': items = describeRouterTurn(ctx, id); break
    case 'checkpoint': {
      const ck = getTicketCheckpoint(ctx, id)
      items = ck ? [ck] : undefined
      break
    }
    case 'reconcile-audit': {
      const audits = ctx.getReconcileAudit(id)
      items = audits.length > 0
        ? audits.map(audit => ({ kind: 'reconcile_audit', ref: `reconcile-audit:${audit.ticketId}`, ...audit }))
        : undefined
      break
    }
    case 'delivery': {
      const audit = getDeliveryAudit(ctx.store, id)
      items = audit ? [{ kind: 'delivery', ref: `delivery:${id}`, ...audit }] : undefined
      break
    }
    default: return undefined
  }
  if (!items) return undefined
  return {
    ref: address,
    items: items.slice(offset, offset + limit),
    nextOffset: offset + limit < items.length ? offset + limit : null,
  }
}
