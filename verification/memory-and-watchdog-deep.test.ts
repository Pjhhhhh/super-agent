/** @author Pjh 目标 13/15：长期记忆候选/晋升/分类/遗忘与独立 Watchdog 基础设施诊断、问因及策略回滚。 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callDecisionMemory } from '../src/decision-memory.ts'
import { Domain } from '../src/domain.ts'
import {
  IndependentWatchdog,
  applyWatchdogPolicyAdjustment,
  listWatchdogPolicyHistory,
  rollbackWatchdogPolicy,
} from '../src/independent-watchdog.ts'
import { resolvePaths } from '../src/paths.ts'

test('目标 15：长期记忆候选提取不进默认召回，confirm 晋升后可按 category 检索，forget 后不可召回', () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'sa-mem-deep-')))
  const dbPath = join(workspace, 'state.sqlite')
  const channel = { surface: 'codex-cli' as const, clientSessionId: 'm1' }
  const domain = new Domain({ dbPath })
  const call = (args: Record<string, unknown>) => callDecisionMemory(domain, { workspace, channel }, args).structuredContent
  try {
    domain.submit({
      opId: 'sub-m', workspace, channel, message: 'seed',
      tasks: [{ title: 't', role: 'worker', mode: 'live_read', instructions: 'seed' }],
    })
    // 1. propose 候选记忆：默认 recall 不返回，includeCandidates=true 才可见
    const prop = call({
      action: 'propose', topic: '构建约定', opId: 'p1', sourceRef: 'T-01',
      text: '优先跑隔离验证', category: 'lesson', confidence: 0.7,
    })
    assert.equal((prop as any).revision, 1)
    assert.deepEqual((call({ action: 'recall' }) as any).items, [])
    const withCand = (call({ action: 'recall', includeCandidates: true, category: 'lesson' }) as any).items
    assert.equal(withCand.length, 1)
    assert.equal(withCand[0].state, 'candidate')

    // 2. confirm 晋升为有效决定
    call({
      action: 'confirm', topic: '构建约定', opId: 'c1', sourceRef: 'T-01',
      expectedRevision: 1,
    })
    const active = (call({ action: 'recall', category: 'lesson' }) as any).items
    assert.equal(active.length, 1)
    assert.equal(active[0].state, 'active')
    assert.deepEqual((call({ action: 'recall', category: 'preference' }) as any).items, [])

    // 3. forget 彻底遗忘
    call({
      action: 'forget', topic: '构建约定', opId: 'f1', sourceRef: 'T-01',
      expectedRevision: 2,
    })
    assert.deepEqual((call({ action: 'recall', includeCandidates: true }) as any).items, [])
    const hist = (call({ action: 'history', topic: '构建约定' }) as any).items
    assert.equal(hist[0].state, 'forgotten')
  } finally {
    domain.close()
  }
})

test('目标 13：独立 Watchdog 识别遗留租约/worktree/未确认交付、可追溯问因及策略版本化回滚', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-wd-deep-')))
  const paths = resolvePaths({ homeDir: root })
  mkdirSync(paths.worktreeDir, { recursive: true })
  mkdirSync(join(paths.worktreeDir, 'orphan-tree-99'), { recursive: true })
  const domain = new Domain({ dbPath: paths.dbPath })
  try {
    const [t] = domain.submit({
      opId: 'wd-t1', workspace: root,
      channel: { surface: 'codex-cli', clientSessionId: 'wd-s' },
      message: 'check',
      tasks: [{ title: 't1', instructions: 'run', mode: 'write', role: 'worker' }],
    })
    // 人工注入一条遗留租约（工单已取消）
    domain.control({ opId: 'wd-cancel', id: t!.id, action: 'cancel' })
    domain.store.acquireLease({
      workspaceDir: root, ticketId: t!.id, repoCommonDir: root,
      assignmentId: 'ghost-a1', generation: 1, mode: 'write', dirty: true,
      acquiredAt: new Date().toISOString(),
    })

    const wd = new IndependentWatchdog(paths, { wakeTime: async () => null })
    const snap = await wd.inspectOnce()
    assert.ok((snap as any).infrastructure.orphanedWorktrees.includes('orphan-tree-99'))
    assert.equal((snap as any).infrastructure.orphanedLeases.length, 1)

    const explanation = await wd.explainTicket(t!.id)
    assert.equal(explanation.ticketId, t!.id)
    assert.equal(explanation.status, 'cancelled')
    assert.ok(explanation.recommendation)
    assert.ok(Array.isArray(explanation.evidenceRefs))
    // 严守只读：Watchdog 不得自行释放租约或改工单状态
    assert.equal(domain.store.listLeases().length, 1)

    // 策略版本化调整与回滚
    const v1 = applyWatchdogPolicyAdjustment(paths, {
      opId: 'wp-1', author: 'user', reason: '放宽阈值', hardTimeoutMs: 600_000,
    })
    const v2 = applyWatchdogPolicyAdjustment(paths, {
      opId: 'wp-2', author: 'user', reason: '测试误配', hardTimeoutMs: 120_000,
    })
    assert.equal(v1.version, 1)
    assert.equal(v2.version, 2)
    assert.equal(listWatchdogPolicyHistory(paths).length, 2)
    const rb = rollbackWatchdogPolicy(paths, 1)
    assert.equal(rb.hardTimeoutMs, 600_000)
    assert.ok(existsSync(join(paths.homeDir, 'watchdog-policy-history.json')))
  } finally {
    domain.close()
  }
})
