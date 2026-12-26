/** @author Pjh */
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { isNoWorkspace, type ChannelContext, type OutboxRecord, type PoolKey } from './contracts.ts'
import { isLoopbackLsAddress, loadAgyAppEndpointInfo, normalizeLoopbackLsBaseUrl } from './paths.ts'
import { formatReceiptBody } from './receipt-format.ts'
import { outboxWorkspace, type OutboxScope, type Store } from './store.ts'
import { recordDeliveryAttempt, recordDeliveryAttemptFailure } from './delivery-audit.ts'
import {
  ackOutboxBatchWithIsolation,
  assertNoStageEscalation,
  type DeliveryProof,
} from './delivery-ledger.ts'

export interface RelaySessionLike {
  readonly channel?: ChannelContext
  readonly defaultWorkspace?: string
  readonly requireOutboxAck?: boolean
  readonly whenIdle?: boolean
  readonly sseClients: Set<ServerResponse>
}

export interface DesktopNotificationEvent {
  readonly title: string
  readonly subtitle: string
  readonly message: string
}

export interface AgyAppPushEndpoint {
  readonly address: string
  readonly csrfToken: string
}

export interface AgyAppIdleState {
  readonly ok: boolean
  readonly idle: boolean
}

export interface AgyAppPushTransport {
  probeConversationIdle(endpoint: AgyAppPushEndpoint, conversationId: string): Promise<AgyAppIdleState>
  sendSyncTrigger(endpoint: AgyAppPushEndpoint, conversationId: string, text: string): Promise<boolean>
}

export interface PushClaimPayload {
  readonly markdown: string
  readonly ackIds: readonly string[]
  readonly acks: readonly { readonly workspace: string; readonly ackId: string }[]
}

export type PushClaimConsumeResult =
  | { readonly status: 'ok'; readonly claim: PushClaimPayload }
  | { readonly status: 'not_found'; readonly error: string }
  | { readonly status: 'forbidden'; readonly error: string }

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function createAgyAppConnectRpcTransport(): AgyAppPushTransport {
  return {
    async probeConversationIdle(endpoint, conversationId) {
      const baseUrl = normalizeLoopbackLsBaseUrl(endpoint.address)
      const stateRes = await fetch(`${baseUrl}/product.v1.ConversationService/GetConversation`, {
        method: 'POST',
        signal: AbortSignal.timeout(4_000),
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': endpoint.csrfToken,
        },
        body: JSON.stringify({ conversationId }),
      })
      if (!stateRes.ok) return { ok: false, idle: false }
      const stateBody = asRecord(await stateRes.json().catch(() => ({})))
      const directState = asRecord(stateBody.state)
      const nestedConv = asRecord(stateBody.conversation)
      const nestedState = asRecord(nestedConv.state)
      const runState = typeof directState.runState === 'string' && directState.runState.trim()
        ? directState.runState.trim()
        : (typeof nestedState.runState === 'string' ? nestedState.runState.trim() : '')
      const hasQueuedSteps = (Array.isArray(directState.queuedSteps) && directState.queuedSteps.length > 0)
        || (Array.isArray(nestedState.queuedSteps) && nestedState.queuedSteps.length > 0)
      return {
        ok: true,
        idle: runState === 'RUN_STATE_IDLE' && !hasQueuedSteps,
      }
    },
    async sendSyncTrigger(endpoint, conversationId, text) {
      const baseUrl = normalizeLoopbackLsBaseUrl(endpoint.address)
      const pushRes = await fetch(`${baseUrl}/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage`, {
        method: 'POST',
        signal: AbortSignal.timeout(5_000),
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': endpoint.csrfToken,
        },
        body: JSON.stringify({
          cascadeId: conversationId,
          items: [{ text }],
        }),
      })
      return pushRes.ok
    },
  }
}

export const DEFAULT_PUSH_CLAIM_TTL_MS = 25_000
const DEFAULT_IDLE_PUSH_RETRY_MS = 1_200
const SYNC_TRIGGER_TEXT = '[后台回执] 同步结果'

export interface HeartbeatOutboxItem {
  readonly id: string
  readonly ackId: string
  readonly ids?: readonly string[]
  readonly kind: OutboxRecord['kind']
  readonly ticketId: string | null
  readonly ticketIds?: readonly string[]
  readonly title?: string | null
  readonly workspace?: string
  readonly itemRefs?: readonly { readonly id: string; readonly ticketId: string | null; readonly kind: OutboxRecord['kind'] }[]
  readonly text: string
}

function truncateText(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}

const MAX_INLINE_HEARTBEAT_ITEMS = 6

export function formatCoalescedOutboxText(
  messages: readonly OutboxRecord[],
  idByCoreId?: ReadonlyMap<string, string>,
  titleByTicketId?: ReadonlyMap<string, string>,
): string {
  if (!messages.length) return ''
  const labelOf = (rawId?: string): string | null => {
    if (!rawId) return null
    const tid = idByCoreId?.get(rawId) ?? rawId
    const title = titleByTicketId?.get(tid)?.trim()
    return title || `[${tid}]`
  }
  if (messages.length === 1) {
    const m = messages[0]!
    const label = labelOf(m.ticketId)
    return label ? `${label} ${m.text}` : m.text
  }
  const lines = messages.map(m => `- ${labelOf(m.ticketId) ? `${labelOf(m.ticketId)} ` : ''}${truncateText(m.text, 180)}`)
  return `[批次汇总 ${messages.length} 条回执]\n${lines.join('\n')}`
}

export class OutboxRelay {
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly debounceIds = new Map<string, Set<string>>()
  private readonly agyAppWindowEndpoints = new Map<string, AgyAppPushEndpoint>()
  private readonly pendingPushClaims = new Map<string, {
    readonly surface: PoolKey
    readonly clientSessionId: string
    readonly workspace: string
    readonly acks: readonly { readonly workspace: string; readonly ackId: string }[]
    readonly ackIds: readonly string[]
    readonly markdown: string
    readonly expiresAt: number
  }>()
  private readonly pushInFlightKeys = new Set<string>()
  private readonly agyAppPushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly agyAppPushUrgencies = new Map<string, boolean>()
  private agyAppIdleRetryTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private readonly ackTimeoutMs: number
  private readonly agyAppEndpointPath?: string
  private readonly agyAppPushTransport: AgyAppPushTransport
  private readonly idlePushRetryMs: number
  private readonly pushClaimTtlMs: number
  private readonly agyAppPushCoalesceMs?: number

  constructor(private readonly options: {
    readonly store: Store
    readonly coalesceMs: number
    readonly listSessions: () => Iterable<RelaySessionLike>
    readonly notificationsEnabled: boolean
    readonly desktopNotifier?: (event: DesktopNotificationEvent) => void
    readonly ackTimeoutMs?: number
    readonly agyAppEndpointPath?: string
    readonly agyAppPushTransport?: AgyAppPushTransport
    readonly idlePushRetryMs?: number
    readonly pushClaimTtlMs?: number
    readonly agyAppPushCoalesceMs?: number
  }) {
    this.ackTimeoutMs = options.ackTimeoutMs ?? 30_000
    this.agyAppEndpointPath = options.agyAppEndpointPath
    this.agyAppPushTransport = options.agyAppPushTransport ?? createAgyAppConnectRpcTransport()
    this.idlePushRetryMs = options.idlePushRetryMs ?? DEFAULT_IDLE_PUSH_RETRY_MS
    this.pushClaimTtlMs = Math.min(options.pushClaimTtlMs ?? DEFAULT_PUSH_CLAIM_TTL_MS, this.ackTimeoutMs)
    this.agyAppPushCoalesceMs = options.agyAppPushCoalesceMs
  }

  private readonly attempts = new Map<string, {
    scope: OutboxScope
    detach?: () => void
    ids: readonly string[]
    timeout: ReturnType<typeof setTimeout>
    transport: 'sse' | 'heartbeat' | 'inbox'
  }>()
  private readonly inFlight = new Set<string>()

  private pending(scope: OutboxScope): OutboxRecord[] {
    return this.options.store.pendingOutbox(scope).filter(item => !this.inFlight.has(item.id))
  }

  private reserve(
    scope: OutboxScope,
    messages: readonly OutboxRecord[],
    timeoutMs = this.ackTimeoutMs,
    transport: 'sse' | 'heartbeat' | 'inbox' = 'sse',
  ): string {
    const ackId = randomUUID()
    const ids = messages.map(m => m.id)
    const attemptedAt = new Date().toISOString()
    for (const id of ids) {
      recordDeliveryAttempt(this.options.store, id, { ackId, transport, attemptedAt })
    }
    const timeout = setTimeout(() => this.release(ackId, 'ack_timeout'), timeoutMs)
    timeout.unref()
    this.attempts.set(ackId, { scope, ids, timeout, transport })
    for (const id of ids) this.inFlight.add(id)
    return ackId
  }

  private release(ackId: string, error?: string): void {
    const attempt = this.attempts.get(ackId)
    if (!attempt) return
    clearTimeout(attempt.timeout)
    attempt.detach?.()
    if (error) {
      const at = new Date().toISOString()
      for (const id of attempt.ids) {
        recordDeliveryAttemptFailure(this.options.store, id, ackId, error, at)
      }
    }
    for (const id of attempt.ids) this.inFlight.delete(id)
    this.attempts.delete(ackId)
    if (error && attempt.scope.source === 'local:agy-app' && !this.stopped) this.scheduleAgyAppIdleRetry()
  }

  releaseAttempts(ackIds: readonly string[], error?: string): void {
    for (const ackId of ackIds) this.release(ackId, error)
  }

  releaseTransferred(ids: readonly string[]): void {
    if (!ids.length) return
    const transferred = new Set(ids)
    for (const [ackId, attempt] of this.attempts) {
      if (attempt.ids.some(id => transferred.has(id))) this.release(ackId, 'transferred')
    }
    for (const [channelKey, bucket] of this.debounceIds) {
      for (const id of ids) bucket.delete(id)
      if (bucket.size === 0) {
        const timer = this.debounceTimers.get(channelKey)
        if (timer) clearTimeout(timer)
        this.debounceTimers.delete(channelKey)
        this.debounceIds.delete(channelKey)
      }
    }
  }

  private confirm(
    ackId: string,
    options?: {
      readonly proof?: DeliveryProof
      readonly rawStages?: Record<string, unknown>
    },
  ): number {
    const attempt = this.attempts.get(ackId)
    if (!attempt) return 0
    try {
      const proof: DeliveryProof = options?.proof ?? {
        kind: attempt.transport === 'sse' ? 'sse_ack' : 'stdout_sink',
      }
      const res = ackOutboxBatchWithIsolation(
        this.options.store,
        { ...attempt.scope, ids: attempt.ids },
        ackId,
        proof,
        options?.rawStages ? { rawStages: options.rawStages } : undefined,
      )
      return res.acknowledged
    } finally {
      this.release(ackId)
    }
  }

  acknowledge(
    surface: PoolKey,
    clientSessionId: string,
    workspace: string,
    ackIds: readonly string[],
    proofOrLegacyStages?:
      | { readonly proof?: DeliveryProof; readonly rawStages?: Record<string, unknown> }
      | {
          readonly nativeCompletedAt?: string
          readonly foregroundVisibleAt?: string
          readonly userReadAt?: string
        },
  ): number {
    const expectedSource = 'local:' + surface
    const expectedWorkspace = outboxWorkspace(workspace)
    let proof: DeliveryProof | undefined
    let rawStages: Record<string, unknown> | undefined
    if (proofOrLegacyStages && ('proof' in proofOrLegacyStages || 'rawStages' in proofOrLegacyStages)) {
      proof = proofOrLegacyStages.proof
      rawStages = proofOrLegacyStages.rawStages
    } else if (proofOrLegacyStages) {
      rawStages = proofOrLegacyStages as Record<string, unknown>
    }
    if (rawStages) {
      assertNoStageEscalation(proof ?? { kind: 'sse_ack' }, rawStages)
    }
    for (const id of ackIds) {
      if (this.attempts.has(id)) continue
      const priorAck = this.options.store.getDoc<{ source: string; thread: string; workspace: string }>('outbox_ack', id)
      if (priorAck && (
        priorAck.source !== expectedSource
        || priorAck.thread !== clientSessionId
        || priorAck.workspace !== expectedWorkspace
      )) {
        throw new Error('禁止跨工作区或跨会话重放 Outbox 确认凭据')
      }
    }
    let count = 0
    for (const id of ackIds) {
      const attempt = this.attempts.get(id)
      if (!attempt) continue
      const scope = attempt.scope
      if (scope.source !== expectedSource || scope.thread !== clientSessionId || scope.workspace !== expectedWorkspace) {
        continue
      }
      count += this.confirm(id, { ...(proof ? { proof } : {}), ...(rawStages ? { rawStages } : {}) })
    }
    return count
  }

  private findOnlineSessions(scope: OutboxScope): RelaySessionLike[] {
    const result: RelaySessionLike[] = []
    for (const session of this.options.listSessions()) {
      if (!session.sseClients.size || !session.channel || !session.defaultWorkspace) continue
      if ('local:' + session.channel.surface === scope.source && session.channel.clientSessionId === scope.thread
          && outboxWorkspace(session.defaultWorkspace) === scope.workspace) result.push(session)
    }
    return result
  }

  private emitSseMessages(sessions: readonly RelaySessionLike[], scope: OutboxScope): void {
    if (!sessions.length) return
    const pending = this.pending(scope)
    if (!pending.length) return
    const resolveMessages = (session: RelaySessionLike): OutboxRecord[] => {
      const router = session.whenIdle && session.channel
        ? this.options.store.getRouterSession(session.channel.surface, session.channel.clientSessionId) : undefined
      const busy = router !== undefined
        && router.status === 'active'
        && isNoWorkspace(router.workspaceDir) === isNoWorkspace(scope.workspace)
      return busy ? pending.filter(item => item.immediate) : pending
    }
    const buildData = (session: RelaySessionLike, messages: readonly OutboxRecord[]) => {
      const titleByTicketId = new Map<string, string>()
      for (const m of messages) {
        if (!m.ticketId) continue
        const ticketRow = this.options.store.getTicketIndex(m.ticketId)
        if (ticketRow?.title) titleByTicketId.set(m.ticketId, ticketRow.title)
      }
      return {
        text: formatCoalescedOutboxText(messages, undefined, titleByTicketId),
        items: messages.map(m => {
          const ticketRow = m.ticketId ? this.options.store.getTicketIndex(m.ticketId) : undefined
          return {
            id: m.id,
            kind: m.kind,
            ticketId: session.whenIdle && m.ticketId ? ticketRow?.id ?? m.ticketId : m.ticketId ?? null,
            title: ticketRow?.title ?? null,
            workspace: m.channel.address.workspace ?? scope.workspace,
            text: m.text,
          }
        }),
      }
    }
    const targets: Array<{ session: RelaySessionLike; client: ServerResponse; messages: OutboxRecord[] }> = []
    for (const session of [...sessions].reverse()) {
      const messages = resolveMessages(session)
      if (!messages.length) continue
      for (const client of [...session.sseClients].reverse()) {
        if (client.writableEnded || client.destroyed) {
          session.sseClients.delete(client)
          continue
        }
        targets.push({ session, client, messages })
      }
    }
    if (!targets.length) return

    const explicitTarget = targets.find(t => t.session.requireOutboxAck)
    if (explicitTarget) {
      const { session, client, messages } = explicitTarget
      const available = messages.filter(item => !this.inFlight.has(item.id))
      if (!available.length) return
      const data = buildData(session, available)
      const ackId = this.reserve(
        scope,
        available,
        session.whenIdle ? Math.max(120_000, this.ackTimeoutMs) : this.ackTimeoutMs,
        session.whenIdle ? 'inbox' : 'sse',
      )
      const release = () => {
        session.sseClients.delete(client)
        this.release(ackId)
      }
      const attempt = this.attempts.get(ackId)!
      attempt.detach = () => client.off?.('close', release)
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level: 'info', data: { ...data, ackId } },
      })
      try {
        client.once?.('close', release)
        client.write(`event: message\ndata: ${payload}\n\n`, err => {
          if (err || client.destroyed) release()
        })
      } catch {
        release()
        client.destroy()
      }
      return
    }

    const ackId = this.reserve(scope, pending, this.ackTimeoutMs)
    let confirmed = false
    const cleanups: Array<() => void> = []
    const attempt = this.attempts.get(ackId)!
    attempt.detach = () => {
      for (const fn of cleanups) fn()
    }
    let remaining = targets.length
    const onClientFail = (session: RelaySessionLike, client: ServerResponse) => {
      session.sseClients.delete(client)
      remaining--
      if (!confirmed && remaining <= 0) this.release(ackId)
    }
    for (const { session, client, messages } of targets) {
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level: 'info', data: buildData(session, messages) },
      })
      const onClose = () => onClientFail(session, client)
      cleanups.push(() => client.off?.('close', onClose))
      try {
        client.once?.('close', onClose)
        client.write(`event: message\ndata: ${payload}\n\n`, err => {
          if (err || client.destroyed) {
            onClientFail(session, client)
            return
          }
          if (!confirmed) {
            confirmed = true
            this.confirm(ackId)
          }
        })
      } catch {
        onClientFail(session, client)
        client.destroy()
      }
    }
  }

  flushPendingForSession(session: RelaySessionLike): void {
    if (!session.channel || !session.sseClients.size || !session.defaultWorkspace) return
    const scope = {
      source: 'local:' + session.channel.surface,
      thread: session.channel.clientSessionId,
      workspace: outboxWorkspace(session.defaultWorkspace),
    }
    this.clearChannelDebounce(scope)
    this.emitSseMessages([session], scope)
  }

  private clearChannelDebounce({ source, thread, workspace }: OutboxScope): void {
    const channelKey = JSON.stringify([source, thread, workspace])
    const timer = this.debounceTimers.get(channelKey)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(channelKey)
    }
    this.debounceIds.delete(channelKey)
  }

  consumeForHeartbeat(
    surface: PoolKey,
    clientSessionId: string,
    idByCoreId: ReadonlyMap<string, string>,
    workspace: string,
    delivery: 'explicit' | ServerResponse = 'explicit',
    options?: {
      readonly allowedTicketIds?: ReadonlySet<string>
      readonly requireOwnedTicket?: boolean
      readonly titleByTicketId?: ReadonlyMap<string, string>
      readonly untruncated?: boolean | 'inline_only'
    },
  ): HeartbeatOutboxItem[] {
    if (!workspace) return []
    const normalizedWorkspace = outboxWorkspace(workspace)
    const scope = { source: 'local:' + surface, thread: clientSessionId, workspace: normalizedWorkspace }
    this.clearChannelDebounce(scope)
    let items = this.pending(scope)
    if (options?.allowedTicketIds) {
      items = items.filter(item => {
        if (!item.ticketId) return !options.requireOwnedTicket
        const publicId = idByCoreId.get(item.ticketId) ?? item.ticketId
        if (options.allowedTicketIds!.has(item.ticketId) || options.allowedTicketIds!.has(publicId)) {
          return true
        }
        if (options.requireOwnedTicket) return false
        const ticketRow = this.options.store.getTicketIndex(item.ticketId) ?? this.options.store.getTicketIndex(publicId)
        if (!ticketRow) return true
        return ticketRow.surface === surface
          && ticketRow.clientSessionId === clientSessionId
          && outboxWorkspace(ticketRow.workspaceDir) === normalizedWorkspace
      })
    }
    if (!items.length) return []
    const ackId = this.reserve(scope, items, this.ackTimeoutMs, 'heartbeat')
    if (delivery !== 'explicit') {
      delivery.once('finish', () => this.confirm(ackId))
      delivery.once('close', () => this.release(ackId, 'stream_closed'))
    }
    if (items.length <= MAX_INLINE_HEARTBEAT_ITEMS) {
      return items.map(item => {
        const ticketId = item.ticketId ? (idByCoreId.get(item.ticketId) ?? item.ticketId) : null
        const title = ticketId ? (options?.titleByTicketId?.get(ticketId) ?? this.options.store.getTicketIndex(ticketId)?.title ?? null) : null
        return {
          id: item.id,
          ackId,
          kind: item.kind,
          ticketId,
          ...(title ? { title } : {}),
          workspace: normalizedWorkspace,
          text: options?.untruncated ? item.text : truncateText(item.text, 260),
        }
      })
    }
    const itemRefs = items.map(m => ({
      id: m.id,
      ticketId: m.ticketId ? (idByCoreId.get(m.ticketId) ?? m.ticketId) : null,
      kind: m.kind,
    }))
    const ticketIds = [...new Set(itemRefs.flatMap(r => (r.ticketId ? [r.ticketId] : [])))]
    return [{
      id: items.at(-1)!.id,
      ackId,
      ids: items.map(m => m.id),
      ticketIds,
      workspace: normalizedWorkspace,
      itemRefs,
      kind: 'reply',
      ticketId: null,
      text: options?.untruncated === true
        ? items.map(m => {
            const ticketId = m.ticketId ? (idByCoreId.get(m.ticketId) ?? m.ticketId) : null
            const title = ticketId ? (options?.titleByTicketId?.get(ticketId) ?? this.options.store.getTicketIndex(ticketId)?.title ?? null) : null
            return `- ${title ? `${title}: ` : (ticketId ? `[${ticketId}] ` : '')}${m.text}`
          }).join('\n')
        : truncateText(formatCoalescedOutboxText(items, idByCoreId, options?.titleByTicketId), 1200) + ' (更多回执详情可在 Super Agent 面板「回执」页签查看)',
    }]
  }

  recordAgyAppEndpoint(surface: PoolKey, clientSessionId: string, raw: unknown): void {
    if (surface !== 'agy-app' || !clientSessionId || typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
    const obj = raw as Record<string, unknown>
    const rawAddr = typeof obj.address === 'string' ? obj.address.trim() : ''
    const csrfToken = typeof obj.csrfToken === 'string' ? obj.csrfToken.trim() : ''
    if (!rawAddr || !csrfToken || !isLoopbackLsAddress(rawAddr)) return
    try {
      const address = normalizeLoopbackLsBaseUrl(rawAddr)
      this.agyAppWindowEndpoints.set(`${surface}\0${clientSessionId}`, { address, csrfToken })
    } catch {}
  }

  private purgeExpiredPushClaims(now = Date.now()): void {
    for (const [nonce, claim] of this.pendingPushClaims) {
      if (claim.expiresAt <= now) {
        this.pendingPushClaims.delete(nonce)
      }
    }
  }

  consumePushClaim(input: {
    readonly nonce?: string
    readonly surface: PoolKey
    readonly clientSessionId: string
    readonly normalizedWorkspace?: string
  }): PushClaimConsumeResult {
    this.purgeExpiredPushClaims()
    const normalizedWs = input.normalizedWorkspace ? outboxWorkspace(input.normalizedWorkspace) : ''
    const matchesClaim = (candidate: { surface: PoolKey; clientSessionId: string; workspace: string; acks: readonly { workspace: string }[] }) => {
      const wsOk = !normalizedWs
        || outboxWorkspace(candidate.workspace) === normalizedWs
        || candidate.acks.some(a => outboxWorkspace(a.workspace) === normalizedWs)
      return candidate.surface === input.surface && candidate.clientSessionId === input.clientSessionId && wsOk
    }
    const rawNonce = input.nonce?.trim().toLowerCase() ?? ''
    let claimKey = rawNonce
    let claim = rawNonce ? this.pendingPushClaims.get(rawNonce) : undefined
    if (rawNonce) {
      if (!claim) {
        return { status: 'not_found', error: '回执凭证不存在或已过期' }
      }
      if (!matchesClaim(claim)) {
        return { status: 'forbidden', error: '回执凭证不属于当前会话' }
      }
    } else {
      for (const [k, candidate] of this.pendingPushClaims.entries()) {
        if (matchesClaim(candidate)) {
          claimKey = k
          claim = candidate
          break
        }
      }
      if (!claim) {
        return { status: 'not_found', error: '回执凭证不存在或已过期' }
      }
    }
    this.pendingPushClaims.delete(claimKey)
    return {
      status: 'ok',
      claim: {
        markdown: claim.markdown,
        ackIds: claim.ackIds,
        acks: claim.acks,
      },
    }
  }

  private scheduleAgyAppIdleRetry(): void {
    if (this.stopped || this.agyAppIdleRetryTimer) return
    this.agyAppIdleRetryTimer = setTimeout(() => {
      this.agyAppIdleRetryTimer = null
      if (!this.stopped) this.scheduleAgyAppIdlePushes()
    }, this.idlePushRetryMs)
    this.agyAppIdleRetryTimer.unref?.()
  }

  scheduleAgyAppIdlePushes(): void {
    if (this.stopped) return
    const grouped = new Map<string, { readonly clientSessionId: string; readonly workspace: string; urgent: boolean }>()
    for (const item of this.options.store.listOutbox('pending')) {
      if (item.channel.source !== 'local:agy-app') continue
      const clientSessionId = item.channel.thread?.trim()
      const workspace = item.channel.address.workspace?.trim()
      if (!clientSessionId || !workspace) continue
      const key = `${clientSessionId}\0${outboxWorkspace(workspace)}`
      const isUrgent = item.immediate === true || item.kind === 'reply' || item.id.startsWith('router-async:')
        || item.text.includes('kind=approval') || item.text.includes('kind=question')
      const existing = grouped.get(key)
      if (existing) {
        if (isUrgent) existing.urgent = true
      } else {
        grouped.set(key, { clientSessionId, workspace, urgent: isUrgent })
      }
    }
    for (const [key, entry] of grouped) {
      const configured = this.agyAppPushCoalesceMs
      const delayMs = configured !== undefined
        ? configured
        : (this.options.coalesceMs <= 0 ? 0 : (entry.urgent ? 500 : 2_500))
      if (delayMs <= 0) {
        const pendingTimer = this.agyAppPushTimers.get(key)
        if (pendingTimer) {
          clearTimeout(pendingTimer)
          this.agyAppPushTimers.delete(key)
          this.agyAppPushUrgencies.delete(key)
        }
        void this.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: entry.clientSessionId }, entry.workspace).catch(() => {})
        continue
      }
      const prevUrgent = this.agyAppPushUrgencies.get(key) === true
      if (this.agyAppPushTimers.has(key) && (!entry.urgent || prevUrgent)) continue
      const prevTimer = this.agyAppPushTimers.get(key)
      if (prevTimer) clearTimeout(prevTimer)
      this.agyAppPushUrgencies.set(key, entry.urgent)
      const timer = setTimeout(() => {
        this.agyAppPushTimers.delete(key)
        this.agyAppPushUrgencies.delete(key)
        if (!this.stopped) {
          void this.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: entry.clientSessionId }, entry.workspace).catch(() => {})
        }
      }, delayMs)
      timer.unref?.()
      this.agyAppPushTimers.set(key, timer)
    }
  }

  async pushAgyAppOutboxIfIdle(channel: ChannelContext, workspace: string): Promise<void> {
    if (channel.surface !== 'agy-app' || this.stopped) return
    const normalizedWs = outboxWorkspace(workspace)
    const key = `${channel.clientSessionId}\0${normalizedWs}`
    if (this.pushInFlightKeys.has(key)) return
    this.purgeExpiredPushClaims()
    for (const claim of this.pendingPushClaims.values()) {
      if (
        claim.surface === 'agy-app'
        && claim.clientSessionId === channel.clientSessionId
        && outboxWorkspace(claim.workspace) === normalizedWs
      ) {
        return
      }
    }
    const endpoint = this.agyAppWindowEndpoints.get(`${channel.surface}\0${channel.clientSessionId}`)
      ?? (this.agyAppEndpointPath ? loadAgyAppEndpointInfo(this.agyAppEndpointPath) : null)
    if (!endpoint || !endpoint.address || !endpoint.csrfToken) return
    if (!this.options.store.pendingOutbox({ source: 'local:agy-app', thread: channel.clientSessionId, workspace: normalizedWs }).length) {
      return
    }
    const winSession = this.options.store.getRouterSession('agy-app', channel.clientSessionId)
    if (winSession?.status === 'active') {
      this.scheduleAgyAppIdleRetry()
      return
    }
    this.pushInFlightKeys.add(key)
    let reservedAckIds: string[] = []
    let createdNonce: string | null = null
    try {
      const idleState = await this.agyAppPushTransport.probeConversationIdle(endpoint, channel.clientSessionId)
      if (!idleState.ok || !idleState.idle) {
        this.scheduleAgyAppIdleRetry()
        return
      }
      const allIndexRows = this.options.store.listTicketIndices()
      const idByCoreId = new Map(allIndexRows.map(t => [t.coreId, t.id]))
      const titleByTicketId = new Map(allIndexRows.map(t => [t.id, t.title]))
      const items = this.consumeForHeartbeat(
        'agy-app',
        channel.clientSessionId,
        idByCoreId,
        workspace,
        'explicit',
        { titleByTicketId, untruncated: true },
      )
      if (!items.length) return
      reservedAckIds = [...new Set(items.map(item => item.ackId))]
      const acks = reservedAckIds.map(ackId => ({ workspace: normalizedWs, ackId }))
      const blocks = items.map(item => {
        const ids = Array.isArray(item.ticketIds) && item.ticketIds.length > 0
          ? item.ticketIds
          : (item.ticketId ? [item.ticketId] : [])
        const rawTitle = item.title?.trim() ?? ''
        const leadHeading = rawTitle
          ? `**${rawTitle}**`
          : (ids.length > 0 ? `**[${ids.join(', ')}]**` : '')
        const formatted = formatReceiptBody(item.text, rawTitle)
        if (!leadHeading) return `${formatted.text}${formatted.hint}`
        if (formatted.text.includes('\n')) return `${leadHeading}\n\n${formatted.text}${formatted.hint}`
        return `${leadHeading}：${formatted.text}${formatted.hint}`
      })
      const markdown = blocks.length === 1
        ? `**[后台回执]**\n\n${blocks[0]}`
        : `**[后台回执]**\n\n${blocks.join('\n\n---\n\n')}`
      const nonce = randomBytes(6).toString('hex')
      createdNonce = nonce
      this.pendingPushClaims.set(nonce, {
        surface: 'agy-app',
        clientSessionId: channel.clientSessionId,
        workspace: normalizedWs,
        acks,
        ackIds: reservedAckIds,
        markdown,
        expiresAt: Date.now() + this.pushClaimTtlMs,
      })
      const pushed = await this.agyAppPushTransport.sendSyncTrigger(endpoint, channel.clientSessionId, SYNC_TRIGGER_TEXT)
      if (!pushed) {
        this.pendingPushClaims.delete(nonce)
        this.releaseAttempts(reservedAckIds, 'agy_push_failed')
      }
    } catch {
      if (createdNonce) this.pendingPushClaims.delete(createdNonce)
      if (reservedAckIds.length > 0) this.releaseAttempts(reservedAckIds, 'agy_push_error')
    } finally {
      this.pushInFlightKeys.delete(key)
    }
  }

  drainOutbox(): void {
    const pending = this.options.store.listOutbox('pending')
    for (const item of pending) {
      if (this.inFlight.has(item.id)) continue
      const { source, thread, address: { workspace } } = item.channel
      if (!workspace) continue
      const scope = { source, thread, workspace }
      const sessions = this.findOnlineSessions(scope)
      if (!sessions.length) continue

      if (item.immediate) {
        this.emitSseMessages(sessions, { ...scope, ids: [item.id] })
        continue
      }
      const channelKey = JSON.stringify([source, thread, workspace])
      const bucket = this.debounceIds.get(channelKey) ?? new Set<string>()
      bucket.add(item.id)
      this.debounceIds.set(channelKey, bucket)
      if (!this.debounceTimers.has(channelKey)) {
        const timer = setTimeout(() => {
          this.debounceTimers.delete(channelKey)
          this.debounceIds.delete(channelKey)
          this.emitSseMessages(this.findOnlineSessions(scope), { ...scope, ids: [...bucket] })
        }, this.options.coalesceMs)
        this.debounceTimers.set(channelKey, timer)
      }
    }
    if (!this.stopped) this.scheduleAgyAppIdlePushes()
  }

  notifyDesktop(title: string, subtitle: string, message: string): void {
    if (!this.options.notificationsEnabled) return
    if (process.env.SA_DISABLE_NOTIFICATIONS === '1') return
    if (this.options.desktopNotifier) {
      try {
        this.options.desktopNotifier({ title, subtitle, message })
      } catch {}
      return
    }
    if (process.platform !== 'darwin') return
    try {
      execFile(
        'osascript',
        [
          '-e',
          'on run argv\ndisplay notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)\nend run',
          title,
          subtitle,
          message,
        ],
        { timeout: 2000 },
        () => {},
      )
    } catch {}
  }

  stop(): void {
    this.stopped = true
    if (this.agyAppIdleRetryTimer) {
      clearTimeout(this.agyAppIdleRetryTimer)
      this.agyAppIdleRetryTimer = null
    }
    for (const timer of this.agyAppPushTimers.values()) clearTimeout(timer)
    this.agyAppPushTimers.clear()
    this.agyAppPushUrgencies.clear()
    this.pendingPushClaims.clear()
    this.pushInFlightKeys.clear()
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    for (const ackId of this.attempts.keys()) this.release(ackId)
    this.debounceTimers.clear()
    this.debounceIds.clear()
  }
}
