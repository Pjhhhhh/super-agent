import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import {
  findAssignmentProcessIds,
  findAssignmentProcessIdsAsync,
  invalidatePsSnapshotCache,
  isProcessGroupAlive,
  listProcessGroupPids,
} from '../src/adapters/process-group.ts'
import { AssignmentSupervisor } from '../src/assignment-supervisor.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings, type WorkerHandle } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { resolvePaths } from '../src/paths.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function makeSettings(): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers: 4 },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers: 4 },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers: 4 },
    },
  }
}

test('assignment-supervisor: process-group 共享扫描器独立工作且 agy-cli 不再导入 codex-app-server', async t => {
  const agySource = readFileSync(join(REPO_ROOT, 'src/adapters/agy-cli.ts'), 'utf8')
  assert.equal(agySource.includes("from './codex-app-server.ts'"), false)
  assert.equal(agySource.includes("from './process-group.ts'"), true)

  const assignmentId = `asg-pg-scan-${Date.now()}-${Math.floor(Math.random() * 10000)}`
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, SA_ASSIGNMENT_ID: assignmentId },
  })
  t.after(() => {
    if (child.pid && child.pid > 1) {
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    }
    invalidatePsSnapshotCache()
  })
  const pid = child.pid!
  assert.equal(isProcessGroupAlive(pid), true)
  assert.ok(listProcessGroupPids(pid).includes(pid))

  invalidatePsSnapshotCache()
  const syncIds = findAssignmentProcessIds(assignmentId)
  assert.ok(syncIds.includes(pid))
  const asyncIds = await findAssignmentProcessIdsAsync(assignmentId)
  assert.ok(asyncIds.includes(pid))

  process.kill(-pid, 'SIGKILL')
  await new Promise<void>(resolveExit => {
    if (child.exitCode !== null || child.signalCode !== null) resolveExit()
    else child.once('exit', () => resolveExit())
  })
  invalidatePsSnapshotCache()
  assert.equal(isProcessGroupAlive(pid), false)
  assert.deepEqual(await findAssignmentProcessIdsAsync(assignmentId), [])
})

test('assignment-supervisor: confirmQuiescence 通过显式 forVerification 关闭热进程而无 verifyingCheck 回调', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-asg-sup-fv-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const ws = join(root, 'repo')
  const fakeHome = join(root, 'fake-home')
  mkdirSync(ws)
  mkdirSync(fakeHome)
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const tokenPath = join(root, 'worker.token')
  writeFileSync(tokenPath, 'tok-fv', 'utf8')
  const mockAgy = join(root, 'mock-agy.mjs')
  writeFileSync(mockAgy, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-fv' } }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
  }
})
`, 'utf8')
  chmodSync(mockAgy, 0o755)

  const adapter = new AgyCliAdapter({
    paths,
    agyBin: mockAgy,
    baseArgs: ['acp', '--stdio'],
    homeEnvDir: fakeHome,
    stopGraceMs: 800,
  })
  t.after(() => adapter.close())

  const handle = await adapter.startAssignment({
    ticketId: 'T-01',
    assignmentId: 'a-fv-1',
    generation: 1,
    launchAttemptId: 'la-fv-1',
    role: 'reviewer',
    requirementsVersion: 1,
    accessMode: 'live_read',
    repoCommonDir: ws,
    workspaceDir: ws,
    instructions: 'read',
    workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
    workerTokenPath: tokenPath,
  }, { model: null })
  await new Promise(r => setTimeout(r, 80))

  const probe = await adapter.confirmQuiescence(handle)
  assert.equal(probe.quiescent, false)
  assert.equal(isProcessGroupAlive(handle.pgid!), true)

  const closed = await adapter.confirmQuiescence(handle, { forVerification: true })
  assert.equal(closed.quiescent, true)
  assert.equal(isProcessGroupAlive(handle.pgid!), false)
})

test('assignment-supervisor: Token 签发、单通道完工验证、自动吊销与 stop 拒绝挂起审批', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-asg-sup-e2e-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const ws = join(root, 'repo')
  mkdirSync(ws)
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const memory = new InMemoryExecutorAdapter()
  const quiescenceOptionsSeen: Array<{ forVerification?: boolean }> = []
  const origConfirm = memory.confirmQuiescence.bind(memory)
  memory.confirmQuiescence = async (handle: WorkerHandle, opts?: { allowOfflineHistory?: boolean; forVerification?: boolean }) => {
    quiescenceOptionsSeen.push({ forVerification: opts?.forVerification })
    if (opts?.forVerification === true) {
      memory.setQuiescence(handle.assignmentId, { quiescent: true })
    }
    return origConfirm(handle)
  }

  let supervisor!: AssignmentSupervisor
  const domain = new Domain({
    dbPath: join(root, 'state.sqlite'),
    settings: makeSettings(),
    tokenDir: paths.workerTokenDir,
    workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
    onLaunchPrepared: ctx => supervisor.issueWorkerToken(ctx),
    onGenerationEnded: (assignmentId, generation) => {
      domain.store.onAfterCommit(() => supervisor.revokeWorkerToken(assignmentId, generation))
    },
  })
  supervisor = new AssignmentSupervisor({
    domain,
    paths,
    adapters: { memory },
    onDrainOutbox: () => {},
    onNotifyChange: () => {},
    onNotifyTerminalDesktop: () => {},
    onNotifyAttentionDesktop: () => {},
  })
  t.after(async () => {
    await supervisor.stop()
    domain.close()
  })

  const [ticket] = domain.submit({
    opId: 'sup-submit-1',
    workspace: ws,
    channel: { surface: 'codex-cli', clientSessionId: 'sup-s1' },
    message: '验证 supervisor',
    tasks: [{ title: '验证 supervisor', instructions: '只读核验', mode: 'live_read', role: 'worker' }],
  })
  const tick = await supervisor.runDispatchTick()
  assert.deepEqual(tick.launched, [ticket!.id])

  const row = domain.store.getTicketIndex(ticket!.id)!
  const tokenPath = domain.workerTokenPathFor(row.id, row.activeAssignmentId!, row.activeGeneration)
  assert.equal(existsSync(tokenPath), true)
  const rawToken = readFileSync(tokenPath, 'utf8').trim()
  const activeToken = supervisor.resolveActiveWorkerToken(rawToken)
  assert.ok(activeToken)
  assert.equal(activeToken.ticketId, row.id)

  const reported = await supervisor.submitWorkerReport(activeToken, {
    assignmentId: activeToken.assignmentId,
    generation: activeToken.generation,
    requirementsVersion: 1,
    summary: '核验完成',
    accepted: true,
  })
  assert.equal(reported.asyncVerifying, false)
  assert.equal(reported.view.status, 'completed')
  assert.ok(quiescenceOptionsSeen.some(o => o.forVerification === true))
  assert.equal(supervisor.resolveActiveWorkerToken(rawToken), null)
  assert.equal(existsSync(tokenPath), false)

  let decided: boolean | null = null
  supervisor.nativeRequests.set('att-stop-test', decision => { decided = decision.allow })
  assert.equal(supervisor.hasPendingNativeRequest('att-stop-test'), true)
  await supervisor.stop()
  assert.equal(decided, false)
  assert.equal(supervisor.hasPendingNativeRequest('att-stop-test'), false)
})
