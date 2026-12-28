/** @author Pjh */
import {
  key,
  threadKey,
  type ChannelRef,
  type Engine,
  type ThreadRef,
  type Ticket,
  type Trigger,
} from '../../vendor/deepseek/core/index.ts'
import {
  isNoWorkspace,
  NO_WORKSPACE_SCOPE,
  type AccessMode,
  type ChannelContext,
  type HostRoutingSettings,
} from '../contracts.ts'
import type { EventRecord } from '../domain.ts'
import type { AmbiguousEventDoc, PendingExternalInputDoc } from '../event-attention-gate.ts'
import type { Store, TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { parseThreadRef } from './threads-assessment.ts'

const waitingForThreads = (row: TicketIndexRow) => row.status === 'waiting' && row.activeAssignmentId === null
const eventRef = (id: string) => `event:${id}`
const bounded = (text: string, length = 360): string => text.length > length ? `${text.slice(0, length)}…` : text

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

export interface IngestEventInput {
  precheck?: boolean
  offlineRouter?: boolean
  requireUniqueSubscription?: boolean
  opId: string
  source: string
  thread: string
  workspace?: string
  text: string
  human?: boolean
  actorId?: string
  metadata?: Record<string, unknown>
}

export interface IngestEventResult {
  readonly route: 'fast_path_direct' | 'slow_path_router' | 'duplicate' | 'filtered'
  readonly eventRef: string
  readonly threadKey: string
  readonly fanoutTicketIds: readonly string[]
}

export interface EventIngestContext {
  readonly store: Store
  readonly engine: Engine
  readonly settings: HostRoutingSettings
  readonly now: () => string
  readonly resolveSubmitWorkspace: (raw?: string | null) => string
  readonly operation: <T>(id: string, scope: string, apply: () => T, intent?: unknown) => T
  readonly saveEventRecord: (event: EventRecord, threads: readonly ThreadRef[]) => void
  readonly getEventRecord: (id: string) => EventRecord | undefined
  readonly requireTicket: (idOrCoreId: string) => TicketIndexRow
  readonly coreTicket: (row: TicketIndexRow) => Ticket
  readonly activeHandle: (row: TicketIndexRow) => WorkerHandleRow | undefined
  readonly assertNotAssessment: (id: string) => void
  readonly ensurePendingAssignmentForResume: (core: Ticket, reason: string) => void
  readonly appendRequirement: (ticketId: string, record: { version: number; triggerId: string; mode: AccessMode }) => void
  readonly getPendingExternalInputs: (ticketId: string) => PendingExternalInputDoc[]
  readonly savePendingExternalInputs: (ticketId: string, items: readonly PendingExternalInputDoc[]) => void
  readonly emitExternalEventApproval: (
    row: TicketIndexRow,
    eventId: string,
    normalizedThreadKey: string,
    at: string,
  ) => void
  readonly markEventHandled: (eventId: string, handledBy: string) => boolean
  readonly deferEvent: (event: EventRecord) => void
}

export function ingestEvent(ctx: EventIngestContext, input: IngestEventInput): IngestEventResult {
  requiredText(input.source, 'source')
  requiredText(input.text, 'text')
  const ref = parseThreadRef(input.thread)
  const normalizedThreadKey = threadKey(ref)
  const workspaceExplicit = Boolean(input.workspace?.trim())
  const resolvedWorkspace = workspaceExplicit
    ? ctx.resolveSubmitWorkspace(input.workspace!)
    : NO_WORKSPACE_SCOPE

  return ctx.operation(input.opId, `ingest:${input.source}:${normalizedThreadKey}`, () => {
    const eventId = key('evt', input.opId)
    const at = ctx.now()
    const external = input.source === 'github' || input.source === 'gitea' || input.metadata?.external === true
    const human = input.human !== false
    const sessions = ctx.store.listRouterSessions()
      .filter(s => s.workspaceDir === resolvedWorkspace)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const targetRouter = sessions.find(s => s.status === 'active') ?? sessions[0]
    const wantsOfflineRouter = input.precheck === true || input.offlineRouter === true
    const precheckChannel = wantsOfflineRouter && !isNoWorkspace(resolvedWorkspace) && targetRouter?.status !== 'active'
      ? {
          surface: targetRouter?.surface ?? ctx.settings.defaultSurface,
          clientSessionId: targetRouter?.clientSessionId ?? 'source-' + key('workspace', resolvedWorkspace),
        }
      : undefined
    const trigger: Trigger = {
      id: key('trigger', eventId),
      source: input.source.trim(),
      ...(precheckChannel ? { channel: buildChannelRef(precheckChannel, resolvedWorkspace) } : {}),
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
        ...(input.metadata ?? {}),
        eventId,
      },
    }
    ctx.saveEventRecord({
      id: eventId,
      workspace: resolvedWorkspace,
      workspaceExplicit,
      ...(precheckChannel ? { precheckChannel } : {}),
      source: 'event',
      summary: bounded(input.text),
      text: input.text,
      triggerId: trigger.id,
      at,
    }, [ref])

    const existingThread = ctx.store.threads.get(normalizedThreadKey)
    if (ctx.store.triggers.get(trigger.id)) {
      return {
        route: 'duplicate',
        eventRef: eventRef(eventId),
        threadKey: normalizedThreadKey,
        fanoutTicketIds: [],
      }
    }

    if (existingThread) {
      const ctxSet = new Set(existingThread.context ?? [])
      const activeNonContext = existingThread.subscriptions
        .filter(cid => !ctxSet.has(cid))
        .map(cid => ctx.store.getTicketIndex(cid))
        .filter((row): row is TicketIndexRow => Boolean(row && row.status !== 'cancelled'))
      if (workspaceExplicit && !isNoWorkspace(resolvedWorkspace)) {
        const crossWs = activeNonContext.find(r => r.workspaceDir !== resolvedWorkspace)
        if (crossWs) {
          throw new Error(`订阅目标工单 ${crossWs.id} 工作区与事件工作区不符`)
        }
      } else if (activeNonContext.length > 1) {
        const workspaces = new Set(activeNonContext.map(r => r.workspaceDir))
        if (workspaces.size > 1) {
          throw new Error('订阅目标跨越多个工作区，未明确指定事件工作区禁止路由')
        }
      }
      const nonHumanWriteConflict = !human && activeNonContext.some(r => r.accessMode !== 'live_read')
      if (
        !nonHumanWriteConflict
        && activeNonContext.length > 1
        && (
          input.requireUniqueSubscription === true
          || (!external && (
            input.source === 'local'
            || input.source === 'local-event'
            || activeNonContext.some(r => r.accessMode !== 'live_read')
          ))
        )
      ) {
        const noticeText = `[多义事件待澄清] ${eventRef(eventId)} (${normalizedThreadKey}) 同时命中多个订阅工单 (${activeNonContext.map(r => r.id).join(', ')})，请确认目标后通过 sa_follow 或 sa_submit 处理`
        const firstTicket = activeNonContext[0]!
        const ambigAttId = key('ambig-att', eventId)
        ctx.store.triggers.save(trigger)
        ctx.store.saveDoc('ambiguous_event', eventId, {
          eventId,
          attentionId: ambigAttId,
          candidateTicketIds: activeNonContext.map(r => r.id),
          defaultTicketId: firstTicket.id,
          workspace: resolvedWorkspace,
          workspaceExplicit,
          source: input.source.trim(),
          threadKey: normalizedThreadKey,
          threadRef: ref,
          text: input.text,
          human,
          external,
          actorId: input.actorId?.trim() || null,
          metadata: input.metadata ?? {},
          status: 'pending',
          routedTicketId: null,
          createdAt: at,
          resolvedAt: null,
        } satisfies AmbiguousEventDoc)
        if (targetRouter) {
          ctx.store.enqueueOutbox({
            id: key('ambiguous-event', eventId),
            channel: buildChannelRef({ surface: targetRouter.surface, clientSessionId: targetRouter.clientSessionId }, targetRouter.workspaceDir),
            kind: 'notice',
            text: noticeText,
          }, true)
        } else {
          ctx.deferEvent(ctx.getEventRecord(eventId)!)
        }
        if (!ctx.store.getAttention(ambigAttId)) {
          ctx.store.saveAttention({
            id: ambigAttId,
            coreAttentionId: null,
            ticketId: firstTicket.id,
            assignmentId: `ambiguous-event:${eventId}`,
            generation: firstTicket.activeGeneration,
            kind: 'approval',
            prompt: noticeText,
            options: [...activeNonContext.map(r => `转入 ${r.id}`), '暂不处理', '忽略事件'],
            status: 'pending',
            response: null,
            createdAt: at,
            resolvedAt: null,
            expiresAt: null,
          })
        }
        return {
          route: 'slow_path_router',
          eventRef: eventRef(eventId),
          threadKey: normalizedThreadKey,
          fanoutTicketIds: [],
        }
      }
    }

    const preAllSubRows = (existingThread?.subscriptions ?? [])
      .map(cid => ctx.store.getTicketIndex(cid))
      .filter((row): row is TicketIndexRow => Boolean(row))
    const preCtxSet = new Set(existingThread?.context ?? [])
    const quarantinedRows = preAllSubRows.filter(
      row => !preCtxSet.has(row.coreId)
        && row.status !== 'cancelled'
        && row.accessMode !== 'live_read'
        && (external || !human),
    )

    const quarantinedCoreIds = new Set(quarantinedRows.map(r => r.coreId))
    const directSubCoreIds = existingThread
      ? existingThread.subscriptions.filter(cid => !quarantinedCoreIds.has(cid))
      : []

    if (quarantinedRows.length > 0) {
      for (const subRow of preAllSubRows) {
        if (!isNoWorkspace(resolvedWorkspace) && subRow.workspaceDir !== resolvedWorkspace) {
          throw new Error('订阅目标工作区与事件来源不符')
        }
        ctx.assertNotAssessment(subRow.id)
      }
    }

    const fanoutTicketIds: string[] = []
    let fanoutCoreIds: readonly string[] = []
    let contextCoreIds: readonly string[] = []
    let shouldMarkDirect = quarantinedRows.length > 0

    if (quarantinedRows.length === 0 || directSubCoreIds.length > 0) {
      if (existingThread && quarantinedRows.length > 0) {
        ctx.store.threads.save({
          ...existingThread,
          subscriptions: directSubCoreIds,
        })
      }
      const received = ctx.engine.receive(trigger)
      if (existingThread && quarantinedRows.length > 0) {
        const afterReceive = ctx.store.threads.get(normalizedThreadKey)
        if (afterReceive) {
          ctx.store.threads.save({
            ...afterReceive,
            subscriptions: existingThread.subscriptions,
          })
        }
      }
      if (received === 'duplicate' || (received === 'filtered' && quarantinedRows.length === 0)) {
        return {
          route: received,
          eventRef: eventRef(eventId),
          threadKey: normalizedThreadKey,
          fanoutTicketIds: [],
        }
      }
      const disposition = ctx.store.triggers.disposition(trigger.id)
      fanoutCoreIds = disposition?.fanout ?? []
      contextCoreIds = disposition?.context ?? []
      if (!isNoWorkspace(resolvedWorkspace) && fanoutCoreIds.some(id => ctx.store.getTicketIndex(id)?.workspaceDir !== resolvedWorkspace)) {
        throw new Error('订阅目标工作区与事件来源不符')
      }
      if (fanoutCoreIds.length > 0) {
        shouldMarkDirect = true
        const byCoreId = new Map(ctx.store.listTicketIndices().map(row => [row.coreId, row]))
        for (const coreId of fanoutCoreIds) {
          const row = byCoreId.get(coreId)
          if (!row) continue
          ctx.assertNotAssessment(row.id)
          fanoutTicketIds.push(row.id)
          if (contextCoreIds.includes(coreId)) continue
          const core = ctx.coreTicket(row)
          const canResume = (waitingForThreads(row) || (human && ['completed', 'failed'].includes(row.status)))
            && core.ended?.by !== 'human'
            && !ctx.activeHandle(row)
          if (human && !row.stopTarget && ['queued', 'launching', 'running', 'waiting', 'paused', 'verifying'].includes(row.status) && !canResume) {
            const version = row.requirementsVersion + 1
            ctx.appendRequirement(row.id, { version, triggerId: trigger.id, mode: row.accessMode })
            ctx.store.updateTicketIndex({
              ...row, requirementsVersion: version, updatedAt: at,
              ...(row.status === 'verifying' ? { status: 'pause_requested' as const, stopTarget: 'queued' as const } : {}),
            })
          }
          if (canResume) {
            const nextVersion = human ? row.requirementsVersion + 1 : row.requirementsVersion
            if (human) ctx.appendRequirement(row.id, { version: nextVersion, triggerId: trigger.id, mode: row.accessMode })
            ctx.ensurePendingAssignmentForResume(core, '订阅 Thread 收到新事件自动唤醒')
            ctx.store.updateTicketIndex({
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
      }
    } else {
      ctx.store.triggers.save(trigger)
    }

    if (quarantinedRows.length > 0) {
      for (const qRow of quarantinedRows) {
        const freshRow = ctx.requireTicket(qRow.id)
        if (!fanoutTicketIds.includes(freshRow.id)) fanoutTicketIds.push(freshRow.id)
        const attId = key('evt-att', freshRow.id, eventId)
        const existingQueue = ctx.getPendingExternalInputs(freshRow.id)
        if (!existingQueue.some(item => item.eventId === eventId)) {
          ctx.savePendingExternalInputs(freshRow.id, [
            ...existingQueue,
            {
              id: key('ext-in', freshRow.id, eventId),
              ticketId: freshRow.id,
              eventId,
              attentionId: attId,
              source: input.source.trim(),
              threadKey: normalizedThreadKey,
              threadRef: ref,
              text: input.text,
              human,
              actorId: input.actorId?.trim() || null,
              metadata: input.metadata ?? {},
              status: 'pending',
              createdAt: at,
              decidedAt: null,
              releasedAt: null,
              releasedTriggerId: null,
            },
          ])
        }
        ctx.emitExternalEventApproval(freshRow, eventId, normalizedThreadKey, at)
        const core = ctx.coreTicket(freshRow)
        const canResumePaused = (waitingForThreads(freshRow) || (human && ['completed', 'failed'].includes(freshRow.status)))
          && core.ended?.by !== 'human'
          && !ctx.activeHandle(freshRow)
        if (['running', 'verifying', 'launching'].includes(freshRow.status) && !freshRow.stopTarget) {
          ctx.store.updateTicketIndex({
            ...freshRow,
            status: freshRow.status === 'launching' ? 'launching' : 'pause_requested',
            stopTarget: 'paused',
            waitReason: '工作 Thread 收到外部输入，暂停等待人工授权后恢复',
            updatedAt: at,
          })
        } else if (freshRow.status === 'queued' || canResumePaused) {
          ctx.store.updateTicketIndex({
            ...freshRow,
            status: 'paused',
            waitReason: '工作 Thread 收到外部输入，等待人工授权后恢复',
            updatedAt: at,
          })
        }
      }
    }

    if (shouldMarkDirect) {
      ctx.markEventHandled(eventId, 'fast_path_direct')
      return {
        route: 'fast_path_direct',
        eventRef: eventRef(eventId),
        threadKey: normalizedThreadKey,
        fanoutTicketIds,
      }
    }

    if (precheckChannel) {
    } else if (targetRouter) {
      ctx.store.enqueueOutbox({
        id: key('slow-event', eventId),
        channel: buildChannelRef({
          surface: targetRouter.surface,
          clientSessionId: targetRouter.clientSessionId,
        }, targetRouter.workspaceDir),
        kind: 'notice',
        text: `[新事件待评估] ${eventRef(eventId)} (${normalizedThreadKey}): ${bounded(input.text, 120)}（可调用 sa_submit 关联 eventRef 或 sa_read 展开）`,
      }, true)
    } else {
      ctx.deferEvent(ctx.getEventRecord(eventId)!)
    }

    return {
      route: 'slow_path_router',
      eventRef: eventRef(eventId),
      threadKey: normalizedThreadKey,
      fanoutTicketIds: [],
    }
  }, { workspace: resolvedWorkspace, text: input.text, actor: input.actorId, human: input.human })
}
