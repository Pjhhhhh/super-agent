/** @author Pjh 四角色多模型路由、复杂度分级、预算守卫与失败降级选择（零付费模型代号硬编码）。 */
import type { AgentRole, ReasoningEffort, RoleModel } from './contracts.ts'

export type TaskComplexity = 'simple' | 'standard' | 'complex'

export interface ModelRoutingRequest {
  readonly role: AgentRole
  readonly complexity: TaskComplexity
  readonly baseModel: RoleModel
  readonly fallbackModels?: readonly RoleModel[]
  readonly failedAttempts?: number
  readonly spentTokens?: number | null
  readonly budgetTokens?: number | null
}

export interface ModelRoutingDecision {
  readonly allowed: boolean
  readonly selected: RoleModel
  readonly reasoningEffort: ReasoningEffort | undefined
  readonly degraded: boolean
  readonly reason: string
}

const COMPLEXITY_EFFORT: Readonly<Record<TaskComplexity, ReasoningEffort>> = {
  simple: 'low',
  standard: 'medium',
  complex: 'high',
}

/** 根据角色、任务复杂度、已耗 Token 预算与失败次数选择实际模型配置；预算超限直接阻断。 */
export function selectRoleModel(req: ModelRoutingRequest): ModelRoutingDecision {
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
  if (failures > 0 && fallbacks.length > 0) {
    const idx = Math.min(failures - 1, fallbacks.length - 1)
    const chosen = fallbacks[idx]!
    return {
      allowed: true,
      selected: chosen,
      reasoningEffort: chosen.reasoningEffort ?? COMPLEXITY_EFFORT[req.complexity],
      degraded: true,
      reason: `第 ${failures} 次失败后降级切换至备用配置`,
    }
  }

  const defaultEffort: ReasoningEffort = req.role === 'router' || req.role === 'watchdog'
    ? 'low'
    : COMPLEXITY_EFFORT[req.complexity]
  return {
    allowed: true,
    selected: {
      ...req.baseModel,
      reasoningEffort: req.baseModel.reasoningEffort ?? defaultEffort,
    },
    reasoningEffort: req.baseModel.reasoningEffort ?? defaultEffort,
    degraded: false,
    reason: `按角色 ${req.role} 与复杂度 ${req.complexity} 选择`,
  }
}
