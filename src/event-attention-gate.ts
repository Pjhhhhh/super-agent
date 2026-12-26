/** @author Pjh */
import { key, threadKey, type ChannelRef, type Engine, type Policy, type ThreadRef, type Ticket, type Trigger } from '../vendor/deepseek/core/index.ts'
import {
  isNoWorkspace,
  isSurfaceKey,
  parseAmbiguousAttentionAction,
  type AccessMode,
  type AttentionRecord,
  type ChannelContext,
  type InputDeliveryView,
  type TicketStatus,
  type WorkerHandle,
} from './contracts.ts'
import type { Store, TicketIndexRow } from './store.ts'
import { saveTicketMeta } from './subtasks.ts'

export interface PendingExternalInputDoc {
  readonly id: string; readonly ticketId: string; readonly eventId: string; readonly attentionId: string
  readonly source: string; readonly threadKey: string; readonly threadRef: ThreadRef; readonly text: string
  readonly human: boolean; readonly actorId: string | null; readonly metadata: Record<string, unknown>
  readonly status: 'pending' | 'approved_pending_stop' | 'released' | 'rejected'
  readonly createdAt: string; readonly decidedAt: string | null; readonly releasedAt: string | null; readonly releasedTriggerId: string | null
}

export interface AmbiguousEventDoc {
  readonly eventId: string; readonly attentionId: string; readonly candidateTicketIds: readonly string[]
  readonly defaultTicketId: string; readonly workspace: string; readonly workspaceExplicit?: boolean
  readonly source: string; readonly threadKey: string; readonly threadRef: ThreadRef; readonly text: string
  readonly human: boolean; readonly external: boolean; readonly actorId: string | null; readonly metadata: Record<string, unknown>
  readonly status: 'pending' | 'deferred' | 'routed' | 'dismissed' | 'claimed_elsewhere'
  readonly routedTicketId: string | null; readonly createdAt: string; readonly resolvedAt: string | null
}

export interface ResolveGateAttentionInput {
  readonly opId: string; readonly attentionId: string; readonly native?: boolean; readonly reply?: string
  readonly allow?: boolean; readonly defer?: boolean; readonly scope?: 'once'; readonly targetTicketId?: string
  readonly callerChannel?: ChannelContext; readonly callerWorkspace?: string; readonly expectedRevision?: number
}

export type StoredInputDelivery = InputDeliveryView & {
  inFlightAttemptId?: string | null; assignmentId?: string | null; generation?: number | null; sentAt?: string | null
}

export interface EventGateContext {
  readonly store: Store; readonly engine: Engine; readonly policy: Policy
  now(): string; clockMs(): number; normalizeWorkspaceScope(workspace: string): string
  isEventRetracted(eventId: string | null | undefined): boolean
  isEventHandled(eventId: string | null | undefined): boolean
  markEventHandled(eventId: string, handledBy: string): boolean
  isMigrationFrozen(ticketId: string): boolean; isManuallyPaused(ticketId: string): boolean
  isAssessment(ticketId: string): boolean; assertNotAssessment(ticketId: string): void
  activeHandle(row: TicketIndexRow): WorkerHandle | undefined
  coreTicket(row: TicketIndexRow): Ticket; requireTicket(id: string): TicketIndexRow
  ensurePendingAssignmentForResume(core: Ticket, reason: string): void
  appendRequirement(ticketId: string, entry: { version: number; triggerId: string; mode: AccessMode }): void
  getStoredInputDeliveries(ticketId: string): StoredInputDelivery[]
  saveStoredInputDeliveries(ticketId: string, items: readonly StoredInputDelivery[]): void
}

const TERMINAL_STATUSES = new Set<TicketStatus>(['cancelled', 'completed', 'failed'])
const waitingForThreads = (row: TicketIndexRow) => row.status === 'waiting' && row.activeAssignmentId === null
const localThread = (id: string): ThreadRef => ({ source: 'local', id })
const eventRef = (id: string) => `event:${id}`

function buildChannelRef(channel: ChannelContext, workspaceDir: string): ChannelRef {
  return { source: `local:${channel.surface}`, thread: channel.clientSessionId, address: { surface: channel.surface, clientSessionId: channel.clientSessionId, workspace: workspaceDir } }
}

export function isAttentionDeferredForChannel(att: { readonly response?: unknown }, channel?: ChannelContext | null): boolean {
  const resp = att.response as { deferred?: boolean; deferredChannels?: readonly string[] } | null | undefined
  const chanKey = channel?.surface && channel?.clientSessionId ? `${channel.surface}:${channel.clientSessionId}` : null
  if (Array.isArray(resp?.deferredChannels)) {
    return resp.deferredChannels.includes('*') || (chanKey !== null && resp.deferredChannels.includes(chanKey))
  }
  return resp?.deferred === true
}

export function getPendingExternalInputs(store: Store, ticketId: string): PendingExternalInputDoc[] {
  return store.getDoc<PendingExternalInputDoc[]>('pending_external_inputs', ticketId) ?? []
}

export function savePendingExternalInputs(store: Store, ticketId: string, items: readonly PendingExternalInputDoc[]): void {
  store.saveDoc('pending_external_inputs', ticketId, items)
}

export function hasUnapprovedExternalInputs(store: Store, ticketId: string): boolean {
  return getPendingExternalInputs(store, ticketId).some(item => item.status === 'pending')
    || store.listAttentions(ticketId).some(a => a.status === 'pending' && a.assignmentId.startsWith('event-approval:'))
}

export function hasPendingExternalInputs(store: Store, ticketId: string): boolean {
  return getPendingExternalInputs(store, ticketId).some(item => item.status === 'pending' || item.status === 'approved_pending_stop')
}

export function invalidateAmbiguousEvent(
  ctx: Pick<EventGateContext, 'store' | 'now'>,
  eventId: string,
  reason: string,
  nextStatus: 'claimed_elsewhere' | 'dismissed' = 'claimed_elsewhere',
): void {
  const cleanId = eventId.startsWith('event:') ? eventId.slice('event:'.length) : eventId
  if (!cleanId) return
  const ambig = ctx.store.getDoc<AmbiguousEventDoc>('ambiguous_event', cleanId)
  if (!ambig) return
  const at = ctx.now()
  if (ambig.status === 'pending' || ambig.status === 'deferred') {
    ctx.store.saveDoc('ambiguous_event', cleanId, { ...ambig, status: nextStatus, resolvedAt: at } satisfies AmbiguousEventDoc)
  }
  const att = ctx.store.getAttention(ambig.attentionId)
  if (att && att.status === 'pending') {
    ctx.store.saveAttention({ ...att, status: 'withdrawn', response: { allow: false, reply: reason }, resolvedAt: at })
  }
}

export function getAmbiguousLiveCandidates(ctx: Pick<EventGateContext, 'store' | 'isAssessment'>, ambig: AmbiguousEventDoc): TicketIndexRow[] {
  const liveThread = ctx.store.threads.get(ambig.threadKey)
  if (!liveThread) return []
  const ctxSet = new Set(liveThread.context ?? [])
  const results: TicketIndexRow[] = []
  for (const candidateId of ambig.candidateTicketIds) {
    const candidate = ctx.store.getTicketIndex(candidateId)
    if (!candidate || TERMINAL_STATUSES.has(candidate.status) || candidate.stopTarget === 'cancelled') continue
    if (ctx.isAssessment(candidate.id)) continue
    if (ambig.workspace && !isNoWorkspace(ambig.workspace) && candidate.workspaceDir !== ambig.workspace) continue
    if (!liveThread.subscriptions.includes(candidate.coreId) || ctxSet.has(candidate.coreId)) continue
    results.push(candidate)
  }
  return results
}

export function emitExternalEventApproval(store: Store, row: TicketIndexRow, eventId: string, normalizedThreadKey: string, at: string): void {
  const targetChannel = buildChannelRef({ surface: row.surface, clientSessionId: row.clientSessionId }, row.workspaceDir)
  store.enqueueOutbox({
    id: key('reauth-event', row.id, eventId),
    channel: targetChannel,
    kind: 'notice',
    ticketId: row.id,
    text: `[事件需重评授权] ${row.title ? `「${row.title}」` : row.id} 收到外部线程输入 (${normalizedThreadKey})，已暂停等待人工确认后恢复`,
  }, true)
  const attId = key('evt-att', row.id, eventId)
  if (!store.getAttention(attId)) {
    store.saveAttention({
      id: attId,
      coreAttentionId: null,
      ticketId: row.id,
      assignmentId: `event-approval:${eventId}`,
      generation: row.activeGeneration,
      kind: 'approval',
      prompt: `[${row.id} | event_approval | ws=${row.workspaceDir}] 外部事件 ${eventRef(eventId)} (${normalizedThreadKey}) 请求恢复写入工单，请确认是否授权继续`,
      options: ['批准恢复并带入事件', '暂保持暂停'],
      status: 'pending',
      response: null,
      createdAt: at,
      resolvedAt: null,
      expiresAt: null,
    })
  }
}

export function releaseApprovedExternalInput(
  ctx: EventGateContext,
  row: TicketIndexRow,
  item: PendingExternalInputDoc,
  at: string,
  options?: { preserveActiveExecution?: boolean; keepPausedReason?: string | null },
): TicketIndexRow {
  if (item.status === 'released') return row
  const core = ctx.coreTicket(row)
  if (!ctx.policy.revalidate(core.mandate)) throw new Error(`工单 ${row.id} 的 Mandate 已不再受当前 Policy 授权`)
  const activeHandle = ctx.activeHandle(row)
  if (!options?.preserveActiveExecution && (!activeHandle || ['completed', 'failed'].includes(row.status))) {
    ctx.ensurePendingAssignmentForResume(ctx.coreTicket(row), '人工批准外部事件恢复')
  }
  const localRef = localThread(row.id)
  const existingLocalThread = ctx.store.threads.get(threadKey(localRef))
  if (existingLocalThread && !existingLocalThread.subscriptions.includes(row.coreId)) {
    ctx.store.threads.save({ ...existingLocalThread, subscriptions: [...existingLocalThread.subscriptions, row.coreId] })
  }
  const triggerId = key('trigger', 'approved-ext', row.id, item.eventId)
  const originTrigger = ctx.store.triggers.get(core.origin.triggerId)
  const releaseTrigger: Trigger = {
    id: triggerId,
    source: originTrigger?.source ?? `local:${row.surface}`,
    threads: [localRef],
    text: '',
    human: true,
    at,
    actor: { source: item.source, id: item.actorId ?? 'owner' },
    addressed: 'direct',
    ...(originTrigger?.channel ? { channel: originTrigger.channel } : {}),
    meta: { eventId: item.eventId, approvedExternalInput: true },
  }
  ctx.engine.receive(releaseTrigger)
  const nextVersion = row.requirementsVersion + 1
  ctx.appendRequirement(row.id, { version: nextVersion, triggerId: releaseTrigger.id, mode: row.accessMode })
  const addedInput = ctx.coreTicket(row).inputs.at(-1)
  if (addedInput) {
    const deliveries = ctx.getStoredInputDeliveries(row.id)
    if (!deliveries.some(d => d.inputId === addedInput.id)) {
      deliveries.push({
        inputId: addedInput.id,
        attemptId: key('attempt', 'ext', item.eventId, addedInput.id),
        kind: addedInput.kind,
        textPreview: item.text.replace(/\s+/g, ' ').trim().slice(0, 80),
        state: 'queued',
        attempts: 0,
        hostTurnId: null,
        inFlightAttemptId: null,
        updatedAt: at,
      })
      ctx.saveStoredInputDeliveries(row.id, deliveries)
    }
  }
  const updatedItems = getPendingExternalInputs(ctx.store, row.id).map(entry =>
    entry.id === item.id
      ? { ...entry, status: 'released' as const, decidedAt: entry.decidedAt ?? at, releasedAt: at, releasedTriggerId: releaseTrigger.id }
      : entry,
  )
  savePendingExternalInputs(ctx.store, row.id, updatedItems)
  saveTicketMeta(ctx.store, row.id, { humanPriority: 1 })
  const latestRow = ctx.requireTicket(row.id)
  const updatedRow: TicketIndexRow = options?.preserveActiveExecution
    ? { ...latestRow, requirementsVersion: nextVersion, ...(options.keepPausedReason !== undefined ? { waitReason: options.keepPausedReason } : {}), updatedAt: at }
    : { ...latestRow, status: 'queued', requirementsVersion: nextVersion, activeAssignmentId: null, launchAttemptId: null, stopTarget: null, waitReason: null, summary: null, latestReportId: null, updatedAt: at }
  ctx.store.updateTicketIndex(updatedRow)
  return updatedRow
}

export function advanceApprovedExternalInputs(ctx: EventGateContext, ticketId: string, at = ctx.now()): TicketIndexRow {
  let row = ctx.requireTicket(ticketId)
  const approved = getPendingExternalInputs(ctx.store, row.id).filter(item => item.status === 'approved_pending_stop')
  if (approved.length === 0) return row
  if (TERMINAL_STATUSES.has(row.status) || row.stopTarget === 'cancelled' || row.status === 'cancel_requested') return row
  if (!ctx.policy.revalidate(ctx.coreTicket(row).mandate)) throw new Error(`工单 ${row.id} 的 Mandate 已不再受当前 Policy 授权`)
  if (row.status === 'pause_requested' || row.status === 'launching') {
    ctx.store.updateTicketIndex({ ...row, waitReason: row.waitReason ?? '已批准外部事件，等待当前操作稳定后自动纳管', updatedAt: at })
    return ctx.requireTicket(row.id)
  }
  if (row.status === 'verifying') {
    if (!row.stopTarget) {
      ctx.store.updateTicketIndex({ ...row, status: 'pause_requested', stopTarget: 'paused', waitReason: '已批准新外部事件，停止当前验收轮以纳管新版本要求', updatedAt: at })
    }
    return ctx.requireTicket(row.id)
  }
  const holdPaused = ctx.isManuallyPaused(row.id)
  const activeHandle = ctx.activeHandle(row)
  if (row.status === 'paused') {
    for (const item of approved) {
      row = releaseApprovedExternalInput(ctx, ctx.requireTicket(row.id), item, at, holdPaused
        ? { preserveActiveExecution: true, keepPausedReason: '已批准外部事件，保持人工暂停等待显式恢复' }
        : undefined)
    }
    return row
  }
  if (['running', 'waiting', 'queued', 'needs_reconcile'].includes(row.status)) {
    const preserve = Boolean(activeHandle) || row.status !== 'queued'
    for (const item of approved) {
      row = releaseApprovedExternalInput(ctx, ctx.requireTicket(row.id), item, at, { preserveActiveExecution: preserve })
    }
  }
  return row
}

export function resolveAmbiguousEventAttention(
  ctx: EventGateContext,
  current: AttentionRecord,
  input: ResolveGateAttentionInput,
  at: string,
): string {
  const eventId = current.assignmentId.slice('ambiguous-event:'.length)
  const ambig = ctx.store.getDoc<AmbiguousEventDoc>('ambiguous_event', eventId)
  if (!ambig || (ambig.status !== 'pending' && ambig.status !== 'deferred') || ctx.isEventRetracted(eventId) || ctx.isEventHandled(eventId)) {
    throw new Error(`多义事件 ${eventRef(eventId)} 已处理或已失效`)
  }
  if (!input.callerChannel || !isSurfaceKey(input.callerChannel.surface) || typeof input.callerChannel.clientSessionId !== 'string' || !input.callerChannel.clientSessionId.trim()) {
    throw new Error('处理多义事件必须提供明确的调用窗口身份（surface 与 clientSessionId）')
  }
  const caller: ChannelContext = { surface: input.callerChannel.surface, clientSessionId: input.callerChannel.clientSessionId.trim() }
  const callerWs = input.callerWorkspace !== undefined ? ctx.normalizeWorkspaceScope(input.callerWorkspace) : undefined
  if (callerWs !== undefined) {
    if (ambig.workspace && !isNoWorkspace(ambig.workspace) && ambig.workspace !== callerWs) throw new Error('目标不属于当前工作区')
    if (ambig.workspaceExplicit && ambig.workspace && ambig.workspace !== callerWs) throw new Error('目标不属于当前工作区')
    if (ambig.workspace && isNoWorkspace(ambig.workspace) && !isNoWorkspace(callerWs)) throw new Error('目标不属于当前工作区')
  }
  const parsed = parseAmbiguousAttentionAction({ allow: input.allow, defer: input.defer, targetTicketId: input.targetTicketId, reply: input.reply })
  const liveCandidates = getAmbiguousLiveCandidates(ctx, ambig)
  const matchesCaller = (c: TicketIndexRow) => c.surface === caller.surface && c.clientSessionId === caller.clientSessionId
  if (parsed.action === 'defer') {
    if (liveCandidates.length === 0) throw new Error(`多义事件 ${eventRef(eventId)} 当前已无活跃候选工单，请刷新后重试`)
    if (callerWs !== undefined && liveCandidates.every(c => c.workspaceDir !== callerWs)) throw new Error('目标不属于当前工作区')
    const scopedCandidates = callerWs !== undefined ? liveCandidates.filter(c => c.workspaceDir === callerWs) : liveCandidates
    const heldCandidates = scopedCandidates.filter(matchesCaller)
    if (heldCandidates.length === 0) throw new Error(`无权在非持有窗口 (${caller.surface}:${caller.clientSessionId}) 暂缓多义事件`)
    const unfrozenHeld = heldCandidates.filter(c => !ctx.isMigrationFrozen(c.id))
    if (unfrozenHeld.length === 0) throw new Error('所持候选工单正在执行体系迁移，冻结期间禁止暂缓操作')
    const heldRevs = unfrozenHeld.map(c => ctx.store.foregroundRevision(c.id))
    if (input.expectedRevision !== undefined) {
      if (!heldRevs.includes(input.expectedRevision)) throw new Error(`前台版本已过期（预期 ${input.expectedRevision}，所持候选当前版本 ${heldRevs.join(', ')}），请刷新后重试`)
    } else if (heldRevs.every(rev => rev > 0)) {
      throw new Error(`所持候选前台版本已更新（当前 ${heldRevs.join(', ')}），请提供 foregroundRevision 后重试`)
    }
    const prevResp = (current.response ?? {}) as { deferredChannels?: readonly string[] }
    const nextChannels = new Set<string>(Array.isArray(prevResp.deferredChannels) ? prevResp.deferredChannels : [])
    nextChannels.add(`${caller.surface}:${caller.clientSessionId}`)
    ctx.store.saveDoc('ambiguous_event', eventId, { ...ambig, status: 'deferred', resolvedAt: null } satisfies AmbiguousEventDoc)
    ctx.store.saveAttention({ ...current, status: 'pending', response: { deferred: true, deferredChannels: [...nextChannels], reply: parsed.reply ?? '暂不处理' }, resolvedAt: null })
    return unfrozenHeld[0]!.id
  }
  if (parsed.action === 'dismiss') {
    if (liveCandidates.length === 0) throw new Error(`多义事件 ${eventRef(eventId)} 当前已无未终态活跃候选工单，禁止全局忽略`)
    if (callerWs !== undefined && liveCandidates.some(c => c.workspaceDir !== callerWs)) throw new Error('目标不属于当前工作区')
    const frozenCandidate = liveCandidates.find(c => ctx.isMigrationFrozen(c.id))
    if (frozenCandidate) throw new Error(`多义事件全局忽略失败：候选工单 ${frozenCandidate.id} 正在执行体系迁移`)
    const foreign = liveCandidates.filter(c => !matchesCaller(c))
    if (foreign.length > 0) {
      const owned = liveCandidates.filter(matchesCaller)
      const ownedHint = owned.length > 0 ? `转入本窗候选 (${owned.map(r => r.id).join(', ')})、` : ''
      throw new Error(`多义事件尚有其他窗口持有的活跃候选，拒绝在 (${caller.surface}:${caller.clientSessionId}) 单方面全局忽略；可选择${ownedHint}暂缓(defer=true)，或先接管其他活跃候选后再忽略`)
    }
    const requiredRev = Math.max(...liveCandidates.map(c => ctx.store.foregroundRevision(c.id)))
    if (input.expectedRevision !== undefined && input.expectedRevision !== requiredRev) throw new Error(`前台版本已过期（预期 ${input.expectedRevision}，当前 ${requiredRev}），请刷新后重试`)
    if (input.expectedRevision === undefined && requiredRev > 0) throw new Error(`前台版本已更新（当前 ${requiredRev}），请提供 foregroundRevision 后重试`)
    if (!ctx.markEventHandled(eventId, 'ambiguous_dismissed')) throw new Error(`多义事件 ${eventRef(eventId)} 已处理或已失效`)
    ctx.store.saveDoc('ambiguous_event', eventId, { ...ambig, status: 'dismissed', resolvedAt: at } satisfies AmbiguousEventDoc)
    ctx.store.saveAttention({ ...current, status: 'resolved', response: { allow: false, reply: parsed.reply ?? '已明确忽略该多义事件' }, resolvedAt: at })
    return liveCandidates[0]!.id
  }
  const selectedId = parsed.targetTicketId
  if (!ambig.candidateTicketIds.includes(selectedId)) throw new Error(`目标工单 ${selectedId} 不在事件 ${eventRef(eventId)} 的候选订阅范围内 (${ambig.candidateTicketIds.join(', ')})`)
  const targetRow = ctx.store.getTicketIndex(selectedId)
  if (!targetRow) throw new Error(`多义事件路由失败：目标工单 ${selectedId} 不存在`)
  const defaultCandidate = ctx.store.getTicketIndex(ambig.defaultTicketId)
  if ((callerWs !== undefined && targetRow.workspaceDir !== callerWs) || (ambig.workspace && !isNoWorkspace(ambig.workspace) && targetRow.workspaceDir !== ambig.workspace) || (defaultCandidate && targetRow.workspaceDir !== defaultCandidate.workspaceDir)) {
    throw new Error(`多义事件路由失败：目标工单 ${targetRow.id} 工作区与当前或事件来源工作区不符`)
  }
  if (TERMINAL_STATUSES.has(targetRow.status) || targetRow.stopTarget === 'cancelled') throw new Error(`多义事件路由失败：目标工单 ${targetRow.id} 当前状态为 ${targetRow.status}，请改选其他有效候选工单`)
  if (ctx.isMigrationFrozen(targetRow.id)) throw new Error(`多义事件路由失败：目标工单 ${targetRow.id} 正在执行体系迁移`)
  ctx.assertNotAssessment(targetRow.id)
  const liveThread = ctx.store.threads.get(ambig.threadKey)
  if (!liveThread || !liveThread.subscriptions.includes(targetRow.coreId) || (liveThread.context ?? []).includes(targetRow.coreId)) {
    throw new Error(`多义事件路由失败：目标工单 ${targetRow.id} 当前未持有 ${ambig.threadKey} 的有效非上下文订阅`)
  }
  if (!matchesCaller(targetRow)) throw new Error(`无权在非目标持有窗口 (${caller.surface}:${caller.clientSessionId}) 路由多义事件至 ${targetRow.id}`)
  const targetRev = ctx.store.foregroundRevision(targetRow.id)
  if (input.expectedRevision !== undefined && input.expectedRevision !== targetRev) throw new Error(`目标工单 ${targetRow.id} 前台版本已过期（预期 ${input.expectedRevision}，当前 ${targetRev}），请刷新后重试`)
  if (input.expectedRevision === undefined && targetRev > 0) throw new Error(`目标工单 ${targetRow.id} 前台版本已更新（当前 ${targetRev}），请提供 foregroundRevision 后重试`)
  const targetCore = ctx.coreTicket(targetRow)
  if (!ctx.policy.revalidate(targetCore.mandate)) throw new Error(`多义事件路由失败：目标工单 ${targetRow.id} 的 Mandate 授权已失效`)
  const needsExternalApproval = (ambig.external || !ambig.human) && targetRow.accessMode !== 'live_read'
  if (!ctx.markEventHandled(eventId, needsExternalApproval ? `ambiguous_quarantined:${targetRow.id}` : `ambiguous_routed:${targetRow.id}`)) {
    throw new Error(`多义事件 ${eventRef(eventId)} 已由其他路径认领，禁止重复处理`)
  }
  ctx.store.saveDoc('ambiguous_event', eventId, { ...ambig, status: 'routed', routedTicketId: targetRow.id, resolvedAt: at } satisfies AmbiguousEventDoc)
  ctx.store.saveAttention({ ...current, status: 'resolved', response: { allow: true, reply: parsed.reply ?? `已确认路由至 ${targetRow.id}` }, resolvedAt: at })
  if (needsExternalApproval) {
    const attId = key('evt-att', targetRow.id, eventId)
    const existingQueue = getPendingExternalInputs(ctx.store, targetRow.id)
    if (!existingQueue.some(item => item.eventId === eventId)) {
      savePendingExternalInputs(ctx.store, targetRow.id, [...existingQueue, {
        id: key('ext-in', targetRow.id, eventId), ticketId: targetRow.id, eventId, attentionId: attId,
        source: ambig.source, threadKey: ambig.threadKey, threadRef: ambig.threadRef, text: ambig.text,
        human: ambig.human, actorId: ambig.actorId, metadata: ambig.metadata, status: 'pending',
        createdAt: at, decidedAt: null, releasedAt: null, releasedTriggerId: null,
      }])
    }
    emitExternalEventApproval(ctx.store, targetRow, eventId, ambig.threadKey, at)
    const canResumePaused = (waitingForThreads(targetRow) || (ambig.human && ['completed', 'failed'].includes(targetRow.status))) && targetCore.ended?.by !== 'human' && !ctx.activeHandle(targetRow)
    if (['running', 'verifying', 'launching'].includes(targetRow.status) && !targetRow.stopTarget) {
      ctx.store.updateTicketIndex({ ...targetRow, status: targetRow.status === 'launching' ? 'launching' : 'pause_requested', stopTarget: 'paused', waitReason: '多义外部事件路由后仍需人工授权写入', updatedAt: at })
    } else if (targetRow.status === 'queued' || canResumePaused) {
      ctx.store.updateTicketIndex({ ...targetRow, status: 'paused', waitReason: '多义外部事件路由后等待人工授权写入', updatedAt: at })
    }
    return targetRow.id
  }
  const canResume = (waitingForThreads(targetRow) || (ambig.human && ['completed', 'failed'].includes(targetRow.status))) && targetCore.ended?.by !== 'human' && !ctx.activeHandle(targetRow)
  if (canResume) ctx.ensurePendingAssignmentForResume(targetCore, '多义事件确认路由至当前工单')
  const localRef = localThread(targetRow.id)
  const existingLocalThread = ctx.store.threads.get(threadKey(localRef))
  if (existingLocalThread && !existingLocalThread.subscriptions.includes(targetRow.coreId)) {
    ctx.store.threads.save({ ...existingLocalThread, subscriptions: [...existingLocalThread.subscriptions, targetRow.coreId] })
  }
  const originTrigger = ctx.store.triggers.get(targetCore.origin.triggerId)
  const routedTrigger: Trigger = {
    id: key('trigger', 'ambig-route', targetRow.id, eventId),
    source: originTrigger?.source ?? `local:${targetRow.surface}`,
    threads: [localRef],
    text: '',
    human: true,
    at,
    actor: { source: ambig.source, id: ambig.actorId ?? 'owner' },
    addressed: 'direct',
    ...(originTrigger?.channel ? { channel: originTrigger.channel } : {}),
    meta: { eventId, ambiguousRoutedTo: targetRow.id },
  }
  ctx.engine.receive(routedTrigger)
  if (ambig.human && !targetRow.stopTarget && ['queued', 'launching', 'running', 'waiting', 'paused', 'verifying'].includes(targetRow.status) && !canResume) {
    const version = targetRow.requirementsVersion + 1
    ctx.appendRequirement(targetRow.id, { version, triggerId: routedTrigger.id, mode: targetRow.accessMode })
    ctx.store.updateTicketIndex({ ...targetRow, requirementsVersion: version, updatedAt: at, ...(targetRow.status === 'verifying' ? { status: 'pause_requested' as const, stopTarget: 'queued' as const } : {}) })
  } else if (canResume) {
    const nextVersion = ambig.human ? targetRow.requirementsVersion + 1 : targetRow.requirementsVersion
    if (ambig.human) ctx.appendRequirement(targetRow.id, { version: nextVersion, triggerId: routedTrigger.id, mode: targetRow.accessMode })
    ctx.store.updateTicketIndex({ ...targetRow, status: 'queued', requirementsVersion: nextVersion, waitReason: null, summary: null, latestReportId: null, updatedAt: at })
  }
  return targetRow.id
}

export function resolveExternalApprovalAttention(ctx: EventGateContext, current: AttentionRecord, row: TicketIndexRow, input: ResolveGateAttentionInput, at: string): string {
  if (typeof input.allow !== 'boolean') throw new Error('事件授权审批需要明确 allow=true 或 allow=false')
  if (TERMINAL_STATUSES.has(row.status) || row.stopTarget === 'cancelled') throw new Error(`工单 ${row.id} 已处于终态或已取消，事件审批已失效`)
  if (input.callerChannel && (input.callerChannel.surface !== row.surface || input.callerChannel.clientSessionId !== row.clientSessionId)) {
    throw new Error(`无权在非当前持有窗口 (${input.callerChannel.surface}:${input.callerChannel.clientSessionId}) 处理外部事件审批，请在 ${row.surface}:${row.clientSessionId} 操作`)
  }
  const revNow = ctx.store.foregroundRevision(row.id)
  if (input.expectedRevision !== undefined && input.expectedRevision !== revNow) throw new Error(`前台版本已过期（预期 ${input.expectedRevision}，当前 ${revNow}），请刷新后重试`)
  const eventId = current.assignmentId.slice('event-approval:'.length)
  const existingQueue = getPendingExternalInputs(ctx.store, row.id)
  const targetExt = existingQueue.find(item => item.eventId === eventId || item.attentionId === current.id)
  const answerText = input.reply?.trim() || (input.allow ? '已授权继续处理外部事件' : '已拒绝外部事件自动恢复')
  ctx.store.saveAttention({ ...current, status: 'resolved', response: { allow: input.allow, reply: answerText }, resolvedAt: at })
  if (!input.allow) {
    if (targetExt) savePendingExternalInputs(ctx.store, row.id, existingQueue.map(item => (item.id === targetExt.id ? { ...item, status: 'rejected' as const, decidedAt: at } : item)))
    if (row.status === 'paused' && !ctx.isManuallyPaused(row.id)) ctx.store.updateTicketIndex({ ...row, waitReason: '已拒绝外部事件恢复执行', updatedAt: at })
    return row.id
  }
  const core = ctx.coreTicket(row)
  if (!ctx.policy.revalidate(core.mandate)) throw new Error(`工单 ${row.id} 的 Mandate 已不再受当前 Policy 授权`)
  if (targetExt) {
    savePendingExternalInputs(ctx.store, row.id, existingQueue.map(item => (item.id === targetExt.id
      ? { ...item, status: item.status === 'released' ? ('released' as const) : ('approved_pending_stop' as const), decidedAt: item.decidedAt ?? at }
      : item)))
    advanceApprovedExternalInputs(ctx, row.id, at)
  } else if (row.status === 'paused' && !ctx.isManuallyPaused(row.id)) {
    ctx.ensurePendingAssignmentForResume(core, '人工批准外部事件恢复')
    saveTicketMeta(ctx.store, row.id, { humanPriority: 1 })
    ctx.store.updateTicketIndex({ ...row, status: 'queued', waitReason: null, updatedAt: at })
  }
  return row.id
}

export function notifyAmbiguousRouteFailure(
  ctx: Pick<EventGateContext, 'store' | 'isEventHandled' | 'isEventRetracted' | 'isAssessment' | 'clockMs'>,
  input: ResolveGateAttentionInput,
  error: unknown,
): void {
  const freshAtt = ctx.store.getAttention(input.attentionId)
  if (!(freshAtt?.status === 'pending' && freshAtt.assignmentId.startsWith('ambiguous-event:'))) return
  const ambigEventId = freshAtt.assignmentId.slice('ambiguous-event:'.length)
  const ambigDoc = ctx.store.getDoc<AmbiguousEventDoc>('ambiguous_event', ambigEventId)
  if (!ambigDoc || (ambigDoc.status !== 'pending' && ambigDoc.status !== 'deferred') || ctx.isEventHandled(ambigEventId) || ctx.isEventRetracted(ambigEventId)) return
  const liveRows = getAmbiguousLiveCandidates(ctx, ambigDoc)
  const sameWorkspaceRow = (c?: TicketIndexRow): TicketIndexRow | undefined => (c && (!ambigDoc.workspace || isNoWorkspace(ambigDoc.workspace) || c.workspaceDir === ambigDoc.workspace) ? c : undefined)
  const callerHeldRow = input.callerChannel ? liveRows.find(r => r.surface === input.callerChannel!.surface && r.clientSessionId === input.callerChannel!.clientSessionId) : undefined
  const hostRow = sameWorkspaceRow(ctx.store.getTicketIndex(freshAtt.ticketId))
  const hostOwnedByCaller = input.callerChannel && hostRow && hostRow.surface === input.callerChannel.surface && hostRow.clientSessionId === input.callerChannel.clientSessionId ? hostRow : undefined
  const notifyRow = callerHeldRow ?? (liveRows.length === 0 ? hostOwnedByCaller : undefined)
  if (!notifyRow) return
  const msg = error instanceof Error ? error.message : String(error)
  ctx.store.enqueueOutbox({
    id: key('ambig-route-err', freshAtt.id, notifyRow.id, msg, String(ctx.clockMs())),
    channel: buildChannelRef({ surface: notifyRow.surface, clientSessionId: notifyRow.clientSessionId }, notifyRow.workspaceDir),
    kind: 'notice',
    ticketId: notifyRow.id,
    text: `[多义事件路由提示] ${msg}（Attention ${freshAtt.id} 仍保留待处理）`,
  }, true)
}
