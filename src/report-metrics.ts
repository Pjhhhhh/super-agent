export interface ReportAttentionRow {
  readonly ticket_id?: unknown
  readonly kind?: unknown
  readonly status?: unknown
  readonly response_json?: unknown
  readonly decision_json?: unknown
}

export interface ReportUsageTotals {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
}

export function classifyFailureReason(raw: string): string {
  const text = raw.toLowerCase()
  if (
    text.includes('model_unconfirmed')
    || text.includes('model_mismatch')
    || text.includes('模型未证实')
    || text.includes('模型不匹配')
    || text.includes('orchestrator_planner_mismatch')
    || /实际推理模型.+与要求模型.+不一致/.test(text)
    || /实际推理模型.+不一致/.test(text)
  ) {
    return 'model_unconfirmed'
  }
  if (
    text.includes('预算熔断')
    || text.includes('budget_exceeded')
    || text.includes('超出 token 预算')
    || text.includes('超出预算')
  ) {
    return 'budget_exceeded'
  }
  if (
    text.includes('只读模式禁止')
    || text.includes('workspace-guard')
    || text.includes('禁止写入或执行命令')
    || text.includes('只读工单禁止')
  ) {
    return 'guard_rejected'
  }
  if (text.includes('审批') && (text.includes('拒') || text.includes('denied') || text.includes('过期') || text.includes('超时'))) {
    return 'approval_denied'
  }
  if (text.includes('只读工单期间检测到主目录变更') || text.includes('readonly_dirty')) {
    return 'readonly_dirty'
  }
  if (text.includes('验收门禁未通过') || text.includes('gate')) {
    return 'gate_failed'
  }
  if (text.includes('permission') || text.includes('denied') || text.includes('拒绝')) {
    return 'approval_denied'
  }
  if (text.includes('error') || text.includes('失败') || text.includes('异常') || text.includes('exit')) {
    return 'worker_error'
  }
  return 'other'
}

export function parseDecisionDenied(decisionJson: unknown): boolean {
  if (typeof decisionJson !== 'string' || !decisionJson.trim()) return false
  try {
    const parsed = JSON.parse(decisionJson) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    return parsed.allow === false || parsed.approved === false || parsed.decision === 'deny' || parsed.decision === 'reject'
  } catch {
    return false
  }
}

export function isAttentionApprovalDeniedOrExpired(row: ReportAttentionRow): boolean {
  if (String(row.kind) !== 'approval') return false
  const status = String(row.status ?? '')
  if (status === 'expired' || status === 'denied') return true
  if (status !== 'resolved') return false
  return parseDecisionDenied(row.response_json ?? row.decision_json)
}

export function isModelRecordUnconfirmed(modelRec: Record<string, unknown> | undefined): boolean {
  return modelRec?.modelProof === 'unconfirmed'
    || modelRec?.modelProof === 'mismatch'
    || modelRec?.modelUnconfirmed === true
    || modelRec?.modelMismatch === true
}

export interface RawSurfaceBucket {
  total: number
  completed: number
  failed: number
  cancelled: number
  paused: number
  active: number
  modelUnconfirmedCompletions: number
  verifiedDeliveries: number
  committedUnmergedCompletions: number
  unconfirmedDeliveries: number
}

export function createEmptySurfaceBucket(): RawSurfaceBucket {
  return {
    total: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    paused: 0,
    active: 0,
    modelUnconfirmedCompletions: 0,
    verifiedDeliveries: 0,
    committedUnmergedCompletions: 0,
    unconfirmedDeliveries: 0,
  }
}

export function finalizeSurfaceBucket(raw: RawSurfaceBucket) {
  const terminal = raw.completed + raw.failed + raw.cancelled
  return {
    ...raw,
    completionRate: terminal > 0 ? Number((raw.completed / terminal).toFixed(4)) : null,
    verifiedDeliveryRate: terminal > 0 ? Number((raw.verifiedDeliveries / terminal).toFixed(4)) : null,
  }
}

export function isTempTestWorkspace(workspaceDir: string): boolean {
  const norm = workspaceDir.replaceAll('\\', '/')
  return norm === '/tmp'
    || norm === '/private/tmp'
    || norm.startsWith('/tmp/')
    || norm.startsWith('/private/tmp/')
    || norm.startsWith('/var/folders/')
    || norm.startsWith('/private/var/folders/')
    || norm.includes('/.codex/tmp/')
    || norm.includes('/.gemini/tmp/')
}

export function parseReportDurationMs(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || trimmed === 'all') return null
  const match = /^(\d+)(ms|s|m|h|d|w)$/.exec(trimmed)
  if (!match) return null
  const n = Number(match[1])
  if (!Number.isFinite(n) || n < 0) return null
  const unit = match[2]!
  const factor = unit === 'ms' ? 1
    : unit === 's' ? 1_000
      : unit === 'm' ? 60_000
        : unit === 'h' ? 3_600_000
          : unit === 'd' ? 86_400_000
            : 604_800_000
  return Math.trunc(n * factor)
}

export function computePercentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[idx]!
}

export function isLostReadOnlyResult(input: {
  readonly accessMode: string
  readonly reasonClass: string
  readonly latestReportId: unknown
  readonly hasReportDraft: boolean
}): boolean {
  if (input.accessMode !== 'live_read') return false
  if (input.reasonClass !== 'model_unconfirmed') return false
  const hasFinalReport = typeof input.latestReportId === 'string' && input.latestReportId.trim().length > 0
  return !hasFinalReport && !input.hasReportDraft
}

export function extractUsageBreakdown(raw: Record<string, unknown> | null): ReportUsageTotals {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0)
  return {
    totalTokens: num(raw?.totalTokens),
    inputTokens: num(raw?.inputTokens),
    cachedInputTokens: num(raw?.cachedInputTokens),
    outputTokens: num(raw?.outputTokens),
  }
}

export function computeNonCachedTokens(u: ReportUsageTotals): number {
  const uncachedInput = Math.max(0, u.inputTokens - u.cachedInputTokens)
  return u.inputTokens > 0 || u.outputTokens > 0 ? uncachedInput + u.outputTokens : u.totalTokens
}

export function isSystemPauseReason(waitReason: string): boolean {
  return waitReason.includes('预算熔断')
    || waitReason.includes('Watchdog 异常自动暂停')
    || waitReason.includes('Watchdog')
    || waitReason.includes('budget_exceeded')
}

export interface ReadinessCheckItem {
  readonly id: string
  readonly label: string
  readonly passed: boolean
  readonly actual: string
  readonly threshold: string
}

export function buildReadinessChecks(input: {
  readonly totalTerminal: number
  readonly totalCompleted: number
  readonly totalVerifiedDeliveries: number
  readonly totalUnconfirmedDeliveries: number
  readonly mainDirWrites: number
  readonly avgApprovalsPerTicket: number
  readonly lostResults: number
  readonly minSamples: number
  readonly minCompletionRate: number
  readonly minVerifiedDeliveryRate: number
  readonly maxMainDirWrites: number
  readonly maxAvgApprovalsPerTicket: number
}): readonly ReadinessCheckItem[] {
  const completionRate = input.totalTerminal > 0 ? input.totalCompleted / input.totalTerminal : null
  const verifiedRate = input.totalTerminal > 0 ? input.totalVerifiedDeliveries / input.totalTerminal : null
  return [
    { id: 'samples', label: '最小样本量', passed: input.totalTerminal >= input.minSamples, actual: String(input.totalTerminal), threshold: `>= ${input.minSamples}` },
    { id: 'completion_rate', label: '完成率', passed: completionRate !== null && completionRate >= input.minCompletionRate, actual: completionRate === null ? 'n/a' : `${(completionRate * 100).toFixed(1)}%`, threshold: `>= ${(input.minCompletionRate * 100).toFixed(0)}%` },
    { id: 'verified_delivery_rate', label: '已证实交付率', passed: verifiedRate !== null && verifiedRate >= input.minVerifiedDeliveryRate, actual: verifiedRate === null ? 'n/a' : `${(verifiedRate * 100).toFixed(1)}%`, threshold: `>= ${(input.minVerifiedDeliveryRate * 100).toFixed(0)}%` },
    { id: 'unconfirmed_deliveries', label: '交付未证实', passed: input.totalUnconfirmedDeliveries === 0, actual: String(input.totalUnconfirmedDeliveries), threshold: '== 0' },
    { id: 'main_dir_writes', label: '主目录写入', passed: input.mainDirWrites <= input.maxMainDirWrites, actual: String(input.mainDirWrites), threshold: `<= ${input.maxMainDirWrites}` },
    { id: 'avg_approvals', label: '平均每单审批', passed: input.avgApprovalsPerTicket <= input.maxAvgApprovalsPerTicket, actual: String(input.avgApprovalsPerTicket), threshold: `<= ${input.maxAvgApprovalsPerTicket}` },
    { id: 'lost_results', label: '只读结果丢失', passed: input.lostResults === 0, actual: String(input.lostResults), threshold: '== 0' },
  ]
}
