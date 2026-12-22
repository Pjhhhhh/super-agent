import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { AgyObservedModelConfig } from '../src/model-evidence.ts'
import {
  applyAgySessionModel,
  evaluateAgyRuntimeEvidence,
  evaluateCodexRuntimeEvidence,
  evaluateCompletionModelProof,
  type AgyModelRpcPort,
} from '../src/model-proof.ts'

const MODELS_OBJ = {
  availableModels: [
    { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
    { modelId: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
  ],
}

function makeMemoryPort(
  handler: (method: string, params: Record<string, unknown>, setObs: (cfg: AgyObservedModelConfig | null) => void) => Promise<unknown> | unknown,
): AgyModelRpcPort {
  let obs: AgyObservedModelConfig | null = null
  return {
    sendRpc: async (method, params) => await handler(method, params, next => { obs = next }),
    getObservedConfig: () => obs,
    resetObservedConfig: () => { obs = null },
  }
}

test('model-proof: applyAgySessionModel 覆盖 5 级确认管线、429 透传与档位校验', async () => {
  const direct = await applyAgySessionModel({
    sessionId: 's-1',
    roleModel: { model: 'gemini-helium-low' },
    modelsObj: MODELS_OBJ,
    logDirCandidates: [],
    port: makeMemoryPort(method => method === 'session/set_model' ? { modelId: 'gemini-helium-low' } : {}),
  })
  assert.equal(direct.modelConfirmed, true)
  assert.equal(direct.modelEvidenceSource, 'acp_set_model_result')
  assert.equal(direct.explicitModelMismatch, false)

  const viaUpdate = await applyAgySessionModel({
    sessionId: 's-2',
    roleModel: { model: 'gemini-helium-low' },
    modelsObj: MODELS_OBJ,
    logDirCandidates: [],
    port: makeMemoryPort((method, _p, setObs) => {
      if (method === 'session/set_model') {
        setObs({ modelId: 'gemini-helium-low', modelName: 'Gemini Helium (Low)', thoughtLevel: null, source: 'acp_session_update', at: '2026-12-22T00:00:00Z' })
        return {}
      }
      return {}
    }),
  })
  assert.equal(viaUpdate.modelConfirmed, true)
  assert.equal(viaUpdate.modelEvidenceSource, 'acp_session_update')

  const viaConfigCombo = await applyAgySessionModel({
    sessionId: 's-3',
    roleModel: { model: 'gemini-4-neon-medium' },
    modelsObj: MODELS_OBJ,
    logDirCandidates: [],
    port: makeMemoryPort(method => {
      if (method === 'session/set_model') return {}
      return {
        configOptions: [
          { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }] },
          { id: 'thought_level', currentValue: 'medium' },
        ],
      }
    }),
  })
  assert.equal(viaConfigCombo.modelConfirmed, true)
  assert.equal(viaConfigCombo.modelEvidenceSource, 'acp_config_options')

  const logDir = mkdtempSync(join(tmpdir(), 'sa-mp-log-'))
  try {
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      join(logDir, 'acp-server-123.log'),
      'Language server version: 1.6.1\nSwitching model in session s-4 to: Gemini Helium (Low) (enum: MODEL_PLACEHOLDER_M558)\n',
    )
    const viaLog = await applyAgySessionModel({
      sessionId: 's-4',
      roleModel: { model: 'gemini-helium-low' },
      modelsObj: MODELS_OBJ,
      logDirCandidates: [logDir],
      port: makeMemoryPort(() => ({})),
    })
    assert.equal(viaLog.modelConfirmed, true)
    assert.equal(viaLog.modelEvidenceSource, 'agy_acp_server_log')
    assert.equal(viaLog.hostModelName, 'Gemini Helium (Low)')
  } finally {
    rmSync(logDir, { recursive: true, force: true })
  }

  const unconfirmed = await applyAgySessionModel({
    sessionId: 's-5',
    roleModel: { model: 'gemini-helium-low' },
    modelsObj: MODELS_OBJ,
    logDirCandidates: [],
    port: makeMemoryPort(() => ({})),
  })
  assert.equal(unconfirmed.modelConfirmed, false)
  assert.equal(unconfirmed.modelUnconfirmed, true)
  assert.equal(unconfirmed.explicitModelMismatch, false)

  const mismatch = await applyAgySessionModel({
    sessionId: 's-6',
    roleModel: { model: 'gemini-helium-low' },
    modelsObj: MODELS_OBJ,
    logDirCandidates: [],
    port: makeMemoryPort(() => ({ modelId: 'gemini-4-neon-medium' })),
  })
  assert.equal(mismatch.modelConfirmed, false)
  assert.equal(mismatch.modelMismatch, true)
  assert.equal(mismatch.explicitModelMismatch, true)

  await assert.rejects(() => applyAgySessionModel({
    sessionId: 's-7',
    roleModel: { model: 'gemini-helium-low' },
    modelsObj: MODELS_OBJ,
    logDirCandidates: [],
    rethrow429: true,
    port: makeMemoryPort(() => {
      const err = new Error('rate limit') as Error & { status: number }
      err.status = 429
      throw err
    }),
  }), /rate limit/)

  const badEffort = await applyAgySessionModel({
    sessionId: 's-8',
    roleModel: { model: 'gpt-custom', reasoningEffort: 'low' },
    logDirCandidates: [],
    port: makeMemoryPort(method => {
      if (method === 'session/set_model') return { modelId: 'gpt-custom' }
      return { configOptions: [{ id: 'thought_level', currentValue: 'high' }] }
    }),
  })
  assert.equal(badEffort.reasoningConfirmed, false)
  assert.equal(badEffort.reasoningMismatch, true)
})

test('model-proof: 运行时证明裁决防污染 hostModelName，结单裁决不泄露 AGY 逻辑至 Domain', () => {
  const noAgy = evaluateAgyRuntimeEvidence({
    transcript: null,
    requestedModel: 'gemini-helium-low',
    priorEvidenceSource: 'acp_config_options',
  })
  assert.equal(noAgy.hasRuntimeRecords, false)
  assert.equal(noAgy.ok, false)
  assert.equal(noAgy.unconfirmed, true)
  assert.equal(noAgy.runtimeVerified, false)

  const noModelField = evaluateAgyRuntimeEvidence({
    transcript: { transcriptPath: '/tmp/t.jsonl', plannerStepCount: 1, models: [], latestModel: null, latestAt: '2026-12-22T00:00:00Z' },
    requestedModel: 'gemini-helium-low',
  })
  assert.equal(noModelField.hasRuntimeRecords, true)
  assert.equal(noModelField.ok, false)
  assert.equal(noModelField.unconfirmed, true)

  const poisonedHost = evaluateAgyRuntimeEvidence({
    transcript: { transcriptPath: '/tmp/t.jsonl', plannerStepCount: 1, models: ['gemini-4-neon-medium'], latestModel: 'gemini-4-neon-medium', latestAt: '2026-12-22T00:00:00Z' },
    requestedModel: 'gemini-helium-low',
    hostModelName: 'Gemini Neon (Medium)',
    modelsObj: MODELS_OBJ,
  })
  assert.equal(poisonedHost.ok, false)
  assert.equal(poisonedHost.mismatch, true)

  const badCodexEffort = evaluateCodexRuntimeEvidence({
    rollout: { rolloutPath: '/tmp/r.jsonl', turnContextCount: 1, models: ['gpt-6.2-sol'], efforts: ['high'], latestModel: 'gpt-6.2-sol', latestEffort: 'high', latestAt: '2026-12-22T00:00:00Z' },
    requestedModel: 'gpt-6.2-sol',
    requestedReasoningEffort: 'low',
  })
  assert.equal(badCodexEffort.hasRuntimeRecords, true)
  assert.equal(badCodexEffort.ok, false)
  assert.equal(badCodexEffort.reasoningMismatch, true)

  const agyDisplayOk = evaluateCompletionModelProof({
    adapterName: 'agy-cli',
    modelMeta: { specifiedModel: 'gemini-helium-low', modelLocked: true, confirmedModel: 'Gemini Helium (Low)' },
    specifiedModel: 'gemini-helium-low',
    specifiedReasoningEffort: null,
    modelLocked: true,
    runtimeCheck: {
      ok: true,
      mismatch: false,
      unconfirmed: false,
      confirmedModel: 'Gemini Helium (Low)',
      evidenceSource: 'agy_transcript',
      evidenceAt: '2026-12-22T00:00:00Z',
      runtimeVerified: true,
    },
  })
  assert.equal(agyDisplayOk.ok, true)

  const codexMismatch = evaluateCompletionModelProof({
    adapterName: 'codex-app-server',
    modelMeta: { specifiedModel: 'gpt-6.2-sol', modelLocked: true, confirmedModel: 'gpt-6.2-sol' },
    specifiedModel: 'gpt-6.2-sol',
    specifiedReasoningEffort: 'low',
    modelLocked: true,
    runtimeCheck: {
      ok: true,
      mismatch: false,
      unconfirmed: false,
      confirmedModel: 'gpt-6.3-astra',
      evidenceSource: 'codex_rollout',
      evidenceAt: '2026-12-22T00:00:00Z',
      runtimeVerified: true,
    },
  })
  assert.equal(codexMismatch.ok, false)

  const missingRuntime = evaluateCompletionModelProof({
    adapterName: 'agy-cli',
    modelMeta: { specifiedModel: 'gemini-helium-low', modelLocked: true, confirmedModel: 'gemini-helium-low', modelConfirmed: true, modelEvidenceSource: 'acp_config_options' },
    specifiedModel: 'gemini-helium-low',
    specifiedReasoningEffort: null,
    modelLocked: true,
    runtimeCheck: {
      ok: false,
      mismatch: false,
      unconfirmed: true,
      confirmedModel: 'gemini-helium-low',
      evidenceSource: 'acp_config_options',
      evidenceAt: null,
      runtimeVerified: false,
    },
  })
  assert.equal(missingRuntime.ok, false)
  assert.equal(missingRuntime.nextModelMeta?.runtimeModelConfirmed, false)
})

test('model-proof: AGY Orchestrator 双模型证明允许同会话 worker-agy 执行步并拦截非法模型', () => {
  const orchestratorModelsObj = {
    availableModels: [
      { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
    ],
  }
  const validDual = evaluateAgyRuntimeEvidence({
    transcript: {
      transcriptPath: '/tmp/orch.jsonl',
      plannerStepCount: 3,
      models: ['gemini-pro-orchestrator-neon', 'gemini-flash-worker-agy'],
      latestModel: 'gemini-flash-worker-agy',
      latestAt: '2026-12-22T09:15:17Z',
    },
    requestedModel: 'gemini-pro-orchestrator-neon',
    hostModelName: 'Orchestrator (Neon)',
    modelsObj: orchestratorModelsObj,
  })
  assert.equal(validDual.ok, true)
  assert.equal(validDual.mismatch, false)
  assert.equal(validDual.runtimeVerified, true)
  assert.equal(validDual.confirmedModel, 'gemini-pro-orchestrator-neon')

  const lockedOk = evaluateCompletionModelProof({
    adapterName: 'agy-cli',
    modelMeta: {
      specifiedModel: 'gemini-pro-orchestrator-neon',
      hostModelName: 'Orchestrator (Neon)',
      confirmedModel: 'Orchestrator (Neon)',
      modelLocked: true,
    },
    specifiedModel: 'gemini-pro-orchestrator-neon',
    specifiedReasoningEffort: null,
    modelLocked: true,
    runtimeCheck: validDual,
  })
  assert.equal(lockedOk.ok, true)

  const wrongThirdModel = evaluateAgyRuntimeEvidence({
    transcript: {
      transcriptPath: '/tmp/orch-bad.jsonl',
      plannerStepCount: 2,
      models: ['gemini-pro-orchestrator-neon', 'gemini-helium-low'],
      latestModel: 'gemini-helium-low',
      latestAt: '2026-12-22T09:15:17Z',
    },
    requestedModel: 'gemini-pro-orchestrator-neon',
    hostModelName: 'Orchestrator (Neon)',
    modelsObj: orchestratorModelsObj,
  })
  assert.equal(wrongThirdModel.ok, false)
  assert.equal(wrongThirdModel.mismatch, true)

  const workerOnlyNoOrch = evaluateAgyRuntimeEvidence({
    transcript: {
      transcriptPath: '/tmp/orch-missing.jsonl',
      plannerStepCount: 1,
      models: ['gemini-flash-worker-agy'],
      latestModel: 'gemini-flash-worker-agy',
      latestAt: '2026-12-22T09:15:17Z',
    },
    requestedModel: 'gemini-pro-orchestrator-neon',
    modelsObj: orchestratorModelsObj,
  })
  assert.equal(workerOnlyNoOrch.ok, false)
  assert.equal(workerOnlyNoOrch.mismatch, true)
})
