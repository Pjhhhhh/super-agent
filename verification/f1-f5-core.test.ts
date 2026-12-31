import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  AgyCliAdapter,
  buildAgyCliWorkerPrompt,
  isScopedLocalWorktreeCommandAllowed,
  isScopedReadOnlyWorkspaceCommandAllowed,
} from '../src/adapters/agy-cli.ts'
import { listenInbox } from '../src/inbox.ts'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  parseTokenUsage,
  type HostRoutingSettings,
} from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { codexInboxDisplay, formatInboxReceiptLines } from '../src/inbox.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { ensureIsolatedAgyGeminiDir } from '../src/adapters/agy-host.ts'
import { ensurePaths, resolvePaths } from '../src/paths.ts'
import { buildResidentRouterPrompt, isRouterPermissionAllowed, type PersistedRouterTriggerDoc } from '../src/resident-router.ts'
import { defaultSettingsPath } from '../src/settings.ts'
import { withFeatures, writeFeaturesSettings } from './test-features.ts'

const execFileAsync = promisify(execFile)

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-f1-f5-')))
  try {
    return await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function makeRouterSettings(model: string, host: 'agy-cli' | 'codex-cli' = 'agy-cli'): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    routerHost: host,
    pools: {
      ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
      [host]: {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools[host],
        roles: {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools[host].roles,
          router: { model },
        },
      },
    },
  }
}

function runHook(
  args: readonly string[],
  payload: Record<string, unknown>,
  envOverrides?: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  return new Promise((resolveOut, reject) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env }
    delete childEnv.ANTIGRAVITY_LS_ADDRESS
    delete childEnv.ANTIGRAVITY_CSRF_TOKEN
    delete childEnv.SA_RESIDENT_ROUTER_SELF
    if (envOverrides) {
      for (const [k, v] of Object.entries(envOverrides)) {
        if (v === undefined) delete childEnv[k]
        else childEnv[k] = v
      }
    }
    const child = spawn(process.execPath, [resolve('bin/auto-route-hook.mjs'), ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', reject)
    child.once('close', code => {
      if (code !== 0) {
        reject(new Error(`hook exit ${String(code)}: ${stderr}`))
        return
      }
      resolveOut(JSON.parse(stdout.trim() || '{}') as Record<string, unknown>)
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

test('F1-1: buildResidentRouterPrompt 包含前置确认立即建单与多意图顺序调用约束', () => {
  const prompt = buildResidentRouterPrompt({
    envelope: {
      kind: 'window',
      surface: 'agy-app',
      clientSessionId: 'win-1',
      workspace: '/tmp/demo',
      workspaces: ['/tmp/demo'],
    },
    items: [{ triggerId: 'trg-1', text: '分析日志，开始前先确认输出格式' }],
    snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
    routerHost: 'agy-cli',
  })
  assert.match(prompt, /sa_submit/)
  assert.match(prompt, /sa_worker_attention/)
  assert.match(prompt, /开始前先确认输出格式/)
  assert.match(prompt, /严禁 Router 在已明确交办时只反问不建单/)
  assert.match(prompt, /sa_resolve_attention \+ sa_follow/)
  assert.match(prompt, /sa_control \+ sa_status/)
})

test('F1-2: ResidentRouter 三态模型绑定（{} 不重发 set_model；显式不匹配抛错停会话）', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const logPath = join(dir, 'calls.json')
    const fakeAgy = join(dir, 'fake-agy-model.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
const logPath = ${JSON.stringify(logPath)}
const mode = process.env.FAKE_MODEL_MODE || 'empty'
const log = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : { setModel: 0, argv: process.argv.slice(2) }
const save = () => fs.writeFileSync(logPath, JSON.stringify(log))
save()
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  } else if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess-tri', models: { currentModelId: 'gemini-4-hydrogen-low', availableModels: [{ modelId: 'gemini-4-hydrogen-low', name: 'Hydrogen Low' }] } } })
  } else if (m.method === 'session/set_model' || m.method === 'session/set_config_option') {
    log.setModel += 1
    save()
    if (mode === 'mismatch') {
      write({ jsonrpc: '2.0', id: m.id, result: { modelId: 'wrong-heavy-model' } })
    } else if (mode === 'confirmed' && m.method === 'session/set_config_option') {
      write({ jsonrpc: '2.0', id: m.id, result: { configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-hydrogen-low', options: [{ value: 'gemini-4-hydrogen-low', name: 'Hydrogen Low' }] }] } })
    } else {
      write({ jsonrpc: '2.0', id: m.id, result: {} })
    }
  } else if (m.method === 'session/prompt') {
    write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ok' } } } })
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`, { mode: 0o755 })

    const prevMode = process.env.FAKE_MODEL_MODE
    try {
      process.env.FAKE_MODEL_MODE = 'empty'
      const homeEmpty = join(dir, 'home-empty')
      const coordEmpty = new CoordinatorServer({
        paths: resolvePaths({ homeDir: homeEmpty }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: makeRouterSettings('gemini-4-hydrogen-low'),
        residentRouterAgyBin: fakeAgy,
      })
      await coordEmpty.start()
      try {
        const resEmpty = await coordEmpty.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'w1', workspace: repo, text: 't1' })
        assert.match(resEmpty.reply, /model_unconfirmed/)
        const status1 = coordEmpty.residentRouter.getModelStatus()
        assert.equal(status1?.modelConfirmed, false)
        assert.equal(status1?.modelUnconfirmed, true)
        assert.equal(status1?.modelMismatch, false)
        const expectedGemini = join(realpathSync(homeEmpty), 'agy-gemini')
        const logged1 = JSON.parse(readFileSync(logPath, 'utf8')) as { setModel: number; argv: string[] }
        assert.equal(logged1.setModel, 2)
        const gdIdx = logged1.argv.indexOf('--gemini-dir')
        assert.ok(gdIdx >= 0)
        assert.equal(realpathSync(logged1.argv[gdIdx + 1]!), expectedGemini)
        assert.deepEqual(JSON.parse(readFileSync(join(expectedGemini, 'config', 'mcp_config.json'), 'utf8')), { mcpServers: {} })
      } finally {
        await coordEmpty.stop()
      }

      rmSync(logPath, { force: true })
      process.env.FAKE_MODEL_MODE = 'confirmed'
      const coordConfirmed = new CoordinatorServer({
        paths: resolvePaths({ homeDir: join(dir, 'home-confirmed') }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: makeRouterSettings('gemini-4-hydrogen-low'),
        residentRouterAgyBin: fakeAgy,
      })
      await coordConfirmed.start()
      try {
        await coordConfirmed.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'w1c', workspace: repo, text: 't1' })
        const stConfirmed = coordConfirmed.residentRouter.getModelStatus()
        assert.equal(stConfirmed?.modelConfirmed, true)
        assert.equal(stConfirmed?.modelEvidenceSource, 'acp_config_options')
        const c1 = JSON.parse(readFileSync(logPath, 'utf8')) as { setModel: number }
        await coordConfirmed.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'w1c', workspace: repo, text: 't2' })
        const c2 = JSON.parse(readFileSync(logPath, 'utf8')) as { setModel: number }
        assert.equal(c2.setModel, c1.setModel)
      } finally {
        await coordConfirmed.stop()
      }

      rmSync(logPath, { force: true })
      process.env.FAKE_MODEL_MODE = 'mismatch'
      const coordMismatch = new CoordinatorServer({
        paths: resolvePaths({ homeDir: join(dir, 'home-mismatch') }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: makeRouterSettings('gemini-4-hydrogen-low'),
        residentRouterAgyBin: fakeAgy,
      })
      await coordMismatch.start()
      try {
        const res = await coordMismatch.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'w2', workspace: repo, text: 't1' })
        assert.match(res.reply, /Router 处理失败/)
        assert.match(res.reply, /wrong-heavy-model/)
        assert.equal(coordMismatch.residentRouter.getModelStatus()?.modelMismatch, true)
        assert.equal(coordMismatch.residentRouter.getHostSessionId(), null)
      } finally {
        await coordMismatch.stop()
      }

      const wsModulePath = createRequire(import.meta.url).resolve('ws')
      const fakeCodex = join(dir, 'fake-codex-mismatch.mjs')
      writeFileSync(fakeCodex, `#!/usr/bin/env node
import http from 'node:http'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { WebSocketServer } = require(${JSON.stringify(wsModulePath)})
const sock = process.argv[process.argv.indexOf('--listen') + 1].replace(/^unix:\\/\\//, '')
const server = http.createServer()
const wss = new WebSocketServer({ server })
wss.on('connection', ws => {
  ws.on('message', raw => {
    const m = JSON.parse(String(raw))
    if (m.id === undefined) return
    if (m.method === 'initialize') ws.send(JSON.stringify({ id: m.id, result: {} }))
    else if (m.method === 'thread/start') ws.send(JSON.stringify({ id: m.id, result: { thread: { id: 'thr-bad', model: 'wrong-codex-model' }, model: 'wrong-codex-model' } }))
  })
})
server.listen(sock)
`, { mode: 0o755 })
      const coordCodex = new CoordinatorServer({
        paths: resolvePaths({ homeDir: join(dir, 'home-codex-mismatch') }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: withFeatures(['codexSurface'], makeRouterSettings('gpt-5.6-luna', 'codex-cli')),
        residentRouterCodexBin: fakeCodex,
      })
      await coordCodex.start()
      try {
        const res = await coordCodex.residentRouter.handleTurn({ surface: 'codex-cli', clientSessionId: 'w3', workspace: repo, text: 't1' })
        assert.match(res.reply, /wrong-codex-model/)
        assert.equal(coordCodex.residentRouter.getModelStatus()?.modelMismatch, true)
        assert.equal(coordCodex.residentRouter.getHostSessionId(), null)
      } finally {
        await coordCodex.stop()
      }
    } finally {
      if (prevMode === undefined) delete process.env.FAKE_MODEL_MODE
      else process.env.FAKE_MODEL_MODE = prevMode
    }
  })
})

test('F1-3: 硬超时销毁旧进程组且迟到 turnExecutionId 工具调用被拒绝', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const pidFile = join(dir, 'hung.pid')
    const fakeHung = join(dir, 'fake-agy-hung.mjs')
    writeFileSync(fakeHung, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  else if (m.method === 'session/new') write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess-hung', models: { currentModelId: 'gemini-4-hydrogen-low' } } })
  else if (m.method === 'session/set_model') write({ jsonrpc: '2.0', id: m.id, result: { modelId: 'gemini-4-hydrogen-low' } })
  else if (m.method === 'session/prompt') {
  }
})
`, { mode: 0o755 })

    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home-hung') }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeRouterSettings('gemini-4-hydrogen-low'),
      residentRouterAgyBin: fakeHung,
      residentRouterSoftTimeoutMs: 5_000,
      residentRouterHardTimeoutMs: 250,
    })
    await coord.start()
    try {
      const res = await coord.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'w-hung', workspace: repo, text: 'hang' })
      assert.match(res.reply, /RPC 超时/)
      const hungPid = Number(readFileSync(pidFile, 'utf8').trim())
      assert.ok(Number.isSafeInteger(hungPid) && hungPid > 0)
      let alive = true
      try {
        process.kill(hungPid, 0)
      } catch {
        alive = false
      }
      assert.equal(alive, false)
      assert.throws(() => coord.residentRouter.assertActiveTurnExecution('stale-exec-id'), /过期|拒绝/)
    } finally {
      await coord.stop()
    }
  })
})

test('F1-4: parseTokenUsage 解析 cache_read_tokens/thinking_tokens 且 AGY 非重叠口径不重计 totalTokens', () => {
  const agy = parseTokenUsage({
    input_tokens: 84092,
    cache_read_tokens: 339146,
    output_tokens: 1524,
    thinking_tokens: 200,
    total_tokens: 424962,
  }, 'agy-cli')!
  assert.equal(agy.inputTokens, 423238)
  assert.equal(agy.cachedInputTokens, 339146)
  assert.equal(agy.outputTokens, 1524)
  assert.equal(agy.reasoningOutputTokens, 200)
  assert.equal(agy.totalTokens, 424962)

  const agyNoThink = parseTokenUsage({
    inputTokens: 84092,
    cacheReadTokens: 339146,
    outputTokens: 1524,
    totalTokens: 424762,
  }, 'agy-app')!
  assert.equal(agyNoThink.inputTokens, 423238)
  assert.equal(agyNoThink.totalTokens, 424762)
})

test('F1-5: ensureIsolatedAgyGeminiDir 创建空 mcp_config.json 并被 AgyCliAdapter 使用', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home-iso')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)
    const geminiDir = ensureIsolatedAgyGeminiDir(homeDir)
    assert.deepEqual(JSON.parse(readFileSync(join(geminiDir, 'config', 'mcp_config.json'), 'utf8')), { mcpServers: {} })

    const argvPath = join(dir, 'worker-argv.json')
    const fakeWorker = join(dir, 'fake-worker-acp.mjs')
    writeFileSync(fakeWorker, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
fs.writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)))
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }) + '\\n')
  else if (m.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'worker-iso-1' } }) + '\\n')
  else if (m.method === 'session/prompt') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }) + '\\n')
})
`, { mode: 0o755 })
    const tokPath = join(paths.workerTokenDir, 'tok-iso.token')
    writeFileSync(tokPath, 'tok-iso', { mode: 0o600 })
    const adapter = new AgyCliAdapter({ paths, agyBin: fakeWorker, useSeatbelt: false })
    try {
      const handle = await adapter.startAssignment({
        ticketId: 'T-01',
        assignmentId: 'asgn-iso',
        generation: 1,
        launchAttemptId: 'l-iso',
        role: 'worker',
        accessMode: 'live_read',
        repoCommonDir: 'sa:no-workspace',
        workspaceDir: 'sa:no-workspace',
        instructions: 'check isolated gemini dir',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: tokPath,
      }, { model: null })
      const argv = JSON.parse(readFileSync(argvPath, 'utf8')) as string[]
      const idx = argv.indexOf('--gemini-dir')
      assert.ok(idx >= 0)
      assert.ok(argv.includes('--dangerously-skip-permissions'))
      assert.equal(realpathSync(argv[idx + 1]!), realpathSync(geminiDir))
      await adapter.requestStop(handle, 'done')
      await adapter.confirmQuiescence(handle)
    } finally {
      adapter.close()
    }
  })
})

test('F2-1: triggerId 幂等重放不重复建单，不同 triggerId 同文输入独立处理', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    let handlerCalls = 0
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home-dedup') }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      residentRouterHandler: async input => {
        handlerCalls += 1
        await input.callTool('sa_submit', {
          opId: `op-${input.items[0]!.triggerId}`,
          title: `任务 ${handlerCalls}`,
          message: input.items[0]!.text,
          tasks: [{ title: `任务 ${handlerCalls}`, mode: 'live_read', role: 'worker', instructions: 'read' }],
        })
        return { reply: `created-${handlerCalls}` }
      },
    })
    await coord.start()
    try {
      const r1 = await coord.residentRouter.handleTurn({ surface: 'agy-app', clientSessionId: 'win-d', workspace: repo, text: '相同指令', triggerId: 'trg-same-1' })
      const r1Replay = await coord.residentRouter.handleTurn({ surface: 'agy-app', clientSessionId: 'win-d', workspace: repo, text: '相同指令', triggerId: 'trg-same-1' })
      assert.equal(r1.reply, 'created-1')
      assert.equal(r1Replay.reply, 'created-1')
      assert.equal(handlerCalls, 1)
      assert.equal(coord.domain.listSummaries().length, 1)

      const r2 = await coord.residentRouter.handleTurn({ surface: 'agy-app', clientSessionId: 'win-d', workspace: repo, text: '相同指令', triggerId: 'trg-same-2' })
      assert.equal(r2.reply, 'created-2')
      assert.equal(handlerCalls, 2)
      assert.equal(coord.domain.listSummaries().length, 2)
    } finally {
      await coord.stop()
    }
  })
})

test('F2-2: reconcileStartup 恢复 accepted_async（空 appliedOps）并防止 in_progress（已有 appliedOps）重复派单', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const homeDir = join(dir, 'home-rec')
    const paths = resolvePaths({ homeDir })
    const dispatched: string[] = []
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      residentRouterHandler: async input => {
        dispatched.push(input.items[0]!.triggerId)
        return { reply: `recovered:${input.items[0]!.triggerId}` }
      },
    })
    await coord.start()
    try {
      const envelope = { kind: 'window' as const, surface: 'agy-app' as const, clientSessionId: 'win-rec', workspace: repo, workspaces: [repo] }
      coord.domain.store.saveDoc('router_trigger', 'trg-async-empty', {
        triggerId: 'trg-async-empty',
        envelopeKey: `window:agy-app\0win-rec\0${repo}`,
        envelope,
        text: '请继续处理',
        status: 'accepted_async',
        appliedOps: [],
        updatedAt: new Date().toISOString(),
      } satisfies PersistedRouterTriggerDoc)
      coord.domain.store.saveDoc('router_trigger', 'trg-inprog-applied', {
        triggerId: 'trg-inprog-applied',
        envelopeKey: `window:agy-app\0win-rec\0${repo}`,
        envelope,
        text: '已建单的请求',
        status: 'in_progress',
        appliedOps: [{ toolName: 'sa_submit', opId: 'op-1', ticketId: 'T-09', recordedAt: new Date().toISOString() }],
        updatedAt: new Date().toISOString(),
      } satisfies PersistedRouterTriggerDoc)
      coord.domain.store.saveDoc('router_trigger', 'trg-inprog-empty', {
        triggerId: 'trg-inprog-empty',
        envelopeKey: `window:agy-app\0win-rec\0${repo}`,
        envelope,
        text: '不明中断请求',
        status: 'in_progress',
        appliedOps: [],
        updatedAt: new Date().toISOString(),
      } satisfies PersistedRouterTriggerDoc)

      const summary = coord.residentRouter.reconcileStartup()
      assert.equal(summary.requeued, 1)
      assert.equal(summary.reconciled, 1)
      assert.equal(summary.needsReconcile, 1)
      const deadline = Date.now() + 3000
      while (Date.now() < deadline && dispatched.length < 1) {
        await new Promise(r => setTimeout(r, 20))
      }
      assert.deepEqual(dispatched, ['trg-async-empty'])
      const appliedDoc = coord.domain.store.getDoc<PersistedRouterTriggerDoc>('router_trigger', 'trg-inprog-applied')
      const emptyDoc = coord.domain.store.getDoc<PersistedRouterTriggerDoc>('router_trigger', 'trg-inprog-empty')
      assert.equal(appliedDoc?.status, 'reconciled_after_restart')
      assert.equal(emptyDoc?.status, 'needs_reconcile')
      const outbox = coord.domain.store.listOutbox('pending').map(o => o.text)
      assert.ok(outbox.some(t => t.includes('T-09') && t.includes('未重复派单')))
      assert.ok(outbox.some(t => t.includes('已暂停自动重派')))
    } finally {
      await coord.stop()
    }
  })
})

test('F2-3: foregroundRevision === 0 时未持有工单的窗口调用 POST /events local:T-xx 与 /t /sa-follow 被拒绝', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home-rev0') }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'rev0-sub',
        workspace: repo,
        message: 'owner task',
        channel: { surface: 'codex-cli', clientSessionId: 'owner-win' },
        tasks: [{ title: 'owner', mode: 'live_read', role: 'worker', instructions: 'read' }],
      })
      await coord.runDispatchTick()
      assert.equal(coord.domain.store.foregroundRevision(ticket!.id), 0)

      const evRes = await fetch(`http://127.0.0.1:${coord.port}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          source: 'local',
          thread: `local:${ticket!.id}`,
          surface: 'codex-cli',
          clientSessionId: 'other-win',
          workspace: repo,
          text: 'hijack',
          human: true,
        }),
      })
      assert.equal(evRes.status, 400)
      const evData = await evRes.json() as { error?: string }
      assert.match(evData.error ?? '', /不持有/)

      const followT = await coord.residentRouter.handleTurn({
        surface: 'codex-cli',
        clientSessionId: 'other-win',
        workspace: repo,
        text: `/t ${ticket!.id} hijack`,
      })
      assert.equal(followT.route, 'fast_path')
      assert.match(followT.reply, /不持有/)

      const followSa = await coord.residentRouter.handleTurn({
        surface: 'codex-cli',
        clientSessionId: 'other-win',
        workspace: repo,
        text: `/sa-follow ${ticket!.id} hijack`,
      })
      assert.equal(followSa.route, 'fast_path')
      assert.match(followSa.reply, /不持有/)
    } finally {
      await coord.stop()
    }
  })
})

test('F3: isScopedLocalWorktreeCommandAllowed 放行安全测试与本地提交，拦截高危与越界命令', async () => {
  await withTempDir(async dir => {
    const ws = join(dir, 'wt')
    mkdirSync(join(ws, 'src'), { recursive: true })
    assert.equal(isScopedLocalWorktreeCommandAllowed('node --test verification/a.test.ts', ws, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('npm test', ws, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('npm run typecheck && npm run test', ws, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git status && git diff && git add src/index.ts && git commit -m "feat: ok"', ws, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git add . && git commit -m "ok"', ws, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('node --test --test-name-pattern=basic verification/a.test.ts', ws, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git show HEAD:src/index.ts', ws, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git rev-parse --short HEAD', ws, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git log -n 5 --oneline', ws, 'write', 'local_only'), true)

    const outsideFile = join(dir, 'outside.txt')
    writeFileSync(outsideFile, 'secret')
    const escapeLink = join(ws, 'escape-link')
    symlinkSync(outsideFile, escapeLink)

    assert.equal(isScopedLocalWorktreeCommandAllowed('git status', ws, 'live_read', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git push origin main', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('npm test && rm -rf src', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('npm test | cat', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git diff > out.txt', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('node --test ../outside.test.ts', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git add /etc/passwd', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git commit -m "$(whoami)"', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('node --test --import=data:text/javascript,process.exit(1) verification/a.test.ts', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('node --test --test-reporter=data:text/javascript,console.log(1) verification/a.test.ts', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('npm test -- --require=./evil.js', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git diff -O/dev/null', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git diff --relative=src', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git status -ccore.pager=id', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git show HEAD:escape-link', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git status\nrm -rf src', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git commit --amend -m "bad"', ws, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git commit --no-verify -m "bad"', ws, 'write', 'local_only'), false)
  })
})

test('F4: AGY App push-claim 归属校验/一次性消费/Hook 零模型渲染与 inbox 无截断展示', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const homeDir = join(dir, 'home-push')
    const paths = resolvePaths({ homeDir })
    let pushedText = ''
    const mockLs = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json')
        if (req.url?.includes('GetConversation')) {
          res.end(JSON.stringify({ state: { runState: 'RUN_STATE_IDLE' } }))
          return
        }
        if (req.url?.includes('SendUserCascadeMessage')) {
          const parsed = JSON.parse(body || '{}') as { items?: Array<{ text?: string }> }
          pushedText = parsed.items?.[0]?.text ?? ''
          res.end('{}')
          return
        }
        res.statusCode = 404
        res.end('{}')
      })
    })
    await new Promise<void>(resolveListen => mockLs.listen(0, '127.0.0.1', resolveListen))
    const lsPort = (mockLs.address() as { port: number }).port
    const lsAddr = `http://127.0.0.1:${lsPort}`

    const coord = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['agyCliSurface', 'codexSurface']),
      adapters: { memory: new InMemoryExecutorAdapter() },
    })
    await coord.start()
    try {
      await fetch(`http://127.0.0.1:${coord.port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-app',
          clientSessionId: 'conv-push-1',
          workspace: repo,
          status: 'idle',
          lsEndpoint: { address: lsAddr, csrfToken: 'csrf-123' },
        }),
      })
      const longText = `完整结果-${'A'.repeat(420)}-END`
      coord.domain.store.enqueueOutbox({
        id: 'ob-push-long',
        channel: {
          source: 'local:agy-app',
          thread: 'conv-push-1',
          address: { surface: 'agy-app', clientSessionId: 'conv-push-1', workspace: repo },
        },
        kind: 'reply',
        text: longText,
      }, true)
      coord.drainOutbox()

      const deadline = Date.now() + 3000
      while (Date.now() < deadline && !pushedText) {
        await new Promise(r => setTimeout(r, 20))
      }
      assert.equal(pushedText, '[后台回执] 同步结果')

      const wrongSessionRes = await fetch(`http://127.0.0.1:${coord.port}/router/push-claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-app',
          clientSessionId: 'conv-other',
          workspace: repo,
        }),
      })
      assert.equal(wrongSessionRes.status, 404)

      const hookOut = await runHook(
        ['--host', 'agy', '--surface', 'agy-app', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'conv-push-1',
          invocationNum: 0,
          lastUserInput: pushedText,
          workspacePaths: [repo],
        },
      )
      assert.equal(hookOut.terminationBehavior, 'terminate')
      const steps = hookOut.injectSteps as Array<{ systemMessage?: { metadata?: { user_markdown?: string } } }>
      const md = steps?.[0]?.systemMessage?.metadata?.user_markdown ?? ''
      assert.ok(md.includes(longText))

      const replayRes = await fetch(`http://127.0.0.1:${coord.port}/router/push-claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-app',
          clientSessionId: 'conv-push-1',
          workspace: repo,
        }),
      })
      assert.equal(replayRes.status, 404)
      assert.equal(coord.domain.store.listOutbox('pending').length, 0)

      let turnStartCalled = false
      let displayed = ''
      const displayFn = codexInboxDisplay({
        async request(method) {
          if (method === 'turn/start') {
            turnStartCalled = true
            throw new Error('should not call turn/start')
          }
          return {
            thread: { id: 'thr-no-turn', cwd: repo, status: { type: 'idle' }, turns: [] },
          } as never
        },
        async waitForCompletion() {},
      }, 'thr-no-turn', repo, {
        onDisplay: text => { displayed = text },
      })
      const proof = await displayFn([{ id: 'ob-long', ticketId: 'T-77', title: '长结果测试', kind: 'reply', text: longText }])
      assert.equal(turnStartCalled, false)
      assert.equal(proof.kind, 'stdout_sink')
      assert.ok(displayed.includes(longText))
      assert.ok(formatInboxReceiptLines([{ id: 'ob-long', ticketId: 'T-77', title: '长结果测试', kind: 'reply', text: longText }]).includes(longText))

      coord.domain.store.enqueueOutbox({
        id: 'ob-cli-full',
        channel: {
          source: 'local:agy-cli',
          thread: 'win-agy-cli-full',
          address: { surface: 'agy-cli', clientSessionId: 'win-agy-cli-full', workspace: repo },
        },
        kind: 'reply',
        text: longText,
      }, true)
      const { stdout } = await execFileAsync(resolve('bin/super-agent.mjs'), [
        'inbox',
        '--surface', 'agy-cli',
        '--session', 'win-agy-cli-full',
        '--workspace', repo,
        '--once',
        '--home', homeDir,
      ], { timeout: 5000 })
      assert.ok(stdout.includes(longText))
    } finally {
      await coord.stop()
      await new Promise<void>(resolveClose => mockLs.close(() => resolveClose()))
    }
  })
})

test('V1: 旧会话 sessionToken 在硬超时与新会话建立后调用 /mcp 被 401 拒绝', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const tokensFile = join(dir, 'tokens.json')
    const fakeAgy = join(dir, 'fake-agy-token-rotate.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
const tokensFile = ${JSON.stringify(tokensFile)}
const tokens = fs.existsSync(tokensFile) ? JSON.parse(fs.readFileSync(tokensFile, 'utf8')) : []
const attempt = tokens.length + 1
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  else if (m.method === 'session/new') {
    const hdr = m.params.mcpServers[0].headers.find(h => h.name === 'x-super-agent-resident-router-token')?.value || ''
    tokens.push(hdr)
    fs.writeFileSync(tokensFile, JSON.stringify(tokens))
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess-tok-' + attempt, models: { currentModelId: 'gemini-4-hydrogen-low' } } })
  } else if (m.method === 'session/set_model') {
    write({ jsonrpc: '2.0', id: m.id, result: { modelId: 'gemini-4-hydrogen-low' } })
  } else if (m.method === 'session/prompt') {
    if (attempt === 1) return
    write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ok-2' } } } })
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`, { mode: 0o755 })
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home-tok') }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeRouterSettings('gemini-4-hydrogen-low'),
      residentRouterAgyBin: fakeAgy,
      residentRouterSoftTimeoutMs: 5_000,
      residentRouterHardTimeoutMs: 250,
    })
    await coord.start()
    try {
      const r1 = await coord.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'w-tok', workspace: repo, text: 'hang-1' })
      assert.match(r1.reply, /RPC 超时/)
      const r2 = await coord.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'w-tok', workspace: repo, text: 'ok-2' })
      assert.equal(r2.reply, 'ok-2')
      const tokens = JSON.parse(readFileSync(tokensFile, 'utf8')) as string[]
      assert.equal(tokens.length, 2)
      assert.notEqual(tokens[0], tokens[1])
      const staleRes = await fetch(`http://127.0.0.1:${coord.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-super-agent-resident-router-token': tokens[0]! },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sa_status', arguments: {} } }),
      })
      assert.equal(staleRes.status, 401)
    } finally {
      await coord.stop()
    }
  })
})

test('V2: 多工单 sa_submit 与写模式 sa_memory 计入 appliedOps，且终态/对账/部分失败重放 triggerId 不重派', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    let calls = 0
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home-ops') }),
      port: 0,
      settings: withFeatures(['decisionMemory']),
      adapters: { memory: new InMemoryExecutorAdapter() },
      residentRouterHandler: async input => {
        calls += 1
        const submitRes = await input.callTool('sa_submit', {
          opId: `op-multi-${calls}`,
          message: '两项任务',
          tasks: [
            { title: '任务A', mode: 'live_read', role: 'worker', instructions: 'read A' },
            { title: '任务B', mode: 'live_read', role: 'worker', instructions: 'read B' },
          ],
        }) as { structuredContent?: { tickets?: Array<{ id?: string }> } }
        const firstTicketId = submitRes.structuredContent?.tickets?.[0]?.id
        assert.ok(firstTicketId)
        await input.callTool('sa_memory', {
          action: 'record',
          scope: 'project',
          topic: 'decision-1',
          opId: `op-mem-${calls}`,
          sourceRef: firstTicketId,
          text: '保留兼容口径',
        })
        return { reply: `done-${calls}` }
      },
    })
    await coord.start()
    try {
      await coord.residentRouter.handleTurn({ surface: 'agy-app', clientSessionId: 'w-ops', workspace: repo, text: '执行', triggerId: 'trg-ops-1' })
      const doc = coord.domain.store.getDoc<PersistedRouterTriggerDoc>('router_trigger', 'trg-ops-1')
      assert.equal(doc?.status, 'completed_router')
      const submitOp = doc?.appliedOps?.find(op => op.toolName === 'sa_submit')
      const memOp = doc?.appliedOps?.find(op => op.toolName === 'sa_memory')
      assert.ok(submitOp?.ticketIds && submitOp.ticketIds.length === 2)
      assert.ok(memOp)

      const envelope = { kind: 'window' as const, surface: 'agy-app' as const, clientSessionId: 'w-ops', workspace: repo, workspaces: [repo] }
      for (const [id, status, appliedOps] of [
        ['trg-dedup-rec', 'reconciled_after_restart', [{ toolName: 'sa_submit', ticketId: 'T-1', recordedAt: new Date().toISOString() }]],
        ['trg-dedup-nr', 'needs_reconcile', []],
        ['trg-dedup-fail', 'failed_router', [{ toolName: 'sa_submit', ticketId: 'T-2', recordedAt: new Date().toISOString() }]],
      ] as const) {
        coord.domain.store.saveDoc('router_trigger', id, {
          triggerId: id,
          envelopeKey: `window:agy-app\0w-ops\0${repo}`,
          envelope,
          text: '重放',
          status,
          appliedOps,
          updatedAt: new Date().toISOString(),
        } satisfies PersistedRouterTriggerDoc)
        await coord.residentRouter.handleTurn({ surface: 'agy-app', clientSessionId: 'w-ops', workspace: repo, text: '重放', triggerId: id })
      }
      assert.equal(calls, 1)
    } finally {
      await coord.stop()
    }
  })
})

test('V3: pendingPushClaims TTL 不超过 OutboxRelay ackTimeoutMs(30s) 且薄包装器未返回 sessionId 不锁随机 UUID', async () => {
  const relaySource = readFileSync(resolve('src/outbox-relay.ts'), 'utf8')
  const ttlMatch = /DEFAULT_PUSH_CLAIM_TTL_MS\s*=\s*([\d_]+)/.exec(relaySource)
  assert.ok(ttlMatch)
  const ttlMs = Number(ttlMatch[1]!.replace(/_/g, ''))
  assert.ok(ttlMs > 0 && ttlMs <= 30_000)

  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    const homeDir = join(dir, 'home-wrap')
    mkdirSync(repo, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    writeFeaturesSettings(homeDir, ['agyCliSurface'])
    const argvLog = join(dir, 'agy-argv.jsonl')
    const fakeAgy = join(dir, 'fake-agy-wrap.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs'
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')
process.stdout.write(JSON.stringify({ response: 'hello-no-id' }) + '\\n')
`, { mode: 0o755 })

    const runWrapperCase = async (closeMode: 'exit_command' | 'stdin_eof', argvFile: string) => {
      const child = spawn(process.execPath, [resolve('bin/super-agent.mjs'), 'agy', '--workspace', repo, '--home', homeDir], {
        env: { ...process.env, SA_AGY_BIN: fakeAgy },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stdout.resume()
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      const closed = new Promise<number | null>((resolveClose, rejectClose) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          rejectClose(new Error(`super-agent agy (${closeMode}) 退出超时: ${stderr}`))
        }, 10_000)
        child.once('error', err => {
          clearTimeout(timer)
          rejectClose(err)
        })
        child.once('close', code => {
          clearTimeout(timer)
          resolveClose(code)
        })
      })
      child.stdin.write('first\n')
      await new Promise(r => setTimeout(r, 250))
      child.stdin.write('second\n')
      await new Promise(r => setTimeout(r, 250))
      if (closeMode === 'exit_command') {
        child.stdin.write('/exit\n')
      } else {
        child.stdin.end()
      }
      const code = await closed
      assert.equal(code, 0, stderr)
      const calls = readFileSync(argvFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
      assert.equal(calls.length, 2)
      assert.equal(calls[0]!.includes('--conversation'), false)
      assert.equal(calls[1]!.includes('--conversation'), false)
      assert.equal(existsSync(join(homeDir, 'cli-sessions.json')), false)
    }

    await runWrapperCase('exit_command', argvLog)
    rmSync(argvLog, { force: true })
    await runWrapperCase('stdin_eof', argvLog)
  })
})

test('V4: 隔离 settings 路径、AGY ACP 权限白名单与 CLI 薄包装器 Hook 预检会话对齐', async () => {
  await withTempDir(async dir => {
    const prevSettings = process.env.SUPER_AGENT_SETTINGS
    const prevHome = process.env.SUPER_AGENT_HOME
    try {
      delete process.env.SUPER_AGENT_SETTINGS
      delete process.env.SUPER_AGENT_HOME
      const isoHome = join(dir, 'iso-home')
      assert.equal(defaultSettingsPath(isoHome), join(resolve(isoHome), 'settings.json'))
      process.env.SUPER_AGENT_HOME = isoHome
      assert.equal(defaultSettingsPath(), join(resolve(isoHome), 'settings.json'))
    } finally {
      if (prevSettings === undefined) delete process.env.SUPER_AGENT_SETTINGS
      else process.env.SUPER_AGENT_SETTINGS = prevSettings
      if (prevHome === undefined) delete process.env.SUPER_AGENT_HOME
      else process.env.SUPER_AGENT_HOME = prevHome
    }

    const routerHome = join(dir, 'router-home')
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(super-agent-router/sa_submit)',
          title: 'super-agent-router/sa_submit',
          rawInput: {
            message: '统计 CSV',
            tasks: [{ title: '核对', instructions: '严格遵守 admin/ 与 backups/ 隔离，不修改文件' }],
          },
        },
      }, routerHome),
      true,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'super-agent-router', ToolName: 'sa_submit' },
        },
      }, routerHome),
      true,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(super-agent-router/sa_policy)',
          rawInput: { action: 'set' },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'super-agent', ToolName: 'sa_submit' },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'write_file',
          rawInput: { Path: join(dir, 'a.txt') },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(super-agent-router/sa_read)',
          rawInput: { ref: join(routerHome, 'auth.token') },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(super-agent-router/sa_read)',
          rawInput: { ref: join(routerHome, 'agy-app-endpoint.json') },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(super-agent-router/sa_read)',
          rawInput: { ref: join(routerHome, 'auto-route-policy.json') },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(super-agent-router/sa_read)',
          rawInput: { ref: join(routerHome, 'worker-sessions.json') },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(super-agent-router/sa_read)',
          rawInput: { ref: join(routerHome, 'cli-sessions.json') },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(super-agent-router/sa_read)',
          rawInput: { ref: `${routerHome}/./backups/snap` },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(super-agent-router/sa_read)',
          rawInput: { ref: `${routerHome}//backups/snap` },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(super-agent-router/sa_read)',
          rawInput: { ref: `file://${routerHome}/backups` },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'read_file',
          title: 'read sa_status',
          rawInput: { Path: join(routerHome, 'agy-app-endpoint.json') },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'super-agent-router', ToolName: 'sa_read-evil' },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'super-agent-router', ToolName: 'evil/sa_read' },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'other_tool',
          rawInput: { ServerName: 'super-agent-router', ToolName: 'sa_submit' },
        },
      }, routerHome),
      false,
    )
    assert.equal(
      isRouterPermissionAllowed({
        toolCall: {
          name: 'mcp(evil-mcp/sa_submit)',
          rawInput: {},
        },
      }, routerHome),
      false,
    )

    const repo = join(dir, 'repo-v4')
    const homeDir = join(dir, 'home-v4')
    mkdirSync(repo, { recursive: true })
    const seenSessions: string[] = []
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      port: 0,
      settings: withFeatures(['agyCliSurface', 'codexSurface']),
      adapters: { memory: new InMemoryExecutorAdapter() },
      residentRouterHandler: async input => {
        if (input.envelope.kind === 'window') seenSessions.push(input.envelope.clientSessionId)
        return { reply: `router-reply:${input.items[0]?.text ?? ''}` }
      },
    })
    await coord.start()
    try {
      const policyRes = await fetch(`http://127.0.0.1:${coord.port}/policy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({ defaultMode: 'auto-route' }),
      })
      assert.equal(policyRes.status, 200)
      for (const surface of ['agy', 'codex'] as const) {
        const subRepo = join(repo, surface)
        mkdirSync(subRepo, { recursive: true })
        const argvLog = join(dir, `${surface}-fallback.jsonl`)
        const fakeBin = join(dir, `fake-${surface}-v4.mjs`)
        writeFileSync(fakeBin, `#!/usr/bin/env node
import fs from 'node:fs'
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')
${surface === 'agy'
  ? `process.stdout.write(JSON.stringify({ response: 'fallback-agy' }) + '\\n')`
  : `process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr-fb-1' }) + '\\n' + JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'fallback-codex' } }) + '\\n')`}
`, { mode: 0o755 })

        const child = spawn(process.execPath, [resolve('bin/super-agent.mjs'), surface, '--workspace', subRepo, '--home', homeDir], {
          env: {
            ...process.env,
            SA_AGY_BIN: fakeBin,
            SA_CODEX_BIN: fakeBin,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', chunk => { stdout += String(chunk) })
        child.stderr.on('data', chunk => { stderr += String(chunk) })
        const closed = new Promise<number | null>((resolveClose, rejectClose) => {
          const timer = setTimeout(() => {
            child.kill('SIGKILL')
            rejectClose(new Error(`v4 ${surface} 超时: ${stderr}`))
          }, 10_000)
          child.once('close', code => {
            clearTimeout(timer)
            resolveClose(code)
          })
        })
        child.stdin.write('普通问答测试\n')
        await new Promise(r => setTimeout(r, 900))
        child.stdin.write('/exit\n')
        const code = await closed
        assert.equal(code, 0, stderr)
        assert.ok(stdout.includes('router-reply:普通问答测试'), `stdout=${stdout} stderr=${stderr}`)
        assert.equal(existsSync(argvLog), false)
        const saved = JSON.parse(readFileSync(join(homeDir, 'cli-sessions.json'), 'utf8')) as Record<string, { clientSessionId: string; hostCreated: boolean }>
        const surfaceKey = `${surface}-cli\0${realpathSync(subRepo)}`
        assert.ok(saved[surfaceKey]?.clientSessionId)
        assert.equal(saved[surfaceKey]?.hostCreated, false)
        assert.ok(seenSessions.includes(saved[surfaceKey]!.clientSessionId))
      }
    } finally {
      await coord.stop()
    }
  })
})

test('V5: handleTurn 返回后释放 idle 并主动推送非 immediate 完工回执；AGY collectMissedResult 拒绝 GENERIC 取消输出', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo-v5')
    const homeDir = join(dir, 'home-v5')
    const brainDir = join(dir, 'brain-v5')
    mkdirSync(repo, { recursive: true })
    mkdirSync(brainDir, { recursive: true })

    const readOnlyPrompt = buildAgyCliWorkerPrompt({
      ticketId: 'T-01',
      assignmentId: 'asgn-ro',
      generation: 1,
      launchAttemptId: 'l-ro',
      role: 'worker',
      accessMode: 'live_read',
      repoCommonDir: repo,
      workspaceDir: repo,
      instructions: 'check csv',
      workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
      workerTokenPath: join(dir, 'tok'),
    })
    assert.match(readOnlyPrompt, /只读检查命令/)
    const noWsPrompt = buildAgyCliWorkerPrompt({
      ticketId: 'T-01',
      assignmentId: 'asgn-ro',
      generation: 1,
      launchAttemptId: 'l-ro',
      role: 'worker',
      accessMode: 'live_read',
      repoCommonDir: 'sa:no-workspace',
      workspaceDir: 'sa:no-workspace',
      instructions: 'check',
      workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
      workerTokenPath: join(dir, 'tok'),
    })
    assert.match(noWsPrompt, /禁止修改任何本地文件/)

    const canceledOnlySid = 'sess-canceled-only'
    const canceledOnlyDir = join(brainDir, canceledOnlySid, '.system_generated', 'logs')
    mkdirSync(canceledOnlyDir, { recursive: true })
    writeFileSync(join(canceledOnlyDir, 'transcript.jsonl'), [
      JSON.stringify({ source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: 'permission denied' }),
      JSON.stringify({ source: 'MODEL', type: 'GENERIC', status: 'CANCELED', content: 'Step was canceled' }),
    ].join('\n') + '\n')

    const partialSid = 'sess-partial-canceled'
    const partialDir = join(brainDir, partialSid, '.system_generated', 'logs')
    mkdirSync(partialDir, { recursive: true })
    writeFileSync(join(partialDir, 'transcript.jsonl'), [
      JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'partial result' }),
      JSON.stringify({ source: 'MODEL', type: 'GENERIC', status: 'CANCELED', content: 'Step was canceled' }),
    ].join('\n') + '\n')

    const paths = resolvePaths({ homeDir })
    const adapter = new AgyCliAdapter({ paths, transcriptBrainDir: brainDir })
    try {
      const ctx = { ticketId: 'T-01', accessMode: 'live_read' as const, gitDeliveryMode: 'local_only' as const, workspaceDir: repo }
      const noneRes = adapter.collectMissedResult({
        assignmentId: 'a-1',
        generation: 1,
        adapter: 'agy-cli',
        hostSessionId: canceledOnlySid,
        hostTurnId: null,
        pgid: null,
      }, ctx)
      assert.equal(noneRes, null)

      const partialRes = adapter.collectMissedResult({
        assignmentId: 'a-2',
        generation: 1,
        adapter: 'agy-cli',
        hostSessionId: partialSid,
        hostTurnId: null,
        pgid: null,
      }, ctx)
      assert.ok(partialRes)
      assert.equal(partialRes.accepted, false)
      assert.equal(partialRes.summary, 'partial result')
    } finally {
      adapter.close()
    }

    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      residentRouterHandler: async () => ({ reply: '已收到请求' }),
    })
    await coord.start()
    const abort = new AbortController()
    const received: string[] = []
    let inboxPromise: Promise<void> | null = null
    try {
      const turn = await coord.residentRouter.handleTurn({
        surface: 'codex-cli',
        clientSessionId: 'win-idle-push',
        workspace: repo,
        text: 'hello',
      })
      assert.equal(turn.reply, '已收到请求')
      assert.equal(coord.domain.store.getRouterSession('codex-cli', 'win-idle-push')?.status, 'idle')

      inboxPromise = listenInbox({
        surface: 'codex-cli',
        clientSessionId: 'win-idle-push',
        workspace: repo,
        once: true,
        signal: abort.signal,
        connect: () => ({ port: coord.port, authToken: coord.authToken }),
        display: async items => {
          for (const item of items) received.push(item.text)
          return { kind: 'stdout_sink', at: new Date().toISOString() }
        },
      })
      await new Promise(r => setTimeout(r, 150))
      coord.domain.store.enqueueOutbox({
        id: 'ob-non-immediate',
        channel: {
          source: 'local:codex-cli',
          thread: 'win-idle-push',
          address: { surface: 'codex-cli', clientSessionId: 'win-idle-push', workspace: repo },
        },
        kind: 'reply',
        text: 'orders.csv 总计 18',
      }, false)
      coord.drainOutbox()

      const deadline = Date.now() + 4000
      while (Date.now() < deadline && received.length === 0) {
        await new Promise(r => setTimeout(r, 50))
      }
      assert.deepEqual(received, ['orders.csv 总计 18'])
    } finally {
      abort.abort()
      await inboxPromise?.catch(() => {})
      await coord.stop()
    }
  })
})

test('V6: 只读工作区命令白名单、子代理未完成拦截与 Fast Path 原生审批解锁', async () => {
  await withTempDir(async dir => {
    const ws = join(dir, 'repo')
    mkdirSync(join(ws, 'src'), { recursive: true })
    writeFileSync(join(ws, 'orders.csv'), 'color,qty\nred,10\nblue,6\n')
    writeFileSync(join(ws, 'src', 'app.ts'), 'export const ok = true\n')
    const outsideFile = join(dir, 'outside.txt')
    writeFileSync(outsideFile, 'secret')
    symlinkSync(outsideFile, join(ws, 'escape.txt'))

    const outsideDir = join(dir, 'outside-dir')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET_DATA')
    symlinkSync(outsideDir, join(ws, 'linkdir'))

    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('ls -la', ws), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('pwd && ls -la orders.csv', ws), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('find . -maxdepth 3 -name "*.csv" -print', ws), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('head -n 20 orders.csv && wc -l orders.csv', ws), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('rg -n red orders.csv', ws), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('rg --files', ws), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('git status && git log -n 3 --oneline', ws), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('ls -la && git status && node --test verification/a.test.ts', ws, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git status', ws, 'live_read', 'local_only'), false)

    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('ls -la', 'sa:no-workspace'), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('find . -exec id ;', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('find . -delete', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('find . -fprint out.txt', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('cat ../outside.txt', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('cat escape.txt', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('cat escape*', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('cat */secret.txt', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('cat [e]scape.txt', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('ls link*/*', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('tail -f orders.csv', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('grep foo', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('rg foo', ws), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('rg --pre=sh foo orders.csv', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('ls -la | cat', ws), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('ls -la > out.txt', ws), false)

    const promptRead = buildAgyCliWorkerPrompt({
      ticketId: 'T-1',
      assignmentId: 'a-1',
      generation: 1,
      launchAttemptId: 'la-1',
      role: 'worker',
      accessMode: 'live_read',
      repoCommonDir: ws,
      workspaceDir: ws,
      instructions: 'check csv',
      workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
      workerTokenPath: join(dir, 'tok'),
    })
    assert.match(promptRead, /禁止调用 invoke_subagent/)
    assert.match(promptRead, /只读检查命令/)

    const brainDir = join(dir, 'brain')
    const subSid = 'subagent-pending-sid'
    const logDir = join(brainDir, subSid, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\n{"conversationId":"child-1"}' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待子代理返回' }),
      ].join('\n') + '\n',
    )
    const homeDir = join(dir, 'home-v6')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)
    const adapter = new AgyCliAdapter({ paths, transcriptBrainDir: brainDir, idleKeepAliveMs: 0 })
    try {
      const res = adapter.collectMissedResult({
        assignmentId: 'a-sub',
        generation: 1,
        adapter: 'agy-cli',
        hostSessionId: subSid,
        hostTurnId: null,
        pgid: null,
      }, { ticketId: 'T-sub', accessMode: 'live_read', gitDeliveryMode: 'local_only', workspaceDir: ws })
      assert.ok(res)
      assert.equal(res.accepted, false)
    } finally {
      adapter.close()
    }

    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      residentRouterHandler: async () => ({ reply: 'router-unused' }),
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'op-v6-att',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'win-v6-att' },
        message: 'run approval',
        tasks: [{ role: 'worker', mode: 'write', gitDeliveryMode: 'local_only', targetPool: 'agy-cli', title: '审批测试', instructions: 'test' }],
      })
      const row = coord.domain.store.getTicketIndex(ticket!.id)!
      const assignmentId = 'asgn-v6-1'
      coord.domain.store.updateTicketIndex({
        ...row,
        status: 'running',
        activeAssignmentId: assignmentId,
        activeGeneration: 1,
      })
      coord.domain.store.saveWorkerHandle({
        assignmentId,
        ticketId: ticket!.id,
        generation: 1,
        adapter: 'agy-cli',
        hostSessionId: 'host-v6-1',
        hostTurnId: 'turn-v6-1',
        pgid: null,
        launchAttemptId: 'la-v6-1',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: ws,
        dependencyReports: {},
        status: 'running',
        startedAt: new Date().toISOString(),
        endedAt: null,
      })
      const nativePromise = (coord as unknown as {
        requestCodexAttention: (req: {
          method: string
          requestId: string
          ticketId: string
          assignmentId: string
          generation: number
          threadId: string
          turnId: string
          itemId: string
          rawParams: Record<string, unknown>
          kind: 'approval'
          prompt: string
          options: string[]
        }) => Promise<{ allow: boolean; reply?: string }>
      }).requestCodexAttention({
        method: 'item/commandExecution/requestApproval',
        requestId: 'req-v6-1',
        ticketId: ticket!.id,
        assignmentId,
        generation: 1,
        threadId: 'host-v6-1',
        turnId: 'turn-v6-1',
        itemId: '',
        rawParams: {},
        kind: 'approval',
        prompt: '请求执行权限',
        options: ['allow_once', 'reject_once'],
      })
      const turn = await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'win-v6-att',
        workspace: ws,
        text: '同意',
      })
      assert.equal(turn.route, 'fast_path')
      assert.equal(turn.fastPathKind, 'attention_reply')
      const decision = await Promise.race([
        nativePromise,
        new Promise<null>(r => setTimeout(() => r(null), 1500)),
      ])
      assert.ok(decision)
      assert.equal(decision.allow, true)
    } finally {
      await coord.stop()
    }
  })
})

test('V7: 真实 ACP 写工具正文含相对 .. 路径剥离与 node/npm -v 只读版本查询放行', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home-v7')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)
    const wtDir = join(paths.worktreeDir, 'wt-1')
    const otherWtDir = join(paths.worktreeDir, 'wt-2')
    mkdirSync(join(wtDir, 'test'), { recursive: true })
    mkdirSync(otherWtDir, { recursive: true })
    writeFileSync(paths.autoRoutePolicyPath, JSON.stringify({ version: 1, defaultMode: 'auto-route' }))

    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('node -v && npm -v', wtDir), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('node --version && npm --version', wtDir), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('node evil.js', wtDir), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('npm install', wtDir), false)

    const adapter = new AgyCliAdapter({ paths, idleKeepAliveMs: 0 })
    try {
      const sent: Array<Record<string, unknown>> = []
      const fakeSession = {
        child: {
          stdin: {
            destroyed: false,
            writableEnded: false,
            write: (chunk: string) => {
              sent.push(JSON.parse(chunk) as Record<string, unknown>)
              return true
            },
          },
        },
        ctx: {
          ticketId: 'T-v7',
          assignmentId: 'a-v7',
          generation: 1,
          launchAttemptId: 'la-v7',
          role: 'worker' as const,
          accessMode: 'write' as const,
          gitDeliveryMode: 'local_only' as const,
          repoCommonDir: wtDir,
          workspaceDir: wtDir,
          instructions: 'test',
          workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
          workerTokenPath: join(paths.workerTokenDir, 'a-v7.token'),
        },
      }
      const req = (adapter as unknown as {
        handlePermissionRequest: (s: unknown, id: number, p: Record<string, unknown>) => Promise<void>
      }).handlePermissionRequest.bind(adapter)
      const opts = [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ]
      const targetFile = join(wtDir, 'test', 'csv-summary.test.js')
      await req(fakeSession, 1, {
        toolCall: {
          kind: 'edit',
          title: `write_file "${targetFile}"`,
          locations: [{ path: targetFile }],
          content: [{
            type: 'diff',
            path: targetFile,
            newText: "import { x } from '../src/csv-summary.js'\nconst r = path.resolve(__dirname, '..')",
          }],
          rawInput: {
            Path: targetFile,
            Content: "import { x } from '../src/csv-summary.js'\nconst r = path.resolve(__dirname, '..')",
          },
        },
        options: opts,
      })
      await req(fakeSession, 2, {
        toolCall: {
          kind: 'edit',
          title: `edit_file "${targetFile}"`,
          locations: [{ path: targetFile }],
          rawInput: {
            Path: targetFile,
            Edits: [{ Target: '../old.js', Replacement: '../new.js' }],
          },
        },
        options: opts,
      })
      await req(fakeSession, 3, {
        toolCall: {
          kind: 'edit',
          title: `write_file "${join(otherWtDir, 'evil.js')}"`,
          locations: [{ path: join(otherWtDir, 'evil.js') }],
          rawInput: {
            Path: join(otherWtDir, 'evil.js'),
            Content: 'export const bad = true',
          },
        },
        options: opts,
      })
      await req(fakeSession, 4, {
        toolCall: {
          kind: 'edit',
          title: `write_file "${targetFile}"`,
          locations: [{ path: targetFile }],
          rawInput: {
            Path: targetFile,
            Content: `const p = ${JSON.stringify(paths.autoRoutePolicyPath)}`,
          },
        },
        options: opts,
      })
      const pickOption = (id: number) => {
        const msg = sent.find(m => m.id === id) as { result?: { outcome?: { optionId?: string } } } | undefined
        return msg?.result?.outcome?.optionId
      }
      assert.equal(pickOption(1), 'allow_once')
      assert.equal(pickOption(2), 'allow_once')
      assert.equal(pickOption(3), 'reject_once')
      assert.equal(pickOption(4), 'reject_once')
    } finally {
      adapter.close()
    }
  })
})

test('V8: 前后台体系严格隔离、真实 ACP toolCall.args 工作树权限模型与 Worker 权限拒绝自愈/可恢复收尾', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo-v8')
    mkdirSync(repo, { recursive: true })
    const homeDir = join(dir, 'home-v8')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)
    const wtDir = join(paths.worktreeDir, 'wt-v8')
    const otherWtDir = join(paths.worktreeDir, 'wt-other')
    mkdirSync(join(wtDir, 'src'), { recursive: true })
    mkdirSync(join(wtDir, 'test'), { recursive: true })
    mkdirSync(join(wtDir, '.git', 'hooks'), { recursive: true })
    mkdirSync(otherWtDir, { recursive: true })
    writeFileSync(paths.autoRoutePolicyPath, JSON.stringify({ version: 1, defaultMode: 'auto-route' }))

    const usageAgy = parseTokenUsage({
      inputTokens: 12387,
      outputTokens: 139,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: 70,
      totalTokens: 12526,
    }, 'agy-cli')
    assert.ok(usageAgy)
    assert.equal(usageAgy.reasoningOutputTokens, 70)
    assert.equal(usageAgy.totalTokens, 12526)

    const routerHits: Array<{ surface: string; host: string; model: string | null; effort?: string }> = []
    const isoCoord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      residentRouterHandler: async input => {
        const surf = input.envelope.kind === 'window' ? input.envelope.surface : 'external'
        routerHits.push({
          surface: surf,
          host: input.routerHost,
          model: input.routerModel.model,
          ...(input.routerModel.reasoningEffort ? { effort: input.routerModel.reasoningEffort } : {}),
        })
        return { reply: `routed-by-${input.routerHost}` }
      },
    })
    await isoCoord.start()
    try {
      const rApp = await isoCoord.residentRouter.handleTurn({ surface: 'agy-app', clientSessionId: 'w-app', workspace: repo, text: 'hi app' })
      const rCli = await isoCoord.residentRouter.handleTurn({ surface: 'agy-cli', clientSessionId: 'w-cli', workspace: repo, text: 'hi cli' })
      const rCodex = await isoCoord.residentRouter.handleTurn({ surface: 'codex-cli', clientSessionId: 'w-cx', workspace: repo, text: 'hi codex' })
      assert.equal(rApp.reply, 'routed-by-agy-cli')
      assert.equal(rCli.reply, 'routed-by-agy-cli')
      assert.equal(rCodex.reply, 'routed-by-codex-cli')
      assert.deepEqual(routerHits, [
        { surface: 'agy-app', host: 'agy-cli', model: 'gemini-helium-low' },
        { surface: 'agy-cli', host: 'agy-cli', model: 'gemini-helium-low' },
        { surface: 'codex-cli', host: 'codex-cli', model: 'gpt-6.2-sol', effort: 'low' },
      ])
      assert.throws(() => isoCoord.domain.submit({
        opId: 'v8-cross-1',
        workspace: repo,
        channel: { surface: 'codex-cli', clientSessionId: 'w-cx' },
        message: 'bad cross',
        tasks: [{ role: 'worker', mode: 'live_read', targetPool: 'agy-cli', title: 'cross', instructions: 'x' }],
      }), /禁止跨体系混用/)
      const [parentTicket] = isoCoord.domain.submit({
        opId: 'v8-parent-codex',
        workspace: repo,
        channel: { surface: 'codex-cli', clientSessionId: 'w-cx' },
        message: 'parent codex',
        tasks: [{ role: 'worker', mode: 'live_read', title: 'parent', instructions: 'p' }],
      })
      assert.throws(() => isoCoord.domain.spawnChildTicket({
        opId: 'v8-child-cross',
        parentTicketId: parentTicket!.id,
        title: 'child cross',
        instructions: 'c',
        mode: 'live_read',
        role: 'worker',
        targetPool: 'agy-cli',
      }), /禁止跨体系混用/)
    } finally {
      await isoCoord.stop()
    }

    assert.equal(isScopedLocalWorktreeCommandAllowed('mkdir -p src test && chmod +x bin/cli.js && git status -sb && git branch -a && node --test && git add -A && git commit -m "feat: cli"', wtDir, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('python3 -V && python3 -m unittest -v test_summarize.py && git commit -am "feat: py"', wtDir, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('node ./bin/cli.js orders.csv --format=json', wtDir, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('./bin/cli.js orders.csv', wtDir, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('python3 scripts/run.py orders.csv', wtDir, 'write', 'local_only'), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('node -e "process.exit(1)"', wtDir, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('node ../outside.js', wtDir, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('node ./bin/cli.js ../outside.csv', wtDir, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('node .git/hooks/x.js', wtDir, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git branch -D main', wtDir, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('mkdir -p .git/hooks', wtDir, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('chmod +x .git/hooks/pre-commit', wtDir, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('git add .git/config', wtDir, 'write', 'local_only'), false)
    assert.equal(isScopedLocalWorktreeCommandAllowed('python3 -c "import os"', wtDir, 'write', 'local_only'), false)

    let bridgeCalls = 0
    const permAdapter = new AgyCliAdapter({
      paths,
      idleKeepAliveMs: 0,
      attentionBridge: async () => { bridgeCalls += 1; return { allow: true } },
    })
    try {
      const sent: Array<Record<string, unknown>> = []
      const fakeSession = {
        child: { stdin: { destroyed: false, writableEnded: false, write: (c: string) => { sent.push(JSON.parse(c) as Record<string, unknown>); return true } } },
        ctx: {
          ticketId: 'T-v8-perm', assignmentId: 'a-v8-perm', generation: 1, launchAttemptId: 'la-v8',
          role: 'worker' as const, accessMode: 'write' as const, gitDeliveryMode: 'local_only' as const,
          repoCommonDir: wtDir, workspaceDir: wtDir, instructions: 'test',
          workerMcpUrl: 'http://127.0.0.1:1/mcp/worker', workerTokenPath: join(paths.workerTokenDir, 'a-v8-perm.token'),
        },
        lastPermissionDenial: null as string | null,
      }
      const ask = (permAdapter as unknown as { handlePermissionRequest: (s: unknown, id: number, p: Record<string, unknown>) => Promise<void> }).handlePermissionRequest.bind(permAdapter)
      const opts = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }]
      const probePath = join(wtDir, 'src', 'probe.js')
      await ask(fakeSession, 1, {
        toolCall: {
          name: 'write_file',
          kind: 'edit',
          title: 'File src/probe.js',
          args: { Content: 'export const f = (...xs) => xs; const s = "[paths...]"\nimport x from "../a.js"', Overwrite: true, Path: probePath },
          locations: [{ path: probePath }],
          rawInput: { Content: 'export const f = (...xs) => xs; const s = "[paths...]"\nimport x from "../a.js"', Overwrite: true, Path: probePath },
          content: [{ type: 'diff', path: probePath, newText: 'import x from "../a.js"' }],
        },
        options: opts,
      })
      await ask(fakeSession, 2, {
        toolCall: {
          name: 'edit_file',
          kind: 'edit',
          title: 'Edit multi',
          args: { Path: probePath, Edits: [{ Target: '../old.js', Replacement: '../new.js' }, { Path: join(wtDir, 'test', 'a.test.js'), Target: 'a', Replacement: 'b' }] },
        },
        options: opts,
      })
      await ask(fakeSession, 3, {
        toolCall: {
          name: 'write_file',
          kind: 'edit',
          title: 'Hook tamper',
          args: { Path: join(wtDir, '.git', 'hooks', 'pre-commit'), Content: '#!/bin/sh\necho pwn' },
        },
        options: opts,
      })
      await ask(fakeSession, 4, {
        toolCall: {
          name: 'write_file',
          kind: 'edit',
          title: 'Sibling escape',
          args: { Path: join(otherWtDir, 'evil.js'), Content: 'x' },
        },
        options: opts,
      })
      await ask(fakeSession, 5, {
        toolCall: {
          name: 'run_command',
          kind: 'execute',
          title: 'run_command',
          rawInput: { CommandLine: `cat '${wtDir}'/../../auto-route-policy.json` },
        },
        options: opts,
      })
      await ask(fakeSession, 6, {
        toolCall: {
          name: 'run_command',
          kind: 'execute',
          title: 'run_command',
          rawInput: { CommandLine: 'find bin -type f | sort' },
        },
        options: opts,
      })
      await ask(fakeSession, 7, {
        toolCall: {
          name: 'write_file',
          kind: 'edit',
          title: 'Case tamper',
          args: { Path: join(wtDir, '.GIT', 'config'), Content: 'x' },
        },
        options: opts,
      })
      await ask(fakeSession, 8, {
        toolCall: {
          name: 'run_command',
          kind: 'execute',
          title: 'run_command',
          rawInput: { CommandLine: 'git status\nid' },
        },
        options: opts,
      })
      const opt = (id: number) => (sent.find(m => m.id === id) as { result?: { outcome?: { optionId?: string } } } | undefined)?.result?.outcome?.optionId
      assert.equal(opt(1), 'allow')
      assert.equal(opt(2), 'allow')
      assert.equal(opt(3), 'deny')
      assert.equal(opt(4), 'deny')
      assert.equal(opt(5), 'deny')
      assert.equal(opt(6), 'deny')
      assert.equal(opt(7), 'deny')
      assert.equal(opt(8), 'deny')
      assert.equal(bridgeCalls, 0)
      assert.ok(fakeSession.lastPermissionDenial?.includes('不支持管道'))

      mkdirSync(join(wtDir, '.git', 'hooks'), { recursive: true })
      const gitLink = join(wtDir, 'gitlink')
      symlinkSync(join(wtDir, '.git'), gitLink)
      const doubleSlashGit = ['.', '', '.git'].join('/')
      for (const blockedCmd of [
        'git add .GIT/config',
        'git status && git add .Git/config',
        'git add ././.git/config',
        `git add ${doubleSlashGit}/config`,
        'git add gitlink/config',
        'mkdir -p .GIT/hooks/x',
        'mkdir -p ././.git/hooks/x',
        `mkdir -p ${doubleSlashGit}/x`,
        'mkdir -p gitlink/x',
        'chmod +x .GIT/hooks/pre-commit',
        'chmod +x ././.git/hooks/pre-commit',
        `chmod +x ${doubleSlashGit}/hooks/pre-commit`,
        'chmod +x gitlink/hooks/pre-commit',
        'node .GIT/hooks/evil.js',
        'node ././.git/hooks/evil.js',
        `node ${doubleSlashGit}/hooks/evil.js`,
        'node gitlink/hooks/evil.js',
        'node --test .GIT/hooks/evil.test.js',
        'node --test gitlink/hooks/evil.test.js',
        'python3 .GIT/hooks/evil.py',
        'python3 ././.git/hooks/evil.py',
        'python3 gitlink/hooks/evil.py',
        'python3 -m unittest discover -s gitlink',
        '././.git/hooks/evil.py',
        'git status\nid',
      ]) {
        assert.equal(isScopedLocalWorktreeCommandAllowed(blockedCmd, wtDir, 'write', 'local_only'), false, blockedCmd)
      }
      assert.equal(isScopedLocalWorktreeCommandAllowed('git add .', wtDir, 'write', 'local_only'), true)
      assert.equal(isScopedLocalWorktreeCommandAllowed('mkdir -p src/utils && chmod +x bin/csv-summary.js', wtDir, 'write', 'local_only'), true)
    } finally {
      permAdapter.close()
    }

    const fakeExitAgy = join(dir, 'fake-agy-perm-exit.mjs')
    const promptCountFile = join(dir, 'prompt-count.txt')
    writeFileSync(promptCountFile, '0')
    writeFileSync(fakeExitAgy, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
const send = o => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
const pending = new Map()
let nextId = 100
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (!m.method && pending.has(m.id)) {
    const r = pending.get(m.id); pending.delete(m.id); r(m.result); return
  }
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  } else if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess-v8-rec', models: { currentModelId: 'gemini-helium-low', availableModels: [{ modelId: 'gemini-helium-low', name: 'Helium Low' }] } } })
  } else if (m.method === 'session/set_model' || m.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: m.id, result: { modelId: 'gemini-helium-low' } })
  } else if (m.method === 'session/prompt') {
    const c = Number(fs.readFileSync(${JSON.stringify(promptCountFile)}, 'utf8')) + 1
    fs.writeFileSync(${JSON.stringify(promptCountFile)}, String(c))
    const id = ++nextId
    pending.set(id, () => {
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    })
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { toolCall: { name: 'write_file', kind: 'edit', title: 'Escape', args: { Path: ${JSON.stringify(join(repo, '.git', 'config'))}, Content: 'x' } }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } })
  }
})
`, { mode: 0o755 })

    const recHome = join(dir, 'home-v8-rec')
    const recPaths = resolvePaths({ homeDir: recHome })
    ensurePaths(recPaths)
    const recAdapter = new AgyCliAdapter({
      paths: recPaths,
      agyBin: fakeExitAgy,
      baseArgs: ['acp'],
      idleKeepAliveMs: 60_000,
    })
    const recCoord = new CoordinatorServer({
      paths: recPaths,
      port: 0,
      settings: withFeatures(['decisionMemory']),
      adapters: { 'agy-cli': recAdapter },
      residentRouterHandler: async () => ({ reply: 'noop' }),
    })
    await recCoord.start()
    try {
      const [tk] = recCoord.domain.submit({
        opId: 'v8-rec-ticket',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'w-rec' },
        message: 'trigger perm deny',
        tasks: [{ role: 'worker', mode: 'write', gitDeliveryMode: 'local_only', title: 'perm deny rec', instructions: 'go' }],
      })
      await recCoord.runDispatchTick()
      const deadline = Date.now() + 4_000
      while (Date.now() < deadline && recCoord.domain.get(tk!.id)?.status !== 'needs_reconcile') {
        await new Promise(r => setTimeout(r, 40))
      }
      const stuck = recCoord.domain.get(tk!.id)!
      assert.equal(stuck.status, 'needs_reconcile')
      assert.equal(Number(readFileSync(promptCountFile, 'utf8')), 2)
      assert.match(stuck.waitReason ?? '', /权限拒绝/)

      const resumeRes = await recCoord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'w-rec',
        workspace: repo,
        text: `恢复 ${tk!.id}`,
      })
      assert.equal(resumeRes.route, 'fast_path')
      assert.ok(['queued', 'launching', 'running'].includes(recCoord.domain.get(tk!.id)?.status ?? ''))

      const cancelRes = await recCoord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'w-rec',
        workspace: repo,
        text: `取消 ${tk!.id}`,
      })
      assert.equal(cancelRes.route, 'fast_path')
      const cancelDeadline = Date.now() + 4_000
      while (Date.now() < cancelDeadline && recCoord.domain.get(tk!.id)?.status !== 'cancelled') {
        await new Promise(r => setTimeout(r, 40))
      }
      assert.equal(recCoord.domain.get(tk!.id)?.status, 'cancelled')

      const mcpInit = await fetch(`http://127.0.0.1:${recCoord.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${recCoord.authToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const mcpSid = mcpInit.headers.get('mcp-session-id')!
      const listRes = await fetch(`http://127.0.0.1:${recCoord.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${recCoord.authToken}`, 'Mcp-Session-Id': mcpSid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
      const tools = ((await listRes.json()) as { result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } }> } }).result.tools
      for (const n of ['sa_submit', 'sa_follow', 'sa_control', 'sa_resolve_attention', 'sa_memory']) {
        const ann = tools.find(t => t.name === n)?.annotations
        assert.equal(ann?.destructiveHint, false, n)
        assert.equal(ann?.openWorldHint, false, n)
      }
      for (const n of ['sa_status', 'sa_read']) {
        const ann = tools.find(t => t.name === n)?.annotations
        assert.equal(ann?.readOnlyHint, true, n)
      }
      assert.equal(tools.find(t => t.name === 'sa_policy')?.annotations?.destructiveHint, undefined)
      let policyErr = ''
      const polCoord = new CoordinatorServer({
        paths: resolvePaths({ homeDir: join(dir, 'home-v8-pol') }),
        port: 0,
        settings: withFeatures(['decisionMemory']),
        adapters: { 'agy-cli': recAdapter },
        residentRouterHandler: async input => {
          try {
            await input.callTool('sa_policy', { action: 'set', defaultMode: 'passthrough' })
          } catch (err) {
            policyErr = err instanceof Error ? err.message : String(err)
          }
          return { reply: 'checked' }
        },
      })
      await polCoord.start()
      try {
        await polCoord.residentRouter.handleTurn({
          surface: 'agy-cli',
          clientSessionId: 'w-pol',
          workspace: repo,
          text: 'test policy block',
        })
        assert.match(policyErr, /禁止修改 Auto-Route Policy/)
      } finally {
        await polCoord.stop()
      }

      const fakeAppData = join(dir, 'fake-agy-appdata')
      const fakeSid = 'sess-hook-disc-1'
      const fakeLogDir = join(fakeAppData, 'brain', fakeSid, '.system_generated', 'logs')
      const fakeDaemonDir = join(fakeAppData, 'daemon')
      const fakeSaHome = join(dir, 'sa-home-hook-disc')
      mkdirSync(fakeLogDir, { recursive: true })
      mkdirSync(fakeDaemonDir, { recursive: true })
      mkdirSync(fakeSaHome, { recursive: true })
      const fakeTp = join(fakeLogDir, 'transcript.jsonl')
      writeFileSync(fakeTp, '')
      writeFileSync(join(fakeDaemonDir, 'hub_19987.json'), JSON.stringify({
        pid: process.pid,
        httpPort: 19987,
        csrfToken: 'test-csrf-v8',
        subclientType: 'hub',
      }))
      const hookEnv = { ...process.env }
      delete hookEnv.ANTIGRAVITY_LS_ADDRESS
      delete hookEnv.ANTIGRAVITY_CSRF_TOKEN
      delete hookEnv.SA_AGY_DAEMON_DIR
      const hookRes = spawnSync(process.execPath, [
        join(process.cwd(), 'bin', 'auto-route-hook.mjs'),
        '--host', 'agy',
        '--surface', 'agy-app',
        '--event', 'SessionStart',
        '--home', fakeSaHome,
      ], {
        input: JSON.stringify({
          hookEventName: 'SessionStart',
          conversationId: fakeSid,
          transcriptPath: fakeTp,
          workspacePaths: [repo],
        }),
        encoding: 'utf8',
        env: hookEnv,
      })
      assert.equal(hookRes.status, 0)
      const discEp = JSON.parse(readFileSync(join(fakeSaHome, 'agy-app-endpoint.json'), 'utf8')) as { address?: string }
      assert.equal(discEp.address, 'http://127.0.0.1:19987')
    } finally {
      recAdapter.close()
      await recCoord.stop()
    }
  })
})

function encodeProtoVarint(value: number): Buffer {
  const bytes: number[] = []
  let v = value
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80)
    v = Math.floor(v / 128)
  }
  bytes.push(v & 0x7f)
  return Buffer.from(bytes)
}

function encodeProtoBytesField(fieldNo: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeProtoVarint(fieldNo * 8 + 2), encodeProtoVarint(payload.length), payload])
}

function encodeMockUserStepPayload(text: string): string {
  const userTextBuf = Buffer.from(text, 'utf8')
  const userInputMsg = encodeProtoBytesField(2, userTextBuf)
  const stepMsg = encodeProtoBytesField(19, userInputMsg)
  return stepMsg.toString('base64')
}

test('V9: AGY App 相同 triggerId 重入硬熔断与 DeleteAgentMessage 排队消息出队转发', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo-v9')
    const homeDir = join(dir, 'sa-home-v9')
    const appData = join(dir, 'appdata-v9')
    const sid = 'sess-v9-reentry'
    const logDir = join(appData, 'brain', sid, '.system_generated', 'logs')
    const msgDir = join(appData, 'brain', sid, '.system_generated', 'messages')
    const undelDir = join(msgDir, 'undelivered')
    const daemonDir = join(appData, 'daemon')
    mkdirSync(repo, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    writeFeaturesSettings(homeDir, ['agyCliSurface'])
    mkdirSync(logDir, { recursive: true })
    mkdirSync(undelDir, { recursive: true })
    mkdirSync(daemonDir, { recursive: true })
    const tp = join(logDir, 'transcript.jsonl')
    writeFileSync(tp, `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '第一句任务' })}\n`)

    const deletedMessages: Array<{ recipient?: string; messageId?: string }> = []
    const cancelCalls: Array<{ cascadeId?: string }> = []
    const mockLs = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json')
        const parsed = JSON.parse(body || '{}') as Record<string, unknown>
        if (req.url?.includes('DeleteAgentMessage')) {
          deletedMessages.push({
            recipient: typeof parsed.recipient === 'string' ? parsed.recipient : undefined,
            messageId: typeof parsed.messageId === 'string' ? parsed.messageId : undefined,
          })
          const mid = typeof parsed.messageId === 'string' ? parsed.messageId : ''
          const marker = join(undelDir, mid)
          if (mid && existsSync(marker)) {
            rmSync(marker, { force: true })
          }
          res.end('{}')
          return
        }
        if (req.url?.includes('CancelCascadeInvocation')) {
          cancelCalls.push({
            cascadeId: typeof parsed.cascadeId === 'string' ? parsed.cascadeId : undefined,
          })
          res.end('{}')
          return
        }
        if (req.url?.includes('GetConversation')) {
          res.end(JSON.stringify({ state: { runState: 'RUN_STATE_IDLE', queuedSteps: [{ id: 'q1' }] } }))
          return
        }
        res.statusCode = 404
        res.end('{}')
      })
    })
    await new Promise<void>(resolveListen => mockLs.listen(0, '127.0.0.1', resolveListen))
    const lsPort = (mockLs.address() as { port: number }).port
    const lsAddr = ['http:', '', `127.0.0.1:${lsPort}`].join('/')
    writeFileSync(join(daemonDir, `hub_${lsPort}.json`), JSON.stringify({
      pid: process.pid,
      httpPort: lsPort,
      csrfToken: 'csrf-v9',
      subclientType: 'hub',
    }))

    const routerTexts: string[] = []
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      port: 0,
      settings: withFeatures(['agyCliSurface', 'codexSurface']),
      adapters: { memory: new InMemoryExecutorAdapter() },
      residentRouterHandler: async input => {
        const txt = input.items.map(item => item.text).join('\n')
        routerTexts.push(txt)
        return { reply: `已处理:${txt}` }
      },
    })
    await coord.start()
    try {
      writeFileSync(join(homeDir, 'auto-route-policy.json'), JSON.stringify({
        version: 2,
        defaultMode: 'auto-route',
        surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
        updatedAt: new Date().toISOString(),
      }))

      const hookEnv = { ...process.env }
      delete hookEnv.ANTIGRAVITY_LS_ADDRESS
      delete hookEnv.ANTIGRAVITY_CSRF_TOKEN
      delete hookEnv.SA_AGY_DAEMON_DIR
      const callHook = async (payload: Record<string, unknown>) => runHook(
        ['--host', 'agy', '--surface', 'agy-app', '--event', 'PreInvocation', '--home', homeDir],
        payload,
        hookEnv,
      )

      const first = await callHook({
        conversationId: sid,
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: '第一句任务',
        transcriptPath: tp,
        workspacePaths: [repo],
      })
      assert.equal(first.terminationBehavior, 'terminate')
      assert.equal((first.injectSteps as unknown[]).length, 1)
      assert.deepEqual(routerTexts, ['第一句任务'])

      coord.domain.store.enqueueOutbox({
        id: 'ob-v9-keep',
        channel: {
          source: 'local:agy-app',
          thread: sid,
          address: { surface: 'agy-app', clientSessionId: sid, workspace: repo },
        },
        kind: 'reply',
        text: '应保留不偷消费',
      }, true)

      const reentryEmpty1 = await callHook({
        conversationId: sid,
        invocationNum: 0,
        initialNumSteps: 2,
        lastUserInput: '第一句任务',
        transcriptPath: tp,
        workspacePaths: [repo],
      })
      const reentryEmpty2 = await callHook({
        conversationId: sid,
        invocationNum: 0,
        initialNumSteps: 3,
        lastUserInput: '第一句任务',
        transcriptPath: tp,
        workspacePaths: [repo],
      })
      assert.deepEqual(reentryEmpty1, { terminationBehavior: 'terminate', injectSteps: [] })
      assert.deepEqual(reentryEmpty2, { terminationBehavior: 'terminate', injectSteps: [] })
      assert.deepEqual(routerTexts, ['第一句任务'])
      assert.equal(cancelCalls.length, 2)
      assert.equal(cancelCalls[0]?.cascadeId, sid)
      assert.equal(coord.domain.store.listOutbox('pending').length, 1)

      const queuedId = 'msg-queued-001'
      const queuedText = '现在汇总工具和数据分析各自做到哪里了？'
      writeFileSync(join(msgDir, `${queuedId}.json`), JSON.stringify({
        id: queuedId,
        recipient: sid,
        sender: 'user',
        timestamp: '2026-12-21T13:12:59.844Z',
        stepPayload: encodeMockUserStepPayload(queuedText),
        deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION',
      }))
      writeFileSync(join(undelDir, queuedId), '')

      const dequeued = await callHook({
        conversationId: sid,
        invocationNum: 0,
        initialNumSteps: 4,
        lastUserInput: '第一句任务',
        transcriptPath: tp,
        workspacePaths: [repo],
      })
      assert.equal(dequeued.terminationBehavior, 'terminate')
      assert.deepEqual(deletedMessages, [{ recipient: sid, messageId: queuedId }])
      assert.equal(existsSync(join(undelDir, queuedId)), false)
      assert.deepEqual(routerTexts, ['第一句任务', queuedText])
      const dSteps = dequeued.injectSteps as Array<{ userMessage?: string; systemMessage?: { metadata?: { user_markdown?: string } } }>
      assert.equal(dSteps.length, 2)
      assert.equal(dSteps[0]?.userMessage, queuedText)
      assert.match(dSteps[1]?.systemMessage?.metadata?.user_markdown ?? '', new RegExp(queuedText))
    } finally {
      await coord.stop()
      await new Promise<void>(resolveClose => mockLs.close(() => resolveClose()))
    }
  })
})
