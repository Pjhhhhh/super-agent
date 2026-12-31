/** @author Pjh */
import { key, type Engine, type Ticket } from '../../vendor/deepseek/core/index.ts'
import type { ExtractedReportDraft } from '../adapters/agy-cli.ts'
import { aggregateTokenUsage, isNoWorkspace, type AssignmentStatus, type ChildBlockerView, type HostRoutingSettings, type HostWorkerAdapter, type LandingGateCheck, type LandingGateContext, type LandingGateResult, type ModelProofStatus, type QuiescenceState, type ReasoningEffort, type TicketView, type VerificationFinding, type WorkerHandle } from '../contracts.ts'
import { buildLocalDeliveryRecord, formatLocalDeliveryNote, type LocalDeliveryRecord } from '../delivery-truth.ts'
import type { PreparedVerification, ReportInput, ReportRecord } from '../domain.ts'
import { isFeatureEnabled } from '../features.ts'
import { formatCompactReceiptFooter } from '../model-evidence.ts'
import { formatGateFailureAlertText, rewriteReportWorktreeLinks } from '../receipt-format.ts'
import { evaluateCompletionModelProof, type AssignmentModelRecord } from '../model-proof.ts'
import type { Store, TicketIndexRow, WorkerHandleRow } from '../store.ts'
import { getTicketMeta } from '../subtasks.ts'
import { isCanarySessionOrWorkspace, reclaimMergedTicketWorktree } from '../worktree-lifecycle.ts'
import type { AllocatedWorktree, WorkspaceManager } from '../workspace-manager.ts'
import type { StoredInputDelivery } from './startup-reconcile.ts'

export interface CompletionGateContext {
  readonly store: Store; readonly engine: Engine; readonly settings: HostRoutingSettings
  readonly workspaces?: WorkspaceManager; readonly landingGate: LandingGateCheck; readonly maxGateRetries: number
  readonly verifyingInFlight: Set<string>; readonly now: () => string
  readonly onGenerationEnded?: (assignmentId: string, generation: number) => void
  requireTicket(idOrCoreId: string): TicketIndexRow
  coreTicket(row: TicketIndexRow): Ticket
  view(row: TicketIndexRow): TicketView
  isMigrationFrozen(ticketId: string): boolean
  hasPendingWorkerAttention(ticketId: string): boolean
  getReport(id: string): ReportRecord | undefined
  saveReport(report: ReportRecord, evidence: readonly unknown[]): boolean
  saveTurnRecord(assignmentId: string, turnId: string, version: number): void
  saveVerificationFinding(ticketId: string, finding: VerificationFinding): void
  needsReconcile(id: string, reason: string, assignmentId: string, generation: number, opts?: { readonly confirmedQuiescent?: boolean }): TicketView
  dependenciesCurrent(id: string): boolean
  captureReportDraftOnFailure(row: TicketIndexRow, handle: WorkerHandleRow): ExtractedReportDraft | null
  appendDraftHintToReason(ticketId: string, baseReason: string, draft: ExtractedReportDraft): string
  fail(id: string, reason: string, assignmentId: string, generation: number, opts?: { readonly confirmedQuiescent?: boolean }): TicketView
  evaluateChildBlockers(parentId: string): { readonly blockers: ChildBlockerView[]; readonly activeBlockers: ChildBlockerView[]; readonly terminalBlockers: ChildBlockerView[] }
  parkForActiveChildren(fresh: TicketIndexRow, handle: WorkerHandleRow, reportSource: VerificationFinding['source'], activeBlockers: readonly ChildBlockerView[]): void
  endCoreAssignmentAndRetry(coreId: string, handle: WorkerHandleRow, status: AssignmentStatus, reason: string, retry?: boolean): void
  finishAssessment(row: TicketIndexRow, summary: string): boolean
  recordGenerationBoundary(row: TicketIndexRow, options?: { readonly clearMigration?: boolean; readonly stopReason?: string | null; readonly preserveHumanPriority?: boolean }): void
  isSameOrSubpath(candidatePath: string, containerPath: string): boolean
  getStoredInputDeliveries(ticketId: string): StoredInputDelivery[]
  saveStoredInputDeliveries(ticketId: string, records: readonly StoredInputDelivery[]): void
}

const bounded = (text: string, length = 360): string => (text.length > length ? `${text.slice(0, length)}…` : text)
const evidenceList = (value: unknown): unknown[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value])
function requiredText(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 不能为空`)
}

function beginVerification(
  ctx: CompletionGateContext, id: string, report: ReportInput, options?: { readonly preflightIsolatedWrite?: boolean },
): { proceed: boolean; handle?: WorkerHandleRow; row: TicketIndexRow } {
  requiredText(report.assignmentId, '执行记录')
  if (!Number.isSafeInteger(report.generation) || report.generation < 1) throw new Error('执行代次无效')
  if (!Number.isSafeInteger(report.requirementsVersion) || report.requirementsVersion < 1) throw new Error('回报的要求版本无效')
  requiredText(report.summary, '回报摘要')

  return ctx.store.atomic(() => {
    const row = ctx.requireTicket(id)
    const handle = ctx.store.getWorkerHandle(report.assignmentId)
    if (!handle || handle.ticketId !== row.id) throw new Error(`回报的执行记录不属于工单 ${row.id}`)
    const evidence = evidenceList(report.evidence)
    const turnConsistent = !handle.hostTurnId || !report.turnId || report.turnId === handle.hostTurnId
    const valid = row.status === 'running' && handle.status === 'running'
      && !ctx.isMigrationFrozen(row.id)
      && !ctx.hasPendingWorkerAttention(row.id)
      && (report.threadId === undefined || report.threadId === handle.hostSessionId)
      && row.stopTarget === null
      && row.activeAssignmentId === handle.assignmentId
      && report.generation === handle.generation
      && report.generation === row.activeGeneration
      && report.requirementsVersion === handle.requirementsVersion
      && report.requirementsVersion === row.requirementsVersion
      && turnConsistent
      && ctx.coreTicket(row).undelivered.length === 0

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
    const previous = ctx.getReport(reportId)
    if (previous && !(previous.state === 'stale' && valid)) return { proceed: false, row }
    const storedId = previous ? key('reconciled-report', reportId) : reportId

    if (!valid) {
      ctx.saveReport({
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
        at: ctx.now(),
      }, evidence)
      return { proceed: false, row: ctx.requireTicket(row.id) }
    }

    if (options?.preflightIsolatedWrite === true && report.accepted === true && row.accessMode === 'write' && ctx.workspaces) {
      const worktreeDoc = ctx.store.getDoc<AllocatedWorktree>('worktree', row.id)
      if (worktreeDoc) {
        const prepared = ctx.workspaces.prepareIsolatedWriteReport({
          tree: worktreeDoc,
          title: row.title,
          adapter: handle.adapter,
          reportSource: 'report',
        })
        if (!prepared.ok) throw new Error(prepared.error)
      }
    }

    const processed = ctx.coreTicket(row).inputs.flatMap(i =>
      i.kind === 'trigger' && i.deliveredTo === handle.assignmentId && !i.readAt ? [i.id] : [])
    if (processed.length) ctx.engine.inputsRead(row.coreId, processed)
    let updatedHandle = handle
    if (report.turnId && !handle.hostTurnId) {
      ctx.saveTurnRecord(handle.assignmentId, report.turnId, report.requirementsVersion)
      updatedHandle = { ...handle, hostTurnId: report.turnId }
      ctx.store.saveWorkerHandle(updatedHandle)
    }

    ctx.store.saveDoc('candidate_report', handle.assignmentId, report)
    ctx.store.updateTicketIndex({
      ...row,
      status: 'verifying',
      waitReason: '正在确认进程静默与交付验收门禁',
      updatedAt: ctx.now(),
    })
    return { proceed: true, handle: updatedHandle, row: ctx.requireTicket(row.id) }
  })
}

export function prepareVerification(
  ctx: CompletionGateContext, id: string, report: ReportInput, options?: { readonly preflightIsolatedWrite?: boolean },
): PreparedVerification {
  const start = beginVerification(ctx, id, report, options)
  return { ...start, view: ctx.view(start.row) }
}

export async function finishVerification(
  ctx: CompletionGateContext, prepared: PreparedVerification, report: ReportInput,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
): Promise<TicketView> {
  if (!prepared.proceed || !prepared.handle) return prepared.view
  const handle = prepared.handle
  const flightKey = `${prepared.row.id}:${handle.assignmentId}:${handle.generation}`
  if (ctx.verifyingInFlight.has(flightKey)) {
    return ctx.view(ctx.requireTicket(prepared.row.id))
  }
  ctx.verifyingInFlight.add(flightKey)
  try {
  const adapter = adapters[handle.adapter]

  const quiescence: QuiescenceState = adapter
    ? await adapter.confirmQuiescence({
      adapter: handle.adapter,
      assignmentId: handle.assignmentId,
      generation: handle.generation,
      hostSessionId: handle.hostSessionId,
      hostTurnId: handle.hostTurnId,
      pgid: handle.pgid,
    }, { forVerification: true })
    : { quiescent: false, unknown:true, reason:'执行端缺失，无法确认静默' }

  const stillVerifying = ctx.requireTicket(prepared.row.id)
  if (stillVerifying.status !== 'verifying' || stillVerifying.activeAssignmentId !== handle.assignmentId ||
      stillVerifying.activeGeneration !== handle.generation || stillVerifying.stopTarget
      || ctx.isMigrationFrozen(stillVerifying.id)) return ctx.view(stillVerifying)
  if (quiescence.unknown) return ctx.needsReconcile(prepared.row.id, quiescence.reason ?? '无法确认静默', handle.assignmentId, handle.generation)
  if (!quiescence.quiescent) {
    if ((adapter?.capabilities?.canStopHard === false && quiescence.reason?.includes('仍在运行'))
      || quiescence.reason === 'Codex 执行轮仍处于运行态') {
      return ctx.view(ctx.requireTicket(prepared.row.id))
    }
    const pidText = quiescence.remainingPids?.length ? ` [${quiescence.remainingPids.join(',')}]` : ''
    return ctx.needsReconcile(
      prepared.row.id,
      `静默确权未通过: ${quiescence.reason ?? '仍有活跃子进程'}${pidText}`,
      handle.assignmentId,
      handle.generation,
    )
  }

  if (!ctx.dependenciesCurrent(stillVerifying.id)) {
    return ctx.needsReconcile(stillVerifying.id, '上游报告已失效，需重新验收', handle.assignmentId, handle.generation)
  }
  if (report.accepted && stillVerifying.accessMode === 'live_read' && ctx.workspaces && !isNoWorkspace(handle.workspaceDir)) {
    const baseline = ctx.store.getDoc<{ dirtyPaths?: string[]; headCommit?: string | null }>('readonly_baseline', `${handle.assignmentId}:${handle.generation}`)
    const wsInfo = ctx.workspaces.inspectWorkspace(handle.workspaceDir)
    if (baseline && wsInfo.isGitRepo) {
      const otherWriterOnMain = ctx.store.listLeases(handle.workspaceDir).some(l => l.ticketId !== stillVerifying.id && l.mode === 'write')
      if (!otherWriterOnMain) {
        const currentStatus = ctx.workspaces.inspectWorktreeStatus(handle.workspaceDir)
        const currentHead = ctx.workspaces.currentCommit(handle.workspaceDir) ?? null
        const baselineSet = new Set(baseline.dirtyPaths ?? [])
        const newlyDirty = currentStatus.files.filter(file => !baselineSet.has(file))
        const headChanged = Boolean(baseline.headCommit && currentHead && baseline.headCommit !== currentHead)
        if (newlyDirty.length > 0 || headChanged) {
          const detailParts: string[] = []
          if (newlyDirty.length > 0) detailParts.push(`新增改动文件: ${newlyDirty.slice(0, 8).join(', ')}`)
          if (headChanged) detailParts.push(`HEAD 变化: ${baseline.headCommit?.slice(0, 7)} -> ${currentHead?.slice(0, 7)}`)
          const reason = `只读工单期间检测到主目录变更 (${detailParts.join('；')})`
          ctx.saveVerificationFinding(stillVerifying.id, {
            passed: false,
            source: 'report',
            satisfied: [],
            missing: [reason],
            at: ctx.now(),
          })
          return ctx.needsReconcile(stillVerifying.id, reason, handle.assignmentId, handle.generation)
        }
      }
    }
  }
  if (report.accepted) {
    const modelKey = `${handle.assignmentId}:${handle.generation}`
    const modelMeta = ctx.store.getDoc<AssignmentModelRecord>('assignment_model', modelKey)
    const ticketMeta = getTicketMeta(ctx.store, stillVerifying.id)
    const isLocked = modelMeta?.modelLocked === true || ticketMeta.modelLocked === true
    const effectiveReqModel = modelMeta?.specifiedModel ?? ticketMeta.specifiedModel ?? modelMeta?.requestedModel ?? modelMeta?.selectedModel ?? null
    const explicitReqEffort = modelMeta?.specifiedReasoningEffort ?? ticketMeta.specifiedReasoningEffort ?? null
    const effectiveReqEffort = explicitReqEffort ?? (effectiveReqModel ? (modelMeta?.requestedReasoningEffort ?? null) : null)
    const runtimeCheck = (effectiveReqModel || explicitReqEffort) && typeof adapter?.verifyRuntimeModelEvidence === 'function'
      ? adapter.verifyRuntimeModelEvidence({
          adapter: handle.adapter,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          hostSessionId: handle.hostSessionId,
          requestedModel: effectiveReqModel,
          resolvedModelId: modelMeta?.resolvedModelId ?? null,
          confirmedModel: modelMeta?.confirmedModel ?? null,
          hostModelName: modelMeta?.hostModelName ?? null,
          modelConfirmed: modelMeta?.modelConfirmed,
          modelMismatch: modelMeta?.modelMismatch,
          modelEvidenceSource: modelMeta?.modelEvidenceSource ?? null,
          modelEvidenceAt: modelMeta?.modelEvidenceAt ?? null,
          requestedReasoningEffort: effectiveReqEffort,
          confirmedReasoningEffort: modelMeta?.confirmedReasoningEffort ?? null,
          reasoningConfirmed: modelMeta?.reasoningConfirmed,
          reasoningMismatch: modelMeta?.reasoningMismatch,
          orchestratorConfig: modelMeta?.orchestratorConfig ?? null,
          startedAt: handle.startedAt,
        })
      : null
    const proof = evaluateCompletionModelProof({
      adapterName: handle.adapter,
      modelMeta,
      specifiedModel: ticketMeta.specifiedModel ?? null,
      specifiedReasoningEffort: ticketMeta.specifiedReasoningEffort ?? null,
      modelLocked: isLocked,
      runtimeCheck,
    })
    if (runtimeCheck && proof.nextModelMeta) {
      ctx.store.saveDoc('assignment_model', modelKey, proof.nextModelMeta)
    }
    if (!proof.ok && isFeatureEnabled(ctx.settings, 'modelProofGate')) {
      const baseFailureReason = proof.failReason ?? 'model_unconfirmed: 缺少本次执行的实际推理证据'
      const isPureReadOnly = stillVerifying.accessMode === 'live_read' && stillVerifying.gitDeliveryMode === 'local_only'
      const isUnconfirmedOnly = proof.nextModelMeta?.modelMismatch !== true
        && proof.nextModelMeta?.reasoningMismatch !== true
        && !proof.failReason?.includes('mismatch')
        && !proof.failReason?.includes('不一致')
        && !proof.failReason?.includes('不符')
      if (isPureReadOnly && isUnconfirmedOnly) {
        const existingMeta = ctx.store.getDoc<AssignmentModelRecord>('assignment_model', modelKey) ?? {}
        ctx.store.saveDoc('assignment_model', modelKey, {
          ...existingMeta,
          modelProof: 'unconfirmed' as const,
          modelUnconfirmed: true,
          runtimeModelConfirmed: false,
          modelProofReason: baseFailureReason,
        })
      } else {
        if (report.summary.trim() && !stillVerifying.latestReportId) {
          ctx.store.saveDoc('report_draft', stillVerifying.id, { accepted: report.accepted, summary: report.summary, deniedReason: baseFailureReason, evidence: report.evidence, assignmentId: handle.assignmentId, generation: handle.generation, hostSessionId: handle.hostSessionId, savedAt: ctx.now() })
        }
        const draft = ctx.captureReportDraftOnFailure(stillVerifying, handle)
        const failureReason = draft ? ctx.appendDraftHintToReason(stillVerifying.id, baseFailureReason, draft) : baseFailureReason
        return ctx.fail(stillVerifying.id, failureReason, handle.assignmentId, handle.generation, { confirmedQuiescent: true })
      }
    }
  }
  const reportSource = ctx.store.getDoc<'report' | 'missed_recovery' | 'resume_verification'>('report_source', handle.assignmentId) ?? 'report'
  const childCheck = ctx.evaluateChildBlockers(stillVerifying.id)
  if (childCheck.activeBlockers.length > 0) {
    ctx.store.atomic(() => {
      const fresh = ctx.requireTicket(stillVerifying.id)
      if (fresh.status !== 'verifying' || fresh.activeAssignmentId !== handle.assignmentId || fresh.activeGeneration !== handle.generation) return
      ctx.parkForActiveChildren(fresh, handle, reportSource, childCheck.activeBlockers)
    })
    return ctx.view(ctx.requireTicket(stillVerifying.id))
  }
  if (childCheck.terminalBlockers.length > 0 && (ctx.coreTicket(stillVerifying).follows?.length ?? 0) === 0) {
    const ids = childCheck.terminalBlockers.map(c => `${c.id}(${c.reason})`).join('、')
    ctx.saveVerificationFinding(stillVerifying.id, {
      passed: false,
      source: reportSource,
      satisfied: [],
      missing: childCheck.terminalBlockers.map(b => `${b.id}: ${b.reason}`),
      at: ctx.now(),
    })
    return ctx.needsReconcile(
      stillVerifying.id,
      `子工单未成功完成，阻止父工单自动结单: ${ids}`,
      handle.assignmentId,
      handle.generation,
    )
  }
  const evidence = evidenceList(report.evidence)
  const allocatedTree = ctx.store.getDoc<AllocatedWorktree>('worktree', stillVerifying.id)
  const gateCtx: LandingGateContext = {
    ticketId: stillVerifying.id,
    requirementsVersion: report.requirementsVersion,
    assignmentId: handle.assignmentId,
    generation: handle.generation,
    accessMode: handle.accessMode,
    gitDeliveryMode: stillVerifying.gitDeliveryMode,
    repoCommonDir: allocatedTree?.repoCommonDir ?? stillVerifying.repoCommonDir,
    workspaceDir: handle.workspaceDir,
    ...(allocatedTree?.baseCommit ? { baseCommit: allocatedTree.baseCommit } : {}),
    summary: report.summary,
    evidence,
  }
  let gate: LandingGateResult
  if (!report.accepted) {
    gate = { passed: false, summary: '执行方自行报告结果待回修', evidence: [] }
  } else if (allocatedTree && handle.accessMode === 'write' && handle.adapter === 'codex-app-server' && ctx.workspaces) {
    const prepared = ctx.workspaces.prepareIsolatedWriteReport({
      tree: allocatedTree,
      title: stillVerifying.title,
      adapter: handle.adapter,
      reportSource,
    })
    gate = prepared.ok
      ? await ctx.landingGate(gateCtx)
      : { passed: false, summary: prepared.error, evidence: [] }
  } else {
    gate = await ctx.landingGate(gateCtx)
  }

  return ctx.store.atomic(() => {
    const fresh = ctx.requireTicket(stillVerifying.id)
    const currentHandle = ctx.store.getWorkerHandle(handle.assignmentId)
    if (
      fresh.status !== 'verifying'
      || fresh.activeAssignmentId !== handle.assignmentId
      || fresh.activeGeneration !== handle.generation
      || fresh.requirementsVersion !== report.requirementsVersion
      || fresh.stopTarget !== null
      || ctx.isMigrationFrozen(fresh.id)
      || !currentHandle
    ) {
      return ctx.view(fresh)
    }

    const at = ctx.now()
    if (!ctx.dependenciesCurrent(fresh.id)) {
      return ctx.needsReconcile(fresh.id, '验收期间上游报告已失效', handle.assignmentId, handle.generation)
    }
    const recheckChildren = ctx.evaluateChildBlockers(fresh.id)
    if (recheckChildren.activeBlockers.length > 0) {
      ctx.parkForActiveChildren(fresh, currentHandle, reportSource, recheckChildren.activeBlockers)
      return ctx.view(ctx.requireTicket(fresh.id))
    }
    if (recheckChildren.terminalBlockers.length > 0 && (ctx.coreTicket(fresh).follows?.length ?? 0) === 0) {
      const ids = recheckChildren.terminalBlockers.map(c => `${c.id}(${c.reason})`).join('、')
      ctx.saveVerificationFinding(fresh.id, {
        passed: false,
        source: reportSource,
        satisfied: [],
        missing: recheckChildren.terminalBlockers.map(b => `${b.id}: ${b.reason}`),
        at,
      })
      return ctx.needsReconcile(
        fresh.id,
        `子工单未成功完成，阻止父工单自动结单: ${ids}`,
        currentHandle.assignmentId,
        currentHandle.generation,
      )
    }
    const mergedEvidence = [...evidence, ...(gate.evidence ?? [])]
    const tree = ctx.store.getDoc<AllocatedWorktree>('worktree', fresh.id)
    let localDeliveryLine = ''
    let fastForwardedLocal = false
    let landedRebasedCommit: string | undefined
    if (tree && ctx.workspaces && fresh.gitDeliveryMode === 'local_only' && fresh.accessMode === 'write' && report.accepted && gate.passed) {
      const hasOtherMainLease = ctx.store.listLeases().some(l => l.ticketId !== fresh.id && l.workspaceDir === fresh.workspaceDir)
      if (!hasOtherMainLease) {
        const ff = ctx.workspaces.tryFastForwardLocalOnly(fresh.workspaceDir, tree)
        fastForwardedLocal = ff.merged
        if (ff.merged && ff.rebased && ff.commit) landedRebasedCommit = ff.commit
        localDeliveryLine = ff.merged ? ff.reason : `${ff.reason}${ff.hintCommand ? `（可手动执行：\`${ff.hintCommand}\`）` : ''}`
      } else {
        const wtCommit = ctx.workspaces.currentCommit(tree.worktreePath)
        localDeliveryLine = `主工作区当前被其他工单占用，已保留分支 \`${tree.branchName}\`${wtCommit ? ` (\`${wtCommit.slice(0, 12)}\`)` : ''}（可手动执行：\`git merge ${tree.branchName}\`）`
      }
      const wtCommit = ctx.workspaces.currentCommit(tree.worktreePath)
      ctx.store.saveDoc('local_delivery', fresh.id, buildLocalDeliveryRecord({ fastForwardedLocal, branchName: tree.branchName, baseCommit: tree.baseCommit, wtCommit, landedRebasedCommit, at }))
    }
    const gateLine = gate.passed && gate.summary === '工作区一致性与验收检查通过' ? '' : (gate.summary ?? '')
    const deliveryNote = formatLocalDeliveryNote(
      localDeliveryLine,
      tree && !fastForwardedLocal ? ctx.store.getDoc<LocalDeliveryRecord>('local_delivery', fresh.id) : null,
      tree?.branchName ?? '',
    )
    const cleanReportSummary = rewriteReportWorktreeLinks(report.summary, fresh.workspaceDir)
    const finalSummary = [cleanReportSummary, gateLine, deliveryNote].filter(Boolean).join('\n\n')
    const reportId = key('report', currentHandle.assignmentId, String(currentHandle.generation), report.threadId ?? currentHandle.hostSessionId, report.turnId ?? currentHandle.hostTurnId ?? '', String(report.requirementsVersion), finalSummary, String(gate.passed))

    if (!gate.passed) {
      const missing = gate.missing?.length ? gate.missing : [gate.summary ?? '验收门禁未通过']
      ctx.saveVerificationFinding(fresh.id, { passed: false, source: reportSource, satisfied: gate.satisfied ?? [], missing, at })
      if (gate.needsReconcile === true) return ctx.needsReconcile(fresh.id, finalSummary, currentHandle.assignmentId, currentHandle.generation)
      const canAutoRetry = report.accepted && fresh.gateRetries < ctx.maxGateRetries
      if (!canAutoRetry && fresh.accessMode === 'write' && ctx.workspaces?.inspectWorkspace(currentHandle.workspaceDir).isGitRepo && ctx.workspaces.inspectWorktreeStatus(currentHandle.workspaceDir).dirty) {
        return ctx.needsReconcile(fresh.id, `验收门禁未通过: ${finalSummary}`, currentHandle.assignmentId, currentHandle.generation)
      }
      ctx.saveReport({ id: reportId, ticketId: fresh.id, assignmentId: currentHandle.assignmentId, generation: currentHandle.generation, threadId: report.threadId ?? currentHandle.hostSessionId, turnId: report.turnId ?? currentHandle.hostTurnId, requirementsVersion: report.requirementsVersion, summary: finalSummary, accepted: false, state: 'rejected', at }, mergedEvidence)
      ctx.endCoreAssignmentAndRetry(fresh.coreId, currentHandle, 'failed', finalSummary, canAutoRetry)
      ctx.onGenerationEnded?.(currentHandle.assignmentId, currentHandle.generation)
      if (!canAutoRetry) ctx.finishAssessment(fresh, '')
      if (fresh.accessMode === 'write' && canAutoRetry) ctx.store.markLeaseDirty(fresh.id, currentHandle.assignmentId, currentHandle.generation, true)
      else ctx.store.releaseLease(fresh.id, currentHandle.assignmentId)
      if (canAutoRetry) {
        ctx.recordGenerationBoundary(fresh, {
          clearMigration: false,
          preserveHumanPriority: true,
          stopReason: `验收门禁未通过: ${finalSummary}`,
        })
      }
      const core = ctx.coreTicket(fresh)
      if (!canAutoRetry && core.channels[0]) {
        ctx.store.enqueueOutbox({ id: key('gate-failed-alert', fresh.id, currentHandle.assignmentId, String(currentHandle.generation)), channel: core.channels[0], kind: 'notice', ticketId: fresh.id, text: formatGateFailureAlertText({ title: fresh.title, ticketId: fresh.id, missing, reportSummary: report.summary }) }, true)
      }
      ctx.store.updateTicketIndex({
        ...fresh,
        status: canAutoRetry ? 'queued' : 'failed',
        gateRetries: fresh.gateRetries + 1,
        waitReason: canAutoRetry ? `验收门禁未通过，已安排升代重试: ${finalSummary}` : `验收门禁未通过: ${finalSummary}`,
        summary: bounded(finalSummary),
        latestReportId: reportId,
        checkpointAt: at,
        updatedAt: at,
      })
      return ctx.view(ctx.requireTicket(fresh.id))
    }

    ctx.saveVerificationFinding(fresh.id, {
      passed: true,
      source: reportSource,
      satisfied: gate.satisfied?.length ? gate.satisfied : [gate.summary ?? '验收门禁通过'],
      missing: [],
      at,
    })
    const completedView = commitResult(ctx, fresh, currentHandle, report, reportId, finalSummary, mergedEvidence)
    if (tree && ctx.workspaces && fastForwardedLocal) {
      const nextTree = landedRebasedCommit ? { ...tree, landedCommit: landedRebasedCommit } : tree
      if (landedRebasedCommit) ctx.store.saveDoc('worktree', fresh.id, nextTree)
      if (isFeatureEnabled(ctx.settings, 'canaryGate') && isCanarySessionOrWorkspace(fresh.clientSessionId, fresh.workspaceDir)) {
        reclaimMergedTicketWorktree({ store: ctx.store, manager: ctx.workspaces, row: ctx.requireTicket(fresh.id), tree: nextTree, nowIso: at, isSameOrSubpath: (a, b) => ctx.isSameOrSubpath(a, b) })
      }
    }
    return completedView
  })
  } finally {
    ctx.verifyingInFlight.delete(flightKey)
  }
}

export function commitResult(
  ctx: CompletionGateContext, fresh: TicketIndexRow, currentHandle: WorkerHandleRow, report: ReportInput,
  reportId: string, finalSummary: string, mergedEvidence: readonly unknown[],
): TicketView {
  const at = ctx.now()
  ctx.store.deleteDoc('parent_join', fresh.id)
  ctx.store.deleteDoc('report_source', currentHandle.assignmentId)
  const deliveries = ctx.getStoredInputDeliveries(fresh.id)
  if (deliveries.some(d => d.state === 'host_accepted')) {
    ctx.saveStoredInputDeliveries(
      fresh.id,
      deliveries.map(d => (d.state === 'host_accepted' ? { ...d, state: 'in_history' as const, inFlightAttemptId: null, updatedAt: at } : d)),
    )
  }
  ctx.saveReport({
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

  const core = ctx.engine.report(fresh.coreId, { state: 'ready', summary: finalSummary })
  if (!ctx.finishAssessment(fresh, report.summary) && core.ended?.outcome !== 'closed') {
    const modelMeta = ctx.store.getDoc<{
      requestedModel?: string | null; confirmedModel?: string | null; modelConfirmed?: boolean
      runtimeModelConfirmed?: boolean; modelMismatch?: boolean; modelUnconfirmed?: boolean
      modelProof?: ModelProofStatus; requestedReasoningEffort?: ReasoningEffort | null
      confirmedReasoningEffort?: ReasoningEffort | null; reasoningConfirmed?: boolean
    }>('assignment_model', `${currentHandle.assignmentId}:${currentHandle.generation}`)
    const totalUsage = aggregateTokenUsage(ctx.store.listWorkerHandlesByTicket(fresh.id).map(item => item.tokenUsage))
    const evidenceLine = (modelMeta?.requestedModel || totalUsage)
      ? formatCompactReceiptFooter({
          requestedModel: modelMeta?.requestedModel ?? null,
          confirmedModel: modelMeta?.confirmedModel ?? null,
          modelConfirmed: modelMeta?.modelConfirmed,
          runtimeModelConfirmed: modelMeta?.runtimeModelConfirmed,
          modelMismatch: modelMeta?.modelMismatch,
          modelUnconfirmed: modelMeta?.modelUnconfirmed,
          requestedReasoningEffort: modelMeta?.requestedReasoningEffort ?? null,
          confirmedReasoningEffort: modelMeta?.confirmedReasoningEffort ?? null,
          reasoningConfirmed: modelMeta?.reasoningConfirmed,
          poolKey: fresh.poolKey,
          tokenUsage: totalUsage,
        })
      : ''
    const baseReply = evidenceLine ? `${finalSummary}\n\n${evidenceLine}` : finalSummary
    const replyText = modelMeta?.modelProof === 'unconfirmed'
      ? `[模型未证实] ${baseReply}`
      : baseReply
    ctx.engine.reply({ purpose: 'result', ticketId: core.id, text: replyText })
  }
  ctx.store.saveWorkerHandle({ ...currentHandle, status: 'completed', endedAt: at })
  ctx.store.releaseLease(fresh.id)
  ctx.onGenerationEnded?.(currentHandle.assignmentId, currentHandle.generation)
  ctx.store.updateTicketIndex({
    ...fresh,
    status: core.ended ? 'completed' : 'waiting',
    activeAssignmentId: core.ended ? fresh.activeAssignmentId : null,
    summary: bounded(finalSummary),
    waitReason: core.ended ? null : '等待工作 Thread 关闭',
    latestReportId: reportId,
    checkpointAt: at,
    updatedAt: at,
  })
  return ctx.view(ctx.requireTicket(fresh.id))
}
