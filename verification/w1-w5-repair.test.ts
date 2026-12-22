/** @author Pjh */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { AgyAppAdapter } from '../src/adapters/agy-app.ts'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings, type RoleModel } from '../src/contracts.ts'
import { getDeliveryAudit } from '../src/delivery-audit.ts'
import { ackOutboxBatchWithIsolation } from '../src/delivery-ledger.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { ingestLocalSource } from '../src/local-source.ts'
import { selectRoleModel } from '../src/model-router.ts'
import { resolvePaths } from '../src/paths.ts'

const exec = promisify(execFile)
const CLI_BIN = resolve('bin/super-agent.mjs')

function makeTempDir(prefix = 'sa-w1-w5-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeClock(start = Date.parse('2026-12-14T10:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(++ms).toISOString(),
    nowMs: () => ms,
    advanceMs: (delta: number) => { ms += delta },
  }
}

function makeSettings(overrides?: {
  maxPerPool?: number
  agyCliWorker?: RoleModel
}): HostRoutingSettings {
  const maxWorkers = overrides?.maxPerPool ?? 8
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers },
      'agy-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
        maxWorkers,
        roles: {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
          ...(overrides?.agyCliWorker ? { worker: overrides.agyCliWorker } : {}),
        },
      },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers },
    },
  }
}

test('W1 第一批：不可变 Mandate、Thread 生命周期、Assessment 授权来源与父子 Join', async t => {
  const dir = makeTempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const work = join(dir, 'repo')
  const workRo = join(dir, 'repo-ro')
  mkdirSync(work, { recursive: true })
  mkdirSync(workRo, { recursive: true })
  const server = new CoordinatorServer({
    paths: resolvePaths({ homeDir: join(dir, 'home') }),
    settings: makeSettings(),
    adapters: { memory: new InMemoryExecutorAdapter() },
  })
  const port = await server.start()
  t.after(() => server.stop())
  const { domain } = server
  const adapter = server['adapters'].memory as InMemoryExecutorAdapter

  const [ro] = domain.submit({
    opId: 'w1-ro',
    workspace: workRo,
    channel: { surface: 'codex-cli', clientSessionId: 'w1-s' },
    message: '只读分析',
    tasks: [{ title: '只读分析', instructions: '只读分析', mode: 'live_read', role: 'worker' }],
  })
  assert.throws(() => domain.follow({ opId: 'w1-bad-follow', id: ro!.id, text: '改为写入', mode: 'write' }), /超出原工单授权/)
  assert.equal(domain.store.tickets.get(ro!.coreId)?.mandate.scope, 'live_read')
  const escalated = domain.escalateFollow({
    opId: 'w1-esc',
    id: ro!.id,
    text: '授权写入',
    mode: 'write',
    channel: { surface: 'codex-cli', clientSessionId: 'w1-s' },
  })
  assert.notEqual(escalated.ticket.id, ro!.id)
  assert.equal(escalated.ticket.mode, 'write')
  assert.equal(domain.store.tickets.get(ro!.coreId)?.mandate.scope, 'live_read')

  const [tracked] = domain.submit({
    opId: 'w1-tracked',
    workspace: work,
    channel: { surface: 'codex-cli', clientSessionId: 'w1-s' },
    message: '跟踪 PR',
    tasks: [{ title: '跟踪 PR', instructions: '跟踪 PR', mode: 'live_read', role: 'worker' }],
  })
  domain.subscribeThread({ opId: 'sub-track', ticketId: tracked!.id, thread: 'github:org/repo#10', trackLifecycle: true })
  domain.subscribeThread({ opId: 'sub-notrack', ticketId: tracked!.id, thread: 'github:org/repo#11', trackLifecycle: false })
  domain.subscribeThread({ opId: 'sub-ctx', ticketId: tracked!.id, thread: 'github:org/repo#12', contextOnly: true })
  await server.runDispatchTick()
  const runningTracked = domain.get(tracked!.id)!
  assert.equal(runningTracked.status, 'running', `tracked status=${runningTracked.status} waitReason=${runningTracked.waitReason}`)
  adapter.markExited(runningTracked.assignmentId!)
  const ready = await domain.complete(runningTracked.id, {
    assignmentId: runningTracked.assignmentId!,
    generation: runningTracked.generation,
    requirementsVersion: runningTracked.requirementsVersion,
    accepted: true,
    summary: 'ready',
  }, adapter)
  assert.equal(ready.status, 'waiting')

  const lcRes = await fetch(`http://127.0.0.1:${port}/threads/lifecycle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server['authToken']}` },
    body: JSON.stringify({ opId: 'lc-1', thread: 'github:org/repo#10', action: 'closed', outcome: 'merged' }),
  })
  assert.equal(lcRes.status, 200)
  assert.equal(domain.get(tracked!.id)?.status, 'completed')

  const [parentOk] = domain.submit({
    opId: 'w1-p-ok',
    workspace: work,
    channel: { surface: 'codex-cli', clientSessionId: 'w1-s' },
    message: '父单',
    tasks: [{ title: '父单', instructions: '父单', mode: 'live_read', role: 'worker' }],
  })
  const childOk = domain.spawnChildTicket({
    opId: 'w1-c-ok', parentTicketId: parentOk!.id, title: '子单', instructions: '子单', mode: 'live_read',
  })
  await server.runDispatchTick()
  const pRun = domain.get(parentOk!.id)!
  const cRun = domain.get(childOk.id)!
  adapter.markExited(pRun.assignmentId!)
  const pWaiting = await domain.complete(pRun.id, {
    assignmentId: pRun.assignmentId!, generation: pRun.generation, requirementsVersion: pRun.requirementsVersion,
    accepted: true, summary: 'parent ready',
  }, adapter)
  assert.equal(pWaiting.status, 'verifying')
  adapter.markExited(cRun.assignmentId!)
  await domain.complete(cRun.id, {
    assignmentId: cRun.assignmentId!, generation: cRun.generation, requirementsVersion: cRun.requirementsVersion,
    accepted: true, summary: 'child ready',
  }, adapter)
  await server.runDispatchTick()
  assert.equal(domain.get(parentOk!.id)?.status, 'completed')

  const [parentFail] = domain.submit({
    opId: 'w1-p-fail',
    workspace: work,
    channel: { surface: 'codex-cli', clientSessionId: 'w1-s' },
    message: '父单失败子单',
    tasks: [{ title: '父单2', instructions: '父单2', mode: 'live_read', role: 'worker' }],
  })
  const childFail = domain.spawnChildTicket({
    opId: 'w1-c-fail', parentTicketId: parentFail!.id, title: '子单2', instructions: '子单2', mode: 'live_read',
  })
  await server.runDispatchTick()
  const pfRun = domain.get(parentFail!.id)!
  const cfRun = domain.get(childFail.id)!
  adapter.markExited(cfRun.assignmentId!)
  domain.fail(cfRun.id, 'child failed', cfRun.assignmentId!, cfRun.generation)
  adapter.markExited(pfRun.assignmentId!)
  const pfAfter = await domain.complete(pfRun.id, {
    assignmentId: pfRun.assignmentId!, generation: pfRun.generation, requirementsVersion: pfRun.requirementsVersion,
    accepted: true, summary: 'parent ready despite child fail',
  }, adapter)
  assert.equal(pfAfter.status, 'needs_reconcile')
})

test('W2 第二批：空闲 CI precheck 单次 Watchdog 自动调度、撤回不建单、混批只重评有效 Trigger', async t => {
  const dir = makeTempDir('sa-w2-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rawWork = join(dir, 'repo')
  mkdirSync(rawWork, { recursive: true })
  const work = realpathSync(rawWork)
  const w2Settings: HostRoutingSettings = {
    ...makeSettings(),
    sources: {
      enabled: true,
      targets: [],
      local: [{
        kind: 'ci',
        instance: 'ci.local',
        account: 'bot',
        workspace: work,
        allowedAuthors: ['ci-bot'],
        precheck: true,
      }],
    },
  }
  const server = new CoordinatorServer({
    paths: resolvePaths({ homeDir: join(dir, 'home') }),
    settings: w2Settings,
    adapters: { memory: new InMemoryExecutorAdapter() },
  })
  await server.start()
  t.after(() => server.stop())
  const { domain } = server

  domain.store.upsertRouterSession({
    surface: 'codex-cli',
    clientSessionId: 'ci-s',
    workspaceDir: work,
    status: 'idle',
    transcriptPath: null,
    title: 'ci',
    baselineUsage: null,
    tokenUsage: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })

  const r1 = ingestLocalSource(domain, {
    source: 'ci', instance: 'ci.local', account: 'bot', workspace: work,
    actorId: 'ci-bot', eventId: 'ci-ev-1', thread: 'ci:pipe-1', text: 'build failed',
    precheck: true, precheckChannel: { surface: 'codex-cli', clientSessionId: 'ci-s' },
  })
  assert.ok(r1)
  await server.runWatchdogTick()
  await server.runDispatchTick()
  const evalTickets = domain.list({ all: true }).filter(tk => tk.role === 'router')
  assert.equal(evalTickets.length, 1)
  assert.equal(domain.store.tickets.get(evalTickets[0]!.coreId)?.mandate.strength, 'inferred')

  const r2 = ingestLocalSource(domain, {
    source: 'ci', instance: 'ci.local', account: 'bot', workspace: work,
    actorId: 'ci-bot', eventId: 'ci-ev-2', thread: 'ci:pipe-2', text: 'flaky failed',
    precheck: true, precheckChannel: { surface: 'codex-cli', clientSessionId: 'ci-s' },
  })
  ingestLocalSource(domain, {
    source: 'ci', instance: 'ci.local', account: 'bot', workspace: work,
    actorId: 'ci-bot', eventId: 'ci-ev-2', thread: 'ci:pipe-2', text: 'retracted', retracted: true,
  })
  await server.runWatchdogTick()
  await server.runDispatchTick()
  const pipe2Eval = domain.list({ all: true }).filter(tk => tk.title.includes(r2!.threadKey))
  assert.equal(pipe2Eval.length, 0)

  const rMix = ingestLocalSource(domain, {
    source: 'ci', instance: 'ci.local', account: 'bot', workspace: work,
    actorId: 'ci-bot', eventId: 'ci-mix-1', thread: 'ci:pipe-mix', text: 'job-1 failed',
    precheck: true, precheckChannel: { surface: 'codex-cli', clientSessionId: 'ci-s' },
  })
  ingestLocalSource(domain, {
    source: 'ci', instance: 'ci.local', account: 'bot', workspace: work,
    actorId: 'ci-bot', eventId: 'ci-mix-2', thread: 'ci:pipe-mix', text: 'job-2 failed',
    precheck: true, precheckChannel: { surface: 'codex-cli', clientSessionId: 'ci-s' },
  })
  ingestLocalSource(domain, {
    source: 'ci', instance: 'ci.local', account: 'bot', workspace: work,
    actorId: 'ci-bot', eventId: 'ci-mix-1', thread: 'ci:pipe-mix', text: 'retracted', retracted: true,
  })
  await server.runWatchdogTick()
  await server.runDispatchTick()
  await server.runWatchdogTick()
  await server.runDispatchTick()
  const mixTickets = domain.list({ all: true }).filter(tk => tk.title.includes(rMix!.threadKey))
  assert.equal(mixTickets.length, 1)
  assert.ok(!mixTickets[0]!.instructions.includes('job-1 failed'))
  assert.ok(mixTickets[0]!.instructions.includes('job-2 failed'))
})

test('W3 第三批：AGY CLI 跨 chunk 429、非 429 异步错误、模型拒绝非静默、只读漏报补收、Attention 权限与 AGY App 无硬停止不换代', async t => {
  const dir = makeTempDir('sa-w3-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const paths = resolvePaths({ homeDir: join(dir, 'home') })
  const work = join(dir, 'repo')
  const brainDir = join(dir, 'brain')
  mkdirSync(work, { recursive: true })
  mkdirSync(brainDir, { recursive: true })

  const mockBin = join(dir, 'mock-agy.mjs')
  const permLog = join(dir, 'perm-log.json')
  writeFileSync(mockBin, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
let nextId = 100
const waitResp = new Map()
const callClient = (method, params) => new Promise(resolve => {
  const id = ++nextId
  waitResp.set(id, resolve)
  send({ jsonrpc: '2.0', id, method, params })
})
rl.on('line', async line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (!msg.method && typeof msg.id === 'number' && waitResp.has(msg.id)) {
    const r = waitResp.get(msg.id); waitResp.delete(msg.id); r(msg.result); return
  }
  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return }
  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-w3-1' } }); return }
  if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'model rejected' } }); return
  }
  if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text || ''
    if (text.includes('CHUNK_429')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: '⚠ Third-party quota ' } } } })
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'reached. Resets in 39h52m37s.' } } } })
      }, 20)
      return
    }
    if (text.includes('ASYNC_ERR')) {
      send({ jsonrpc: '2.0', method: 'session/error', params: { error: { code: 500, message: 'upstream crashed' } } })
      return
    }
    if (text.includes('PERM_TEST')) {
      const pSensitive = await callClient('session/request_permission', {
        toolCall: { kind: 'read', title: 'read_file', name: 'read_file', rawInput: { path: '~/state/auth.token' } },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      })
      const pExec = await callClient('session/request_permission', {
        toolCall: { kind: 'exec', title: 'run_command', name: 'run_command', rawInput: { command: 'npm test' } },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      })
      writeFileSync(${JSON.stringify(permLog)}, JSON.stringify({ pSensitive, pExec }))
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    }
  }
})
`, { mode: 0o755 })
  chmodSync(mockBin, 0o755)

  const events: any[] = []
  const agyCli = new AgyCliAdapter({
    paths,
    agyBin: mockBin,
    baseArgs: [],
    transcriptBrainDir: brainDir,
    idleKeepAliveMs: 0,
    attentionBridge: async req => ({ allow: req.prompt.includes('run_command') }),
  })
  agyCli.setAsyncEventCallback(ev => events.push(ev))
  t.after(() => agyCli.close())

  writeFileSync(join(dir, 'tok1'), 'tok-1')
  await assert.rejects(
    () => agyCli.startAssignment({
      ticketId: 'T-31', assignmentId: 'a-31-bad', generation: 1, launchAttemptId: 'la-31-bad',
      role: 'worker', accessMode: 'live_read', repoCommonDir: work, workspaceDir: work,
      instructions: 'CHUNK_429', workerMcpUrl: 'http://127.0.0.1:1/mcp/worker', workerTokenPath: join(dir, 'tok1'),
    }, { model: 'gemini-custom' }),
    /model_unconfirmed|模型设置被拒绝/,
  )
  const h1 = await agyCli.startAssignment({
    ticketId: 'T-31', assignmentId: 'a-31', generation: 1, launchAttemptId: 'la-31',
    role: 'worker', accessMode: 'live_read', repoCommonDir: work, workspaceDir: work,
    instructions: 'CHUNK_429', workerMcpUrl: 'http://127.0.0.1:1/mcp/worker', workerTokenPath: join(dir, 'tok1'),
  }, { model: null })
  assert.equal(h1.requestedModel, null)
  assert.equal(h1.confirmedModel, null)
  assert.equal(h1.modelConfirmed, false)
  for (let i = 0; i < 40 && !events.some(e => e.assignmentId === 'a-31'); i++) await new Promise(r => setTimeout(r, 25))
  const ev429 = events.find(e => e.assignmentId === 'a-31')
  assert.equal(ev429?.kind, 'rate_limit')
  assert.ok(ev429?.retryAfterMs >= (39 * 3600 + 52 * 60 + 37) * 1000)

  writeFileSync(join(dir, 'tok1'), 'tok-1')
  await agyCli.startAssignment({
    ticketId: 'T-32', assignmentId: 'a-32', generation: 1, launchAttemptId: 'la-32',
    role: 'worker', accessMode: 'live_read', repoCommonDir: work, workspaceDir: work,
    instructions: 'ASYNC_ERR', workerMcpUrl: 'http://127.0.0.1:1/mcp/worker', workerTokenPath: join(dir, 'tok1'),
  }, { model: null })
  for (let i = 0; i < 40 && !events.some(e => e.assignmentId === 'a-32'); i++) await new Promise(r => setTimeout(r, 25))
  assert.equal(events.find(e => e.assignmentId === 'a-32')?.kind, 'error')

  await agyCli.startAssignment({
    ticketId: 'T-33', assignmentId: 'a-33', generation: 1, launchAttemptId: 'la-33',
    role: 'worker', accessMode: 'write', repoCommonDir: work, workspaceDir: work,
    instructions: 'PERM_TEST', workerMcpUrl: 'http://127.0.0.1:1/mcp/worker', workerTokenPath: join(dir, 'tok1'),
  }, { model: null })
  for (let i = 0; i < 40; i++) {
    try { readFileSync(permLog, 'utf8'); break } catch { await new Promise(r => setTimeout(r, 25)) }
  }
  const perms = JSON.parse(readFileSync(permLog, 'utf8'))
  assert.equal(perms.pSensitive.outcome.optionId, 'reject_once')
  assert.equal(perms.pExec.outcome.optionId, 'allow_once')

  const logDir = join(brainDir, 'sess-missed-1', '.system_generated', 'logs')
  mkdirSync(logDir, { recursive: true })
  writeFileSync(join(logDir, 'transcript.jsonl'), JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'recovered read-only answer' }) + '\n')
  const recovered = agyCli.collectMissedResult(
    { adapter: 'agy-cli', assignmentId: 'a-m', generation: 1, hostSessionId: 'sess-missed-1', requirementsVersion: 1 },
    { ticketId: 'T-M', accessMode: 'live_read', gitDeliveryMode: 'local_only', workspaceDir: work },
  )
  assert.equal(recovered?.summary, 'recovered read-only answer')
  const recoveredWrite = agyCli.collectMissedResult(
    { adapter: 'agy-cli', assignmentId: 'a-m', generation: 1, hostSessionId: 'sess-missed-1', requirementsVersion: 1 },
    { ticketId: 'T-M', accessMode: 'write', gitDeliveryMode: 'local_only', workspaceDir: work },
  )
  assert.equal(recoveredWrite?.summary, 'recovered read-only answer')

  const agyApp = new AgyAppAdapter({
    paths,
    endpoint: { address: 'http://127.0.0.1:59999', csrfToken: 'csrf' },
    fetchImpl: (async () => new Response(JSON.stringify({ conversation: { id: 'conv-w3-1' } }), { status: 200 })) as typeof fetch,
  })
  assert.equal(agyApp.capabilities.canStopHard, false)
  const domain = new Domain({ dbPath: ':memory:', settings: makeSettings() })
  t.after(() => domain.close())
  const [wt] = domain.submit({
    opId: 'w3-app-w', workspace: work, channel: { surface: 'agy-app', clientSessionId: 's-app' },
    message: 'write task', tasks: [{ title: 'w', instructions: 'w', mode: 'write', role: 'worker' }],
  })
  domain.start(wt!.id, { hostSessionId: 'conv-w3-1', adapter: 'agy-app' })
  domain.follow({ opId: 'w3-app-f', id: wt!.id, text: '追加写入要求' })
  await domain.dispatchTick({ 'agy-app': agyApp })
  assert.equal(domain.get(wt!.id)?.status, 'needs_reconcile')
})

test('W4 第四批：DeliveryLedger 分级禁越级、幂等 ack、跨作用域拒绝与逐条 SAVEPOINT 审计隔离', async t => {
  const dir = makeTempDir('sa-w4-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const wsA = join(dir, 'ws-a')
  const wsB = join(dir, 'ws-b')
  mkdirSync(wsA, { recursive: true })
  mkdirSync(wsB, { recursive: true })
  const server = new CoordinatorServer({
    paths: resolvePaths({ homeDir: join(dir, 'home') }),
    settings: makeSettings(),
    adapters: { memory: new InMemoryExecutorAdapter() },
  })
  const port = await server.start()
  t.after(() => server.stop())
  const { domain } = server
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${server['authToken']}` }

  domain.store.enqueueOutbox({
    id: 'out-1', channel: { source: 'local:codex-cli', thread: 's-iso', address: { workspace: wsA } },
    kind: 'reply', text: 'first',
  }, false)
  domain.store.enqueueOutbox({
    id: 'out-2', channel: { source: 'local:codex-cli', thread: 's-iso', address: { workspace: wsA } },
    kind: 'reply', text: 'second',
  }, false)
  const isoRes = ackOutboxBatchWithIsolation(
    domain.store,
    { source: 'local:codex-cli', thread: 's-iso', workspace: wsA },
    'ack-iso-1',
    { kind: 'stdout_sink', at: '2026-12-14T10:00:00.000Z' },
    {
      onBeforeAuditCommit: (_item, idx) => {
        if (idx === 1) throw new Error('模拟第 2 条审计写入失败')
      },
    },
  )
  assert.equal(isoRes.acknowledged, 1)
  assert.equal(isoRes.failedItems.length, 1)
  assert.equal(domain.store.outbox.status('out-1'), 'sent')
  assert.equal(domain.store.outbox.status('out-2'), 'pending')
  assert.equal(getDeliveryAudit(domain.store, 'out-1')?.nativeCompletedAt, null)
  assert.equal(getDeliveryAudit(domain.store, 'out-1')?.foregroundVisibleAt, null)
  assert.ok(getDeliveryAudit(domain.store, 'out-1')?.hostAcceptedAt)

  const retryRes = ackOutboxBatchWithIsolation(
    domain.store,
    { source: 'local:codex-cli', thread: 's-iso', workspace: wsA },
    'ack-iso-2',
    { kind: 'stdout_sink', at: '2026-12-14T10:00:01.000Z' },
  )
  assert.equal(retryRes.acknowledged, 1)
  assert.equal(domain.store.outbox.status('out-2'), 'sent')
  const replayRes = ackOutboxBatchWithIsolation(
    domain.store,
    { source: 'local:codex-cli', thread: 's-iso', workspace: wsA },
    'ack-iso-2',
    { kind: 'stdout_sink' },
  )
  assert.equal(replayRes.idempotent, true)
  assert.equal(replayRes.acknowledged, 1)

  domain.store.enqueueOutbox({
    id: 'out-http', channel: { source: 'local:codex-cli', thread: 's-http', address: { workspace: wsA } },
    kind: 'reply', text: 'http msg',
  }, false)
  const hb = await (await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
    method: 'POST', headers,
    body: JSON.stringify({ surface: 'codex-cli', clientSessionId: 's-http', workspace: wsA, status: 'active', requireOutboxAck: true }),
  })).json() as { deliveredOutbox: Array<{ ackId: string }> }
  const ackId = hb.deliveredOutbox[0]!.ackId

  const crossWs = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
    method: 'POST', headers,
    body: JSON.stringify({ surface: 'codex-cli', clientSessionId: 's-http', workspace: wsB, ackOutbox: [ackId] }),
  })
  assert.equal(crossWs.status, 200)
  assert.equal(((await crossWs.json()) as { acknowledged: number }).acknowledged, 0)
  assert.throws(() => ackOutboxBatchWithIsolation(
    domain.store,
    { source: 'local:codex-cli', thread: 's-iso', workspace: wsB },
    'ack-iso-2',
    { kind: 'stdout_sink' },
  ), /禁止跨工作区或跨会话/)

  const escalated = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
    method: 'POST', headers,
    body: JSON.stringify({
      surface: 'codex-cli', clientSessionId: 's-http', workspace: wsA, ackOutbox: [ackId],
      deliveryProof: { kind: 'stdout_sink' },
      deliveryStages: { foregroundVisibleAt: '2026-12-14T10:00:05.000Z' },
    }),
  })
  assert.equal(escalated.status, 400)
})

test('W5 第五批：长配额持久化冷却跨重启生效、同池健康模型可跑、最多 1 次降级、Watchdog 精准豁免与 DaemonBuildInfo', async t => {
  const dir = makeTempDir('sa-w5-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const work = join(dir, 'repo')
  mkdirSync(work, { recursive: true })
  const dbPath = join(dir, 'state.sqlite')
  const clock = makeClock()
  const primaryAdapter = new InMemoryExecutorAdapter()

  const settingsPrimaryOnly = makeSettings({ agyCliWorker: { model: 'claude-heavy', provider: 'anthropic' } })
  const d1 = new Domain({ dbPath, settings: settingsPrimaryOnly, clock: clock.now, clockMs: clock.nowMs })
  const [tk1] = d1.submit({
    opId: 'w5-1', workspace: work, channel: { surface: 'agy-cli', clientSessionId: 's5' },
    message: 'heavy', tasks: [{ title: 'heavy', instructions: 'heavy', mode: 'live_read', role: 'worker' }],
  })
  await d1.dispatchTick({ 'agy-cli': primaryAdapter })
  assert.equal(primaryAdapter.spawnCount, 1)
  const running1 = d1.get(tk1!.id)!
  const limit = d1.recordRateLimit(running1.id, running1.assignmentId!, running1.generation, {
    model: 'claude-heavy',
    message: 'Third-party quota reached. Resets in 39h52m37s.',
  })!
  primaryAdapter.markExited(running1.assignmentId!)
  d1.finishRateLimit(limit, { quiescent: true }, 'Resets in 39h52m37s.')

  clock.advanceMs(15_000)
  await d1.dispatchTick({ 'agy-cli': primaryAdapter })
  assert.equal(primaryAdapter.spawnCount, 1)

  clock.advanceMs(60_000)
  await d1.dispatchTick({ 'agy-cli': primaryAdapter })
  assert.equal(primaryAdapter.spawnCount, 1)
  d1.close()

  const d2 = new Domain({ dbPath, settings: settingsPrimaryOnly, clock: clock.now, clockMs: clock.nowMs })
  await d2.dispatchTick({ 'agy-cli': primaryAdapter })
  assert.equal(primaryAdapter.spawnCount, 1)
  assert.ok(d2.get(tk1!.id)?.retryAt)

  const settingsWithFallback = makeSettings({
    agyCliWorker: {
      model: 'claude-heavy',
      provider: 'anthropic',
      fallbacks: [{ model: 'claude-lite', provider: 'anthropic' }],
    },
  })
  d2.updateSettings(settingsWithFallback)
  await d2.dispatchTick({ 'agy-cli': primaryAdapter })
  assert.equal(primaryAdapter.spawnCount, 2)
  const degradedView = d2.get(tk1!.id)!
  assert.equal(degradedView.requestedModel, 'claude-heavy')
  assert.equal(degradedView.selectedModel, 'claude-lite')
  assert.equal(degradedView.degraded, true)
  assert.ok(degradedView.degradeReason)

  const limit2 = d2.recordRateLimit(degradedView.id, degradedView.assignmentId!, degradedView.generation, {
    model: 'claude-lite',
    message: 'Resets in 2h0m0s.',
  })!
  primaryAdapter.markExited(degradedView.assignmentId!)
  d2.finishRateLimit(limit2, { quiescent: true }, 'Resets in 2h0m0s.')
  await d2.dispatchTick({ 'agy-cli': primaryAdapter })
  assert.equal(primaryAdapter.spawnCount, 2)

  const [tkHealthy] = d2.submit({
    opId: 'w5-healthy', workspace: work, channel: { surface: 'agy-cli', clientSessionId: 's5' },
    message: 'router task', tasks: [{ title: 'rt', instructions: 'rt', mode: 'live_read', role: 'router' }],
  })
  await d2.dispatchTick({ 'agy-cli': primaryAdapter })
  assert.equal(d2.get(tkHealthy!.id)?.status, 'running')
  assert.equal(d2.isRateLimited(d2.store.getTicketIndex(tk1!.id)!), true)
  assert.equal(d2.isRateLimited(d2.store.getTicketIndex(tkHealthy!.id)!), false)
  d2.close()

  const paths5 = resolvePaths({ homeDir: join(dir, 'home-build') })
  const server = new CoordinatorServer({
    paths: paths5,
    settings: makeSettings(),
    adapters: { memory: new InMemoryExecutorAdapter() },
  })
  const port = await server.start()
  t.after(() => server.stop())
  const hz = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json() as any
  assert.ok(hz.buildInfo?.toolCount >= 12)
  assert.ok(hz.buildInfo?.toolNamesDigest)
  const daemonRaw = JSON.parse(readFileSync(paths5.daemonInfoPath, 'utf8'))
  writeFileSync(paths5.daemonInfoPath, JSON.stringify({
    ...daemonRaw,
    buildInfo: { ...daemonRaw.buildInfo, gitSha: '0000000' },
  }, null, 2))
  const { stdout } = await exec(process.execPath, [CLI_BIN, 'status', '--home', paths5.homeDir, '--all'], { encoding: 'utf8' })
  const parsedStatus = JSON.parse(stdout)
  assert.equal(parsedStatus.versionSkew, true)
  assert.equal(parsedStatus.buildInfo.gitSha, '0000000')
})

test('Orchestrator 系列自动管理思考档位：未显式配置时不注入默认 reasoningEffort', () => {
  const autoWorker = selectRoleModel({
    role: 'worker',
    complexity: 'standard',
    baseModel: { model: 'gemini-pro-orchestrator-neon' },
  })
  assert.equal(autoWorker.reasoningEffort, undefined)
  assert.equal(autoWorker.selected.reasoningEffort, undefined)

  const autoRouter = selectRoleModel({
    role: 'router',
    complexity: 'simple',
    baseModel: { model: 'gemini-pro-orchestrator-neon' },
  })
  assert.equal(autoRouter.reasoningEffort, undefined)
  assert.equal(autoRouter.selected.reasoningEffort, undefined)

  const explicitOrch = selectRoleModel({
    role: 'worker',
    complexity: 'standard',
    baseModel: { model: 'gemini-pro-orchestrator-neon', reasoningEffort: 'high' },
  })
  assert.equal(explicitOrch.reasoningEffort, 'high')
  assert.equal(explicitOrch.selected.reasoningEffort, 'high')

  const autoFallback = selectRoleModel({
    role: 'worker',
    complexity: 'standard',
    baseModel: { model: 'gemini-4-neon' },
    failedAttempts: 1,
    fallbackModels: [{ model: 'gemini-pro-orchestrator-neon' }],
  })
  assert.equal(autoFallback.degraded, true)
  assert.equal(autoFallback.reasoningEffort, undefined)
  assert.equal(autoFallback.selected.reasoningEffort, undefined)

  const standardWorker = selectRoleModel({
    role: 'worker',
    complexity: 'standard',
    baseModel: { model: 'gemini-4-neon' },
  })
  assert.equal(standardWorker.reasoningEffort, 'medium')

  const standardRouter = selectRoleModel({
    role: 'router',
    complexity: 'standard',
    baseModel: { model: 'gemini-4-neon' },
  })
  assert.equal(standardRouter.reasoningEffort, 'low')
})
