import type {
  ModelEvidenceSource,
  OrchestratorModelProof,
  ReasoningEffort,
  ResolvedOrchestratorSnapshot,
  RoleModel,
} from './contracts.ts'
import type { AgyTranscriptModelEvidence } from './adapters/agy-transcript.ts'
import type { CodexRolloutModelEvidence } from './adapters/codex-transcript.ts'
import {
  agyModelsMatch,
  composeAgyObservedModel,
  extractEffortFromModelName,
  extractModelConfigFromOptions,
  isAgyOrchestratorExecutionModel,
  isAgyOrchestratorModel,
  parseEffortValue,
  readAgyServerLogModelEvidence,
  resolveAgyModelEntry,
  type AgyObservedModelConfig,
} from './model-evidence.ts'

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

export interface RuntimeModelProofVerdict {
  readonly ok: boolean
  readonly mismatch: boolean
  readonly unconfirmed: boolean
  readonly hasRuntimeRecords: boolean
  readonly confirmedModel: string | null
  readonly confirmedReasoningEffort?: ReasoningEffort | null
  readonly reasoningConfirmed?: boolean
  readonly reasoningMismatch?: boolean
  readonly evidenceSource: ModelEvidenceSource | null
  readonly evidenceAt: string | null
  readonly runtimeVerified: boolean
  readonly orchestratorProof?: OrchestratorModelProof | null
  readonly reason?: string
}

export interface AssignmentModelRecord {
  readonly specifiedModel?: string | null
  readonly specifiedReasoningEffort?: ReasoningEffort | null
  readonly requestedModel?: string | null
  readonly selectedModel?: string | null
  readonly resolvedModelId?: string | null
  readonly hostModelName?: string | null
  readonly confirmedModel?: string | null
  readonly modelConfirmed?: boolean
  readonly modelMismatch?: boolean
  readonly modelUnconfirmed?: boolean
  readonly runtimeModelConfirmed?: boolean
  readonly runtimeConfirmedModel?: string | null
  readonly modelEvidenceSource?: ModelEvidenceSource | null
  readonly modelEvidenceAt?: string | null
  readonly requestedReasoningEffort?: ReasoningEffort | null
  readonly confirmedReasoningEffort?: ReasoningEffort | null
  readonly reasoningConfirmed?: boolean
  readonly reasoningMismatch?: boolean
  readonly modelLocked?: boolean
  readonly orchestratorConfig?: ResolvedOrchestratorSnapshot | null
  readonly orchestratorProof?: OrchestratorModelProof | null
  readonly [key: string]: unknown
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

export function evaluateAgyRuntimeEvidence(input: {
  readonly transcript: AgyTranscriptModelEvidence | null
  readonly requestedModel: string | null
  readonly resolvedModelId?: string | null
  readonly expectedModelName?: string | null
  readonly hostModelName?: string | null
  readonly modelsObj?: Record<string, unknown>
  readonly requestedReasoningEffort?: ReasoningEffort | null
  readonly priorConfirmedModel?: string | null
  readonly priorConfirmedEffort?: ReasoningEffort | null
  readonly priorModelMismatch?: boolean
  readonly priorReasoningConfirmed?: boolean
  readonly priorReasoningMismatch?: boolean
  readonly priorEvidenceSource?: ModelEvidenceSource | null
  readonly priorEvidenceAt?: string | null
  readonly requireRuntimeEffortProof?: boolean
  readonly orchestratorConfig?: ResolvedOrchestratorSnapshot | null
}): RuntimeModelProofVerdict {
  const requestedModel = input.requestedModel?.trim() || null
  const requestedEffort = input.requestedReasoningEffort ?? null
  if (!requestedModel && !requestedEffort) {
    return {
      ok: true,
      mismatch: false,
      unconfirmed: false,
      hasRuntimeRecords: false,
      confirmedModel: input.priorConfirmedModel ?? null,
      confirmedReasoningEffort: input.priorConfirmedEffort ?? null,
      reasoningConfirmed: input.priorReasoningConfirmed,
      reasoningMismatch: input.priorReasoningMismatch,
      evidenceSource: input.priorEvidenceSource ?? null,
      evidenceAt: input.priorEvidenceAt ?? null,
      runtimeVerified: false,
    }
  }

  const modelsObj = input.modelsObj ?? {}
  const resolvedId = input.resolvedModelId?.trim() || requestedModel || ''
  const expectedName = input.expectedModelName
    ?? (requestedModel && input.hostModelName && agyModelsMatch(input.hostModelName, requestedModel, null, modelsObj)
      ? input.hostModelName
      : null)
  const trEv = input.transcript
  const requireEffort = input.requireRuntimeEffortProof !== false

  if (trEv && trEv.plannerStepCount > 0) {
    const at = trEv.latestAt ?? new Date().toISOString()
    if (requestedModel && trEv.models.length === 0) {
      return {
        ok: false,
        mismatch: false,
        unconfirmed: true,
        hasRuntimeRecords: true,
        confirmedModel: null,
        confirmedReasoningEffort: null,
        reasoningConfirmed: requestedEffort ? false : undefined,
        reasoningMismatch: false,
        evidenceSource: null,
        evidenceAt: at,
        runtimeVerified: false,
        reason: `model_unconfirmed: 无法证明实际模型（transcript 存在 ${trEv.plannerStepCount} 步推理但缺少 model 字段）`,
      }
    }
    const isOrchestrator = Boolean(
      requestedModel
      && (isAgyOrchestratorModel(requestedModel, expectedName) || isAgyOrchestratorModel(resolvedId, expectedName)),
    )
    const orchCfg = input.orchestratorConfig ?? null
    const matchesExpectedModel = (candidate: string): boolean => Boolean(
      requestedModel
      && (agyModelsMatch(candidate, resolvedId, expectedName, modelsObj)
        || agyModelsMatch(candidate, requestedModel, expectedName, modelsObj)),
    )
    let orchestratorActual: string | null = null
    let orchestratorProof: OrchestratorModelProof | null = null
    if (requestedModel && isOrchestrator) {
      const plannerConfigured = orchCfg?.planner?.trim() || null
      const executorConfigured = orchCfg?.executor?.trim() || null
      const matchesPlannerSubmodel = (candidate: string): boolean => Boolean(
        plannerConfigured && agyModelsMatch(candidate, plannerConfigured, null, modelsObj),
      )
      const matchesExecutorSubmodel = (candidate: string): boolean => Boolean(
        executorConfigured && agyModelsMatch(candidate, executorConfigured, null, modelsObj),
      )
      const outerOrchModels = trEv.models.filter(matchesExpectedModel)
      const concretePlannerModels = trEv.models.filter(
        m => !matchesExpectedModel(m) && matchesPlannerSubmodel(m),
      )
      const concreteExecutorModels = trEv.models.filter(
        m => !matchesExpectedModel(m) && !matchesPlannerSubmodel(m) && matchesExecutorSubmodel(m),
      )
      const executorAliasModels = trEv.models.filter(
        m => !matchesExpectedModel(m) && !matchesPlannerSubmodel(m) && !matchesExecutorSubmodel(m) && isAgyOrchestratorExecutionModel(m),
      )
      const unexpectedModels = trEv.models.filter(
        m => !matchesExpectedModel(m) && !matchesPlannerSubmodel(m) && !matchesExecutorSubmodel(m) && !isAgyOrchestratorExecutionModel(m),
      )
      const plannerRequested = plannerConfigured ?? requestedModel
      const executorRequested = executorConfigured
      const priorConfirmedOrchestrator = Boolean(
        input.priorConfirmedModel && matchesExpectedModel(input.priorConfirmedModel),
      )
      const executorProofForValid = (): OrchestratorModelProof['executor'] => {
        if (concreteExecutorModels.length > 0) {
          const ex = concreteExecutorModels[0]!
          return {
            requested: executorRequested,
            hostRecorded: ex,
            actual: ex,
            effort: extractEffortFromModelName(ex),
            status: 'confirmed',
          }
        }
        if (executorAliasModels.length > 0) {
          return {
            requested: executorRequested,
            hostRecorded: executorAliasModels[0]!,
            actual: null,
            effort: null,
            status: 'alias_only',
          }
        }
        return {
          requested: executorRequested,
          hostRecorded: null,
          actual: null,
          effort: null,
          status: 'not_invoked',
        }
      }
      if (unexpectedModels.length > 0) {
        const badModel = unexpectedModels[0]!
        orchestratorProof = {
          source: orchCfg?.source ?? null,
          planner: {
            requested: plannerRequested,
            actual: concretePlannerModels[0] ?? outerOrchModels[0] ?? null,
            status: concretePlannerModels.length > 0 ? 'confirmed' : outerOrchModels.length > 0 ? 'outer_only' : 'mismatch',
          },
          executor: {
            requested: executorRequested,
            hostRecorded: badModel,
            actual: badModel,
            effort: extractEffortFromModelName(badModel),
            status: 'mismatch',
          },
        }
        return {
          ok: false,
          mismatch: true,
          unconfirmed: false,
          hasRuntimeRecords: true,
          confirmedModel: badModel,
          confirmedReasoningEffort: extractEffortFromModelName(badModel),
          reasoningConfirmed: requestedEffort ? false : undefined,
          reasoningMismatch: false,
          evidenceSource: 'agy_transcript',
          evidenceAt: at,
          runtimeVerified: false,
          orchestratorProof,
          reason: `实际推理模型 ${badModel} 与要求模型 ${requestedModel} 不一致`,
        }
      }
      if (outerOrchModels.length === 0 && concretePlannerModels.length === 0) {
        const aliasModel = executorAliasModels[0] ?? null
        const execActual = concreteExecutorModels[0] ?? null
        orchestratorProof = {
          source: orchCfg?.source ?? null,
          planner: {
            requested: plannerRequested,
            actual: null,
            status: priorConfirmedOrchestrator ? 'unconfirmed' : 'mismatch',
          },
          executor: execActual
            ? {
                requested: executorRequested,
                hostRecorded: execActual,
                actual: execActual,
                effort: extractEffortFromModelName(execActual),
                status: 'confirmed',
              }
            : {
                requested: executorRequested,
                hostRecorded: aliasModel,
                actual: null,
                effort: null,
                status: aliasModel ? 'alias_only' : 'not_invoked',
              },
        }
        if (!priorConfirmedOrchestrator) {
          return {
            ok: false,
            mismatch: true,
            unconfirmed: false,
            hasRuntimeRecords: true,
            confirmedModel: execActual ?? aliasModel,
            confirmedReasoningEffort: (execActual ?? aliasModel) ? extractEffortFromModelName(execActual ?? aliasModel) : null,
            reasoningConfirmed: requestedEffort ? false : undefined,
            reasoningMismatch: false,
            evidenceSource: 'agy_transcript',
            evidenceAt: at,
            runtimeVerified: false,
            orchestratorProof,
            reason: `实际推理模型 ${execActual ?? aliasModel ?? '未知'} 与要求模型 ${requestedModel} 不一致`,
          }
        }
        return {
          ok: false,
          mismatch: false,
          unconfirmed: true,
          hasRuntimeRecords: true,
          confirmedModel: null,
          confirmedReasoningEffort: null,
          reasoningConfirmed: requestedEffort ? false : undefined,
          reasoningMismatch: false,
          evidenceSource: 'agy_transcript',
          evidenceAt: at,
          runtimeVerified: false,
          orchestratorProof,
          reason: `model_unconfirmed: 仅观察到内部执行模型 ${execActual ?? aliasModel ?? '未知'}，缺少 Orchestrator Planner 实际推理记录，不得冒充 ${requestedModel} 实证`,
        }
      }
      const outerModel = outerOrchModels[0] ?? null
      const plannerConcrete = concretePlannerModels[0] ?? null
      if (!plannerConcrete && outerModel && plannerConfigured) {
        const lowerPlanner = plannerConfigured.toLowerCase()
        const lowerOuter = outerModel.toLowerCase()
        const familyConflict = (lowerPlanner.includes('carbon') && lowerOuter.includes('neon'))
          || (lowerPlanner.includes('neon') && !lowerOuter.includes('neon') && lowerOuter.includes('orchestrator'))
          || (lowerPlanner.includes('helium') && lowerOuter.includes('orchestrator'))
          || (lowerPlanner.includes('hydrogen') && lowerOuter.includes('orchestrator'))
        if (familyConflict) {
          orchestratorProof = {
            source: orchCfg?.source ?? null,
            planner: {
              requested: plannerRequested,
              hostRecorded: outerModel,
              actual: outerModel,
              effort: null,
              status: 'mismatch',
            },
            executor: executorProofForValid(),
          }
          return {
            ok: false,
            mismatch: true,
            unconfirmed: false,
            hasRuntimeRecords: true,
            confirmedModel: outerModel,
            confirmedReasoningEffort: null,
            reasoningConfirmed: requestedEffort ? false : undefined,
            reasoningMismatch: false,
            evidenceSource: 'agy_transcript',
            evidenceAt: at,
            runtimeVerified: false,
            orchestratorProof,
            reason: `Orchestrator Planner 要求 ${plannerConfigured}，实际外层模型为 ${outerModel}，系列不匹配`,
          }
        }
      }
      orchestratorActual = plannerConcrete ?? outerModel!
      const plannerEffort = extractEffortFromModelName(orchestratorActual)
      const plannerStatus: OrchestratorModelProof['planner']['status'] = plannerConcrete
        ? 'confirmed'
        : (plannerConfigured && plannerEffort === null ? 'outer_only' : 'confirmed')
      orchestratorProof = {
        source: orchCfg?.source ?? null,
        planner: {
          requested: plannerRequested,
          ...(outerModel && plannerConcrete ? { hostRecorded: outerModel } : {}),
          actual: orchestratorActual,
          effort: plannerEffort,
          status: plannerStatus,
        },
        executor: executorProofForValid(),
      }
    } else if (requestedModel) {
      const badModel = trEv.models.find(m => !matchesExpectedModel(m))
      if (badModel) {
        return {
          ok: false,
          mismatch: true,
          unconfirmed: false,
          hasRuntimeRecords: true,
          confirmedModel: badModel,
          confirmedReasoningEffort: extractEffortFromModelName(badModel),
          reasoningConfirmed: requestedEffort ? false : undefined,
          reasoningMismatch: false,
          evidenceSource: 'agy_transcript',
          evidenceAt: at,
          runtimeVerified: false,
          reason: `实际推理模型 ${badModel} 与要求模型 ${requestedModel} 不一致`,
        }
      }
    }
    const actualModel = orchestratorActual ?? trEv.latestModel ?? trEv.models[0] ?? input.priorConfirmedModel ?? null
    const extractedEfforts = trEv.models
      .map(m => extractEffortFromModelName(m))
      .filter((e): e is ReasoningEffort => e !== null)
    const actualEffort = extractEffortFromModelName(actualModel) ?? extractedEfforts[0] ?? null
    if (requestedEffort && requireEffort) {
      const badEffort = extractedEfforts.find(e => e !== requestedEffort)
      if (badEffort) {
        return {
          ok: false,
          mismatch: false,
          unconfirmed: false,
          hasRuntimeRecords: true,
          confirmedModel: actualModel,
          confirmedReasoningEffort: badEffort,
          reasoningConfirmed: false,
          reasoningMismatch: true,
          evidenceSource: 'agy_transcript',
          evidenceAt: at,
          runtimeVerified: false,
          reason: `AGY 实际推理档位 ${badEffort} 与要求档位 ${requestedEffort} 不一致`,
        }
      }
      if (extractedEfforts.length === 0) {
        return {
          ok: false,
          mismatch: false,
          unconfirmed: true,
          hasRuntimeRecords: true,
          confirmedModel: actualModel,
          confirmedReasoningEffort: null,
          reasoningConfirmed: false,
          reasoningMismatch: false,
          evidenceSource: 'agy_transcript',
          evidenceAt: at,
          runtimeVerified: false,
          reason: `reasoning_unconfirmed: 缺少 AGY 实际推理档位证明（要求 ${requestedEffort}）`,
        }
      }
      return {
        ok: true,
        mismatch: false,
        unconfirmed: false,
        hasRuntimeRecords: true,
        confirmedModel: actualModel,
        confirmedReasoningEffort: actualEffort,
        reasoningConfirmed: true,
        reasoningMismatch: false,
        evidenceSource: 'agy_transcript',
        evidenceAt: at,
        runtimeVerified: true,
        ...(orchestratorProof ? { orchestratorProof } : {}),
      }
    }
    const effectiveEffort = actualEffort ?? input.priorConfirmedEffort ?? null
    return {
      ok: true,
      mismatch: false,
      unconfirmed: false,
      hasRuntimeRecords: true,
      confirmedModel: actualModel,
      ...(actualEffort
        ? { confirmedReasoningEffort: actualEffort, reasoningConfirmed: !requestedEffort || actualEffort === requestedEffort, reasoningMismatch: false }
        : (requestedEffort
          ? { confirmedReasoningEffort: effectiveEffort, reasoningConfirmed: effectiveEffort === requestedEffort, reasoningMismatch: false }
          : {})),
      evidenceSource: 'agy_transcript',
      evidenceAt: at,
      runtimeVerified: true,
      ...(orchestratorProof ? { orchestratorProof } : {}),
    }
  }

  return {
    ok: false,
    mismatch: input.priorModelMismatch === true,
    unconfirmed: input.priorModelMismatch !== true,
    hasRuntimeRecords: false,
    confirmedModel: input.priorConfirmedModel ?? null,
    confirmedReasoningEffort: input.priorConfirmedEffort ?? null,
    reasoningConfirmed: input.priorReasoningConfirmed,
    reasoningMismatch: input.priorReasoningMismatch,
    evidenceSource: input.priorEvidenceSource ?? null,
    evidenceAt: input.priorEvidenceAt ?? null,
    runtimeVerified: false,
    reason: `model_unconfirmed: 缺少本次执行的实际推理记录（要求 ${requestedModel ?? 'default'}/${requestedEffort ?? 'default'}，仅有配置确认 ${input.priorEvidenceSource ?? 'none'}）`,
  }
}

export function evaluateCodexRuntimeEvidence(input: {
  readonly rollout: CodexRolloutModelEvidence | null
  readonly requestedModel: string | null
  readonly requestedReasoningEffort?: ReasoningEffort | null
  readonly turnModel?: string | null
  readonly turnEffort?: ReasoningEffort | null
  readonly priorConfirmedModel?: string | null
  readonly priorConfirmedEffort?: ReasoningEffort | null
  readonly priorModelMismatch?: boolean
  readonly priorReasoningConfirmed?: boolean
  readonly priorReasoningMismatch?: boolean
  readonly priorEvidenceSource?: ModelEvidenceSource | null
  readonly priorEvidenceAt?: string | null
}): RuntimeModelProofVerdict {
  const requestedModel = input.requestedModel?.trim() || null
  const requestedEffort = input.requestedReasoningEffort ?? null
  if (!requestedModel && !requestedEffort) {
    return {
      ok: true,
      mismatch: false,
      unconfirmed: false,
      hasRuntimeRecords: false,
      confirmedModel: input.priorConfirmedModel ?? null,
      confirmedReasoningEffort: input.priorConfirmedEffort ?? null,
      reasoningConfirmed: input.priorReasoningConfirmed,
      reasoningMismatch: input.priorReasoningMismatch,
      evidenceSource: input.priorEvidenceSource ?? null,
      evidenceAt: input.priorEvidenceAt ?? null,
      runtimeVerified: false,
    }
  }

  const rolloutEv = input.rollout
  if (rolloutEv && rolloutEv.turnContextCount > 0) {
    const at = rolloutEv.latestAt ?? new Date().toISOString()
    const actualModel = rolloutEv.latestModel ?? rolloutEv.models[0] ?? input.turnModel ?? input.priorConfirmedModel ?? null
    const actualEffort = rolloutEv.latestEffort ?? rolloutEv.efforts[0] ?? input.turnEffort ?? input.priorConfirmedEffort ?? null
    const modelMismatch = Boolean(requestedModel && rolloutEv.models.some(m => m !== requestedModel))
    const modelConfirmed = Boolean(requestedModel && !modelMismatch && rolloutEv.models.length > 0 && rolloutEv.models.every(m => m === requestedModel))
    const effortMismatch = Boolean(requestedEffort && rolloutEv.efforts.some(e => e !== requestedEffort))
    const effortConfirmed = !requestedEffort || (!effortMismatch && rolloutEv.efforts.length > 0 && rolloutEv.efforts.every(e => e === requestedEffort))
    if (modelMismatch) {
      return {
        ok: false,
        mismatch: true,
        unconfirmed: false,
        hasRuntimeRecords: true,
        confirmedModel: actualModel,
        confirmedReasoningEffort: actualEffort,
        reasoningConfirmed: effortConfirmed,
        reasoningMismatch: effortMismatch,
        evidenceSource: 'codex_rollout',
        evidenceAt: at,
        runtimeVerified: false,
        reason: `Codex 实际推理模型 ${actualModel} 与要求模型 ${requestedModel} 不一致`,
      }
    }
    if (effortMismatch) {
      return {
        ok: false,
        mismatch: false,
        unconfirmed: false,
        hasRuntimeRecords: true,
        confirmedModel: actualModel,
        confirmedReasoningEffort: actualEffort,
        reasoningConfirmed: false,
        reasoningMismatch: true,
        evidenceSource: 'codex_rollout',
        evidenceAt: at,
        runtimeVerified: false,
        reason: `Codex 实际推理档位 ${actualEffort} 与要求档位 ${requestedEffort} 不一致`,
      }
    }
    if ((requestedModel && !modelConfirmed) || (requestedEffort && !effortConfirmed)) {
      return {
        ok: false,
        mismatch: false,
        unconfirmed: true,
        hasRuntimeRecords: true,
        confirmedModel: actualModel,
        confirmedReasoningEffort: actualEffort,
        reasoningConfirmed: effortConfirmed,
        reasoningMismatch: false,
        evidenceSource: 'codex_rollout',
        evidenceAt: at,
        runtimeVerified: false,
        reason: `model_unconfirmed: Codex rollout 缺少完整模型或推理档位证明（要求 ${requestedModel ?? 'default'}/${requestedEffort ?? 'default'}）`,
      }
    }
    return {
      ok: true,
      mismatch: false,
      unconfirmed: false,
      hasRuntimeRecords: true,
      confirmedModel: actualModel,
      confirmedReasoningEffort: actualEffort,
      reasoningConfirmed: effortConfirmed,
      reasoningMismatch: false,
      evidenceSource: 'codex_rollout',
      evidenceAt: at,
      runtimeVerified: true,
    }
  }

  return {
    ok: false,
    mismatch: input.priorModelMismatch === true,
    unconfirmed: input.priorModelMismatch !== true,
    hasRuntimeRecords: false,
    confirmedModel: input.priorConfirmedModel ?? null,
    confirmedReasoningEffort: input.priorConfirmedEffort ?? null,
    reasoningConfirmed: input.priorReasoningConfirmed,
    reasoningMismatch: input.priorReasoningMismatch,
    evidenceSource: input.priorEvidenceSource ?? null,
    evidenceAt: input.priorEvidenceAt ?? null,
    runtimeVerified: false,
    reason: `model_unconfirmed: 缺少本次执行的 Codex 实际推理记录（要求 ${requestedModel ?? 'default'}/${requestedEffort ?? 'default'}）`,
  }
}

export function evaluateCompletionModelProof(input: {
  readonly adapterName: string
  readonly modelMeta: AssignmentModelRecord | undefined
  readonly specifiedModel: string | null
  readonly specifiedReasoningEffort: ReasoningEffort | null
  readonly modelLocked: boolean
  readonly runtimeCheck?: (Omit<RuntimeModelProofVerdict, 'hasRuntimeRecords' | 'runtimeVerified'> & { readonly runtimeVerified?: boolean }) | null
}): {
  readonly nextModelMeta: AssignmentModelRecord | undefined
  readonly ok: boolean
  readonly failReason: string | null
} {
  let latestModelMeta = input.modelMeta
  if (input.runtimeCheck) {
    const rc = input.runtimeCheck
    const runtimeVerified = rc.runtimeVerified === true
    latestModelMeta = {
      ...(input.modelMeta ?? {}),
      confirmedModel: rc.confirmedModel ?? input.modelMeta?.confirmedModel ?? null,
      modelConfirmed: runtimeVerified ? true : (rc.mismatch ? false : input.modelMeta?.modelConfirmed === true),
      modelMismatch: rc.mismatch,
      modelUnconfirmed: rc.unconfirmed,
      runtimeModelConfirmed: runtimeVerified,
      runtimeConfirmedModel: runtimeVerified ? (rc.confirmedModel ?? null) : null,
      ...(rc.evidenceSource ? { modelEvidenceSource: rc.evidenceSource } : {}),
      ...(rc.evidenceAt ? { modelEvidenceAt: rc.evidenceAt } : {}),
      ...(rc.confirmedReasoningEffort !== undefined ? { confirmedReasoningEffort: rc.confirmedReasoningEffort } : {}),
      ...(rc.reasoningConfirmed !== undefined ? { reasoningConfirmed: rc.reasoningConfirmed } : {}),
      ...(rc.reasoningMismatch !== undefined ? { reasoningMismatch: rc.reasoningMismatch } : {}),
      ...(rc.orchestratorProof !== undefined ? { orchestratorProof: rc.orchestratorProof } : {}),
    }
    if (!rc.ok || !runtimeVerified) {
      const effectiveReqModel = input.modelMeta?.specifiedModel ?? input.specifiedModel ?? input.modelMeta?.requestedModel ?? input.modelMeta?.selectedModel ?? null
      const effectiveReqEffort = input.modelMeta?.specifiedReasoningEffort ?? input.specifiedReasoningEffort ?? (effectiveReqModel ? (input.modelMeta?.requestedReasoningEffort ?? null) : null)
      return {
        nextModelMeta: latestModelMeta,
        ok: false,
        failReason: rc.reason ?? `model_unconfirmed: 缺少本次执行的实际推理证据（要求 ${effectiveReqModel ?? 'default'}/${effectiveReqEffort ?? 'default'}）`,
      }
    }
  }
  const lockedModel = latestModelMeta?.specifiedModel ?? input.specifiedModel ?? null
  const actualConfirmed = latestModelMeta?.confirmedModel ?? null
  const isAgyAdapter = input.adapterName === 'agy-cli' || input.adapterName === 'agy-app'
  const safeExpectedHostName = lockedModel && latestModelMeta?.hostModelName && agyModelsMatch(latestModelMeta.hostModelName, lockedModel)
    ? latestModelMeta.hostModelName
    : null
  const lockedModelMismatch = Boolean(
    lockedModel
    && actualConfirmed
    && (isAgyAdapter
      ? !agyModelsMatch(actualConfirmed, lockedModel, safeExpectedHostName)
      : actualConfirmed !== lockedModel),
  )
  const modelMismatch = latestModelMeta?.modelMismatch === true || lockedModelMismatch
  if (input.modelLocked && (modelMismatch || latestModelMeta?.reasoningMismatch === true)) {
    return {
      nextModelMeta: latestModelMeta,
      ok: false,
      failReason: `实证模型或推理档位与锁定要求不符（要求 ${lockedModel ?? 'default'}，实证 ${actualConfirmed ?? '未知'}），禁止按原要求报成功`,
    }
  }
  if (input.modelLocked && latestModelMeta?.orchestratorProof) {
    const oCfg = latestModelMeta.orchestratorConfig
    const oProof = latestModelMeta.orchestratorProof
    if (oCfg?.planner?.trim() && oProof.planner.status !== 'confirmed') {
      const isMismatch = oProof.planner.status === 'mismatch'
      return {
        nextModelMeta: {
          ...latestModelMeta,
          modelConfirmed: isMismatch ? false : latestModelMeta.modelConfirmed,
          modelMismatch: isMismatch ? true : latestModelMeta.modelMismatch === true,
          modelUnconfirmed: isMismatch ? false : true,
          runtimeModelConfirmed: false,
          runtimeConfirmedModel: null,
        },
        ok: false,
        failReason: `${isMismatch ? 'orchestrator_planner_mismatch' : 'model_unconfirmed'}: 已锁定 Orchestrator Planner ${oCfg.planner}，但宿主转录仅记录 ${oProof.planner.actual ?? '无'}（状态=${oProof.planner.status}），无法实证具体子模型`,
      }
    }
    if (
      oCfg?.executor?.trim()
      && oProof.executor.status !== 'not_invoked'
      && oProof.executor.status !== 'confirmed'
    ) {
      const isMismatch = oProof.executor.status === 'mismatch'
      return {
        nextModelMeta: {
          ...latestModelMeta,
          modelConfirmed: isMismatch ? false : latestModelMeta.modelConfirmed,
          modelMismatch: isMismatch ? true : latestModelMeta.modelMismatch === true,
          modelUnconfirmed: isMismatch ? false : true,
          runtimeModelConfirmed: false,
          runtimeConfirmedModel: null,
        },
        ok: false,
        failReason: `${isMismatch ? 'orchestrator_executor_mismatch' : 'model_unconfirmed'}: 已锁定 Orchestrator Executor ${oCfg.executor}，但宿主转录仅记录 ${oProof.executor.hostRecorded ?? '无'}（状态=${oProof.executor.status}），无法实证具体子模型`,
      }
    }
  }
  return {
    nextModelMeta: latestModelMeta,
    ok: true,
    failReason: null,
  }
}
