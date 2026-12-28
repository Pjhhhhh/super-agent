import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Domain } from '../src/domain.ts'
import { IndependentWatchdog } from '../src/independent-watchdog.ts'
import { resolvePaths } from '../src/paths.ts'
import { DEFAULT_HARD_TIMEOUT_MS } from '../src/watchdog.ts'
import { writeFeaturesSettings } from './test-features.ts'

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-observe-')))
  const paths = resolvePaths({ homeDir: root })
  function close() {
    assert.equal(realpathSync(root), root)
    for (const file of [paths.dbPath, paths.dbPath + '-shm', paths.dbPath + '-wal', paths.authTokenPath,
      paths.adminTokenPath, paths.autoRoutePolicyPath, paths.workerSessionsPath, paths.agyAppEndpointPath, join(root, 'settings.json')]) {
      if (existsSync(file)) unlinkSync(file)
    }
    for (const dir of [paths.adminDir, paths.workerClaimsDir, paths.workerTokenDir, paths.leaseDir, paths.worktreeDir,
      paths.logDir, paths.emptyWorkspaceDir, paths.socketDir, root]) {
      if (existsSync(dir)) rmdirSync(dir)
    }
  }
  return { root, paths, close }
}

test('独立 Watchdog 在离线时识别重复证据、慢进展、空心跳、人工等待、限流与唤醒宽限', async () => {
  const { root, paths, close } = fixture()
  let now = Date.parse('2026-01-01T12:00:00Z')
  const domain = new Domain({ dbPath: paths.dbPath, clock: () => new Date(now).toISOString() })
  const observer = new IndependentWatchdog(paths, { now: () => now, wakeTime: async () => null })
  try {
    domain.submit({ opId: 'observe', workspace: root, message: 'test',
      tasks: ['verify', 'review', 'poll'].map(title => ({ title, instructions: title, mode: 'live_read', role: 'worker' })),
    })
    const start = (id: string) => {
      domain.start(id, { hostSessionId: 'test-' + id })
      const row = domain.get(id)!
      return { assignmentId: row.assignmentId!, generation: row.generation }
    }
    const first = start('T-01')
    domain.raiseAttention({ id: 'T-02', ...start('T-02'), kind: 'approval', prompt: 'synthetic-secret' })
    const pending = domain.beginLaunch('T-03')!
    domain.abortLaunch({ ticketId: pending.ticketId, poolKey: pending.poolKey,
      assignmentId: pending.ctx.assignmentId, generation: pending.ctx.generation,
      launchAttemptId: pending.ctx.launchAttemptId, reason: 'synthetic-secret', isRateLimit429: true })
    for (let i = 0; i < 3; i++) {
      domain.progress('T-01', { ...first, checkpoint: 'synthetic-secret', evidence: 'synthetic-secret' })
    }
    const before = domain.store.listLeases()
    const result = await observer.inspectOnce()
    assert.equal(result.coordinator.state, 'absent')
    assert.equal(result.ledger, 'available')
    assert.deepEqual(result.tickets.map(t => t.signal), ['repeated', 'waiting', 'rate_limited'])
    assert.ok(!JSON.stringify(result).includes('synthetic-secret'))

    const inspect = async () => (await observer.inspectOnce('T-01')).tickets[0]?.signal
    domain.progress('T-01', { ...first, checkpoint: 'synthetic-secret', evidence: 'different' })
    assert.equal(await inspect(), 'recent')
    now += DEFAULT_HARD_TIMEOUT_MS / 2
    assert.equal(await inspect(), 'slow')
    now += DEFAULT_HARD_TIMEOUT_MS / 2
    domain.progress('T-01', first)
    assert.equal(await inspect(), 'stalled')
    const waking = new IndependentWatchdog(paths, { now: () => now, wakeTime: async () => now - 500 })
    assert.equal((await waking.inspectOnce('T-01')).tickets[0]?.signal, 'wake_grace')
    assert.equal(domain.get('T-01')?.status, 'running')
    assert.deepEqual(domain.store.listLeases(), before)
    assert.equal(domain.store.getDoc('watchdog_state', 'heartbeat'), undefined)
  } finally {
    domain.close()
    close()
  }
})

test('独立 Watchdog 遇到未初始化的环境时不建库，状态保持未知', async () => {
  const { paths, close } = fixture()
  try {
    const result = await new IndependentWatchdog(paths).inspectOnce()
    assert.equal(result.coordinator.state, 'absent')
    assert.equal(result.ledger, 'unavailable')
    assert.ok(!existsSync(paths.dbPath))
  } finally { close() }
})

test('主进程被挂起时独立巡检仍能查回原执行，恢复后仍是同一代次', async () => {
  const { paths, root, close } = fixture()
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { CoordinatorServer } from './src/http-mcp.ts'
    import { resolvePaths } from './src/paths.ts'
    import { DEFAULT_HOST_ROUTING_SETTINGS } from './src/contracts.ts'
    import { DEFAULT_FEATURE_FLAGS } from './src/features.ts'
    const paths = resolvePaths({ homeDir: process.argv[1] })
    const server = new CoordinatorServer({ paths, port: 0, adapters: {},
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, features: { ...DEFAULT_FEATURE_FLAGS, independentWatchdog: true } }, watchdogIntervalMs: null })
    await server.start()
    server.domain.setLaunchLifecycleHandlers({})
    server.domain.submit({ opId: 'suspend', workspace: paths.homeDir, message: 'test',
      tasks: [{ title: 'check', instructions: 'check', mode: 'live_read', role: 'worker' }] })
    server.domain.start('T-01', { hostSessionId: 'held' })
    process.once('SIGTERM', async () => { await server.stop(); process.exit(0) })
    console.log('ready')
  `, root], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  try {
    const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(8000) })
    assert.equal(ready.toString().trim(), 'ready')
    const observer = new IndependentWatchdog(paths, { timeoutMs: 500 })
    const before = await observer.inspectOnce('T-01')
    assert.equal(before.coordinator.state, 'responsive')
    assert.equal(before.tickets[0]?.status, 'running')
    assert.ok(child.kill('SIGSTOP'))
    const monitor = spawn(process.execPath, [
      resolve('bin/super-agent.mjs'), 'watchdog', '--observe', '--ticket', 'T-01', '--home', root,
    ], { stdio: ['ignore', 'pipe', 'inherit'] })
    const stopped = once(monitor, 'exit')
    const held = await once(monitor.stdout, 'data', { signal: AbortSignal.timeout(8000) })
      .then(([data]) => JSON.parse(data.toString()))
      .finally(async () => { monitor.kill('SIGTERM'); await stopped })
    assert.equal(held.coordinator.state, 'timeout')
    assert.equal(held.tickets[0]?.assignmentId, before.tickets[0]?.assignmentId)
    assert.equal(held.tickets[0]?.status, 'running')
    assert.ok(child.kill('SIGCONT'))
    const after = await observer.inspectOnce('T-01')
    assert.equal(after.coordinator.state, 'responsive')
    assert.equal(after.tickets[0]?.generation, before.tickets[0]?.generation)
    assert.equal(after.tickets[0]?.assignmentId, before.tickets[0]?.assignmentId)
  } finally {
    child.kill('SIGCONT')
    child.kill('SIGTERM')
    await exited
    close()
  }
})

test('watchdog --observe --once --ticket 从真实 CLI 读取账本，未产生认证配置或写入', async () => {
  const { paths, root, close } = fixture()
  writeFeaturesSettings(root, ['independentWatchdog'])
  const domain = new Domain({ dbPath: paths.dbPath })
  try {
    domain.submit({ opId: 'cli', workspace: root, message: 'test',
      tasks: ['first', 'second'].map(title => ({ title, instructions: title, mode: 'live_read', role: 'worker' })),
    })
    const { stdout } = await promisify(execFile)(process.execPath, [
      resolve('bin/super-agent.mjs'), 'watchdog', '--observe', '--once', '--ticket', 'T-02', '--home', root,
    ], { timeout: 6000, env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
      ANTIGRAVITY_CSRF_TOKEN: 'synthetic-secret' } })
    const result = JSON.parse(stdout)
    assert.equal(result.mode, 'observe')
    assert.equal(result.ledger, 'available')
    assert.equal(result.tickets.length, 1)
    assert.equal(result.tickets[0].ticketId, 'T-02')
    assert.equal(result.tickets[0].signal, 'queued')
    assert.ok(!existsSync(paths.agyAppEndpointPath))
    assert.equal(domain.store.getDoc('watchdog_state', 'heartbeat'), undefined)
    const lower = await new IndependentWatchdog(paths).inspectOnce('t-02')
    assert.equal(lower.tickets.length, 1)
    assert.equal(lower.tickets[0]?.ticketId, 'T-02')
  } finally { domain.close(); close() }
})
