/** @author Pjh */
import { randomUUID } from 'node:crypto'
import { key, runningAssignment, type Engine, type ThreadRef, type Ticket, type Trigger } from '../../vendor/deepseek/core/index.ts'
import type { AttentionKind, AttentionRecord, ChannelContext, ChildBlockerView, TicketView, VerificationFinding } from '../contracts.ts'
import type { EventRecord } from '../domain.ts'
import { notifyAmbiguousRouteFailure, resolveAmbiguousEventAttention, resolveExternalApprovalAttention, type EventGateContext } from '../event-attention-gate.ts'
import type { Store, TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { listChildTicketIds, saveTicketMeta } from '../subtasks.ts'
import { classifyApprovalOptionIntent } from '../workspace-guard.ts'

const localThread = (id: string): ThreadRef => ({ source: 'local', id })
const bounded = (text: string, length = 360): string => text.length > length ? `${text.slice(0, length)}…` : text
function requiredText(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 不能为空`)
}

export interface RaiseAttentionInput {
  id: string
  assignmentId: string
  generation: number
  kind: AttentionKind
  prompt: string
  options?: readonly string[]
  dirtyWorktree?: boolean
  expiresAt?: string
}

export interface ResolveAttentionInput {
  opId: string
  attentionId: string
  native?: boolean
  reply?: string
  allow?: boolean
  defer?: boolean
  scope?: 'once'
  targetTicketId?: string
  callerChannel?: ChannelContext
  callerWorkspace?: string
  expectedRevision?: number
}

export interface AttentionContext {
  readonly store: Store
  readonly engine: Engine
  now(): string
  clockMs(): number
  requireTicket(id: string): TicketIndexRow
  coreTicket(row: TicketIndexRow): Ticket
  activeHandle(row: TicketIndexRow): WorkerHandleRow | undefined
  view(row: TicketIndexRow): TicketView
  isMigrationFrozen(ticketId: string): boolean
  eventGateCtx(): EventGateContext
  operation<T>(opId: string, scope: string, apply: () => T, intent?: unknown): T
  saveVerificationFinding(ticketId: string, finding: VerificationFinding): void
  saveEventRecord(event: EventRecord, threads: readonly ThreadRef[]): void
  needsReconcile(id: string, reason: string, assignmentId: string, generation: number, opts?: { readonly confirmedQuiescent?: boolean }): TicketView
}

export function parkForActiveChildren(
  ctx: AttentionContext,
  fresh: TicketIndexRow,
  handle: WorkerHandleRow,
  reportSource: VerificationFinding['source'],
  activeBlockers: readonly ChildBlockerView[],
): void {
  const ids = activeBlockers.map(c => `${c.id}(${c.reason})`).join('、')
  ctx.store.saveDoc('parent_join', fresh.id, {
    assignmentId: handle.assignmentId,
    generation: handle.generation,
    childIds: listChildTicketIds(ctx.store, fresh.id),
    workspaceDir: handle.workspaceDir,
    workspaceProtected: fresh.accessMode !== 'live_read',
    at: ctx.now(),
  })
  ctx.store.releaseLease(fresh.id, handle.assignmentId)
  ctx.saveVerificationFinding(fresh.id, {
    passed: false,
    source: reportSource,
    satisfied: [],
    missing: activeBlockers.map(b => `${b.id}: ${b.reason}`),
    at: ctx.now(),
  })
  ctx.store.updateTicketIndex({
    ...fresh,
    waitReason: `等待子工单全部结束: ${ids}`,
    updatedAt: ctx.now(),
  })
}

export function withdrawAttention(ctx: AttentionContext, row: TicketIndexRow, status: 'withdrawn' | 'expired' = 'withdrawn'): void {
  const pending = ctx.store.listAttentions(row.id)
    .filter(a => a.status === 'pending' && !a.assignmentId.startsWith('event-approval:') && !a.assignmentId.startsWith('ambiguous-event:'))
    .at(-1)
  if (!pending) return
  ctx.store.saveAttention({ ...pending, status, resolvedAt: ctx.now() })
  if (pending.coreAttentionId) ctx.store.outbox.withdraw(key('attention-reply', pending.coreAttentionId))
  const core = ctx.coreTicket(row)
  if (!core.ended && runningAssignment(core)) {
    ctx.engine.report(core.id, {state:'progress', summary:'原问题已失效', question:null})
  }
}

export function withdrawAllAttentions(ctx: AttentionContext, row: TicketIndexRow, status: 'withdrawn' | 'expired' = 'withdrawn', includeAmbiguous = true): void {
  const at = ctx.now()
  for (const pending of ctx.store.listAttentions(row.id).filter(a => a.status === 'pending')) {
    if (!includeAmbiguous && pending.assignmentId.startsWith('ambiguous-event:')) continue
    ctx.store.saveAttention({ ...pending, status, resolvedAt: at })
    if (pending.coreAttentionId) ctx.store.outbox.withdraw(key('attention-reply', pending.coreAttentionId))
  }
  const core = ctx.coreTicket(row)
  if (!core.ended && runningAssignment(core)) {
    ctx.engine.report(core.id, {state:'progress', summary:'原问题已失效', question:null})
  }
}

export function expireAttention(ctx: AttentionContext, id: string): void {
  ctx.store.atomic(() => {
    const item = ctx.store.getAttention(id)
    if (!item || item.status !== 'pending') return
    const row = ctx.requireTicket(item.ticketId)
    if (row.activeAssignmentId !== item.assignmentId || row.activeGeneration !== item.generation) return
    withdrawAttention(ctx, row, 'expired')
    ctx.needsReconcile(row.id, '原请求已过期，需核对宿主执行', item.assignmentId, item.generation)
  })
}

export function raiseAttention(ctx: AttentionContext, input: RaiseAttentionInput): AttentionRecord {
  requiredText(input.prompt, '提问或审批内容')
  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(input.id)
    const handle = ctx.activeHandle(row)
    if (
      !handle
      || handle.assignmentId !== input.assignmentId
      || handle.generation !== input.generation
      || (row.status !== 'running' && row.status !== 'waiting')
      || row.stopTarget !== null
      || ctx.isMigrationFrozen(row.id)
    ) {
      throw new Error(`工单 ${row.id} 当前执行代次已变更，拒绝创建 Attention`)
    }
    const previous = ctx.store.getPendingAttentionForTicket(row.id)
    const at = ctx.now()
    if (previous && !previous.assignmentId.startsWith('event-approval:') && !previous.assignmentId.startsWith('ambiguous-event:')) {
      ctx.store.saveAttention({ ...previous, status: 'withdrawn', resolvedAt: at })
    }
    const core = ctx.coreTicket(row)
    const locatedPrompt = input.prompt.startsWith(`[${row.id}`)
      ? input.prompt
      : `[${row.id} | kind=${input.kind} | gen=${handle.generation} | ws=${row.workspaceDir}] ${input.prompt}`
    ctx.engine.report(core.id, { state: 'waiting', summary: locatedPrompt, question: locatedPrompt })
    const reply = ctx.engine.reply({
      purpose: 'attention',
      ticketId: core.id,
      question: locatedPrompt,
      text: locatedPrompt,
    })
    ctx.store.markOutboxImmediate(reply.id)
    const coreAfter = ctx.coreTicket(row)
    const coreAttentionId = coreAfter.attention?.id ?? null
    ctx.engine.turnEnded(core.id, handle.assignmentId)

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
    ctx.store.saveAttention(record)

    const keepDirtyWriteLease = row.accessMode === 'write' && input.dirtyWorktree !== false
    if (keepDirtyWriteLease) ctx.store.markLeaseDirty(row.id, handle.assignmentId, handle.generation, true)
    ctx.store.saveWorkerHandle({ ...handle, status: 'waiting' })
    ctx.store.updateTicketIndex({
      ...row,
      status: 'waiting',
      waitReason: keepDirtyWriteLease ? `等待人类处理 Attention (${reply.id})；脏工作树写锁保留` : `等待人类处理 Attention (${reply.id})`,
      summary: bounded(input.prompt),
      updatedAt: at,
    })
    return record
  })
}

export function resolveAttention(ctx: AttentionContext, input: ResolveAttentionInput): TicketView {
  const attention = ctx.store.getAttention(input.attentionId)
  if (!attention) throw new Error(`找不到 Attention ${input.attentionId}`)
  let resultTicketId = attention.ticketId
  if (attention.status === 'pending' && attention.expiresAt &&
      !(Date.parse(attention.expiresAt) > ctx.clockMs())) expireAttention(ctx, attention.id)

  try {
  resultTicketId = ctx.operation(input.opId, `attention-resolve:${attention.id}`, () => {
    const current = ctx.store.getAttention(input.attentionId)
    if (!current) throw new Error(`找不到 Attention ${input.attentionId}`)
    if (current.status !== 'pending') {
      throw new Error(`Attention ${current.id} 状态为 ${current.status}，无法重复处理`)
    }
    if (current.kind === 'approval' && !current.assignmentId.startsWith('ambiguous-event:')) {
      const replyText = typeof input.reply === 'string' ? input.reply.trim() : ''
      if (input.allow === true && replyText && classifyApprovalOptionIntent(replyText) === 'deny') {
        throw new Error('审批参数冲突：否定选项不能与 allow=true 同时提交')
      }
      if (input.allow === undefined && replyText && classifyApprovalOptionIntent(replyText) === 'unknown') {
        throw new Error('审批选项含义未明确，请明确选择允许或拒绝')
      }
    }
    const at = ctx.now()
    const gateCtx = ctx.eventGateCtx()
    if (current.assignmentId.startsWith('ambiguous-event:')) {
      return resolveAmbiguousEventAttention(gateCtx, current, input, at)
    }
    if (input.defer === true) {
      throw new Error('仅多义事件澄清支持 defer=true 暂缓操作')
    }
    if (input.targetTicketId?.trim()) {
      throw new Error('仅多义事件澄清支持 targetTicketId 参数')
    }
    const row = ctx.requireTicket(current.ticketId)
    if (ctx.isMigrationFrozen(row.id)) {
      throw new Error(`工单 ${row.id} 正在执行体系迁移，冻结期间禁止处理 Attention`)
    }
    if (current.assignmentId.startsWith('event-approval:')) {
      return resolveExternalApprovalAttention(gateCtx, current, row, input, at)
    }
    const handle = ctx.activeHandle(row)
    if (!handle || handle.status !== 'waiting' || row.status !== 'waiting' || row.stopTarget
        || handle.assignmentId !== current.assignmentId || handle.generation !== current.generation
        || row.activeGeneration !== current.generation || ctx.coreTicket(row).attention?.id !== current.coreAttentionId) {
      throw new Error('原执行或请求已失效')
    }
    if (current.kind === 'approval' && typeof input.allow !== 'boolean') throw new Error('审批需要明确批准或拒绝')
    let answerText = input.reply?.trim() ?? ''
    if (!answerText && current.kind === 'approval') {
      answerText = input.allow
        ? (input.scope === 'once' ? '已单次批准继续执行' : '已批准继续执行')
        : '已拒绝该敏感操作'
    }
    if (current.kind === 'question' && !answerText) throw new Error('提问类 Attention 需要提供回复正文')

    if (ctx.store.getDoc('approval_once', current.id)) {
      throw new Error(`Attention ${current.id} 的单次审批已消费，禁止重复使用`)
    }
    const scopeBinding = input.scope === 'once'
      ? {
          scope: 'once',
          ticketId: row.id,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          requirementsVersion: row.requirementsVersion,
          attentionId: current.id,
        }
      : undefined
    if (scopeBinding) {
      ctx.store.saveDoc('approval_once', current.id, { ...scopeBinding, consumedAt: at })
    }
    ctx.store.saveAttention({
      ...current,
      status: 'resolved',
      response: {
        ...(input.allow !== undefined ? { allow: input.allow } : {}),
        ...(scopeBinding ? { scope: 'once' } : {}),
        reply: answerText,
      },
      resolvedAt: at,
    })

    const core = ctx.coreTicket(row)
    ctx.engine.report(core.id, { state:'progress', summary:'人类已响应', question:null })
    saveTicketMeta(ctx.store, row.id, { humanPriority: 1 })
    ctx.store.saveWorkerHandle({ ...handle, status:'running' })
    ctx.store.updateTicketIndex({ ...row, status:'running', waitReason:null, updatedAt:at })
    if (input.native) return row.id

    const eventId = key('attention-reply-event', input.opId)
    const originTrigger = ctx.store.triggers.get(core.origin.triggerId)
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
    ctx.saveEventRecord({
      id: eventId,
      workspace: row.workspaceDir,
      source: 'user',
      summary: bounded(answerText),
      text: answerText,
      at,
    }, [thread])
    ctx.engine.receive(trigger)
    return row.id
  }, {
    allow: input.allow,
    defer: input.defer,
    reply: input.reply?.trim(),
    targetTicketId: input.targetTicketId,
  })
  } catch (error) {
    notifyAmbiguousRouteFailure(ctx.eventGateCtx(), input, error)
    throw error
  }

  return ctx.view(ctx.requireTicket(resultTicketId))
}
