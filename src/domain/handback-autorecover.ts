/** @author Pjh */
import { key, threadKey, type ChannelRef, type Engine, type Policy, type Ticket } from '../../vendor/deepseek/core/index.ts'
import type { ExtractedReportDraft } from '../adapters/agy-cli.ts'
import { isNoWorkspace, type AssignmentStatus, type ChannelContext, type HostWorkerAdapter, type TicketStatus, type TicketView, type WorkerHandle } from '../contracts.ts'
import type { EventRecord } from '../domain.ts'
import { getTicketChannelWorkspace } from '../nested-workspace.ts'
import type { Store, TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { reclaimCancelledTicketWorktree } from '../worktree-lifecycle.ts'
import type { AllocatedWorktree, WorkspaceManager } from '../workspace-manager.ts'

export interface HandbackAutoRecoverContext {
  readonly store: Store; readonly engine: Engine; readonly policy: Policy; readonly workspaces?: WorkspaceManager
  readonly now: () => string
  readonly onGenerationEnded?: (assignmentId: string, generation: number) => void
  requireTicket(idOrCoreId: string): TicketIndexRow
  coreTicket(row: TicketIndexRow): Ticket
  activeHandle(row: TicketIndexRow): WorkerHandleRow | undefined
  view(row: TicketIndexRow): TicketView
  captureReportDraftOnFailure(row: TicketIndexRow, handle: WorkerHandleRow): ExtractedReportDraft | null
  appendDraftHintToReason(ticketId: string, baseReason: string, draft: ExtractedReportDraft): string
  withdrawAttention(row: TicketIndexRow, status?: 'withdrawn' | 'expired'): void
  getEventRecord(id: string): EventRecord | undefined
  isEventRetracted(id: string): boolean
  deferEvent(event: EventRecord): void
  isSameOrSubpath(candidatePath: string, containerPath: string): boolean
  isRateLimited(row: TicketIndexRow): boolean
  hasPendingExternalInputs(ticketId: string): boolean
  endCoreAssignmentAndRetry(coreId: string, handle: WorkerHandleRow, status: AssignmentStatus, reason: string, retry?: boolean): void
  recordGenerationBoundary(row: TicketIndexRow, options?: { readonly clearMigration?: boolean; readonly stopReason?: string | null; readonly preserveHumanPriority?: boolean }): void
}

const TERMINAL_STATUSES = new Set<TicketStatus>(['cancelled', 'completed', 'failed'])
const eventRef = (id: string) => `event:${id}`
const bounded = (text: string, length = 360): string => (text.length > length ? `${text.slice(0, length)}…` : text)
function requiredText(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 不能为空`)
}
function buildChannelRef(channel: ChannelContext, workspaceDir: string): ChannelRef {
  return { source: `local:${channel.surface}`, thread: channel.clientSessionId, address: { surface: channel.surface, clientSessionId: channel.clientSessionId, workspace: workspaceDir } }
}

export function needsReconcile(
  ctx: HandbackAutoRecoverContext, id: string, reason: string, assignmentId: string, generation: number,
  opts?: { readonly confirmedQuiescent?: boolean },
): TicketView {
  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(id)
    const handle = ctx.store.getWorkerHandle(row.activeAssignmentId)
    if (TERMINAL_STATUSES.has(row.status) || row.status === 'paused') return ctx.view(row)
    if (!handle || handle.assignmentId !== assignmentId || handle.generation !== generation) return ctx.view(row)
    const draft = ctx.captureReportDraftOnFailure(row, handle)
    const finalReason = draft ? ctx.appendDraftHintToReason(row.id, reason, draft) : reason
    ctx.withdrawAttention(row)
    if (row.accessMode === 'write') {
      let treatAsDirty = true
      const canTrustClean = opts?.confirmedQuiescent === true
        || handle.status === 'stopped'
        || handle.status === 'completed'
        || handle.status === 'failed'
        || handle.status === 'interrupted'
      if (canTrustClean && ctx.workspaces && !isNoWorkspace(handle.workspaceDir)) {
        try {
          const tree = ctx.store.getDoc<AllocatedWorktree>('worktree', row.id)
          const status = ctx.workspaces.inspectWorktreeStatus(handle.workspaceDir)
          const headCommit = ctx.workspaces.currentCommit(handle.workspaceDir)
          const baseCommit = tree?.baseCommit ?? ctx.store.getDoc<string>('launch_base_commit', handle.launchAttemptId)
          if (!status.dirty && baseCommit && headCommit === baseCommit) {
            treatAsDirty = false
          }
        } catch {}
      }
      if (treatAsDirty) {
        ctx.store.markLeaseDirty(row.id, assignmentId, generation, true)
      } else {
        ctx.store.releaseLease(row.id, assignmentId)
      }
    }
    ctx.onGenerationEnded?.(assignmentId, generation)
    ctx.store.updateTicketIndex({
      ...row,
      status: 'needs_reconcile',
      waitReason: finalReason,
      updatedAt: ctx.now(),
    })
    const reconcileLabel = row.title ? `「${row.title}」` : `工单 ${row.id}`
    ctx.store.enqueueOutbox({
      id: key('reconcile-alert', row.id, assignmentId, String(generation)),
      channel: buildChannelRef({ surface: row.surface, clientSessionId: row.clientSessionId }, getTicketChannelWorkspace(ctx.store, row)),
      kind: 'notice',
      ticketId: row.id,
      text: `${reconcileLabel} 需人工核对 (${finalReason})`,
    }, true)
    return ctx.view(ctx.requireTicket(row.id))
  })
}

export function handbackTrigger(
  ctx: HandbackAutoRecoverContext,
  input: { readonly ticketId: string; readonly assignmentId: string; readonly generation: number; readonly triggerRef: string; readonly reason: string },
): {
  readonly queuedForEval: boolean; readonly triggerId: string; readonly eventRef: string | null
  readonly eventSource: EventRecord['source'] | null; readonly precheck: boolean
  readonly threadKey: string; readonly source: string; readonly workspace: string; readonly text: string
} {
  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(input.ticketId)
    const handle = ctx.activeHandle(row)
    if (!handle || handle.assignmentId !== input.assignmentId || handle.generation !== input.generation) throw new Error('仅当前活跃执行代次可退回误投递事件')
    requiredText(input.triggerRef, 'triggerRef')
    requiredText(input.reason, 'reason')
    const rawRef = input.triggerRef.trim()
    const matchedTrigger = rawRef.startsWith('event:')
      ? ctx.coreTicket(row).inputs.find(i => i.kind === 'trigger' && ctx.store.triggers.get(i.triggerId)?.meta.eventId === rawRef.slice(6))
      : undefined
    const resolvedId = rawRef.startsWith('trigger:') ? rawRef.slice(8)
      : rawRef.startsWith('event:') ? (matchedTrigger?.kind === 'trigger' ? matchedTrigger.triggerId : '') : rawRef
    if (!resolvedId) throw new Error(`未找到可退回的事件引用: ${rawRef}`)
    const trimmedReason = input.reason.trim()
    const queuedForEval = ctx.engine.handback(row.coreId, resolvedId, trimmedReason)
    const trigger = ctx.store.triggers.get(resolvedId)
    const rawEventId = typeof trigger?.meta.eventId === 'string' ? trigger.meta.eventId : ''
    const event = rawEventId ? ctx.getEventRecord(rawEventId) : undefined
    const tKey = trigger?.threads[0] ? threadKey(trigger.threads[0]) : row.threadKey
    const ws = event?.workspace ?? row.workspaceDir
    const text = event?.text ?? trigger?.text ?? ''
    if (queuedForEval && rawEventId && !ctx.isEventRetracted(rawEventId)) {
      ctx.store.deleteDoc('event_handled', rawEventId)
      if (!event?.precheckChannel) {
        const sessions = ctx.store.listRouterSessions()
          .filter(s => s.workspaceDir === ws)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        const activeRouter = sessions.find(s => s.status === 'active' && s.surface === row.surface && s.clientSessionId === row.clientSessionId)
          ?? sessions.find(s => s.status === 'active')
          ?? null
        const targetChannel = activeRouter
          ? buildChannelRef({ surface: activeRouter.surface, clientSessionId: activeRouter.clientSessionId }, ws)
          : buildChannelRef({ surface: row.surface, clientSessionId: row.clientSessionId }, row.workspaceDir)
        ctx.store.enqueueOutbox({
          id: key('handback-event', row.id, resolvedId),
          channel: targetChannel,
          kind: 'notice',
          text: `[事件退回待重评] ${eventRef(rawEventId)} (${tKey})（原任务「${row.title}」退回：${bounded(trimmedReason, 120)}）：${bounded(text, 120)}（可调用 sa_submit 关联 eventRef 或 sa_read 展开）`,
        }, true)
        if (!activeRouter && event) {
          ctx.deferEvent(event)
        }
      }
    }
    return {
      queuedForEval,
      triggerId: resolvedId,
      eventRef: rawEventId ? eventRef(rawEventId) : null,
      eventSource: event?.source ?? null,
      precheck: Boolean(event?.precheckChannel),
      threadKey: tKey,
      source: trigger?.source ?? 'local',
      workspace: ws,
      text,
    }
  })
}

export function maybeAutoReclaimCancelledWorktree(ctx: HandbackAutoRecoverContext, ticketId: string): void {
  const row = ctx.workspaces ? ctx.store.getTicketIndex(ticketId) : undefined
  if (ctx.workspaces && row) reclaimCancelledTicketWorktree({ store: ctx.store, manager: ctx.workspaces, row, hasActiveHandle: Boolean(ctx.activeHandle(row)), isSameOrSubpath: (a, b) => ctx.isSameOrSubpath(a, b), nowIso: ctx.now() })
}

function canSafelyAutoRecoverRow(ctx: HandbackAutoRecoverContext, row: TicketIndexRow, handle: WorkerHandleRow | undefined): boolean {
  if (
    row.status !== 'running'
    || TERMINAL_STATUSES.has(row.status)
    || row.role === 'watchdog'
    || row.accessMode !== 'live_read'
    || row.gitDeliveryMode !== 'local_only'
    || row.stopTarget !== null
    || !handle
    || handle.assignmentId !== row.activeAssignmentId
    || handle.generation !== row.activeGeneration
  ) {
    return false
  }
  if (ctx.store.getDoc<{ frozen?: boolean }>('takeover_migration', row.id)?.frozen === true) return false
  if (ctx.store.getDoc('parent_join', row.id)) return false
  if (ctx.store.getDoc('forge_requested', handle.assignmentId + ':' + handle.generation)) return false
  if (ctx.isRateLimited(row)) return false
  if (ctx.hasPendingExternalInputs(row.id) || ctx.store.getPendingAttentionForTicket(row.id)) return false
  const core = ctx.coreTicket(row)
  if (core.ended || !ctx.policy.revalidate(core.mandate) || core.mandate.scope !== row.accessMode) return false
  return true
}

export async function safeAutoRecoverOrphan(
  ctx: HandbackAutoRecoverContext,
  {
    ticketId, assignmentId, generation, reason, adapters = {}, beforeApplyInTx, afterApplyInTx,
  }: {
    readonly ticketId: string; readonly assignmentId: string; readonly generation: number; readonly reason: string
    readonly adapters?: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>
    readonly beforeApplyInTx?: () => boolean
    readonly afterApplyInTx?: (recoveredRow: TicketIndexRow) => void
  },
): Promise<{ readonly applied: boolean; readonly reason?: string; readonly ticket?: TicketView }> {
  const initial = ctx.store.getTicketIndex(ticketId)
  if (!initial || initial.activeAssignmentId !== assignmentId || initial.activeGeneration !== generation) {
    return { applied: false, reason: '安全恢复目标已变更或失效' }
  }
  const handle = ctx.store.getWorkerHandle(initial.activeAssignmentId)
  if (!canSafelyAutoRecoverRow(ctx, initial, handle) || !handle) {
    return { applied: false, reason: '工单当前状态或授权不满足安全自动恢复条件' }
  }
  const adapter = adapters[handle.adapter]
  if (!adapter) {
    return { applied: false, reason: '缺少执行端，无法确认原执行已静默' }
  }
  const q = await adapter.confirmQuiescence({
    adapter: handle.adapter,
    assignmentId: handle.assignmentId,
    generation: handle.generation,
    hostSessionId: handle.hostSessionId,
    hostTurnId: handle.hostTurnId,
    pgid: handle.pgid,
  })
  if (q.unknown || !q.quiescent) {
    return { applied: false, reason: q.reason ?? '原执行未确认静默，禁止自动恢复' }
  }
  return ctx.store.atomic(() => {
    const fresh = ctx.store.getTicketIndex(ticketId)
    if (
      !fresh
      || fresh.updatedAt !== initial.updatedAt
      || fresh.requirementsVersion !== initial.requirementsVersion
      || fresh.activeAssignmentId !== assignmentId
      || fresh.activeGeneration !== generation
    ) {
      return { applied: false, reason: '确认静默期间工单状态已变更' }
    }
    const currentHandle = ctx.store.getWorkerHandle(fresh.activeAssignmentId)
    if (!canSafelyAutoRecoverRow(ctx, fresh, currentHandle) || !currentHandle) {
      return { applied: false, reason: '确认静默期间恢复门禁已失效' }
    }
    if (beforeApplyInTx && !beforeApplyInTx()) {
      return { applied: false, reason: '安全自动恢复预算已在事务内耗尽或失效' }
    }
    ctx.endCoreAssignmentAndRetry(fresh.coreId, currentHandle, 'interrupted', 'Watchdog 安全自动恢复: ' + reason)
    ctx.onGenerationEnded?.(currentHandle.assignmentId, currentHandle.generation)
    ctx.store.releaseLease(fresh.id, currentHandle.assignmentId)
    ctx.recordGenerationBoundary(fresh, {
      clearMigration: false,
      preserveHumanPriority: true,
      stopReason: 'Watchdog 安全自动恢复: ' + reason,
    })
    ctx.store.updateTicketIndex({
      ...fresh,
      status: 'queued',
      activeAssignmentId: null,
      launchAttemptId: null,
      stopTarget: null,
      waitReason: 'Watchdog 安全自动恢复: ' + reason,
      updatedAt: ctx.now(),
    })
    const recoveredRow = ctx.requireTicket(fresh.id)
    afterApplyInTx?.(recoveredRow)
    return { applied: true, ticket: ctx.view(recoveredRow) }
  })
}
