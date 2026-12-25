import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type HostRoutingSettings,
} from '../src/contracts.ts'
import { assertNoStageEscalation } from '../src/delivery-ledger.ts'
import { getDeliveryAudit, recordDeliveryConfirmed } from '../src/delivery-audit.ts'
import { Domain } from '../src/domain.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { OutboxRelay } from '../src/outbox-relay.ts'
import { resolvePaths } from '../src/paths.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'

function withTempDir<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-w4-')))
  return Promise.resolve().then(() => run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeClock(start = Date.parse('2026-12-15T10:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(++ms).toISOString(),
    nowMs: () => ms,
    advanceMs: (delta: number) => {
      ms += delta
    },
  }
}

function makeSettings(maxWorkers = 10): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    guardrails: { maxExclusiveExec: 10 },
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers },
    },
  }
}

test('W4-13 可靠回投：断连未 ACK 重取、防跨作用域/重复 ACK、超 6 条 itemRefs 全文找回与四阶段防越级', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    const domain = new Domain({
      dbPath: join(dir, 'w4-13.sqlite'),
      settings: makeSettings(),
      workspaces: new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'home') }) }),
      clock: clock.now,
      clockMs: clock.nowMs,
    })
    const relay = new OutboxRelay({
      store: domain.store,
      coalesceMs: 10,
      listSessions: () => [],
      notificationsEnabled: false,
      ackTimeoutMs: 50,
    })

    try {
      const idByCore = new Map<string, string>()
      for (let i = 1; i <= 8; i += 1) {
        const [tk] = domain.submit({
          opId: `w4-13-sub-${i}`,
          workspace: ws,
          channel: { surface: 'agy-cli', clientSessionId: 's13' },
          message: `消息 ${i}`,
          tasks: [{ key: `k${i}`, title: `任务 ${i}`, instructions: `指令 ${i}`, mode: 'live_read', role: 'worker' }],
        })
        const row = domain.store.getTicketIndex(tk.id)!
        idByCore.set(row.coreId, tk.id)
        domain.store.enqueueOutbox({
          id: `out-13-${i}`,
          channel: { source: 'local:agy-cli', thread: 's13', address: { surface: 'agy-cli', clientSessionId: 's13', workspace: ws } },
          kind: 'reply',
          ticketId: row.coreId,
          text: `完整原文第 ${i} 条：${'A'.repeat(220)}`,
        }, false)
      }

      const batch1 = relay.consumeForHeartbeat('agy-cli', 's13', idByCore, ws)
      assert.equal(batch1.length, 1)
      assert.equal(batch1[0]!.itemRefs?.length, 8)
      assert.ok(batch1[0]!.text.includes('面板「回执」页签'))
      assert.equal(batch1[0]!.text.includes('sa_read outbox:'), false)

      assert.equal(relay.acknowledge('agy-cli', 'wrong-session', ws, [batch1[0]!.ackId]), 0)

      await new Promise(r => setTimeout(r, 80))
      const batch2 = relay.consumeForHeartbeat('agy-cli', 's13', idByCore, ws)
      assert.equal(batch2.length, 1)
      assert.equal(batch2[0]!.itemRefs?.length, 8)

      const firstId = batch2[0]!.itemRefs![0]!.id
      const fullRec = domain.store.getOutboxById(firstId)
      assert.ok(fullRec?.text.includes('A'.repeat(220)))

      assert.throws(() => {
        assertNoStageEscalation({ kind: 'sse_ack' }, { userReadAt: clock.now() })
      })

      recordDeliveryConfirmed(domain.store, firstId, { hostAcceptedAt: clock.now(), foregroundVisibleAt: clock.now() })
      const audit = getDeliveryAudit(domain.store, firstId)
      assert.ok(audit?.hostAcceptedAt)
      assert.ok(audit?.foregroundVisibleAt)
      assert.equal(audit?.userReadAt, null)

      const acked = relay.acknowledge('agy-cli', 's13', ws, [batch2[0]!.ackId])
      assert.equal(acked, 8)
      assert.equal(relay.acknowledge('agy-cli', 's13', ws, [batch2[0]!.ackId]), 0)
    } finally {
      relay.stop()
      domain.close()
    }
  })
})

test('W4-14 并发十单控制（改3/停6/查8）、忙时 Attention 定位与同体系换窗续办防旧窗抢收', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    const domain = new Domain({
      dbPath: join(dir, 'w4-14.sqlite'),
      settings: makeSettings(12),
      workspaces: new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'home') }) }),
      clock: clock.now,
      clockMs: clock.nowMs,
    })
    const adapter = new InMemoryExecutorAdapter()
    const adapters = { memory: adapter }

    try {
      const tasks = Array.from({ length: 10 }, (_, idx) => ({
        key: `t${idx + 1}`,
        title: `并发任务 ${idx + 1}`,
        instructions: `执行第 ${idx + 1} 项任务`,
        mode: 'live_read' as const,
        role: 'worker' as const,
      }))
      const tickets = domain.submit({
        opId: 'w4-14-10',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'win-A' },
        message: '十单并发',
        tasks,
      })
      assert.equal(tickets.length, 10)
      await domain.dispatchLaunches(adapters)

      const t3 = domain.follow({ opId: 'w4-14-follow-3', id: tickets[2]!.id, text: '修改第 3 单要求' })
      assert.equal(t3.requirementsVersion, 2)

      const t6 = domain.control({ opId: 'w4-14-cancel-6', id: tickets[5]!.id, action: 'cancel' })
      assert.equal(t6.status, 'cancel_requested')

      const t8 = domain.get(tickets[7]!.id)!
      assert.equal(t8.status, 'running')
      assert.equal(t8.clientSessionId, 'win-A')
      assert.equal(domain.store.foregroundRevision(t8.id), 0)

      for (const idx of [0, 1, 3, 4, 6, 7, 8, 9]) {
        const cur = domain.get(tickets[idx]!.id)!
        assert.equal(cur.status, 'running')
        assert.equal(cur.requirementsVersion, 1)
      }

      const t1Run = domain.get(tickets[0]!.id)!
      const att = domain.raiseAttention({
        id: t1Run.id,
        assignmentId: t1Run.assignmentId!,
        generation: t1Run.generation,
        kind: 'approval',
        prompt: '确认是否读取敏感配置',
      })
      const attOutbox = domain.store.listOutbox('pending').find(m => m.text.includes(t1Run.id) && m.text.includes(`gen=${t1Run.generation}`))
      assert.ok(attOutbox)
      assert.ok(attOutbox.text.includes(ws))

      domain.resolveAttention({ opId: 'w4-14-deny', attentionId: att.id, allow: false, reply: '拒绝' })
      assert.equal(domain.get(t1Run.id)!.status, 'running')
      assert.throws(() => domain.resolveAttention({ opId: 'w4-14-deny-2', attentionId: att.id, allow: true }))

      const moved = domain.store.takeOverTicket(t8.id, 'agy-cli', ws, 'win-B', 0)
      assert.equal(moved.revision, 1)
      assert.equal(domain.get(t8.id)!.clientSessionId, 'win-B')
      assert.throws(() => domain.store.takeOverTicket(t8.id, 'agy-cli', ws, 'win-A', 0), /版本/)
    } finally {
      domain.close()
    }
  })
})

test('W4-15 三入口六向接管、任务树递归迁移、冻结防旧代派生、显式旧复核冲突与五单双向演练', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    const domain = new Domain({
      dbPath: join(dir, 'w4-15.sqlite'),
      settings: makeSettings(10),
      workspaces: new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'home') }) }),
      clock: clock.now,
      clockMs: clock.nowMs,
    })
    const adapter = new InMemoryExecutorAdapter()
    const adapters = { memory: adapter }

    try {
      const [parent] = domain.submit({
        opId: 'w4-15-tree',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'app-1' },
        message: '父子孙任务树',
        tasks: [{
          key: 'p',
          title: '父任务',
          instructions: '主任务',
          mode: 'write',
          role: 'worker',
          gitDeliveryMode: 'local_only',
          model: 'gemini-2.5-pro',
          modelLocked: true,
        }],
      })
      await domain.dispatchLaunches(adapters)
      const pRun = domain.get(parent.id)!
      adapter.markExited(pRun.assignmentId!)

      const childRunning = domain.spawnChildTicket({
        opId: 'w4-15-c-run',
        parentTicketId: parent.id,
        title: '在途子单',
        instructions: '执行中',
        mode: 'live_read',
      })
      const childDone = domain.spawnChildTicket({
        opId: 'w4-15-c-done',
        parentTicketId: parent.id,
        title: '已完成子单',
        instructions: '已做完',
        mode: 'live_read',
      })
      const explicitReviewer = domain.spawnChildTicket({
        opId: 'w4-15-c-rev',
        parentTicketId: parent.id,
        title: '显式旧体系独立复核',
        instructions: '仅限 agy-cli 复核',
        mode: 'live_read',
        role: 'reviewer',
        targetPool: 'agy-cli',
      })

      const pReport = {
        assignmentId: pRun.assignmentId!,
        generation: pRun.generation,
        requirementsVersion: pRun.requirementsVersion,
        threadId: pRun.threadId!,
        summary: '父单本地改动已就绪，等待子单',
        accepted: true,
        evidence: [{ ok: true }],
      }
      await domain.finishVerification(domain.prepareVerification(parent.id, pReport), pReport, adapters)
      assert.equal(domain.get(parent.id)!.status, 'verifying')

      await domain.dispatchLaunches(adapters)
      const crView = domain.get(childRunning.id)!
      const cdView = domain.get(childDone.id)!
      adapter.markExited(crView.assignmentId!)
      adapter.markExited(cdView.assignmentId!)

      const cdReport = {
        assignmentId: cdView.assignmentId!,
        generation: cdView.generation,
        requirementsVersion: cdView.requirementsVersion,
        threadId: cdView.threadId!,
        summary: '已完成子单结论',
        accepted: true,
        evidence: [{ ok: true }],
      }
      await domain.finishVerification(domain.prepareVerification(childDone.id, cdReport), cdReport, adapters)
      assert.equal(domain.get(childDone.id)!.status, 'completed')

      const grandChild = domain.spawnChildTicket({
        opId: 'w4-15-gc',
        parentTicketId: childRunning.id,
        title: '排队孙单',
        instructions: '等待执行',
        mode: 'live_read',
      })

      const samePool = await domain.takeOverExecution({
        opId: 'w4-15-app-to-cli',
        targetSurface: 'agy-cli',
        targetSessionId: 'cli-1',
        ticketIds: [parent.id],
      }, adapters)
      const pSame = samePool.items.find(i => i.ticketId === parent.id)!
      assert.equal(pSame.outcome, 'taken_over')
      assert.equal(pSame.keptExecution, true)
      assert.equal(pSame.originSurface, 'agy-app')
      assert.equal(pSame.toPool, 'agy-cli')

      domain.store.saveDoc('takeover_migration', parent.id, { frozen: true })
      assert.throws(() => {
        domain.spawnChildTicket({
          opId: 'w4-15-frozen-spawn',
          parentTicketId: parent.id,
          title: '冻结期间迟到派生',
          instructions: '应被拒绝',
          mode: 'live_read',
        })
      }, /冻结/)
      domain.store.deleteDoc('takeover_migration', parent.id)

      const revView = domain.get(explicitReviewer.id)!
      if (revView.assignmentId) adapter.markExited(revView.assignmentId)
      const erView = domain.get(explicitReviewer.id)!
      assert.equal(erView.explicitPool, 'agy-cli')

      const crossToCodex = await domain.takeOverExecution({
        opId: 'w4-15-cli-to-codex',
        targetSurface: 'codex-cli',
        targetSessionId: 'codex-1',
        ticketIds: [parent.id],
        newModel: 'gpt-5-codex',
      }, adapters)
      const pCross = crossToCodex.items.find(i => i.ticketId === parent.id)!
      const gcCross = crossToCodex.items.find(i => i.ticketId === grandChild.id)!
      const doneCross = crossToCodex.items.find(i => i.ticketId === childDone.id)!
      const revCross = crossToCodex.items.find(i => i.ticketId === explicitReviewer.id)!

      assert.equal(pCross.outcome, 'taken_over')
      assert.equal(pCross.toPool, 'codex-cli')
      assert.equal(pCross.originSurface, 'agy-app')
      assert.equal(gcCross.outcome, 'taken_over')
      assert.equal(gcCross.toPool, 'codex-cli')
      assert.equal(doneCross.outcome, 'skipped')
      assert.equal(revCross.outcome, 'taken_over')
      assert.equal(revCross.toPool, 'codex-cli')
      assert.equal(domain.get(explicitReviewer.id)!.poolKey, 'codex-cli')
      assert.equal(domain.get(parent.id)!.specifiedModel, 'gpt-5-codex')

      const replay = await domain.takeOverExecution({
        opId: 'w4-15-cli-to-codex',
        targetSurface: 'codex-cli',
        targetSessionId: 'codex-1',
        ticketIds: [parent.id],
        newModel: 'gpt-5-codex',
      }, adapters)
      assert.deepEqual(replay, crossToCodex)
      await assert.rejects(() => domain.takeOverExecution({
        opId: 'w4-15-cli-to-codex',
        targetSurface: 'codex-cli',
        targetSessionId: 'codex-1',
        ticketIds: [parent.id],
        newModel: 'other-model',
      }, adapters), /opId/)

      const newChildAfter = domain.spawnChildTicket({
        opId: 'w4-15-after-child',
        parentTicketId: parent.id,
        title: '迁移后新子单',
        instructions: '应继承 codex-cli',
        mode: 'live_read',
      })
      assert.equal(domain.get(newChildAfter.id)!.poolKey, 'codex-cli')

      const fiveDir = join(dir, 'five-ws')
      mkdirSync(fiveDir, { recursive: true })
      const fiveTickets = domain.submit({
        opId: 'w4-15-five',
        workspace: fiveDir,
        channel: { surface: 'agy-app', clientSessionId: 'five-app' },
        message: '五单双向迁移',
        tasks: [1, 2, 3, 4, 5].map(n => ({
          key: `f${n}`,
          title: `五单 ${n}`,
          instructions: `任务 ${n}`,
          mode: 'live_read' as const,
          role: 'worker' as const,
        })),
      })
      domain.control({ opId: 'w4-15-pause-f5', id: fiveTickets[4]!.id, action: 'pause' })

      const toCodex = await domain.takeOverExecution({
        opId: 'w4-15-five-to-codex',
        targetSurface: 'codex-cli',
        targetSessionId: 'five-codex',
        workspace: fiveDir,
        scope: 'project',
      }, adapters)
      assert.equal(toCodex.summary.takenOver, 5)
      assert.equal(domain.get(fiveTickets[4]!.id)!.status, 'paused')
      assert.ok(fiveTickets.every(t => domain.get(t.id)!.poolKey === 'codex-cli'))

      const backToAgyApp = await domain.takeOverExecution({
        opId: 'w4-15-five-to-agy-app',
        targetSurface: 'agy-app',
        targetSessionId: 'five-app-2',
        workspace: fiveDir,
        scope: 'project',
      }, adapters)
      assert.equal(backToAgyApp.summary.takenOver, 5)
      assert.ok(fiveTickets.every(t => domain.get(t.id)!.poolKey === 'agy-cli'))
      assert.ok(fiveTickets.every(t => domain.get(t.id)!.surface === 'agy-app'))

      const [noWsTicket] = domain.submit({
        opId: 'w4-15-nows',
        workspace: 'sa:no-workspace',
        channel: { surface: 'agy-cli', clientSessionId: 'nows-cli' },
        message: '无目录单',
        tasks: [{ key: 'nw', title: '无目录', instructions: '只读', mode: 'live_read', role: 'worker' }],
      })
      const noWsTakeover = await domain.takeOverExecution({
        opId: 'w4-15-nows-to-codex',
        targetSurface: 'codex-cli',
        targetSessionId: 'nows-codex',
        ticketIds: [noWsTicket.id],
      }, adapters)
      assert.equal(noWsTakeover.items[0]!.outcome, 'blocked')
    } finally {
      domain.close()
    }
  })
})
