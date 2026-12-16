/** @author Pjh */
import type { RoleModel } from './contracts.ts'
import type { Store } from './store.ts'

export type FailureClass =
  | 'rate_limit'
  | 'launch_error'
  | 'async_error'
  | 'delivery_error'
  | 'gate_reject'
  | 'unknown_execution_state'

export interface AdmissionCooldownRecord {
  readonly key: string
  readonly adapter: string
  readonly account: string
  readonly model: string
  readonly failureClass: FailureClass
  readonly reason: string
  readonly retryAt: string
  readonly retryAtMs: number
  readonly retryAtKnown: boolean
  readonly hitCount: number
  readonly updatedAt: string
}

export interface TicketDegradationRecord {
  readonly ticketId: string
  readonly requestedModel: string | null
  readonly selectedModel: string | null
  readonly reason: string
  readonly at: string
}

const COOLDOWN_DOC_KIND = 'admission_cooldown'
const DEGRADATION_DOC_KIND = 'ticket_degradation'
const MAX_DEFAULT_BACKOFF_MS = 15 * 60_000

export function parseRetryAfterMs(message: string, headerValue?: string | null): number | null {
  const sources = [headerValue ?? '', message].filter(Boolean)
  for (const text of sources) {
    const resetsMatch = /resets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text)
    if (resetsMatch) {
      let totalMs = 0
      const partRe = /(\d+)\s*([dhms])/gi
      let m: RegExpExecArray | null
      while ((m = partRe.exec(resetsMatch[1]!)) !== null) {
        const value = Number(m[1])
        const unit = m[2]!.toLowerCase()
        if (unit === 'd') totalMs += value * 86_400_000
        else if (unit === 'h') totalMs += value * 3_600_000
        else if (unit === 'm') totalMs += value * 60_000
        else if (unit === 's') totalMs += value * 1_000
      }
      if (totalMs > 0) return totalMs
    }
    const secMatch = /(?:retry[- ]?after|try\s+again\s+in)\s+(\d+)\s*(?:s|sec|seconds?)?/i.exec(text)
    if (secMatch) {
      const sec = Number(secMatch[1])
      if (Number.isFinite(sec) && sec > 0) return sec * 1_000
    }
    const minMatch = /(?:retry[- ]?after|try\s+again\s+in)\s+(\d+)\s*(?:m|min|minutes?)/i.exec(text)
    if (minMatch) {
      const min = Number(minMatch[1])
      if (Number.isFinite(min) && min > 0) return min * 60_000
    }
  }
  if (headerValue && headerValue.trim()) {
    const asNumber = Number(headerValue.trim())
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber * 1_000
    const asDate = Date.parse(headerValue.trim())
    if (Number.isFinite(asDate) && asDate > Date.now()) return asDate - Date.now()
  }
  return null
}

export function buildAdmissionKey(
  adapter: string,
  account?: string | null,
  model?: string | null,
): string {
  const normAccount = account?.trim() || 'default'
  const normModel = model?.trim() || 'default'
  return `${adapter}::${normAccount}::${normModel}`
}

export function getActiveCooldown(
  store: Store,
  key: string,
  nowMs: number,
): AdmissionCooldownRecord | null {
  const existing = store.getDoc<AdmissionCooldownRecord>(COOLDOWN_DOC_KIND, key)
  if (!existing) return null
  if (existing.retryAtMs > nowMs) return existing
  return null
}

export function recordAdmissionFailure(
  store: Store,
  input: {
    readonly adapter: string
    readonly account?: string | null
    readonly model?: string | null
    readonly failureClass: FailureClass
    readonly message: string
    readonly retryAfterMs?: number | null
    readonly defaultBackoffMs: number
    readonly nowMs: number
  },
): AdmissionCooldownRecord | null {
  const model = input.model?.trim()
  if (!model) return null
  const account = input.account?.trim() || 'default'
  const key = buildAdmissionKey(input.adapter, account, model)
  const previous = store.getDoc<AdmissionCooldownRecord>(COOLDOWN_DOC_KIND, key)
  const activeHits = previous && previous.retryAtMs + 60_000 > input.nowMs ? previous.hitCount : 0
  const hitCount = activeHits + 1
  const parsedMs = input.retryAfterMs && input.retryAfterMs > 0
    ? input.retryAfterMs
    : parseRetryAfterMs(input.message)
  const retryAtKnown = parsedMs !== null
  const backoffMs = parsedMs ?? Math.min(
    MAX_DEFAULT_BACKOFF_MS,
    Math.max(1_000, input.defaultBackoffMs) * (2 ** Math.min(hitCount - 1, 6)),
  )
  const retryAtMs = Math.max(previous?.retryAtMs ?? 0, input.nowMs + backoffMs)
  const record: AdmissionCooldownRecord = {
    key,
    adapter: input.adapter,
    account,
    model,
    failureClass: input.failureClass,
    reason: input.message.trim().slice(0, 240) || input.failureClass,
    retryAt: new Date(retryAtMs).toISOString(),
    retryAtMs,
    retryAtKnown,
    hitCount,
    updatedAt: new Date(input.nowMs).toISOString(),
  }
  store.saveDoc(COOLDOWN_DOC_KIND, key, record)
  return record
}

export type DispatchAdmissionResult =
  | {
      readonly admitted: true
      readonly requestedModel: string | null
      readonly selectedModel: string | null
      readonly roleModel: RoleModel
      readonly degraded: boolean
      readonly degradeReason: string | null
      readonly retryAt: string | null
      readonly retryAtKnown?: boolean
    }
  | {
      readonly admitted: false
      readonly requestedModel: string | null
      readonly retryAt: string | null
      readonly retryAtKnown: boolean
      readonly retryAtMs: number
      readonly reason: string
    }

function isSameProviderFamily(primary: RoleModel, fallback: RoleModel): boolean {
  if (!primary.provider || !fallback.provider) return true
  return primary.provider.trim().toLowerCase() === fallback.provider.trim().toLowerCase()
}

function formatCooldownDenied(requestedModel: string | null, cooldown: AdmissionCooldownRecord, prefix?: string): {
  readonly admitted: false
  readonly requestedModel: string | null
  readonly retryAt: string | null
  readonly retryAtKnown: boolean
  readonly retryAtMs: number
  readonly reason: string
} {
  const known = cooldown.retryAtKnown !== false
  const retryAt = known ? cooldown.retryAt : null
  const modelLabel = requestedModel ?? 'default'
  let detail: string
  if (prefix) {
    detail = `${prefix} (${cooldown.reason})`
  } else if (known) {
    detail = `模型 ${modelLabel} 处于配额冷却中，恢复时间 ${cooldown.retryAt}`
  } else {
    detail = `模型 ${modelLabel} 处于配额冷却中（宿主未返回具体重试时间，暂缓派发）`
  }
  return {
    admitted: false,
    requestedModel,
    retryAt,
    retryAtKnown: known,
    retryAtMs: cooldown.retryAtMs,
    reason: detail,
  }
}

export function selectModelForDispatch(
  store: Store,
  input: {
    readonly ticketId: string
    readonly adapter: string
    readonly account?: string | null
    readonly roleModel: RoleModel
    readonly locked?: boolean
    readonly nowMs: number
    readonly commit?: boolean
  },
): DispatchAdmissionResult {
  const requestedModel = input.roleModel.model?.trim() || null
  if (!requestedModel) {
    return {
      admitted: true,
      requestedModel: null,
      selectedModel: null,
      roleModel: input.roleModel,
      degraded: false,
      degradeReason: null,
      retryAt: null,
    }
  }
  const primaryKey = buildAdmissionKey(input.adapter, input.account, requestedModel)
  const primaryCooldown = getActiveCooldown(store, primaryKey, input.nowMs)

  if (!primaryCooldown) {
    return {
      admitted: true,
      requestedModel,
      selectedModel: requestedModel,
      roleModel: input.roleModel,
      degraded: false,
      degradeReason: null,
      retryAt: null,
    }
  }

  if (input.locked) {
    return formatCooldownDenied(
      requestedModel,
      primaryCooldown,
      primaryCooldown.retryAtKnown !== false
        ? `锁定模型 ${requestedModel} 处于配额冷却中，禁止降级，恢复时间 ${primaryCooldown.retryAt}`
        : `锁定模型 ${requestedModel} 处于配额冷却中，禁止降级（宿主未返回具体重试时间）`,
    )
  }

  const priorDegradation = store.getDoc<TicketDegradationRecord>(DEGRADATION_DOC_KIND, input.ticketId)
  if (priorDegradation) {
    const fbKey = buildAdmissionKey(input.adapter, input.account, priorDegradation.selectedModel)
    const fbCooldown = getActiveCooldown(store, fbKey, input.nowMs)
    if (!fbCooldown && priorDegradation.selectedModel) {
      const matched = (input.roleModel.fallbacks ?? []).find(fb => (fb.model?.trim() || null) === priorDegradation.selectedModel)
      if (matched) {
        return {
          admitted: true,
          requestedModel,
          selectedModel: priorDegradation.selectedModel,
          roleModel: matched,
          degraded: true,
          degradeReason: priorDegradation.reason,
          retryAt: primaryCooldown.retryAtKnown !== false ? primaryCooldown.retryAt : null,
          retryAtKnown: primaryCooldown.retryAtKnown !== false,
        }
      }
    }
    return formatCooldownDenied(requestedModel, fbCooldown ?? primaryCooldown, '主模型与备用模型均处于配额冷却')
  }

  for (const fb of input.roleModel.fallbacks ?? []) {
    const fbModel = fb.model?.trim() || null
    if (!fbModel || fbModel === requestedModel) continue
    if (!isSameProviderFamily(input.roleModel, fb)) continue
    const fbKey = buildAdmissionKey(input.adapter, input.account, fbModel)
    if (getActiveCooldown(store, fbKey, input.nowMs)) continue
    const degradeReason = `主模型 ${requestedModel ?? 'default'} 冷却中 (${primaryCooldown.reason})，降级至 ${fbModel}`
    if (input.commit !== false) {
      store.saveDoc(DEGRADATION_DOC_KIND, input.ticketId, {
        ticketId: input.ticketId,
        requestedModel,
        selectedModel: fbModel,
        reason: degradeReason,
        at: new Date(input.nowMs).toISOString(),
      } satisfies TicketDegradationRecord)
    }
    return {
      admitted: true,
      requestedModel,
      selectedModel: fbModel,
      roleModel: fb,
      degraded: true,
      degradeReason,
      retryAt: primaryCooldown.retryAtKnown !== false ? primaryCooldown.retryAt : null,
      retryAtKnown: primaryCooldown.retryAtKnown !== false,
    }
  }

  return formatCooldownDenied(requestedModel, primaryCooldown)
}
