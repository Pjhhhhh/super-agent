/** @author Pjh 目标 14/15/17：多模型协同路由与预算降级、隐私防泄漏 canary 审计与长程联合验收。 */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { selectRoleModel } from '../src/model-router.ts'
import { assertNoSecrets, scanAndRedactSecrets } from '../src/privacy-guard.ts'

test('目标 15：多模型按角色/复杂度选型、失败降级链与 Token 预算超限阻断', () => {
  const base = { model: 'primary-model' }
  const fb = [{ model: 'fallback-1', reasoningEffort: 'low' as const }]

  const r1 = selectRoleModel({ role: 'router', complexity: 'simple', baseModel: base })
  assert.equal(r1.allowed, true)
  assert.equal(r1.reasoningEffort, 'low')
  assert.equal(r1.degraded, false)

  const wComplex = selectRoleModel({ role: 'worker', complexity: 'complex', baseModel: base })
  assert.equal(wComplex.reasoningEffort, 'high')

  const degraded = selectRoleModel({
    role: 'worker', complexity: 'complex', baseModel: base, fallbackModels: fb, failedAttempts: 1,
  })
  assert.equal(degraded.allowed, true)
  assert.equal(degraded.degraded, true)
  assert.equal(degraded.selected.model, 'fallback-1')

  const overBudget = selectRoleModel({
    role: 'worker', complexity: 'standard', baseModel: base, spentTokens: 5000, budgetTokens: 5000,
  })
  assert.equal(overBudget.allowed, false)
  assert.match(overBudget.reason, /预算/)
})

test('目标 17：合成敏感标记 canary secret 扫描、脱敏与强拦截', () => {
  const canary = 'SA_CANARY_SECRET_alpha42'
  const raw = `log line with ${canary} and ghp_1234567890abcdefghij`
  const scanned = scanAndRedactSecrets(raw)
  assert.equal(scanned.hasSecret, true)
  assert.equal(scanned.matchCount, 2)
  assert.ok(!scanned.redacted.includes(canary))
  assert.ok(!scanned.redacted.includes('ghp_1234567890abcdefghij'))
  assert.throws(() => assertNoSecrets(raw, '日志导出'), /敏感凭据/)
  assertNoSecrets('clean message without tokens', '日志导出')
})

test('联合验收：连续批量提交 24 单、并发执行与全部完成后零残留租约', async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'sa-joint-24-')))
  const domain = new Domain({ dbPath: ':memory:', settings: DEFAULT_HOST_ROUTING_SETTINGS })
  const adapter = new InMemoryExecutorAdapter()
  try {
    const tasks = Array.from({ length: 24 }, (_, i) => ({
      title: `联合-${i + 1}`,
      instructions: `read-${i + 1}`,
      mode: 'live_read' as const,
      role: 'worker' as const,
    }))
    domain.submit({
      opId: 'joint-24', workspace,
      channel: { surface: 'codex-cli', clientSessionId: 'joint-s' },
      message: 'long-run', tasks,
    })
    let rounds = 0
    while (rounds++ < 10) {
      await domain.dispatchTick({ memory: adapter })
      const running = domain.listSummaries({ all: true }).filter(t => t.status === 'running')
      if (!running.length) break
      for (const r of running) {
        adapter.markExited(r.assignmentId!)
        await domain.complete(r.id, {
          assignmentId: r.assignmentId!, generation: r.generation,
          requirementsVersion: r.requirementsVersion, accepted: true, summary: `done-${r.id}`,
        }, adapter)
      }
    }
    const all = domain.listSummaries({ all: true })
    assert.equal(all.length, 24)
    assert.equal(all.filter(t => t.status === 'completed').length, 24)
    assert.equal(domain.store.listLeases().length, 0)
  } finally {
    domain.close()
  }
})
