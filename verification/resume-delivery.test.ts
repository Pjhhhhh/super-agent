/** @author Pjh */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type HostRoutingSettings,
  type HostWorkerAdapter,
} from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { resolvePaths } from '../src/paths.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

function makeClock(start = Date.parse('2026-12-29T00:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(++ms).toISOString(),
    nowMs: () => ms,
  }
}

function makeSettings(): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    guardrails: { maxExclusiveExec: 4 },
    pools: {
      'agy-app': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'],
        adapter: 'memory' as unknown as 'agy-app',
        maxWorkers: 4,
      },
      'agy-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
        adapter: 'memory' as unknown as 'agy-cli',
        maxWorkers: 4,
      },
      'codex-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'],
        adapter: 'codex-app-server',
        maxWorkers: 2,
      },
    },
  }
}

async function withTempEnv<T>(prefix: string, run: (env: { homeDir: string; ws: string }) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const homeDir = join(dir, 'home')
  const wsRaw = join(dir, 'ws')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(wsRaw, { recursive: true })
  const ws = realpathSync(wsRaw)
  try {
    return await run({ homeDir, ws })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function openDomain(homeDir: string, clock: ReturnType<typeof makeClock>) {
  return new Domain({
    dbPath: resolvePaths({ homeDir }).dbPath,
    settings: makeSettings(),
    clock: clock.now,
    clockMs: clock.nowMs,
    landingGate: async () => ({ passed: true, summary: '测试门禁通过', evidence: [] }),
  })
}

test('resume-delivery: attention_reply 在 gen=1 送达后暂停重启恢复至 gen=2，新代完工不得被旧代 input_delivery 阻断', async () => {
  await withTempEnv('sa-resume-att-', async ({ homeDir, ws }) => {
    const clock = makeClock()
    const adapter = new InMemoryExecutorAdapter({ capabilities: { canDeliverWhenIdle: true, canResume: true } })
    const adapters: Partial<Record<'memory', HostWorkerAdapter>> = { memory: adapter }

    const domain1 = openDomain(homeDir, clock)
    let ticketId = ''
    try {
      const [created] = domain1.submit({
        opId: 'rd-att-submit',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'win-att' },
        message: '写 summarize.mjs 并确认格式',
        tasks: [{ key: 'k1', title: '汇总脚本', instructions: '动笔前先确认输出格式', mode: 'write', role: 'worker' }],
      })
      ticketId = created.id
      await domain1.dispatchLaunches(adapters)
      const g1 = domain1.get(ticketId)!
      assert.equal(g1.status, 'running')
      assert.equal(g1.generation, 1)

      const att = domain1.raiseAttention({
        id: ticketId,
        assignmentId: g1.assignmentId!,
        generation: 1,
        kind: 'question',
        prompt: '输出 JSON 还是纯文本？',
        options: ['JSON', '纯文本'],
      })
      domain1.resolveAttention({
        opId: 'rd-att-resolve',
        attentionId: att.id,
        reply: '输出 JSON；同时加上 total 字段',
      })
      await domain1.dispatchDeliveries(adapters)
      const afterReplyDeliver = domain1.get(ticketId)!
      assert.ok(afterReplyDeliver.inputDeliveries?.some(d => d.kind === 'attention_reply' && d.state === 'host_accepted'))

      domain1.control({ opId: 'rd-att-pause', id: ticketId, action: 'pause' })
      await domain1.dispatchStops(adapters)
      assert.equal(domain1.get(ticketId)?.status, 'paused')
    } finally {
      domain1.close()
    }

    const domain2 = openDomain(homeDir, clock)
    try {
      assert.equal(domain2.get(ticketId)?.status, 'paused', '重启后应保留 paused 状态')
      domain2.control({ opId: 'rd-att-resume', id: ticketId, action: 'resume' })
      await domain2.dispatchLaunches(adapters)
      const g2 = domain2.get(ticketId)!
      assert.equal(g2.status, 'running')
      assert.equal(g2.generation, 2)

      adapter.markExited(g2.assignmentId!)
      const done = await domain2.verifyAndComplete(ticketId, {
        assignmentId: g2.assignmentId!,
        generation: 2,
        requirementsVersion: g2.requirementsVersion,
        summary: '已完成 summarize.mjs（JSON 含 total）',
        accepted: true,
        evidence: ['node --test passed'],
      }, adapters)
      assert.equal(done.status, 'completed', 'gen=2 完工报告不得因 gen=1 重入队的 attention_reply 被误拒为 stale')
      assert.equal(done.deliveryStage, 'delivered')
      const core = domain2.store.tickets.get(domain2.store.getTicketIndex(ticketId)!.coreId)!
      assert.equal(core.undelivered.length, 0, '完工后 core.undelivered 应清空')
      assert.ok(
        done.inputDeliveries?.every(d => d.state === 'in_history'),
        `期望所有 input_delivery 推进为 in_history，实际: ${JSON.stringify(done.inputDeliveries)}`,
      )
    } finally {
      domain2.close()
    }
  })
})

test('resume-delivery: follow 在 gen=1 送达后暂停恢复至 gen=2，新代按新版本回报可正常完工', async () => {
  await withTempEnv('sa-resume-follow-', async ({ homeDir, ws }) => {
    const clock = makeClock()
    const adapter = new InMemoryExecutorAdapter({ capabilities: { canDeliverWhenIdle: true, canResume: true } })
    const adapters: Partial<Record<'memory', HostWorkerAdapter>> = { memory: adapter }
    const domain = openDomain(homeDir, clock)
    try {
      const [created] = domain.submit({
        opId: 'rd-fol-submit',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'win-fol' },
        message: '实现统计脚本',
        tasks: [{ key: 'k1', title: '统计脚本', instructions: '初始实现', mode: 'write', role: 'worker' }],
      })
      const ticketId = created.id
      await domain.dispatchLaunches(adapters)

      domain.follow({ opId: 'rd-fol-1', id: ticketId, text: '加上 total 字段' })
      await domain.dispatchDeliveries(adapters)
      assert.equal(domain.get(ticketId)?.requirementsVersion, 2)
      assert.ok(
        domain.get(ticketId)?.inputDeliveries?.some(d => d.textPreview.includes('加上 total 字段') && d.state === 'host_accepted'),
      )

      domain.control({ opId: 'rd-fol-pause', id: ticketId, action: 'pause' })
      await domain.dispatchStops(adapters)
      assert.equal(domain.get(ticketId)?.status, 'paused')

      domain.control({ opId: 'rd-fol-resume', id: ticketId, action: 'resume' })
      await domain.dispatchLaunches(adapters)
      const g2 = domain.get(ticketId)!
      assert.equal(g2.generation, 2)
      assert.equal(g2.requirementsVersion, 2)

      adapter.markExited(g2.assignmentId!)
      const done = await domain.verifyAndComplete(ticketId, {
        assignmentId: g2.assignmentId!,
        generation: 2,
        requirementsVersion: 2,
        summary: '已完成统计脚本（含 total）',
        accepted: true,
      }, adapters)
      assert.equal(done.status, 'completed')
      assert.equal(done.deliveryStage, 'delivered')
      const core = domain.store.tickets.get(domain.store.getTicketIndex(ticketId)!.coreId)!
      assert.equal(core.undelivered.length, 0)
    } finally {
      domain.close()
    }
  })
})

test('resume-delivery: 对抗反例 — gen=2 启动后新增未投递 follow 仍必须阻断旧版本完工报告', async () => {
  await withTempEnv('sa-resume-adv-', async ({ homeDir, ws }) => {
    const clock = makeClock()
    const adapter = new InMemoryExecutorAdapter({ capabilities: { canDeliverWhenIdle: true, canResume: true } })
    const adapters: Partial<Record<'memory', HostWorkerAdapter>> = { memory: adapter }
    const domain = openDomain(homeDir, clock)
    try {
      const [created] = domain.submit({
        opId: 'rd-adv-submit',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'win-adv' },
        message: '实现统计脚本',
        tasks: [{ key: 'k1', title: '统计脚本', instructions: '初始实现', mode: 'write', role: 'worker' }],
      })
      const ticketId = created.id
      await domain.dispatchLaunches(adapters)
      domain.follow({ opId: 'rd-adv-fol1', id: ticketId, text: '第一条追加' })
      await domain.dispatchDeliveries(adapters)

      domain.control({ opId: 'rd-adv-pause', id: ticketId, action: 'pause' })
      await domain.dispatchStops(adapters)
      domain.control({ opId: 'rd-adv-resume', id: ticketId, action: 'resume' })
      await domain.dispatchLaunches(adapters)
      const g2 = domain.get(ticketId)!
      assert.equal(g2.generation, 2)

      // gen=2 启动后再追加一条尚未投递的新要求
      domain.follow({ opId: 'rd-adv-fol2', id: ticketId, text: '第二条未投递追加' })
      assert.equal(domain.get(ticketId)?.requirementsVersion, 3)

      const rejected = await domain.verifyAndComplete(ticketId, {
        assignmentId: g2.assignmentId!,
        generation: 2,
        requirementsVersion: 2,
        summary: '尝试跳过新未投递 follow 直接完工',
        accepted: true,
      }, adapters)
      assert.notEqual(rejected.status, 'completed', '存在未投递的新 follow 时必须拒绝完工')
      assert.equal(rejected.status, 'running')
    } finally {
      domain.close()
    }
  })
})
