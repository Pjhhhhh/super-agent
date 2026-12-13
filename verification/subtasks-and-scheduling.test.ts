/** @author Pjh 目标 01/02/03：10 单拆分、父子工单权限收敛与级联取消、优先级调度与排队原因可解释性。 */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'

function tempWorkspace(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

test('目标 01：单消息拆 10 单、执行中改第 3 单、停第 6 单、查第 8 单、重放不重单', async () => {
  const workspace = tempWorkspace('sa-ten-')
  const domain = new Domain({ dbPath: ':memory:', settings: DEFAULT_HOST_ROUTING_SETTINGS })
  const adapter = new InMemoryExecutorAdapter()
  try {
    const tasks = Array.from({ length: 10 }, (_, i) => ({
      title: `任务-${i + 1}`,
      instructions: `执行任务-${i + 1}`,
      mode: 'live_read' as const,
      role: 'worker' as const,
    }))
    const first = domain.submit({
      opId: 'batch-10',
      workspace,
      channel: { surface: 'codex-cli', clientSessionId: 'main-10' },
      message: '一次提交十项任务',
      tasks,
    })
    assert.equal(first.length, 10)
    const replay = domain.submit({
      opId: 'batch-10',
      workspace,
      channel: { surface: 'codex-cli', clientSessionId: 'main-10' },
      message: '一次提交十项任务',
      tasks,
    })
    assert.deepEqual(replay.map(t => t.id), first.map(t => t.id))

    const tick = await domain.dispatchTick({ memory: adapter })
    assert.equal(tick.launched.length, 8)
    assert.equal(domain.get('T-09')?.status, 'queued')
    assert.match(domain.get('T-09')?.queueReason ?? '', /并发已满/)

    // 定向修改第 3 单
    const updated3 = domain.follow({ id: 'T-03', opId: 'upd-3', text: '仅输出根因摘要' })
    assert.equal(updated3.requirementsVersion, 2)
    assert.equal(domain.get('T-04')?.requirementsVersion, 1)

    // 暂停第 6 单
    const paused6 = domain.control({ opId: 'pause-6', id: 'T-06', action: 'pause' })
    assert.ok(['pause_requested', 'paused'].includes(paused6.status))

    // 定向查询第 8 单
    assert.equal(domain.get('T-08')?.title, '任务-8')
    assert.equal(domain.listSummaries({ all: true }).length, 10)
  } finally {
    domain.close()
  }
})

test('目标 02：父子工单权限收敛、级联取消、阻断新派生、子未静默阻止父完工及结果聚合', async () => {
  const workspace = tempWorkspace('sa-subtask-')
  const otherDir = tempWorkspace('sa-subtask-other-')
  const domain = new Domain({ dbPath: ':memory:', settings: DEFAULT_HOST_ROUTING_SETTINGS })
  const adapter = new InMemoryExecutorAdapter()
  try {
    const [parent] = domain.submit({
      opId: 'parent-1',
      workspace,
      channel: { surface: 'codex-cli', clientSessionId: 'front-sub' },
      message: 'parent task',
      tasks: [{
        title: '父工单',
        instructions: '协调子工单',
        mode: 'exclusive_exec',
        role: 'worker',
        budgetTokens: 5000,
      }],
    })
    assert.ok(parent)

    // 扩权拒绝：mode / delivery / workspace / budget
    assert.throws(() => domain.spawnChildTicket({
      opId: 'bad-mode', parentTicketId: parent.id, title: 'bad', instructions: 'x', mode: 'write',
    }), /权限/)
    assert.throws(() => domain.spawnChildTicket({
      opId: 'bad-delivery', parentTicketId: parent.id, title: 'bad', instructions: 'x', gitDeliveryMode: 'push_pr',
    }), /交付模式/)
    assert.throws(() => domain.spawnChildTicket({
      opId: 'bad-ws', parentTicketId: parent.id, title: 'bad', instructions: 'x', workspace: otherDir,
    }), /目录/)
    assert.throws(() => domain.spawnChildTicket({
      opId: 'bad-budget', parentTicketId: parent.id, title: 'bad', instructions: 'x', budgetTokens: 99999,
    }), /预算/)

    // 合法派生两个只读子工单
    const child1 = domain.spawnChildTicket({
      opId: 'child-1', parentTicketId: parent.id, title: '子1', instructions: 'read1', mode: 'live_read', budgetTokens: 1000,
    })
    const child2 = domain.spawnChildTicket({
      opId: 'child-2', parentTicketId: parent.id, title: '子2', instructions: 'read2', mode: 'live_read', budgetTokens: 1000,
    })
    assert.equal(child1.parentTicketId, parent.id)
    assert.deepEqual(domain.get(parent.id)?.childTicketIds, [child1.id, child2.id])

    await domain.dispatchTick({ memory: adapter })
    const pRun = domain.get(parent.id)!
    // 子工单仍在运行时，父工单即使上报也不得完成
    adapter.markExited(pRun.assignmentId!)
    const blockedParent = await domain.complete(parent.id, {
      assignmentId: pRun.assignmentId!, generation: pRun.generation,
      requirementsVersion: pRun.requirementsVersion, accepted: true, summary: 'parent done early',
    }, adapter)
    assert.equal(blockedParent.status, 'needs_reconcile')
    assert.match(blockedParent.waitReason ?? '', /未结束的子工单/)

    // 父取消应级联取消所有非终态子工单，并阻止继续派生新子工单
    domain.control({ opId: 'cancel-parent', id: parent.id, action: 'cancel' })
    assert.ok(['cancel_requested', 'cancelled'].includes(domain.get(child1.id)!.status))
    assert.ok(['cancel_requested', 'cancelled'].includes(domain.get(child2.id)!.status))
    assert.throws(() => domain.spawnChildTicket({
      opId: 'child-after-cancel', parentTicketId: parent.id, title: '子3', instructions: 'nope', mode: 'live_read',
    }), /不允许派生/)

    const tree = domain.getSubtaskTree(parent.id)
    assert.equal(tree.children.length, 2)
  } finally {
    domain.close()
  }
})

test('目标 03：优先级调度顺序与排队原因可解释', async () => {
  const workspace = tempWorkspace('sa-prio-')
  const settings = {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    pools: {
      ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers: 1 },
    },
  }
  const domain = new Domain({ dbPath: ':memory:', settings })
  const adapter = new InMemoryExecutorAdapter()
  try {
    domain.submit({
      opId: 'prio-test',
      workspace,
      channel: { surface: 'codex-cli', clientSessionId: 'p' },
      message: 'prio',
      tasks: [
        { title: '低优', instructions: 'low', mode: 'live_read', role: 'worker', priority: 1 },
        { title: '高优', instructions: 'high', mode: 'live_read', role: 'worker', priority: 50 },
      ],
    })
    const tick = await domain.dispatchTick({ memory: adapter })
    assert.deepEqual(tick.launched, ['T-02'])
    assert.match(domain.get('T-01')?.queueReason ?? '', /并发已满/)
  } finally {
    domain.close()
  }
})
