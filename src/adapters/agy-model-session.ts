/** @author Pjh */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelEvidenceSource, ReasoningEffort, RoleModel } from '../contracts.ts'
import {
  extractEffortFromModelName,
  normalizeModelToken,
  parseEffortValue,
} from '../model-evidence.ts'

export interface AgyModelCatalogEntry {
  readonly modelId: string
  readonly name: string
}

export interface AgyObservedModelConfig {
  readonly modelId: string | null
  readonly modelName: string | null
  readonly thoughtLevel: ReasoningEffort | null
  readonly source: Extract<
    ModelEvidenceSource,
    'acp_set_model_result' | 'acp_config_options' | 'acp_session_update'
  >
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

export interface AgyModelRpcPort {
  sendRpc(method: string, params: Record<string, unknown>): Promise<unknown>
  getObservedConfig(): AgyObservedModelConfig | null
  resetObservedConfig(): void
}

export interface AgyModelApplyResult {
  readonly requestedModel: string | null
  readonly resolvedModelId: string | null
  readonly expectedModelName: string | null
  readonly confirmedModel: string | null
  readonly hostModelName: string | null
  readonly modelApplied: boolean
  readonly modelConfirmed: boolean
  readonly modelMismatch: boolean
  readonly explicitModelMismatch: boolean
  readonly modelUnconfirmed: boolean
  readonly modelEvidenceSource: ModelEvidenceSource | null
  readonly modelEvidenceAt: string | null
  readonly acpVersion: string | null
  readonly modelEvidenceLogPath: string | null
  readonly requestedReasoningEffort: ReasoningEffort | null
  readonly confirmedReasoningEffort: ReasoningEffort | null
  readonly reasoningConfirmed: boolean
  readonly reasoningMismatch: boolean
  readonly reasoningApplied: boolean
  readonly reasoningEvidenceSource: ModelEvidenceSource | null
  readonly warning: string | null
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function firstNonEmptyString(...candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }
  return ''
}

function isStatus429(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: number }).status === 429
}

const EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i
const EFFORT_PAREN_RE = /\((?:low|medium|high|xhigh|max)\)/i

function formatEffortLabel(effort: ReasoningEffort): string {
  if (effort === 'xhigh') return 'XHigh'
  return `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`
}

export function listAgyAvailableModels(modelsObj: Record<string, unknown>): AgyModelCatalogEntry[] {
  const rawList = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : []
  const items: AgyModelCatalogEntry[] = []
  for (const entry of rawList) {
    const obj = asRecord(entry)
    const modelId = firstNonEmptyString(obj.modelId, obj.id)
    const name = firstNonEmptyString(obj.name, modelId)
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
    const id = firstNonEmptyString(opt.id, opt.configId).toLowerCase()
    const category = firstNonEmptyString(opt.category).toLowerCase()
    if (id === 'model' || category === 'model') {
      const current = firstNonEmptyString(opt.currentValue, opt.value)
      if (current) {
        modelId = current
        const choices = Array.isArray(opt.options) ? opt.options : []
        for (const ch of choices) {
          const chRec = asRecord(ch)
          const val = firstNonEmptyString(chRec.value, chRec.id, chRec.modelId)
          if (val === current) {
            modelName = firstNonEmptyString(chRec.name, chRec.label) || null
            break
          }
        }
      }
    } else if (id === 'thought_level' || id === 'reasoning_effort' || id === 'effort' || category === 'thought_level') {
      thoughtLevel = parseEffortValue(firstNonEmptyString(opt.currentValue, opt.value))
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
  const kind = firstNonEmptyString(update.sessionUpdate)
  if (kind === 'config_option_update' || Array.isArray(update.configOptions)) {
    return extractModelConfigFromOptions(update.configOptions, 'acp_session_update')
  }
  if (kind === 'current_model_update') {
    const modelId = firstNonEmptyString(update.currentModelId, update.modelId, update.model)
    if (!modelId) return null
    return {
      modelId,
      modelName: firstNonEmptyString(update.modelName, update.name) || null,
      thoughtLevel: parseEffortValue(firstNonEmptyString(update.thoughtLevel, update.effort)),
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

export async function applyAgySessionModel(input: {
  readonly sessionId: string
  readonly roleModel: RoleModel
  readonly currentModelId?: string | null
  readonly modelsObj?: Record<string, unknown>
  readonly logDirCandidates: readonly string[]
  readonly pid?: number | null
  readonly rethrow429?: boolean
  readonly port: AgyModelRpcPort
}): Promise<AgyModelApplyResult> {
  const { sessionId, roleModel, port } = input
  const modelsObj = input.modelsObj ?? {}
  const requestedModelId = typeof roleModel.model === 'string' && roleModel.model.trim()
    ? roleModel.model.trim()
    : null
  const resolvedEntry = requestedModelId
    ? resolveAgyModelEntry(requestedModelId, modelsObj)
    : { modelId: null, name: null }
  const modelId = resolvedEntry.modelId
  const expectedName = resolvedEntry.name
  const requestedReasoningEffort: ReasoningEffort | null = roleModel.reasoningEffort ?? null

  let resolvedModelId: string | null = modelId
  let confirmedModel: string | null = null
  let hostModelName: string | null = expectedName
  let modelApplied = !modelId
  let modelConfirmed = false
  let modelMismatch = false
  let explicitModelMismatch = false
  let modelUnconfirmed = false
  let modelEvidenceSource: ModelEvidenceSource | null = null
  let modelEvidenceAt: string | null = null
  let acpVersion: string | null = null
  let modelEvidenceLogPath: string | null = null
  let confirmedReasoningEffort: ReasoningEffort | null = null
  let reasoningConfirmed = !requestedReasoningEffort
  let reasoningMismatch = false
  let reasoningApplied = !requestedReasoningEffort
  let reasoningEvidenceSource: ModelEvidenceSource | null = null
  const warnings: string[] = []

  const evaluateCandidate = (
    candidate: string,
    source: ModelEvidenceSource,
    at = new Date().toISOString(),
    candidateName?: string | null,
  ): void => {
    confirmedModel = candidateName?.trim() || candidate
    modelEvidenceSource = source
    modelEvidenceAt = at
    if (
      modelId
      && (agyModelsMatch(candidate, modelId, expectedName, modelsObj)
        || agyModelsMatch(candidate, requestedModelId!, expectedName, modelsObj))
    ) {
      modelApplied = true
      modelConfirmed = true
      modelMismatch = false
      explicitModelMismatch = false
      modelUnconfirmed = false
    } else {
      modelApplied = false
      modelConfirmed = false
      modelMismatch = true
      explicitModelMismatch = true
      modelUnconfirmed = false
      warnings.push(`${source} 返回模型 ${confirmedModel} 与请求 ${requestedModelId} 不一致`)
    }
  }

  const applyModelResponse = (
    raw: unknown,
    methodSource: 'acp_set_model_result' | 'acp_config_options',
  ): void => {
    const res = asRecord(raw)
    const direct = firstNonEmptyString(res.modelId, res.model)
    if (direct) {
      evaluateCandidate(direct, methodSource)
      return
    }
    const cfg = extractModelConfigFromOptions(res.configOptions, methodSource)
    if (cfg?.modelId && modelId) {
      const composed = composeAgyObservedModel(cfg, modelId, expectedName)
      evaluateCandidate(composed.candidateId, cfg.source, cfg.at, composed.candidateName)
      return
    }
    modelApplied = true
    modelConfirmed = false
    modelMismatch = false
    explicitModelMismatch = false
  }

  if (modelId) {
    port.resetObservedConfig()
    try {
      const raw = await port.sendRpc('session/set_model', { sessionId, modelId })
      applyModelResponse(raw, 'acp_set_model_result')
    } catch (error) {
      if (input.rethrow429 && isStatus429(error)) throw error
      try {
        const raw = await port.sendRpc('session/set_config_option', {
          sessionId,
          configId: 'model',
          value: modelId,
        })
        applyModelResponse(raw, 'acp_config_options')
      } catch (fallbackError) {
        if (input.rethrow429 && isStatus429(fallbackError)) throw fallbackError
        modelApplied = false
        if (input.currentModelId && !agyModelsMatch(input.currentModelId, modelId, expectedName, modelsObj)) {
          confirmedModel = input.currentModelId
          modelMismatch = true
          explicitModelMismatch = true
        }
        warnings.push(`模型设置被拒绝: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`)
      }
    }

    const obs1 = port.getObservedConfig()
    if (!modelConfirmed && !explicitModelMismatch && obs1?.modelId) {
      const composed = composeAgyObservedModel(obs1, modelId, expectedName)
      evaluateCandidate(composed.candidateId, obs1.source, obs1.at, composed.candidateName)
    }

    if (!modelConfirmed && !explicitModelMismatch && modelApplied) {
      try {
        const cfgRaw = await port.sendRpc('session/set_config_option', {
          sessionId,
          configId: 'model',
          value: modelId,
        })
        applyModelResponse(cfgRaw, 'acp_config_options')
      } catch {}
    }

    const obs2 = port.getObservedConfig()
    if (!modelConfirmed && !explicitModelMismatch && obs2?.modelId) {
      const composed = composeAgyObservedModel(obs2, modelId, expectedName)
      evaluateCandidate(composed.candidateId, obs2.source, obs2.at, composed.candidateName)
    }

    if (!modelConfirmed && !explicitModelMismatch && modelApplied) {
      for (const logDir of input.logDirCandidates) {
        const logEv = readAgyServerLogModelEvidence({ logDir, sessionId, pid: input.pid ?? null })
        if (!logEv) continue
        acpVersion = logEv.acpVersion
        modelEvidenceLogPath = logEv.logPath
        hostModelName = logEv.hostModelName
        if (logEv.resolvedModelId) resolvedModelId = logEv.resolvedModelId
        evaluateCandidate(logEv.hostModelName, 'agy_acp_server_log', logEv.at, logEv.hostModelName)
        break
      }
    }

    if (!modelConfirmed && !explicitModelMismatch) {
      modelUnconfirmed = true
      warnings.push(`model_unconfirmed: 无法证明实际模型（请求 ${requestedModelId}）`)
    }
  }

  if (requestedReasoningEffort && !explicitModelMismatch) {
    const mapped = requestedReasoningEffort === 'max' ? 'xhigh' : requestedReasoningEffort
    try {
      const raw = await port.sendRpc('session/set_config_option', {
        sessionId,
        configId: 'thought_level',
        value: mapped,
      })
      const res = asRecord(raw)
      const directEffort = firstNonEmptyString(res.value, res.thoughtLevel, res.effort)
      const cfgEffort = extractModelConfigFromOptions(res.configOptions, 'acp_config_options')?.thoughtLevel
        ?? port.getObservedConfig()?.thoughtLevel
        ?? null
      const resolvedEffort = parseEffortValue(directEffort)
        ?? cfgEffort
        ?? extractEffortFromModelName(confirmedModel ?? resolvedModelId)
      if (resolvedEffort) {
        confirmedReasoningEffort = resolvedEffort
        reasoningEvidenceSource = directEffort
          ? 'acp_config_options'
          : (port.getObservedConfig()?.source ?? 'acp_config_options')
        if (resolvedEffort === mapped || resolvedEffort === requestedReasoningEffort) {
          reasoningConfirmed = true
          reasoningMismatch = false
          reasoningApplied = true
        } else {
          reasoningConfirmed = false
          reasoningMismatch = true
          reasoningApplied = false
          warnings.push(`推理档位返回 ${resolvedEffort} 与请求 ${mapped} 不一致`)
        }
      } else {
        confirmedReasoningEffort = null
        reasoningConfirmed = false
        reasoningMismatch = false
        reasoningApplied = true
      }
    } catch (error) {
      if (input.rethrow429 && isStatus429(error)) throw error
      reasoningApplied = false
      reasoningConfirmed = false
      warnings.push(`推理档位 ${mapped} 设置失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return {
    requestedModel: requestedModelId,
    resolvedModelId,
    expectedModelName: expectedName,
    confirmedModel,
    hostModelName,
    modelApplied,
    modelConfirmed,
    modelMismatch,
    explicitModelMismatch,
    modelUnconfirmed,
    modelEvidenceSource,
    modelEvidenceAt,
    acpVersion,
    modelEvidenceLogPath,
    requestedReasoningEffort,
    confirmedReasoningEffort,
    reasoningConfirmed,
    reasoningMismatch,
    reasoningApplied,
    reasoningEvidenceSource,
    warning: warnings.length ? warnings.join('; ') : null,
  }
}
