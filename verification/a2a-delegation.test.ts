/** @author Pjh 目标 16：本机双独立实例 A2A 委派闭环（授权、进度、Attention、验收、撤权、防敏感泄漏与独立审计）。 */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  acceptA2A,
  answerA2AAttention,
  completeA2A,
  delegateA2A,
  raiseA2AAttention,
  readA2AAudit,
  reportA2AProgress,
  revokeA2A,
} from '../src/a2a-delegation.ts'
import { Domain } from '../src/domain.ts'

test('目标 16：双独立实例 A2A 委派闭环、重放防护、撤权阻断、敏感标记拦截与双向审计', () => {
  const homeA = realpathSync(mkdtempSync(join(tmpdir(), 'sa-a2a-a-')))
  const homeB = realpathSync(mkdtempSync(join(tmpdir(), 'sa-a2a-b-')))
  const dA = new Domain({ dbPath: join(homeA, 'state.sqlite') })
  const dB = new Domain({ dbPath: join(homeB, 'state.sqlite') })
  try {
    const expiresAt = '2027-06-01T00:00:00.000Z'
    // 敏感标记拦截
    assert.throws(() => delegateA2A({
      fromHome: homeA, toHome: homeB, opId: 'sec-1', scope: 'use SA_CANARY_SECRET_999', expiresAt,
    }), /敏感凭据/)

    // 发起委派与同 opId 重放幂等
    const offered = delegateA2A({
      fromHome: homeA, toHome: homeB, opId: 'dlg-1', scope: '只读核对单测结果', maxMode: 'live_read',
      budgetTokens: 2000, expiresAt,
    })
    assert.equal(offered.status, 'offered')
    const replayed = delegateA2A({
      fromHome: homeA, toHome: homeB, opId: 'dlg-1', scope: '只读核对单测结果', maxMode: 'live_read',
      budgetTokens: 2000, expiresAt,
    })
    assert.equal(replayed.id, offered.id)
    assert.throws(() => delegateA2A({
      fromHome: homeA, toHome: homeB, opId: 'dlg-1', scope: '篡改意图', expiresAt,
    }), /不同委派意图/)

    // 接受 → 进度 → Attention → 答复 → 完工
    assert.equal(acceptA2A(homeB, homeA, offered.id).status, 'accepted')
    assert.equal(reportA2AProgress(homeB, homeA, offered.id, 'running checks').status, 'running')
    assert.equal(raiseA2AAttention(homeB, homeA, offered.id, '确认范围?').status, 'waiting')
    assert.equal(answerA2AAttention(homeA, homeB, offered.id, '确认').status, 'running')
    const done = completeA2A(homeB, homeA, offered.id, '全部通过', 'report:fake-1')
    assert.equal(done.status, 'completed')
    assert.equal(done.reportRef, 'report:fake-1')

    // 双方零共享业务工单
    assert.equal(dA.list().length, 0)
    assert.equal(dB.list().length, 0)

    // 撤权测试：未完成任务撤权后禁止继续上报进度
    const second = delegateA2A({
      fromHome: homeA, toHome: homeB, opId: 'dlg-2', scope: '次要只读任务', expiresAt,
    })
    acceptA2A(homeB, homeA, second.id)
    assert.equal(revokeA2A(homeA, homeB, second.id).status, 'revoked')
    assert.throws(() => reportA2AProgress(homeB, homeA, second.id, 'late'), /不能上报进度/)

    // 双向独立审计
    assert.ok(readA2AAudit(homeA).length >= 6)
    assert.ok(readA2AAudit(homeB).length >= 6)
  } finally {
    dA.close()
    dB.close()
  }
})
