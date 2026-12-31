import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { OutboxRelay, type AgyAppPushTransport } from '../src/outbox-relay.ts'
import { Store } from '../src/store.ts'

function withTempStore(fn: (store: Store) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'sa-od-'))
  const store = new Store(join(dir, 'state.sqlite'))
  return fn(store).finally(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
}

function enqueueOutbox(store: Store, id: string, sessionId: string, workspace: string, text: string): void {
  store.enqueueOutbox({
    id,
    channel: { source: 'local:agy-app', thread: sessionId, address: { workspace } },
    kind: 'reply',
    text,
  }, true)
}

test('outbox-delivery: 空闲窗口无 nonce 推送、一次核销与跨会话拒绝', async () => {
  await withTempStore(async store => {
    const sentTexts: string[] = []
    const transport: AgyAppPushTransport = {
      async probeConversationIdle() { return { ok: true, idle: true } },
      async sendSyncTrigger(_ep, _cid, text) { sentTexts.push(text); return true },
    }
    const relay = new OutboxRelay({
      store,
      coalesceMs: 10,
      listSessions: () => [],
      notificationsEnabled: false,
      agyAppPushTransport: transport,
      idlePushRetryMs: 60_000,
    })
    try {
      relay.recordAgyAppEndpoint('agy-app', 'conv-1', { address: 'http://127.0.0.1:4321', csrfToken: 'tok-1' })
      enqueueOutbox(store, 'ob-1', 'conv-1', '/repo', 'done-result-full-text')
      await relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'conv-1' }, '/repo')

      assert.deepEqual(sentTexts, ['[后台回执] 同步结果'])
      assert.equal(
        relay.consumePushClaim({ surface: 'agy-app', clientSessionId: 'conv-other', normalizedWorkspace: '/repo' }).status,
        'not_found',
      )
      const okRes = relay.consumePushClaim({ surface: 'agy-app', clientSessionId: 'conv-1', normalizedWorkspace: '/repo' })
      assert.equal(okRes.status, 'ok')
      if (okRes.status === 'ok') {
        assert.ok(okRes.claim.markdown.includes('done-result-full-text'))
        assert.equal(okRes.claim.ackIds.length, 1)
      }
      assert.equal(
        relay.consumePushClaim({ surface: 'agy-app', clientSessionId: 'conv-1', normalizedWorkspace: '/repo' }).status,
        'not_found',
      )
    } finally {
      relay.stop()
    }
  })
})

test('outbox-delivery: active 态与非空闲探针延迟跳过，不预留不推送', async () => {
  await withTempStore(async store => {
    let probeCalls = 0
    let sendCalls = 0
    const transport: AgyAppPushTransport = {
      async probeConversationIdle() { probeCalls += 1; return { ok: true, idle: false } },
      async sendSyncTrigger() { sendCalls += 1; return true },
    }
    const relay = new OutboxRelay({
      store,
      coalesceMs: 10,
      listSessions: () => [],
      notificationsEnabled: false,
      agyAppPushTransport: transport,
      idlePushRetryMs: 60_000,
    })
    try {
      relay.recordAgyAppEndpoint('agy-app', 'conv-busy', { address: 'http://127.0.0.1:4321', csrfToken: 'tok-2' })
      enqueueOutbox(store, 'ob-busy', 'conv-busy', '/repo', 'wait-for-idle')
      store.upsertRouterSession({
        surface: 'agy-app',
        clientSessionId: 'conv-busy',
        workspaceDir: '/repo',
        status: 'active',
        transcriptPath: null,
        title: null,
        baselineUsage: null,
        tokenUsage: null,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      })
      await relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'conv-busy' }, '/repo')
      assert.equal(probeCalls, 0)
      assert.equal(sendCalls, 0)

      store.upsertRouterSession({
        surface: 'agy-app',
        clientSessionId: 'conv-busy',
        workspaceDir: '/repo',
        status: 'idle',
        transcriptPath: null,
        title: null,
        baselineUsage: null,
        tokenUsage: null,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:01.000Z',
      })
      await relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'conv-busy' }, '/repo')
      assert.equal(probeCalls, 1)
      assert.equal(sendCalls, 0)
      assert.equal(store.listOutbox('pending').length, 1)
    } finally {
      relay.stop()
    }
  })
})

test('outbox-delivery: 发送失败回滚 claim/ack、并发去重、>6 条全文保留与 stop 清理', async () => {
  await withTempStore(async store => {
    let attempt = 0
    let sendCalls = 0
    const transport: AgyAppPushTransport = {
      async probeConversationIdle() { return { ok: true, idle: true } },
      async sendSyncTrigger() {
        sendCalls += 1
        attempt += 1
        if (attempt === 1) return false
        if (attempt === 2) throw new Error('boom')
        return true
      },
    }
    const relay = new OutboxRelay({
      store,
      coalesceMs: 10,
      listSessions: () => [],
      notificationsEnabled: false,
      agyAppPushTransport: transport,
      idlePushRetryMs: 60_000,
    })
    try {
      relay.recordAgyAppEndpoint('agy-app', 'conv-r', { address: 'http://127.0.0.1:4321', csrfToken: 'tok-3' })
      for (let i = 1; i <= 7; i++) {
        enqueueOutbox(store, `ob-r-${i}`, 'conv-r', '/repo', `long-message-${i}-${'x'.repeat(280)}`)
      }

      await relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'conv-r' }, '/repo')
      assert.equal(relay.consumePushClaim({ surface: 'agy-app', clientSessionId: 'conv-r', normalizedWorkspace: '/repo' }).status, 'not_found')

      await relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'conv-r' }, '/repo')
      assert.equal(relay.consumePushClaim({ surface: 'agy-app', clientSessionId: 'conv-r', normalizedWorkspace: '/repo' }).status, 'not_found')

      await Promise.all([
        relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'conv-r' }, '/repo'),
        relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'conv-r' }, '/repo'),
      ])
      assert.equal(sendCalls, 3)

      const claimed = relay.consumePushClaim({ surface: 'agy-app', clientSessionId: 'conv-r', normalizedWorkspace: '/repo' })
      assert.equal(claimed.status, 'ok')
      if (claimed.status === 'ok') {
        assert.ok(claimed.claim.markdown.includes(`long-message-1-${'x'.repeat(280)}`))
        assert.ok(claimed.claim.markdown.includes(`long-message-7-${'x'.repeat(280)}`))
      }

      enqueueOutbox(store, 'ob-stop', 'conv-r', '/repo', 'after-stop')
      await relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'conv-r' }, '/repo')
      relay.stop()
      assert.equal(relay.consumePushClaim({ surface: 'agy-app', clientSessionId: 'conv-r', normalizedWorkspace: '/repo' }).status, 'not_found')
    } finally {
      relay.stop()
    }
  })
})

test('outbox-delivery: 有标题工单推送隐藏 T-编号与机器前缀并保留审批快捷操作提示', async () => {
  await withTempStore(async store => {
    const transport: AgyAppPushTransport = {
      async probeConversationIdle() { return { ok: true, idle: true } },
      async sendSyncTrigger() { return true },
    }
    const relay = new OutboxRelay({
      store,
      coalesceMs: 10,
      listSessions: () => [],
      notificationsEnabled: false,
      agyAppPushTransport: transport,
      idlePushRetryMs: 60_000,
    })
    try {
      store.insertTicketIndex({
        seq: 1,
        id: 'T-34',
        coreId: 'core-34',
        title: '优化项目文档与 README',
        summary: '等待审批',
        status: 'waiting',
        role: 'worker',
        accessMode: 'write',
        gitDeliveryMode: 'local_only',
        surface: 'agy-app',
        poolKey: 'agy-cli',
        clientSessionId: 'conv-title',
        workspaceDir: '/repo',
        repoCommonDir: '/repo/.git',
        isolateWorktree: false,
        requirementsVersion: 1,
        activeGeneration: 1,
        activeAssignmentId: 'asgn-34',
        stopTarget: null,
        gateRetries: 0,
        dependencies: [],
        waitReason: null,
        launchAttemptId: null,
        latestReportId: null,
        eventId: 'ev-34',
        threadKey: 'local:agy-app:conv-title',
        checkpointAt: null,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      })
      relay.recordAgyAppEndpoint('agy-app', 'conv-title', { address: 'http://127.0.0.1:4321', csrfToken: 'tok-title' })
      store.enqueueOutbox({
        id: 'ob-title-1',
        channel: { source: 'local:agy-app', thread: 'conv-title', address: { workspace: '/repo' } },
        kind: 'notice',
        ticketId: 'T-34',
        text: '[T-34 | kind=approval | gen=1 | ws=/repo] 请求执行本地校验命令',
      }, true)
      await relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'conv-title' }, '/repo')
      const claimed = relay.consumePushClaim({ surface: 'agy-app', clientSessionId: 'conv-title', normalizedWorkspace: '/repo' })
      assert.equal(claimed.status, 'ok')
      if (claimed.status === 'ok') {
        assert.ok(claimed.claim.markdown.includes('### 待你审批 · 优化项目文档与 README'))
        assert.ok(claimed.claim.markdown.includes('请求执行本地校验命令'))
        assert.ok(!claimed.claim.markdown.includes('**[T-34]**'))
        assert.ok(!claimed.claim.markdown.includes('[T-34 | kind=approval'))
        assert.ok(claimed.claim.markdown.includes('**快捷操作**：'))
      }
    } finally {
      relay.stop()
    }
  })
})
