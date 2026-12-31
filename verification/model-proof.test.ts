import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings, type RoleModel } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import {
  ensureIsolatedAgyGeminiDir,
  ensureIsolatedAgyWorkerGeminiDir,
  syncIsolatedAgyOrchestratorSettings,
} from '../src/adapters/agy-host.ts'
import type { AgyObservedModelConfig } from '../src/adapters/agy-model-session.ts'
import {
  applyAgySessionModel,
  evaluateAgyRuntimeEvidence,
  evaluateCodexRuntimeEvidence,
  evaluateCompletionModelProof,
  type AgyModelRpcPort,
} from '../src/model-proof.ts'
import { resolvePaths } from '../src/paths.ts'
import {
  loadHostRoutingSettings,
  readAgyAppOrchestratorSettings,
  readAgyCliOrchestratorSettings,
  resolveOrchestratorSnapshot,
} from '../src/settings.ts'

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
  assert.equal(validDual.orchestratorProof?.planner.status, 'confirmed')
  assert.equal(validDual.orchestratorProof?.planner.actual, 'gemini-pro-orchestrator-neon')
  assert.equal(validDual.orchestratorProof?.executor.status, 'alias_only')
  assert.equal(validDual.orchestratorProof?.executor.hostRecorded, 'gemini-flash-worker-agy')
  assert.equal(validDual.orchestratorProof?.executor.actual, null)

  const plannerOnly = evaluateAgyRuntimeEvidence({
    transcript: {
      transcriptPath: '/tmp/orch-planner-only.jsonl',
      plannerStepCount: 2,
      models: ['gemini-pro-orchestrator-neon'],
      latestModel: 'gemini-pro-orchestrator-neon',
      latestAt: '2026-12-22T09:15:17Z',
    },
    requestedModel: 'gemini-pro-orchestrator-neon',
    hostModelName: 'Orchestrator (Neon)',
    modelsObj: orchestratorModelsObj,
  })
  assert.equal(plannerOnly.ok, true)
  assert.equal(plannerOnly.runtimeVerified, true)
  assert.equal(plannerOnly.orchestratorProof?.planner.status, 'confirmed')
  assert.equal(plannerOnly.orchestratorProof?.executor.status, 'not_invoked')

  const workerOnlyWithPriorConfig = evaluateAgyRuntimeEvidence({
    transcript: {
      transcriptPath: '/tmp/orch-worker-only-prior.jsonl',
      plannerStepCount: 1,
      models: ['gemini-flash-worker-agy'],
      latestModel: 'gemini-flash-worker-agy',
      latestAt: '2026-12-22T09:15:17Z',
    },
    requestedModel: 'gemini-pro-orchestrator-neon',
    hostModelName: 'Orchestrator (Neon)',
    priorConfirmedModel: 'Orchestrator (Neon)',
    modelsObj: orchestratorModelsObj,
  })
  assert.equal(workerOnlyWithPriorConfig.ok, false)
  assert.equal(workerOnlyWithPriorConfig.unconfirmed, true)
  assert.equal(workerOnlyWithPriorConfig.mismatch, false)
  assert.equal(workerOnlyWithPriorConfig.runtimeVerified, false)
  assert.equal(workerOnlyWithPriorConfig.confirmedModel, null)
  assert.equal(workerOnlyWithPriorConfig.orchestratorProof?.planner.status, 'unconfirmed')
  assert.equal(workerOnlyWithPriorConfig.orchestratorProof?.executor.status, 'alias_only')
  assert.equal(workerOnlyWithPriorConfig.orchestratorProof?.executor.actual, null)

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
  assert.equal(lockedOk.nextModelMeta?.orchestratorProof?.executor.status, 'alias_only')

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

test('settings & domain: Orchestrator 配置校验、AGY App config.json 跟随、优先级与隔离目录同步', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sa-orch-cfg-'))
  try {
    const appConfigPath = join(dir, 'config.json')
    const settingsPath = join(dir, 'settings.json')
    const fakeCliSettingsDir = join(dir, 'antigravity-cli')
    mkdirSync(fakeCliSettingsDir, { recursive: true })
    writeFileSync(join(fakeCliSettingsDir, 'settings.json'), JSON.stringify({
      orchestrator: { planner: 'WRONG_CLI_PLANNER', executor: 'WRONG_CLI_EXECUTOR' },
    }), 'utf8')

    writeFileSync(appConfigPath, JSON.stringify({
      userSettings: {
        orchestratorModel: 'MODEL_UNSPECIFIED',
        orchestratorExecutorModel: 'MODEL_UNSPECIFIED',
      },
    }), 'utf8')
    const defaultSnap = readAgyAppOrchestratorSettings({ configPath: appConfigPath, model: 'gemini-pro-orchestrator-neon' })
    assert.equal(defaultSnap.source, 'agy-app')
    assert.equal(defaultSnap.planner, null)
    assert.equal(defaultSnap.executor, null)
    assert.equal(defaultSnap.plannerSource, 'agy-app-unspecified')
    assert.equal(defaultSnap.executorSource, 'agy-app-unspecified')

    writeFileSync(appConfigPath, JSON.stringify({
      userSettings: {
        orchestratorModel: 'gemini-4-carbon-high',
        orchestratorExecutorModel: 'gemini-4-neon-medium',
      },
    }), 'utf8')
    const customSnap = readAgyAppOrchestratorSettings({ configPath: appConfigPath, model: 'gemini-pro-orchestrator-neon' })
    assert.equal(customSnap.planner, 'gemini-4-carbon-high')
    assert.equal(customSnap.executor, 'gemini-4-neon-medium')
    assert.equal(customSnap.plannerSource, 'agy-app-setting')
    assert.equal(customSnap.executorSource, 'agy-app-setting')

    writeFileSync(settingsPath, JSON.stringify({
      schemaVersion: 2,
      pools: {
        'agy-cli': {
          maxWorkers: 4,
          adapter: 'agy-cli',
          roles: {
            router: { model: 'gemini-helium-low' },
            worker: { model: 'gemini-pro-orchestrator-neon', orchestrator: { source: 'agy-app' } },
            watchdog: { model: 'gemini-helium-low' },
          },
        },
      },
    }), 'utf8')
    const loadedAgyApp = loadHostRoutingSettings(settingsPath)
    assert.deepEqual(loadedAgyApp.pools['agy-cli'].roles.worker.orchestrator, { source: 'agy-app' })
    assert.equal(loadedAgyApp.pools['agy-cli'].roles.router.orchestrator, undefined)
    assert.equal(loadedAgyApp.pools['agy-cli'].roles.watchdog.orchestrator, undefined)

    writeFileSync(settingsPath, JSON.stringify({
      schemaVersion: 2,
      pools: {
        'agy-cli': {
          maxWorkers: 4,
          adapter: 'agy-cli',
          roles: {
            router: { model: 'gemini-helium-low' },
            worker: {
              model: 'gemini-pro-orchestrator-neon',
              orchestrator: {
                source: 'explicit',
                planner: 'gemini-4-neon-high',
                executor: 'gemini-helium-high',
              },
            },
            watchdog: { model: 'gemini-helium-low' },
          },
        },
      },
    }), 'utf8')
    const loadedExplicit = loadHostRoutingSettings(settingsPath)
    const expSnap = resolveOrchestratorSnapshot(loadedExplicit.pools['agy-cli'].roles.worker)
    assert.equal(expSnap?.source, 'explicit')
    assert.equal(expSnap?.planner, 'gemini-4-neon-high')
    assert.equal(expSnap?.executor, 'gemini-helium-high')

    writeFileSync(settingsPath, JSON.stringify({
      schemaVersion: 2,
      pools: {
        'agy-cli': {
          roles: {
            worker: { model: 'gemini-4-neon-high', orchestrator: { source: 'agy-app' } },
          },
        },
      },
    }), 'utf8')
    assert.throws(() => loadHostRoutingSettings(settingsPath), /Orchestrator/)

    writeFileSync(settingsPath, JSON.stringify({
      schemaVersion: 2,
      pools: {
        'agy-cli': {
          roles: {
            worker: { model: 'gemini-pro-orchestrator-neon', orchestrator: { source: 'agy-app', planner: 'x' } },
          },
        },
      },
    }), 'utf8')
    assert.throws(() => loadHostRoutingSettings(settingsPath), /禁止同时指定/)

    const geminiDir = ensureIsolatedAgyGeminiDir(join(dir, 'sa-home'))
    syncIsolatedAgyOrchestratorSettings(geminiDir, customSnap)
    assert.equal(readFileSync(join(geminiDir, 'config', 'mcp_config.json'), 'utf8'), '{"mcpServers":{}}\n')
    const isolatedCliCfg = JSON.parse(readFileSync(join(geminiDir, 'antigravity-cli', 'settings.json'), 'utf8')) as {
      orchestrator?: { planner?: string; executor?: string }
    }
    assert.deepEqual(isolatedCliCfg.orchestrator, { planner: 'gemini-4-carbon-high', executor: 'gemini-4-neon-medium' })
    const isolatedAppCfgPath = join(geminiDir, 'config', 'config.json')
    writeFileSync(isolatedAppCfgPath, JSON.stringify({
      userSettings: {
        orchestratorModel: 'gemini-4-carbon-high',
        orchestratorExecutorModel: 'gemini-4-neon-medium',
      },
    }), 'utf8')
    syncIsolatedAgyOrchestratorSettings(geminiDir, customSnap)
    const isolatedAppCfg = JSON.parse(readFileSync(isolatedAppCfgPath, 'utf8')) as {
      userSettings?: { orchestratorModel?: string; orchestratorExecutorModel?: string }
    }
    assert.equal(isolatedAppCfg.userSettings?.orchestratorModel, 'MODEL_UNSPECIFIED')
    assert.equal(isolatedAppCfg.userSettings?.orchestratorExecutorModel, 'MODEL_UNSPECIFIED')

    const capturedModels: RoleModel[] = []
    const baseAdapter = new InMemoryExecutorAdapter()
    const spyAdapter = {
      ...baseAdapter,
      adapter: baseAdapter.adapter,
      startAssignment: async (ctx: Parameters<typeof baseAdapter.startAssignment>[0], roleModel: RoleModel) => {
        capturedModels.push(roleModel)
        return await baseAdapter.startAssignment(ctx, roleModel)
      },
      deliverInput: baseAdapter.deliverInput.bind(baseAdapter),
      requestStop: baseAdapter.requestStop.bind(baseAdapter),
      confirmQuiescence: baseAdapter.confirmQuiescence.bind(baseAdapter),
    }
    const paths = resolvePaths({ homeDir: join(dir, 'domain-home') })
    const settings: HostRoutingSettings = {
      ...DEFAULT_HOST_ROUTING_SETTINGS,
      pools: {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
        'agy-cli': {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
          roles: {
            ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
            worker: { model: 'gemini-pro-orchestrator-neon', orchestrator: { source: 'agy-app' } },
          },
        },
      },
    }
    const domain = new Domain({
      dbPath: paths.dbPath,
      settings,
      agyAppConfigPath: appConfigPath,
    })
    try {
      const [tOrch, tSingle] = domain.submit({
        opId: 'orch-snap-1',
        workspace: dir,
        message: '验证快照与显式优先级',
        channel: { surface: 'agy-cli', clientSessionId: 'win-orch' },
        tasks: [
          { title: '默认跟随', instructions: '运行', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' },
          { title: '显式单模型', instructions: '运行', mode: 'live_read', role: 'worker', targetPool: 'agy-cli', model: 'gemini-helium-high' },
        ],
      })
      await domain.dispatchTick({ memory: spyAdapter })
      assert.equal(capturedModels.length, 2)
      assert.equal(capturedModels[0]!.resolvedOrchestrator?.planner, 'gemini-4-carbon-high')
      assert.equal(capturedModels[0]!.resolvedOrchestrator?.executor, 'gemini-4-neon-medium')
      assert.equal(capturedModels[1]!.model, 'gemini-helium-high')
      assert.equal(capturedModels[1]!.resolvedOrchestrator, undefined)
      assert.equal(domain.get(tOrch!.id)?.orchestratorConfig?.planner, 'gemini-4-carbon-high')
      assert.equal(domain.get(tSingle!.id)?.orchestratorConfig, undefined)

      writeFileSync(appConfigPath, JSON.stringify({
        userSettings: {
          orchestratorModel: 'gemini-4-neon-low',
          orchestratorExecutorModel: 'gemini-helium-low',
        },
      }), 'utf8')
      assert.equal(domain.get(tOrch!.id)?.orchestratorConfig?.planner, 'gemini-4-carbon-high')

      const [tNew] = domain.submit({
        opId: 'orch-snap-2',
        workspace: dir,
        message: '变更后新任务',
        channel: { surface: 'agy-cli', clientSessionId: 'win-orch' },
        tasks: [
          { title: '新跟随', instructions: '运行', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' },
        ],
      })
      await domain.dispatchTick({ memory: spyAdapter })
      assert.equal(domain.get(tNew!.id)?.orchestratorConfig?.planner, 'gemini-4-neon-low')
      assert.equal(domain.get(tNew!.id)?.orchestratorConfig?.executor, 'gemini-helium-low')
    } finally {
      domain.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-1/P0-2/P0-3: 隔离 Worker 目录防覆盖、failed 配置阻断启动与 Orchestrator 子模型证明', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sa-p0123-'))
  try {
    const dirA = ensureIsolatedAgyWorkerGeminiDir(dir, 'asg-a', 1, {
      source: 'explicit',
      planner: 'gemini-4-neon-high',
      executor: 'gemini-helium-high',
      plannerSource: 'explicit',
      executorSource: 'explicit',
    })
    const dirB = ensureIsolatedAgyWorkerGeminiDir(dir, 'asg-b', 1, {
      source: 'explicit',
      planner: 'gemini-4-carbon-low',
      executor: 'gemini-helium-low',
      plannerSource: 'explicit',
      executorSource: 'explicit',
    })
    assert.notEqual(dirA, dirB)
    const cfgA = JSON.parse(readFileSync(join(dirA, 'antigravity-cli', 'settings.json'), 'utf8')) as { orchestrator?: { executor?: string } }
    const cfgB = JSON.parse(readFileSync(join(dirB, 'antigravity-cli', 'settings.json'), 'utf8')) as { orchestrator?: { executor?: string } }
    assert.equal(cfgA.orchestrator?.executor, 'gemini-helium-high')
    assert.equal(cfgB.orchestrator?.executor, 'gemini-helium-low')

    const cliCfgPath = join(dir, 'cli-settings.json')
    writeFileSync(cliCfgPath, JSON.stringify({
      orchestrator: { planner: 'gemini-4-neon-high', executor: 'gemini-helium-high' },
    }), 'utf8')
    const cliSnap = readAgyCliOrchestratorSettings({ settingsPath: cliCfgPath })
    assert.equal(cliSnap.source, 'agy-cli')
    assert.equal(cliSnap.planner, 'gemini-4-neon-high')
    assert.equal(cliSnap.executor, 'gemini-helium-high')
    assert.equal(cliSnap.plannerSource, 'agy-cli-setting')

    const paths = resolvePaths({ homeDir: join(dir, 'blocked-home') })
    const missingAppCfg = join(dir, 'missing-config.json')
    const settings: HostRoutingSettings = {
      ...DEFAULT_HOST_ROUTING_SETTINGS,
      pools: {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
        'agy-cli': {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
          roles: {
            ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
            worker: { model: 'gemini-pro-orchestrator-neon', orchestrator: { source: 'agy-app' } },
          },
        },
      },
    }
    const domain = new Domain({ dbPath: paths.dbPath, settings, agyAppConfigPath: missingAppCfg })
    try {
      const [blockedTicket] = domain.submit({
        opId: 'orch-fail-block-1',
        workspace: dir,
        message: '配置缺失阻断启动',
        channel: { surface: 'agy-cli', clientSessionId: 'win-fail' },
        tasks: [{ title: '阻断任务', instructions: '运行', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      const handle = domain.beginLaunch(blockedTicket!.id)
      assert.equal(handle, null)
      const after = domain.get(blockedTicket!.id)!
      assert.equal(after.status, 'paused')
      assert.match(after.waitReason ?? '', /配置读取失败/)
    } finally {
      domain.close()
    }

    const orchModelsObj = {
      availableModels: [
        { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
      ],
    }
    const concreteExec = evaluateAgyRuntimeEvidence({
      transcript: {
        transcriptPath: '/tmp/orch-concrete-exec.jsonl',
        plannerStepCount: 2,
        models: ['gemini-pro-orchestrator-neon', 'gemini-helium-high'],
        latestModel: 'gemini-helium-high',
        latestAt: '2026-12-22T09:20:00Z',
      },
      requestedModel: 'gemini-pro-orchestrator-neon',
      orchestratorConfig: {
        source: 'explicit',
        planner: 'gemini-4-neon-high',
        executor: 'gemini-helium-high',
        plannerSource: 'explicit',
        executorSource: 'explicit',
      },
      modelsObj: orchModelsObj,
    })
    assert.equal(concreteExec.ok, true)
    assert.equal(concreteExec.orchestratorProof?.executor.status, 'confirmed')
    assert.equal(concreteExec.orchestratorProof?.executor.actual, 'gemini-helium-high')

    const familyConflict = evaluateAgyRuntimeEvidence({
      transcript: {
        transcriptPath: '/tmp/orch-family-conflict.jsonl',
        plannerStepCount: 1,
        models: ['gemini-pro-orchestrator-neon'],
        latestModel: 'gemini-pro-orchestrator-neon',
        latestAt: '2026-12-22T09:21:00Z',
      },
      requestedModel: 'gemini-pro-orchestrator-neon',
      orchestratorConfig: {
        source: 'explicit',
        planner: 'gemini-4-carbon-low',
        executor: 'gemini-helium-high',
        plannerSource: 'explicit',
        executorSource: 'explicit',
      },
      modelsObj: orchModelsObj,
    })
    assert.equal(familyConflict.ok, false)
    assert.equal(familyConflict.mismatch, true)
    assert.equal(familyConflict.orchestratorProof?.planner.status, 'mismatch')

    const outerOnly = evaluateAgyRuntimeEvidence({
      transcript: {
        transcriptPath: '/tmp/orch-outer-only.jsonl',
        plannerStepCount: 1,
        models: ['gemini-pro-orchestrator-neon'],
        latestModel: 'gemini-pro-orchestrator-neon',
        latestAt: '2026-12-22T09:22:00Z',
      },
      requestedModel: 'gemini-pro-orchestrator-neon',
      orchestratorConfig: {
        source: 'explicit',
        planner: 'gemini-4-neon-high',
        executor: 'gemini-helium-high',
        plannerSource: 'explicit',
        executorSource: 'explicit',
      },
      modelsObj: orchModelsObj,
    })
    assert.equal(outerOnly.ok, true)
    assert.equal(outerOnly.orchestratorProof?.planner.status, 'outer_only')

    const lockedHighProof = evaluateCompletionModelProof({
      adapterName: 'agy-cli',
      modelMeta: {
        specifiedModel: 'gemini-pro-orchestrator-neon',
        modelLocked: true,
        orchestratorConfig: {
          source: 'explicit',
          planner: 'gemini-4-neon-high',
          executor: 'gemini-helium-high',
          plannerSource: 'explicit',
          executorSource: 'explicit',
        },
      },
      specifiedModel: 'gemini-pro-orchestrator-neon',
      specifiedReasoningEffort: null,
      modelLocked: true,
      runtimeCheck: outerOnly,
    })
    assert.equal(lockedHighProof.ok, false)
    assert.equal(lockedHighProof.nextModelMeta?.runtimeModelConfirmed, false)
    assert.equal(lockedHighProof.nextModelMeta?.modelUnconfirmed, true)

    const emptyAppCfg = join(dir, 'empty-app-config.json')
    writeFileSync(emptyAppCfg, JSON.stringify({
      userSettings: {
        orchestratorModel: 'MODEL_UNSPECIFIED',
        orchestratorExecutorModel: 'MODEL_UNSPECIFIED',
      },
    }), 'utf8')
    const emptySnap = readAgyAppOrchestratorSettings({ configPath: emptyAppCfg, model: 'gemini-pro-orchestrator-neon' })
    assert.ok(emptySnap.warning && emptySnap.warning.includes('MODEL_UNSPECIFIED'))
    const lockDomain = new Domain({ dbPath: resolvePaths({ homeDir: join(dir, 'lock-empty-home') }).dbPath, settings, agyAppConfigPath: emptyAppCfg })
    try {
      const [tLockedEmpty] = lockDomain.submit({
        opId: 'orch-lock-empty-1',
        workspace: dir,
        message: '空子模型锁定阻断',
        channel: { surface: 'agy-cli', clientSessionId: 'win-lock-empty' },
        tasks: [{
          title: '锁定空配置',
          instructions: 'run',
          mode: 'live_read',
          role: 'worker',
          targetPool: 'agy-cli',
          model: 'gemini-pro-orchestrator-neon',
          modelLocked: true,
        }],
      })
      assert.equal(lockDomain.beginLaunch(tLockedEmpty!.id), null)
      assert.equal(lockDomain.get(tLockedEmpty!.id)!.status, 'paused')
    } finally {
      lockDomain.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
