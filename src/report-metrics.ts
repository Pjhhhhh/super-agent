export interface ReportAttentionRow {
  readonly ticket_id?: unknown
  readonly kind?: unknown
  readonly status?: unknown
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
