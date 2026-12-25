/** @author Pjh */
import {
  isPoolKey, type AccessMode, type AgentRole, type RateLimitContext, type RateLimitDecision,
  type RateLimitEvidence, type ReasoningEffort, type RoleModel, type SurfacePoolConfig, type TaskModelPolicy,
} from './contracts.ts'
import { extractEffortFromModelName } from './model-evidence.ts'

export type TaskComplexity = 'simple' | 'standard' | 'complex'

export const RECOMMENDED_AGY_TASK_MODELS: Readonly<Required<TaskModelPolicy>> = {
  simple: { model: 'gemini-helium-high' },
  standard: { model: 'gemini-4-neon-high' },
  complex: { model: 'gemini-4-neon-high' },
  analysis: { model: 'gemini-4-carbon-high' },
}

export function resolvePoolRoleModel(input: {
  readonly role: AgentRole
  readonly accessMode: AccessMode
  readonly complexity: TaskComplexity
  readonly roles: SurfacePoolConfig['roles']
  readonly taskModels?: TaskModelPolicy
}): RoleModel {
  const { role, accessMode, complexity, roles, taskModels } = input
  if (role === 'router') return roles.router
  if (role === 'watchdog') return roles.watchdog
  if (role === 'reviewer') {
    if (roles.reviewer?.model?.trim()) return roles.reviewer
    if (taskModels?.analysis?.model?.trim()) return taskModels.analysis
    return roles.worker
  }
  if (!taskModels) return roles.worker
  const inheritWorkerDefaults = (candidate: RoleModel): RoleModel => ({
    ...candidate,
    ...(candidate.provider === undefined && roles.worker.provider !== undefined ? { provider: roles.worker.provider } : {}),
    ...(candidate.fallbacks === undefined && roles.worker.fallbacks ? { fallbacks: roles.worker.fallbacks } : {}),
  })
  if (accessMode === 'live_read' && complexity === 'complex' && taskModels.analysis?.model?.trim()) {
    return inheritWorkerDefaults(taskModels.analysis)
  }
  const byComplexity = taskModels[complexity]
  if (byComplexity?.model?.trim()) return inheritWorkerDefaults(byComplexity)
  return roles.worker
}

export interface ModelRoutingRequest {
  readonly role: AgentRole
  readonly complexity: TaskComplexity
  readonly baseModel: RoleModel
  readonly fallbackModels?: readonly RoleModel[]
  readonly locked?: boolean
  readonly failedAttempts?: number
  readonly failure?: {
    readonly kind: 'rate_limit'
    readonly context: RateLimitContext
    readonly evidence: unknown
  }
  readonly spentTokens?: number | null
  readonly budgetTokens?: number | null
}

export interface ModelRoutingDecision {
  readonly allowed: boolean
  readonly rateLimit?: RateLimitDecision
  readonly selected: RoleModel
  readonly reasoningEffort: ReasoningEffort | undefined
  readonly degraded: boolean
  readonly reason: string
}

function parseEvidence(raw: unknown): RateLimitEvidence | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || !('poolKey' in raw) || !isPoolKey(raw.poolKey)
    || !('model' in raw) || typeof raw.model !== 'string' || !raw.model.trim() || raw.model !== raw.model.trim()
    || !('independentQuota' in raw) || typeof raw.independentQuota !== 'boolean'
    || !('modelConfirmed' in raw) || typeof raw.modelConfirmed !== 'boolean'
    || !('permittedMode' in raw) || (raw.permittedMode !== 'write' && raw.permittedMode !== 'live_read' && raw.permittedMode !== 'exclusive_exec')
    || !('remainingTokens' in raw) || typeof raw.remainingTokens !== 'number' || !Number.isSafeInteger(raw.remainingTokens)
    || !('requiredTokens' in raw) || typeof raw.requiredTokens !== 'number' || !Number.isSafeInteger(raw.requiredTokens)
  ) return null
  const provider = 'provider' in raw ? raw.provider : undefined
  if (provider !== undefined && (typeof provider !== 'string' || !provider.trim())) return null
  return {
    poolKey: raw.poolKey, model: raw.model, provider, independentQuota: raw.independentQuota,
    permittedMode: raw.permittedMode, modelConfirmed: raw.modelConfirmed,
    remainingTokens: raw.remainingTokens, requiredTokens: raw.requiredTokens,
  }
}

function decideRateLimit(req: ModelRoutingRequest, failure: NonNullable<ModelRoutingRequest['failure']>): RateLimitDecision {
  const evidence = parseEvidence(failure.evidence)
  const { poolKey, accessMode, source } = failure.context
  const deny = (reason: string): RateLimitDecision => ({ kind: 'backoff', reason, evidence })
  if (!evidence) return deny('缺少有效的降级证据')
  if (evidence.poolKey !== poolKey) return deny('候选模型不在同一宿主池')
  if (!evidence.independentQuota) return deny('未确认独立额度')
  if (evidence.permittedMode !== accessMode) return deny('当前权限不匹配')
  if (!evidence.modelConfirmed) return deny('候选模型配置未确认')
  const { requiredTokens, remainingTokens } = evidence
  const { budgetTokens, spentTokens } = req
  if (requiredTokens <= 0 || remainingTokens < requiredTokens
    || (budgetTokens != null && (!Number.isSafeInteger(budgetTokens) || budgetTokens < requiredTokens))
    || (spentTokens != null && (!Number.isSafeInteger(spentTokens) || spentTokens < 0
      || (budgetTokens != null && budgetTokens - spentTokens < requiredTokens)))) return deny('剩余预算不足或无效')
  const candidates = (req.fallbackModels ?? req.baseModel.fallbacks ?? []).filter(candidate =>
    candidate.model === evidence.model && candidate.provider === evidence.provider)
  const [selected] = candidates
  if (candidates.length !== 1 || !selected || !source.model?.trim() || source.model.trim() === selected.model) {
    return deny('无法确认唯一的备用模型配置')
  }
  return { kind: 'fallback', evidence, selected, reason: '已确认同池独立额度、权限、预算及备用配置，选择 ' + selected.model }
}

const COMPLEXITY_EFFORT: Readonly<Record<TaskComplexity, ReasoningEffort>> = {
  simple: 'low',
  standard: 'medium',
  complex: 'high',
}

function usesAutoThinkingLevel(model?: string | null): boolean {
  return typeof model === 'string' && /^gemini-pro-orchestrator(?:-|$)/i.test(model.trim())
}

function modelEncodesThinkingLevel(model?: string | null): boolean {
  return extractEffortFromModelName(model) !== null
}

export function selectRoleModel(req: ModelRoutingRequest): ModelRoutingDecision {
  if (req.failure?.kind === 'rate_limit') {
    if (req.locked) {
      const rateLimit: RateLimitDecision = {
        kind: 'backoff',
        reason: '显式模型已锁定，禁止降级，仅按冷却退避',
        evidence: null,
      }
      return {
        allowed: false,
        selected: req.failure.context.source,
        reasoningEffort: req.failure.context.source.reasoningEffort,
        degraded: false,
        reason: rateLimit.reason,
        rateLimit,
      }
    }
    const rateLimit = decideRateLimit(req, req.failure)
    const allowed = rateLimit.kind === 'fallback'
    const selected = allowed ? rateLimit.selected : req.failure.context.source
    return { allowed, selected, reasoningEffort: selected.reasoningEffort, degraded: allowed, reason: rateLimit.reason, rateLimit }
  }
  if (
    req.budgetTokens !== undefined && req.budgetTokens !== null
    && req.spentTokens !== undefined && req.spentTokens !== null
    && req.spentTokens >= req.budgetTokens
  ) {
    return {
      allowed: false,
      selected: req.baseModel,
      reasoningEffort: req.baseModel.reasoningEffort,
      degraded: false,
      reason: `已超出 Token 预算 (${req.spentTokens}/${req.budgetTokens})`,
    }
  }

  const failures = Math.max(0, req.failedAttempts ?? 0)
  const fallbacks = req.fallbackModels ?? []
  if (failures > 0 && fallbacks.length > 0 && !req.locked) {
    const idx = Math.min(failures - 1, fallbacks.length - 1)
    const chosen = fallbacks[idx]!
    const fallbackDefaultEffort = (usesAutoThinkingLevel(chosen.model) || modelEncodesThinkingLevel(chosen.model))
      ? undefined
      : COMPLEXITY_EFFORT[req.complexity]
    const fallbackEffort = chosen.reasoningEffort ?? fallbackDefaultEffort
    return {
      allowed: true,
      selected: fallbackEffort !== undefined ? { ...chosen, reasoningEffort: fallbackEffort } : { ...chosen },
      reasoningEffort: fallbackEffort,
      degraded: true,
      reason: `第 ${failures} 次失败后降级切换至备用配置`,
    }
  }

  let defaultEffort: ReasoningEffort | undefined
  if (!usesAutoThinkingLevel(req.baseModel.model) && !modelEncodesThinkingLevel(req.baseModel.model)) {
    defaultEffort = req.role === 'router' || req.role === 'watchdog' ? 'low' : COMPLEXITY_EFFORT[req.complexity]
  }
  const selectedEffort = req.baseModel.reasoningEffort ?? defaultEffort
  return {
    allowed: true,
    selected: selectedEffort !== undefined ? { ...req.baseModel, reasoningEffort: selectedEffort } : { ...req.baseModel },
    reasoningEffort: selectedEffort,
    degraded: false,
    reason: `按角色 ${req.role} 与复杂度 ${req.complexity} 选择`,
  }
}
