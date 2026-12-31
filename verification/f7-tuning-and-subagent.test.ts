import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter, buildAgyCliWorkerPrompt } from '../src/adapters/agy-cli.ts'
import { readAgySessionTreeUsage, readAgyTranscriptModelEvidence } from '../src/adapters/agy-transcript.ts'
import { CodexAppServerAdapter } from '../src/adapters/codex-app-server.ts'
import { readCodexRolloutModelEvidence } from '../src/adapters/codex-transcript.ts'
import { aggregateTokenUsage, DEFAULT_HOST_ROUTING_SETTINGS, parseTokenUsage, type HostRoutingSettings, type HostWorkerAdapter, type WorkerHandle } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { formatModelEvidenceLine } from '../src/model-evidence.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { resolvePaths } from '../src/paths.ts'
import { buildResidentRouterPrompt } from '../src/resident-router.ts'
import { formatTokenUsage } from '../src/rex-observer.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { withFeatures } from './test-features.ts'

async function runHookStdin(args: string[], payload: unknown): Promise<string> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', rejectPromise)
    child.on('close', code => {
      if (code === 0) resolvePromise(out)
      else rejectPromise(new Error(`hook exit ${code}: ${err}`))
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-f7-')))
  try {
    await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function makeSettings(model: string): HostRoutingSettings {
  return {
    ...withFeatures(['modelProofGate', 'codexSurface']),
    routerHost: 'agy-cli',
    pools: {
      'agy-app': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
        roles: { router: { model }, worker: { model }, watchdog: { model } },
      },
      'agy-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
        roles: { router: { model }, worker: { model }, watchdog: { model } },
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

test('F7-01: ResidentRouter 达到轮次或缓存阈值后回合间自动软轮转且不丢账本', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const home = join(dir, 'home')
    const logFile = join(dir, 'sessions.log')
    mkdirSync(repo, { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(logFile, '')

    const fakeAgy = join(dir, 'fake-agy-rotate.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const logFile = ${JSON.stringify(logFile)}
const sid = 'rot-' + process.pid + '-' + Math.random().toString(16).slice(2, 6)
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  else if (m.method === 'session/new') {
    fs.appendFileSync(logFile, sid + '\\n')
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid, models: { availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }] } } })
  } else if (m.method === 'session/set_model') {
    write({ jsonrpc: '2.0', id: m.id, result: { modelId: m.params.modelId } })
  } else if (m.method === 'session/prompt') {
    write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: sid }, _meta: { antigravity: { turnUsage: { input_tokens: 1000, cache_read_tokens: 500, output_tokens: 100, total_tokens: 1600 } } } } } })
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`, { mode: 0o755 })

    const prevTurns = process.env.SA_ROUTER_MAX_SESSION_TURNS
    const prevCached = process.env.SA_ROUTER_MAX_SESSION_CACHED_TOKENS
    try {
      process.env.SA_ROUTER_MAX_SESSION_TURNS = '2'
      delete process.env.SA_ROUTER_MAX_SESSION_CACHED_TOKENS
      const coord = new CoordinatorServer({
        paths: resolvePaths({ homeDir: home }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: makeSettings('gemini-helium-low'),
        residentRouterAgyBin: fakeAgy,
      })
      await coord.start()
      try {
        await coord.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'u1', workspace: repo, text: 't1' })
        await coord.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'u1', workspace: repo, text: 't2' })
        await coord.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'u1', workspace: repo, text: 't3' })
        const sessions = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
        assert.equal(sessions.length, 2)
        assert.notEqual(sessions[0], sessions[1])
        assert.equal(coord.residentRouter.getRotationCount('agy-cli'), 1)
        assert.equal(coord.residentRouter.getTokenUsage()?.totalTokens, 4800)
        assert.equal(coord.residentRouter.getTokenUsage()?.inputTokens, 4500)
        assert.equal(coord.residentRouter.getTokenUsage()?.cachedInputTokens, 1500)
      } finally {
        await coord.stop()
      }

      delete process.env.SA_ROUTER_MAX_SESSION_TURNS
      process.env.SA_ROUTER_MAX_SESSION_CACHED_TOKENS = '400'
      const coord2 = new CoordinatorServer({
        paths: resolvePaths({ homeDir: join(dir, 'home-cache') }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: makeSettings('gemini-helium-low'),
        residentRouterAgyBin: fakeAgy,
      })
      await coord2.start()
      try {
        await coord2.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'u2', workspace: repo, text: 'c1' })
        await coord2.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'u2', workspace: repo, text: 'c2' })
        assert.equal(coord2.residentRouter.getRotationCount('agy-cli'), 1)
        assert.equal(coord2.residentRouter.getTokenUsage()?.totalTokens, 3200)
      } finally {
        await coord2.stop()
      }
    } finally {
      if (prevTurns === undefined) delete process.env.SA_ROUTER_MAX_SESSION_TURNS
      else process.env.SA_ROUTER_MAX_SESSION_TURNS = prevTurns
      if (prevCached === undefined) delete process.env.SA_ROUTER_MAX_SESSION_CACHED_TOKENS
      else process.env.SA_ROUTER_MAX_SESSION_CACHED_TOKENS = prevCached
    }
  })
})

test('F7-02: AGY parseTokenUsage 在 total=input+cached+output 且含 thoughtTokens 时正确归入 inputTokens', () => {
  const usage = parseTokenUsage({
    inputTokens: 2000,
    cachedReadTokens: 8000,
    outputTokens: 500,
    thoughtTokens: 150,
    totalTokens: 10500,
  }, 'agy-cli')
  assert.ok(usage)
  assert.equal(usage.inputTokens, 10000)
  assert.equal(usage.cachedInputTokens, 8000)
  assert.equal(usage.outputTokens, 500)
  assert.equal(usage.reasoningOutputTokens, 150)
  assert.equal(usage.totalTokens, 10500)
})

test('F7-04: allowSubagents 默认禁止且显式授权放行，父停止同步回收脱组带标记子进程', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const home = join(dir, 'home')
    const brain = join(dir, 'brain')
    const permLog = join(dir, 'perms.jsonl')
    const tokFile = join(home, 'tok')
    mkdirSync(repo, { recursive: true })
    mkdirSync(home, { recursive: true })
    mkdirSync(brain, { recursive: true })
    writeFileSync(tokFile, 'tok-sub')
    writeFileSync(permLog, '')

    const fakeAgy = join(dir, 'fake-agy-sub.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const permLog = ${JSON.stringify(permLog)}
let nextId = 100
const waiters = new Map()
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (!m.method && waiters.has(m.id)) {
    waiters.get(m.id)(m.result)
    waiters.delete(m.id)
    return
  }
  if (m.method === 'initialize') write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  else if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's-sub-' + process.pid, models: { availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }] } } })
  } else if (m.method === 'session/set_model') {
    write({ jsonrpc: '2.0', id: m.id, result: { modelId: m.params.modelId } })
  } else if (m.method === 'session/prompt') {
    const id = nextId++
    waiters.set(id, res => {
      fs.appendFileSync(permLog, JSON.stringify(res) + '\\n')
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    })
    write({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        toolCall: { kind: 'other', title: 'invoke_subagent', name: 'invoke_subagent' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      },
    })
  }
})
`, { mode: 0o755 })

    const baseCtx = {
      ticketId: 'T-SUB',
      assignmentId: 'asg-sub-default',
      generation: 1,
      launchAttemptId: 'l-1',
      role: 'worker' as const,
      accessMode: 'live_read' as const,
      repoCommonDir: repo,
      workspaceDir: repo,
      instructions: 'check',
      workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
      workerTokenPath: tokFile,
    }
    assert.ok(buildAgyCliWorkerPrompt(baseCtx).includes('禁止调用 invoke_subagent'))
    assert.ok(buildAgyCliWorkerPrompt({ ...baseCtx, allowSubagents: true }).includes('已按用户要求显式授权子代理'))

    const subDomain = new Domain({ dbPath: join(dir, 'sub-meta.sqlite'), settings: makeSettings('gemini-helium-low') })
    try {
      const [subTicket] = subDomain.submit({
        opId: 'f7-sub-persist',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'w-sub' },
        message: 'sub persist',
        tasks: [{ title: 'sub', instructions: 'go', mode: 'live_read', role: 'worker', allowSubagents: true }],
      })
      const [subNo] = subDomain.submit({
        opId: 'f7-sub-default',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'w-sub' },
        message: 'sub default',
        tasks: [{ title: 'sub-no', instructions: 'go', mode: 'live_read', role: 'worker' }],
      })
      const prepared = subDomain.beginLaunch(subTicket!.id)
      const preparedNo = subDomain.beginLaunch(subNo!.id)
      assert.equal(prepared?.ctx.allowSubagents, true)
      assert.equal(preparedNo?.ctx.allowSubagents, undefined)
    } finally {
      subDomain.close()
    }

    const adapter = new AgyCliAdapter({ paths: resolvePaths({ homeDir: home }), agyBin: fakeAgy, baseArgs: [], transcriptBrainDir: brain })
    try {
      await adapter.startAssignment(baseCtx, { model: 'gemini-helium-low' })
      for (let i = 0; i < 40 && readFileSync(permLog, 'utf8').trim().split('\n').filter(Boolean).length < 1; i++) {
        await new Promise(r => setTimeout(r, 25))
      }
      const firstDecision = JSON.parse(readFileSync(permLog, 'utf8').trim().split('\n')[0]!)
      assert.equal(firstDecision.outcome.optionId, 'reject_once')

      const allowedHandle = await adapter.startAssignment({
        ...baseCtx,
        assignmentId: 'asg-sub-allowed',
        launchAttemptId: 'l-2',
        allowSubagents: true,
      }, { model: 'gemini-helium-low' })
      for (let i = 0; i < 40 && readFileSync(permLog, 'utf8').trim().split('\n').filter(Boolean).length < 2; i++) {
        await new Promise(r => setTimeout(r, 25))
      }
      const secondDecision = JSON.parse(readFileSync(permLog, 'utf8').trim().split('\n')[1]!)
      assert.equal(secondDecision.outcome.optionId, 'allow_once')

      const detachedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, SA_ASSIGNMENT_ID: allowedHandle.assignmentId },
      })
      detachedChild.unref()
      assert.ok(detachedChild.pid)
      await new Promise(r => setTimeout(r, 150))

      const busyQ = await adapter.confirmQuiescence(allowedHandle)
      assert.equal(busyQ.quiescent, false)

      await adapter.requestStop(allowedHandle, 'user_cancel')
      const cleanQ = await adapter.confirmQuiescence(allowedHandle)
      assert.equal(cleanQ.quiescent, true)
      assert.throws(() => process.kill(detachedChild.pid!, 0))
    } finally {
      adapter.close()
    }
  })
})

test('F7-05: 默认 softTimeoutMs 为 13.5s（预留 >=10s Hook 裕量）且 Codex Router 提示词包含直达工具前缀', async () => {
  await withTempDir(async dir => {
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home') }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeSettings('gemini-helium-low'),
    })
    await coord.start()
    try {
      assert.equal(coord.residentRouter.getSoftTimeoutMs(), 13_500)
    } finally {
      await coord.stop()
    }

    const codexPrompt = buildResidentRouterPrompt({
      envelope: { kind: 'window', surface: 'codex-cli', clientSessionId: 'cx-1', workspace: dir, workspaces: [dir] },
      items: [{ triggerId: 't-1', text: 'hi' }],
      snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
      routerHost: 'codex-cli',
    })
    assert.ok(codexPrompt.includes('mcp__super_agent_router__sa_submit'))
    assert.ok(codexPrompt.includes('allowSubagents: true'))
  })
})

test('P0-2-subagent-accounting: 归集真实父子转录用量 70,107 并隔离无关会话与分项展示', async () => {
  await withTempDir(async dir => {
    const brain = join(dir, 'brain')
    const parentId = '8fa3ed57-5b34-4d04-89a8-c86baa5f9e12'
    const childId = '9843e1f7-f18e-4b43-b6de-4426e94dfa52'
    const otherTicketId = '11111111-1111-4111-8111-111111111111'
    const routerId = '22222222-2222-4222-8222-222222222222'
    const writeLines = (sid: string, rows: unknown[]) => {
      const logDir = join(brain, sid, '.system_generated', 'logs')
      mkdirSync(logDir, { recursive: true })
      writeFileSync(join(logDir, 'transcript.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
    }
    writeLines(parentId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-22T02:49:54Z', content: 'start' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: '2026-12-22T02:49:54Z', input_tokens: 13220, cache_read_tokens: 0, output_tokens: 422 },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-22T02:49:59Z', content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}` },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: '2026-12-22T02:50:00Z', input_tokens: 2948, cache_read_tokens: 11163, output_tokens: 191 },
      { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: '2026-12-22T02:50:09Z', input_tokens: 2365, cache_read_tokens: 12235, output_tokens: 184 },
      { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: '2026-12-22T02:50:14Z', input_tokens: 2589, cache_read_tokens: 12235, output_tokens: 544 },
      { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: '2026-12-22T02:50:14Z', input_tokens: 2589, cache_read_tokens: 12235, output_tokens: 544 },
    ])
    writeLines(childId, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-22T02:50:00Z', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-22T02:50:00Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=inspect` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: '2026-12-22T02:50:00Z', input_tokens: 5584, cache_read_tokens: 0, output_tokens: 200 },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: '2026-12-22T02:50:04Z', input_tokens: 2499, cache_read_tokens: 3334, output_tokens: 394 },
    ])
    writeLines(otherTicketId, [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: '2026-12-22T02:50:00Z', input_tokens: 9999, cache_read_tokens: 0, output_tokens: 1 },
    ])
    writeLines(routerId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-22T02:50:00Z', content: `Created the following subagent:\n{\n  "conversationId": "${otherTicketId}"\n}` },
      { step_index: 1, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-22T02:50:01Z', content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}` },
    ])

    const tree = readAgySessionTreeUsage({ brainDir: brain, conversationId: parentId, source: 'agy-cli' })
    assert.ok(tree)
    assert.equal(tree.totalTokens, 70107)
    assert.equal(tree.inputTokens, 68172)
    assert.equal(tree.cachedInputTokens, 38967)
    assert.equal(tree.outputTokens, 1935)
    assert.equal(tree.workerTokenUsage?.totalTokens, 58096)
    assert.equal(tree.subagentTokenUsage?.totalTokens, 12011)
    assert.deepEqual(tree.subagentSessionIds, [childId])

    const treeAgain = readAgySessionTreeUsage({ brainDir: brain, conversationId: parentId, source: 'agy-cli' })
    assert.equal(treeAgain?.totalTokens, 70107)

    const routerTree = readAgySessionTreeUsage({ brainDir: brain, conversationId: routerId, source: 'agy-cli' })
    assert.equal(routerTree, null)

    const otherTree = readAgySessionTreeUsage({ brainDir: brain, conversationId: otherTicketId, source: 'agy-cli' })
    assert.equal(otherTree?.totalTokens, 10000)

    const agg = aggregateTokenUsage([tree, otherTree])
    assert.ok(agg)
    assert.equal(agg.totalTokens, 80107)
    assert.equal(agg.workerTokenUsage?.totalTokens, 68096)
    assert.equal(agg.subagentTokenUsage?.totalTokens, 12011)
    assert.deepEqual(agg.subagentSessionIds, [childId])

    const line = formatModelEvidenceLine({
      requestedModel: 'gemini-helium-low',
      confirmedModel: 'gemini-helium-low',
      runtimeModelConfirmed: true,
      tokenUsage: tree,
    })
    assert.ok(line.includes('Token=70107'))
    assert.ok(line.includes('[Worker=58096, Subagent=12011]'))
    assert.ok(formatTokenUsage(tree).includes('[Worker 58096 + Subagent 12011]'))
    assert.ok(renderPanelHtml().includes('Subagent '))
  })
})

test('P0-1: reconcileStartup 恢复已静默退出的 running 工单并保护 paused 与活跃工单', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const repoWrite = join(dir, 'repo-write')
    const home = join(dir, 'home')
    mkdirSync(repo, { recursive: true })
    mkdirSync(repoWrite, { recursive: true })
    mkdirSync(home, { recursive: true })
    const paths = resolvePaths({ homeDir: home })
    const settings = makeSettings('gemini-helium-low')
    const d1 = new Domain({ dbPath: paths.dbPath, settings })
    const [tReadRequeue, tReadMissed, tAlive, tPaused] = d1.submit({
      opId: 'p01-sub',
      workspace: repo,
      channel: { surface: 'agy-cli', clientSessionId: 'w-p01' },
      message: 'restart recovery',
      tasks: [
        { title: 'read-requeue', instructions: 'read 1', mode: 'live_read', role: 'worker' },
        { title: 'read-missed', instructions: 'read 2', mode: 'live_read', role: 'worker' },
        { title: 'read-alive', instructions: 'read 3', mode: 'live_read', role: 'worker' },
        { title: 'read-paused', instructions: 'read 4', mode: 'live_read', role: 'worker' },
      ],
    })
    const [tWriteDead] = d1.submit({
      opId: 'p01-sub-w',
      workspace: repoWrite,
      channel: { surface: 'agy-cli', clientSessionId: 'w-p01' },
      message: 'write recovery',
      tasks: [
        { title: 'write-dead', instructions: 'write 1', mode: 'write', role: 'worker' },
      ],
    })
    const makeMock = (aliveSet: Set<string>, missedMap: Map<string, string>): HostWorkerAdapter => ({
      adapter: 'agy-cli',
      capabilities: {
        canSteerInFlight: false,
        canDeliverWhenIdle: true,
        canStopHard: true,
        canResume: true,
        canCollectMissedResult: true,
        supportsAttentionBridge: false,
        isolation: 'process_group',
      },
      async startAssignment(ctx) {
        return {
          adapter: 'agy-cli',
          assignmentId: ctx.assignmentId,
          generation: ctx.generation,
          hostSessionId: `hs-${ctx.ticketId}`,
          hostTurnId: `ht-${ctx.ticketId}`,
          pgid: 12345,
        }
      },
      async deliverInput(_h, batch) {
        return { attemptId: batch[0]?.attemptId ?? 'a', accepted: true, hostTurnId: 't' }
      },
      async requestStop() {},
      async probeQuiescenceOnce(h: WorkerHandle) {
        const alive = aliveSet.has(h.hostSessionId)
        return { quiescent: !alive, unknown: false, reason: alive ? 'still running' : 'exited' }
      },
      async confirmQuiescence(h: WorkerHandle) {
        const alive = aliveSet.has(h.hostSessionId)
        return { quiescent: !alive, unknown: false, reason: alive ? 'still running' : 'exited' }
      },
      collectMissedResult(h, ctx) {
        const summary = missedMap.get(ctx.ticketId)
        if (!summary) return null
        return {
          assignmentId: h.assignmentId,
          generation: h.generation,
          requirementsVersion: 1,
          threadId: h.hostSessionId,
          turnId: h.hostTurnId ?? null,
          summary,
          accepted: true,
          evidence: [{ kind: 'manual', ref: 'missed-ok', note: summary }],
        }
      },
    })
    const initAlive = new Set([`hs-${tReadRequeue.id}`, `hs-${tReadMissed.id}`, `hs-${tWriteDead.id}`, `hs-${tAlive.id}`, `hs-${tPaused.id}`])
    const launchAdapter = makeMock(initAlive, new Map())
    await d1.dispatchLaunches({ 'agy-cli': launchAdapter })
    d1.control({ opId: 'p01-pause', id: tPaused.id, action: 'pause' })
    await d1.dispatchStops({ 'agy-cli': makeMock(new Set([`hs-${tReadRequeue.id}`, `hs-${tReadMissed.id}`, `hs-${tWriteDead.id}`, `hs-${tAlive.id}`]), new Map()) })
    assert.equal(d1.get(tPaused.id)?.status, 'paused')
    d1.close()

    const d2 = new Domain({ dbPath: paths.dbPath, settings })
    try {
      const recoveryAlive = new Set([`hs-${tAlive.id}`])
      const missedMap = new Map([[tReadMissed.id, '已完成漏报核验']])
      const recAdapter = makeMock(recoveryAlive, missedMap)
      const reconciled = await d2.reconcileStartup({ 'agy-cli': recAdapter })
      assert.ok(reconciled.includes(tReadRequeue.id))
      assert.ok(reconciled.includes(tReadMissed.id))
      assert.ok(reconciled.includes(tWriteDead.id))
      assert.equal(d2.get(tReadRequeue.id)?.status, 'queued')
      assert.equal(d2.get(tReadRequeue.id)?.assignmentId, null)
      assert.equal(d2.get(tReadMissed.id)?.status, 'completed')
      assert.equal(d2.get(tWriteDead.id)?.status, 'needs_reconcile')
      assert.equal(d2.get(tAlive.id)?.status, 'running')
      assert.equal(d2.get(tPaused.id)?.status, 'paused')
      await d2.dispatchLaunches({ 'agy-cli': makeMock(new Set([`hs-${tAlive.id}`, `hs-${tReadRequeue.id}`]), new Map()) })
      assert.equal(d2.get(tReadRequeue.id)?.status, 'running')
      assert.equal(d2.get(tReadRequeue.id)?.generation, 2)
    } finally {
      d2.close()
    }
  })
})

test('P0-2: 三级模型证明区分配置与实际推理且 minTimestamp 过滤旧步', async () => {
  await withTempDir(async dir => {
    const brain = join(dir, 'brain')
    const codexHome = join(dir, 'codex')
    const sid = 'sess-tier'
    const tid = 'thread-tier'
    const agyLogDir = join(brain, sid, '.system_generated', 'logs')
    const codexSessDir = join(codexHome, 'sessions', '2026', '12', '22')
    mkdirSync(agyLogDir, { recursive: true })
    mkdirSync(codexSessDir, { recursive: true })
    const oldAt = '2026-12-22T01:00:00.000Z'
    const newAt = '2026-12-22T02:00:00.000Z'
    const startAt = '2026-12-22T01:59:59.000Z'
    writeFileSync(
      join(agyLogDir, 'transcript.jsonl'),
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-neon-medium', created_at: oldAt })}\n`,
    )
    writeFileSync(
      join(codexSessDir, `rollout-2026-12-22-${tid}.jsonl`),
      `${JSON.stringify({ type: 'turn_context', timestamp: oldAt, payload: { model: 'gpt-6.3-astra', effort: 'high' } })}\n`,
    )
    const agyFiltered = readAgyTranscriptModelEvidence({ brainDir: brain, conversationId: sid, minTimestamp: startAt })
    assert.equal(agyFiltered?.plannerStepCount, 0)
    const codexFiltered = readCodexRolloutModelEvidence({ threadId: tid, codexHomeDir: codexHome, minTimestamp: startAt })
    assert.equal(codexFiltered?.turnContextCount, 0)

    const agyAdapter = new AgyCliAdapter({ paths: resolvePaths({ homeDir: join(dir, 'h-agy') }), agyBin: 'agy', baseArgs: [], transcriptBrainDir: brain })
    const codexAdapter = new CodexAppServerAdapter({ superAgentHome: join(dir, 'h-cx'), codexBin: 'codex', codexHome, autoSpawn: false })
    try {
      const agyCfgOnly = agyAdapter.verifyRuntimeModelEvidence({
        adapter: 'agy-cli',
        assignmentId: 'a1',
        generation: 2,
        hostSessionId: sid,
        requestedModel: 'gemini-helium-low',
        confirmedModel: 'gemini-helium-low',
        modelConfirmed: true,
        modelEvidenceSource: 'acp_config_options',
        startedAt: startAt,
      })
      assert.equal(agyCfgOnly.ok, false)
      assert.equal(agyCfgOnly.unconfirmed, true)
      assert.equal(agyCfgOnly.runtimeVerified, false)
      assert.match(agyCfgOnly.reason ?? '', /model_unconfirmed/)

      const codexCfgOnly = codexAdapter.verifyRuntimeModelEvidence({
        adapter: 'codex-app-server',
        assignmentId: 'c1',
        generation: 2,
        hostSessionId: tid,
        requestedModel: 'gpt-6.2-sol',
        requestedReasoningEffort: 'low',
        confirmedModel: 'gpt-6.2-sol',
        confirmedReasoningEffort: 'low',
        modelConfirmed: true,
        reasoningConfirmed: true,
        modelEvidenceSource: 'codex_thread_start',
        startedAt: startAt,
      })
      assert.equal(codexCfgOnly.ok, false)
      assert.equal(codexCfgOnly.unconfirmed, true)
      assert.equal(codexCfgOnly.runtimeVerified, false)
      assert.match(codexCfgOnly.reason ?? '', /model_unconfirmed/)

      const repoUnconf = join(dir, 'repo-unconf')
      mkdirSync(repoUnconf, { recursive: true })
      const unconfDomain = new Domain({ dbPath: join(dir, 'unconf.sqlite'), settings: makeSettings('gemini-helium-low') })
      try {
        const [tUnconf] = unconfDomain.submit({
          opId: 'p02-unconf-sub',
          workspace: repoUnconf,
          channel: { surface: 'agy-cli', clientSessionId: 'u-unconf' },
          message: 'config only must block',
          tasks: [{ title: 'unconf', instructions: 'go', mode: 'live_read', role: 'worker', model: 'gemini-helium-low', modelLocked: true }],
        })
        const mockCfgOnlyAdapter: HostWorkerAdapter = {
          adapter: 'agy-cli',
          async startAssignment(ctx) {
            return {
              adapter: 'agy-cli',
              assignmentId: ctx.assignmentId,
              generation: ctx.generation,
              hostSessionId: sid,
              hostTurnId: 't-unconf',
              pgid: 1,
              requestedModel: 'gemini-helium-low',
              confirmedModel: 'gemini-helium-low',
              modelConfirmed: true,
              modelEvidenceSource: 'acp_config_options',
            }
          },
          async deliverInput(_h, b) { return { attemptId: b[0]?.attemptId ?? 'a', accepted: true, hostTurnId: 't' } },
          async requestStop() {},
          async confirmQuiescence() { return { quiescent: true, unknown: false, reason: 'done' } },
          verifyRuntimeModelEvidence: h => agyAdapter.verifyRuntimeModelEvidence({ ...h, startedAt: startAt }),
        }
        await unconfDomain.dispatchLaunches({ 'agy-cli': mockCfgOnlyAdapter })
        const launched = unconfDomain.get(tUnconf!.id)!
        const blocked = await unconfDomain.verifyAndComplete(tUnconf!.id, {
          assignmentId: launched.assignmentId!,
          generation: launched.generation,
          requirementsVersion: launched.requirementsVersion,
          summary: 'done without runtime proof',
          accepted: true,
        }, { 'agy-cli': mockCfgOnlyAdapter })
        assert.equal(blocked.status, 'completed')
        assert.equal(blocked.generation, 1)
        assert.equal(blocked.runtimeModelConfirmed, false)
        assert.equal(blocked.modelUnconfirmed, true)
        assert.equal(blocked.modelProof, 'unconfirmed')
        const outboxItems = unconfDomain.store.listOutbox()
        assert.ok(outboxItems.some(item => item.text.includes('[模型未证实]') && item.text.includes('done without runtime proof')))
      } finally {
        unconfDomain.close()
      }

      writeFileSync(
        join(agyLogDir, 'transcript.jsonl'),
        `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-neon-medium', created_at: oldAt })}\n${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: newAt })}\n`,
      )
      writeFileSync(
        join(codexSessDir, `rollout-2026-12-22-${tid}.jsonl`),
        `${JSON.stringify({ type: 'turn_context', timestamp: oldAt, payload: { model: 'gpt-6.3-astra', effort: 'high' } })}\n${JSON.stringify({ type: 'turn_context', timestamp: newAt, payload: { model: 'gpt-6.2-sol', effort: 'low' } })}\n`,
      )
      const agyVerified = agyAdapter.verifyRuntimeModelEvidence({
        adapter: 'agy-cli',
        assignmentId: 'a1',
        generation: 2,
        hostSessionId: sid,
        requestedModel: 'gemini-helium-low',
        modelConfirmed: true,
        startedAt: startAt,
      })
      assert.equal(agyVerified.ok, true)
      assert.equal(agyVerified.runtimeVerified, true)

      const codexVerified = codexAdapter.verifyRuntimeModelEvidence({
        adapter: 'codex-app-server',
        assignmentId: 'c1',
        generation: 2,
        hostSessionId: tid,
        requestedModel: 'gpt-6.2-sol',
        requestedReasoningEffort: 'low',
        modelConfirmed: true,
        reasoningConfirmed: true,
        startedAt: startAt,
      })
      assert.equal(codexVerified.ok, true)
      assert.equal(codexVerified.runtimeVerified, true)

      const repoLock = join(dir, 'repo-lock')
      mkdirSync(repoLock, { recursive: true })
      const lockDomain = new Domain({ dbPath: join(dir, 'lock.sqlite'), settings: makeSettings('gemini-helium-low') })
      try {
        const [tDisplayOk] = lockDomain.submit({
          opId: 'p02-lock-display-ok',
          workspace: repoLock,
          channel: { surface: 'agy-cli', clientSessionId: 'u-lock-ok' },
          message: 'display name matches locked model',
          tasks: [{ title: 'lock-ok', instructions: 'go', mode: 'live_read', role: 'worker', model: 'gemini-helium-low', modelLocked: true }],
        })
        const displayOkAdapter: HostWorkerAdapter = {
          adapter: 'agy-cli',
          async startAssignment(ctx) {
            return {
              adapter: 'agy-cli',
              assignmentId: ctx.assignmentId,
              generation: ctx.generation,
              hostSessionId: sid,
              hostTurnId: 't-lock-ok',
              pgid: 1,
              requestedModel: 'gemini-helium-low',
              hostModelName: 'Gemini Helium (Low)',
              confirmedModel: 'Gemini Helium (Low)',
              modelConfirmed: true,
              modelEvidenceSource: 'acp_config_options',
            }
          },
          async deliverInput(_h, b) { return { attemptId: b[0]?.attemptId ?? 'a', accepted: true, hostTurnId: 't' } },
          async requestStop() {},
          async confirmQuiescence() { return { quiescent: true, unknown: false, reason: 'done' } },
          verifyRuntimeModelEvidence: h => agyAdapter.verifyRuntimeModelEvidence({ ...h, startedAt: startAt }),
        }
        await lockDomain.dispatchLaunches({ 'agy-cli': displayOkAdapter })
        const okLaunched = lockDomain.get(tDisplayOk!.id)!
        const okDone = await lockDomain.verifyAndComplete(tDisplayOk!.id, {
          assignmentId: okLaunched.assignmentId!,
          generation: okLaunched.generation,
          requirementsVersion: okLaunched.requirementsVersion,
          summary: 'done with display name config',
          accepted: true,
        }, { 'agy-cli': displayOkAdapter })
        assert.equal(okDone.status, 'completed')
        assert.equal(okDone.runtimeModelConfirmed, true)
        assert.equal(okDone.modelMismatch, false)

        const badSid = 'sess-lock-bad'
        const badLogDir = join(brain, badSid, '.system_generated', 'logs')
        mkdirSync(badLogDir, { recursive: true })
        writeFileSync(
          join(badLogDir, 'transcript.jsonl'),
          `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-neon-medium', created_at: newAt })}\n`,
        )
        const [tDisplayBad] = lockDomain.submit({
          opId: 'p02-lock-display-bad',
          workspace: repoLock,
          channel: { surface: 'agy-cli', clientSessionId: 'u-lock-bad' },
          message: 'different model must stay blocked',
          tasks: [{ title: 'lock-bad', instructions: 'go', mode: 'live_read', role: 'worker', model: 'gemini-helium-low', modelLocked: true }],
        })
        const displayBadAdapter: HostWorkerAdapter = {
          ...displayOkAdapter,
          async startAssignment(ctx) {
            return {
              adapter: 'agy-cli',
              assignmentId: ctx.assignmentId,
              generation: ctx.generation,
              hostSessionId: badSid,
              hostTurnId: 't-lock-bad',
              pgid: 1,
              requestedModel: 'gemini-helium-low',
              hostModelName: 'Gemini Neon (Medium)',
              confirmedModel: 'Gemini Neon (Medium)',
              modelConfirmed: true,
              modelEvidenceSource: 'acp_config_options',
            }
          },
        }
        await lockDomain.dispatchLaunches({ 'agy-cli': displayBadAdapter })
        const badLaunched = lockDomain.get(tDisplayBad!.id)!
        const badDone = await lockDomain.verifyAndComplete(tDisplayBad!.id, {
          assignmentId: badLaunched.assignmentId!,
          generation: badLaunched.generation,
          requirementsVersion: badLaunched.requirementsVersion,
          summary: 'wrong model must fail',
          accepted: true,
        }, { 'agy-cli': displayBadAdapter })
        assert.equal(badDone.status, 'failed')
      } finally {
        lockDomain.close()
      }
    } finally {
      agyAdapter.close()
      codexAdapter.close()
    }

    assert.ok(formatModelEvidenceLine({ requestedModel: 'm', confirmedModel: 'm', runtimeModelConfirmed: true }).includes('实际推理已验证'))
    assert.ok(formatModelEvidenceLine({ requestedModel: 'm', confirmedModel: 'm', modelConfirmed: true, runtimeModelConfirmed: false }).includes('配置已确认(缺推理记录)'))
    assert.ok(formatModelEvidenceLine({ requestedModel: 'm', confirmedModel: 'x', modelMismatch: true }).includes('不匹配'))
    assert.ok(formatModelEvidenceLine({ requestedModel: 'm', modelUnconfirmed: true }).includes('未确认'))

    const html = renderPanelHtml()
    assert.ok(html.includes('model-evidence'))
    assert.ok(html.includes('实际推理已验证'))
    assert.ok(html.includes('配置已确认(缺推理记录)'))
  })
})

test('P1-5: auto-route-hook 分块扫描 >100KB transcript 不截断早期 USER_INPUT', async () => {
  await withTempDir(async dir => {
    const home = join(dir, 'home')
    const repo = join(dir, 'repo')
    mkdirSync(home, { recursive: true })
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(home, 'auto-route-policy.json'), JSON.stringify({ version: 1, defaultMode: 'auto-route', surfaces: {} }))
    writeFileSync(join(home, 'auth.token'), 'tok-hook-big')
    const capturedIds: string[] = []
    const srv = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json')
        if (req.url === '/router/turn') {
          const parsed = JSON.parse(body || '{}') as { triggerId?: string }
          if (parsed.triggerId) capturedIds.push(parsed.triggerId)
          res.end(JSON.stringify({ reply: 'ok', status: 'replied' }))
          return
        }
        res.end('{}')
      })
    })
    await new Promise<void>(resolveListen => srv.listen(0, '127.0.0.1', resolveListen))
    const port = (srv.address() as { port: number }).port
    const sockDir = join(dir, 'sock')
    mkdirSync(sockDir, { recursive: true })
    writeFileSync(join(sockDir, 'events.sock'), '')
    writeFileSync(join(home, 'daemon.json'), JSON.stringify({ pid: process.pid, port, socketDir: sockDir, startedAt: new Date().toISOString() }))
    const hookBin = resolve(process.cwd(), 'bin/auto-route-hook.mjs')
    const trA = join(dir, 'tr-a.jsonl')
    const trB = join(dir, 'tr-b.jsonl')
    const pad = `${JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'x'.repeat(20_000) })}\n`
    const userRow = `${JSON.stringify({ type: 'USER_INPUT', content: 'same-msg' })}\n`
    writeFileSync(trA, `${userRow}${pad.repeat(5)}${userRow}`)
    writeFileSync(trB, `${userRow}${userRow}${pad.repeat(5)}${userRow}`)
    try {
      for (const transcriptPath of [trA, trB]) {
        await runHookStdin(
          [hookBin, '--host', 'agy', '--surface', 'agy-app', '--event', 'PreInvocation', '--home', home],
          {
            conversationId: 'conv-big',
            invocationNum: 0,
            lastUserInput: 'same-msg',
            workspacePaths: [repo],
            transcriptPath,
          },
        )
      }
      assert.equal(capturedIds.length, 2)
      assert.notEqual(capturedIds[0], capturedIds[1])
    } finally {
      srv.close()
    }
  })
})

test('P0-1-fast-path-intent: 疑问句与引用句不误触发控制或审批，明确祈使句仍直通', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const home = join(dir, 'home')
    mkdirSync(repo, { recursive: true })
    mkdirSync(home, { recursive: true })
    const fakeAgy = join(dir, 'fake-agy-fp.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import readline from 'node:readline'
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  else if (m.method === 'session/new') write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'fp-' + process.pid, models: { availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }] } } })
  else if (m.method === 'session/set_model') write({ jsonrpc: '2.0', id: m.id, result: { modelId: m.params.modelId } })
  else if (m.method === 'session/prompt') {
    write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: '已交给 Router 澄清' } } } })
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`, { mode: 0o755 })

    const mem = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: home }),
      port: 0,
      adapters: { memory: mem },
      settings: makeSettings('gemini-helium-low'),
      residentRouterAgyBin: fakeAgy,
    })
    await coord.start()
    try {
      const [t] = coord.domain.submit({
        opId: 'fp-intent-1',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'w-fp' },
        message: 'intent check',
        tasks: [{ title: 't', instructions: 'go', mode: 'live_read', role: 'worker' }],
      })
      await coord.domain.dispatchLaunches({ memory: mem })
      assert.equal(coord.domain.get(t!.id)?.status, 'running')

      for (const ambiguous of ['取消？', '暂停?', '恢复？', '「取消」', '能取消吗？', `取消 ${t!.id}？`]) {
        const res = await coord.residentRouter.handleTurn({
          surface: 'agy-cli',
          clientSessionId: 'w-fp',
          workspace: repo,
          text: ambiguous,
        })
        assert.notEqual(res.route, 'fast_path', `不应走 Fast Path: ${ambiguous}`)
        assert.equal(coord.domain.get(t!.id)?.status, 'running', `状态不得变更: ${ambiguous}`)
      }

      const pauseRes = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'w-fp',
        workspace: repo,
        text: '暂停。',
      })
      assert.equal(pauseRes.route, 'fast_path')
      await coord.domain.dispatchStops({ memory: mem })
      assert.equal(coord.domain.get(t!.id)?.status, 'paused')

      const resumeBad = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'w-fp',
        workspace: repo,
        text: '恢复？',
      })
      assert.notEqual(resumeBad.route, 'fast_path')
      assert.equal(coord.domain.get(t!.id)?.status, 'paused')

      const resumeOk = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'w-fp',
        workspace: repo,
        text: '恢复！',
      })
      assert.equal(resumeOk.route, 'fast_path')
      await coord.domain.dispatchLaunches({ memory: mem })
      assert.equal(coord.domain.get(t!.id)?.status, 'running')

      const att = coord.domain.raiseAttention({
        id: t!.id,
        assignmentId: coord.domain.get(t!.id)!.assignmentId!,
        generation: coord.domain.get(t!.id)!.generation,
        kind: 'approval',
        prompt: '是否批准提交？',
        options: ['批准', '拒绝'],
        dirtyWorktree: false,
      })
      const attBad = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'w-fp',
        workspace: repo,
        text: '批准？',
      })
      assert.notEqual(attBad.route, 'fast_path')
      assert.equal(coord.domain.store.getAttention(att.id)?.status, 'pending')

      const attQuote = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'w-fp',
        workspace: repo,
        text: '「批准」',
      })
      assert.notEqual(attQuote.route, 'fast_path')
      assert.equal(coord.domain.store.getAttention(att.id)?.status, 'pending')

      const attOk = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'w-fp',
        workspace: repo,
        text: '批准。',
      })
      assert.equal(attOk.route, 'fast_path')
      assert.equal(coord.domain.store.getAttention(att.id)?.status, 'resolved')

      const cancelOk = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'w-fp',
        workspace: repo,
        text: '取消。',
      })
      assert.equal(cancelOk.route, 'fast_path')
      await coord.domain.dispatchStops({ memory: mem })
      assert.equal(coord.domain.get(t!.id)?.status, 'cancelled')
    } finally {
      await coord.stop()
    }
  })
})

test('P0-2-router-per-turn-proof: 常驻 Router 逐回合独立校验运行时证明不沿用上轮确认', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const home = join(dir, 'home')
    const brain = join(home, 'agy-gemini', 'antigravity-cli', 'brain')
    const sid = 'rot-proof-sess'
    const logDir = join(brain, sid, '.system_generated', 'logs')
    mkdirSync(repo, { recursive: true })
    mkdirSync(logDir, { recursive: true })
    const fixedAtFile = join(dir, 'agy-fixed-at.txt')
    const fakeAgy = join(dir, 'fake-agy-turnproof.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const trPath = ${JSON.stringify(join(logDir, 'transcript.jsonl'))}
const fixedAtFile = ${JSON.stringify(fixedAtFile)}
let fixedAt = ''
let turn = 0
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  else if (m.method === 'session/new') write({ jsonrpc: '2.0', id: m.id, result: { sessionId: ${JSON.stringify(sid)}, models: { availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }] } } })
  else if (m.method === 'session/set_model') write({ jsonrpc: '2.0', id: m.id, result: { modelId: m.params.modelId } })
  else if (m.method === 'session/prompt') {
    turn += 1
    fs.mkdirSync(path.dirname(trPath), { recursive: true })
    if (turn === 1) {
      fixedAt = new Date().toISOString().slice(0, 19) + 'Z'
      fs.writeFileSync(fixedAtFile, fixedAt)
      fs.appendFileSync(trPath, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: fixedAt, input_tokens: 100, output_tokens: 10 }) + '\\n')
    } else if (turn === 2) {
      fs.appendFileSync(trPath, JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: 'turn-2-no-planner' }) + '\\n')
    } else if (turn === 3) {
      fixedAt = new Date().toISOString().slice(0, 19) + 'Z'
      fs.writeFileSync(fixedAtFile, fixedAt)
      fs.appendFileSync(trPath, JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: fixedAt, input_tokens: 120, output_tokens: 12 }) + '\\n')
    }
    write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'turn-' + turn } } } })
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`, { mode: 0o755 })

    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: home }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeSettings('gemini-helium-low'),
      residentRouterAgyBin: fakeAgy,
    })
    await coord.start()
    try {
      const r1 = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'u-tp',
        workspace: repo,
        text: '你好，第一轮问答',
      })
      assert.equal(r1.reply, 'turn-1')
      const s1 = coord.residentRouter.getModelStatus('agy-cli')
      assert.equal(s1?.modelConfirmed, true)
      assert.equal(s1?.runtimeModelConfirmed, true)
      assert.equal(s1?.modelEvidenceSource, 'agy_transcript')
      assert.ok(s1?.modelEvidenceAt)

      const r2 = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'u-tp',
        workspace: repo,
        text: '你好，第二轮问答',
      })
      assert.equal(r2.reply, 'turn-2')
      const s2 = coord.residentRouter.getModelStatus('agy-cli')
      assert.equal(s2?.modelConfirmed, true)
      assert.equal(s2?.runtimeModelConfirmed, false)
      assert.equal(s2?.modelEvidenceAt, null)
      assert.equal(s2?.modelUnconfirmed, true)
      assert.notEqual(s2?.modelEvidenceSource, 'agy_transcript')

      const r3 = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'u-tp',
        workspace: repo,
        text: '你好，第三轮问答',
      })
      assert.equal(r3.reply, 'turn-3')
      const s3 = coord.residentRouter.getModelStatus('agy-cli')
      assert.equal(s3?.modelConfirmed, true)
      assert.equal(s3?.runtimeModelConfirmed, true)
      assert.equal(s3?.modelEvidenceSource, 'agy_transcript')
      assert.equal(s3?.modelEvidenceAt, readFileSync(fixedAtFile, 'utf8').trim())
    } finally {
      await coord.stop()
    }
  })
})

test('P0-2-codex-router-rapid-turn-proof: Codex Router 快速连续回合按字节边界与 turn_id 独立校验', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const home = join(dir, 'home')
    const codexHome = join(dir, 'codex-home')
    const sessionsDir = join(codexHome, 'sessions', '2026', '12', '22')
    const threadId = '019a0000-0000-7000-8000-000000000099'
    const rolloutPath = join(sessionsDir, `rollout-2026-12-22T01-00-00-${threadId}.jsonl`)
    mkdirSync(repo, { recursive: true })
    mkdirSync(home, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })
    const fixedAtFile = join(dir, 'codex-fixed-at.txt')
    const fakeCodex = join(dir, 'fake-codex-turnproof.mjs')
    const wsModulePath = createRequire(import.meta.url).resolve('ws')
    writeFileSync(fakeCodex, `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { WebSocketServer } = require(${JSON.stringify(wsModulePath)})
const listenIdx = process.argv.indexOf('--listen')
const sockUrl = process.argv[listenIdx + 1]
const sockPath = sockUrl.replace(/^unix:\\/\\//, '')
const rolloutPath = ${JSON.stringify(rolloutPath)}
const threadId = ${JSON.stringify(threadId)}
const fixedAtFile = ${JSON.stringify(fixedAtFile)}
let fixedAt = ''
let turn = 0
const server = createServer()
const wss = new WebSocketServer({ server })
wss.on('connection', ws => {
  ws.on('message', raw => {
    const m = JSON.parse(String(raw))
    if (m.method === 'initialize') {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'fake-codex' } }))
    } else if (m.method === 'thread/start') {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { thread: { id: threadId, model: 'gpt-6.2-sol' }, model: 'gpt-6.2-sol', effort: 'low' } }))
    } else if (m.method === 'turn/start') {
      turn += 1
      const turnId = 'turn-' + turn
      fs.mkdirSync(path.dirname(rolloutPath), { recursive: true })
      if (turn === 1 || turn === 3) {
        fixedAt = new Date().toISOString().slice(0, 19) + 'Z'
        fs.writeFileSync(fixedAtFile, fixedAt)
        fs.appendFileSync(rolloutPath, JSON.stringify({
          timestamp: fixedAt,
          type: 'turn_context',
          payload: { turn_id: turnId, model: 'gpt-6.2-sol', effort: 'low' },
        }) + '\\n')
      }
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turn: { id: turnId, model: 'gpt-6.2-sol', effort: 'low' } } }))
      setImmediate(() => {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'codex-' + turnId } }))
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } }))
      })
    }
  })
})
server.listen(sockPath)
process.on('SIGTERM', () => { wss.close(); server.close(); process.exit(0) })
`, { mode: 0o755 })

    const prevCodexHome = process.env.CODEX_HOME
    process.env.CODEX_HOME = codexHome
    const settings: HostRoutingSettings = {
      ...makeSettings('gemini-helium-low'),
      routerHost: 'codex-cli',
    }
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: home }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings,
      residentRouterCodexBin: fakeCodex,
    })
    await coord.start()
    try {
      const r1 = await coord.residentRouter.handleTurn({
        surface: 'codex-cli',
        clientSessionId: 'u-ctp',
        workspace: repo,
        text: '你好，Codex 第一轮',
      })
      assert.equal(r1.reply, 'codex-turn-1')
      const s1 = coord.residentRouter.getModelStatus('codex-cli')
      assert.equal(s1?.modelConfirmed, true)
      assert.equal(s1?.runtimeModelConfirmed, true)
      assert.equal(s1?.reasoningConfirmed, true)
      assert.equal(s1?.modelEvidenceSource, 'codex_rollout')
      assert.equal(s1?.reasoningEvidenceSource, 'codex_rollout')

      const r2 = await coord.residentRouter.handleTurn({
        surface: 'codex-cli',
        clientSessionId: 'u-ctp',
        workspace: repo,
        text: '你好，Codex 第二轮',
      })
      assert.equal(r2.reply, 'codex-turn-2')
      const s2 = coord.residentRouter.getModelStatus('codex-cli')
      assert.equal(s2?.modelConfirmed, true)
      assert.equal(s2?.runtimeModelConfirmed, false)
      assert.equal(s2?.modelEvidenceAt, null)
      assert.equal(s2?.modelUnconfirmed, true)
      assert.equal(s2?.modelEvidenceSource, 'codex_thread_start')
      assert.notEqual(s2?.reasoningEvidenceSource, 'codex_rollout')

      const r3 = await coord.residentRouter.handleTurn({
        surface: 'codex-cli',
        clientSessionId: 'u-ctp',
        workspace: repo,
        text: '你好，Codex 第三轮',
      })
      assert.equal(r3.reply, 'codex-turn-3')
      const s3 = coord.residentRouter.getModelStatus('codex-cli')
      assert.equal(s3?.modelConfirmed, true)
      assert.equal(s3?.runtimeModelConfirmed, true)
      assert.equal(s3?.reasoningConfirmed, true)
      assert.equal(s3?.modelEvidenceSource, 'codex_rollout')
      assert.equal(s3?.reasoningEvidenceSource, 'codex_rollout')
      assert.equal(s3?.modelEvidenceAt, readFileSync(fixedAtFile, 'utf8').trim())
    } finally {
      await coord.stop()
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = prevCodexHome
    }
  })
})

test('P1-2-model-effort-precedence: 显式自带档位模型覆盖池与父单默认档位，显式冲突仍拒绝', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const settings: HostRoutingSettings = {
      ...DEFAULT_HOST_ROUTING_SETTINGS,
      routerHost: 'agy-cli',
      pools: {
        'agy-app': {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
          roles: {
            router: { model: 'gemini-helium-low', reasoningEffort: 'low' },
            worker: { model: 'gemini-helium-low', reasoningEffort: 'low' },
            watchdog: { model: 'gemini-helium-low', reasoningEffort: 'low' },
          },
        },
        'agy-cli': {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
          roles: {
            router: { model: 'gemini-helium-low', reasoningEffort: 'low' },
            worker: { model: 'gemini-helium-low', reasoningEffort: 'low' },
            watchdog: { model: 'gemini-helium-low', reasoningEffort: 'low' },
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
    const domain = new Domain({ dbPath: join(dir, 'prec.sqlite'), settings })
    try {
      const [tOverride] = domain.submit({
        opId: 'prec-override',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'u-prec' },
        message: 'override model only',
        tasks: [{ title: 'ov', instructions: 'go', mode: 'live_read', role: 'worker', model: 'gemini-4-neon-medium' }],
      })
      const ovLaunch = domain.beginLaunch(tOverride!.id)
      assert.ok(ovLaunch)
      assert.equal(ovLaunch.roleModel.model, 'gemini-4-neon-medium')
      assert.equal(ovLaunch.roleModel.reasoningEffort, undefined)

      assert.throws(() => {
        domain.submit({
          opId: 'prec-conflict',
          workspace: repo,
          channel: { surface: 'agy-cli', clientSessionId: 'u-prec' },
          message: 'explicit conflict',
          tasks: [{ title: 'cf', instructions: 'go', mode: 'live_read', role: 'worker', model: 'gemini-4-neon-medium', reasoningEffort: 'low' }],
        })
      }, /冲突/)

      const [tDefault] = domain.submit({
        opId: 'prec-default',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'u-prec' },
        message: 'pool default',
        tasks: [{ title: 'df', instructions: 'go', mode: 'live_read', role: 'worker' }],
      })
      const dfLaunch = domain.beginLaunch(tDefault!.id)
      assert.ok(dfLaunch)
      assert.equal(dfLaunch.roleModel.model, 'gemini-helium-low')
      assert.equal(dfLaunch.roleModel.reasoningEffort, 'low')

      const [tParent] = domain.submit({
        opId: 'prec-parent',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'u-prec' },
        message: 'parent explicit',
        tasks: [{ title: 'parent', instructions: 'go', mode: 'live_read', role: 'worker', model: 'gemini-helium-low', reasoningEffort: 'low' }],
      })
      const childOverride = domain.spawnChildTicket({
        opId: 'prec-child-ov',
        parentTicketId: tParent!.id,
        title: 'child-ov',
        instructions: 'go child',
        mode: 'live_read',
        role: 'worker',
        model: 'gemini-4-neon-medium',
      })
      const childOvLaunch = domain.beginLaunch(childOverride.id)
      assert.ok(childOvLaunch)
      assert.equal(childOvLaunch.roleModel.model, 'gemini-4-neon-medium')
      assert.equal(childOvLaunch.roleModel.reasoningEffort, undefined)

      assert.throws(() => {
        domain.spawnChildTicket({
          opId: 'prec-child-cf',
          parentTicketId: tParent!.id,
          title: 'child-cf',
          instructions: 'go child',
          mode: 'live_read',
          role: 'worker',
          model: 'gemini-4-neon-medium',
          reasoningEffort: 'low',
        })
      }, /冲突/)

      const childInherit = domain.spawnChildTicket({
        opId: 'prec-child-inh',
        parentTicketId: tParent!.id,
        title: 'child-inh',
        instructions: 'go child',
        mode: 'live_read',
        role: 'worker',
      })
      const childInhLaunch = domain.beginLaunch(childInherit.id)
      assert.ok(childInhLaunch)
      assert.equal(childInhLaunch.roleModel.model, 'gemini-helium-low')
      assert.equal(childInhLaunch.roleModel.reasoningEffort, 'low')

      const [tCodexNoEffort] = domain.submit({
        opId: 'prec-codex-ov',
        workspace: repo,
        channel: { surface: 'codex-cli', clientSessionId: 'u-prec-codex' },
        message: 'codex model without effort',
        tasks: [{ title: 'cx', instructions: 'go', mode: 'live_read', role: 'worker', model: 'gpt-6.3-astra' }],
      })
      const cxLaunch = domain.beginLaunch(tCodexNoEffort!.id)
      assert.ok(cxLaunch)
      assert.equal(cxLaunch.roleModel.model, 'gpt-6.3-astra')
      assert.equal(cxLaunch.roleModel.reasoningEffort, 'low')
    } finally {
      domain.close()
    }
  })
})

test('P1-1-agy-effort-consistency: AGY 模型名与独立推理档位前置拦截与运行时结单核验', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const home = join(dir, 'home')
    const brain = join(dir, 'brain')
    const sid = 'sess-effort'
    const logDir = join(brain, sid, '.system_generated', 'logs')
    mkdirSync(repo, { recursive: true })
    mkdirSync(home, { recursive: true })
    mkdirSync(logDir, { recursive: true })

    const badSettingsPath = join(dir, 'bad-settings.json')
    writeFileSync(badSettingsPath, JSON.stringify({
      schemaVersion: 2,
      defaultSurface: 'agy-cli',
      routerHost: 'agy-cli',
      routing: 'same-surface',
      guardrails: { maxExclusiveExec: 4 },
      pools: {
        'agy-cli': {
          maxWorkers: 4,
          adapter: 'agy-cli',
          roles: {
            router: { model: 'gemini-helium-low', reasoningEffort: 'high' },
            worker: { model: 'gemini-helium-low' },
            watchdog: { model: 'gemini-helium-low' },
          },
        },
      },
    }))
    assert.throws(() => loadHostRoutingSettings(badSettingsPath), /冲突/)

    const domain = new Domain({ dbPath: join(dir, 'eff.sqlite'), settings: makeSettings('gemini-helium-low') })
    try {
      assert.throws(() => {
        domain.submit({
          opId: 'p11-bad-submit',
          workspace: repo,
          channel: { surface: 'agy-cli', clientSessionId: 'u-eff' },
          message: 'conflict effort',
          tasks: [{ title: 'bad', instructions: 'go', mode: 'live_read', role: 'worker', model: 'gemini-helium-low', reasoningEffort: 'high', modelLocked: true }],
        })
      }, /冲突/)

      const agyAdapter = new AgyCliAdapter({ paths: resolvePaths({ homeDir: home }), agyBin: 'agy', baseArgs: [], transcriptBrainDir: brain })
      try {
        await assert.rejects(() => agyAdapter.startAssignment({
          ticketId: 'T-EFF',
          assignmentId: 'a-eff',
          generation: 1,
          launchAttemptId: 'l-eff',
          role: 'worker',
          accessMode: 'live_read',
          repoCommonDir: repo,
          workspaceDir: repo,
          instructions: 'go',
          workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
          workerTokenPath: join(home, 'tok'),
        }, { model: 'gemini-helium-low', reasoningEffort: 'high' }), /冲突/)

        const nowAt = new Date().toISOString()
        writeFileSync(
          join(logDir, 'transcript.jsonl'),
          `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-helium-low', created_at: nowAt })}\n`,
        )

        const okCheck = agyAdapter.verifyRuntimeModelEvidence({
          adapter: 'agy-cli',
          assignmentId: 'a-ok',
          generation: 1,
          hostSessionId: sid,
          requestedModel: 'gemini-helium-low',
          requestedReasoningEffort: 'low',
          startedAt: nowAt,
        })
        assert.equal(okCheck.ok, true)
        assert.equal(okCheck.runtimeVerified, true)
        assert.equal(okCheck.confirmedReasoningEffort, 'low')
        assert.equal(okCheck.reasoningConfirmed, true)

        const badCheck = agyAdapter.verifyRuntimeModelEvidence({
          adapter: 'agy-cli',
          assignmentId: 'a-bad',
          generation: 1,
          hostSessionId: sid,
          requestedModel: 'gemini-helium-low',
          requestedReasoningEffort: 'high',
          startedAt: nowAt,
        })
        assert.equal(badCheck.ok, false)
        assert.equal(badCheck.reasoningMismatch, true)
        assert.equal(badCheck.reasoningConfirmed, false)
        assert.equal(badCheck.confirmedReasoningEffort, 'low')

        const [tBad] = domain.submit({
          opId: 'p11-runtime-bad',
          workspace: repo,
          channel: { surface: 'agy-cli', clientSessionId: 'u-eff-2' },
          message: 'runtime effort mismatch',
          tasks: [{ title: 'rt-bad', instructions: 'go', mode: 'live_read', role: 'worker', model: 'gemini-helium-low', modelLocked: true }],
        })
        const mismatchAdapter: HostWorkerAdapter = {
          adapter: 'agy-cli',
          async startAssignment(ctx) {
            return {
              adapter: 'agy-cli',
              assignmentId: ctx.assignmentId,
              generation: ctx.generation,
              hostSessionId: sid,
              hostTurnId: 't-eff',
              pgid: 1,
              requestedModel: 'gemini-helium-low',
              requestedReasoningEffort: 'high',
              confirmedModel: 'gemini-helium-low',
              modelConfirmed: true,
              modelEvidenceSource: 'acp_config_options',
            }
          },
          async deliverInput(_h, b) { return { attemptId: b[0]?.attemptId ?? 'a', accepted: true, hostTurnId: 't' } },
          async requestStop() {},
          async confirmQuiescence() { return { quiescent: true, unknown: false, reason: 'done' } },
          verifyRuntimeModelEvidence: h => agyAdapter.verifyRuntimeModelEvidence({ ...h, requestedReasoningEffort: 'high', startedAt: nowAt }),
        }
        await domain.dispatchLaunches({ 'agy-cli': mismatchAdapter })
        const launched = domain.get(tBad!.id)!
        const doneBad = await domain.verifyAndComplete(tBad!.id, {
          assignmentId: launched.assignmentId!,
          generation: launched.generation,
          requirementsVersion: launched.requirementsVersion,
          summary: 'effort mismatch',
          accepted: true,
        }, { 'agy-cli': mismatchAdapter })
        assert.equal(doneBad.status, 'failed')
        assert.equal(doneBad.reasoningMismatch, true)
        assert.equal(doneBad.reasoningConfirmed, false)
      } finally {
        agyAdapter.close()
      }
    } finally {
      domain.close()
    }
  })
})

test('P0-6/P0-7: Hook 透传宿主原生命令与插件命令、路由技能前缀并转发媒体路径及放行 passthrough find', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'sa-home')
    const paths = resolvePaths({ homeDir })
    const repoDir = join(dir, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const hookBin = resolve(process.cwd(), 'bin/auto-route-hook.mjs')
    const receivedTexts: string[] = []
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeSettings('gemini-helium-low'),
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async input => {
        receivedTexts.push(input.items.map(i => i.text).join('\n'))
        return 'routed-ok'
      },
    })
    await coord.start()
    try {
      coord.domain.setAutoRoutePolicy({ defaultMode: 'auto-route' })
      writeFileSync(paths.autoRoutePolicyPath, JSON.stringify({ version: 1, defaultMode: 'auto-route', surfaces: {} }), 'utf8')
      const compactOut = await runHookStdin(
        [hookBin, '--host', 'agy', '--event', 'PreInvocation', '--surface', 'agy-app', '--home', homeDir],
        { conversationId: 'h-compact', invocationNum: 0, workspaceRoots: [repoDir], lastUserInput: '/compact' },
      )
      assert.equal(compactOut.trim(), '{}')

      const egmOut = await runHookStdin(
        [hookBin, '--host', 'agy', '--event', 'PreInvocation', '--surface', 'agy-app', '--home', homeDir],
        { conversationId: 'h-egm', invocationNum: 0, workspaceRoots: [repoDir], lastUserInput: '/egm:review docs' },
      )
      assert.ok(egmOut.includes('routed-ok'))

      const imgPath = join(dir, 'shot.png')
      writeFileSync(imgPath, 'png')
      const transcriptPath = join(dir, 'hook-media.jsonl')
      writeFileSync(transcriptPath, `${JSON.stringify({
        type: 'USER_INPUT',
        step_index: 1,
        content: '/no-prose /doc-maintenance 检查文档',
        media: [{ path: imgPath }],
      })}\n`, 'utf8')
      const skillOut = await runHookStdin(
        [hookBin, '--host', 'agy', '--event', 'PreInvocation', '--surface', 'agy-app', '--home', homeDir],
        {
          conversationId: 'h-skill',
          invocationNum: 0,
          workspaceRoots: [repoDir],
          lastUserInput: '/no-prose /doc-maintenance 检查文档',
          transcriptPath,
        },
      )
      assert.ok(skillOut.includes('routed-ok'))
      assert.equal(receivedTexts.length, 2)
      assert.ok(receivedTexts[0]!.includes('/egm:review docs'))
      assert.ok(receivedTexts[1]!.includes('/no-prose /doc-maintenance 检查文档'))
      assert.ok(receivedTexts[1]!.includes(imgPath))

      coord.domain.setAutoRoutePolicy({ defaultMode: 'passthrough' })
      writeFileSync(paths.autoRoutePolicyPath, JSON.stringify({ version: 2, defaultMode: 'passthrough', surfaces: {} }), 'utf8')
      const findOut = await runHookStdin(
        [hookBin, '--host', 'agy', '--event', 'PreToolUse', '--surface', 'agy-app', '--home', homeDir],
        {
          conversationId: 'h-pass',
          workspaceRoots: [repoDir],
          toolCall: { name: 'run_command', args: { CommandLine: 'find . -name "*.md"', Cwd: repoDir } },
        },
      )
      assert.equal(JSON.parse(findOut).decision, 'allow')
    } finally {
      await coord.stop()
    }
  })
})
