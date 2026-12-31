import type { ReasoningEffort } from './contracts.ts'

export function parseEffortValue(value: unknown): ReasoningEffort | null {
  if (typeof value !== 'string') return null
  const lower = value.trim().toLowerCase()
  if (lower === 'low' || lower === 'medium' || lower === 'high' || lower === 'xhigh' || lower === 'max') {
    return lower
  }
  return null
}

export function normalizeModelToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\([^)]*\)/g, m => `-${m.slice(1, -1)}`)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^gemini-4-(neon|carbon|hydrogen|helium)(?=-|$)/, 'gemini-$1')
    .replace(/^gemini-(neon|carbon|hydrogen|helium)(?=-|$)/, 'gemini-$1')
}

const EFFORT_SUFFIX_CAPTURE_RE = /-(low|medium|high|xhigh|max)$/i
const EFFORT_PAREN_CAPTURE_RE = /\((low|medium|high|xhigh|max)\)/i

export function extractEffortFromModelName(model?: string | null): ReasoningEffort | null {
  if (typeof model !== 'string') return null
  const trimmed = model.trim()
  if (!trimmed) return null
  const suffixMatch = EFFORT_SUFFIX_CAPTURE_RE.exec(trimmed)
  if (suffixMatch?.[1]) return parseEffortValue(suffixMatch[1])
  const parenMatch = EFFORT_PAREN_CAPTURE_RE.exec(trimmed)
  if (parenMatch?.[1]) return parseEffortValue(parenMatch[1])
  return null
}

export function assertModelAndEffortConsistent(
  model?: string | null,
  reasoningEffort?: ReasoningEffort | null,
): void {
  if (!model || !reasoningEffort) return
  const embedded = extractEffortFromModelName(model)
  if (embedded && embedded !== reasoningEffort) {
    throw new Error(`模型 ${model} 已包含推理档位 ${embedded}，与独立指定的推理档位 ${reasoningEffort} 冲突`)
  }
}

export function resolveModelAndEffort(input: {
  readonly explicitModel?: string | null
  readonly explicitEffort?: ReasoningEffort | null
  readonly fallbackModel?: string | null
  readonly fallbackEffort?: ReasoningEffort | null
}): {
  readonly model: string | null
  readonly reasoningEffort: ReasoningEffort | undefined
} {
  const explicitModel = typeof input.explicitModel === 'string' && input.explicitModel.trim()
    ? input.explicitModel.trim()
    : null
  const explicitEffort = input.explicitEffort ?? null
  const fallbackModel = typeof input.fallbackModel === 'string' && input.fallbackModel.trim()
    ? input.fallbackModel.trim()
    : null
  const fallbackEffort = input.fallbackEffort ?? null
  if (explicitModel && explicitEffort) {
    assertModelAndEffortConsistent(explicitModel, explicitEffort)
  }
  const model = explicitModel ?? fallbackModel
  let reasoningEffort: ReasoningEffort | undefined
  if (explicitEffort) {
    reasoningEffort = explicitEffort
  } else if (explicitModel) {
    reasoningEffort = extractEffortFromModelName(explicitModel) !== null
      ? undefined
      : (fallbackEffort ?? undefined)
  } else {
    reasoningEffort = fallbackEffort ?? undefined
  }
  assertModelAndEffortConsistent(model, reasoningEffort)
  return { model, reasoningEffort }
}

export function formatModelEvidenceLine(info: {
  readonly requestedModel?: string | null
  readonly confirmedModel?: string | null
  readonly modelConfirmed?: boolean
  readonly runtimeModelConfirmed?: boolean
  readonly modelMismatch?: boolean
  readonly modelUnconfirmed?: boolean
  readonly requestedReasoningEffort?: string | null
  readonly confirmedReasoningEffort?: string | null
  readonly reasoningConfirmed?: boolean
  readonly poolKey?: string | null
  readonly tokenUsage?: {
    readonly totalTokens: number
    readonly inputTokens: number
    readonly cachedInputTokens: number
    readonly outputTokens: number
    readonly workerTokenUsage?: { readonly totalTokens: number } | null
    readonly subagentTokenUsage?: { readonly totalTokens: number } | null
  } | null
}): string {
  const reqModel = info.requestedModel ?? 'default'
  const actualModel = info.confirmedModel ?? '未确认'
  const statusLabel = info.modelMismatch
    ? '不匹配'
    : info.runtimeModelConfirmed === true
      ? '实际推理已验证'
      : info.modelConfirmed === true
        ? '配置已确认(缺推理记录)'
        : '未确认'
  const effort = info.confirmedReasoningEffort ?? info.requestedReasoningEffort ?? null
  const parts = [`模型=${actualModel}(要求=${reqModel}, 验证=${statusLabel}${effort ? `, 档位=${effort}` : ''})`]
  if (info.tokenUsage) {
    const uncached = Math.max(0, info.tokenUsage.inputTokens - info.tokenUsage.cachedInputTokens)
    const subTotal = info.tokenUsage.subagentTokenUsage?.totalTokens ?? 0
    const splitSuffix = subTotal > 0
      ? ` [Worker=${info.tokenUsage.workerTokenUsage?.totalTokens ?? Math.max(0, info.tokenUsage.totalTokens - subTotal)}, Subagent=${subTotal}]`
      : ''
    parts.push(`Token=${info.tokenUsage.totalTokens}(输入=${uncached}, 缓存=${info.tokenUsage.cachedInputTokens}, 输出=${info.tokenUsage.outputTokens})${splitSuffix}`)
  }
  return parts.join(' | ')
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.max(0, Math.round(n)))
}

export function formatCompactReceiptFooter(info: Parameters<typeof formatModelEvidenceLine>[0]): string {
  const reqModel = info.requestedModel ?? 'default'
  const actualModel = info.confirmedModel ?? '未确认'
  const effort = info.confirmedReasoningEffort ?? info.requestedReasoningEffort ?? null
  const modelPart = info.modelMismatch
    ? `⚠️ 模型不匹配（实际=\`${actualModel}\`，要求=\`${reqModel}\`）`
    : info.runtimeModelConfirmed === true
      ? `\`${actualModel}\`${effort && !actualModel.toLowerCase().includes(effort.toLowerCase()) ? ` (\`${effort}\`)` : ''}`
      : info.modelConfirmed === true
        ? `\`${actualModel}\`（配置已确认，缺推理记录）`
        : `\`${reqModel}\`（模型未确认）`
  const parts = [modelPart]
  if (info.tokenUsage) {
    const u = info.tokenUsage
    const uncached = Math.max(0, u.inputTokens - u.cachedInputTokens)
    const effective = u.inputTokens === 0 && u.outputTokens === 0 ? Math.max(0, u.totalTokens) : uncached + Math.max(0, u.outputTokens)
    const cachePct = u.inputTokens > 0 ? Math.round((u.cachedInputTokens / u.inputTokens) * 100) : 0
    const subTotal = u.subagentTokenUsage?.totalTokens ?? 0
    const subNote = subTotal > 0 ? `，含子代理 \`${formatCompactCount(subTotal)}\`` : ''
    parts.push(`有效 Token \`${formatCompactCount(effective)}\`（总 \`${formatCompactCount(u.totalTokens)}\`${cachePct > 0 ? `，缓存 \`${cachePct}%\`` : ''}${subNote}）`)
  }
  return `_${parts.join(' · ')}_`
}
