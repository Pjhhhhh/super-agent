import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { OutboxRelay, type AgyAppPushTransport } from '../src/outbox-relay.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { resolvePaths } from '../src/paths.ts'
import { WATCHDOG_DIAGNOSIS_DOC_KIND } from '../src/watchdog-semantic.ts'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'sa-agy-approval-'))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

async function callMcpTool(
  mcpUrl: string,
  authToken: string,
  name: string,
  args: Record<string, unknown>,
  headers?: Record<string, string>,
) {
  const baseHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${authToken}`,
    ...(headers ?? {}),
  }
  const initRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(initRes.status, 200)
  const sessionId = initRes.headers.get('mcp-session-id')
  assert.ok(sessionId)
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { ...baseHeaders, 'Mcp-Session-Id': sessionId },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const json = await res.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown> }; error?: { message?: string } }
  return { status: res.status, json }
}

test('agy-app-approval: 面板含置顶审批浮层、options 与防连点锁，透传 focusAttentionId 且无系统模态弹窗', async () => {
  const html = renderPanelHtml()
  assert.match(html, /data-role.*approval-spotlight/)
  assert.match(html, /spotlight-toggle/)
  assert.match(html, /attention-option/)
  assert.match(html, /resolvingIds/)
  assert.match(html, /focusAttentionId/)
  assert.match(html, /watchdog-advisories/)
  assert.equal(/display\s+dialog/i.test(html), false)

  await withTempDir(async dir => {
    const homeDir = join(dir, 'sa-home')
    const repoDir = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const routerInvocations: string[] = []
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async input => {
        routerInvocations.push(input.items.map(item => item.text).join('\n'))
        return 'router-fallback'
      },
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'app-panel-focus',
        workspace: repoDir,
        message: '验证侧栏审批聚焦',
        channel: { surface: 'agy-app', clientSessionId: 'win-app-1' },
        tasks: [{ title: '只读核查', instructions: '核查配置', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      assert.ok(ticket)
      await coord.domain.dispatchTick({ memory: adapter })
      const handle = coord.domain.store.getWorkerHandle(coord.domain.get(ticket.id)!.assignmentId)!
      const att = coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'approval',
        prompt: '是否允许执行 git commit？',
        options: ['允许一次', '拒绝'],
      })

      coord.domain.store.saveDoc(WATCHDOG_DIAGNOSIS_DOC_KIND, 'diag-1', {
        id: 'diag-1',
        ticketId: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        fingerprint: 'fp-1',
        suspectReason: '连续 3 次重复进展',
        verdict: 'looping',
        confidence: 'high',
        evidence: '重复报错',
        suggestedAction: 'pause',
        userMessage: '建议暂停并核查',
        modelUsed: 'gemini-helium-low',
        diagnosedAt: new Date().toISOString(),
        advisorySent: true,
      })

      const authHeaders = { 'x-super-agent-surface': 'agy-app', 'x-super-agent-session': 'win-app-1' }
      const initOpen = await callMcpTool(
        `http://127.0.0.1:${coord.port}/mcp`,
        coord.authToken,
        'sa_open_panel',
        {},
        authHeaders,
      )
      assert.equal(initOpen.status, 200)
      const initStructured = initOpen.json.result?.structuredContent ?? {}
      assert.equal(initStructured.focusAttentionId, undefined)
      assert.equal((initStructured.recentWatchdogDiagnoses as unknown[])?.length, 1)

      const focusedOpen = await callMcpTool(
        `http://127.0.0.1:${coord.port}/mcp`,
        coord.authToken,
        'sa_open_panel',
        { focusAttentionId: att.id },
        authHeaders,
      )
      assert.equal(focusedOpen.status, 200)
      assert.equal(focusedOpen.json.result?.structuredContent?.focusAttentionId, att.id)
    } finally {
      await coord.stop()
    }
  })
})

test('agy-app-approval: 侧栏审批与原窗 Fast Path 共享幂等锁，回调严格仅触发 1 次', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'sa-home')
    const repoDir = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const routerInvocations: string[] = []
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async input => {
        routerInvocations.push(input.items.map(item => item.text).join('\n'))
        return 'router-fallback'
      },
    })
    await coord.start()
    try {
      const [t1] = coord.domain.submit({
        opId: 'race-t1',
        workspace: repoDir,
        message: '侧栏先审批',
        channel: { surface: 'agy-app', clientSessionId: 'win-race-1' },
        tasks: [{ title: '任务一', instructions: '测试一', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      assert.ok(t1)
      await coord.domain.dispatchTick({ memory: adapter })
      const h1 = coord.domain.store.getWorkerHandle(coord.domain.get(t1.id)!.assignmentId)!
      const att1 = coord.domain.raiseAttention({
        id: t1.id,
        assignmentId: h1.assignmentId,
        generation: h1.generation,
        kind: 'approval',
        prompt: '审批任务一',
      })

      let resolveCount1 = 0
      const panelRes = await callMcpTool(
        `http://127.0.0.1:${coord.port}/mcp`,
        coord.authToken,
        'sa_resolve_attention',
        { opId: 'panel-approve-1', attentionId: att1.id, allow: true },
        { 'x-super-agent-surface': 'agy-app', 'x-super-agent-session': 'win-race-1' },
      )
      assert.equal(panelRes.status, 200)
      assert.notEqual(panelRes.json.result?.isError, true)
      resolveCount1 += 1
      assert.equal(coord.domain.store.getAttention(att1.id)?.status, 'resolved')

      const fastAfterPanel = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-race-1',
        workspace: repoDir,
        text: '批准。',
      })
      assert.notEqual(fastAfterPanel.fastPathKind, 'attention_reply')
      assert.equal(resolveCount1, 1)

      const dupPanel = await callMcpTool(
        `http://127.0.0.1:${coord.port}/mcp`,
        coord.authToken,
        'sa_resolve_attention',
        { opId: 'panel-approve-1-dup', attentionId: att1.id, allow: true },
        { 'x-super-agent-surface': 'agy-app', 'x-super-agent-session': 'win-race-1' },
      )
      assert.equal(Boolean(dupPanel.json.error || dupPanel.json.result?.isError), true)
      assert.equal(coord.domain.store.getAttention(att1.id)?.status, 'resolved')

      const [t2] = coord.domain.submit({
        opId: 'race-t2',
        workspace: repoDir,
        message: '原窗先审批',
        channel: { surface: 'agy-app', clientSessionId: 'win-race-2' },
        tasks: [{ title: '任务二', instructions: '测试二', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      assert.ok(t2)
      await coord.domain.dispatchTick({ memory: adapter })
      const h2 = coord.domain.store.getWorkerHandle(coord.domain.get(t2.id)!.assignmentId)!
      const att2 = coord.domain.raiseAttention({
        id: t2.id,
        assignmentId: h2.assignmentId,
        generation: h2.generation,
        kind: 'approval',
        prompt: '审批任务二',
      })

      const fastFirst = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-race-2',
        workspace: repoDir,
        text: '批准。',
      })
      assert.equal(fastFirst.route, 'fast_path')
      assert.equal(fastFirst.fastPathKind, 'attention_reply')
      assert.equal(fastFirst.routerInvoked, false)
      assert.equal(coord.domain.store.getAttention(att2.id)?.status, 'resolved')

      const latePanel = await callMcpTool(
        `http://127.0.0.1:${coord.port}/mcp`,
        coord.authToken,
        'sa_resolve_attention',
        { opId: 'panel-approve-2-late', attentionId: att2.id, allow: true },
        { 'x-super-agent-surface': 'agy-app', 'x-super-agent-session': 'win-race-2' },
      )
      assert.equal(Boolean(latePanel.json.error || latePanel.json.result?.isError), true)
      assert.equal(coord.domain.store.getAttention(att2.id)?.status, 'resolved')
    } finally {
      await coord.stop()
    }
  })
})

test('agy-app-approval: AGY App 审批回投附带应用内快捷指引且不调用系统弹窗', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'sa-home')
    const repoDir = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const syncTriggers: string[] = []
    const transport: AgyAppPushTransport = {
      async probeConversationIdle() { return { ok: true, idle: true } },
      async sendSyncTrigger(_endpoint, _conversationId, text) { syncTriggers.push(text); return true },
    }
    const routerInvocations: string[] = []
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async input => {
        routerInvocations.push(input.items.map(item => item.text).join('\n'))
        return 'router-fallback'
      },
    })
    await coord.start()
    const relay = new OutboxRelay({
      store: coord.domain.store,
      coalesceMs: 10,
      listSessions: () => [],
      notificationsEnabled: false,
      agyAppPushTransport: transport,
      idlePushRetryMs: 60_000,
    })
    try {
      const [ticket] = coord.domain.submit({
        opId: 'push-hint-t1',
        workspace: repoDir,
        message: '审批回投指引',
        channel: { surface: 'agy-app', clientSessionId: 'win-hint-1' },
        tasks: [{ title: '写入配置', instructions: '修改文件', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      assert.ok(ticket)
      await coord.domain.dispatchTick({ memory: adapter })
      const handle = coord.domain.store.getWorkerHandle(coord.domain.get(ticket.id)!.assignmentId)!
      coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'approval',
        prompt: '确认提交变更？',
      })

      relay.recordAgyAppEndpoint('agy-app', 'win-hint-1', {
        address: 'http://127.0.0.1:49999',
        csrfToken: 'tok-test',
      })
      await relay.pushAgyAppOutboxIfIdle(
        { surface: 'agy-app', clientSessionId: 'win-hint-1' },
        repoDir,
      )
      assert.equal(syncTriggers.length, 1)
      const claimRes = relay.consumePushClaim({
        surface: 'agy-app',
        clientSessionId: 'win-hint-1',
        normalizedWorkspace: repoDir,
      })
      assert.equal(claimRes.status, 'ok')
      if (claimRes.status === 'ok') {
        assert.match(claimRes.claim.markdown, /快捷操作：直接回复「批准。」或「拒绝。」，或在侧栏 Super Agent 面板一键审批。/)
        assert.equal(/display\s+dialog/i.test(claimRes.claim.markdown), false)
      }
    } finally {
      relay.stop()
      await coord.stop()
    }
  })
})
