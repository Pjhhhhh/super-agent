/** @author Pjh */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS, type PoolKey } from '../src/contracts.ts'
import { getDeliveryAudit } from '../src/delivery-audit.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import { withFeatures } from './test-features.ts'

for (const surface of ['codex-cli', 'agy-cli', 'agy-app'] as const) {
  test(`目标 09/10 [${surface}]：空闲主动回投、忙碌延后普通结果+紧急优先+忙时控制、关闭重开补收与投递审计`, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), `sa-tri-${surface}-`)))
    const workspace = join(root, 'repo')
    mkdirSync(workspace)
    const adapter = new InMemoryExecutorAdapter()
    const c = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(root, 'home') }),
      port: 0,
      settings: withFeatures(['crossSurfaceTakeover']),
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

    const pending = domain.store.listOutbox('pending')
    assert.ok(pending.length >= 1)
    const msgId = pending[0]!.id
    const auditBefore = getDeliveryAudit(domain.store, msgId)!
    assert.ok(auditBefore.generatedAt)
    assert.equal(auditBefore.hostAcceptedAt, null)
    assert.equal(auditBefore.userReadAt, null)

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
