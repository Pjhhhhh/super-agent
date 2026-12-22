import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter, buildAgyCliWorkerPrompt } from '../src/adapters/agy-cli.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, parseTokenUsage, type HostRoutingSettings } from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import { buildResidentRouterPrompt } from '../src/resident-router.ts'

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
    ...DEFAULT_HOST_ROUTING_SETTINGS,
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

test('F7-05: 默认 softTimeoutMs 为 12s 且 Codex Router 提示词包含直达工具前缀', async () => {
  await withTempDir(async dir => {
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home') }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeSettings('gemini-helium-low'),
    })
    await coord.start()
    try {
      assert.equal(coord.residentRouter.getSoftTimeoutMs(), 12_000)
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
