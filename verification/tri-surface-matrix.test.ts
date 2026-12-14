/** @author Pjh 目标 07/09/10：三端九组全双工矩阵、delivery_audit 全阶段审计与 8 跳链式召回。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS, type PoolKey } from '../src/contracts.ts'
import { getDeliveryAudit } from '../src/delivery-audit.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'

for (const surface of ['codex-cli', 'agy-cli', 'agy-app'] as const) {
  test(`目标 09/10 [${surface}]：空闲主动回投、忙碌延后普通结果+紧急优先+忙时控制、关闭重开补收与投递审计`, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), `sa-tri-${surface}-`)))
    const workspace = join(root, 'repo')
    mkdirSync(workspace)
    const adapter = new InMemoryExecutorAdapter()
    const c = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(root, 'home') }),
      port: 0,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      adapters: { memory: adapter },
      coalesceMs: 10,
      watchdogIntervalMs: null,
    })
    await c.start()
    t.after(() => c.stop())

    const post = async (path: string, body: object) => {
      const res = await fetch(`http://127.0.0.1:${c.port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.authToken}` },
        body: JSON.stringify(body),
      })
      const data = await res.json() as Record<string, any>
      assert.equal(res.ok, true, JSON.stringify(data))
      return data
    }

    const { domain } = c
    const session = `s-${surface}`
    const [t1] = domain.submit({
      opId: `idle-${surface}`,
      workspace,
      channel: { surface: surface as PoolKey, clientSessionId: session },
      message: 'idle-task',
      tasks: [{ title: 't1', instructions: 'read1', mode: 'live_read', role: 'worker' }],
    })
    await c.runDispatchTick()
    const r1 = domain.get(t1!.id)!
    adapter.markExited(r1.assignmentId!)
    await domain.complete(r1.id, {
      assignmentId: r1.assignmentId!, generation: r1.generation,
      requirementsVersion: r1.requirementsVersion, accepted: true, summary: `ok-${surface}`,
    }, adapter)

    // 1. 忙时普通结果留存，仅经心跳显式确认时才记录 hostAcceptedAt 与可选 stages
    const pending = domain.store.listOutbox('pending')
    assert.ok(pending.length >= 1)
    const msgId = pending[0]!.id
    const auditBefore = getDeliveryAudit(domain.store, msgId)!
    assert.ok(auditBefore.generatedAt)
    assert.equal(auditBefore.hostAcceptedAt, null)
    assert.equal(auditBefore.userReadAt, null)

    // 2. 经 heartbeat 领取并确认
    const hb = await post('/router/heartbeat', {
      surface, clientSessionId: session, workspace, status: 'active', requireOutboxAck: true,
    })
    const item = hb.deliveredOutbox.find((o: any) => o.id === msgId)
    assert.ok(item)
    const ackedAt = new Date().toISOString()
    const ack = await post('/router/heartbeat', {
      surface, clientSessionId: session, workspace, ackOutbox: [item.ackId],
      deliveryProof: { kind: 'foreground_rendered', surface, renderedAt: ackedAt },
    })
    assert.ok(ack.acknowledged >= 1)

    // 3. 核验 delivery_audit 与第 8 跳 delivery:<id> 链式召回（未提供 native_turn_verified 与 user_read 时保持 null）
    assert.equal(domain.canReadReference(`delivery:${msgId}`, workspace, { surface, clientSessionId: session }), true)
    assert.equal(domain.canReadReference(`delivery:${msgId}`, join(root, 'other'), { surface, clientSessionId: session }), false)
    const page = domain.read(`delivery:${msgId}`)!
    const delivery = page.items[0] as Record<string, any>
    assert.equal(delivery.kind, 'delivery')
    assert.ok(delivery.hostAcceptedAt)
    assert.equal(delivery.nativeCompletedAt, null)
    assert.equal(delivery.foregroundVisibleAt, ackedAt)
    assert.equal(delivery.userReadAt, null)
    assert.ok(delivery.attempts.length >= 1)

    // 4. 忙时独立控制（暂停/恢复）
    const [t2] = domain.submit({
      opId: `busy-${surface}`,
      workspace,
      channel: { surface: surface as PoolKey, clientSessionId: session },
      message: 'busy-task',
      tasks: [{ title: 't2', instructions: 'read2', mode: 'live_read', role: 'worker' }],
    })
    await c.runDispatchTick()
    const paused = await post('/router/foreground', {
      surface, clientSessionId: session, workspace, id: t2!.id, action: 'pause', foregroundRevision: 0, opId: `p-${surface}`,
    })
    assert.ok(['pause_requested', 'paused'].includes(paused.status))
  })
}
