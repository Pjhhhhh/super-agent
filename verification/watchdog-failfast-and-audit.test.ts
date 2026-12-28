import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { SANDBOX_EXEC_PATH } from '../src/adapters/seatbelt.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings, type WorkerHandle } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { RECOMMENDED_AGY_TASK_MODELS, resolvePoolRoleModel } from '../src/model-router.ts'
import { IndependentWatchdog } from '../src/independent-watchdog.ts'
import { resolvePaths } from '../src/paths.ts'
import { buildResidentRouterPrompt } from '../src/resident-router.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { detectWatchdogAnomaly, handleAutoStopSuspect, inspectTranscriptForAnomalies } from '../src/watchdog-anomaly.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'
import { Watchdog } from '../src/watchdog.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { withFeatures } from './test-features.ts'

const FIXTURE_PATH = resolve(import.meta.dirname, 'fixtures', 'agy-pty-fatal-and-read-loop.jsonl')

function withTempRoot<T>(run: (root: string) => Promise<T> | T): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-wd-audit-')))
  return Promise.resolve().then(() => run(root)).finally(() => rmSync(root, { recursive: true, force: true }))
}

function writeTranscript(brainDir: string, sessionId: string, lines: readonly string[]): string {
  const logDir = join(brainDir, sessionId, '.system_generated', 'logs')
  mkdirSync(logDir, { recursive: true })
  const file = join(logDir, 'transcript.jsonl')
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  return file
}

test('audit P0-1/P0-2: 零 LLM 消耗识别 GENERIC+DONE 致命 PTY 错误并自动安全暂停，正常源码字面量不误杀且 updatedAt 不清零计时', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    const homeDir = join(root, 'home')
    mkdirSync(ws, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const brainDir = join(paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
    const fixtureLines = readFileSync(FIXTURE_PATH, 'utf8').trim().split('\n')

    const parsed = inspectTranscriptForAnomalies(FIXTURE_PATH)
    assert.equal(parsed.fatalEnvErrors.length, 2, 'GENERIC+DONE 内嵌 PTY 错误必须被检出')
    assert.equal(parsed.stepCount, 3)

    const benignFile = writeTranscript(brainDir, 'benign-read-sess', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '"/repo/src/a.ts"', StartLine: 1, EndLine: 100 } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: fixtureLines[7] ? (JSON.parse(fixtureLines[7]) as { content: string }).content : '' }),
    ])
    const benignCheck = inspectTranscriptForAnomalies(benignFile)
    assert.equal(benignCheck.fatalEnvErrors.length, 0, 'Showing lines 开头的源码字面量不得误报为致命环境错误')
    assert.equal(benignCheck.repeatedErrors.length, 0)

    let nowMs = Date.parse('2026-12-24T01:00:00.000Z')
    const adapter = new InMemoryExecutorAdapter()
    const domain = new Domain({
      dbPath: join(root, 'state.sqlite'),
      settings: { ...withFeatures(['watchdogAutoStop', 'watchdogSemantic', 'hardBudget', 'independentWatchdog']), diagnoseStalls: false },
      clock: () => new Date(nowMs).toISOString(),
      clockMs: () => nowMs,
    })
    try {
      const [ticket] = domain.submit({
        opId: 'audit-p0-pty',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'audit-s1' },
        message: '诊断 PTY 故障',
        tasks: [{ title: '排查 PTY 异常任务', instructions: '运行命令', mode: 'live_read', role: 'worker' }],
      })
      const plan = domain.beginLaunch(ticket!.id)!
      const handle = await adapter.startAssignment(plan.ctx, plan.roleModel)
      const fatalHandle: WorkerHandle = { ...handle, adapter: 'agy-cli', hostSessionId: 'fatal-pty-sess' }
      const fatalDir = join(brainDir, 'fatal-pty-sess', '.system_generated', 'logs')
      mkdirSync(fatalDir, { recursive: true })
      copyFileSync(FIXTURE_PATH, join(fatalDir, 'transcript.jsonl'))

      domain.confirmLaunch({
        ticketId: ticket!.id,
        assignmentId: plan.ctx.assignmentId,
        generation: plan.ctx.generation,
        launchAttemptId: plan.ctx.launchAttemptId,
        handle: fatalHandle,
      })

      const rowBefore = domain.store.getTicketIndex(ticket!.id)!
      const handleBefore = domain.store.getWorkerHandle(plan.ctx.assignmentId)!
      const quietFile = writeTranscript(brainDir, 'follow-timer-sess', [
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'step 1' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'step 2' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'step 3' }),
      ])
      assert.ok(existsSync(quietFile))
      const timerSuspect = detectWatchdogAnomaly({
        store: domain.store,
        paths,
        hardTimeoutMs: 30 * 60 * 1000,
        softNoCheckpointMs: 8 * 60 * 1000,
        brainDirs: [brainDir],
      }, { ...rowBefore, updatedAt: new Date(nowMs + 9 * 60 * 1000).toISOString(), checkpointAt: null }, { ...handleBefore, adapter: 'agy-cli', hostSessionId: 'follow-timer-sess' }, nowMs + 9 * 60 * 1000)
      assert.equal(timerSuspect?.kind, 'semantic_long_no_checkpoint', 'sa_follow 刷新 updatedAt 不得清零 checkpointAgeMs')

      const watchdog = new Watchdog({
        domain,
        adapters: { 'agy-cli': adapter },
        clock: () => new Date(nowMs).toISOString(),
        clockMs: () => nowMs,
        monotonicMs: () => nowMs,
        semanticProbe: (row, h, wallMs) => detectWatchdogAnomaly({
          store: domain.store,
          paths,
          hardTimeoutMs: 30 * 60 * 1000,
          brainDirs: [brainDir],
          hasDiagnoseHook: false,
        }, row, h, wallMs),
      })
      const report = await watchdog.inspectOnce()
      assert.equal(report.diagnoses.length, 0)
      assert.equal(domain.get(ticket!.id)?.status, 'paused')
      assert.ok(domain.store.getDoc('watchdog_anomaly', `${ticket!.id}:${plan.ctx.assignmentId}:${plan.ctx.generation}`))
      assert.ok(domain.store.listOutbox().some(o => o.text.includes('[Watchdog 异常自动暂停]') && o.text.includes('排查 PTY 异常任务')))
    } finally {
      domain.close()
    }
  })
})

test('audit P0-3: write 工单触发硬预算熔断但子进程拒绝退出时，必须进入 needs_reconcile 并保住脏写锁', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    const adapter = new InMemoryExecutorAdapter()
    adapter.requestStop = async () => {
      throw new Error('simulated stop failure')
    }
    adapter.confirmQuiescence = async () => ({
      quiescent: false,
      reason: 'child process still alive',
      remainingPids: [42424],
    })
    const domain = new Domain({ dbPath: join(root, 'state.sqlite'), settings: withFeatures(['watchdogAutoStop', 'watchdogSemantic', 'hardBudget', 'independentWatchdog']) })
    try {
      const [ticket] = domain.submit({
        opId: 'audit-p0-quiescence',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'audit-s2' },
        message: '写单预算超限对抗反例',
        tasks: [{ title: '写单预算反例', instructions: '写文件', mode: 'write', role: 'worker', budgetTokens: 1000, isolateWorktree: false }],
      })
      const plan = domain.beginLaunch(ticket!.id)!
      const handle = await adapter.startAssignment(plan.ctx, plan.roleModel)
      domain.confirmLaunch({
        ticketId: ticket!.id,
        assignmentId: plan.ctx.assignmentId,
        generation: plan.ctx.generation,
        launchAttemptId: plan.ctx.launchAttemptId,
        handle,
      })
      domain.recordTokenUsage(plan.ctx.assignmentId, plan.ctx.generation, {
        totalTokens: 1500,
        inputTokens: 1500,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        modelContextWindow: null,
        costUsd: null,
        source: 'agy-cli',
        updatedAt: '2026-12-24T01:05:00.000Z',
      })
      const watchdog = new Watchdog({ domain, adapters: { memory: adapter } })
      await watchdog.inspectOnce()
      assert.equal(domain.get(ticket!.id)?.status, 'needs_reconcile', '未确认静默绝不得释放写锁转为 paused')
      const lease = domain.store.listLeases().find(l => l.ticketId === ticket!.id)
      assert.ok(lease, '写租约必须继续由该工单持有')
      assert.equal(lease.dirty, true, '写租约必须保持 dirty=true')
    } finally {
      domain.close()
    }
  })
})

test('audit P0-4: AgyCliAdapter.resumeSession 恢复会话必须重新挂载 Seatbelt 内核沙箱', async () => {
  await withTempRoot(async root => {
    if (process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC_PATH)) return
    const ws = join(root, 'repo')
    const outside = join(root, 'outside')
    const homeDir = join(root, 'home')
    const fakeHome = join(root, 'fake-home')
    mkdirSync(ws, { recursive: true })
    mkdirSync(outside, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const tokenPath = join(root, 'worker.token')
    writeFileSync(tokenPath, 'tok-resume', { mode: 0o600 })
    const authToken = join(paths.homeDir, 'auth.token')
    writeFileSync(authToken, 'super-secret\n', { mode: 0o600 })
    const mockAgy = join(root, 'mock-resume-agy.mjs')
    writeFileSync(mockAgy, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  } else if (msg.method === 'session/resume' || msg.method === 'session/load') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } }) + '\\n')
  }
})
`, 'utf8')
    chmodSync(mockAgy, 0o755)
    const adapter = new AgyCliAdapter({ paths, agyBin: mockAgy, homeEnvDir: fakeHome, stopGraceMs: 400, useSeatbelt: true, seatbeltFeatureEnabled: true })
    try {
      const handle: WorkerHandle = {
        adapter: 'agy-cli',
        assignmentId: 'asg-resume-sb',
        generation: 1,
        hostSessionId: 'sess-resume-sb',
      }
      const res = await adapter.resumeSession(handle, {
        ticketId: 'T-99',
        workspaceDir: ws,
        repoCommonDir: ws,
        accessMode: 'live_read',
        workerTokenPath: tokenPath,
      })
      assert.equal(res.resumed, true)
      const profile = adapter.getSeatbeltProfile(handle.assignmentId)
      assert.ok(profile, 'resumeSession 必须挂载 SeatbeltProfile')
      const blockedWrite = spawnSync(SANDBOX_EXEC_PATH, ['-p', profile.profileText, '/usr/bin/touch', join(outside, 'x')], { encoding: 'utf8' })
      assert.notEqual(blockedWrite.status, 0)
      const blockedRead = spawnSync(SANDBOX_EXEC_PATH, ['-p', profile.profileText, '/bin/cat', authToken], { encoding: 'utf8' })
      assert.notEqual(blockedRead.status, 0)
      await adapter.requestStop(handle, 'cleanup')
    } finally {
      adapter.close()
    }
  })
})

test('audit P1-1: AgyCliAdapter 同轮连续 3 次权限硬拒绝毫秒级流式熔断', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    const homeDir = join(root, 'home')
    const fakeHome = join(root, 'fake-home')
    mkdirSync(ws, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const tokenPath = join(root, 'worker.token')
    writeFileSync(tokenPath, 'tok-deny', { mode: 0o600 })
    const mockAgy = join(root, 'mock-deny-agy.mjs')
    writeFileSync(mockAgy, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const sendDeny = (id) => {
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0', id, method: 'session/request_permission',
    params: { sessionId: 's-deny', toolCall: { name: 'run_command', title: 'cat ~/.local/state/super-agent/auth.token' }, options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }] }
  }) + '\\n')
}
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  else if (msg.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-deny' } }) + '\\n')
  else if (msg.method === 'session/prompt') { sendDeny(901); sendDeny(902); sendDeny(903) }
})
`, 'utf8')
    chmodSync(mockAgy, 0o755)
    const asyncErrors: string[] = []
    const adapter = new AgyCliAdapter({
      paths,
      agyBin: mockAgy,
      baseArgs: ['acp', '--stdio'],
      homeEnvDir: fakeHome,
      stopGraceMs: 400,
      onAsyncEvent: ev => {
        if (ev.kind === 'error') asyncErrors.push(ev.message)
      },
    })
    try {
      const handle = await adapter.startAssignment({
        ticketId: 'T-01',
        assignmentId: 'asg-deny-3',
        generation: 1,
        launchAttemptId: 'la-deny-3',
        role: 'worker',
        requirementsVersion: 1,
        accessMode: 'live_read',
        repoCommonDir: ws,
        workspaceDir: ws,
        instructions: 'read',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: tokenPath,
      }, { model: null })
      const deadline = Date.now() + 1_000
      while (Date.now() < deadline && asyncErrors.length === 0) {
        await new Promise(r => setTimeout(r, 20))
      }
      assert.equal(asyncErrors.length, 1)
      assert.match(asyncErrors[0]!, /连续 3 次权限硬拒绝/)
      await adapter.requestStop(handle, 'cleanup')
    } finally {
      adapter.close()
    }
  })
})

test('audit P1-2: sa_worker_progress 达 80% 即时推送软提醒且超 100% 立即触发停机（不依赖 Watchdog 定时）', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const adapter = new InMemoryExecutorAdapter()
    const pushed: string[] = []
    const stoppedIds: string[] = []
    const origStop = adapter.requestStop.bind(adapter)
    adapter.requestStop = async (h, reason) => {
      stoppedIds.push(h.assignmentId)
      return origStop(h, reason)
    }
    const coord = new CoordinatorServer({
      paths,
      settings: withFeatures(['watchdogAutoStop', 'watchdogSemantic', 'hardBudget', 'independentWatchdog']),
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      coalesceMs: 20,
      notificationsEnabled: false,
      agyAppPushTransport: {
        probeConversationIdle: async () => ({ ok: true, idle: true }),
        sendSyncTrigger: async (_endpoint, _convId, text) => {
          pushed.push(text)
          return true
        },
      },
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'audit-p1-2',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'p12-win' },
        message: '预算实时推送',
        tasks: [{ title: '预算推送任务', instructions: 'run', mode: 'live_read', role: 'worker', budgetTokens: 1000 }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const row = coord.domain.store.getTicketIndex(ticket!.id)!
      const tokenPath = coord.domain.workerTokenPathFor(row.id, row.activeAssignmentId!, row.activeGeneration)
      const token = readFileSync(tokenPath, 'utf8').trim()

      const callProgress = async (total: number) => {
        const res = await fetch(`http://127.0.0.1:${coord.port}/mcp/worker`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            jsonrpc: '2.0', id: total, method: 'tools/call',
            params: { name: 'sa_worker_progress', arguments: { checkpoint: `tok-${total}`, tokenUsage: { totalTokens: total, inputTokens: total, outputTokens: 0 } } },
          }),
        })
        assert.equal(res.status, 200)
      }

      await callProgress(800)
      await new Promise(r => setTimeout(r, 80))
      assert.equal(coord.domain.store.listOutbox().filter(o => o.text.includes('[预算提醒]')).length, 1)

      await callProgress(1100)
      const stopDeadline = Date.now() + 1_000
      while (Date.now() < stopDeadline && stoppedIds.length === 0) {
        await new Promise(r => setTimeout(r, 20))
      }
      assert.ok(stoppedIds.includes(row.activeAssignmentId!), '超 100% 预算必须立即触发 scheduleControls 停机')
    } finally {
      await coord.stop()
    }
  })
})

test('audit P1-3/P2-1/P2-2: settings 校验并继承 agy-app、taskModels 继承 fallbacks/provider、sa_follow 速查参数正确', async () => {
  await withTempRoot(root => {
    const settingsFile = join(root, 'settings.json')
    writeFileSync(settingsFile, JSON.stringify({
      schemaVersion: 2,
      pools: {
        'agy-app': {
          adapter: 'agy-cli',
          roles: { router: { model: 'gemini-helium-low' }, worker: { model: 'gemini-4-neon-high' }, reviewer: { model: 'gemini-4-carbon-high' }, watchdog: { model: 'gemini-helium-low' } },
          taskModels: RECOMMENDED_AGY_TASK_MODELS,
        },
        'agy-cli': {
          adapter: 'agy-cli',
          roles: { router: { model: 'gemini-helium-low' }, worker: { model: 'gemini-4-neon-high' }, watchdog: { model: 'gemini-helium-low' } },
        },
      },
    }), 'utf8')
    const loaded = loadHostRoutingSettings(settingsFile)
    assert.deepEqual(loaded.pools['agy-cli'].taskModels, RECOMMENDED_AGY_TASK_MODELS)
    assert.equal(loaded.pools['agy-cli'].roles.reviewer?.model, 'gemini-4-carbon-high')

    const badAppFile = join(root, 'bad-app.json')
    writeFileSync(badAppFile, JSON.stringify({
      schemaVersion: 2,
      pools: {
        'agy-app': { adapter: 'agy-cli', typoField: true },
        'agy-cli': { adapter: 'agy-cli' },
      },
    }), 'utf8')
    assert.throws(() => loadHostRoutingSettings(badAppFile), /typoField/)

    const roles: HostRoutingSettings['pools']['agy-cli']['roles'] = {
      router: { model: 'gemini-helium-low' },
      worker: { model: 'gemini-4-neon-high', provider: 'google', fallbacks: [{ model: 'gemini-helium-high' }] },
      watchdog: { model: 'gemini-helium-low' },
    }
    const chosen = resolvePoolRoleModel({ role: 'worker', accessMode: 'write', complexity: 'standard', roles, taskModels: { standard: { model: 'gemini-4-neon-high' } } })
    assert.equal(chosen.provider, 'google')
    assert.deepEqual(chosen.fallbacks, [{ model: 'gemini-helium-high' }])

    const prompt = buildResidentRouterPrompt({
      envelope: { kind: 'window', surface: 'agy-cli', clientSessionId: 'w1', workspace: '/repo', workspaces: ['/repo'] },
      items: [{ triggerId: 'trg-1', text: 'hi' }],
      snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
      routerHost: 'agy-cli',
    })
    assert.ok(prompt.includes('sa_follow({id, text, mode?, interrupt?:boolean})'))
    assert.equal(prompt.includes('sa_follow({id, message})'), false)
  })
})

const T51_FIXTURE_PATH = resolve(import.meta.dirname, 'fixtures', 'agy-t51-chrome-exit0-watchdog.jsonl')

test('T-51 真样本: exit_code=0 读取失败报告不计致命环境错误，错误签名聚焦真实报错且不包含 Created At 乱码', async () => {
  await withTempRoot(async root => {
    const rawLines = readFileSync(T51_FIXTURE_PATH, 'utf8').trim().split('\n')
    const partialPath = join(root, 't51-up-to-103.jsonl')
    writeFileSync(partialPath, `${rawLines.slice(0, 4).join('\n')}\n`, 'utf8')
    const partial = inspectTranscriptForAnomalies(partialPath)
    assert.equal(partial.fatalEnvErrors.length, 1)

    const full = inspectTranscriptForAnomalies(T51_FIXTURE_PATH)
    assert.equal(full.fatalEnvErrors.length, 2)
    assert.doesNotMatch(full.fatalEnvErrors[0]!, /Created At:/i)
    assert.match(full.fatalEnvErrors[0]!, /Operation not permitted|Failed to create socket directory/i)

    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const brainDir = join(paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
    const sessDir = join(brainDir, 't51-partial', '.system_generated', 'logs')
    mkdirSync(sessDir, { recursive: true })
    writeFileSync(join(sessDir, 'transcript.jsonl'), `${rawLines.slice(0, 4).join('\n')}\n`, 'utf8')
    const domain = new Domain({ dbPath: join(root, 'state.sqlite'), settings: { ...withFeatures(['watchdogAutoStop', 'watchdogSemantic', 'hardBudget', 'independentWatchdog']), diagnoseStalls: false } })
    try {
      const ws = join(root, 'repo')
      mkdirSync(ws, { recursive: true })
      const [ticket] = domain.submit({
        opId: 't51-partial-op',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 't51-s1' },
        message: '更新文档与架构图',
        tasks: [{ title: '更新文档与架构图', instructions: '运行 archify', mode: 'write', role: 'worker', isolateWorktree: false }],
      })
      const plan = domain.beginLaunch(ticket!.id)!
      const adapter = new InMemoryExecutorAdapter()
      const handle = await adapter.startAssignment(plan.ctx, plan.roleModel)
      domain.confirmLaunch({
        ticketId: ticket!.id,
        assignmentId: plan.ctx.assignmentId,
        generation: plan.ctx.generation,
        launchAttemptId: plan.ctx.launchAttemptId,
        handle: { ...handle, adapter: 'agy-cli', hostSessionId: 't51-partial' },
      })
      const row = domain.store.getTicketIndex(ticket!.id)!
      const h = domain.store.getWorkerHandle(plan.ctx.assignmentId)!
      const suspect = detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 30 * 60 * 1000, brainDirs: [brainDir] }, row, h, Date.now())
      assert.equal(suspect, null)
    } finally {
      domain.close()
    }
  })
})

test('Codex rollout: Exit code 0 读源码字面量不误判致命环境错误，custom_tool_call apply_patch 计入写工具', async () => {
  await withTempRoot(async root => {
    const file = join(root, 'codex-rollout.jsonl')
    const lines = [
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"sed -n 1,80p src/watchdog-anomaly.ts"}' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'Exit code: 0\nOutput:\nconst FATAL = /failed to create PTY|operation not permitted/i\n' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: JSON.stringify({ metadata: { exit_code: 0 }, output: 'operation not permitted' }) } }),
    ]
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
    const inspection = inspectTranscriptForAnomalies(file)
    assert.equal(inspection.fatalEnvErrors.length, 0)
    assert.equal(inspection.writeToolCount, 1)
  })
})

test('confirmStopped 保留自动暂停与预算熔断原因并向 IndependentWatchdog 与桌面通知透出，人工暂停清零', async () => {
  await withTempRoot(async root => {
    const prevDisableNotif = process.env.SA_DISABLE_NOTIFICATIONS
    delete process.env.SA_DISABLE_NOTIFICATIONS
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    assert.equal(spawnSync('git', ['-C', ws, 'init', '-b', 'main']).status, 0)
    writeFileSync(join(ws, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['-C', ws, 'add', 'README.md'])
    spawnSync('git', ['-C', ws, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'])
    writeFileSync(join(ws, 'README.md'), 'dirty\n', 'utf8')

    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const brainDir = join(paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
    const fatalDir = join(brainDir, 'auto-pause-sess', '.system_generated', 'logs')
    mkdirSync(fatalDir, { recursive: true })
    copyFileSync(T51_FIXTURE_PATH, join(fatalDir, 'transcript.jsonl'))

    const adapter = new InMemoryExecutorAdapter()
    const notifications: Array<{ title: string; subtitle: string; message: string }> = []
    const coord = new CoordinatorServer({
      paths,
      settings: { ...withFeatures(['watchdogAutoStop', 'watchdogSemantic', 'hardBudget', 'independentWatchdog']), diagnoseStalls: false },
      adapters: { memory: adapter, 'agy-cli': adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: true,
      desktopNotifier: ev => notifications.push(ev),
    })
    await coord.start()
    try {
      const [autoTicket] = coord.domain.submit({
        opId: 'auto-pause-reason',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'ap-s1' },
        message: '自动暂停保留原因',
        tasks: [{ title: '自动暂停保留原因任务', instructions: '运行', mode: 'write', role: 'worker', isolateWorktree: false }],
      })
      const plan = coord.domain.beginLaunch(autoTicket!.id)!
      const handle = await adapter.startAssignment(plan.ctx, plan.roleModel)
      coord.domain.confirmLaunch({
        ticketId: autoTicket!.id,
        assignmentId: plan.ctx.assignmentId,
        generation: plan.ctx.generation,
        launchAttemptId: plan.ctx.launchAttemptId,
        handle: { ...handle, adapter: 'agy-cli', hostSessionId: 'auto-pause-sess' },
      })
      await coord.runWatchdogTick()
      await coord.domain.dispatchStops({ memory: adapter, 'agy-cli': adapter })
      const paused = coord.domain.get(autoTicket!.id)!
      assert.equal(paused.status, 'paused')
      assert.match(paused.waitReason ?? '', /\[Watchdog 异常自动暂停\]/)
      assert.match(paused.waitReason ?? '', /未提交改动/)
      assert.equal(notifications.length >= 1, true)
      assert.match(notifications[0]!.title, /自动暂停/)

      const indep = new IndependentWatchdog(paths, { timeoutMs: 200 })
      const explained = await indep.explainTicket(autoTicket!.id)
      assert.equal(explained.status, 'paused')
      assert.match(explained.reason, /\[Watchdog 异常自动暂停\]/)
      assert.equal(explained.recommendation, 'request_reconcile')

      const [manualTicket] = coord.domain.submit({
        opId: 'manual-pause-clear',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'mp-s1' },
        message: '人工暂停对照',
        tasks: [{ title: '人工暂停对照任务', instructions: '运行', mode: 'live_read', role: 'worker' }],
      })
      const mPlan = coord.domain.beginLaunch(manualTicket!.id)!
      const mHandle = await adapter.startAssignment(mPlan.ctx, mPlan.roleModel)
      coord.domain.confirmLaunch({
        ticketId: manualTicket!.id,
        assignmentId: mPlan.ctx.assignmentId,
        generation: mPlan.ctx.generation,
        launchAttemptId: mPlan.ctx.launchAttemptId,
        handle: mHandle,
      })
      const countBeforeManual = notifications.length
      coord.domain.control({ opId: 'mp-ctrl', id: manualTicket!.id, action: 'pause' })
      await coord.domain.dispatchStops({ memory: adapter, 'agy-cli': adapter })
      assert.equal(coord.domain.get(manualTicket!.id)?.status, 'paused')
      assert.equal(coord.domain.get(manualTicket!.id)?.waitReason, null)
      assert.equal(notifications.length, countBeforeManual)
    } finally {
      await coord.stop()
      if (prevDisableNotif !== undefined) process.env.SA_DISABLE_NOTIFICATIONS = prevDisableNotif
      else delete process.env.SA_DISABLE_NOTIFICATIONS
    }
  })
})

const T52_FIXTURE_PATH = resolve(import.meta.dirname, 'fixtures', 'agy-t52-healthy-audit-18steps.jsonl')

test('T-52 真样本: 18 步健康多文件审计零错零重复读不误暂停，高步数交语义诊断且识别未跟踪文件', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    assert.equal(spawnSync('git', ['-C', ws, 'init', '-b', 'main']).status, 0)
    writeFileSync(join(ws, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['-C', ws, 'add', 'README.md'])
    spawnSync('git', ['-C', ws, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'])

    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const brainDir = join(paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
    const healthyDir = join(brainDir, 't52-healthy', '.system_generated', 'logs')
    mkdirSync(healthyDir, { recursive: true })
    copyFileSync(T52_FIXTURE_PATH, join(healthyDir, 'transcript.jsonl'))

    const raw18 = readFileSync(T52_FIXTURE_PATH, 'utf8').trim().split('\n')
    const thirtyLines: string[] = []
    for (let i = 0; i < 30; i++) {
      thirtyLines.push(JSON.stringify({
        step_index: i * 2 + 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 18_000,
        cache_read_tokens: 120_000,
        output_tokens: 1_000,
        tool_calls: [{ name: 'read_file', args: { Path: `"/repo/src/f-${i}.ts"` } }],
      }))
      thirtyLines.push(JSON.stringify({ step_index: i * 2 + 2, type: 'GENERIC', status: 'DONE', exit_code: 0, content: 'Command exited with code 0.\nok' }))
    }
    writeTranscript(brainDir, 't52-30steps', thirtyLines)

    const dupLines = [
      ...Array.from({ length: 4 }, (_, i) => JSON.stringify({
        step_index: i + 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'read_file', args: { Path: '"/repo/src/dup.ts"', StartLine: 1, EndLine: 50 } }],
      })),
    ]
    writeTranscript(brainDir, 't52-dup4', dupLines)

    const errLines = [
      ...Array.from({ length: 6 }, (_, i) => JSON.stringify({ step_index: i * 2 + 1, type: 'PLANNER_RESPONSE', content: `try ${i}` })),
      ...Array.from({ length: 4 }, (_, i) => JSON.stringify({ step_index: 20 + i, type: 'TOOL_RESULT', status: 'ERROR', content: 'Error: ENOENT missing file' })),
    ]
    writeTranscript(brainDir, 't52-err4', errLines)

    const nowMs = Date.parse('2026-12-24T08:24:00.000Z')
    const startIso = new Date(nowMs - 600_000).toISOString()
    const domain = new Domain({
      dbPath: join(root, 'state.sqlite'),
      settings: { ...withFeatures(['watchdogAutoStop', 'watchdogSemantic', 'hardBudget', 'independentWatchdog']), diagnoseStalls: true },
      clock: () => startIso,
      clockMs: () => nowMs - 600_000,
    })
    try {
      const adapter = new InMemoryExecutorAdapter()
      const submitAndLaunch = async (opId: string, hostSessionId: string, ageMs: number, tokens: { total: number; input: number; cached: number; out: number }) => {
        const caseWs = join(root, `repo-${opId}`)
        mkdirSync(caseWs, { recursive: true })
        assert.equal(spawnSync('git', ['-C', caseWs, 'init', '-b', 'main']).status, 0)
        writeFileSync(join(caseWs, 'README.md'), 'init\n', 'utf8')
        spawnSync('git', ['-C', caseWs, 'add', 'README.md'])
        spawnSync('git', ['-C', caseWs, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'])
        const [ticket] = domain.submit({
          opId,
          workspace: caseWs,
          channel: { surface: 'agy-cli', clientSessionId: `s-${opId}` },
          message: opId,
          tasks: [{ title: opId, instructions: '审计并修改', mode: 'write', role: 'worker', isolateWorktree: false }],
        })
        const plan = domain.beginLaunch(ticket!.id)!
        const handle = await adapter.startAssignment(plan.ctx, plan.roleModel)
        domain.confirmLaunch({
          ticketId: ticket!.id,
          assignmentId: plan.ctx.assignmentId,
          generation: plan.ctx.generation,
          launchAttemptId: plan.ctx.launchAttemptId,
          handle: { ...handle, adapter: 'agy-cli', hostSessionId },
        })
        domain.recordTokenUsage(plan.ctx.assignmentId, plan.ctx.generation, {
          totalTokens: tokens.total,
          inputTokens: tokens.input,
          cachedInputTokens: tokens.cached,
          cacheWriteInputTokens: 0,
          outputTokens: tokens.out,
          reasoningOutputTokens: 0,
          modelContextWindow: null,
          costUsd: null,
          source: 'agy-cli',
          updatedAt: new Date(nowMs).toISOString(),
        })
        const row = { ...domain.store.getTicketIndex(ticket!.id)!, checkpointAt: new Date(nowMs - ageMs).toISOString() }
        const h = domain.store.getWorkerHandle(plan.ctx.assignmentId)!
        return { row, h, caseWs }
      }

      assert.ok(raw18.length >= 18)
      const c1 = await submitAndLaunch('c1-healthy18', 't52-healthy', 201_000, { total: 2_673_714, input: 2_655_000, cached: 2_400_000, out: 18_714 })
      assert.equal(detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 30 * 60 * 1000, brainDirs: [brainDir], hasDiagnoseHook: true }, c1.row, c1.h, nowMs), null)

      const c2 = await submitAndLaunch('c2-30steps', 't52-30steps', 310_000, { total: 4_170_000, input: 4_140_000, cached: 3_600_000, out: 30_000 })
      const s2 = detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 30 * 60 * 1000, brainDirs: [brainDir], hasDiagnoseHook: true }, c2.row, c2.h, nowMs)
      assert.equal(s2?.kind, 'read_loop_spin')
      assert.equal(s2?.autoStop, false)

      const c3 = await submitAndLaunch('c3-dup4', 't52-dup4', 60_000, { total: 100_000, input: 95_000, cached: 0, out: 5_000 })
      assert.equal(detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 30 * 60 * 1000, brainDirs: [brainDir], hasDiagnoseHook: true }, c3.row, c3.h, nowMs)?.autoStop, true)

      const c4 = await submitAndLaunch('c4-err4', 't52-err4', 60_000, { total: 100_000, input: 95_000, cached: 0, out: 5_000 })
      assert.equal(detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 30 * 60 * 1000, brainDirs: [brainDir], hasDiagnoseHook: true }, c4.row, c4.h, nowMs)?.autoStop, true)

      writeFileSync(join(c2.caseWs, 'draft.md'), 'new file\n', 'utf8')
      const afterDraft = detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 30 * 60 * 1000, brainDirs: [brainDir], hasDiagnoseHook: true }, c2.row, c2.h, nowMs)
      assert.notEqual(afterDraft?.kind, 'read_loop_spin')
      assert.equal(afterDraft?.autoStop, false)
    } finally {
      domain.close()
    }
  })
})

test('handleAutoStopSuspect 过滤受管 node_modules 软链，仅对真实未提交用户文件报改动数', async () => {
  await withTempRoot(async root => {
    const repoDir = join(root, 'repo')
    mkdirSync(repoDir, { recursive: true })
    assert.equal(spawnSync('git', ['-C', repoDir, 'init', '-b', 'main']).status, 0)
    writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8')
    writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['-C', repoDir, 'add', '.gitignore', 'README.md'])
    spawnSync('git', ['-C', repoDir, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'])
    mkdirSync(join(repoDir, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(repoDir, 'node_modules', 'pkg', 'index.js'), 'export {}\n', 'utf8')

    const paths = resolvePaths({ homeDir: join(root, 'sa') })
    const manager = new WorkspaceManager({ paths })
    const wt = manager.allocateWorktree(repoDir, { ticketId: 'T-77', generation: 1 })
    const domain = new Domain({ dbPath: join(root, 'state.sqlite'), settings: withFeatures(['watchdogAutoStop', 'watchdogSemantic', 'hardBudget', 'independentWatchdog']) })
    const adapter = new InMemoryExecutorAdapter()
    try {
      const [tClean] = domain.submit({
        opId: 'wt-clean-stop',
        workspace: wt.worktreePath,
        repoCommonDir: wt.repoCommonDir,
        channel: { surface: 'agy-cli', clientSessionId: 's-clean' },
        message: 'clean wt stop',
        tasks: [{ title: '干净工作树暂停', instructions: 'run', mode: 'write', role: 'worker', isolateWorktree: false }],
      })
      const p1 = domain.beginLaunch(tClean!.id)!
      const h1 = await adapter.startAssignment(p1.ctx, p1.roleModel)
      domain.confirmLaunch({ ticketId: tClean!.id, assignmentId: p1.ctx.assignmentId, generation: p1.ctx.generation, launchAttemptId: p1.ctx.launchAttemptId, handle: h1 })
      const r1 = await handleAutoStopSuspect({
        domain, adapters: { memory: adapter }, ticketId: tClean!.id, assignmentId: p1.ctx.assignmentId, generation: 1,
        kind: 'read_loop_spin', reason: 'test reason', fingerprint: 'fp-1',
      })
      assert.equal(r1.reason.includes('未提交改动'), false)

      writeFileSync(join(wt.worktreePath, 'draft.md'), 'user draft\n', 'utf8')
      const [tDirty] = domain.submit({
        opId: 'wt-dirty-stop',
        workspace: wt.worktreePath,
        repoCommonDir: wt.repoCommonDir,
        channel: { surface: 'agy-cli', clientSessionId: 's-dirty' },
        message: 'dirty wt stop',
        tasks: [{ title: '脏工作树暂停', instructions: 'run', mode: 'write', role: 'worker', isolateWorktree: false }],
      })
      const p2 = domain.beginLaunch(tDirty!.id)!
      const h2 = await adapter.startAssignment(p2.ctx, p2.roleModel)
      domain.confirmLaunch({ ticketId: tDirty!.id, assignmentId: p2.ctx.assignmentId, generation: p2.ctx.generation, launchAttemptId: p2.ctx.launchAttemptId, handle: h2 })
      const r2 = await handleAutoStopSuspect({
        domain, adapters: { memory: adapter }, ticketId: tDirty!.id, assignmentId: p2.ctx.assignmentId, generation: 1,
        kind: 'read_loop_spin', reason: 'test reason', fingerprint: 'fp-2',
      })
      assert.match(r2.reason, /工作树已保留 1 处未提交改动/)
    } finally {
      domain.close()
    }
  })
})
