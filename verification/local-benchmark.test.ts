import assert from 'node:assert/strict'
import test from 'node:test'
import { batch, distribution, replay } from './local-benchmark.ts'

test('离线回放核对同一批请求、订阅追加、取消、完工及确认，不把回执当作用户可见', async () => {
  for (const [strategy, fast, delegated] of [
    ['subscribed', 8, 3], ['without_direct', 0, 3],
    ['single_neutral', 0, 0], ['single_prefer_delegation', 0, 1],
  ] as const) {
    const { counts, ms } = await replay(strategy, 1)
    assert.deepEqual(counts, { messages: 60, requests: 4, completed: 3, cancelled: 1,
      direct: fast, routed: 59 - fast, delegated, incomplete: 1, unfinished: 0,
      undelivered: 0, repeated: 0, misrouted: 0, overDeadline: 0 })
    assert.equal(ms.accepted.length, 4)
    assert.equal(ms.started.length, 4)
    assert.equal(ms.tool.length, 3)
    assert.equal(ms.completed.length, 3)
    assert.equal(ms.acknowledged.length, 3)
    assert.ok(ms.acknowledged.every((t, i) => t >= ms.completed[i]!))
    assert.deepEqual(distribution(ms.visible), { n: 0, min: null, max: null, p50: null, p95: null })
  }
})

test('批量回放核对真实 Decision 与覆盖的 Trigger，分别统计分母', async () => {
  const single = await batch(1)
  assert.equal(single.decisions, 1)
  assert.equal(single.meanBatch, 1)
  const burst = await batch(40)
  assert.equal(burst.candidates, 40)
  assert.equal(burst.callMs.n, burst.decisions)
  assert.equal(burst.meanBatch, 40 / burst.decisions)
  assert.ok(Math.abs(burst.perDecisionMs * burst.decisions - burst.perTriggerMs * 40) < 1e-6)
  assert.ok(burst.decisions < 40)
  assert.deepEqual(distribution([3, 1, 2]), { n: 3, min: 1, max: 3, p50: 2, p95: 3 })
})
