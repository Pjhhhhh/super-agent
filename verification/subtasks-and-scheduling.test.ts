/** @author Pjh */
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

    const updated3 = domain.follow({ id: 'T-03', opId: 'upd-3', text: '仅输出根因摘要' })
    assert.equal(updated3.requirementsVersion, 2)
    assert.equal(domain.get('T-04')?.requirementsVersion, 1)

    const paused6 = domain.control({ opId: 'pause-6', id: 'T-06', action: 'pause' })
    assert.ok(['pause_requested', 'paused'].includes(paused6.status))

    assert.equal(domain.get('T-08')?.title, '任务-8')
    assert.equal(domain.listSummaries({ all: true }).length, 10)
  } finally {
    domain.close()
  }
})

test('只读工单拒绝追加扩权，普通追加沿用原 Mandate 且重放不重复升版', t => {
  const domain = new Domain({ dbPath: ':memory:' })
  t.after(() => domain.close())
  const [ticket] = domain.submit({
    opId: 'read', workspace: tempWorkspace('sa-follow-'), message: '检查原因',
    tasks: [{ title: '排查', instructions: '只读排查', mode: 'live_read', role: 'worker' }],
  })
  const mandate = domain.store.tickets.get(ticket.coreId)!.mandate
  assert.equal(mandate.scope, 'live_read')
  assert.equal(mandate.strength, 'explicit')
  for (const mode of ['write', 'exclusive_exec'] as const) {
    assert.throws(() => domain.follow({ opId: mode, id: ticket.id, text: '扩大范围', mode }), /授权/)
  }
  assert.equal(domain.get(ticket.id)?.requirementsVersion, 1)
  const follow = { opId: 'more', id: ticket.id, text: '补充证据' }
  assert.equal(domain.follow(follow).mode, 'live_read')
  assert.equal(domain.follow(follow).requirementsVersion, 2)
  assert.deepEqual(domain.store.tickets.get(ticket.coreId)!.mandate, mandate)
})

test('报告就绪后等全部工作 Thread 关闭，仅读取上下文的 Thread 不阻止结单', async t => {
  const domain = new Domain({ dbPath: ':memory:' })
  t.after(() => domain.close())
  const adapter = new InMemoryExecutorAdapter()
  const [ticket, dependent] = domain.submit({
    opId: 'tracked', workspace: tempWorkspace('sa-tracked-'), message: '核对变更',
    tasks: [
      { key: 'review', title: '核对', instructions: '跟踪变更', mode: 'live_read', role: 'worker' },
      { title: '汇总', instructions: '汇总证据', mode: 'live_read', role: 'worker', dependencies: ['review'] },
    ],
  })
  for (const thread of ['github:pr1', 'github:pr2', 'github:issue']) {
    domain.subscribeThread({ opId: thread, ticketId: ticket.id, thread, contextOnly: thread === 'github:issue' })
  }
  await domain.dispatchTick({ memory: adapter })
  const running = domain.get(ticket.id)!
  adapter.markExited(running.assignmentId!)
  const ready = await domain.complete(ticket.id, {
    assignmentId: running.assignmentId!, generation: running.generation,
    requirementsVersion: running.requirementsVersion, accepted: true, summary: '核对完毕',
  }, adapter)
  assert.equal(ready.status, 'waiting')
  assert.equal(ready.holdsSlot, false)
  assert.ok(ready.refs.report)
  assert.equal(domain.store.tickets.get(ticket.coreId)?.assignments.at(-1)?.report?.state, 'ready')
  assert.equal(domain.get(dependent.id)?.status, 'waiting')
  const context = domain.ingestEvent({
    opId: 'context', source: 'github', thread: 'github:issue', human: true, text: '补充背景资料',
  })
  assert.deepEqual(context.fanoutTicketIds, [ticket.id])
  assert.equal(domain.get(ticket.id)?.requirementsVersion, 1)
  assert.equal(domain.get(ticket.id)?.refs.report, ready.refs.report)
  assert.equal(domain.get(ticket.id)?.status, 'waiting')
  assert.deepEqual((await domain.dispatchTick({ memory: adapter })).launched, [])
  const at = new Date().toISOString()
  domain.threadClosed({ opId: 'first', thread: 'github:pr1', outcome: 'closed', at })
  assert.equal(domain.get(ticket.id)?.status, 'waiting')
  domain.threadClosed({ opId: 'second', thread: 'github:pr2', outcome: 'merged', at: new Date(Date.parse(at) + 1).toISOString() })
  assert.equal(domain.store.tickets.get(ticket.coreId)?.ended?.outcome, 'merged')
  assert.equal(domain.get(ticket.id)?.status, 'completed')
  assert.equal(domain.get(dependent.id)?.status, 'queued')
})

async function readyWithThread(domain: Domain, mode: 'live_read' | 'write' = 'live_read') {
  const adapter = new InMemoryExecutorAdapter()
  const [ticket] = domain.submit({
    opId: 'watch', workspace: tempWorkspace('sa-watch-'), message: '跟踪',
    tasks: [{ title: '核对', instructions: '跟踪变更', mode, role: 'worker' }],
  })
  const thread = 'github:pr'
  domain.subscribeThread({ opId: 'bind', ticketId: ticket.id, thread })
  const finish = () => {
    const running = domain.get(ticket.id)!
    adapter.markExited(running.assignmentId!)
    return domain.complete(ticket.id, {
      assignmentId: running.assignmentId!, generation: running.generation,
      requirementsVersion: running.requirementsVersion, accepted: true, summary: '已核对',
    }, adapter)
  }
  await domain.dispatchTick({ memory: adapter })
  const ready = await finish()
  assert.equal(ready.status, 'waiting')
  return { adapter, ticket, thread, finish, ready }
}

test('迟到关闭前只收到上下文时保留原报告，不重派工作', async t => {
  const domain = new Domain({ dbPath: ':memory:' })
  t.after(() => domain.close())
  const { adapter, ticket, thread, ready } = await readyWithThread(domain)
  domain.subscribeThread({ opId: 'ctx', ticketId: ticket.id, thread: 'github:issue', contextOnly: true })
  domain.ingestEvent({ opId: 'background', source: 'github', thread: 'github:issue', human: true, text: '仅作参考' })
  domain.threadClosed({ opId: 'late', thread, outcome: 'merged', at: '2020-01-01T00:00:00Z' })
  assert.equal(domain.get(ticket.id)?.status, 'completed')
  assert.equal(domain.get(ticket.id)?.refs.report, ready.refs.report)
  assert.equal(domain.store.tickets.get(ticket.coreId)?.ended?.outcome, 'merged')
  assert.deepEqual((await domain.dispatchTick({ memory: adapter })).launched, [])
})

test('外部自动输入不能自行恢复写入，迟到关闭后明确恢复仍可处理原输入', async t => {
  const domain = new Domain({ dbPath: ':memory:' })
  t.after(() => domain.close())
  const { adapter, ticket, thread, finish } = await readyWithThread(domain, 'write')
  domain.ingestEvent({ opId: 'ci', source: 'github', thread, human: false, text: '外部检查有变' })
  domain.threadClosed({ opId: 'late', thread, outcome: 'merged', at: '2020-01-01T00:00:00Z' })
  domain.unsubscribeThread({ opId: 'drop', thread, ticketId: ticket.id })
  assert.equal(domain.get(ticket.id)?.status, 'paused')
  assert.deepEqual((await domain.dispatchTick({ memory: adapter })).launched, [])
  assert.throws(
    () => domain.control({ opId: 'resume', id: ticket.id, action: 'resume' }),
    /未审批的外部输入/,
  )
  const att = domain.store.listAttentions(ticket.id).find(a => a.status === 'pending' && a.assignmentId.startsWith('event-approval:'))!
  assert.ok(att)
  domain.resolveAttention({ opId: 'approve-ci', attentionId: att.id, allow: true })
  assert.equal(domain.get(ticket.id)?.refs.report, null)
  assert.deepEqual((await domain.dispatchTick({ memory: adapter })).launched, [ticket.id])
  const next = domain.get(ticket.id)!
  assert.match(adapter.inspectSession(next.assignmentId!)!.ctx.instructions, /外部检查有变/)
  assert.equal((await finish()).status, 'completed')
})

for (const unsubscribe of [false, true]) {
  test(`自动输入遇到迟到关闭${unsubscribe ? '再退订上下文' : ''}，由新 Assignment 处理后结单`, async t => {
    const domain = new Domain({ dbPath: ':memory:' })
    t.after(() => domain.close())
    const { adapter, ticket, thread, finish, ready } = await readyWithThread(domain)
    const context = 'github:issue'
    domain.subscribeThread({ opId: 'context', ticketId: ticket.id, thread: context, contextOnly: true })
    const input = { opId: 'ci', source: 'github', thread, human: false, text: '自动检查发现新失败' }
    const receipt = domain.ingestEvent(input)
    assert.deepEqual(domain.ingestEvent(input), receipt)
    domain.threadClosed({ opId: 'late', thread, outcome: 'merged', at: '2020-01-01T00:00:00Z' })
    if (unsubscribe) {
      assert.ok(domain.unsubscribeThread({ opId: 'drop', thread: context }).unsubscribed)
    }
    assert.equal(domain.store.tickets.get(ticket.coreId)?.ended, undefined)
    const queued = domain.get(ticket.id)!
    assert.equal(queued.status, 'queued')
    assert.equal(queued.refs.report, null)
    assert.equal(queued.requirementsVersion, 1)
    assert.deepEqual((await domain.dispatchTick({ memory: adapter })).launched, [ticket.id])
    const next = domain.get(ticket.id)!
    assert.equal(next.generation, ready.generation + 1)
    assert.match(adapter.inspectSession(next.assignmentId!)!.ctx.instructions, /自动检查发现新失败/)
    assert.equal((await finish()).status, 'completed')
    assert.equal(domain.store.tickets.get(ticket.coreId)?.ended?.outcome, 'merged')
  })
}

test('等待 Thread 时可以追加要求，迟到的关闭事件须等新 Assignment 报告就绪', async t => {
  const domain = new Domain({ dbPath: ':memory:' })
  t.after(() => domain.close())
  const { adapter, ticket, thread, finish } = await readyWithThread(domain)
  const updated = domain.follow({ id: ticket.id, opId: 'resume', text: '核对补丁' })
  assert.equal(updated.status, 'queued')
  assert.equal(updated.refs.report, null)
  await domain.dispatchTick({ memory: adapter })
  domain.threadClosed({ opId: 'late', thread, outcome: 'closed', at: '2020-01-01T00:00:00Z' })
  assert.equal(domain.get(ticket.id)?.status, 'running')
  assert.equal(domain.store.tickets.get(ticket.coreId)?.ended, undefined)
  assert.equal((await finish()).status, 'completed')
  assert.equal(domain.store.tickets.get(ticket.coreId)?.ended?.outcome, 'closed')
})

for (const action of ['关闭', '退订']) {
  test(`失败子工单恢复后，${action}工作 Thread 须等子工单结束才能完成父工单`, async t => {
    const domain = new Domain({ dbPath: ':memory:' })
    t.after(() => domain.close())
    const adapter = new InMemoryExecutorAdapter()
    const [parent] = domain.submit({
      opId: 'parent', workspace: tempWorkspace('sa-resume-child-'), message: '跟踪变更',
      tasks: [{ title: '核对', instructions: '跟踪变更', mode: 'live_read', role: 'worker' }],
    })
    const thread = 'github:pr'
    domain.subscribeThread({ opId: 'bind', ticketId: parent.id, thread })
    const child = domain.spawnChildTicket({
      opId: 'child', parentTicketId: parent.id, title: '复核', instructions: '复核变更', mode: 'live_read',
    })
    await domain.dispatchTick({ memory: adapter })
    const first = domain.get(child.id)!
    adapter.markExited(first.assignmentId!)
    assert.equal(domain.fail(child.id, '复核失败', first.assignmentId!, first.generation).status, 'failed')

    const finish = (id: string) => {
      const running = domain.get(id)!
      adapter.markExited(running.assignmentId!)
      return domain.complete(id, {
        assignmentId: running.assignmentId!, generation: running.generation,
        requirementsVersion: running.requirementsVersion, accepted: true, summary: '已核对',
      }, adapter)
    }
    const ready = await finish(parent.id)
    assert.equal(ready.status, 'waiting')
    const at = new Date().toISOString()
    const endThread = () => action === '退订'
      ? domain.unsubscribeThread({ opId: 'unbind', ticketId: parent.id, thread })
      : domain.threadClosed({ opId: 'close', thread, outcome: 'merged', at })

    assert.equal(domain.control({ opId: 'resume', id: child.id, action: 'resume' }).status, 'queued')
    assert.throws(endThread, /未结束的子工单/)
    await domain.dispatchTick({ memory: adapter })
    assert.equal(domain.get(child.id)?.status, 'running')
    assert.throws(endThread, /未结束的子工单/)
    assert.equal(domain.get(parent.id)?.status, 'waiting')
    assert.equal(domain.store.tickets.get(parent.coreId)?.ended, undefined)

    assert.equal((await finish(child.id)).status, 'completed')
    endThread()
    assert.equal(domain.get(parent.id)?.status, 'completed')
    assert.equal(domain.get(parent.id)?.refs.report, ready.refs.report)
    assert.equal(domain.store.tickets.get(parent.coreId)?.ended?.outcome, action === '退订' ? 'completed' : 'merged')
  })

  test(`等待工作 Thread ${action}时禁止派生子工单，原报告可正常结单`, async t => {
    const domain = new Domain({ dbPath: ':memory:' })
    t.after(() => domain.close())
    const { ticket, thread, ready } = await readyWithThread(domain)
    assert.throws(() => domain.spawnChildTicket({
      opId: 'child', parentTicketId: ticket.id, title: '补充', instructions: '复核变更',
    }), /不允许派生子工单/)
    assert.equal(domain.list({ all: true }).length, 1)
    if (action === '退订') {
      domain.unsubscribeThread({ opId: 'unbind', ticketId: ticket.id, thread })
    } else {
      domain.threadClosed({ opId: 'close', thread, outcome: 'merged', at: new Date().toISOString() })
    }
    assert.equal(domain.get(ticket.id)?.status, 'completed')
    assert.equal(domain.get(ticket.id)?.refs.report, ready.refs.report)
    assert.equal(domain.store.tickets.get(ticket.coreId)?.ended?.outcome, action === '退订' ? 'completed' : 'merged')
  })
}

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
    adapter.markExited(pRun.assignmentId!)
    const blockedParent = await domain.complete(parent.id, {
      assignmentId: pRun.assignmentId!, generation: pRun.generation,
      requirementsVersion: pRun.requirementsVersion, accepted: true, summary: 'parent done early',
    }, adapter)
    assert.equal(blockedParent.status, 'verifying')
    assert.match(blockedParent.waitReason ?? '', /等待子工单全部结束/)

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
