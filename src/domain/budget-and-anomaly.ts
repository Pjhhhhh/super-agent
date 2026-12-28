/** @author Pjh */
import { key, type Ticket } from '../../vendor/deepseek/core/index.ts'
import { aggregateTokenUsage, nonCachedTokenCount, type HostRoutingSettings, type TicketView, type TokenUsageSummary } from '../contracts.ts'
import { isFeatureEnabled } from '../features.ts'
import type { Store, TicketIndexRow } from '../store.ts'
import { getTicketMeta } from '../subtasks.ts'

export interface BudgetAnomalyContext {
  readonly store: Store
  readonly settings: HostRoutingSettings
  readonly now: () => string
  readonly clockMs: () => number
  view(row: TicketIndexRow): TicketView
  coreTicket(row: TicketIndexRow): Ticket
  requireTicket(idOrCoreId: string): TicketIndexRow
}

export function budgetUsageSinceReset(store: Store, ticketId: string): TokenUsageSummary | null {
  const baseGen = getTicketMeta(store, ticketId).budgetBaseGeneration ?? 0
  return aggregateTokenUsage(store.listWorkerHandlesByTicket(ticketId).filter(h => h.generation > baseGen).map(h => h.tokenUsage))
}

export function tripAnomalyPause(
  ctx: BudgetAnomalyContext, ticketId: string, assignmentId: string, generation: number,
  anomaly: { readonly kind: string; readonly reason: string; readonly fingerprint: string; readonly evidence?: readonly string[] },
): TicketView | null {
  return ctx.store.atomic(() => {
    const row = ctx.store.getTicketIndex(ticketId)
    if (!row || row.stopTarget !== null || !['running', 'waiting', 'needs_reconcile'].includes(row.status)) return row ? ctx.view(row) : null
    if (row.activeAssignmentId !== assignmentId || row.activeGeneration !== generation) return ctx.view(row)
    const at = ctx.now()
    const displayTitle = row.title || row.id
    const waitReason = `[Watchdog 异常自动暂停] ${anomaly.reason}`
    ctx.store.saveDoc('watchdog_anomaly', `${row.id}:${assignmentId}:${generation}`, {
      ticketId: row.id,
      assignmentId,
      generation,
      kind: anomaly.kind,
      reason: anomaly.reason,
      fingerprint: anomaly.fingerprint,
      ...(anomaly.evidence ? { evidence: anomaly.evidence } : {}),
      at,
    })
    ctx.store.updateTicketIndex({
      ...row,
      status: 'pause_requested',
      stopTarget: 'paused',
      waitReason,
      updatedAt: at,
    })
    const core = ctx.coreTicket(row)
    if (core.channels[0]) {
      ctx.store.enqueueOutbox({
        id: key('watchdog-autopause', row.id, assignmentId, String(generation), anomaly.fingerprint),
        channel: core.channels[0],
        kind: 'notice',
        ticketId: row.id,
        text: `[Watchdog 异常自动暂停] ${displayTitle}: ${anomaly.reason}，已自动暂停并保留现场供核查或恢复。`,
      }, true)
    }
    return ctx.view(ctx.requireTicket(row.id))
  })
}

export function resolveEffectiveBudget(ctx: BudgetAnomalyContext, ticketId: string): { readonly budgetTokens: number | null; readonly maxDurationMs: number | null; readonly maxSteps: number | null } {
  const meta = getTicketMeta(ctx.store, ticketId)
  const g = ctx.settings.guardrails
  const pick = (a: number | null | undefined, b: number | undefined): number | null =>
    typeof a === 'number' && a > 0 ? a : (typeof b === 'number' && b > 0 ? b : null)
  return { budgetTokens: pick(meta.budgetTokens, g.defaultBudgetTokens), maxDurationMs: pick(meta.maxDurationMs, g.defaultMaxDurationMs), maxSteps: pick(meta.maxSteps, g.defaultMaxSteps) }
}

export function tripBudgetBreaker(
  ctx: BudgetAnomalyContext, ticketId: string, assignmentId: string, generation: number,
  breach: { readonly kind: 'tokens' | 'duration' | 'steps'; readonly actual: number; readonly limit: number },
): TicketView | null {
  return ctx.store.atomic(() => {
    const row = ctx.store.getTicketIndex(ticketId)
    if (!row || row.stopTarget !== null || !['running', 'waiting', 'needs_reconcile'].includes(row.status)) return row ? ctx.view(row) : null
    if (row.activeAssignmentId !== assignmentId || row.activeGeneration !== generation) return ctx.view(row)
    const at = ctx.now()
    const kindLabel = breach.kind === 'tokens' ? '非缓存 Token' : breach.kind === 'duration' ? '运行时长(ms)' : '步数'
    const reason = `[预算熔断] ${kindLabel} 超限 (${breach.actual}/${breach.limit})，已自动请求暂停`
    ctx.store.saveDoc('budget_breach', row.id, {
      ticketId: row.id,
      assignmentId,
      generation,
      kind: breach.kind,
      actual: breach.actual,
      limit: breach.limit,
      at,
    })
    ctx.store.updateTicketIndex({
      ...row,
      status: 'pause_requested',
      stopTarget: 'paused',
      waitReason: reason,
      updatedAt: at,
    })
    const core = ctx.coreTicket(row)
    if (core.channels[0]) {
      const displayTitle = row.title || row.id
      ctx.store.enqueueOutbox({
        id: key('budget-breaker', row.id, assignmentId, String(generation)),
        channel: core.channels[0],
        kind: 'notice',
        ticketId: row.id,
        text: `[预算熔断自动暂停] ${displayTitle}: ${kindLabel} 已达 ${breach.actual}（上限 ${breach.limit}），已触发硬熔断暂停。`,
      }, true)
    }
    return ctx.view(ctx.requireTicket(row.id))
  })
}

function emitBudgetWarningIfNeeded(
  ctx: BudgetAnomalyContext, row: TicketIndexRow, assignmentId: string, generation: number,
  warning: { readonly kind: 'tokens' | 'duration' | 'steps'; readonly actual: number; readonly limit: number },
): void {
  const threshold = Math.floor(warning.limit * 0.8)
  if (warning.limit <= 0 || warning.actual < threshold) return
  const warnKey = `${row.id}:${assignmentId}:${generation}:${warning.kind}`
  if (ctx.store.getDoc('budget_warning', warnKey)) return
  const kindLabel = warning.kind === 'tokens' ? '非缓存 Token' : warning.kind === 'duration' ? '运行时长(ms)' : '步数'
  const pct = Math.round((warning.actual / warning.limit) * 100)
  const displayTitle = row.title || row.id
  ctx.store.saveDoc('budget_warning', warnKey, { ...warning, pct, at: ctx.now() })
  const core = ctx.coreTicket(row)
  if (core.channels[0]) {
    ctx.store.enqueueOutbox({
      id: key('budget-warning', row.id, assignmentId, String(generation), warning.kind),
      channel: core.channels[0],
      kind: 'notice',
      ticketId: row.id,
      text: `[预算提醒] ${displayTitle}: ${kindLabel} 已达 ${warning.actual}（上限 ${warning.limit} 的 ${pct}%），接近自动熔断阈值。`,
    }, true)
  }
}

export function checkAndTripHardBudget(ctx: BudgetAnomalyContext, ticketId: string, assignmentId: string, generation: number, observedSteps?: number): TicketView | null {
  if (!isFeatureEnabled(ctx.settings, 'hardBudget')) return null
  const row = ctx.store.getTicketIndex(ticketId)
  const handle = ctx.store.getWorkerHandle(assignmentId)
  if (!row || !handle || handle.generation !== generation || row.activeAssignmentId !== assignmentId) return null
  if (row.stopTarget !== null || !['running', 'waiting'].includes(row.status)) return null
  const budget = resolveEffectiveBudget(ctx, ticketId)
  if (budget.budgetTokens === null && budget.maxDurationMs === null && budget.maxSteps === null) return null
  const spentTokens = budget.budgetTokens !== null ? nonCachedTokenCount(budgetUsageSinceReset(ctx.store, ticketId)) : 0
  if (budget.budgetTokens !== null && spentTokens > budget.budgetTokens) {
    return tripBudgetBreaker(ctx, ticketId, assignmentId, generation, { kind: 'tokens', actual: spentTokens, limit: budget.budgetTokens })
  }
  const startedMs = Date.parse(handle.startedAt)
  const elapsedMs = !Number.isNaN(startedMs) ? Math.max(0, ctx.clockMs() - startedMs) : 0
  if (budget.maxDurationMs !== null && elapsedMs > budget.maxDurationMs) {
    return tripBudgetBreaker(ctx, ticketId, assignmentId, generation, { kind: 'duration', actual: elapsedMs, limit: budget.maxDurationMs })
  }
  const stepsDoc = ctx.store.getDoc<{ count: number }>('assignment_steps', `${assignmentId}:${generation}`)
  const steps = Math.max(stepsDoc?.count ?? 0, observedSteps ?? 0)
  if (budget.maxSteps !== null && steps > budget.maxSteps) {
    return tripBudgetBreaker(ctx, ticketId, assignmentId, generation, { kind: 'steps', actual: steps, limit: budget.maxSteps })
  }
  if (budget.budgetTokens !== null) emitBudgetWarningIfNeeded(ctx, row, assignmentId, generation, { kind: 'tokens', actual: spentTokens, limit: budget.budgetTokens })
  if (budget.maxDurationMs !== null) emitBudgetWarningIfNeeded(ctx, row, assignmentId, generation, { kind: 'duration', actual: elapsedMs, limit: budget.maxDurationMs })
  if (budget.maxSteps !== null) emitBudgetWarningIfNeeded(ctx, row, assignmentId, generation, { kind: 'steps', actual: steps, limit: budget.maxSteps })
  return null
}
