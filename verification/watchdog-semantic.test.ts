import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { withFeatures } from './test-features.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { ensureIsolatedAgyWatchdogHome } from '../src/adapters/agy-host.ts'
import { resolvePaths } from '../src/paths.ts'
import { Watchdog } from '../src/watchdog.ts'
import {
  aggregateWatchdogTokenUsage,
  buildSemanticDiagnosisPrompt,
  buildSemanticEvidencePack,
  createDefaultSemanticModelInvoker,
  createWatchdogSemanticDiagnoseHook,
  detectSemanticSuspect,
  inspectTranscriptForSpin,
  listRecentWatchdogDiagnoses,
  parseSemanticVerdict,
  type SemanticModelInvokeInput,
} from '../src/watchdog-semantic.ts'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'sa-watchdog-semantic-'))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeClock(start = Date.parse('2026-12-22T00:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(ms).toISOString(),
    nowMs: () => ms,
    advanceMs: (delta: number) => { ms += delta },
  }
}

function writeAgyTranscript(brainDir: string, sessionId: string, rows: readonly Record<string, unknown>[]): void {
  const dir = join(brainDir, sessionId, '.system_generated', 'logs')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'transcript.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
}

function setupRunningTicket(dir: string, clock: ReturnType<typeof makeClock>, settingsOverride?: Partial<HostRoutingSettings>) {
  const homeDir = join(dir, 'sa-home')
  const workspaceDir = join(dir, 'repo')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })
  const paths = resolvePaths({ homeDir })
  const settings: HostRoutingSettings = {
    ...withFeatures(['watchdogSemantic', 'watchdogAutoStop', 'independentWatchdog', 'modelProofGate']),
    diagnoseStalls: true,
    guardrails: { ...DEFAULT_HOST_ROUTING_SETTINGS.guardrails, defaultMaxDurationMs: 4 * 60 * 60 * 1000 },
    ...settingsOverride,
  }
  const adapter = new InMemoryExecutorAdapter()
  const domain = new Domain({
    dbPath: paths.dbPath,
    settings,
    clock: clock.now,
    clockMs: clock.nowMs,
  })
  const [ticket] = domain.submit({
    opId: 'wd-sem-init',
    workspace: workspaceDir,
    message: '验证语义偏离诊断',
    channel: { surface: 'agy-cli', clientSessionId: 'wd-sem-win' },
    tasks: [
      {
        title: '实现测试模块',
        instructions: '实现目标函数并运行单元测试直至全部通过。'.repeat(40),
        mode: 'live_read',
        role: 'worker',
        targetPool: 'agy-cli',
      },
    ],
  })
  assert.ok(ticket)
  return { homeDir, workspaceDir, paths, settings, adapter, domain, ticketId: ticket.id }
}

test('watchdog-semantic: L1 门禁对正常推进零调用，精准命中重复进展/转录打转/长无检查点且保持 running', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const { paths, domain, adapter, ticketId } = setupRunningTicket(dir, clock)
    const brainDir = join(paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
    const calls: SemanticModelInvokeInput[] = []
    try {
      await domain.dispatchTick({ memory: adapter })
      const launched = domain.get(ticketId)!
      assert.equal(launched.status, 'running')
      const handle = domain.store.getWorkerHandle(launched.assignmentId)!
      assert.ok(handle)

      const watchdog = new Watchdog({
        domain,
        adapters: { memory: adapter },
        clock: clock.now,
        clockMs: clock.nowMs,
        monotonicMs: () => clock.nowMs(),
        wakeTimeProvider: () => null,
        hardTimeoutMs: 60 * 60 * 1000,
        semanticProbe: (row, h, wallMs) => detectSemanticSuspect({
          store: domain.store,
          paths,
          hardTimeoutMs: 60 * 60 * 1000,
          softNoCheckpointMs: 8 * 60 * 1000,
          brainDirs: [brainDir],
        }, row, h, wallMs),
        diagnose: createWatchdogSemanticDiagnoseHook({
          domain,
          paths,
          brainDirs: [brainDir],
          clock: clock.now,
          clockMs: clock.nowMs,
          invoker: async input => {
            calls.push(input)
            return {
              text: JSON.stringify({
                verdict: 'looping',
                confidence: 'high',
                evidence: '连续三次提交完全相同的进度和证据',
                suggestedAction: 'pause',
                userMessage: '任务疑似原地重复执行同一步',
              }),
              modelUsed: 'gemini-helium-low',
            }
          },
        }),
      })

      const normalReport = await watchdog.inspectOnce()
      assert.equal(normalReport.diagnoses.length, 0)
      assert.equal(calls.length, 0)

      for (let i = 0; i < 3; i++) {
        clock.advanceMs(10_000)
        domain.progress(ticketId, {
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          checkpoint: '仍在跑同一条测试',
          evidence: [{ cmd: 'npm test', exit: 1 }],
        })
      }

      const rep1 = await watchdog.inspectOnce()
      assert.equal(rep1.reconciled.length, 0)
      assert.equal(rep1.diagnoses.length, 1)
      assert.equal(rep1.diagnoses[0]?.status, 'executed')
      assert.equal(calls.length, 1)
      assert.equal(domain.get(ticketId)?.status, 'paused')
      assert.equal(domain.list().length, 1)

      const outboxAfterFirst = domain.store.listOutbox()
      assert.equal(outboxAfterFirst.length, 1)
      assert.match(outboxAfterFirst[0]!.text, /\[Watchdog 异常自动暂停\]/)

      const repCooldown = await watchdog.inspectOnce()
      assert.equal(repCooldown.diagnoses.length, 0)
      assert.equal(calls.length, 1)

      const spinRows: Record<string, unknown>[] = []
      for (let i = 0; i < 8; i++) {
        spinRows.push({ type: 'PLANNER_RESPONSE', step_index: i + 1, tool_name: 'run_command', input_tokens: 1000, output_tokens: 100 })
        if (i < 4) {
          spinRows.push({ type: 'TOOL_RESULT', tool_name: 'run_command', content: 'Error: Command exited with code 1 at /tmp/foo.ts:12' })
        }
      }
      const fakeHandle = { ...handle, adapter: 'agy-cli' as const, hostSessionId: 'spin-session-1' }
      writeAgyTranscript(brainDir, 'spin-session-1', spinRows)
      const spinSuspect = detectSemanticSuspect({
        store: domain.store,
        paths,
        hardTimeoutMs: 30 * 60 * 1000,
        brainDirs: [brainDir],
      }, { ...domain.store.getTicketIndex(ticketId)!, status: 'running', requirementsVersion: 9 }, fakeHandle, clock.nowMs())
      assert.equal(spinSuspect?.kind, 'semantic_transcript_spin')

      const quietRows = [
        { type: 'PLANNER_RESPONSE', step_index: 1, content: 'read file' },
        { type: 'PLANNER_RESPONSE', step_index: 2, content: 'analyze code' },
        { type: 'PLANNER_RESPONSE', step_index: 3, content: 'prepare patch' },
      ]
      writeAgyTranscript(brainDir, 'slow-session-1', quietRows)
      const slowSuspect = detectSemanticSuspect({
        store: domain.store,
        paths,
        hardTimeoutMs: 30 * 60 * 1000,
        softNoCheckpointMs: 8 * 60 * 1000,
        brainDirs: [brainDir],
      }, { ...domain.store.getTicketIndex(ticketId)!, status: 'running', requirementsVersion: 9 }, { ...fakeHandle, hostSessionId: 'slow-session-1' }, clock.nowMs() + 9 * 60 * 1000)
      assert.equal(slowSuspect?.kind, 'semantic_long_no_checkpoint')

      clock.advanceMs(16 * 60 * 1000)
      const rep2 = await watchdog.inspectOnce()
      assert.equal(rep2.diagnoses.length, 0)
      assert.equal(calls.length, 1)
      assert.equal(domain.store.listOutbox().length, 1)

      clock.advanceMs(16 * 60 * 1000)
      const repFpCap = await watchdog.inspectOnce()
      assert.equal(repFpCap.diagnoses.length, 0)
      assert.equal(calls.length, 1)

      const wakeReport = await new Watchdog({
        domain,
        adapters: { memory: adapter },
        clock: clock.now,
        clockMs: clock.nowMs,
        monotonicMs: () => clock.nowMs(),
        wakeTimeProvider: () => clock.nowMs(),
        wakeGraceMs: 120_000,
        hardTimeoutMs: 30 * 60 * 1000,
        semanticProbe: () => ({ kind: 'semantic_repeated_progress', reason: 'should skip during wake grace' }),
        diagnose: async () => {
          throw new Error('must not run during wake grace')
        },
      }).inspectOnce()
      assert.equal(wakeReport.inWakeGrace, true)
      assert.equal(wakeReport.diagnoses.length, 0)
    } finally {
      domain.close()
    }
  })
})

test('watchdog-semantic: on_track 与低置信度仅落盘不发 Outbox，非法 JSON 安全降级为 failed', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const { paths, domain, adapter, ticketId } = setupRunningTicket(dir, clock)
    try {
      await domain.dispatchTick({ memory: adapter })
      const handle = domain.store.getWorkerHandle(domain.get(ticketId)!.assignmentId)!
      for (let i = 0; i < 3; i++) {
        clock.advanceMs(5_000)
        domain.progress(ticketId, {
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          checkpoint: '检查同一文件',
          evidence: [{ file: 'a.ts' }],
        })
      }

      const replies = [
        JSON.stringify({
          verdict: 'on_track',
          confidence: 'high',
          evidence: '正在正常排查边界条件',
          suggestedAction: 'none',
          userMessage: '任务仍在正常推进',
        }),
        JSON.stringify({
          verdict: 'drifting',
          confidence: 'low',
          evidence: '信息不足以确认偏离',
          suggestedAction: 'follow_up',
          userMessage: '建议再观察一轮',
        }),
        'not-json-at-all',
      ]
      let replyIndex = 0
      const watchdog = new Watchdog({
        domain,
        adapters: { memory: adapter },
        clock: clock.now,
        clockMs: clock.nowMs,
        monotonicMs: () => clock.nowMs(),
        wakeTimeProvider: () => null,
        ticketCooldownMs: 0,
        maxPerFingerprint: 5,
        semanticProbe: (row, h, wallMs) => detectSemanticSuspect({
          store: domain.store,
          paths,
          hardTimeoutMs: 30 * 60 * 1000,
        }, row, h, wallMs),
        diagnose: createWatchdogSemanticDiagnoseHook({
          domain,
          paths,
          clock: clock.now,
          clockMs: clock.nowMs,
          invoker: async () => ({ text: replies[replyIndex++] ?? '', modelUsed: 'gemini-helium-low' }),
        }),
      })

      const r1 = await watchdog.inspectOnce()
      assert.equal(r1.diagnoses[0]?.status, 'executed')
      const r2 = await watchdog.inspectOnce()
      assert.equal(r2.diagnoses[0]?.status, 'executed')
      const r3 = await watchdog.inspectOnce()
      assert.equal(r3.diagnoses[0]?.status, 'failed')
      assert.equal(domain.store.listOutbox().length, 0)
      assert.equal(domain.get(ticketId)?.status, 'running')
      const records = listRecentWatchdogDiagnoses(domain.store, 10)
      assert.equal(records.length, 2)
      assert.equal(records.every(item => item.advisorySent === false), true)
    } finally {
      domain.close()
    }
  })
})

test('watchdog-semantic: 多协议裁决解析、证据包截断与 CoordinatorServer 集成接线', async () => {
  const verdictJson = {
    verdict: 'drifting',
    confidence: 'medium',
    evidence: '反复修改无关模块',
    suggestedAction: 'follow_up',
    userMessage: '建议提醒回到目标模块',
  }
  assert.equal(parseSemanticVerdict(JSON.stringify(verdictJson)).verdict, 'drifting')
  assert.equal(
    parseSemanticVerdict(JSON.stringify({ result: `\`\`\`json\n${JSON.stringify(verdictJson)}\n\`\`\`` })).confidence,
    'medium',
  )
  const codexJsonl = [
    JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(verdictJson) } }),
  ].join('\n')
  assert.equal(parseSemanticVerdict(codexJsonl).suggestedAction, 'follow_up')
  assert.throws(() => parseSemanticVerdict('{"verdict":"unknown"}'))

  await withTempDir(async dir => {
    const clock = makeClock()
    const homeDir = join(dir, 'sa-home')
    const repoDir = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      settings: { ...withFeatures(['watchdogSemantic', 'watchdogAutoStop', 'independentWatchdog']), diagnoseStalls: true },
      port: 0,
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      clock: clock.now,
      clockMs: clock.nowMs,
      monotonicMs: () => clock.nowMs(),
      watchdogOptions: { wakeTimeProvider: () => null },
      watchdogSemanticInvoker: async () => ({
        text: JSON.stringify({
          verdict: 'looping',
          confidence: 'high',
          evidence: '重复卡在相同步骤',
          suggestedAction: 'pause',
          userMessage: '疑似卡在重复检查中',
        }),
        modelUsed: 'gemini-helium-low',
      }),
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'coord-wd-sem',
        workspace: repoDir,
        message: '测试 Coordinator 语义诊断接线',
        channel: { surface: 'agy-cli', clientSessionId: 'coord-win' },
        tasks: [{
          title: '长指令任务',
          instructions: '检查目标文件并验证结果。'.repeat(60),
          mode: 'live_read',
          role: 'worker',
          targetPool: 'agy-cli',
        }],
      })
      assert.ok(ticket)
      await coord.domain.dispatchTick({ memory: adapter })
      const handle = coord.domain.store.getWorkerHandle(coord.domain.get(ticket.id)!.assignmentId)!
      const pack = buildSemanticEvidencePack({
        domain: coord.domain,
        paths,
        ctx: {
          ticketId: ticket.id,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          poolKey: 'agy-cli',
          role: 'watchdog',
          accessMode: 'live_read',
          roleModel: { model: 'gemini-helium-low' },
          workspaceDir: repoDir,
          reason: '同一代次最近 3 份进展与证据完全相同',
          fingerprint: 'fp-1',
        },
        clockMs: clock.nowMs,
      })
      assert.ok(pack.instructions.length <= 600)
      assert.ok(Buffer.byteLength(buildSemanticDiagnosisPrompt(pack), 'utf8') <= 4_200)

      for (let i = 0; i < 3; i++) {
        clock.advanceMs(5_000)
        coord.domain.progress(ticket.id, {
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          checkpoint: '重复进展',
          evidence: [{ ok: false }],
        })
      }
      const report = await coord.watchdog.inspectOnce()
      assert.equal(report.diagnoses.length, 1)
      assert.equal(report.diagnoses[0]?.status, 'executed')
      assert.equal(coord.domain.list().length, 1)
      assert.equal(coord.domain.get(ticket.id)?.status, 'paused')
      const recent = listRecentWatchdogDiagnoses(coord.domain.store, 5)
      assert.equal(recent.length, 1)
      assert.equal(recent[0]?.advisorySent, true)
    } finally {
      await coord.stop()
    }
  })
})

test('watchdog-semantic: 空输出替身不冒充请求模型，真实转录证明与独立 Token 分账准确并入总账', async () => {
  await withTempDir(async dir => {
    const emptyBin = join(dir, 'empty-stub.sh')
    writeFileSync(emptyBin, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(emptyBin, 0o755)
    const emptyCwd = join(dir, 'empty-cwd')
    mkdirSync(emptyCwd, { recursive: true })
    const emptyInvoker = createDefaultSemanticModelInvoker({
      agyBin: emptyBin,
      codexBin: emptyBin,
      brainDirs: [join(dir, 'brain')],
      codexHomeDir: join(dir, 'codex-home'),
    })
    const agyEmpty = await emptyInvoker({
      poolKey: 'agy-cli',
      roleModel: { model: 'gemini-helium-low' },
      prompt: 'hi',
      emptyCwd,
      timeoutMs: 5_000,
    })
    assert.equal(agyEmpty.confirmedModel, null)
    assert.equal(agyEmpty.modelUsed, null)
    assert.equal(agyEmpty.runtimeModelConfirmed, false)
    assert.equal(agyEmpty.tokenUsage, null)
    assert.throws(() => parseSemanticVerdict(agyEmpty.text))

    const codexEmpty = await emptyInvoker({
      poolKey: 'codex-cli',
      roleModel: { model: 'gpt-6.2-sol' },
      prompt: 'hi',
      emptyCwd,
      timeoutMs: 5_000,
    })
    assert.equal(codexEmpty.confirmedModel, null)
    assert.equal(codexEmpty.modelUsed, null)
    assert.equal(codexEmpty.runtimeModelConfirmed, false)
    assert.equal(codexEmpty.tokenUsage, null)

    const brainDir = join(dir, 'brain')
    const convId = 'wd-proof-conv-1'
    writeAgyTranscript(brainDir, convId, [
      { type: 'PLANNER_RESPONSE', step_index: 1, model: 'gemini-helium-low', input_tokens: 1000, cache_read_tokens: 200, output_tokens: 50 },
    ])
    const verdictPayload = JSON.stringify({
      verdict: 'looping',
      confidence: 'high',
      evidence: '重复报错',
      suggestedAction: 'pause',
      userMessage: '建议暂停',
    })
    const agyStub = join(dir, 'agy-json-stub.sh')
    writeFileSync(
      agyStub,
      `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({
        conversation_id: convId,
        status: 'SUCCESS',
        response: verdictPayload,
        usage: { input_tokens: 1000, cache_read_tokens: 200, output_tokens: 50, total_tokens: 1250 },
      }).replace(/'/g, "'\\''")}'\n`,
      'utf8',
    )
    chmodSync(agyStub, 0o755)
    const realShapeInvoker = createDefaultSemanticModelInvoker({ agyBin: agyStub, brainDirs: [brainDir] })
    const homeDir = join(dir, 'sa-home')
    const repoDir = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      settings: {
        ...withFeatures(['watchdogSemantic', 'watchdogAutoStop', 'independentWatchdog']),
        diagnoseStalls: true,
        pools: {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
          'agy-cli': {
            ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
            roles: {
              ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
              watchdog: { model: 'gemini-helium-low' },
            },
          },
        },
      },
      port: 0,
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      watchdogOptions: { wakeTimeProvider: () => null },
      watchdogSemanticInvoker: realShapeInvoker,
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'wd-proof-t1',
        workspace: repoDir,
        message: '验证 Watchdog 证明与独立计量',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wd-proof' },
        tasks: [{ title: '任务', instructions: '执行', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      assert.ok(ticket)
      await coord.domain.dispatchTick({ memory: adapter })
      const handle = coord.domain.store.getWorkerHandle(coord.domain.get(ticket.id)!.assignmentId)!
      for (let i = 0; i < 3; i++) {
        coord.domain.progress(ticket.id, {
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          checkpoint: '卡住',
          evidence: [{ code: 1 }],
        })
      }
      const report = await coord.watchdog.inspectOnce()
      assert.equal(report.diagnoses[0]?.status, 'executed')
      const saved = listRecentWatchdogDiagnoses(coord.domain.store, 5)[0]!
      assert.equal(saved.requestedModel, 'gemini-helium-low')
      assert.equal(saved.confirmedModel, 'gemini-helium-low')
      assert.equal(saved.runtimeModelConfirmed, true)
      assert.equal(saved.modelMismatch, false)
      assert.equal(saved.modelEvidenceSource, 'agy_transcript')
      assert.equal(saved.tokenUsage?.totalTokens, 1250)

      const wdUsage = aggregateWatchdogTokenUsage(coord.domain.store)
      assert.equal(wdUsage?.totalTokens, 1250)
      const baseHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` }
      const initRes = await fetch(`http://127.0.0.1:${coord.port}/mcp`, {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(initRes.status, 200)
      const sessionId = initRes.headers.get('mcp-session-id')!
      const statusRes = await fetch(`http://127.0.0.1:${coord.port}/mcp`, {
        method: 'POST',
        headers: { ...baseHeaders, 'Mcp-Session-Id': sessionId },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sa_status', arguments: { all: true } } }),
      })
      assert.equal(statusRes.status, 200)
      const statusRpc = await statusRes.json() as {
        result?: { structuredContent?: { watchdogTokenUsage?: { totalTokens?: number }; totalTokenUsage?: { totalTokens?: number } } }
      }
      assert.equal(statusRpc.result?.structuredContent?.watchdogTokenUsage?.totalTokens, 1250)
      assert.equal(statusRpc.result?.structuredContent?.totalTokenUsage?.totalTokens, 1250)
    } finally {
      await coord.stop()
    }
  })
})

test('watchdog-semantic: 冷却期后重复诊断保持提醒去重且独立累加两次 Token', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const homeDir = join(dir, 'sa-home')
    const repoDir = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    let callIdx = 0
    const coord = new CoordinatorServer({
      paths,
      settings: {
        ...withFeatures(['watchdogSemantic', 'watchdogAutoStop', 'independentWatchdog']),
        diagnoseStalls: true,
      },
      port: 0,
      adapters: { memory: adapter },
      clock: clock.now,
      clockMs: clock.nowMs,
      monotonicMs: () => clock.nowMs(),
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      watchdogOptions: {
        wakeTimeProvider: () => null,
        hardTimeoutMs: 60 * 60 * 1000,
      },
      watchdogSemanticInvoker: async () => {
        callIdx += 1
        return {
          text: JSON.stringify({
            verdict: 'looping',
            confidence: 'high',
            evidence: `第 ${callIdx} 次确认原地重复`,
            suggestedAction: 'follow_up',
            userMessage: '任务疑似循环',
          }),
          modelUsed: 'gemini-helium-low',
          requestedModel: 'gemini-helium-low',
          confirmedModel: 'gemini-helium-low',
          runtimeModelConfirmed: true,
          modelMismatch: false,
          modelEvidenceSource: 'agy_transcript',
          hostSessionId: `wd-sess-${callIdx}`,
          tokenUsage: {
            totalTokens: 1250,
            inputTokens: 1000,
            cachedInputTokens: 200,
            cacheWriteInputTokens: 0,
            outputTokens: 250,
            reasoningOutputTokens: 0,
            source: 'agy-cli',
            updatedAt: clock.now(),
          },
        }
      },
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'wd-repeat-tok-1',
        workspace: repoDir,
        message: '验证重复诊断不覆盖前次 Token',
        channel: { surface: 'agy-cli', clientSessionId: 'win-wd-repeat' },
        tasks: [{ title: '重复诊断目标', instructions: '运行', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const handle = coord.domain.store.getWorkerHandle(coord.domain.get(ticket!.id)!.assignmentId)!
      for (let i = 0; i < 3; i++) {
        clock.advanceMs(5_000)
        coord.domain.progress(ticket!.id, {
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          checkpoint: '卡住不动',
          evidence: [{ code: 1 }],
        })
      }

      const rep1 = await coord.watchdog.inspectOnce()
      assert.equal(rep1.diagnoses[0]?.status, 'executed')
      assert.equal(aggregateWatchdogTokenUsage(coord.domain.store)?.totalTokens, 1250)

      clock.advanceMs(16 * 60 * 1000)
      const rep2 = await coord.watchdog.inspectOnce()
      assert.equal(rep2.diagnoses[0]?.status, 'executed')
      assert.equal(callIdx, 2)
      assert.equal(coord.domain.store.listOutbox().length, 1)
      assert.equal(listRecentWatchdogDiagnoses(coord.domain.store, 10).length, 2)
      assert.equal(aggregateWatchdogTokenUsage(coord.domain.store)?.totalTokens, 2500)

      const baseHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` }
      const initRes = await fetch(`http://127.0.0.1:${coord.port}/mcp`, {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sessionId = initRes.headers.get('mcp-session-id')!
      const statusRes = await fetch(`http://127.0.0.1:${coord.port}/mcp`, {
        method: 'POST',
        headers: { ...baseHeaders, 'Mcp-Session-Id': sessionId },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sa_status', arguments: { all: true } } }),
      })
      const statusRpc = await statusRes.json() as {
        result?: { structuredContent?: { watchdogTokenUsage?: { totalTokens?: number }; totalTokenUsage?: { totalTokens?: number } } }
      }
      assert.equal(statusRpc.result?.structuredContent?.watchdogTokenUsage?.totalTokens, 2500)
      assert.equal(statusRpc.result?.structuredContent?.totalTokenUsage?.totalTokens, 2500)
    } finally {
      await coord.stop()
    }
  })
})

test('watchdog-semantic: 过滤 PLANNER_RESPONSE/read_file/rg 无匹配误判，隔离 Watchdog HOME 且消除双标点', async () => {
  await withTempDir(async dir => {
    const brainDir = join(dir, 'brain')
    writeAgyTranscript(brainDir, 'fp-clean-1', [
      { type: 'PLANNER_RESPONSE', step_index: 1, content: 'error failed denied rejected timeout' },
      { type: 'GENERIC', status: 'DONE', tool_name: 'read_file', content: 'Error: sample body text' },
      { type: 'TOOL_RESULT', status: 'DONE', tool_name: 'run_command', content: 'rg foo src\nCommand exited with code 1' },
      { type: 'PLANNER_RESPONSE', step_index: 2, content: 'error failed denied rejected timeout' },
      { type: 'GENERIC', status: 'DONE', tool_name: 'read_file', content: 'Error: sample body text' },
      { type: 'TOOL_RESULT', status: 'DONE', tool_name: 'run_command', content: 'rg foo src\nCommand exited with code 1' },
    ])
    const insp = inspectTranscriptForSpin(join(brainDir, 'fp-clean-1', '.system_generated', 'logs', 'transcript.jsonl'))
    assert.equal(insp.repeatedErrors.length, 0)

    const isolated = ensureIsolatedAgyWatchdogHome(join(dir, 'sa-home'))
    assert.equal(readFileSync(join(isolated.isolatedHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'), '{\n  "mcpServers": {}\n}\n')
    assert.equal(readFileSync(join(isolated.isolatedHome, '.gemini', 'config', 'hooks.json'), 'utf8'), '{}\n')

    const paths = resolvePaths({ homeDir: join(dir, 'wd-home') })
    const clock = makeClock()
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      clock: clock.now,
      clockMs: clock.nowMs,
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'wd-punct-1',
        workspace: dir,
        message: '检查双标点',
        channel: { surface: 'agy-app', clientSessionId: 'wd-win' },
        tasks: [{ title: '标点验证', instructions: '运行', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      await coord.domain.dispatchTick({ memory: new InMemoryExecutorAdapter() })
      const t = coord.domain.get(ticket!.id)!
      const hook = createWatchdogSemanticDiagnoseHook({
        domain: coord.domain,
        paths,
        clock: clock.now,
        clockMs: clock.nowMs,
        invoker: async () => ({
          text: JSON.stringify({
            verdict: 'looping',
            confidence: 'high',
            evidence: '重复操作',
            suggestedAction: 'follow_up',
            userMessage: '任务疑似停滞。',
          }),
          requestedModel: 'gemini-helium-low',
          confirmedModel: 'gemini-helium-low',
          runtimeModelConfirmed: true,
        }),
      })
      await hook({
        ticketId: t.id,
        assignmentId: t.assignmentId!,
        generation: t.generation,
        poolKey: 'agy-cli',
        role: 'watchdog',
        accessMode: 'live_read',
        roleModel: { model: 'gemini-helium-low' },
        workspaceDir: dir,
        reason: '疑似打转',
        fingerprint: 'fp-punct',
      })
      const notices = coord.domain.store.listOutbox()
      assert.equal(notices.length, 1)
      assert.equal(notices[0]!.text.includes('。；'), false)
      assert.equal(notices[0]!.text.includes('任务疑似停滞。如需介入'), true)
    } finally {
      await coord.stop()
    }
  })
})
