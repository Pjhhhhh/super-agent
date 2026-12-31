/** @author Pjh */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './reliability.test.ts'
import './decision-memory.test.ts'
import './independent-watchdog.test.ts'
import './local-source.test.ts'
import './local-benchmark.test.ts'
import './foreground.test.ts'
import './assignment-policy.test.ts'
import './outbox-scope.test.ts'
import './delivery-policy.test.ts'
import './subtasks-and-scheduling.test.ts'
import './crash-matrix.test.ts'
import './tri-surface-matrix.test.ts'
import './memory-and-watchdog-deep.test.ts'
import './privacy-and-joint-acceptance.test.ts'
import './real-entrypoint-acceptance.test.ts'
import './review-hardening.test.ts'
import './live-defects-fix.test.ts'
import './w1-w5-repair.test.ts'
import './w1-decouple.test.ts'
import './w2-verification.test.ts'
import './w3-execution.test.ts'
import './w4-interactive.test.ts'
import './w1-w4-audit-e2e.test.ts'
import './w5-continuity-and-acceptance.test.ts'
import './r1-remediation.test.ts'
import './r2-core-interaction.test.ts'
import './r3-remediation.test.ts'
import './p01-safe-reconcile.test.ts'
import './p02-backup-cleanup.test.ts'
import './l0-worktree-and-review-removal.test.ts'
import './l1-resident-router-c01-c10.test.ts'
import './f1-f5-core.test.ts'
import './f6-model-proof-and-accounting.test.ts'
import './f7-tuning-and-subagent.test.ts'
import './workspace-guard.test.ts'
import './model-proof.test.ts'
import './outbox-delivery.test.ts'
import './watchdog-semantic.test.ts'
import './agy-app-approval.test.ts'
import './dogfooding-p0-p2.test.ts'
import './worker-seatbelt-turbo.test.ts'
import './assignment-supervisor.test.ts'
import './reliability-p0-p1-fixes.test.ts'
import './dogfooding-dec23-fixes.test.ts'
import './watchdog-failfast-and-audit.test.ts'
import './verification-pipeline.test.ts'
import './repo-invariants.test.ts'
import './receipt-and-t-id-hygiene.test.ts'
import './lint-guard.test.ts'
import './architecture-deepening.test.ts'
import './seam-admission-and-handback.test.ts'
import './audit-remediation.test.ts'
import './delivery-consumers-and-readiness.test.ts'
import './native-agy.test.ts'
import './native-codex.test.ts'
import './feature-switches.test.ts'
import './agy-hook-wakeup.test.ts'
import './nested-repo-workspace.test.ts'
import './token-observability.test.ts'
import './router-token-efficiency.test.ts'
import './readonly-worker-coldstart.test.ts'
import './non-interrupt-follow-delivery.test.ts'
import './write-worker-coldstart.test.ts'
import './isolation-guard.test.ts'
import './delivery-truth.test.ts'
import './failed-receipt-detail.test.ts'
import './session-route-boundary.test.ts'
import './panel-mainline.test.ts'
import './receipt-native-style.test.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings, type LandingGateCheck } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

function withTempWorkspace<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'super-agent-e2e-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeClock(start = Date.parse('2026-12-11T00:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(++ms).toISOString(),
    nowMs: () => ms,
    advanceMs: (delta: number) => { ms += delta },
  }
}

function customSettings(overrides?: { maxPerPool?: number; maxExclusiveExec?: number }): HostRoutingSettings {
  const maxWorkers = overrides?.maxPerPool ?? 10
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    guardrails: { maxExclusiveExec: overrides?.maxExclusiveExec ?? 4 },
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers },
    },
  }
}

test('1. 单真源 SQLite 结构无 sa_local_* 影子表且 Store.atomic 保存点回滚不破坏事务状态', async () => {
  await withTempWorkspace(async dir => {
    const dbPath = join(dir, 'state.sqlite')
    const domain = new Domain({ dbPath })
    try {
      const tables = domain.store.listTableNames()
      assert.equal(tables.some(name => name.startsWith('sa_local_')), false, '不得残留 sa_local_* 影子表')
      for (const expected of ['sa_aggregate', 'sa_ticket_index', 'sa_worker_handle', 'sa_attention', 'sa_outbox', 'sa_lease']) {
        assert.ok(tables.includes(expected), `缺少规范化表 ${expected}`)
      }

      domain.store.atomic(() => {
        domain.store.saveDoc('test_probe', 'outer', { ok: true })
        assert.throws(() => domain.store.atomic(() => {
          domain.store.saveDoc('test_probe', 'inner', { ok: false })
          throw new Error('模拟内层保存点失败')
        }))
        assert.equal(domain.db.isTransaction, true, '内层异常回滚后外层事务应保持开启')
      })

      assert.equal(domain.db.isTransaction, false)
      assert.deepEqual(domain.store.getDoc('test_probe', 'outer'), { ok: true })
      assert.equal(domain.store.getDoc('test_probe', 'inner'), undefined)
    } finally {
      domain.close()
    }
  })
})

test('2. 三端二池隔离（AGY App/CLI 共享 agy-cli 池）、429 按 Assignment 退避与显式跨池调度', async () => {
  await withTempWorkspace(async dir => {
    const clock = makeClock()
    const repoA = join(dir, 'repo-a')
    const repoB = join(dir, 'repo-b')
    const settings = customSettings({ maxPerPool: 2 })
    const domain = new Domain({ dbPath: join(dir, 'state.sqlite'), settings, clock: clock.now, clockMs: clock.nowMs })
    const adapter = new InMemoryExecutorAdapter()
    const adapters = { memory: adapter }

    try {
      domain.submit({
        opId: 'sub-codex-1',
        workspace: repoA,
        message: 'Codex 队列占满 2 槽',
        channel: { surface: 'codex-cli', clientSessionId: 'win-codex-1' },
        tasks: [
          { title: 'C1', instructions: '工单 C1', mode: 'live_read', role: 'worker' },
          { title: 'C2', instructions: '工单 C2', mode: 'live_read', role: 'worker' },
          { title: 'C3', instructions: '工单 C3 排队', mode: 'live_read', role: 'worker' },
        ],
      })
      domain.submit({
        opId: 'sub-agy-app',
        workspace: repoA,
        message: 'AGY App 路由到 agy-cli 共享池',
        channel: { surface: 'agy-app', clientSessionId: 'win-app-1' },
        tasks: [
          { title: 'A1', instructions: 'App 本端执行', mode: 'live_read', role: 'worker' },
        ],
      })
      domain.submit({
        opId: 'sub-agy-cli',
        workspace: repoA,
        message: 'AGY CLI 共用 agy-cli 池',
        channel: { surface: 'agy-cli', clientSessionId: 'win-cli-1' },
        tasks: [
          { title: 'L1', instructions: 'CLI 同池执行', mode: 'live_read', role: 'worker' },
          { title: 'L2', instructions: 'CLI 超额排队', mode: 'live_read', role: 'worker' },
        ],
      })

      const tick1 = await domain.dispatchTick(adapters)
      assert.deepEqual([...tick1.launched].sort(), ['T-01', 'T-02', 'T-04', 'T-05'].sort())
      assert.equal(domain.get('T-03')?.status, 'queued', 'codex-cli 满 2 槽仅阻滞同池 T-03')
      assert.equal(domain.get('T-04')?.poolKey, 'agy-cli', 'agy-app 默认映射至 agy-cli 执行池')
      assert.equal(domain.get('T-04')?.surface, 'agy-app', '原端回投标识保留发起 surface')
      assert.equal(domain.get('T-05')?.poolKey, 'agy-cli')
      assert.equal(domain.get('T-06')?.status, 'queued', 'agy-app 与 agy-cli 共享 maxWorkers=2 上限')

      assert.throws(() => domain.submit({
        opId: 'sub-bad-app-pool',
        workspace: repoB,
        message: '禁止指定 agy-app 作为执行池',
        channel: { surface: 'agy-app', clientSessionId: 'win-app-1' },
        tasks: [{ title: 'W-bad', instructions: 'x', mode: 'live_read', role: 'worker', targetPool: 'agy-app' as never }],
      }))

      domain.control({ opId: 'pause-c1', id: 'T-01', action: 'pause' })
      domain.control({ opId: 'pause-c2', id: 'T-02', action: 'pause' })
      domain.control({ opId: 'cancel-c3', id: 'T-03', action: 'cancel' })
      await domain.dispatchTick(adapters)
      assert.equal(domain.get('T-06')?.status, 'queued', 'codex-cli 空闲时不借调执行 agy-cli 排队单')

      domain.control({ opId: 'pause-a1', id: 'T-04', action: 'pause' })
      domain.control({ opId: 'pause-l1', id: 'T-05', action: 'pause' })
      await domain.dispatchTick(adapters)

      assert.throws(() => domain.submit({
        opId: 'sub-forbidden-cross',
        workspace: repoB,
        message: '禁止跨体系派单到 codex-cli',
        channel: { surface: 'agy-app', clientSessionId: 'win-app-1' },
        tasks: [{ title: 'X-bad', instructions: '跨池执行', mode: 'live_read', role: 'worker', targetPool: 'codex-cli' }],
      }), /禁止跨体系混用/)

      const [samePool] = domain.submit({
        opId: 'sub-same-pool-explicit',
        workspace: repoB,
        message: '同体系显式指定 agy-cli',
        channel: { surface: 'agy-app', clientSessionId: 'win-app-1' },
        tasks: [{ title: 'X1', instructions: '同池执行', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      assert.equal(samePool!.poolKey, 'agy-cli')
      assert.equal(samePool!.surface, 'agy-app')

      domain.control({ opId: 'pause-l2', id: 'T-06', action: 'pause' })
      await domain.dispatchTick(adapters)
      assert.equal(domain.get('T-07')?.status, 'running')

      domain.submit({
        opId: 'sub-429-agy',
        workspace: repoB,
        message: '模拟 agy-cli 触发 429',
        channel: { surface: 'agy-app', clientSessionId: 'win-app-2' },
        tasks: [{ title: 'App-429', instructions: '限流单', mode: 'live_read', role: 'worker' }],
      })
      const limitedId = 'T-08'
      adapter.failNextStartWith429 = true

      const tick2 = await domain.dispatchTick(adapters)
      assert.deepEqual(tick2.errors.map(error => error.ticketId), [limitedId])
      const limited = domain.get(limitedId)!
      assert.equal(limited.status, 'queued')
      assert.ok(limited.assignmentId)
      assert.equal(limited.rateLimit?.kind, 'backoff')
      assert.match(limited.waitReason ?? '', /429/)
      assert.equal(domain.store.listLeases(repoB).filter(l => l.ticketId === limitedId).length, 0)

      domain.submit({
        opId: 'sub-cli-after-429',
        workspace: repoA,
        message: '退避期内同池另一账号可用剩余槽位',
        channel: { surface: 'agy-cli', clientSessionId: 'win-cli-1' },
        tasks: [{ title: 'CLI-Peer', instructions: '同池独立运行', mode: 'live_read', role: 'worker', account: 'peer-acct' }],
      })
      const tick3 = await domain.dispatchTick(adapters)
      assert.deepEqual(tick3.launched, ['T-09'])
      assert.equal(domain.get('T-09')?.poolKey, limited.poolKey)
      assert.equal(domain.get('T-09')?.status, 'running')

      domain.control({ opId: 'pause-cli-peer', id: 'T-09', action: 'pause' })
      assert.deepEqual((await domain.dispatchTick(adapters)).stopped, ['T-09'])
      assert.deepEqual((await domain.dispatchTick(adapters)).launched, [])
      assert.equal(domain.get(limitedId)?.status, 'queued')
      clock.advanceMs(20_000)
      const tick4 = await domain.dispatchTick(adapters)
      assert.deepEqual(tick4.launched, [limitedId])
      assert.equal(domain.get(limitedId)?.assignmentId, limited.assignmentId)
      assert.equal(domain.get(limitedId)?.generation, limited.generation + 1)
    } finally {
      domain.close()
    }
  })
})

test('3. 两阶段派单崩溃恢复：spawn 后/确认前崩溃不双写，spawn 前崩溃释放瞬时租约', async () => {
  await withTempWorkspace(async dir => {
    const dbPath = join(dir, 'state.sqlite')
    const repo = join(dir, 'repo-crash')
    let sharedAdapter: InMemoryExecutorAdapter | undefined

    const domain1 = new Domain({ dbPath })
    sharedAdapter = new InMemoryExecutorAdapter({
      onAfterStart: async (handle, ctx) => {
        domain1.recordWorkerHandle(handle, ctx)
        throw new Error('模拟 Daemon 在 confirmLaunch 前进程崩溃')
      },
    })
    domain1.submit({
      opId: 'crash-a',
      workspace: repo,
      message: '测试半程崩溃收养',
      tasks: [{ title: 'Crash-A', instructions: '运行后崩溃', mode: 'write', role: 'worker' }],
    })
    const plan = domain1.beginLaunch('T-01')
    assert.ok(plan)
    await assert.rejects(() => sharedAdapter!.startAssignment(plan.ctx, plan.roleModel))
    assert.equal(domain1.get('T-01')?.status, 'launching')
    domain1.close()

    const domain2 = new Domain({ dbPath })
    try {
      const adopted = await domain2.reconcileStartup({ memory: sharedAdapter })
      assert.deepEqual(adopted, ['T-01'])
      const ticket = domain2.get('T-01')!
      assert.equal(ticket.status, 'running')
      assert.equal(sharedAdapter.spawnCount, 1, '绝不能二次拉起产生双写脑裂')
    } finally {
      domain2.close()
    }

    const domain3 = new Domain({ dbPath: join(dir, 'state-pre-spawn.sqlite') })
    try {
      domain3.submit({
        opId: 'crash-b',
        workspace: repo,
        message: 'spawn 前崩溃',
        tasks: [{ title: 'Crash-B', instructions: '未落句柄先崩溃', mode: 'write', role: 'worker' }],
      })
      const planB = domain3.beginLaunch('T-01')
      assert.ok(planB)
      assert.equal(domain3.store.listLeases(repo).length, 1)
      const reset = await domain3.reconcileStartup({ memory: new InMemoryExecutorAdapter() })
      assert.deepEqual(reset, ['T-01'])
      assert.equal(domain3.get('T-01')?.status, 'queued')
      assert.equal(domain3.store.listLeases(repo).length, 0)
    } finally {
      domain3.close()
    }
  })
})

test('4. AccessMode 兼容矩阵、写者防饥饿、Attention 活跃期间保槽保锁与 Outbox 撤回安全合并', async () => {
  await withTempWorkspace(async dir => {
    const dbPath = join(dir, 'state.sqlite')
    const repoMain = join(dir, 'repo-main')
    const repoWorktree2 = join(dir, 'worktree-t2')
    const clock = makeClock()
    const adapter = new InMemoryExecutorAdapter()
    const domain = new Domain({
      dbPath,
      settings: customSettings({ maxPerPool: 3, maxExclusiveExec: 2 }),
      clock: clock.now,
      clockMs: clock.nowMs,
    })

    try {
      domain.submit({
        opId: 'starvation-check',
        workspace: repoMain,
        message: '验证写单存在时阻塞后到只读单，以及 worktree 同仓不同工作目录并行',
        channel: { surface: 'codex-cli', clientSessionId: 'win-alpha' },
        tasks: [
          { key: 'w1', title: 'W1', instructions: '占用原目录写', mode: 'write', role: 'worker' },
          { key: 'w2', title: 'W2', instructions: '同目录排队等 W1 释放', mode: 'write', role: 'worker' },
          { key: 'r-newer', title: 'R-New', instructions: '排队在 W2 之后，不应插队饿死 W2', mode: 'live_read', role: 'worker' },
        ],
      })
      domain.submit({
        opId: 'parallel-wt',
        workspace: repoWorktree2,
        repoCommonDir: repoMain,
        message: '同仓独立 worktree 并行写单',
        channel: { surface: 'codex-cli', clientSessionId: 'win-beta' },
        tasks: [{ title: 'W-Worktree', instructions: '独立工作树目录写入', mode: 'write', role: 'worker' }],
      })

      const tick1 = await domain.dispatchTick({ memory: adapter })
      assert.deepEqual([...tick1.launched].sort(), ['T-01', 'T-04'])
      assert.equal(domain.get('T-03')?.status, 'queued', 'older writer T-02 等待时，T-03 live_read 不得抢跑饿死写者')

      const t1 = domain.get('T-01')!
      const att1 = domain.raiseAttention({
        id: 'T-01',
        assignmentId: t1.assignmentId!,
        generation: t1.generation,
        kind: 'question',
        prompt: '确认是否迁移旧配置？',
        dirtyWorktree: true,
      })
      const t1Waiting = domain.get('T-01')!
      assert.equal(t1Waiting.status, 'waiting')
      assert.equal(t1Waiting.holdsSlot, true, '未确认退出前仍然占用运行槽')
      assert.equal(domain.store.listLeases(repoMain).length, 1, '有未提交脏改写时必须保留 write 租约防污染')

      const att1Outbox = domain.store.listOutbox('pending').find(item => item.text.includes('确认是否迁移旧配置？'))
      assert.ok(att1Outbox)

      const att2 = domain.raiseAttention({
        id: 'T-01',
        assignmentId: t1.assignmentId!,
        generation: t1.generation,
        kind: 'approval',
        prompt: '请批准执行迁移脚本',
        options: ['allow', 'deny'],
        dirtyWorktree: true,
      })
      assert.notEqual(att1.id, att2.id)
      assert.equal(domain.store.outbox.status(att1Outbox.id), 'dropped', '旧 Attention 被替换后其未发 Outbox 消息应自动标为 dropped')

      const att2Outbox = domain.store.listOutbox('pending').find(item => item.immediate && item.text.includes('请批准执行迁移脚本'))
      assert.ok(att2Outbox)

      const coalesced = domain.store.flushOutbox({
        source: 'local:codex-cli',
        thread: 'win-alpha',
        workspace: repoMain,
        ids: [att1Outbox.id, att2Outbox.id],
      })
      assert.equal(coalesced.length, 1, '合并刷出只应发送仍为 pending 的新消息，跳过已 withdraw 的旧消息')
      assert.equal(coalesced[0]!.id, att2Outbox.id)
      assert.equal(domain.store.outbox.status(att2Outbox.id), 'sent')

      domain.resolveAttention({ opId: 'resolve-att-2', attentionId: att2.id, allow: true, reply: '允许执行' })
      assert.equal(domain.get('T-01')?.status, 'running')

      assert.equal(
        domain.store.listAttentions('T-01').find(item => item.id === att1.id)?.status,
        'withdrawn',
      )

      const firstTick2 = await domain.dispatchTick({ memory: adapter })
      assert.ok(firstTick2.delivered.includes('T-01'))
      const continued = domain.get('T-01')!
      assert.equal(continued.generation, 1)
      const session = adapter.inspectSession(continued.assignmentId!)
      assert.ok(session?.deliveredInputs.some(input => input.kind === 'attention_reply' && input.text.includes('允许执行')))

      const flushedBeta = domain.store.flushOutbox({ source: 'local:codex-cli', thread: 'win-beta', workspace: repoWorktree2 })
      assert.equal(flushedBeta.length, 0)
    } finally {
      domain.close()
    }
  })
})

test('5. 有序完工门禁 ([1] CAS -> [2] confirmQuiescence -> [3] LandingGate)、needs_reconcile 阻断与 4 步停止', async () => {
  await withTempWorkspace(async dir => {
    const repo = join(dir, 'repo-gate')
    let gateAttempts = 0
    const landingGate: LandingGateCheck = async ctx => {
      gateAttempts++
      if (ctx.generation === 1) return { passed: false, summary: '第 1 代单测未通过', evidence: ['test_auth failed'] }
      return { passed: true, summary: '构建与测试全绿', evidence: ['tsc=0', 'tests=pass'] }
    }

    const domain = new Domain({ dbPath: join(dir, 'state.sqlite'), landingGate, maxGateRetries: 1 })
    const adapter = new InMemoryExecutorAdapter()
    const adapters = { memory: adapter }

    try {
      domain.submit({
        opId: 'submit-chain',
        workspace: repo,
        message: '端到端依赖链与门禁测试',
        channel: { surface: 'agy-cli', clientSessionId: 'cli-win-1' },
        tasks: [
          { key: 'impl', title: '核心实现', instructions: '写实现代码', mode: 'write', role: 'worker' },
          { key: 'review', title: '依赖审阅', instructions: '依赖核心实现产物', mode: 'live_read', role: 'reviewer', dependencies: ['impl'] },
        ],
      })

      await domain.dispatchTick(adapters)
      const t1g1 = domain.get('T-01')!
      assert.equal(domain.get('T-02')?.status, 'waiting')

      adapter.setQuiescence(t1g1.assignmentId!, { quiescent: false, remainingPids: [43210] })
      const afterUnquiescent = await domain.verifyAndComplete('T-01', {
        assignmentId: t1g1.assignmentId!,
        generation: 1,
        turnId: null,
        requirementsVersion: 1,
        summary: '声称完工但进程仍在写文件',
        accepted: true,
      }, adapters)
      assert.equal(afterUnquiescent.status, 'needs_reconcile')
      assert.equal(domain.store.listLeases(repo).length, 1, '未静默转 needs_reconcile 时必须继续持写锁保护现场')

      const bypassed = await domain.complete('T-01', {
        assignmentId: t1g1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '尝试非法跳过核对直接完工',
        accepted: true,
      }, adapter)
      assert.equal(bypassed.status, 'needs_reconcile')

      adapter.markExited(t1g1.assignmentId!)
      await domain.reconcile({ opId: 'reconcile-1', id: 'T-01', action: 'retry', adapters })
      assert.equal(domain.get('T-01')?.status, 'queued')
      assert.equal(domain.store.listLeases(repo).length, 0)

      await domain.dispatchTick(adapters)
      const t1g2 = domain.get('T-01')!
      assert.equal(t1g2.generation, 2)

      const staleTry = await domain.verifyAndComplete('T-01', {
        assignmentId: t1g1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '过期代次回调',
        accepted: true,
      }, adapters)
      assert.equal(staleTry.status, 'running')

      domain.submit({
        opId: 'submit-retry-gate',
        workspace: join(dir, 'repo-gate-2'),
        message: '验证门禁失败自动重试升代',
        channel: { surface: 'agy-app', clientSessionId: 'app-win-9' },
        tasks: [{ title: 'Gate-Retry', instructions: '首代门禁失败，次代成功', mode: 'write', role: 'worker' }],
      })

      adapter.markExited(t1g2.assignmentId!)
      const doneT1 = await domain.verifyAndComplete('T-01', {
        assignmentId: t1g2.assignmentId!,
        generation: 2,
        turnId: null,
        requirementsVersion: 1,
        summary: 'T-01 完成并附带证据',
        evidence: ['diff --git a/src/a.ts'],
        accepted: true,
      }, adapters)
      assert.equal(doneT1.status, 'completed')
      assert.equal(domain.store.listLeases(repo).length, 0, '三条件全过后释放写锁')
      assert.ok(doneT1.refs.report)

      const reportPage = domain.read(doneT1.refs.report!)
      assert.ok(reportPage && reportPage.items.some(item => (item as { kind: string }).kind === 'evidence'))

      const t2Andt3 = await domain.dispatchTick(adapters)
      assert.deepEqual([...t2Andt3.launched].sort(), ['T-02', 'T-03'].sort())

      domain.control({ opId: 'pause-t2', id: 'T-02', action: 'pause' })
      const pausedTick = await domain.dispatchTick(adapters)
      assert.deepEqual(pausedTick.stopped, ['T-02'])
      assert.equal(domain.get('T-02')?.status, 'paused')

      const t3g1 = domain.get('T-03')!
      adapter.markExited(t3g1.assignmentId!)
      const beforeGateAttempts = gateAttempts
      const t3AfterFailGate = await domain.verifyAndComplete('T-03', {
        assignmentId: t3g1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: 'T-03 首代提交',
        accepted: true,
      }, adapters)
      assert.equal(t3AfterFailGate.status, 'queued', '第 1 代门禁未通过应保留额度自动重新入池')
      assert.equal(gateAttempts, beforeGateAttempts + 1)

      await domain.dispatchTick(adapters)
      const t3g2 = domain.get('T-03')!
      assert.equal(t3g2.generation, 2)
      adapter.markExited(t3g2.assignmentId!)
      const t3Done = await domain.verifyAndComplete('T-03', {
        assignmentId: t3g2.assignmentId!,
        generation: 2,
        requirementsVersion: 1,
        summary: 'T-03 二代修复后通过',
        accepted: true,
      }, adapters)
      assert.equal(t3Done.status, 'completed')

      const appOutbox = domain.store.flushOutbox({ source: 'local:agy-app', thread: 'app-win-9', workspace: join(dir, 'repo-gate-2') })
      assert.ok(appOutbox.some(item => item.kind === 'reply' && item.text.includes('T-03 二代修复后通过')))
      const cliOutbox = domain.store.flushOutbox({ source: 'local:agy-cli', thread: 'cli-win-1', workspace: repo })
      assert.ok(!cliOutbox.some(item => item.text.includes('T-03')), '绝不可跨 ChannelRef 串台投递')

      const staleAfterNext = domain.observeWorkerEvent({
        ticketId: 'T-01',
        assignmentId: t1g1.assignmentId!,
        generation: 1,
        kind: 'error',
        message: '旧代次不得改写已完成工单',
      })
      assert.equal(staleAfterNext?.status, 'completed')
      assert.equal(domain.get('T-03')?.status, 'completed')
    } finally {
      domain.close()
    }
  })
})

import './coordinator-mcp-cli.test.ts'
import './watchdog.test.ts'
import './codex-adapter.test.ts'
import './agy-adapters.test.ts'
import './worktree-forge.test.ts'
import './observer-panel.test.ts'
import './auto-route-and-session-usage.test.ts'
import './perf-and-compact.test.ts'
import './resume-delivery.test.ts'
import './report-draft-receipt.test.ts'
