/** @author Pjh 隔离试修显式预授权规则（限定目录、来源、操作范围、有效期、最大次数与即时撤回）。 */
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { canonicalPath, isPathInsideOrSame } from './paths.ts'
import type { Store } from './store.ts'

export interface TrialPreauthRule {
  readonly id: string
  readonly workspace: string
  readonly allowedSources: readonly string[]
  readonly maxTrials: number
  readonly usedTrials: number
  readonly expiresAt: string
  readonly revokedAt: string | null
  readonly createdAt: string
  readonly note: string | null
}

function canonicalDir(dir: string): string {
  if (!isAbsolute(dir)) throw new Error('预授权目录必须为绝对路径')
  return canonicalPath(dir)
}

function validUtc(iso: string): string {
  const normalized = iso.trim().replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z')
  if (!Number.isFinite(Date.parse(normalized)) || new Date(normalized).toISOString() !== normalized) {
    throw new Error('预授权 expiresAt 必须是有效的 UTC ISO 时间')
  }
  return normalized
}

export function grantTrialPreauth(
  store: Store,
  input: {
    readonly id?: string
    readonly workspace: string
    readonly allowedSources: readonly string[]
    readonly maxTrials: number
    readonly expiresAt: string
    readonly note?: string
  },
  nowIso = new Date().toISOString(),
): TrialPreauthRule {
  const workspace = canonicalDir(input.workspace)
  const allowedSources = [...new Set(input.allowedSources.map(s => s.trim()).filter(Boolean))]
  if (!allowedSources.length) throw new Error('预授权必须指定至少一个 allowedSources')
  if (!Number.isSafeInteger(input.maxTrials) || input.maxTrials < 1 || input.maxTrials > 50) {
    throw new Error('预授权 maxTrials 须为 1–50 的整数')
  }
  const expiresAt = validUtc(input.expiresAt)
  if (Date.parse(expiresAt) <= Date.parse(nowIso)) {
    throw new Error('预授权有效期已过')
  }
  const id = input.id?.trim() || `preauth-${randomUUID().slice(0, 8)}`
  if (store.getDoc<TrialPreauthRule>('trial_preauth', id)) {
    throw new Error(`预授权规则 ${id} 已存在，禁止覆盖或重置额度`)
  }
  const rule: TrialPreauthRule = {
    id,
    workspace,
    allowedSources,
    maxTrials: input.maxTrials,
    usedTrials: 0,
    expiresAt,
    revokedAt: null,
    createdAt: nowIso,
    note: input.note?.trim() || null,
  }
  store.saveDoc('trial_preauth', rule.id, rule)
  return rule
}

export function listTrialPreauths(store: Store): TrialPreauthRule[] {
  const rows = store.db.prepare("SELECT value FROM sa_aggregate WHERE kind='trial_preauth' ORDER BY id").all()
  return rows.map(row => JSON.parse(String(row.value)) as TrialPreauthRule)
}

export function revokeTrialPreauth(store: Store, id: string, nowIso = new Date().toISOString()): TrialPreauthRule {
  const existing = store.getDoc<TrialPreauthRule>('trial_preauth', id)
  if (!existing) throw new Error(`找不到预授权规则: ${id}`)
  const updated: TrialPreauthRule = { ...existing, revokedAt: existing.revokedAt ?? nowIso }
  store.saveDoc('trial_preauth', id, updated)
  return updated
}

/** 原子核验并消费一次预授权额度。越界、错来源、过期、已撤回或超次数均硬拒。 */
export function consumeTrialPreauth(
  store: Store,
  input: { readonly id: string; readonly workspace: string; readonly source: string },
  nowIso = new Date().toISOString(),
): TrialPreauthRule {
  return store.atomic(() => {
    const rule = store.getDoc<TrialPreauthRule>('trial_preauth', input.id)
    if (!rule) throw new Error(`找不到预授权规则: ${input.id}`)
    if (rule.revokedAt) throw new Error(`预授权规则 ${rule.id} 已撤回`)
    if (Date.parse(rule.expiresAt) <= Date.parse(nowIso)) throw new Error(`预授权规则 ${rule.id} 已过期`)
    if (!rule.allowedSources.includes(input.source)) {
      throw new Error(`来源 ${input.source} 未在预授权规则 ${rule.id} 允许列表中`)
    }
    if (!isPathInsideOrSame(canonicalDir(input.workspace), rule.workspace)) {
      throw new Error(`工作区超出预授权规则 ${rule.id} 范围`)
    }
    if (rule.usedTrials >= rule.maxTrials) {
      throw new Error(`预授权规则 ${rule.id} 已达到最大试修次数 (${rule.maxTrials})`)
    }
    const next: TrialPreauthRule = { ...rule, usedTrials: rule.usedTrials + 1 }
    store.saveDoc('trial_preauth', rule.id, next)
    return next
  })
}
