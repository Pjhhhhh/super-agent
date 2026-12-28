import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter, isScopedLocalWorktreeCommandAllowed } from '../src/adapters/agy-cli.ts'
import { readAgyTranscriptModelEvidence } from '../src/adapters/agy-transcript.ts'
import { CodexAppServerAdapter } from '../src/adapters/codex-app-server.ts'
import { readCodexRolloutModelEvidence } from '../src/adapters/codex-transcript.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings, type TokenUsageSummary } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { selectRoleModel } from '../src/model-router.ts'
import { resolvePaths } from '../src/paths.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { withFeatures } from './test-features.ts'

const require = createRequire(import.meta.url)
const { WebSocketServer } = require('ws') as { WebSocketServer: new (opts: { server: unknown }) => { on: (ev: string, cb: (ws: { on: (ev: string, cb: (raw: Buffer) => void) => void; send: (data: string) => void; terminate: () => void }) => void) => void; close: (cb?: () => void) => void; clients: Set<{ terminate: () => void }> } }

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-f6-')))
  try {
    await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function makeSettings(routerModel: string, workerModel: string): HostRoutingSettings {
  return {
    ...withFeatures(['modelProofGate', 'codexSurface']),
    routerHost: 'agy-cli',
    pools: {
      'agy-app': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
        roles: {
          router: { model: routerModel },
          worker: { model: workerModel },
          watchdog: { model: routerModel },
        },
      },
      'agy-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
        roles: {
          router: { model: routerModel },
          worker: { model: workerModel },
          watchdog: { model: routerModel },
        },
      },
      'codex-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'],
        roles: {
          router: { model: 'gpt-6.2-sol', reasoningEffort: 'low' },
          worker: { model: 'gpt-6.2-sol', reasoningEffort: 'low' },
          watchdog: { model: 'gpt-6.2-sol', reasoningEffort: 'low' },
        },
      },
    },
  }
}

test('F6-01: settings.json 误写顶层 worker/router 或池级 defaultModel 必须立即抛错', async () => {
  await withTempDir(async dir => {
    const badTopLevel = join(dir, 'bad-top.json')
    writeFileSync(badTopLevel, JSON.stringify({
      router: { model: 'gemini-helium-low' },
      worker: { model: 'gemini-helium-low' },
    }))
    assert.throws(() => loadHostRoutingSettings(badTopLevel), /未知字段/)

    const badPool = join(dir, 'bad-pool.json')
    writeFileSync(badPool, JSON.stringify({
      pools: {
        'agy-cli': { defaultModel: 'gemini-helium-low' },
      },
    }))
    assert.throws(() => loadHostRoutingSettings(badPool), /未知字段/)

    const badEffort = join(dir, 'bad-effort.json')
    writeFileSync(badEffort, JSON.stringify({
      pools: {
        'codex-cli': {
          roles: {
            worker: { model: 'gpt-6.2-sol', reasoningEffort: 'turbo' },
          },
        },
      },
    }))
    assert.throws(() => loadHostRoutingSettings(badEffort), /reasoningEffort 无效/)

    const goodPath = join(dir, 'good.json')
    writeFileSync(goodPath, JSON.stringify({
      pools: {
        'agy-cli': {
          roles: {
            router: { model: 'gemini-helium-low' },
            worker: { model: 'gemini-helium-low' },
            watchdog: { model: 'gemini-helium-low' },
          },
        },
        'codex-cli': {
          roles: {
            router: { model: 'gpt-6.2-sol', reasoningEffort: 'low' },
            worker: { model: 'gpt-6.2-sol', reasoningEffort: 'low' },
            watchdog: { model: 'gpt-6.2-sol', reasoningEffort: 'low' },
          },
        },
      },
    }))
    const loaded = loadHostRoutingSettings(goodPath)
    assert.equal(loaded.pools['agy-cli'].roles.worker.model, 'gemini-helium-low')
    assert.equal(loaded.pools['codex-cli'].roles.worker.model, 'gpt-6.2-sol')
    assert.equal(loaded.pools['codex-cli'].roles.worker.reasoningEffort, 'low')
  })
})

test('F6-02/03/04: 显式带档位后缀模型不注入 complexity medium，且 AGY/Codex 转录证据与 Router 证据一致', async () => {
  const decision = selectRoleModel({
    role: 'worker',
    complexity: 'standard',
    baseModel: { model: 'gemini-helium-low' },
  })
  assert.equal(decision.selected.model, 'gemini-helium-low')
  assert.equal(decision.reasoningEffort, undefined)

  await withTempDir(async dir => {
    const brain = join(dir, 'brain')
    const sid = 'sess-ev-1'
    const logDir = join(brain, sid, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(join(logDir, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: '2026-12-22T01:00:00Z', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 50 }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: '2026-12-22T01:00:01Z', input_tokens: 200, cache_read_tokens: 900, output_tokens: 30 }),
    ].join('\n'))
    const agyEv = readAgyTranscriptModelEvidence({ brainDir: brain, conversationId: sid })
    assert.equal(agyEv?.plannerStepCount, 2)
    assert.deepEqual(agyEv?.models, ['gemini-helium-low'])

    const codexHome = join(dir, 'codex-home')
    const sessDir = join(codexHome, 'sessions', '2026', '12', '22')
    mkdirSync(sessDir, { recursive: true })
    const tid = '01a2-test-thread'
    writeFileSync(join(sessDir, `rollout-2026-12-22T01-00-00-${tid}.jsonl`), [
      JSON.stringify({ type: 'turn_context', timestamp: '2026-12-22T01:00:00Z', payload: { model: 'gpt-6.2-sol', effort: 'low' } }),
    ].join('\n'))
    const codexEv = readCodexRolloutModelEvidence({ threadId: tid, codexHomeDir: codexHome })
    assert.equal(codexEv?.latestModel, 'gpt-6.2-sol')
    assert.equal(codexEv?.latestEffort, 'low')
  })
})

test('F6-02: 空回包后收到 config_option_update 确认成功，重启恢复证据；无证据则 model_unconfirmed 阻断', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const fakeAgy = join(dir, 'fake-agy-update.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import readline from 'node:readline'
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const mode = process.env.TEST_AGY_MODE || 'update'
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  else if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's-upd', models: { currentModelId: 'gemini-4-neon-high', availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }] } } })
  } else if (m.method === 'session/set_model') {
    if (mode === 'update') {
      write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-helium-low', options: [{ value: 'gemini-helium-low', name: 'Gemini Helium (Low)' }] }] } } })
    } else if (mode === 'split_ok') {
      write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium', name: 'Gemini Helium' }] }, { id: 'thought_level', category: 'thought_level', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] }] } } })
    } else if (mode === 'split_bad_effort') {
      write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium', name: 'Gemini Helium' }] }, { id: 'thought_level', category: 'thought_level', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }] }] } } })
    }
    write({ jsonrpc: '2.0', id: m.id, result: {} })
  } else if (m.method === 'session/set_config_option') {
    write({ jsonrpc: '2.0', id: m.id, result: {} })
  } else if (m.method === 'session/prompt') {
    write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ok-update' } } } })
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`, { mode: 0o755 })

    const home = join(dir, 'home')
    const prev = process.env.TEST_AGY_MODE
    try {
      process.env.TEST_AGY_MODE = 'update'
      const c1 = new CoordinatorServer({
        paths: resolvePaths({ homeDir: home }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: makeSettings('gemini-helium-low', 'gemini-4-neon-medium'),
        residentRouterAgyBin: fakeAgy,
      })
      await c1.start()
      const r1 = await c1.residentRouter.handleTurn({ surface: 'agy-app', clientSessionId: 'u1', workspace: repo, text: 'hi' })
      assert.equal(r1.reply, 'ok-update')
      const s1 = c1.residentRouter.getModelStatus('agy-cli')
      assert.equal(s1?.modelConfirmed, true)
      assert.equal(s1?.modelEvidenceSource, 'acp_session_update')
      await c1.stop()

      const c2 = new CoordinatorServer({
        paths: resolvePaths({ homeDir: home }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: makeSettings('gemini-helium-low', 'gemini-4-neon-medium'),
        residentRouterAgyBin: fakeAgy,
      })
      await c2.start()
      const s2 = c2.residentRouter.getModelStatus('agy-cli')
      assert.equal(s2?.modelConfirmed, true)
      assert.equal(s2?.confirmedModel, 'Gemini Helium (Low)')
      await c2.stop()

      process.env.TEST_AGY_MODE = 'split_ok'
      const cSplitOk = new CoordinatorServer({
        paths: resolvePaths({ homeDir: join(dir, 'home-split-ok') }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: makeSettings('gemini-helium-low', 'gemini-4-neon-medium'),
        residentRouterAgyBin: fakeAgy,
      })
      await cSplitOk.start()
      const rSplitOk = await cSplitOk.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'u-s1', workspace: repo, text: 'hi' })
      assert.equal(rSplitOk.reply, 'ok-update')
      const sSplitOk = cSplitOk.residentRouter.getModelStatus('agy-cli')
      assert.equal(sSplitOk?.modelConfirmed, true)
      assert.equal(sSplitOk?.confirmedModel, 'Gemini Helium (Low)')
      await cSplitOk.stop()

      process.env.TEST_AGY_MODE = 'split_bad_effort'
      const cSplitBad = new CoordinatorServer({
        paths: resolvePaths({ homeDir: join(dir, 'home-split-bad') }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: makeSettings('gemini-helium-low', 'gemini-4-neon-medium'),
        residentRouterAgyBin: fakeAgy,
      })
      await cSplitBad.start()
      const rSplitBad = await cSplitBad.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'u-s2', workspace: repo, text: 'hi' })
      assert.ok(rSplitBad.reply.includes('不一致'))
      assert.equal(cSplitBad.residentRouter.getModelStatus('agy-cli')?.modelMismatch, true)
      await cSplitBad.stop()

      const fakeWorkerHome = join(dir, 'worker-home')
      const paths = resolvePaths({ homeDir: fakeWorkerHome })
      const tokFile = join(fakeWorkerHome, 'tok')
      mkdirSync(fakeWorkerHome, { recursive: true })
      writeFileSync(tokFile, 'tok-test')
      process.env.TEST_AGY_MODE = 'silent'
      const workerAdapter = new AgyCliAdapter({ paths, agyBin: fakeAgy, baseArgs: [] })
      await assert.rejects(
        () => workerAdapter.startAssignment({
          ticketId: 'T-01',
          assignmentId: 'a-1',
          generation: 1,
          launchAttemptId: 'l-1',
          role: 'worker',
          accessMode: 'live_read',
          repoCommonDir: repo,
          workspaceDir: repo,
          instructions: 'test',
          workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
          workerTokenPath: tokFile,
        }, { model: 'gemini-helium-low' }),
        /model_unconfirmed/,
      )
      workerAdapter.close()
    } finally {
      if (prev === undefined) delete process.env.TEST_AGY_MODE
      else process.env.TEST_AGY_MODE = prev
    }
  })
})

test('F6-05: AGY 多轮 Worker Token 不被单轮小值覆盖少计', async () => {
  await withTempDir(async dir => {
    const db = new Domain({ dbPath: join(dir, 'state.sqlite') })
    try {
      const [t] = db.submit({
        opId: 'tok-1',
        message: 'test',
        workspace: dir,
        channel: { surface: 'agy-cli', clientSessionId: 'c1' },
        tasks: [{ title: 't', instructions: 't', mode: 'live_read', role: 'worker' }],
      })
      const mem = new InMemoryExecutorAdapter()
      await db.dispatchLaunches({ memory: mem })
      const launched = db.get(t!.id)!
      assert.ok(launched.assignmentId)
      db.recordTokenUsage(launched.assignmentId, launched.generation, {
        totalTokens: 120000,
        inputTokens: 115000,
        cachedInputTokens: 90000,
        cacheWriteInputTokens: 0,
        outputTokens: 5000,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: new Date().toISOString(),
      })
      const overwritten = db.recordTokenUsage(launched.assignmentId, launched.generation, {
        totalTokens: 25000,
        inputTokens: 24000,
        cachedInputTokens: 20000,
        cacheWriteInputTokens: 0,
        outputTokens: 1000,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: new Date().toISOString(),
      })
      assert.equal(overwritten, null)
      assert.equal(db.get(t!.id)?.tokenUsage?.totalTokens, 120000)
    } finally {
      db.close()
    }
  })
})

test('F6-07: Fast Path 剥离标点直通批准与单工单暂停恢复，且 AGY 工作树放行安全 rmdir/mv', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    assert.equal(isScopedLocalWorktreeCommandAllowed('rmdir -p .gemini/tmp/T-02 && mv tmp.txt .gemini/quarantine/tmp.txt', repo, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('rmdir .git/refs', repo, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('mv tmp.txt ../outside.txt', repo, 'write', 'local_only'), false)

    const mem = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home') }),
      port: 0,
      adapters: { memory: mem },
      settings: makeSettings('gemini-helium-low', 'gemini-helium-low'),
      residentRouterHandler: async () => {
        throw new Error('不应调用 Router 模型')
      },
    })
    await coord.start()
    try {
      const [t] = coord.domain.submit({
        opId: 'fp-1',
        message: '开发汇总工具',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'fp-win' },
        tasks: [{ title: '开发汇总工具', instructions: '开发', mode: 'write', role: 'worker', targetPool: 'agy-cli' }],
      })
      const rPause = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'fp-win',
        workspace: repo,
        text: '暂停。',
      })
      assert.equal(rPause.route, 'fast_path')
      assert.equal(rPause.routerInvoked, false)
      assert.equal(coord.domain.get(t!.id)?.status, 'paused')

      const rResume = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'fp-win',
        workspace: repo,
        text: '恢复刚才的任务！',
      })
      assert.equal(rResume.route, 'fast_path')
      assert.equal(rResume.routerInvoked, false)
      assert.ok(['queued', 'launching', 'running'].includes(coord.domain.get(t!.id)?.status ?? ''))

      await coord.domain.dispatchLaunches({ memory: mem })
      let launched = coord.domain.get(t!.id)!
      for (let i = 0; i < 40 && launched.status !== 'running'; i++) {
        await new Promise(r => setTimeout(r, 20))
        launched = coord.domain.get(t!.id)!
      }
      assert.equal(launched.status, 'running')
      assert.ok(launched.assignmentId)
      const att = coord.domain.raiseAttention({
        id: t!.id,
        assignmentId: launched.assignmentId,
        generation: launched.generation,
        kind: 'approval',
        prompt: 'allow commit?',
        options: ['accept', 'decline'],
        dirtyWorktree: true,
      })
      const rApprove = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'fp-win',
        workspace: repo,
        text: '批准。',
      })
      assert.equal(rApprove.route, 'fast_path')
      assert.equal(rApprove.fastPathKind, 'attention_reply')
      assert.equal(rApprove.routerInvoked, false)
      assert.equal(coord.domain.store.getAttention(att.id)?.status, 'resolved')
    } finally {
      await coord.stop()
    }
  })
})

test('F6-08: Worker 协议与 transcript 模型不匹配均阻断失败', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const home = join(dir, 'home')
    const brain = join(dir, 'brain')
    const tokFile = join(home, 'tok')
    mkdirSync(repo, { recursive: true })
    mkdirSync(home, { recursive: true })
    mkdirSync(brain, { recursive: true })
    writeFileSync(tokFile, 'tok-mismatch')

    const fakeAgy = join(dir, 'fake-agy-mismatch.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import readline from 'node:readline'
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const mode = process.env.TEST_MISMATCH_MODE || 'protocol'
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  else if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: mode === 'protocol' ? 's-bad-proto' : 's-bad-tr', models: { availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }, { modelId: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' }] } } })
  } else if (m.method === 'session/set_model') {
    write({ jsonrpc: '2.0', id: m.id, result: { modelId: mode === 'protocol' ? 'gemini-4-neon-medium' : 'gemini-helium-low' } })
  } else if (m.method === 'session/prompt') {
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`, { mode: 0o755 })

    const prev = process.env.TEST_MISMATCH_MODE
    const paths = resolvePaths({ homeDir: home })
    const adapter = new AgyCliAdapter({ paths, agyBin: fakeAgy, baseArgs: [], transcriptBrainDir: brain })
    try {
      process.env.TEST_MISMATCH_MODE = 'protocol'
      await assert.rejects(
        () => adapter.startAssignment({
          ticketId: 'T-1',
          assignmentId: 'a-bad-1',
          generation: 1,
          launchAttemptId: 'l-1',
          role: 'worker',
          accessMode: 'live_read',
          repoCommonDir: repo,
          workspaceDir: repo,
          instructions: 'check',
          workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
          workerTokenPath: tokFile,
        }, { model: 'gemini-helium-low' }),
        /不一致/,
      )

      process.env.TEST_MISMATCH_MODE = 'transcript'
      const h = await adapter.startAssignment({
        ticketId: 'T-2',
        assignmentId: 'a-bad-2',
        generation: 1,
        launchAttemptId: 'l-2',
        role: 'worker',
        accessMode: 'live_read',
        repoCommonDir: repo,
        workspaceDir: repo,
        instructions: 'check',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: tokFile,
      }, { model: 'gemini-helium-low' })
      const logDir = join(brain, h.hostSessionId, '.system_generated', 'logs')
      mkdirSync(logDir, { recursive: true })
      writeFileSync(join(logDir, 'transcript.jsonl'), JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-medium',
        created_at: '2026-12-22T01:00:00Z',
        input_tokens: 100,
        output_tokens: 20,
      }) + '\n')
      const ev = adapter.verifyRuntimeModelEvidence(h)
      assert.equal(ev.ok, false)
      assert.equal(ev.mismatch, true)
      assert.equal(ev.confirmedModel, 'gemini-4-neon-medium')

      const tokenDir = join(home, 'worker-tokens')
      mkdirSync(tokenDir, { recursive: true })
      const domain = new Domain({
        dbPath: join(dir, 'state.sqlite'),
        settings: makeSettings('gemini-helium-low', 'gemini-helium-low'),
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        tokenDir,
        onLaunchPrepared: ctx => writeFileSync(ctx.workerTokenPath, 'tok-mismatch'),
      })
      try {
        const [t] = domain.submit({
          opId: 'mm-1',
          message: 'check',
          workspace: repo,
          channel: { surface: 'agy-cli', clientSessionId: 'c1' },
          tasks: [{ title: 'check', instructions: 'check', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
        })
        const launchRes = await domain.dispatchLaunches({ 'agy-cli': adapter })
        assert.deepEqual(launchRes.errors, [])
        const launched = domain.get(t!.id)!
        assert.equal(launched.status, 'running')
        assert.ok(launched.assignmentId)
        const launchedHandle = domain.store.getWorkerHandle(launched.assignmentId)!
        const launchedLogDir = join(brain, launchedHandle.hostSessionId, '.system_generated', 'logs')
        mkdirSync(launchedLogDir, { recursive: true })
        writeFileSync(join(launchedLogDir, 'transcript.jsonl'), JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-medium',
          created_at: new Date().toISOString(),
          input_tokens: 100,
          output_tokens: 20,
        }) + '\n')
        const stopHandle = {
          adapter: 'agy-cli' as const,
          assignmentId: launchedHandle.assignmentId,
          generation: launchedHandle.generation,
          hostSessionId: launchedHandle.hostSessionId,
          hostTurnId: launchedHandle.hostTurnId ?? undefined,
          ...(launchedHandle.pgid !== null ? { pgid: launchedHandle.pgid } : {}),
        }
        await adapter.requestStop(stopHandle, 'done')
        for (let i = 0; i < 40; i++) {
          const q = await adapter.confirmQuiescence(stopHandle)
          if (q.quiescent) break
          await new Promise(r => setTimeout(r, 25))
        }
        const failed = await domain.verifyAndComplete(t!.id, {
          assignmentId: launched.assignmentId,
          generation: launched.generation,
          requirementsVersion: launched.requirementsVersion,
          summary: 'done',
          accepted: true,
        }, { 'agy-cli': adapter })
        assert.equal(failed.status, 'failed', `waitReason=${failed.waitReason ?? ''} summary=${failed.summary ?? ''}`)
      } finally {
        domain.close()
      }
    } finally {
      adapter.close()
      if (prev === undefined) delete process.env.TEST_MISMATCH_MODE
      else process.env.TEST_MISMATCH_MODE = prev
    }
  })
})

test('F6-09: 同一 Coordinator 下 Router 与 Worker 使用不同精确模型分别确认且次轮不重复设置模型', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const home = join(dir, 'home')
    const brain = join(dir, 'brain')
    const setModelLog = join(dir, 'set-model.log')
    mkdirSync(repo, { recursive: true })
    mkdirSync(home, { recursive: true })
    mkdirSync(brain, { recursive: true })
    writeFileSync(setModelLog, '')

    const fakeAgy = join(dir, 'fake-agy-distinct.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const logFile = ${JSON.stringify(setModelLog)}
const sid = 'sess-' + process.pid + '-' + Math.random().toString(16).slice(2, 6)
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  else if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid, models: { availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }, { modelId: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' }] } } })
  } else if (m.method === 'session/set_model') {
    fs.appendFileSync(logFile, sid + ':' + m.params.modelId + '\\n')
    write({ jsonrpc: '2.0', id: m.id, result: { modelId: m.params.modelId } })
  } else if (m.method === 'session/prompt') {
    write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ok-turn' } } } })
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`, { mode: 0o755 })

    const paths = resolvePaths({ homeDir: home })
    const workerAdapter = new AgyCliAdapter({ paths, agyBin: fakeAgy, baseArgs: [], transcriptBrainDir: brain })
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { 'agy-cli': workerAdapter },
      settings: makeSettings('gemini-helium-low', 'gemini-4-neon-medium'),
      residentRouterAgyBin: fakeAgy,
    })
    await coord.start()
    try {
      await coord.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'u-d', workspace: repo, text: 'hello 1' })
      await coord.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'u-d', workspace: repo, text: 'hello 2' })
      const routerStatus = coord.residentRouter.getModelStatus('agy-cli')
      assert.equal(routerStatus?.modelConfirmed, true)
      assert.equal(routerStatus?.confirmedModel, 'gemini-helium-low')

      const [t] = coord.domain.submit({
        opId: 'distinct-1',
        message: 'worker task',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'u-d' },
        tasks: [{ title: 'w', instructions: 'w', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      await coord.domain.dispatchLaunches({ 'agy-cli': workerAdapter })
      const wView = coord.domain.get(t!.id)!
      assert.equal(wView.requestedModel, 'gemini-4-neon-medium')
      assert.equal(wView.confirmedModel, 'gemini-4-neon-medium')
      assert.equal(wView.modelConfirmed, true)

      const lines = (await import('node:fs')).readFileSync(setModelLog, 'utf8').trim().split('\n').filter(Boolean)
      const routerLines = lines.filter(l => l.endsWith(':gemini-helium-low'))
      const workerLines = lines.filter(l => l.endsWith(':gemini-4-neon-medium'))
      assert.equal(routerLines.length, 1)
      assert.equal(workerLines.length, 1)
    } finally {
      workerAdapter.close()
      await coord.stop()
    }
  })
})

test('F6-10: AgyCliAdapter 多轮 turnUsage 叠加且与 transcript 核对不漏计', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const home = join(dir, 'home')
    const brain = join(dir, 'brain')
    const tokFile = join(home, 'tok')
    mkdirSync(repo, { recursive: true })
    mkdirSync(home, { recursive: true })
    mkdirSync(brain, { recursive: true })
    writeFileSync(tokFile, 'tok-multi')

    const fakeAgy = join(dir, 'fake-agy-usage.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import readline from 'node:readline'
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
let turn = 0
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  else if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's-usage-1', models: { availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }] } } })
  } else if (m.method === 'session/set_model') {
    write({ jsonrpc: '2.0', id: m.id, result: { modelId: m.params.modelId } })
  } else if (m.method === 'session/prompt') {
    turn += 1
    const u = turn === 1
      ? { input_tokens: 1000, cache_read_tokens: 200, output_tokens: 100 }
      : { input_tokens: 800, cache_read_tokens: 400, output_tokens: 150 }
    write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'turn-' + turn }, _meta: { antigravity: { turnUsage: u } } } } })
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`, { mode: 0o755 })

    const reported: TokenUsageSummary[] = []
    const paths = resolvePaths({ homeDir: home })
    const adapter = new AgyCliAdapter({
      paths,
      agyBin: fakeAgy,
      baseArgs: [],
      transcriptBrainDir: brain,
      idleKeepAliveMs: 5_000,
      onTokenUsage: (_aid, _gen, usage) => { reported.push(usage) },
    })
    try {
      const h = await adapter.startAssignment({
        ticketId: 'T-U',
        assignmentId: 'a-u-1',
        generation: 1,
        launchAttemptId: 'l-u-1',
        role: 'worker',
        accessMode: 'live_read',
        repoCommonDir: repo,
        workspaceDir: repo,
        instructions: 'first',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: tokFile,
      }, { model: 'gemini-helium-low' })
      for (let i = 0; i < 40 && reported.length < 1; i++) await new Promise(r => setTimeout(r, 25))
      assert.equal(reported.at(-1)?.totalTokens, 1300)

      const ack = await adapter.deliverInput(h, [{
        id: 'in-u-2',
        attemptId: 'att-u-2',
        kind: 'follow',
        text: 'second',
        ref: 'event:u-2',
        requirementsVersion: 2,
      }])
      assert.equal(ack.accepted, true)
      for (let i = 0; i < 40 && (reported.at(-1)?.totalTokens ?? 0) < 2650; i++) await new Promise(r => setTimeout(r, 25))
      assert.equal(reported.at(-1)?.totalTokens, 2650)

      const logDir = join(brain, h.hostSessionId, '.system_generated', 'logs')
      mkdirSync(logDir, { recursive: true })
      writeFileSync(join(logDir, 'transcript.jsonl'), [
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', input_tokens: 1500, cache_read_tokens: 500, output_tokens: 200 }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', input_tokens: 1000, cache_read_tokens: 800, output_tokens: 300 }),
      ].join('\n') + '\n')
      await adapter.requestStop(h, 'done')
      await adapter.confirmQuiescence(h)
      assert.equal(reported.at(-1)?.totalTokens, 4300)
    } finally {
      adapter.close()
    }
  })
})

test('F6-11: CoordinatorServer.stop 优雅排空已有 appliedOps 批次且重启不重复派单', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const home = join(dir, 'home')
    mkdirSync(repo, { recursive: true })
    mkdirSync(home, { recursive: true })

    let markEntered!: () => void
    const enteredPromise = new Promise<void>(r => { markEntered = r })
    let releaseWork!: () => void
    const workGate = new Promise<void>(r => { releaseWork = r })

    const mem = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: home }),
      port: 0,
      adapters: { memory: mem },
      settings: makeSettings('gemini-helium-low', 'gemini-helium-low'),
      residentRouterHandler: async input => {
        await input.callTool('sa_submit', {
          workspace: repo,
          message: 'drain test',
          tasks: [{ title: 'DrainTask', instructions: 'work', mode: 'live_read', role: 'worker' }],
        })
        markEntered()
        await workGate
        throw new Error('ResidentRouter 正在关闭')
      },
    })
    await coord.start()
    const turnPromise = coord.residentRouter.handleTurn({
      triggerId: 'trg-drain-1',
      surface: 'agy-cli',
      clientSessionId: 'win-drain',
      workspace: repo,
      text: '创建一个任务',
    })
    await enteredPromise
    const stopPromise = coord.stop()
    await new Promise(r => setTimeout(r, 80))
    releaseWork()
    const resp = await turnPromise
    await stopPromise
    assert.equal(resp.reply.includes('ResidentRouter 正在关闭'), false)

    const coord2 = new CoordinatorServer({
      paths: resolvePaths({ homeDir: home }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeSettings('gemini-helium-low', 'gemini-helium-low'),
      residentRouterHandler: async () => {
        throw new Error('不应重派已生效请求')
      },
    })
    await coord2.start()
    try {
      const doc = coord2.domain.store.getDoc<{ status: string; appliedOps?: unknown[] }>('router_trigger', 'trg-drain-1')
      assert.equal(doc?.status, 'reconciled_after_restart')
      assert.ok((doc?.appliedOps?.length ?? 0) >= 1)
      const outbox = coord2.domain.store.listOutbox('pending')
      assert.equal(outbox.some(m => m.text.includes('ResidentRouter 正在关闭')), false)
      assert.equal(coord2.domain.list().length, 1)
      const replay = await coord2.residentRouter.handleTurn({
        triggerId: 'trg-drain-1',
        surface: 'agy-cli',
        clientSessionId: 'win-drain',
        workspace: repo,
        text: '创建一个任务',
      })
      assert.equal(replay.status, 'completed')
      assert.equal(coord2.domain.list().length, 1)
    } finally {
      await coord2.stop()
    }
  })
})

test('F6-12: Codex 实证 gpt-6.2-sol + low rollout 校验与 worktree git commit 自动放行', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const codexHome = join(dir, 'codex-home')
    const home = join(dir, 'home')
    const tokFile = join(home, 'tok')
    const sockPath = join('/tmp', `sa-f6-cx-${process.pid}-${Date.now()}.sock`)
    mkdirSync(repo, { recursive: true })
    mkdirSync(codexHome, { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(tokFile, 'tok-codex')

    const httpServer = createServer()
    const wss = new WebSocketServer({ server: httpServer })
    let activeWs: { send: (data: string) => void } | null = null
    let nextReqId = 1
    const pendingReqs = new Map<number, (res: unknown) => void>()
    let turnSeq = 0
    wss.on('connection', ws => {
      activeWs = ws
      ws.on('message', raw => {
        const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown }
        if (!msg.method && typeof msg.id === 'number' && pendingReqs.has(msg.id)) {
          const r = pendingReqs.get(msg.id)!
          pendingReqs.delete(msg.id)
          r(msg.result)
          return
        }
        if (msg.method === 'initialize') {
          ws.send(JSON.stringify({ id: msg.id, result: { userAgent: 'mock-codex' } }))
        } else if (msg.method === 'config/read') {
          ws.send(JSON.stringify({ id: msg.id, result: { config: {} } }))
        } else if (msg.method === 'mcpServerStatus/list') {
          ws.send(JSON.stringify({ id: msg.id, result: { data: [], nextCursor: null } }))
        } else if (msg.method === 'thread/start') {
          ws.send(JSON.stringify({
            id: msg.id,
            result: { thread: { id: 'thr-f6-cx', model: msg.params?.model, effort: 'low' }, model: msg.params?.model, effort: 'low' },
          }))
        } else if (msg.method === 'turn/start') {
          turnSeq += 1
          ws.send(JSON.stringify({
            id: msg.id,
            result: { turn: { id: `turn-${turnSeq}`, status: 'inProgress', model: msg.params?.model, effort: msg.params?.effort } },
          }))
        }
      })
    })
    await new Promise<void>(resolve => httpServer.listen(sockPath, resolve))

    const bridged: string[] = []
    const adapter = new CodexAppServerAdapter({
      superAgentHome: home,
      codexSocketPath: sockPath,
      codexHome,
      autoSpawn: false,
      attentionBridge: async req => {
        bridged.push(req.prompt)
        return { allow: false }
      },
    })
    try {
      const h = await adapter.startAssignment({
        ticketId: 'T-CX',
        assignmentId: 'a-cx-1',
        generation: 1,
        launchAttemptId: 'l-cx-1',
        role: 'worker',
        accessMode: 'write',
        gitDeliveryMode: 'local_only',
        repoCommonDir: repo,
        workspaceDir: repo,
        instructions: 'commit locally',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: tokFile,
      }, { model: 'gpt-6.2-sol', reasoningEffort: 'low' })
      assert.equal(h.modelConfirmed, true)
      assert.equal(h.confirmedModel, 'gpt-6.2-sol')
      assert.equal(h.reasoningConfirmed, true)
      assert.equal(h.confirmedReasoningEffort, 'low')

      const sendApproval = (command: string, cwd = repo) => new Promise<unknown>(resolve => {
        const id = nextReqId++
        pendingReqs.set(id, resolve)
        activeWs!.send(JSON.stringify({
          id,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: h.hostSessionId, turnId: h.hostTurnId, command, cwd },
        }))
      })

      const okCommit = await sendApproval('git add a.txt && git commit -m "local commit"')
      assert.deepEqual(okCommit, { decision: 'accept' })
      assert.equal(bridged.length, 0)

      const badPush = await sendApproval('git push origin main')
      assert.deepEqual(badPush, { decision: 'decline' })
      const badRm = await sendApproval('rm -rf /tmp/something')
      assert.deepEqual(badRm, { decision: 'decline' })
      assert.equal(bridged.length, 2)

      const sessDir = join(codexHome, 'sessions', '2026', '12', '22')
      mkdirSync(sessDir, { recursive: true })
      const rolloutPath = join(sessDir, `rollout-2026-12-22T02-00-00-${h.hostSessionId}.jsonl`)
      writeFileSync(rolloutPath, JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-22T02:00:00Z',
        payload: { model: 'gpt-6.2-sol', effort: 'low' },
      }) + '\n')
      const okCheck = adapter.verifyRuntimeModelEvidence(h)
      assert.equal(okCheck.ok, true)
      assert.equal(okCheck.confirmedModel, 'gpt-6.2-sol')
      assert.equal(okCheck.confirmedReasoningEffort, 'low')

      writeFileSync(rolloutPath, JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-22T02:00:01Z',
        payload: { model: 'gpt-6.2-sol', effort: 'medium' },
      }) + '\n')
      const badEffortCheck = adapter.verifyRuntimeModelEvidence(h)
      assert.equal(badEffortCheck.ok, false)
      assert.equal(badEffortCheck.reasoningMismatch, true)
      assert.equal(badEffortCheck.confirmedReasoningEffort, 'medium')
    } finally {
      await adapter.close().catch(() => {})
      await new Promise<void>(resolve => {
        for (const c of wss.clients) c.terminate()
        wss.close(() => httpServer.close(() => resolve()))
      })
      try { (await import('node:fs')).unlinkSync(sockPath) } catch {}
    }
  })
})
