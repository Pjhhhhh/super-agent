/** @author Pjh */
import { isPoolKey, type OutboxRecord, type PoolKey } from './contracts.ts'
import {
  recordDeliveryAttemptFailure,
  recordDeliveryConfirmed,
} from './delivery-audit.ts'
import { outboxWorkspace, type OutboxScope, type Store } from './store.ts'

export type DeliveryProof =
  | { readonly kind: 'stdout_sink'; readonly at?: string }
  | { readonly kind: 'hook_injected'; readonly at?: string }
  | { readonly kind: 'sse_ack'; readonly at?: string }
  | { readonly kind: 'native_turn_verified'; readonly hostTurnId: string; readonly completedAt?: string }
  | { readonly kind: 'foreground_rendered'; readonly surface: PoolKey; readonly renderedAt?: string; readonly renderRef?: string }
  | { readonly kind: 'user_read'; readonly readAt?: string; readonly actor?: string }

export interface ResolvedDeliveryStages {
  readonly hostAcceptedAt: string
  readonly nativeCompletedAt?: string
  readonly foregroundVisibleAt?: string
  readonly userReadAt?: string
  readonly proofKind: DeliveryProof['kind']
  readonly hostTurnId?: string
}

interface AckReceiptDoc {
  readonly ackId: string
  readonly source: string
  readonly thread: string
  readonly workspace: string
  readonly acknowledged: number
  readonly itemIds: readonly string[]
  readonly proofKind: DeliveryProof['kind']
  readonly at: string
}

export function parseDeliveryProof(raw: unknown): DeliveryProof {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('deliveryProof 必须是对象')
  }
  const obj = raw as Record<string, unknown>
  const kind = obj.kind
  if (kind === 'stdout_sink' || kind === 'hook_injected' || kind === 'sse_ack') {
    return {
      kind,
      ...(typeof obj.at === 'string' && obj.at.trim() ? { at: obj.at.trim() } : {}),
    }
  }
  if (kind === 'native_turn_verified') {
    const hostTurnId = typeof obj.hostTurnId === 'string' ? obj.hostTurnId.trim() : ''
    if (!hostTurnId) {
      throw new Error('native_turn_verified 证据必须提供非空 hostTurnId')
    }
    return {
      kind,
      hostTurnId,
      ...(typeof obj.completedAt === 'string' && obj.completedAt.trim() ? { completedAt: obj.completedAt.trim() } : {}),
    }
  }
  if (kind === 'foreground_rendered') {
    if (!isPoolKey(obj.surface)) {
      throw new Error('foreground_rendered 证据必须提供有效 surface')
    }
    return {
      kind,
      surface: obj.surface,
      ...(typeof obj.renderedAt === 'string' && obj.renderedAt.trim() ? { renderedAt: obj.renderedAt.trim() } : {}),
      ...(typeof obj.renderRef === 'string' && obj.renderRef.trim() ? { renderRef: obj.renderRef.trim() } : {}),
    }
  }
  if (kind === 'user_read') {
    return {
      kind,
      ...(typeof obj.readAt === 'string' && obj.readAt.trim() ? { readAt: obj.readAt.trim() } : {}),
      ...(typeof obj.actor === 'string' && obj.actor.trim() ? { actor: obj.actor.trim() } : {}),
    }
  }
  throw new Error(`未知或不支持的 deliveryProof.kind: ${String(kind)}`)
}

export function assertNoStageEscalation(
  proof: DeliveryProof,
  rawStages?: Record<string, unknown>,
): void {
  if (!rawStages) return
  const hasNative = typeof rawStages.nativeCompletedAt === 'string' && rawStages.nativeCompletedAt.trim().length > 0
  const hasForeground = typeof rawStages.foregroundVisibleAt === 'string' && rawStages.foregroundVisibleAt.trim().length > 0
  const hasUserRead = typeof rawStages.userReadAt === 'string' && rawStages.userReadAt.trim().length > 0

  if (proof.kind === 'stdout_sink' || proof.kind === 'hook_injected' || proof.kind === 'sse_ack') {
    if (hasNative || hasForeground || hasUserRead) {
      throw new Error(`投递证据 ${proof.kind} 严禁越级声称原生完成、前台可见或用户已读`)
    }
  } else if (proof.kind === 'native_turn_verified') {
    if (hasForeground || hasUserRead) {
      throw new Error('native_turn_verified 证据严禁越级声称前台可见或用户已读')
    }
  } else if (proof.kind === 'foreground_rendered') {
    if (hasUserRead) {
      throw new Error('foreground_rendered 证据严禁越级声称用户已读')
    }
  }
}

export function resolveDeliveryStagesFromProof(
  proof: DeliveryProof,
  fallbackAt: string,
): ResolvedDeliveryStages {
  if (proof.kind === 'stdout_sink' || proof.kind === 'hook_injected' || proof.kind === 'sse_ack') {
    return {
      hostAcceptedAt: proof.at ?? fallbackAt,
      proofKind: proof.kind,
    }
  }
  if (proof.kind === 'native_turn_verified') {
    const completedAt = proof.completedAt ?? fallbackAt
    return {
      hostAcceptedAt: completedAt,
      nativeCompletedAt: completedAt,
      proofKind: proof.kind,
      hostTurnId: proof.hostTurnId,
    }
  }
  if (proof.kind === 'foreground_rendered') {
    const renderedAt = proof.renderedAt ?? fallbackAt
    return {
      hostAcceptedAt: renderedAt,
      foregroundVisibleAt: renderedAt,
      proofKind: proof.kind,
    }
  }
  const readAt = proof.readAt ?? fallbackAt
  return {
    hostAcceptedAt: readAt,
    userReadAt: readAt,
    proofKind: proof.kind,
  }
}

export function ackOutboxBatchWithIsolation(
  store: Store,
  scope: OutboxScope,
  ackId: string,
  proof: DeliveryProof,
  options?: {
    readonly rawStages?: Record<string, unknown>
    readonly onBeforeAuditCommit?: (item: OutboxRecord, index: number) => void
  },
): {
  readonly acknowledged: number
  readonly items: OutboxRecord[]
  readonly failedItems: ReadonlyArray<{ readonly outboxId: string; readonly error: string }>
  readonly idempotent: boolean
} {
  assertNoStageEscalation(proof, options?.rawStages)
  const normalizedWorkspace = outboxWorkspace(scope.workspace)
  const priorAck = store.getDoc<AckReceiptDoc>('outbox_ack', ackId)
  if (priorAck) {
    if (priorAck.source !== scope.source || priorAck.thread !== scope.thread || priorAck.workspace !== normalizedWorkspace) {
      throw new Error('禁止跨工作区或跨会话重放 Outbox 确认凭据')
    }
    return {
      acknowledged: priorAck.acknowledged,
      items: [],
      failedItems: [],
      idempotent: true,
    }
  }

  const idSet = scope.ids && scope.ids.length > 0 ? new Set(scope.ids) : null
  const pending = idSet
    ? store.pendingOutbox(scope).filter(item => idSet.has(item.id))
    : store.pendingOutbox(scope)
  const at = new Date().toISOString()
  const stages = resolveDeliveryStagesFromProof(proof, at)
  const confirmed: OutboxRecord[] = []
  const failedItems: Array<{ readonly outboxId: string; readonly error: string }> = []

  for (let i = 0; i < pending.length; i++) {
    const item = pending[i]!
    try {
      store.atomic(() => {
        const res = store.db
          .prepare("UPDATE sa_outbox SET status='sent', updated_at=? WHERE id=? AND status='pending'")
          .run(at, item.id)
        if ((res as { changes?: number }).changes !== 1) return
        options?.onBeforeAuditCommit?.(item, i)
        recordDeliveryConfirmed(store, item.id, stages)
        confirmed.push({ ...item, status: 'sent', updatedAt: at })
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failedItems.push({ outboxId: item.id, error: message })
      recordDeliveryAttemptFailure(store, item.id, ackId, message, at)
    }
  }

  if (confirmed.length > 0 && failedItems.length === 0) {
    store.saveDoc('outbox_ack', ackId, {
      ackId,
      source: scope.source,
      thread: scope.thread,
      workspace: normalizedWorkspace,
      acknowledged: confirmed.length,
      itemIds: confirmed.map(item => item.id),
      proofKind: proof.kind,
      at,
    } satisfies AckReceiptDoc)
  }

  return {
    acknowledged: confirmed.length,
    items: confirmed,
    failedItems,
    idempotent: false,
  }
}
