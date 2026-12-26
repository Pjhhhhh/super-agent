/** @author Pjh */
import type { ModelEvidenceSource, ReasoningEffort, RoleModel } from '../contracts.ts'
import {
  agyModelsMatch,
  composeAgyObservedModel,
  extractEffortFromModelName,
  extractModelConfigFromOptions,
  parseEffortValue,
  readAgyServerLogModelEvidence,
  resolveAgyModelEntry,
  type AgyObservedModelConfig,
} from '../model-evidence.ts'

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
