import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelEvidenceSource, ReasoningEffort } from './contracts.ts'

export interface AgyModelCatalogEntry {
  readonly modelId: string
  readonly name: string
}

export interface AgyObservedModelConfig {
  readonly modelId: string | null
  readonly modelName: string | null
  readonly thoughtLevel: ReasoningEffort | null
  readonly source: Extract<ModelEvidenceSource, 'acp_set_model_result' | 'acp_config_options' | 'acp_session_update'>
  readonly at: string
}

export interface AgyServerLogModelEvidence {
  readonly sessionId: string
  readonly hostModelName: string
  readonly resolvedModelId: string | null
  readonly acpVersion: string | null
  readonly logPath: string
  readonly at: string
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function firstNonEmpty(...candidates: readonly unknown[]): string {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim()
  }
  return ''
}

export function parseEffortValue(value: unknown): ReasoningEffort | null {
  if (typeof value !== 'string') return null
  const lower = value.trim().toLowerCase()
  if (lower === 'low' || lower === 'medium' || lower === 'high' || lower === 'xhigh' || lower === 'max') {
    return lower
  }
  return null
}

export function listAgyAvailableModels(modelsObj: Record<string, unknown>): AgyModelCatalogEntry[] {
  const rawList = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : []
  const items: AgyModelCatalogEntry[] = []
  for (const entry of rawList) {
    const obj = asRecord(entry)
    const modelId = firstNonEmpty(obj.modelId, obj.id)
    const name = firstNonEmpty(obj.name, modelId)
    if (modelId) items.push({ modelId, name })
  }
  return items
}

export function resolveAgyModelEntry(
  requested: string,
  modelsObj: Record<string, unknown>,
): { readonly modelId: string; readonly name: string | null } {
  const items = listAgyAvailableModels(modelsObj)
  if (items.length === 0) return { modelId: requested, name: null }
  const exact = items.find(item => item.modelId === requested)
  if (exact) return { modelId: exact.modelId, name: exact.name || null }
  const reqLower = requested.toLowerCase()
  const isLightAlias = reqLower === 'flash' || reqLower === 'flash_lite' || reqLower === 'hydrogen'
  if (!isLightAlias) {
    const byName = items.find(item => item.name.toLowerCase() === reqLower)
    if (byName) return { modelId: byName.modelId, name: byName.name || null }
    const normReq = normalizeModelToken(requested)
    const byNorm = items.find(item => normalizeModelToken(item.modelId) === normReq || normalizeModelToken(item.name) === normReq)
    if (byNorm) return { modelId: byNorm.modelId, name: byNorm.name || null }
  } else {
    const pick = items.find(item => item.modelId === 'gemini-4-hydrogen-low')
      ?? items.find(item => /hydrogen/i.test(item.modelId) || /hydrogen/i.test(item.name))
      ?? items.find(item => /flash/i.test(item.modelId) || /flash/i.test(item.name))
    if (pick) return { modelId: pick.modelId, name: pick.name || null }
  }
  return { modelId: requested, name: null }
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

export function isAgyOrchestratorModel(model?: string | null, expectedName?: string | null): boolean {
  const tokens = [model, expectedName]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(normalizeModelToken)
  return tokens.some(t => t.includes('orchestrator'))
}

export function isAgyOrchestratorExecutionModel(candidate?: string | null): boolean {
  if (typeof candidate !== 'string' || !candidate.trim()) return false
  return /^gemini-[a-z0-9-]*worker-agy$/.test(normalizeModelToken(candidate))
}

export function agyModelsMatch(
  candidate: string,
  expectedModelId: string,
  expectedName?: string | null,
  modelsObj: Record<string, unknown> = {},
): boolean {
  const c = candidate.trim()
  if (!c) return false
  const e = expectedModelId.trim()
  if (c === e || c.toLowerCase() === e.toLowerCase()) return true
  if (expectedName && (c === expectedName.trim() || c.toLowerCase() === expectedName.trim().toLowerCase())) {
    return true
  }
  const cNorm = normalizeModelToken(c)
  const eNorm = normalizeModelToken(e)
  if (cNorm && eNorm && cNorm === eNorm) return true
  if (expectedName) {
    const nNorm = normalizeModelToken(expectedName)
    if (cNorm && nNorm && cNorm === nNorm) return true
  }
  const catalog = listAgyAvailableModels(modelsObj)
  const expEntry = catalog.find(item => item.modelId === e || item.name.toLowerCase() === e.toLowerCase())
  if (expEntry) {
    if (c === expEntry.modelId || c.toLowerCase() === expEntry.name.toLowerCase()) return true
    if (cNorm && (cNorm === normalizeModelToken(expEntry.modelId) || cNorm === normalizeModelToken(expEntry.name))) {
      return true
    }
  }
  return false
}

const EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i
const EFFORT_PAREN_RE = /\((?:low|medium|high|xhigh|max)\)/i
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

function formatEffortLabel(effort: ReasoningEffort): string {
  if (effort === 'xhigh') return 'XHigh'
  return `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`
}

export function composeAgyObservedModel(
  cfg: AgyObservedModelConfig,
  expectedModelId: string,
  expectedName?: string | null,
): { readonly candidateId: string; readonly candidateName: string | null } {
  const modelId = cfg.modelId?.trim() ?? ''
  if (!modelId) {
    return { candidateId: '', candidateName: cfg.modelName }
  }
  const expectsEffort = EFFORT_SUFFIX_RE.test(expectedModelId.trim())
    || (typeof expectedName === 'string' && EFFORT_PAREN_RE.test(expectedName))
  const hasSuffix = EFFORT_SUFFIX_RE.test(modelId)
  if (expectsEffort && !hasSuffix && cfg.thoughtLevel) {
    const label = formatEffortLabel(cfg.thoughtLevel)
    return {
      candidateId: `${modelId}-${cfg.thoughtLevel}`,
      candidateName: cfg.modelName
        ? (EFFORT_PAREN_RE.test(cfg.modelName) ? cfg.modelName : `${cfg.modelName} (${label})`)
        : null,
    }
  }
  return { candidateId: modelId, candidateName: cfg.modelName }
}

export function extractModelConfigFromOptions(
  rawOptions: unknown,
  source: AgyObservedModelConfig['source'],
): AgyObservedModelConfig | null {
  if (!Array.isArray(rawOptions)) return null
  let modelId: string | null = null
  let modelName: string | null = null
  let thoughtLevel: ReasoningEffort | null = null
  for (const rawOpt of rawOptions) {
    const opt = asRecord(rawOpt)
    const id = firstNonEmpty(opt.id, opt.configId).toLowerCase()
    const category = firstNonEmpty(opt.category).toLowerCase()
    if (id === 'model' || category === 'model') {
      const current = firstNonEmpty(opt.currentValue, opt.value)
      if (current) {
        modelId = current
        const choices = Array.isArray(opt.options) ? opt.options : []
        for (const ch of choices) {
          const chRec = asRecord(ch)
          const val = firstNonEmpty(chRec.value, chRec.id, chRec.modelId)
          if (val === current) {
            modelName = firstNonEmpty(chRec.name, chRec.label) || null
            break
          }
        }
      }
    } else if (id === 'thought_level' || id === 'reasoning_effort' || id === 'effort' || category === 'thought_level') {
      thoughtLevel = parseEffortValue(firstNonEmpty(opt.currentValue, opt.value))
    }
  }
  if (!modelId && !thoughtLevel) return null
  return {
    modelId,
    modelName,
    thoughtLevel,
    source,
    at: new Date().toISOString(),
  }
}

export function extractModelConfigFromUpdate(update: Record<string, unknown>): AgyObservedModelConfig | null {
  const kind = firstNonEmpty(update.sessionUpdate)
  if (kind === 'config_option_update' || Array.isArray(update.configOptions)) {
    return extractModelConfigFromOptions(update.configOptions, 'acp_session_update')
  }
  if (kind === 'current_model_update') {
    const modelId = firstNonEmpty(update.currentModelId, update.modelId, update.model)
    if (!modelId) return null
    return {
      modelId,
      modelName: firstNonEmpty(update.modelName, update.name) || null,
      thoughtLevel: parseEffortValue(firstNonEmpty(update.thoughtLevel, update.effort)),
      source: 'acp_session_update',
      at: new Date().toISOString(),
    }
  }
  return null
}

export function readAgyServerLogModelEvidence(options: {
  readonly logDir: string
  readonly sessionId: string
  readonly pid?: number | null
}): AgyServerLogModelEvidence | null {
  const { logDir, sessionId, pid } = options
  if (!logDir || !sessionId || !existsSync(logDir)) return null
  let files: string[] = []
  try {
    files = readdirSync(logDir)
      .filter(name => /^acp-server-.*\.log$/i.test(name))
      .sort()
      .reverse()
  } catch {
    return null
  }
  const pidSuffix = typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? `-${pid}.log` : null
  const ordered = pidSuffix
    ? [...files.filter(f => f.endsWith(pidSuffix)), ...files.filter(f => !f.endsWith(pidSuffix))]
    : files
  const escapedSid = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const switchRe = new RegExp(`Switching model in session\\s+${escapedSid}\\s+to:\\s+(.+?)(?:\\s*\\(enum:\\s*([^)\\r\\n]+)\\))?\\s*$`)
  const versionRe = /Language server version:\s*([^\s\r\n]+)/
  for (const name of ordered) {
    if (pidSuffix && !name.endsWith(pidSuffix)) continue
    const fullPath = join(logDir, name)
    let raw = ''
    try {
      raw = readFileSync(fullPath, 'utf8')
    } catch {
      continue
    }
    let acpVersion: string | null = null
    let lastMatch: AgyServerLogModelEvidence | null = null
    for (const line of raw.split(/\r?\n/)) {
      const vm = versionRe.exec(line)
      if (vm?.[1]) acpVersion = vm[1].trim()
      const sm = switchRe.exec(line)
      if (sm?.[1]) {
        lastMatch = {
          sessionId,
          hostModelName: sm[1].trim(),
          resolvedModelId: sm[2]?.trim() || null,
          acpVersion,
          logPath: fullPath,
          at: new Date().toISOString(),
        }
      }
    }
    if (lastMatch) return lastMatch
  }
  return null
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
    ? `⚠️ 模型不匹配（实际=${actualModel}，要求=${reqModel}）`
    : info.runtimeModelConfirmed === true
      ? `${actualModel}${effort && !actualModel.toLowerCase().includes(effort.toLowerCase()) ? ` (${effort})` : ''}`
      : info.modelConfirmed === true
        ? `${actualModel}（配置已确认，缺推理记录）`
        : `${reqModel}（模型未确认）`
  const parts = [modelPart]
  if (info.tokenUsage) {
    const u = info.tokenUsage
    const uncached = Math.max(0, u.inputTokens - u.cachedInputTokens)
    const effective = u.inputTokens === 0 && u.outputTokens === 0 ? Math.max(0, u.totalTokens) : uncached + Math.max(0, u.outputTokens)
    const cachePct = u.inputTokens > 0 ? Math.round((u.cachedInputTokens / u.inputTokens) * 100) : 0
    const subTotal = u.subagentTokenUsage?.totalTokens ?? 0
    const subNote = subTotal > 0 ? `，含子代理 ${formatCompactCount(subTotal)}` : ''
    parts.push(`有效 Token ${formatCompactCount(effective)}（总 ${formatCompactCount(u.totalTokens)}${cachePct > 0 ? `，缓存 ${cachePct}%` : ''}${subNote}）`)
  }
  return `_${parts.join(' · ')}_`
}
