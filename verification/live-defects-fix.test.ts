/** @author Pjh 实机三端联调暴露的 3 项缺陷回归测试：inbox --no-workspace、agy-cli 进程组退出宽限期、agy-cli 异步 429 止损。 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, NO_WORKSPACE_SCOPE } from '../src/contracts.ts'
import { getDeliveryAudit } from '../src/delivery-audit.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { IndependentWatchdog } from '../src/independent-watchdog.ts'
import { resolvePaths } from '../src/paths.ts'

const exec = promisify(execFile)
const cliBin = resolve('bin/super-agent.mjs')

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
  assert.ok(audit?.nativeCompletedAt)
  assert.ok(audit?.foregroundVisibleAt)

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

test('实机修复 3：agy-cli 流式异步返回 429 时立即触发同池退避并安全退回 queued', async t => {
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

  const deadline = Date.now() + 5_000
  while (Date.now() < deadline && c.domain.get(tk!.id)?.status === 'running') {
    await new Promise(r => setTimeout(r, 40))
  }
  const after = c.domain.get(tk!.id)!
  assert.equal(after.status, 'queued')
  assert.match(after.waitReason ?? '', /宿主限流退避:/)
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
