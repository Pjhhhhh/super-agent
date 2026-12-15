/** @author Pjh */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { AgyAppAdapter } from '../src/adapters/agy-app.ts'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, NO_WORKSPACE_SCOPE } from '../src/contracts.ts'
import { getDeliveryAudit } from '../src/delivery-audit.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { IndependentWatchdog } from '../src/independent-watchdog.ts'
import { resolvePaths } from '../src/paths.ts'

const exec = promisify(execFile)
const cliBin = resolve('bin/super-agent.mjs')

for (const phase of ['运行中', '完成后']) {
  test(`后台评估${phase}拒绝本地 Thread 追加工作并回滚事件扇出`, async t => {
    const domain = new Domain({ dbPath: ':memory:' })
    t.after(() => domain.close())
    const adapter = new InMemoryExecutorAdapter()
    const event = domain.ingestEvent({
      opId: 'signal', source: 'ci', thread: 'ci:build', text: '构建失败', human: false,
      workspace: realpathSync(mkdtempSync(join(tmpdir(), 'sa-assess-'))), precheck: true,
    })
    await domain.dispatchTick({ memory: adapter })
    const [router] = domain.list({ all: true })
    assert.equal(router.role, 'router')
    if (phase === '完成后') {
      adapter.markExited(router.assignmentId!)
      await domain.complete(router.id, {
        assignmentId: router.assignmentId!, generation: router.generation, requirementsVersion: 1,
        accepted: true, summary: JSON.stringify({ action: 'ignore', reason: '无需跟进' }),
      }, adapter)
    }
    const before = domain.store.tickets.get(router.coreId)!
    assert.throws(() => domain.ingestEvent({
      opId: 'inject', source: 'local', thread: `local:${router.id}`, human: true, text: '追加其他工作',
    }), /后台评估/)
    assert.deepEqual(domain.store.tickets.get(router.coreId), before)
    assert.equal(domain.get(router.id)?.status, phase === '完成后' ? 'completed' : 'running')
    assert.equal(domain.get(router.id)?.requirementsVersion, 1)
    assert.deepEqual(domain.store.decisions.byThread(event.threadKey).map(d => d.kind), phase === '完成后' ? ['ignore'] : [])
    assert.deepEqual((await domain.dispatchTick({ memory: adapter })).launched, [])
  })
}

test('后台评估只获推断授权，预查沿原 Eval 接单且普通提交仍需独立授权', async t => {
  const domain = new Domain({ dbPath: ':memory:' })
  t.after(() => domain.close())
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'sa-assess-')))
  const adapter = new InMemoryExecutorAdapter()
  const event = domain.ingestEvent({
    opId: 'signal', source: 'ci', thread: 'ci:build', workspace, text: '构建失败',
    actorId: 'runner', human: false, precheck: true,
  })
  await domain.dispatchTick({ memory: adapter })
  const [router] = domain.list({ all: true })
  assert.equal(router.role, 'router')
  assert.equal(router.mode, 'live_read')
  assert.equal(router.gitDeliveryMode, 'local_only')
  const core = domain.store.tickets.get(router.coreId)!
  const trigger = domain.store.triggers.get(core.origin.triggerId)!
  assert.equal(trigger.human, false)
  assert.equal(trigger.addressed, undefined)
  assert.equal(core.mandate.actor.id, 'local-source')
  assert.equal(core.mandate.scope, 'live_read')
  assert.equal(core.mandate.strength, 'inferred')
  assert.equal(core.mandate.basis.via, 'bot')
  assert.deepEqual(core.mandate.basis.rules, ['local-precheck'])
  assert.throws(() => domain.spawnChildTicket({
    opId: 'child', parentTicketId: router.id, title: '派生', instructions: '另行核对',
  }), /后台评估/)
  assert.throws(() => domain.follow({ opId: 'more', id: router.id, text: '改做别的工作' }), /后台评估/)
  assert.throws(() => domain.subscribeThread({
    opId: 'bind', ticketId: router.id, thread: 'ci:unrelated',
  }), /后台评估/)
  const evaluation = domain.store.threads.get(event.threadKey)!.evaluating!
  assert.deepEqual(domain.store.decisions.byThread(event.threadKey), [])
  adapter.markExited(router.assignmentId!)
  await domain.complete(router.id, {
    assignmentId: router.assignmentId!, generation: router.generation, requirementsVersion: 1,
    accepted: true, summary: JSON.stringify({ action: 'review', reason: '核对失败原因' }),
  }, adapter)
  const decisions = domain.store.decisions.byThread(event.threadKey)
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].evalId, evaluation.id)
  assert.equal(decisions[0].kind, 'accept')
  const review = domain.get(decisions[0].ticketId!)!
  assert.equal(review.role, 'reviewer')
  assert.equal(review.mode, 'live_read')
  assert.equal(review.gitDeliveryMode, 'local_only')
  assert.equal(decisions[0].mandate?.actor.id, 'runner')
  assert.equal(decisions[0].mandate?.strength, 'inferred')
  await domain.dispatchTick({ memory: adapter })
  const running = domain.get(review.id)!
  adapter.markExited(running.assignmentId!)
  const result = await domain.complete(review.id, {
    assignmentId: running.assignmentId!, generation: running.generation, requirementsVersion: 1,
    accepted: true, summary: '已复核',
  }, adapter)
  assert.equal(result.status, 'completed')

  const [manual] = domain.submit({
    opId: 'assess:' + evaluation.id, workspace, message: '用户派工',
    tasks: [{ title: '修复', instructions: '修复构建', role: 'worker', mode: 'write' }],
  })
  const mandate = domain.store.tickets.get(manual.coreId)!.mandate
  assert.equal(mandate.actor.id, 'owner')
  assert.equal(mandate.strength, 'explicit')
  assert.equal(mandate.scope, 'write')
})

test('实机修复 1：super-agent inbox 支持 --no-workspace 与 sa:no-workspace 并完成投递审计', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-fix-inbox-')))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const adapter = new InMemoryExecutorAdapter()
  const c = new CoordinatorServer({
    paths, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS, adapters: { memory: adapter }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(() => c.stop())

  const [tk] = c.domain.submit({
    opId: 'nows-inbox-1',
    workspace: NO_WORKSPACE_SCOPE,
    channel: { surface: 'agy-app', clientSessionId: 'nows-s1' },
    message: 'no workspace notice',
    tasks: [{ title: 't', instructions: 'read', mode: 'live_read', role: 'reviewer' }],
  })
  await c.runDispatchTick()
  const running = c.domain.get(tk!.id)!
  adapter.markExited(running.assignmentId!)
  await c.domain.complete(running.id, {
    assignmentId: running.assignmentId!,
    generation: running.generation,
    requirementsVersion: running.requirementsVersion,
    accepted: true,
    summary: 'no-ws ok',
  }, adapter)

  const pending = c.domain.store.listOutbox('pending')[0]!
  await exec(process.execPath, [
    cliBin, 'inbox', '--once', '--home', paths.homeDir, '--no-workspace', '--surface', 'agy-app', '--session', 'nows-s1',
  ], { timeout: 8_000 })
  const audit = getDeliveryAudit(c.domain.store, pending.id)
  assert.ok(audit?.hostAcceptedAt)
  assert.equal(audit?.nativeCompletedAt, null)
  assert.equal(audit?.foregroundVisibleAt, null)

  await assert.rejects(
    exec(process.execPath, [
      cliBin, 'inbox', '--once', '--home', paths.homeDir, '--no-workspace', '--surface', 'codex-cli', '--session', 'nows-s2',
    ], { timeout: 8_000 }),
    /不支持无目录会话/,
  )
  await assert.rejects(
    exec(process.execPath, [
      cliBin, 'inbox', '--once', '--home', paths.homeDir, '--no-workspace', '--workspace', root, '--surface', 'agy-app', '--session', 'nows-s2',
    ], { timeout: 8_000 }),
    /不能同时指定/,
  )
})

test('实机修复 2：AgyCliAdapter.confirmQuiescence 等待同组短尾子进程退出，顽固残留仍拒绝', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-fix-pgid-')))
  const ws = join(root, 'repo')
  const fakeHome = join(root, 'fake-home')
  mkdirSync(ws)
  mkdirSync(fakeHome)
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const tokenPath = join(root, 'worker.token')
  writeFileSync(tokenPath, 'tok-test', 'utf8')

  const childDelayMs = join(root, 'mode.txt')
  writeFileSync(childDelayMs, '180', 'utf8')
  const mockAgy = join(root, 'mock-agy.mjs')
  writeFileSync(mockAgy, `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const delay = Number(readFileSync(${JSON.stringify(childDelayMs)}, 'utf8').trim())
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-' + delay } }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    const sub = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + delay + ')'], { stdio: 'ignore' })
    sub.unref()
  }
})
`, 'utf8')
  chmodSync(mockAgy, 0o755)

  let verifying = true
  const adapter = new AgyCliAdapter({
    paths,
    agyBin: mockAgy,
    baseArgs: ['acp', '--stdio'],
    homeEnvDir: fakeHome,
    stopGraceMs: 600,
    isTicketVerifying: () => verifying,
  })

  try {
    const h1 = await adapter.startAssignment({
      ticketId: 'T-01', assignmentId: 'a-fast-sub', generation: 1, launchAttemptId: 'la-1',
      role: 'reviewer', requirementsVersion: 1, accessMode: 'live_read',
      repoCommonDir: ws, workspaceDir: ws, instructions: 'read',
      workerMcpUrl: 'http://127.0.0.1:1/mcp/worker', workerTokenPath: tokenPath,
    }, { model: null })
    await new Promise(r => setTimeout(r, 80))
    const q1 = await adapter.confirmQuiescence(h1)
    assert.equal(q1.quiescent, true)

    writeFileSync(childDelayMs, '5000', 'utf8')
    const h2 = await adapter.startAssignment({
      ticketId: 'T-02', assignmentId: 'a-stuck-sub', generation: 2, launchAttemptId: 'la-2',
      role: 'reviewer', requirementsVersion: 1, accessMode: 'live_read',
      repoCommonDir: ws, workspaceDir: ws, instructions: 'read',
      workerMcpUrl: 'http://127.0.0.1:1/mcp/worker', workerTokenPath: tokenPath,
    }, { model: null })
    await new Promise(r => setTimeout(r, 80))
    const q2 = await adapter.confirmQuiescence(h2)
    assert.equal(q2.quiescent, false)
    verifying = false
    await adapter.requestStop(h2, 'cleanup')
  } finally {
    adapter.close()
  }
})

test('实机修复 3：agy-cli 流式异步返回 429 时仅退避当前 Assignment 并安全退回 queued', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-fix-429-')))
  const ws = join(root, 'repo')
  const fakeHome = join(root, 'fake-home')
  mkdirSync(ws)
  mkdirSync(fakeHome)
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const mockAgy = join(root, 'mock-agy-429.mjs')
  writeFileSync(mockAgy, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-429' } }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        error: { code: 429, message: 'RESOURCE_EXHAUSTED: Third-party quota reached' },
      }) + '\\n')
    }, 30)
  }
})
`, 'utf8')
  chmodSync(mockAgy, 0o755)

  const agyAdapter = new AgyCliAdapter({
    paths,
    agyBin: mockAgy,
    baseArgs: ['acp', '--stdio'],
    homeEnvDir: fakeHome,
    stopGraceMs: 500,
  })
  const c = new CoordinatorServer({
    paths, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS,
    adapters: { 'agy-cli': agyAdapter }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(async () => { agyAdapter.close(); await c.stop() })

  const [tk] = c.domain.submit({
    opId: 'agy-async-429',
    workspace: ws,
    channel: { surface: 'agy-cli', clientSessionId: 's-429' },
    message: 'test 429',
    tasks: [{ title: 't', instructions: 'read', mode: 'live_read', role: 'reviewer', targetPool: 'agy-cli' }],
  })
  await c.runDispatchTick()
  assert.equal(c.domain.get(tk!.id)?.status, 'running')
  const running = c.domain.get(tk!.id)!
  const before = c.domain.store.tickets.get(running.coreId)!

  const deadline = Date.now() + 5_000
  while (Date.now() < deadline && c.domain.get(tk!.id)?.status === 'running') {
    await new Promise(r => setTimeout(r, 40))
  }
  const after = c.domain.get(tk!.id)!
  assert.equal(after.status, 'queued')
  assert.match(after.waitReason ?? '', /宿主限流退避:/)
  assert.equal(after.assignmentId, running.assignmentId)
  assert.equal(after.rateLimit?.assignmentId, running.assignmentId)
  assert.equal(after.rateLimit?.generation, running.generation)
  assert.equal(after.rateLimit?.kind, 'backoff')
  assert.match(after.waitReason ?? '', /429.*证据/)
  const core = c.domain.store.tickets.get(running.coreId)!
  assert.deepEqual(core.mandate, before.mandate)
  assert.deepEqual(core.assignments, before.assignments)
  assert.equal(c.domain.isPoolRateLimited('agy-cli'), true)
  assert.equal(c.domain.store.listLeases().length, 0)

  const obs = await new IndependentWatchdog(paths).inspectOnce(after.id)
  assert.equal(obs.tickets[0]?.signal, 'rate_limited')
})

test('实机修复 3b：agy-cli 通过 session/update agent_message_chunk 下发配额告警并 end_turn 时同样触发 429 止损', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-fix-429-chunk-')))
  const ws = join(root, 'repo')
  const fakeHome = join(root, 'fake-home')
  mkdirSync(ws)
  mkdirSync(fakeHome)
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const mockAgy = join(root, 'mock-agy-chunk.mjs')
  writeFileSync(mockAgy, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-chunk-429' } }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-chunk-429',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\\n⚠ Third-party quota reached. Please switch to Gemini models.\\n' },
        },
      },
    }) + '\\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
  }
})
`, 'utf8')
  chmodSync(mockAgy, 0o755)

  const agyAdapter = new AgyCliAdapter({
    paths,
    agyBin: mockAgy,
    baseArgs: ['acp', '--stdio'],
    homeEnvDir: fakeHome,
    stopGraceMs: 500,
  })
  const c = new CoordinatorServer({
    paths, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS,
    adapters: { 'agy-cli': agyAdapter }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(async () => { agyAdapter.close(); await c.stop() })

  const [tk] = c.domain.submit({
    opId: 'agy-chunk-429',
    workspace: ws,
    channel: { surface: 'agy-cli', clientSessionId: 's-chunk-429' },
    message: 'test chunk 429',
    tasks: [{ title: 't', instructions: 'read', mode: 'live_read', role: 'reviewer', targetPool: 'agy-cli' }],
  })
  await c.runDispatchTick()
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline && c.domain.get(tk!.id)?.status === 'running') {
    await new Promise(r => setTimeout(r, 40))
  }
  const after = c.domain.get(tk!.id)!
  assert.equal(after.status, 'queued')
  assert.match(after.waitReason ?? '', /Third-party quota reached/)
  assert.equal(c.domain.isPoolRateLimited('agy-cli'), true)
  assert.equal(c.domain.store.listLeases().length, 0)
})

function writeAgyMock(path: string, promptHandler: string): void {
  writeFileSync(path, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-w3' } }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    ${promptHandler}
  }
})
`, 'utf8')
  chmodSync(path, 0o755)
}

async function waitStatus(domain: Domain, id: string, status: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline && domain.get(id)?.status !== status) {
    await new Promise(resolve => setTimeout(resolve, 40))
  }
}

test('W3：agy-cli 非 429 异步错误进入 failed，不记为 completed', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-w3-error-')))
  const ws = join(root, 'repo')
  mkdirSync(ws)
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const mockAgy = join(root, 'mock-agy-error.mjs')
  writeAgyMock(mockAgy, `setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'internal session failure' },
      }) + '\\n')
    }, 30)`)
  const agyAdapter = new AgyCliAdapter({
    paths, agyBin: mockAgy, baseArgs: ['acp', '--stdio'], homeEnvDir: join(root, 'fake-home'), stopGraceMs: 400,
  })
  mkdirSync(join(root, 'fake-home'))
  const c = new CoordinatorServer({
    paths, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS,
    adapters: { 'agy-cli': agyAdapter }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(async () => { agyAdapter.close(); await c.stop() })
  const [tk] = c.domain.submit({
    opId: 'w3-error', workspace: ws,
    channel: { surface: 'agy-cli', clientSessionId: 's-w3-error' },
    message: 'fail async', tasks: [{ title: 't', instructions: 'read', mode: 'live_read', role: 'reviewer', targetPool: 'agy-cli' }],
  })
  await c.runDispatchTick()
  await waitStatus(c.domain, tk!.id, 'failed')
  const after = c.domain.get(tk!.id)!
  assert.equal(after.status, 'failed')
  assert.match(after.waitReason ?? '', /internal session failure/)
  assert.notEqual(after.status, 'completed')
  assert.equal(c.domain.store.listLeases().length, 0)
})

test('W3：agy-cli 进程提前退出可观察并回到 queued', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-w3-exit-')))
  const ws = join(root, 'repo')
  mkdirSync(ws)
  mkdirSync(join(root, 'fake-home'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const mockAgy = join(root, 'mock-agy-exit.mjs')
  writeAgyMock(mockAgy, `setTimeout(() => process.exit(9), 20)`)
  const agyAdapter = new AgyCliAdapter({
    paths, agyBin: mockAgy, baseArgs: ['acp', '--stdio'], homeEnvDir: join(root, 'fake-home'), stopGraceMs: 400,
  })
  const c = new CoordinatorServer({
    paths, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS,
    adapters: { 'agy-cli': agyAdapter }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(async () => { agyAdapter.close(); await c.stop() })
  const [tk] = c.domain.submit({
    opId: 'w3-exit', workspace: ws,
    channel: { surface: 'agy-cli', clientSessionId: 's-w3-exit' },
    message: 'exit async', tasks: [{ title: 't', instructions: 'read', mode: 'live_read', role: 'reviewer', targetPool: 'agy-cli' }],
  })
  await c.runDispatchTick()
  await waitStatus(c.domain, tk!.id, 'queued')
  const after = c.domain.get(tk!.id)!
  assert.equal(after.status, 'queued')
  assert.match(after.waitReason ?? '', /提前退出/)
  assert.notEqual(after.status, 'completed')
})

test('W3：agy-cli prompt 超时无法证实静默时保留租约并待核对', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-w3-timeout-')))
  const ws = join(root, 'repo')
  mkdirSync(ws)
  mkdirSync(join(root, 'fake-home'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const mockAgy = join(root, 'mock-agy-timeout.mjs')
  writeAgyMock(mockAgy, `/* hang the prompt */`)
  const agyAdapter = new AgyCliAdapter({
    paths, agyBin: mockAgy, baseArgs: ['acp', '--stdio'], homeEnvDir: join(root, 'fake-home'),
    stopGraceMs: 400, promptTimeoutMs: 80,
  })
  const c = new CoordinatorServer({
    paths, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS,
    adapters: { 'agy-cli': agyAdapter }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(async () => { agyAdapter.close(); await c.stop() })
  const [tk] = c.domain.submit({
    opId: 'w3-timeout', workspace: ws,
    channel: { surface: 'agy-cli', clientSessionId: 's-w3-timeout' },
    message: 'timeout async', tasks: [{ title: 't', instructions: 'read', mode: 'live_read', role: 'reviewer', targetPool: 'agy-cli' }],
  })
  await c.runDispatchTick()
  await waitStatus(c.domain, tk!.id, 'needs_reconcile')
  const after = c.domain.get(tk!.id)!
  assert.equal(after.status, 'needs_reconcile')
  assert.match(after.waitReason ?? '', /超时/)
  assert.equal(c.domain.store.listLeases().some(lease => lease.assignmentId === after.assignmentId), true)
  assert.notEqual(after.status, 'completed')
})

test('W3：agy-app 能力未知时拒绝追加，只读由 Coordinator 安全重排且未静默不放租约', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-w3-app-')))
  const ws = join(root, 'repo')
  mkdirSync(ws)
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  let runState = 'RUN_STATE_RUNNING'
  const adapter = new AgyAppAdapter({
    endpoint: { address: '127.0.0.1:9', csrfToken: 'csrf' },
    quiescencePollMs: 20,
    quiescenceTimeoutMs: 40,
    autoArchive: false,
    fetchImpl: async (input, init) => {
      const url = String(input)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (url.endsWith('/CreateConversation')) {
        return new Response(JSON.stringify({ conversation: { id: 'conv-w3', state: { runState } } }), { status: 200 })
      }
      if (url.endsWith('/GetConversation')) {
        return new Response(JSON.stringify({ id: body.conversationId, state: { runState } }), { status: 200 })
      }
      if (url.endsWith('/UpdateConversation')) {
        return new Response(JSON.stringify({ id: body.conversationId, annotations: body.annotations }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    },
  })
  const c = new CoordinatorServer({
    paths, port: 0, settings: DEFAULT_HOST_ROUTING_SETTINGS,
    adapters: { 'agy-app': adapter }, watchdogIntervalMs: null,
  })
  await c.start()
  t.after(() => c.stop())
  const [readTicket] = c.domain.submit({
    opId: 'w3-app-read', workspace: ws,
    channel: { surface: 'agy-app', clientSessionId: 's-w3-app' },
    message: 'desktop follow', tasks: [{ title: 't', instructions: 'read', mode: 'live_read', role: 'reviewer' }],
  })
  c.domain.start(readTicket!.id, { hostSessionId: 'conv-w3', adapter: 'agy-app' })
  const reading = c.domain.get(readTicket!.id)!
  assert.equal(reading.status, 'running')
  c.domain.follow({ opId: 'w3-follow-read', id: readTicket!.id, text: '追加一句' })
  await c.runDispatchTick()
  const requeued = c.domain.get(readTicket!.id)!
  assert.equal(requeued.status, 'pause_requested')
  assert.equal(requeued.stopTarget, 'queued')
  assert.match(requeued.waitReason ?? '', /退出后台执行池/)
  assert.equal(adapter.stopRequestSent(reading.assignmentId!), true)
  assert.equal(c.domain.store.listLeases().some(lease => lease.assignmentId === reading.assignmentId), true)
  runState = 'RUN_STATE_IDLE'
  await c.runDispatchTick()
  assert.equal(c.domain.get(readTicket!.id)?.status, 'queued')
  assert.equal(c.domain.store.listLeases().some(lease => lease.assignmentId === reading.assignmentId), false)

  runState = 'RUN_STATE_RUNNING'
  const writeRoot = join(root, 'write-repo')
  mkdirSync(writeRoot)
  const [writeTicket] = c.domain.submit({
    opId: 'w3-app-write', workspace: writeRoot,
    channel: { surface: 'agy-app', clientSessionId: 's-w3-write' },
    message: 'desktop write follow',
    tasks: [{ title: 'w', instructions: 'edit', mode: 'write', role: 'worker' }],
  })
  c.domain.start(writeTicket!.id, { hostSessionId: 'conv-w3-write', adapter: 'agy-app' })
  const writing = c.domain.get(writeTicket!.id)!
  assert.equal(writing.status, 'running')
  c.domain.follow({ opId: 'w3-follow-write', id: writeTicket!.id, text: '改验收标准' })
  await c.runDispatchTick()
  const held = c.domain.get(writeTicket!.id)!
  assert.equal(held.status, 'needs_reconcile')
  assert.match(held.waitReason ?? '', /退出后台执行池|未证实/)
  assert.equal(c.domain.store.listLeases(writeRoot).length, 1)
  assert.equal(adapter.stopRequestSent(writing.assignmentId!), false)
})

test('W3：旧 assignment 与 generation 的异步回调不改变新代次', async t => {
  const domain = new Domain({ dbPath: ':memory:' })
  t.after(() => domain.close())
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'sa-w3-gen-')))
  const adapter = new InMemoryExecutorAdapter()
  const [tk] = domain.submit({
    opId: 'w3-gen', workspace, message: '代次隔离',
    channel: { surface: 'agy-cli', clientSessionId: 's-gen' },
    tasks: [{ title: 't', instructions: 'read', mode: 'live_read', role: 'reviewer' }],
  })
  await domain.dispatchTick({ memory: adapter })
  const first = domain.get(tk!.id)!
  adapter.markExited(first.assignmentId!)
  await domain.complete(tk!.id, {
    assignmentId: first.assignmentId!, generation: first.generation, requirementsVersion: 1,
    accepted: true, summary: '第一代完成',
  }, adapter)
  const [again] = domain.submit({
    opId: 'w3-gen-2', workspace, message: '新代次',
    channel: { surface: 'agy-cli', clientSessionId: 's-gen' },
    tasks: [{ title: 't2', instructions: 'read again', mode: 'live_read', role: 'reviewer' }],
  })
  await domain.dispatchTick({ memory: adapter })
  const second = domain.get(again!.id)!
  assert.equal(second.status, 'running')
  const stale = domain.observeWorkerEvent({
    ticketId: first.id,
    assignmentId: first.assignmentId!,
    generation: first.generation,
    kind: 'error',
    message: '旧代次失败',
  })
  assert.equal(stale?.status, 'completed')
  assert.equal(domain.get(second.id)?.status, 'running')
  assert.equal(domain.get(second.id)?.assignmentId, second.assignmentId)
  assert.equal(domain.get(second.id)?.generation, second.generation)
  const current = domain.observeWorkerEvent({
    ticketId: second.id,
    assignmentId: second.assignmentId!,
    generation: second.generation,
    kind: 'error',
    message: '当前代次失败',
  })
  assert.equal(current?.status, 'failed')
  assert.match(current?.waitReason ?? '', /当前代次失败/)
})
