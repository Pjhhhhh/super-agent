/** @author Pjh */
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import type { HostWorkerAdapter, QuiescenceState, WorkerHandle } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import {
  Watchdog,
  parseKernWakeTime,
  readMacOsWakeTimeMs,
  type WatchdogDiagnosisContext,
  type WatchdogReport,
} from '../src/watchdog.ts'

const execFile = promisify(execFileCb)

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'super-agent-t03-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeDualClock(startWallMs = Date.parse('2026-12-11T00:00:00.000Z'), startMonoMs = 10_000) {
  let wallMs = startWallMs
  let monoMs = startMonoMs
  return {
    now: () => new Date(wallMs).toISOString(),
    wallMs: () => wallMs,
    monoMs: () => monoMs,
    advanceAwake: (deltaMs: number) => {
      wallMs += deltaMs
      monoMs += deltaMs
    },
    advanceSleep: (sleepMs: number, awakeLagMs = 1000) => {
      wallMs += sleepMs
      monoMs += awakeLagMs
    },
  }
}

test('8. Watchdog 真实 sysctl kern.waketime 解析、睡眠跃迁与持久化 120s 唤醒宽限期防误判', async () => {
  assert.equal(parseKernWakeTime('{ sec = 0, usec = 0 } Thu Jan  1 08:00:00 1970'), null)
  assert.equal(parseKernWakeTime('kern.waketime: { sec = 0, usec = 0 } Thu Jan  1 08:00:00 1970'), null)
  assert.equal(
    parseKernWakeTime('kern.waketime: { sec = 1765420800, usec = 456789 } Fri Dec 11 10:40:00 2026'),
    1765420800456,
  )
  assert.equal(parseKernWakeTime('{ sec = 1765420800, usec = 0 }'), 1765420800000)
  assert.equal(parseKernWakeTime('invalid output'), null)
  assert.equal(parseKernWakeTime('{ sec = -1, usec = 0 }'), null)
  assert.equal(parseKernWakeTime('{ sec = 10, usec = 1000000 }'), null)

  if (process.platform === 'darwin') {
    const { stdout } = await execFile('sysctl', ['-n', 'kern.waketime'], { encoding: 'utf8' })
    assert.equal(readMacOsWakeTimeMs(), parseKernWakeTime(stdout))
  }

  await withTempDir(async dir => {
    const clock = makeDualClock()
    const dbPath = join(dir, 'state.sqlite')
    const repo = join(dir, 'repo-sleep')
    const domain = new Domain({ dbPath, clock: clock.now, clockMs: clock.wallMs })
    const adapter = new InMemoryExecutorAdapter()
    const diagnosed: WatchdogDiagnosisContext[] = []
    let wakeTimeMs: number | null = null

    try {
      domain.submit({
        opId: 'sleep-t1',
        workspace: repo,
        message: '验证合盖休眠 40m 后 120s 宽限期防误判',
        channel: { surface: 'codex-cli', clientSessionId: 'sleep-win' },
        tasks: [{ title: 'Sleep-Ticket', instructions: '长耗时工单', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchTick({ memory: adapter })
      assert.equal(domain.get('T-01')?.status, 'running')

      const watchdog1 = new Watchdog({
        domain,
        adapters: { memory: adapter },
        clock: clock.now,
        clockMs: clock.wallMs,
        monotonicMs: clock.monoMs,
        wakeTimeProvider: () => wakeTimeMs,
        diagnose: ctx => {
          diagnosed.push(ctx)
          return { summary: `已只读排查 ${ctx.ticketId}` }
        },
      })

      const baseline = await watchdog1.inspectOnce()
      assert.equal(baseline.inWakeGrace, false)
      assert.equal(baseline.reconciled.length, 0)
      assert.ok(watchdog1.getHeartbeatState())

      clock.advanceSleep(40 * 60 * 1000, 1000)
      wakeTimeMs = clock.wallMs() - 10_000

      const rightAfterWake = await watchdog1.inspectOnce()
      assert.equal(rightAfterWake.inWakeGrace, true)
      assert.equal(rightAfterWake.wakeReason, 'kern_waketime')
      assert.equal(rightAfterWake.reconciled.length, 0)
      assert.equal(domain.get('T-01')?.status, 'running')
      assert.equal(diagnosed.length, 0)

      clock.advanceAwake(60_000)
      const watchdogRestarted = new Watchdog({
        domain,
        adapters: { memory: adapter },
        clock: clock.now,
        clockMs: clock.wallMs,
        monotonicMs: clock.monoMs,
        wakeTimeProvider: () => null,
        diagnose: ctx => {
          diagnosed.push(ctx)
          return { summary: `重启后只读排查 ${ctx.ticketId}` }
        },
      })
      const stillInPersistedGrace = await watchdogRestarted.inspectOnce()
      assert.equal(stillInPersistedGrace.inWakeGrace, true, '重启后仍应沿用持久化的 120s 唤醒宽限期')
      assert.equal(stillInPersistedGrace.reconciled.length, 0)
      assert.equal(domain.get('T-01')?.status, 'running')

      clock.advanceAwake(61_000)
      const afterGrace = await watchdogRestarted.inspectOnce()
      assert.equal(afterGrace.inWakeGrace, false)
      assert.equal(afterGrace.reconciled.length, 1)
      assert.equal(afterGrace.reconciled[0]?.applied, true)
      assert.equal(afterGrace.reconciled[0]?.anomaly, 'hard_timeout')
      assert.equal(domain.get('T-01')?.status, 'needs_reconcile')
      assert.equal(domain.store.listLeases(repo)[0]?.dirty, true)
      assert.equal(diagnosed.length, 1)
      assert.equal(diagnosed[0]?.role, 'watchdog')
      assert.equal(diagnosed[0]?.accessMode, 'live_read')
    } finally {
      domain.close()
    }
  })

  await withTempDir(async dir => {
    const clock = makeDualClock()
    const domain = new Domain({ dbPath: join(dir, 'darkwake.sqlite'), clock: clock.now, clockMs: clock.wallMs })
    const adapter = new InMemoryExecutorAdapter()
    try {
      domain.submit({
        opId: 'darkwake-t1',
        workspace: join(dir, 'repo-dw'),
        message: '验证无 kern.waketime 时单调偏移跃迁防误判',
        tasks: [{ title: 'DarkWake-Ticket', instructions: '运行中', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchTick({ memory: adapter })

      const watchdog = new Watchdog({
        domain,
        adapters: { memory: adapter },
        clock: clock.now,
        clockMs: clock.wallMs,
        monotonicMs: clock.monoMs,
        wakeTimeProvider: () => null,
      })
      await watchdog.inspectOnce()
      clock.advanceSleep(35 * 60 * 1000, 1000)
      const report = await watchdog.inspectOnce()
      assert.equal(report.inWakeGrace, true)
      assert.equal(report.wakeReason, 'clock_jump')
      assert.equal(report.reconciled.length, 0)
      assert.equal(domain.get('T-01')?.status, 'running')
    } finally {
      domain.close()
    }
  })
})

test('W2 启动 429 仅豁免原 Assignment，同池另一单仍启动并接受孤儿检查', async t => {
  const clock = makeDualClock()
  const domain = new Domain({ dbPath: ':memory:', clock: clock.now, clockMs: clock.wallMs })
  t.after(() => domain.close())
  const adapter = new InMemoryExecutorAdapter()
  domain.submit({
    opId: 'same-pool', message: '同池独立派发', workspace: tmpdir(),
    tasks: ['limited', 'orphan'].map(title => ({
      title, instructions: title, mode: 'live_read', role: 'worker',
    })),
  })
  adapter.failNextStartWith429 = true
  const tick = await domain.dispatchTick({ memory: adapter })
  assert.deepEqual(tick.launched, ['T-02'])
  assert.match(tick.errors[0]!.message, /429.*证据/)
  const limited = domain.get('T-01')!
  assert.equal(limited.status, 'queued')
  assert.equal(limited.rateLimit?.kind, 'backoff')
  assert.equal(limited.rateLimit?.assignmentId, limited.assignmentId)
  const orphan = domain.get('T-02')!
  adapter.markExited(orphan.assignmentId!)
  const watchdog = new Watchdog({
    domain, adapters: { memory: adapter }, clock: clock.now, clockMs: clock.wallMs,
    monotonicMs: clock.monoMs, wakeTimeProvider: () => null, maxSafeRecoveries: 0, diagnose: () => ({ summary: '核对孤儿' }),
  })
  const checked = await watchdog.inspectOnce()
  assert.deepEqual(checked.exemptedRateLimited, ['T-01'])
  assert.deepEqual(checked.reconciled.map(entry => entry.ticketId), ['T-02'])
  assert.equal(checked.diagnoses[0]?.status, 'executed')
  assert.equal(domain.get('T-02')?.status, 'needs_reconcile')
  assert.deepEqual((await domain.dispatchTick({ memory: adapter })).launched, [])
  clock.advanceAwake(15_000)
  assert.deepEqual((await domain.dispatchTick({ memory: adapter })).launched, ['T-01'])
  assert.equal(domain.get('T-01')?.assignmentId, limited.assignmentId)
  assert.deepEqual((await watchdog.inspectOnce()).exemptedRateLimited, [])
})

test('9. Watchdog Attention/429 零诊断豁免、孤儿检测与过期代次 (assignmentId, generation) CAS 拒收', async () => {
  await withTempDir(async dir => {
    const clock = makeDualClock()
    const dbPath = join(dir, 'state.sqlite')
    const domain = new Domain({ dbPath, clock: clock.now, clockMs: clock.wallMs, rateLimitBackoffMs: 180 * 60 * 1000 })
    const adapter = new InMemoryExecutorAdapter()
    let diagnoseCalls = 0

    try {
      domain.submit({
        opId: 'exempt-sub',
        workspace: join(dir, 'repo-exempt'),
        message: '豁免与孤儿测试',
        channel: { surface: 'agy-cli', clientSessionId: 'cli-exempt' },
        tasks: [
          { title: 'Wait-Attention', instructions: '等待人工审批', mode: 'live_read', role: 'worker' },
          { title: 'RateLimit-429', instructions: '单次 429 退避', mode: 'live_read', role: 'worker' },
        ],
      })
      domain.submit({
        opId: 'orphan-sub',
        workspace: join(dir, 'repo-orphan'),
        message: '孤儿与代次 CAS 测试',
        channel: { surface: 'codex-cli', clientSessionId: 'codex-orphan' },
        tasks: [{ title: 'Orphan-CAS', instructions: '孤儿检测', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchTick({ memory: adapter })

      const t1 = domain.get('T-01')!
      domain.raiseAttention({
        id: 'T-01',
        assignmentId: t1.assignmentId!,
        generation: t1.generation,
        kind: 'question',
        prompt: '等待人类答复',
      })
      assert.equal(domain.get('T-01')?.status, 'waiting')

      const limited = domain.get('T-02')!
      domain.recordRateLimit(limited.id, limited.assignmentId!, limited.generation)

      const watchdog = new Watchdog({
        domain,
        adapters: { memory: adapter },
        clock: clock.now,
        clockMs: clock.wallMs,
        monotonicMs: clock.monoMs,
        wakeTimeProvider: () => null,
        diagnose: () => {
          diagnoseCalls++
          return { summary: '只读诊断完成' }
        },
      })
      await watchdog.inspectOnce()

      clock.advanceAwake(120 * 60 * 1000)
      const t3g1 = domain.get('T-03')!
      adapter.markExited(t3g1.assignmentId!)

      const report1 = await watchdog.inspectOnce()
      assert.deepEqual(report1.exemptedWaiting, ['T-01'])
      assert.deepEqual(report1.exemptedRateLimited, ['T-02'])
      assert.equal(domain.get('T-01')?.status, 'waiting')
      assert.equal(domain.get('T-02')?.status, 'running')
      assert.equal(report1.reconciled.length, 1)
      assert.equal(report1.reconciled[0]?.ticketId, 'T-03')
      assert.equal(report1.reconciled[0]?.anomaly, 'orphan_quiescent')
      assert.equal(domain.get('T-03')?.status, 'needs_reconcile')
      assert.equal(diagnoseCalls, 1)

      const directWaitDiag = await watchdog.requestDiagnosis({
        ticketId: 'T-01',
        assignmentId: t1.assignmentId!,
        generation: t1.generation,
        poolKey: 'agy-cli',
        workspaceDir: t1.workspace,
        reason: 'waiting 不应触发诊断',
        fingerprint: 'waiting:probe',
      })
      assert.equal(directWaitDiag.status, 'skipped_exempt')
      assert.equal(directWaitDiag.exemptReason, 'waiting')

      const t2 = domain.get('T-02')!
      const directRateDiag = await watchdog.requestDiagnosis({
        ticketId: 'T-02',
        assignmentId: t2.assignmentId!,
        generation: t2.generation,
        poolKey: 'agy-cli',
        workspaceDir: t2.workspace,
        reason: '429 不应触发诊断',
        fingerprint: 'rate:probe',
      })
      assert.equal(directRateDiag.status, 'skipped_exempt')
      assert.equal(directRateDiag.exemptReason, 'rate_limited')
      assert.equal(diagnoseCalls, 1)

      await domain.reconcile({ opId: 'reconcile-t3', id: 'T-03', action: 'retry', adapters: { memory: adapter } })
      await domain.dispatchTick({ memory: adapter })
      const t3g2 = domain.get('T-03')!
      assert.equal(t3g2.generation, 2)
      assert.equal(t3g2.status, 'running')

      const staleCas = watchdog.requestReconcile({
        ticketId: 'T-03',
        assignmentId: t3g1.assignmentId!,
        generation: 1,
        reason: '过期第 1 代请求不得破坏第 2 代',
      })
      assert.equal(staleCas.applied, false)
      assert.equal(domain.get('T-03')?.status, 'running')
      assert.equal(domain.get('T-03')?.generation, 2)

      let resolveRace!: (value: QuiescenceState) => void
      const racePromise = new Promise<QuiescenceState>(resolveFn => { resolveRace = resolveFn })
      const racingAdapter: HostWorkerAdapter = {
        adapter: 'memory',
        startAssignment: (ctx, model) => adapter.startAssignment(ctx, model),
        deliverInput: (handle, batch) => adapter.deliverInput(handle, batch),
        requestStop: (handle, reason) => adapter.requestStop(handle, reason),
        confirmQuiescence: async (handle: WorkerHandle) => {
          if (handle.assignmentId === t3g2.assignmentId) return racePromise
          return adapter.confirmQuiescence(handle)
        },
      }
      const racingWatchdog = new Watchdog({
        domain,
        adapters: { memory: racingAdapter },
        clock: clock.now,
        clockMs: clock.wallMs,
        monotonicMs: clock.monoMs,
        wakeTimeProvider: () => null,
        diagnose: () => {
          diagnoseCalls++
          return { summary: '不应触发' }
        },
      })
      const inspectPromise = racingWatchdog.inspectOnce()
      adapter.markExited(t3g2.assignmentId!)
      await domain.verifyAndComplete('T-03', {
        assignmentId: t3g2.assignmentId!,
        generation: 2,
        requirementsVersion: 1,
        summary: '巡检竞态期间已合法完工',
        accepted: true,
      }, { memory: adapter })
      resolveRace({ quiescent: true })
      const raceReport = await inspectPromise
      assert.equal(raceReport.reconciled[0]?.applied, false)
      assert.equal(domain.get('T-03')?.status, 'completed')
      assert.equal(diagnoseCalls, 1)

      domain.submit({
        opId: 'attention-race-sub',
        workspace: join(dir, 'repo-att-race'),
        message: 'confirmQuiescence 竞态期间并发转 waiting 防误判',
        channel: { surface: 'codex-cli', clientSessionId: 'codex-att-race' },
        tasks: [{ title: 'Att-Race', instructions: '并发挂起 Attention', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchTick({ memory: adapter })
      const t4 = domain.get('T-04')!
      assert.equal(t4.status, 'running')

      let resolveAttRace!: (value: QuiescenceState) => void
      const attRacePromise = new Promise<QuiescenceState>(resolveFn => { resolveAttRace = resolveFn })
      const attRacingAdapter: HostWorkerAdapter = {
        adapter: 'memory',
        startAssignment: (ctx, model) => adapter.startAssignment(ctx, model),
        deliverInput: (handle, batch) => adapter.deliverInput(handle, batch),
        requestStop: (handle, reason) => adapter.requestStop(handle, reason),
        confirmQuiescence: async (handle: WorkerHandle) => {
          if (handle.assignmentId === t4.assignmentId) return attRacePromise
          return adapter.confirmQuiescence(handle)
        },
      }
      const attRacingWatchdog = new Watchdog({
        domain,
        adapters: { memory: attRacingAdapter },
        clock: clock.now,
        clockMs: clock.wallMs,
        monotonicMs: clock.monoMs,
        wakeTimeProvider: () => null,
        diagnose: () => {
          diagnoseCalls++
          return { summary: '并发切入 waiting 时不得触发诊断' }
        },
      })
      const attInspectPromise = attRacingWatchdog.inspectOnce()
      domain.raiseAttention({
        id: 'T-04',
        assignmentId: t4.assignmentId!,
        generation: t4.generation,
        kind: 'approval',
        prompt: '巡检挂起期间并发发起审批',
      })
      assert.equal(domain.get('T-04')?.status, 'waiting')
      resolveAttRace({ quiescent: true })
      const attRaceReport = await attInspectPromise
      const t4Entry = attRaceReport.reconciled.find(entry => entry.ticketId === 'T-04')
      assert.equal(t4Entry?.applied, false)
      assert.equal(domain.get('T-04')?.status, 'waiting', '并发切入 waiting 的工单不得被误置 needs_reconcile')
      assert.equal(diagnoseCalls, 1)
    } finally {
      domain.close()
    }
  })
})

test('10. Watchdog 诊断熔断器三阈值拦截：全局并发 1、单单冷却 15m、同错误指纹最多 2 次', async () => {
  await withTempDir(async dir => {
    const clock = makeDualClock()
    const dbPath = join(dir, 'breaker.sqlite')
    const domain = new Domain({ dbPath, clock: clock.now, clockMs: clock.wallMs })
    const adapter = new InMemoryExecutorAdapter()

    try {
      domain.submit({
        opId: 'breaker-sub',
        workspace: join(dir, 'repo-breaker'),
        message: '验证熔断器 3 条硬阈值',
        channel: { surface: 'codex-cli', clientSessionId: 'breaker-win' },
        tasks: [
          { title: 'B1', instructions: '工单 1', mode: 'live_read', role: 'worker' },
          { title: 'B2', instructions: '工单 2', mode: 'live_read', role: 'worker' },
          { title: 'B3', instructions: '工单 3', mode: 'live_read', role: 'worker' },
        ],
      })
      await domain.dispatchTick({ memory: adapter })

      let releaseFirstDiag!: () => void
      const firstDiagGate = new Promise<void>(resolveFn => { releaseFirstDiag = resolveFn })
      let firstEntered!: () => void
      const firstEnteredPromise = new Promise<void>(resolveFn => { firstEntered = resolveFn })
      let shouldHoldFirst = true

      const watchdog = new Watchdog({
        domain,
        adapters: { memory: adapter },
        clock: clock.now,
        clockMs: clock.wallMs,
        monotonicMs: clock.monoMs,
        wakeTimeProvider: () => null,
        diagnose: async ctx => {
          if (shouldHoldFirst) {
            shouldHoldFirst = false
            firstEntered()
            await firstDiagGate
          }
          return { summary: `ok:${ctx.ticketId}:${ctx.fingerprint}` }
        },
      })

      await watchdog.inspectOnce()
      clock.advanceAwake(31 * 60 * 1000)

      const concurrentInspect = watchdog.inspectOnce()
      await firstEnteredPromise
      assert.equal(watchdog.getActiveDiagnosticCount(), 1)
      releaseFirstDiag()
      const concurrentReport = await concurrentInspect

      assert.equal(watchdog.getActiveDiagnosticCount(), 0)
      assert.equal(concurrentReport.reconciled.filter(r => r.applied).length, 3)
      const executedCount = concurrentReport.diagnoses.filter(d => d.status === 'executed').length
      const concurrencyBlocked = concurrentReport.diagnoses.filter(
        d => d.status === 'blocked' && d.blockReason === 'global_concurrency_limit',
      ).length
      assert.equal(executedCount, 1, '全机最大并发 1：同一波仅允许 1 个诊断执行')
      assert.equal(concurrencyBlocked, 2, '其余并发诊断必须触发 global_concurrency_limit 拦截')

      const t1 = domain.get('T-01')!
      clock.advanceAwake(5 * 60 * 1000)
      const cooldownBlocked = await watchdog.requestDiagnosis({
        ticketId: 'T-01',
        assignmentId: t1.assignmentId!,
        generation: t1.generation,
        poolKey: t1.poolKey,
        workspaceDir: t1.workspace,
        reason: '5m 内重复诊断',
        fingerprint: 'unique:cooldown-check',
      })
      assert.equal(cooldownBlocked.status, 'blocked')
      assert.equal(cooldownBlocked.blockReason, 'ticket_cooldown')

      clock.advanceAwake(11 * 60 * 1000)
      const afterCooldown = await watchdog.requestDiagnosis({
        ticketId: 'T-01',
        assignmentId: t1.assignmentId!,
        generation: t1.generation,
        poolKey: t1.poolKey,
        workspaceDir: t1.workspace,
        reason: '越过 15m 冷却',
        fingerprint: 'unique:cooldown-check',
      })
      assert.equal(afterCooldown.status, 'executed')

      const t2 = domain.get('T-02')!
      const t3 = domain.get('T-03')!
      const fp1 = await watchdog.requestDiagnosis({
        ticketId: 'T-02',
        assignmentId: t2.assignmentId!,
        generation: t2.generation,
        poolKey: t2.poolKey,
        workspaceDir: t2.workspace,
        reason: '同因第 1 次',
        fingerprint: 'err:same-fingerprint',
      })
      assert.equal(fp1.status, 'executed')

      const fp2 = await watchdog.requestDiagnosis({
        ticketId: 'T-03',
        assignmentId: t3.assignmentId!,
        generation: t3.generation,
        poolKey: t3.poolKey,
        workspaceDir: t3.workspace,
        reason: '同因第 2 次',
        fingerprint: 'err:same-fingerprint',
      })
      assert.equal(fp2.status, 'executed')

      clock.advanceAwake(20 * 60 * 1000)
      const fp3 = await watchdog.requestDiagnosis({
        ticketId: 'T-01',
        assignmentId: t1.assignmentId!,
        generation: t1.generation,
        poolKey: t1.poolKey,
        workspaceDir: t1.workspace,
        reason: '同因第 3 次应被指纹阈值拦截',
        fingerprint: 'err:same-fingerprint',
      })
      assert.equal(fp3.status, 'blocked')
      assert.equal(fp3.blockReason, 'fingerprint_limit')

      const persistedWatchdog = new Watchdog({
        domain,
        clock: clock.now,
        clockMs: clock.wallMs,
        monotonicMs: clock.monoMs,
        wakeTimeProvider: () => null,
        diagnose: () => ({ summary: '不应绕过持久化熔断计数' }),
      })
      const fp4 = await persistedWatchdog.requestDiagnosis({
        ticketId: 'T-02',
        assignmentId: t2.assignmentId!,
        generation: t2.generation,
        poolKey: t2.poolKey,
        workspaceDir: t2.workspace,
        reason: '重启后同因仍被拦截',
        fingerprint: 'err:same-fingerprint',
      })
      assert.equal(fp4.status, 'blocked')
      assert.equal(fp4.blockReason, 'fingerprint_limit')
    } finally {
      domain.close()
    }
  })
})

test('11. CoordinatorServer 定时确定性 Watchdog 巡检、停机清理与真实 CLI super-agent watchdog --once', async () => {
  const cliBin = resolve(process.cwd(), 'bin/super-agent.mjs')

  await withTempDir(async dir => {
    const offlineHome = join(dir, 'offline-home')
    const offlinePaths = resolvePaths({ homeDir: offlineHome })
    const pastIso = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    const pastMs = Date.parse(pastIso)
    const seedDomain = new Domain({
      dbPath: offlinePaths.dbPath,
      clock: () => pastIso,
      clockMs: () => pastMs,
    })
    const seedAdapter = new InMemoryExecutorAdapter()
    try {
      seedDomain.submit({
        opId: 'offline-seed',
        workspace: join(dir, 'repo-offline'),
        message: '离线 CLI 巡检超时工单',
        tasks: [{ title: 'Offline-Stale', instructions: '35 分钟前开始', mode: 'live_read', role: 'worker' }],
      })
      await seedDomain.dispatchTick({ memory: seedAdapter })
      assert.equal(seedDomain.get('T-01')?.status, 'running')
    } finally {
      seedDomain.close()
    }


    const { stdout: offlineOut } = await execFile(cliBin, [
      'watchdog',
      '--once',
      '--home',
      offlineHome,
    ], { encoding: 'utf8' })
    const offlineJson = JSON.parse(offlineOut)
    assert.equal(offlineJson.mode, 'observe')
    assert.equal(offlineJson.ledger, 'available')
    assert.equal(offlineJson.tickets.length, 1)
    assert.equal(offlineJson.tickets[0].ticketId, 'T-01')
    assert.equal(offlineJson.tickets[0].signal, offlineJson.inWakeGrace ? 'wake_grace' : 'stalled')
    const checkDomain = new Domain({ dbPath: offlinePaths.dbPath })
    try {
      assert.equal(checkDomain.get('T-01')?.status, 'running', '离线观察者不能代替 Coordinator 改账')
    } finally {
      checkDomain.close()
    }
  })

  await withTempDir(async dir => {
    const liveHome = join(dir, 'live-home')
    const livePaths = resolvePaths({ homeDir: liveHome })
    const clock = makeDualClock()
    const adapter = new InMemoryExecutorAdapter()
    const diagnosed: WatchdogDiagnosisContext[] = []
    const events: { type: string; data: unknown }[] = []

    const server = new CoordinatorServer({
      paths: livePaths,
      port: 0,
      adapters: { memory: adapter },
      clock: clock.now,
      clockMs: clock.wallMs,
      monotonicMs: clock.monoMs,
      watchdogIntervalMs: 40,
      watchdogOptions: {
        hardTimeoutMs: 60_000,
        wakeTimeProvider: () => null,
        diagnose: ctx => {
          diagnosed.push(ctx)
          return { summary: `守护定时巡检诊断 ${ctx.ticketId}` }
        },
      },
      onTicketChanged: event => events.push(event),
    })
    const port = await server.start()

    try {
      const unauthRes = await fetch(`http://127.0.0.1:${port}/watchdog/once`, { method: 'POST' })
      assert.equal(unauthRes.status, 401)
      const wrongMethod = await fetch(`http://127.0.0.1:${port}/watchdog/once`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${server.authToken}` },
      })
      assert.equal(wrongMethod.status, 405)

      server.domain.submit({
        opId: 'live-watchdog-t1',
        workspace: join(dir, 'repo-live'),
        message: '守护内置定时 Watchdog 自动对账',
        channel: { surface: 'agy-app', clientSessionId: 'live-wd-tab' },
        tasks: [{ title: 'Live-Timed-Out', instructions: '定时巡检超时', mode: 'write', role: 'worker' }],
      })
      await server.runDispatchTick()
      assert.equal(server.domain.get('T-01')?.status, 'running')

      const { stdout: cliDaemonOut } = await execFile(cliBin, [
        'watchdog',
        '--once',
        '--home',
        liveHome,
      ], { encoding: 'utf8' })
      const cliDaemonJson = JSON.parse(cliDaemonOut) as WatchdogReport & { mode: string; port: number }
      assert.equal(cliDaemonJson.mode, 'daemon')
      assert.equal(cliDaemonJson.port, port)
      assert.equal(cliDaemonJson.reconciled.length, 0)

      clock.advanceAwake(65_000)
      const deadline = Date.now() + 2000
      while (server.domain.get('T-01')?.status !== 'needs_reconcile' && Date.now() < deadline) {
        await new Promise(resolveFn => setTimeout(resolveFn, 25))
      }

      assert.equal(server.domain.get('T-01')?.status, 'needs_reconcile')
      assert.equal(diagnosed.length, 1)
      assert.equal(diagnosed[0]?.ticketId, 'T-01')
      assert.equal(diagnosed[0]?.role, 'watchdog')
      assert.equal(diagnosed[0]?.accessMode, 'live_read')
      assert.ok(events.some(event => event.type === 'watchdog.reconciled'))
      assert.ok(server.domain.store.listOutbox('pending').some(item => item.immediate && item.ticketId === 'T-01'))
    } finally {
      await server.stop()
    }
  })
})

test('12. Watchdog agy-app 60s 静默宽限期防误杀，超时后准确判定 orphan_quiescent 且不影响其他适配器', async () => {
  await withTempDir(async dir => {
    const clock = makeDualClock()
    const domain = new Domain({ dbPath: join(dir, 'agy-grace.sqlite'), clock: clock.now, clockMs: clock.wallMs })
    let transcriptMtimeMs: number | null = null

    const mockAgyAppAdapter: HostWorkerAdapter & { getTranscriptMtimeMs(id: string): number | null } = {
      adapter: 'agy-app',
      startAssignment: async ctx => ({
        adapter: 'agy-app',
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        hostSessionId: `conv-${ctx.ticketId}`,
        hostTurnId: null,
        pgid: null,
      }),
      deliverInput: async (_h, batch) => ({ attemptId: batch[0]?.attemptId ?? 'noop', accepted: false }),
      requestStop: async () => {},
      confirmQuiescence: async () => ({ quiescent: true }),
      getTranscriptMtimeMs: () => transcriptMtimeMs,
    }
    const memAdapter = new InMemoryExecutorAdapter()

    try {
      domain.submit({
        opId: 'agy-grace-1',
        workspace: join(dir, 'repo-agy'),
        message: '验证 agy-app 瞬时 IDLE 60s 宽限期',
        channel: { surface: 'agy-app', clientSessionId: 'tab-grace' },
        tasks: [{ title: 'Agy-Grace', instructions: '后台命令执行期', mode: 'live_read', role: 'worker' }],
      })
      domain.submit({
        opId: 'codex-no-grace-1',
        workspace: join(dir, 'repo-codex'),
        message: '验证非 agy-app 适配器不受宽限期延迟',
        channel: { surface: 'codex-cli', clientSessionId: 'thr-no-grace' },
        tasks: [{ title: 'Mem-Orphan', instructions: '立即孤儿判定', mode: 'live_read', role: 'worker' }],
      })
      domain.start('T-01', { hostSessionId: 'conv-T-01', adapter: 'agy-app' })
      await domain.dispatchTick({ memory: memAdapter })
      assert.equal(domain.get('T-01')?.status, 'running')
      assert.equal(domain.get('T-02')?.status, 'running')

      const t2 = domain.get('T-02')!
      memAdapter.markExited(t2.assignmentId!)

      const watchdog = new Watchdog({
        domain,
        adapters: { 'agy-app': mockAgyAppAdapter, memory: memAdapter },
        clock: clock.now,
        clockMs: clock.wallMs,
        monotonicMs: clock.monoMs,
        wakeTimeProvider: () => null,
        maxSafeRecoveries: 0,
      })

      clock.advanceAwake(30_000)
      const withinGrace = await watchdog.inspectOnce()
      assert.equal(domain.get('T-01')?.status, 'running', 'agy-app 60s 宽限期内瞬时 quiescent 不得误杀')
      assert.equal(domain.get('T-02')?.status, 'needs_reconcile', 'memory 适配器应照常立即判定 orphan_quiescent')
      assert.equal(withinGrace.reconciled.length, 1)
      assert.equal(withinGrace.reconciled[0]?.ticketId, 'T-02')

      clock.advanceAwake(40_000)
      transcriptMtimeMs = clock.wallMs() - 10_000
      const refreshedByTranscript = await watchdog.inspectOnce()
      assert.equal(refreshedByTranscript.reconciled.length, 0, 'transcript mtime 在 60s 内时应延续活跃豁免')
      assert.equal(domain.get('T-01')?.status, 'running')

      clock.advanceAwake(55_000)
      const expired = await watchdog.inspectOnce()
      assert.equal(expired.reconciled.length, 1)
      assert.equal(expired.reconciled[0]?.ticketId, 'T-01')
      assert.equal(expired.reconciled[0]?.anomaly, 'orphan_quiescent')
      assert.equal(expired.reconciled[0]?.applied, true)
      assert.equal(domain.get('T-01')?.status, 'needs_reconcile')
    } finally {
      domain.close()
    }
  })
})
