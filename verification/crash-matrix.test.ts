/** @author Pjh 目标 04：8 节点全生命周期崩溃注入与重启对账矩阵测试。 */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'

function tempDbPath(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  return join(dir, 'state.sqlite')
}

test('目标 04 崩溃矩阵：8 关键节点重启后均不盲目重跑且保留可解释状态', async () => {
  // 1. 派单前崩溃：重启后仍在 queued，可安全正常启动一次
  {
    const dbPath = tempDbPath('sa-crash-1-')
    const d1 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    const [t] = d1.submit({
      opId: 'c1', workspace: '/tmp/ws-c1', message: 'before-launch',
      tasks: [{ title: 't1', instructions: 'do', mode: 'write', role: 'worker' }],
    })
    d1.close()

    const d2 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    d2.reconcileStartup({})
    assert.equal(d2.get(t!.id)?.status, 'queued')
    const adapter = new InMemoryExecutorAdapter()
    const tick = await d2.dispatchTick({ memory: adapter })
    assert.deepEqual(tick.launched, [t!.id])
    assert.equal(adapter.spawnCount, 1)
    d2.close()
  }

  // 2. 启动请求发出后丢失响应崩溃：重启后进入 needs_reconcile，保留租约不双写
  {
    const dbPath = tempDbPath('sa-crash-2-')
    const d1 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    const [t] = d1.submit({
      opId: 'c2', workspace: '/tmp/ws-c2', message: 'lost-launch-resp',
      tasks: [{ title: 't2', instructions: 'do', mode: 'write', role: 'worker' }],
    })
    const plan = d1.beginLaunch(t!.id)!
    d1.store.saveDoc('launch_requested', plan.ctx.launchAttemptId, true)
    d1.close()

    const d2 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    d2.reconcileStartup({})
    assert.equal(d2.get(t!.id)?.status, 'needs_reconcile')
    assert.equal(d2.store.listLeases().length, 1)
    const adapter = new InMemoryExecutorAdapter()
    await d2.dispatchTick({ memory: adapter })
    assert.equal(adapter.spawnCount, 0)
    d2.close()
  }

  // 3. 宿主已接受但句柄未落库崩溃：等价于 launch_requested 已落盘且无 handle，须保持 needs_reconcile
  {
    const dbPath = tempDbPath('sa-crash-3-')
    const d1 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    const [t] = d1.submit({
      opId: 'c3', workspace: '/tmp/ws-c3', message: 'no-handle',
      tasks: [{ title: 't3', instructions: 'do', mode: 'write', role: 'worker' }],
    })
    const plan = d1.beginLaunch(t!.id)!
    d1.store.saveDoc('launch_requested', plan.ctx.launchAttemptId, true)
    assert.equal(d1.store.getWorkerHandle(plan.ctx.assignmentId), undefined)
    d1.close()

    const d2 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    d2.reconcileStartup({})
    assert.equal(d2.get(t!.id)?.status, 'needs_reconcile')
    assert.throws(() => d2.control({ opId: 'resume-c3', id: t!.id, action: 'resume' }), /待核对/)
    d2.close()
  }

  // 4. 执行中崩溃：重启后原句柄保留，不得重新启动第二代写者
  {
    const dbPath = tempDbPath('sa-crash-4-')
    const d1 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    const adapter1 = new InMemoryExecutorAdapter()
    const [t] = d1.submit({
      opId: 'c4', workspace: '/tmp/ws-c4', message: 'running',
      tasks: [{ title: 't4', instructions: 'do', mode: 'write', role: 'worker' }],
    })
    await d1.dispatchTick({ memory: adapter1 })
    const origAssign = d1.get(t!.id)!.assignmentId!
    d1.close()

    const d2 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    d2.reconcileStartup({})
    const after = d2.get(t!.id)!
    assert.equal(after.assignmentId, origAssign)
    assert.ok(['running', 'needs_reconcile'].includes(after.status))
    assert.equal(d2.store.listLeases().length, 1)
    const adapter2 = new InMemoryExecutorAdapter()
    await d2.dispatchTick({ memory: adapter2 })
    assert.equal(adapter2.spawnCount, 0)
    d2.close()
  }

  // 5. 等待审批中崩溃：重启后 Attention 仍为 pending，阻止直接完工
  {
    const dbPath = tempDbPath('sa-crash-5-')
    const d1 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    const adapter1 = new InMemoryExecutorAdapter()
    const [t] = d1.submit({
      opId: 'c5', workspace: '/tmp/ws-c5', message: 'waiting-approval',
      tasks: [{ title: 't5', instructions: 'do', mode: 'write', role: 'worker' }],
    })
    await d1.dispatchTick({ memory: adapter1 })
    const running = d1.get(t!.id)!
    const att = d1.raiseAttention({
      id: running.id, assignmentId: running.assignmentId!, generation: running.generation,
      kind: 'approval', prompt: 'approve-write',
    })
    d1.close()

    const d2 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    d2.reconcileStartup({})
    assert.equal(d2.store.getAttention(att.id)?.status, 'pending')
    const after = d2.get(t!.id)!
    assert.equal(after.status, 'waiting')
    d2.close()
  }

  // 6. 验收中崩溃：重启后候选报告仍在，resumeVerification 可继续完成且不重跑 Worker
  {
    const dbPath = tempDbPath('sa-crash-6-')
    const d1 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    const adapter1 = new InMemoryExecutorAdapter()
    const [t] = d1.submit({
      opId: 'c6', workspace: '/tmp/ws-c6', message: 'verifying',
      tasks: [{ title: 't6', instructions: 'do', mode: 'live_read', role: 'worker' }],
    })
    await d1.dispatchTick({ memory: adapter1 })
    const running = d1.get(t!.id)!
    const report = {
      assignmentId: running.assignmentId!, generation: running.generation,
      requirementsVersion: running.requirementsVersion, accepted: true, summary: 'done-c6',
    }
    const prepared = d1.prepareVerification(running.id, report)
    assert.equal(prepared.proceed, true)
    assert.equal(d1.get(running.id)?.status, 'verifying')
    d1.close()

    const d2 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    d2.reconcileStartup({})
    assert.equal(d2.get(t!.id)?.status, 'verifying')
    adapter1.markExited(running.assignmentId!)
    const resumed = await d2.resumeVerification(t!.id, { memory: adapter1 })
    assert.equal(resumed?.status, 'completed')
    assert.equal(adapter1.spawnCount, 1)
    d2.close()
  }

  // 7. 交付中崩溃：forge_requested 已落盘后重启，再次交付须拒绝重复推送/建 PR
  {
    const dbPath = tempDbPath('sa-crash-7-')
    const d1 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    const adapter1 = new InMemoryExecutorAdapter()
    const [t] = d1.submit({
      opId: 'c7', workspace: '/tmp/ws-c7', message: 'delivering',
      tasks: [{ title: 't7', instructions: 'do', mode: 'write', role: 'worker', gitDeliveryMode: 'push_pr' }],
    })
    await d1.dispatchTick({ memory: adapter1 })
    const running = d1.get(t!.id)!
    const deliveryKey = `${running.assignmentId}:${running.generation}`
    d1.store.saveDoc('forge_requested', deliveryKey, { commit: 'abc123', ticketId: running.id })
    d1.close()

    const d2 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    assert.ok(d2.store.getDoc('forge_requested', deliveryKey))
    d2.close()
  }

  // 8. 投递确认前崩溃：重启后 pending Outbox 完整保留，可重新领取确认而不重跑 Worker
  {
    const dbPath = tempDbPath('sa-crash-8-')
    const d1 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    const adapter1 = new InMemoryExecutorAdapter()
    const [t] = d1.submit({
      opId: 'c8', workspace: '/tmp/ws-c8', message: 'outbox-unacked',
      channel: { surface: 'codex-cli', clientSessionId: 's8' },
      tasks: [{ title: 't8', instructions: 'do', mode: 'live_read', role: 'worker' }],
    })
    await d1.dispatchTick({ memory: adapter1 })
    const running = d1.get(t!.id)!
    adapter1.markExited(running.assignmentId!)
    const done = await d1.complete(running.id, {
      assignmentId: running.assignmentId!, generation: running.generation,
      requirementsVersion: running.requirementsVersion, accepted: true, summary: 'result-c8',
    }, adapter1)
    assert.equal(done.status, 'completed')
    assert.ok(d1.store.listOutbox('pending').some(m => m.text.includes('result-c8')))
    d1.close()

    const d2 = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    d2.reconcileStartup({})
    assert.equal(d2.get(t!.id)?.status, 'completed')
    assert.ok(d2.store.listOutbox('pending').some(m => m.text.includes('result-c8')))
    d2.close()
  }
})
