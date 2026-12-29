/** @author Pjh */
import {
  aggregateTokenUsage,
  isNoWorkspace,
  NO_WORKSPACE_SCOPE,
  subtractTokenUsage,
  type TokenUsageSummary,
} from './contracts.ts'
import type { TurnEnvelope } from './router/types.ts'
import type { Store } from './store.ts'

export const ROUTER_WORKSPACE_USAGE_KIND = 'router_workspace_usage'

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * 同一 (assignmentId, generation) 内单调合并 Token 用量：
 * 防止无 thinking_tokens 字段的转录轮询覆盖清零协议上报的 reasoningOutputTokens。
 */
export function mergeMonotonicTokenUsage(
  prev: TokenUsageSummary | null | undefined,
  next: TokenUsageSummary,
): TokenUsageSummary {
  if (!prev) return next
  return {
    ...next,
    cacheWriteInputTokens: Math.max(prev.cacheWriteInputTokens, next.cacheWriteInputTokens),
    reasoningOutputTokens: Math.max(prev.reasoningOutputTokens, next.reasoningOutputTokens),
    modelContextWindow: next.modelContextWindow ?? prev.modelContextWindow ?? null,
    costUsd: next.costUsd ?? prev.costUsd ?? null,
  }
}

/**
 * 提取 AGY ACP 协议载荷中的 Token 用量对象：
 * 同时兼容 session/prompt 返回体顶层 _meta.antigravity.turnUsage 与 session/update 内嵌 _meta.antigravity.turnUsage。
 */
export function extractAgyProtocolUsageCandidate(payload: unknown): unknown {
  const obj = asRecord(payload)
  const meta = asRecord(obj._meta)
  const update = asRecord(obj.update)
  const topAgyTurnUsage = asRecord(meta.antigravity).turnUsage
  const updateAgyTurnUsage = asRecord(asRecord(update._meta).antigravity).turnUsage
  return obj.tokenUsage ?? obj.usage ?? meta.usage ?? topAgyTurnUsage ?? updateAgyTurnUsage ?? update.usage ?? obj
}

/**
 * 计算单轮 Router 执行的 Token 增量并按规范化工作区聚合持久化。
 */
export function recordRouterScopedTokenUsage(
  store: Store,
  normalizeWorkspaceScope: (raw: string) => string,
  envelope: TurnEnvelope,
  usageBefore: TokenUsageSummary | null,
  usageAfter: TokenUsageSummary | null,
): TokenUsageSummary | null {
  const delta = subtractTokenUsage(usageAfter, usageBefore)
  if (!delta || delta.totalTokens <= 0) return null
  const workspaceKey = envelope.kind === 'window' && !isNoWorkspace(envelope.workspace)
    ? normalizeWorkspaceScope(envelope.workspace)
    : NO_WORKSPACE_SCOPE
  const existing = store.getDoc<TokenUsageSummary>(ROUTER_WORKSPACE_USAGE_KIND, workspaceKey) ?? null
  const merged = aggregateTokenUsage([existing, delta])
  if (!merged) return null
  store.saveDoc(ROUTER_WORKSPACE_USAGE_KIND, workspaceKey, merged)
  return merged
}

export function readRouterWorkspaceTokenUsage(
  store: Store,
  normalizedWorkspace: string,
): TokenUsageSummary | null {
  return store.getDoc<TokenUsageSummary>(ROUTER_WORKSPACE_USAGE_KIND, normalizedWorkspace) ?? null
}

/**
 * 读取按工作区切片的 Router Token 用量。
 * 传入 normalizedWorkspace 时严格仅返回该工作区键，禁止泄漏其他目录数据。
 */
export function listRouterWorkspaceTokenUsages(
  store: Store,
  normalizedWorkspace?: string,
): Record<string, TokenUsageSummary> {
  if (normalizedWorkspace !== undefined) {
    const found = readRouterWorkspaceTokenUsage(store, normalizedWorkspace)
    return found ? { [normalizedWorkspace]: found } : {}
  }
  const out: Record<string, TokenUsageSummary> = {}
  for (const { id, value } of store.listDocs<TokenUsageSummary>(ROUTER_WORKSPACE_USAGE_KIND)) {
    if (value && typeof value.totalTokens === 'number') {
      out[id] = value
    }
  }
  return out
}
