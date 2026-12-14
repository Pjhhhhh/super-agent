/** @author Pjh 投递全生命周期审计（生成 → 尝试 → 宿主接收 → 原生完成 → 前台可见 → 用户已读）。 */
import type { Store } from './store.ts'

export interface DeliveryAttempt {
  readonly ackId: string
  readonly transport: 'sse' | 'heartbeat' | 'inbox'
  readonly attemptedAt: string
  readonly failedAt?: string | null
  readonly error?: string | null
}

export interface DeliveryAuditRecord {
  readonly outboxId: string
  readonly ticketId: string | null
  readonly source: string
  readonly thread: string
  readonly workspace: string | null
  readonly generatedAt: string
  readonly attempts: readonly DeliveryAttempt[]
  readonly hostAcceptedAt: string | null
  readonly nativeCompletedAt: string | null
  readonly foregroundVisibleAt: string | null
  readonly userReadAt: string | null
  readonly proofKind?: string | null
  readonly hostTurnId?: string | null
}

const DOC_KIND = 'delivery_audit'

export function getDeliveryAudit(store: Store, outboxId: string): DeliveryAuditRecord | undefined {
  return store.getDoc<DeliveryAuditRecord>(DOC_KIND, outboxId)
}

export function recordDeliveryGenerated(
  store: Store,
  input: {
    readonly outboxId: string
    readonly ticketId?: string | null
    readonly source: string
    readonly thread: string
    readonly workspace?: string | null
    readonly at: string
  },
): DeliveryAuditRecord {
  const existing = getDeliveryAudit(store, input.outboxId)
  if (existing) return existing
  const record: DeliveryAuditRecord = {
    outboxId: input.outboxId,
    ticketId: input.ticketId ?? null,
    source: input.source,
    thread: input.thread,
    workspace: input.workspace ?? null,
    generatedAt: input.at,
    attempts: [],
    hostAcceptedAt: null,
    nativeCompletedAt: null,
    foregroundVisibleAt: null,
    userReadAt: null,
  }
  store.saveDoc(DOC_KIND, input.outboxId, record)
  return record
}

export function recordDeliveryAttempt(
  store: Store,
  outboxId: string,
  attempt: DeliveryAttempt,
): void {
  const existing = getDeliveryAudit(store, outboxId)
  if (!existing) return
  if (existing.attempts.some(a => a.ackId === attempt.ackId)) return
  store.saveDoc(DOC_KIND, outboxId, {
    ...existing,
    attempts: [...existing.attempts, attempt].slice(-20),
  })
}

export function recordDeliveryAttemptFailure(
  store: Store,
  outboxId: string,
  ackId: string,
  error: string,
  at = new Date().toISOString(),
): void {
  const existing = getDeliveryAudit(store, outboxId)
  if (!existing) return
  const attempts = existing.attempts.map(a =>
    a.ackId === ackId ? { ...a, failedAt: at, error: error.slice(0, 200) } : a,
  )
  store.saveDoc(DOC_KIND, outboxId, { ...existing, attempts })
}

export function recordDeliveryConfirmed(
  store: Store,
  outboxId: string,
  stages: {
    readonly hostAcceptedAt?: string
    readonly nativeCompletedAt?: string
    readonly foregroundVisibleAt?: string
    readonly userReadAt?: string
    readonly proofKind?: string
    readonly hostTurnId?: string
  },
): void {
  const existing = getDeliveryAudit(store, outboxId)
  if (!existing) return
  store.saveDoc(DOC_KIND, outboxId, {
    ...existing,
    hostAcceptedAt: existing.hostAcceptedAt ?? stages.hostAcceptedAt ?? null,
    nativeCompletedAt: existing.nativeCompletedAt ?? stages.nativeCompletedAt ?? null,
    foregroundVisibleAt: existing.foregroundVisibleAt ?? stages.foregroundVisibleAt ?? null,
    userReadAt: existing.userReadAt ?? stages.userReadAt ?? null,
    ...(stages.proofKind !== undefined ? { proofKind: stages.proofKind } : {}),
    ...(stages.hostTurnId !== undefined ? { hostTurnId: stages.hostTurnId } : {}),
  })
}
