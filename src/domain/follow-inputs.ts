/** @author Pjh */
import {
  key,
  latestAssignment,
  runningAssignment,
  type ChannelRef,
  type Engine,
  type ThreadRef,
  type Ticket,
  type Trigger,
} from '../../vendor/deepseek/core/index.ts'
import type { Tickets } from '../../vendor/deepseek/core/tickets.ts'
import {
  isNoWorkspace,
  parseAccessMode,
  resolveEffectiveExecutionPool,
  type AccessMode,
  type AssignmentView,
  type ChannelContext,
  type PoolKey,
  type TaskInput,
  type TicketStatus,
  type TicketView,
  type WorkerHandle,
  type WorkerInput,
} from '../contracts.ts'
import type {
  AssessmentRef,
  DispatchHandle,
  EventRecord,
  RequirementRecord,
} from '../domain.ts'
import type { Store, TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { getTicketMeta, saveTicketMeta } from '../subtasks.ts'
import type { StoredInputDeliveryRecord } from './dispatch-launches.ts'

const TERMINAL_STATUSES = new Set<TicketStatus>(['cancelled', 'completed', 'failed'])
const STOP_REQUESTED_STATUSES = new Set<TicketStatus>(['pause_requested', 'cancel_requested'])
const waitingForThreads = (row: TicketIndexRow) => row.status === 'waiting' && row.activeAssignmentId === null
const localThread = (id: string): ThreadRef => ({ source: 'local', id })
const ticketRef = (id: string) => `ticket:${id}`
const eventRef = (id: string) => `event:${id}`
const reportRef = (id: string) => `report:${id}`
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

export interface StartInput {
  hostSessionId: string
  hostTurnId?: string | null
  adapter?: WorkerHandle['adapter']
}

export interface FollowInput {
  opId: string
  id: string
  text: string
  mode?: AccessMode | 'read'
  interrupt?: boolean
}

export interface EscalateFollowInput {
  opId: string
  id: string
  text: string
  mode: AccessMode | 'read'
  channel?: ChannelContext
}

export interface FollowInputsContext {
  readonly store: Store
  readonly engine: Engine
  readonly tickets: Pick<Tickets, 'restart'>
  readonly now: () => string
  readonly requireTicket: (idOrCoreId: string) => TicketIndexRow
  readonly coreTicket: (row: TicketIndexRow) => Ticket
  readonly activeHandle: (row: TicketIndexRow) => WorkerHandleRow | undefined
  readonly view: (row: TicketIndexRow) => TicketView
  readonly operation: <T>(id: string, scope: string, apply: () => T, intent?: unknown) => T
  readonly beginLaunch: (ticketId: string) => DispatchHandle | null
  readonly recordWorkerHandle: (handle: WorkerHandle, ctx: DispatchHandle['ctx']) => void
  readonly confirmLaunch: (input: {
    ticketId: string
    assignmentId: string
    generation: number
    launchAttemptId: string
    handle: WorkerHandle
  }) => AssignmentView | null
  readonly listTurnRecords: (assignmentId: string) => { turnId: string; version: number; at: string }[]
  readonly saveTurnRecord: (assignmentId: string, turnId: string, version: number) => void
  readonly getRequirementHistory: (ticketId: string) => RequirementRecord[]
  readonly appendRequirement: (ticketId: string, record: Omit<RequirementRecord, 'text'>) => void
  readonly triggerText: (trigger: Trigger | undefined) => string
  readonly makeTrigger: (input: {
    id: string
    threads: ThreadRef[]
    text: string
    eventId: string
    human: boolean
    channel?: ChannelRef
    meta?: Record<string, unknown>
  }) => Trigger
  readonly saveEventRecord: (event: EventRecord, threads: readonly ThreadRef[]) => void
  readonly getStoredInputDeliveries: (ticketId: string) => StoredInputDeliveryRecord[]
  readonly saveStoredInputDeliveries: (ticketId: string, records: readonly StoredInputDeliveryRecord[]) => void
  readonly isMigrationFrozen: (ticketId: string) => boolean
  readonly assertNotAssessment: (id: string) => void
  readonly createTickets: (input: {
    workspaceDir: string
    repoCommonDir: string
    eventId: string
    tasks: readonly TaskInput[]
    origin: { readonly kind: 'user' | 'precheck' | 'assessment' }
      | { readonly kind: 'review'; readonly assessment: AssessmentRef }
    surface: PoolKey
    clientSessionId: string
    channelRef: ChannelRef
    extraThreads?: readonly ThreadRef[]
  }) => string[]
}

export function start(
  ctx: FollowInputsContext,
  id: string,
  { hostSessionId, hostTurnId = null, adapter = 'memory' }: StartInput,
): AssignmentView {
  requiredText(hostSessionId, '执行线程')
  const dispatch = ctx.beginLaunch(id)
  if (!dispatch) throw new Error(`工单 ${id} 当前不可派发`)
  const handle: WorkerHandle = {
    adapter,
    assignmentId: dispatch.ctx.assignmentId,
    generation: dispatch.ctx.generation,
    hostSessionId,
    hostTurnId,
  }
  ctx.recordWorkerHandle(handle, dispatch.ctx)
  const confirmed = ctx.confirmLaunch({
    ticketId: dispatch.ticketId,
    assignmentId: dispatch.ctx.assignmentId,
    generation: dispatch.ctx.generation,
    launchAttemptId: dispatch.ctx.launchAttemptId,
    handle,
  })
  if (!confirmed) throw new Error(`工单 ${id} 两阶段启动确权失败`)
  return confirmed
}

export function setTurn(
  ctx: FollowInputsContext,
  id: string,
  turnId: string,
  assignmentId?: string,
  generation?: number,
  requirementsVersion?: number,
): TicketView {
  requiredText(turnId, '执行轮')
  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(id)
    const handle = ctx.activeHandle(row)
    if (!handle) return ctx.view(row)
    if (assignmentId !== undefined && handle.assignmentId !== assignmentId) return ctx.view(row)
    if (generation !== undefined && handle.generation !== generation) return ctx.view(row)
    const version = requirementsVersion ?? handle.requirementsVersion
    const known = ctx.listTurnRecords(handle.assignmentId).some(item => item.turnId === turnId)
    if ((known && handle.hostTurnId !== turnId) || version < handle.requirementsVersion) return ctx.view(row)
    if (!Number.isSafeInteger(version) || version > row.requirementsVersion) {
      throw new Error(`工单 ${row.id} 的要求版本无效`)
    }
    ctx.saveTurnRecord(handle.assignmentId, turnId, version)
    ctx.store.saveWorkerHandle({ ...handle, hostTurnId: turnId, requirementsVersion: version })
    ctx.store.updateTicketIndex({ ...row, updatedAt: ctx.now() })
    return ctx.view(ctx.requireTicket(row.id))
  })
}

export function buildCorePendingWorkerInputs(
  ctx: FollowInputsContext,
  row: TicketIndexRow,
  activeGeneration: number,
): WorkerInput[] {
  const core = ctx.coreTicket(row)
  const versions = new Map(ctx.getRequirementHistory(row.id).map(item => [item.triggerId, item.version]))
  const inputs: WorkerInput[] = []
  for (const input of core.inputs) {
    if (!core.undelivered.includes(input.id)) continue
    if (input.kind === 'trigger') {
      const trigger = ctx.store.triggers.get(input.triggerId)
      if (!trigger) continue
      const requirementsVersion = versions.get(trigger.id)
      const text = ctx.triggerText(trigger)
      const ref = typeof trigger.meta.eventId === 'string' ? eventRef(trigger.meta.eventId) : `trigger:${trigger.id}`
      let kind: WorkerInput['kind']
      if (trigger.meta.attentionReply === true) {
        kind = 'attention_reply'
      } else if (requirementsVersion) {
        kind = 'follow'
      } else {
        kind = 'event'
      }
      inputs.push({
        id: input.id,
        attemptId: key('attempt', row.id, input.id, String(activeGeneration)),
        text,
        kind,
        ref,
        ...(requirementsVersion !== undefined ? { requirementsVersion } : {}),
        ...(trigger.meta.interrupt === false ? { interrupt: false } : {}),
      })
    } else if (input.kind === 'text' || input.kind === 'resumed') {
      const text = input.kind === 'text'
        ? input.text
        : `恢复工单执行，请结合补充消息 ${eventRef(ctx.store.triggers.get(input.triggerId)?.meta.eventId as string ?? input.triggerId)} 继续。`
      inputs.push({
        id: input.id,
        attemptId: key('attempt', row.id, input.id, String(activeGeneration)),
        text,
        kind: 'note',
        ref: `input:${row.id}:${input.id}`,
      })
    }
  }
  return inputs
}

export function pendingInputs(ctx: FollowInputsContext, id: string): WorkerInput[] {
  const row = ctx.requireTicket(id)
  if (
    STOP_REQUESTED_STATUSES.has(row.status)
    || TERMINAL_STATUSES.has(row.status)
    || ['paused', 'needs_reconcile', 'verifying'].includes(row.status)
  ) {
    return []
  }
  return buildCorePendingWorkerInputs(ctx, row, row.activeGeneration)
}

export function markInputsDelivered(
  ctx: FollowInputsContext,
  id: string,
  assignmentId: string,
  generation: number,
  inputIds: readonly string[],
  hostTurnId?: string,
): boolean {
  if (!inputIds.length) return false
  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(id)
    const handle = ctx.activeHandle(row)
    if (!handle || handle.assignmentId !== assignmentId || handle.generation !== generation) return false
    if (row.status !== 'running' || row.stopTarget) return false
    const core = ctx.coreTicket(row)
    ctx.engine.inputsDelivered(core.id, assignmentId, [...inputIds])
    if (!ctx.coreTicket(row).undelivered.length) {
      const turn = hostTurnId ?? handle.hostTurnId
      if (turn) ctx.saveTurnRecord(handle.assignmentId, turn, row.requirementsVersion)
      ctx.store.saveWorkerHandle({ ...handle, hostTurnId: turn, requirementsVersion: row.requirementsVersion })
      ctx.store.delivered(assignmentId)
    }
    ctx.store.updateTicketIndex({ ...row, waitReason: null, updatedAt: ctx.now() })
    return true
  })
}

export function resetRequeuedInputDeliveries(
  store: Store,
  ticketId: string,
  replacedAssignmentId: string,
  beforeUndelivered: ReadonlySet<string>,
  afterUndelivered: readonly string[],
  now: string,
): void {
  const requeuedIds = new Set(afterUndelivered.filter(id => !beforeUndelivered.has(id)))
  if (requeuedIds.size === 0) return
  const deliveries = store.getDoc<StoredInputDeliveryRecord[]>('input_delivery', ticketId) ?? []
  let changed = false
  const next = deliveries.map(d => {
    if (
      !requeuedIds.has(d.inputId)
      || d.assignmentId !== replacedAssignmentId
      || Boolean(d.inFlightAttemptId)
      || (d.state !== 'host_accepted' && d.state !== 'in_history')
    ) {
      return d
    }
    changed = true
    return { ...d, state: 'queued' as const, updatedAt: now }
  })
  if (changed) store.saveDoc('input_delivery', ticketId, next)
}

export function ensurePendingAssignmentForResume(
  ctx: FollowInputsContext,
  core: Ticket,
  reason: string,
): void {
  const latest = latestAssignment(core)
  if (latest?.state === 'pending') return
  if (core.ended) return
  const running = runningAssignment(core)
  if (!running) return
  const beforeUndelivered = new Set(core.undelivered)
  if (running.report?.state === 'ready') {
    ctx.tickets.restart(core, running, reason, '请在原授权范围内处理新增输入。')
  } else {
    ctx.engine.report(core.id, { state: 'failed', summary: reason })
    ctx.engine.retryTicket(core.id)
  }
  const afterUndelivered = ctx.store.tickets.get(core.id)?.undelivered ?? []
  resetRequeuedInputDeliveries(ctx.store, ctx.requireTicket(core.id).id, running.id, beforeUndelivered, afterUndelivered, ctx.now())
}

export function follow(
  ctx: FollowInputsContext,
  { opId, id, text, mode, interrupt }: FollowInput,
): TicketView {
  const initial = ctx.requireTicket(id)
  const ticketId = initial.id
  ctx.operation(opId, `follow:${ticketId}`, () => {
    requiredText(text, '补充要求')
    ctx.assertNotAssessment(ticketId)
    const row = ctx.requireTicket(ticketId)
    if (ctx.isMigrationFrozen(row.id)) throw new Error(`工单 ${row.id} 正在执行体系迁移中，冻结期间禁止追加要求`)
    if (row.status === 'needs_reconcile' || row.stopTarget) throw new Error('需先确认当前执行状态')
    if (row.status === 'waiting' && !waitingForThreads(row)) throw new Error('请先答复原 Attention')
    if (row.status === 'cancelled' || row.status === 'cancel_requested') {
      throw new Error(`工单 ${row.id} 已撤回执行授权`)
    }
    const nextMode = mode !== undefined ? parseAccessMode(mode) : row.accessMode
    if (nextMode !== 'write' && row.gitDeliveryMode !== 'local_only') {
      throw new Error('远端交付仅允许写入工单，请另建本地只读工单')
    }
    if (row.status === 'launching' && nextMode !== row.accessMode) {
      throw new Error('启动中暂不能变更访问模式，请等待执行句柄确认')
    }
    if (isNoWorkspace(row.workspaceDir) && nextMode !== 'live_read') {
      throw new Error('无目录工单仅支持 live_read 访问模式，禁止升级为 write 或 exclusive_exec')
    }
    if ((row.role === 'reviewer' || row.role === 'router' || row.role === 'watchdog') && nextMode !== 'live_read') {
      throw new Error('只读角色仅允许 live_read 模式')
    }
    const core = ctx.coreTicket(row)
    const scope = parseAccessMode(core.mandate.scope)
    if ((nextMode === 'write' && scope !== 'write') || (nextMode === 'exclusive_exec' && scope === 'live_read')) {
      throw new Error('追加要求不能超出原工单授权，请另建工单')
    }
    const activeHandle = ctx.activeHandle(row)
    const needsRestart = !activeHandle || row.status === 'failed'
    if (needsRestart) {
      ensurePendingAssignmentForResume(ctx, core, '补充要求触发重新入池')
    }
    const eventId = key('follow', opId)
    const originTrigger = ctx.store.triggers.get(core.origin.triggerId)
    const thread = localThread(row.id)
    const trigger = ctx.makeTrigger({
      id: key('trigger', eventId),
      threads: [thread],
      text: '',
      eventId,
      human: true,
      channel: originTrigger?.channel ?? core.channels[0],
      ...(interrupt === false ? { meta: { interrupt: false } } : {}),
    })
    ctx.saveEventRecord({
      id: eventId,
      workspace: row.workspaceDir,
      source: 'user',
      summary: bounded(text),
      text,
      at: ctx.now(),
    }, [thread])
    ctx.engine.receive(trigger)
    const nextVersion = row.requirementsVersion + 1
    ctx.appendRequirement(row.id, { version: nextVersion, triggerId: trigger.id, mode: nextMode })
    const addedInput = ctx.coreTicket(row).inputs.at(-1)
    if (addedInput) {
      const deliveries = ctx.getStoredInputDeliveries(row.id)
      if (!deliveries.some(d => d.inputId === addedInput.id)) {
        const preview = text.replace(/\s+/g, ' ').trim().slice(0, 80)
        deliveries.push({
          inputId: addedInput.id,
          attemptId: key('attempt', opId, addedInput.id),
          kind: addedInput.kind,
          textPreview: preview,
          state: 'queued',
          attempts: 0,
          hostTurnId: null,
          inFlightAttemptId: null,
          updatedAt: ctx.now(),
        })
        ctx.saveStoredInputDeliveries(row.id, deliveries)
      }
    }

    let nextStatus = row.status
    let stopTarget: TicketIndexRow['stopTarget'] = row.stopTarget
    let waitReason = row.waitReason
    if (
      activeHandle
      && (row.status === 'running' || row.status === 'verifying' || row.status === 'launching')
      && (activeHandle.accessMode !== nextMode || row.status === 'verifying')
      && !STOP_REQUESTED_STATUSES.has(row.status)
    ) {
      nextStatus = 'pause_requested'
      stopTarget = 'queued'
      waitReason = '等待旧执行退出并按新访问模式重新入池'
    } else if (waitingForThreads(row) || ['completed', 'failed'].includes(row.status)) {
      nextStatus = 'queued'
      waitReason = null
    }

    if (nextStatus === 'queued' || stopTarget === 'queued') {
      saveTicketMeta(ctx.store, row.id, { humanPriority: 1 })
    }
    ctx.store.updateTicketIndex({
      ...row,
      accessMode: nextMode,
      status: nextStatus,
      requirementsVersion: nextVersion,
      stopTarget,
      waitReason,
      summary: null,
      latestReportId: null,
      updatedAt: ctx.now(),
    })
    return ticketId
  }, { text, mode })
  return ctx.view(ctx.requireTicket(ticketId))
}

export function escalateFollow(
  ctx: FollowInputsContext,
  { opId, id, text, mode, channel }: EscalateFollowInput,
): { readonly ticket: TicketView; readonly escalatedFromTicketId: string } {
  const initial = ctx.requireTicket(id)
  const originId = initial.id
  const newId = ctx.operation(opId, `escalate-follow:${originId}`, () => {
    requiredText(text, '补充要求')
    ctx.assertNotAssessment(originId)
    const row = ctx.requireTicket(originId)
    const nextMode = parseAccessMode(mode)
    if (isNoWorkspace(row.workspaceDir) && nextMode !== 'live_read') {
      throw new Error('无目录工单仅支持 live_read 访问模式，禁止升级为 write 或 exclusive_exec')
    }
    const resolvedChannel = channel ?? { surface: row.surface, clientSessionId: row.clientSessionId }
    const originMeta = getTicketMeta(ctx.store, row.id)
    const eventId = key('escalate-follow', opId)
    const refs = [
      `延续自工单: ${ticketRef(row.id)}`,
      ...(row.latestReportId ? [`原报告引用: ${reportRef(row.latestReportId)}`] : []),
    ].join('\n')
    ctx.saveEventRecord({
      id: eventId,
      workspace: row.workspaceDir,
      source: 'user',
      summary: bounded(text),
      text: `${text}\n\n[${refs}]`,
      at: ctx.now(),
    }, [])
    const [createdId] = ctx.createTickets({
      workspaceDir: row.workspaceDir,
      ...(originMeta.originWorkspace ? { originWorkspace: originMeta.originWorkspace } : {}),
      repoCommonDir: row.repoCommonDir,
      eventId,
      origin: { kind: 'user' },
      surface: resolvedChannel.surface,
      clientSessionId: resolvedChannel.clientSessionId,
      channelRef: buildChannelRef(resolvedChannel, originMeta.originWorkspace ?? row.workspaceDir),
      tasks: [{
        title: `${row.title} (扩权重授权)`,
        instructions: `${text}\n\n[原工单上下文]\n${refs}`,
        mode: nextMode,
        role: nextMode === 'live_read' ? row.role : 'worker',
        targetPool: resolveEffectiveExecutionPool(row.poolKey),
        isolateWorktree: row.isolateWorktree,
        gitDeliveryMode: row.gitDeliveryMode,
        ...(originMeta.specifiedModel ? { model: originMeta.specifiedModel } : {}),
        ...(originMeta.specifiedProvider ? { provider: originMeta.specifiedProvider } : {}),
        ...(originMeta.specifiedReasoningEffort ? { reasoningEffort: originMeta.specifiedReasoningEffort } : {}),
        ...(originMeta.modelLocked ? { modelLocked: true } : {}),
        ...(originMeta.account ? { account: originMeta.account } : {}),
        ...(originMeta.allowSubagents === true ? { allowSubagents: true } : {}),
      }],
    })
    return createdId!
  }, { text, mode })
  return { ticket: ctx.view(ctx.requireTicket(newId)), escalatedFromTicketId: originId }
}
