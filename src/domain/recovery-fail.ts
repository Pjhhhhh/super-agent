/** @author Pjh */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { key } from '../../vendor/deepseek/core/index.ts'
import { extractLatestReportDraftFromTranscript, type ExtractedReportDraft } from '../adapters/agy-cli.ts'
import type { HostWorkerAdapter, TicketStatus, TicketView, WorkerHandle } from '../contracts.ts'
import type { ReportInput } from '../domain.ts'
import type { TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { commitResult, finishVerification, prepareVerification, type CompletionGateContext } from './completion-gate.ts'

export interface RecoveryFailContext extends CompletionGateContext {
  readonly agyBrainDirs?: readonly string[]
  activeHandle(row: TicketIndexRow): WorkerHandleRow | undefined
  isUpstreamDependencyDelivered(upstream: TicketIndexRow): boolean
  isIncompleteOrProgressOnlySummary(summary: string): string | null
}

const TERMINAL_STATUSES = new Set<TicketStatus>(['cancelled', 'completed', 'failed'])
const reportRef = (id: string) => `report:${id}`
const bounded = (text: string, length = 360): string => (text.length > length ? `${text.slice(0, length)}…` : text)
const evidenceList = (value: unknown): unknown[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value])

export function dependenciesCurrent(ctx: RecoveryFailContext, id: string): boolean {
  const row = ctx.requireTicket(id)
  const handle = ctx.store.getWorkerHandle(row.activeAssignmentId)
  return row.dependencies.every(dep => {
    const upstream = ctx.requireTicket(dep)
    return ctx.isUpstreamDependencyDelivered(upstream) &&
      handle?.dependencyReports[dep] === reportRef(upstream.latestReportId!)
  })
}

export function recoverCodexAnswer(ctx: RecoveryFailContext, id: string, report: ReportInput): TicketView {
  return recoverMissedAnswer(ctx, id, report)
}

export function recoverMissedAnswer(ctx: RecoveryFailContext, id: string, report: ReportInput): TicketView {
  const incompleteReason = ctx.isIncompleteOrProgressOnlySummary(report.summary)
  if (incompleteReason) {
    ctx.saveVerificationFinding(id, {
      passed: false,
      source: 'missed_recovery',
      satisfied: [],
      missing: [incompleteReason],
      at: ctx.now(),
    })
    return ctx.needsReconcile(id, incompleteReason, report.assignmentId, report.generation)
  }
  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(id)
    const handle = ctx.store.getWorkerHandle(row.activeAssignmentId)
    if (!handle || handle.accessMode !== 'live_read'
      || ctx.isMigrationFrozen(row.id)
      || row.accessMode !== 'live_read' || row.gitDeliveryMode !== 'local_only'
      || !['running', 'needs_reconcile'].includes(row.status) || row.stopTarget !== null
      || handle.status !== 'running' || ctx.store.getPendingAttentionForTicket(row.id)
      || handle.assignmentId !== report.assignmentId || row.activeGeneration !== report.generation
      || handle.generation !== report.generation || handle.hostSessionId !== report.threadId
      || (handle.hostTurnId && report.turnId && handle.hostTurnId !== report.turnId)
      || !report.accepted || !report.summary.trim()
      || handle.requirementsVersion !== report.requirementsVersion || row.requirementsVersion !== report.requirementsVersion
      || !dependenciesCurrent(ctx, id) || ctx.coreTicket(row).undelivered.length
      || ctx.coreTicket(row).inputs.some(i=>i.kind==='trigger' && i.deliveredTo===handle.assignmentId && !i.readAt)
      || (ctx.store.getDoc<number>('launch_version',handle.launchAttemptId) ?? 1) !== report.requirementsVersion
    ) throw new Error('无法确认只读执行结果归属')
    const childCheck = ctx.evaluateChildBlockers(row.id)
    if (childCheck.blockers.length > 0) {
      throw new Error(`子工单未完成，无法直接收尾: ${childCheck.blockers.map(b => b.id).join(', ')}`)
    }
    ctx.store.outbox.withdraw(key('reconcile-alert', row.id, handle.assignmentId, String(handle.generation)))
    ctx.saveVerificationFinding(row.id, {
      passed: true,
      source: 'missed_recovery',
      satisfied: ['只读漏报补收通过'],
      missing: [],
      at: ctx.now(),
    })
    const reportId = key('recovered-final', handle.assignmentId, report.turnId ?? String(handle.generation))
    return commitResult(ctx, row, handle, report, reportId, report.summary, evidenceList(report.evidence))
  })
}

export async function verifyMissedResult(
  ctx: RecoveryFailContext, id: string, report: ReportInput,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
): Promise<TicketView> {
  const evList = evidenceList(report.evidence)
  const incompleteEv = evList.find(item => {
    if (typeof item !== 'object' || item === null) return false
    const rec = item as Record<string, unknown>
    if (rec.incomplete === true) return true
    if (typeof rec.stopReason === 'string' && rec.stopReason && rec.stopReason !== 'end_turn') return true
    return false
  }) as Record<string, unknown> | undefined
  if (report.accepted === false || incompleteEv) {
    let reason = '漏报候选未获接受或结果不完整，需人工核对'
    if (typeof incompleteEv?.stopReason === 'string' && incompleteEv.stopReason.trim()) {
      reason = `执行未正常结束 (${incompleteEv.stopReason.trim()})，残留内容不可直接判为完成`
    } else if (typeof incompleteEv?.phase === 'string' && incompleteEv.phase.trim()) {
      reason = `仅捕获到半截输出 (${incompleteEv.phase.trim()})，缺少完整最终回答`
    }
    ctx.saveVerificationFinding(id, {
      passed: false,
      source: 'missed_recovery',
      satisfied: [],
      missing: [reason],
      at: ctx.now(),
    })
    return ctx.needsReconcile(id, reason, report.assignmentId, report.generation)
  }
  const incompleteReason = ctx.isIncompleteOrProgressOnlySummary(report.summary)
  if (incompleteReason) {
    ctx.saveVerificationFinding(id, {
      passed: false,
      source: 'missed_recovery',
      satisfied: [],
      missing: [incompleteReason],
      at: ctx.now(),
    })
    return ctx.needsReconcile(id, incompleteReason, report.assignmentId, report.generation)
  }
  const prepared = ctx.store.atomic(() => {
    const row = ctx.requireTicket(id)
    const handle = ctx.store.getWorkerHandle(row.activeAssignmentId)
    if (!handle
      || ctx.isMigrationFrozen(row.id)
      || !['running', 'needs_reconcile'].includes(row.status)
      || row.stopTarget !== null
      || handle.status !== 'running'
      || ctx.hasPendingWorkerAttention(row.id)
      || handle.assignmentId !== report.assignmentId
      || row.activeGeneration !== report.generation
      || handle.generation !== report.generation
      || (report.threadId !== undefined && handle.hostSessionId !== report.threadId)
      || (handle.hostTurnId && report.turnId && handle.hostTurnId !== report.turnId)
      || handle.requirementsVersion !== report.requirementsVersion
      || row.requirementsVersion !== report.requirementsVersion
      || !dependenciesCurrent(ctx, id)
      || ctx.coreTicket(row).undelivered.length > 0
      || ctx.coreTicket(row).inputs.some(i => i.kind === 'trigger' && i.deliveredTo === handle.assignmentId && !i.readAt)
      || (ctx.store.getDoc<number>('launch_version', handle.launchAttemptId) ?? 1) !== report.requirementsVersion
    ) {
      return { proceed: false as const, row, view: ctx.view(row) }
    }
    if (row.status === 'needs_reconcile') {
      ctx.store.outbox.withdraw(key('reconcile-alert', row.id, handle.assignmentId, String(handle.generation)))
      ctx.store.updateTicketIndex({ ...row, status: 'running', waitReason: null, updatedAt: ctx.now() })
    }
    ctx.store.saveDoc('report_source', handle.assignmentId, 'missed_recovery')
    return prepareVerification(ctx, row.id, report, { preflightIsolatedWrite: true })
  })
  if (!prepared.proceed || !prepared.handle) return prepared.view
  return finishVerification(ctx, prepared, report, adapters)
}

export async function resumeVerification(
  ctx: RecoveryFailContext, id: string,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
) {
  const row = ctx.requireTicket(id)
  const handle = ctx.store.getWorkerHandle(row.activeAssignmentId)
  if (row.status !== 'verifying' || !handle || row.activeGeneration !== handle.generation) return
  const report = ctx.store.getDoc<ReportInput>('candidate_report', handle.assignmentId)
  if (!report || report.generation !== handle.generation || report.requirementsVersion !== row.requirementsVersion) return
  return finishVerification(ctx, { proceed: true, row, handle, view: ctx.view(row) }, report, adapters)
}

export async function verifyAndComplete(
  ctx: RecoveryFailContext, id: string, report: ReportInput,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
): Promise<TicketView> {
  const prepared = prepareVerification(ctx, id, report)
  if (!prepared.proceed || !prepared.handle) return prepared.view
  return finishVerification(ctx, prepared, report, adapters)
}

export async function complete(
  ctx: RecoveryFailContext, id: string, report: ReportInput, adapter?: HostWorkerAdapter,
): Promise<TicketView> {
  const adapters = adapter ? { [adapter.adapter]: adapter } : {}
  return verifyAndComplete(ctx, id, report, adapters)
}

export function captureReportDraftOnFailure(ctx: RecoveryFailContext, row: TicketIndexRow, handle: WorkerHandleRow): ExtractedReportDraft | null {
  if (row.latestReportId) return null
  const existing = ctx.store.getDoc<{ summary?: string; accepted?: boolean; deniedReason?: string | null; assignmentId?: string; generation?: number }>('report_draft', row.id)
  if (existing?.summary && existing.assignmentId === handle.assignmentId && existing.generation === handle.generation) {
    return { accepted: existing.accepted !== false, summary: existing.summary, ...(existing.deniedReason ? { deniedReason: existing.deniedReason } : {}) }
  }
  if (handle.adapter !== 'agy-cli') return null
  const brainDirs = ctx.agyBrainDirs && ctx.agyBrainDirs.length > 0
    ? ctx.agyBrainDirs
    : [
        join(homedir(), '.gemini', 'antigravity-cli', 'brain'),
        join(homedir(), '.gemini', 'antigravity', 'brain'),
      ]
  const draft = extractLatestReportDraftFromTranscript(brainDirs, handle.hostSessionId)
  if (!draft) return null
  ctx.store.saveDoc('report_draft', row.id, {
    ...draft,
    assignmentId: handle.assignmentId,
    generation: handle.generation,
    hostSessionId: handle.hostSessionId,
    savedAt: ctx.now(),
  })
  return draft
}

export function appendDraftHintToReason(ticketId: string, baseReason: string, draft: ExtractedReportDraft): string {
  const refHint = `report-draft:${ticketId}`
  if (baseReason.includes(refHint)) return baseReason
  const parts: string[] = []
  if (draft.deniedReason && !baseReason.includes('报告草稿提交曾被拒')) {
    parts.push(`报告草稿提交曾被拒(${bounded(draft.deniedReason, 180)})`)
  }
  parts.push(baseReason)
  parts.push(`已保留未验收报告草稿，可通过 sa_read ${refHint} 分页查看全文`)
  return parts.join('；')
}

export function fail(
  ctx: RecoveryFailContext, id: string, reason: string, assignmentId: string, generation: number,
  opts?: { readonly confirmedQuiescent?: boolean },
): TicketView {
  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(id)
    const handle = ctx.activeHandle(row)
    if (TERMINAL_STATUSES.has(row.status) || row.status === 'paused') return ctx.view(row)
    if (!handle || handle.assignmentId !== assignmentId || handle.generation !== generation) return ctx.view(row)
    if (row.stopTarget || row.status === 'needs_reconcile' || ctx.isMigrationFrozen(row.id)) return ctx.view(row)
    if (row.accessMode !== 'live_read') return ctx.needsReconcile(row.id, reason, assignmentId, generation, opts)
    const draft = captureReportDraftOnFailure(ctx, row, handle)
    const finalReason = draft ? appendDraftHintToReason(row.id, reason, draft) : reason
    ctx.endCoreAssignmentAndRetry(row.coreId, handle, 'failed', finalReason, false)
    ctx.finishAssessment(row, '')
    ctx.store.releaseLease(row.id, assignmentId)
    ctx.onGenerationEnded?.(assignmentId, generation)
    const core = ctx.coreTicket(row)
    if (core.channels[0]) {
      const label = row.title ? `「${row.title}」` : `工单 ${row.id}`
      ctx.store.enqueueOutbox({
        id: key('failed-alert', row.id, assignmentId, String(generation)),
        channel: core.channels[0],
        kind: 'notice',
        ticketId: row.id,
        text: `${label} 执行失败: ${finalReason}`,
      }, true)
    }
    ctx.store.updateTicketIndex({
      ...row,
      status: 'failed',
      waitReason: finalReason,
      updatedAt: ctx.now(),
    })
    return ctx.view(ctx.requireTicket(row.id))
  })
}
