import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { OutboxRelay, type AgyAppPushTransport } from '../src/outbox-relay.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { resolvePaths } from '../src/paths.ts'
import { WATCHDOG_DIAGNOSIS_DOC_KIND } from '../src/watchdog-semantic.ts'
import { selectPermissionOutcome } from '../src/workspace-guard.ts'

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
        assert.match(claimRes.claim.markdown, /\*\*快捷操作\*\*：直接回复 `批准。` 或 `拒绝。`，或在侧栏 Super Agent 面板一键审批。/)
        assert.equal(/display\s+dialog/i.test(claimRes.claim.markdown), false)
      }
    } finally {
      relay.stop()
      await coord.stop()
    }
  })
})

class MiniEl {
  tagName: string
  className = ''
  textContent = ''
  value = ''
  disabled = false
  attrs: Record<string, string> = {}
  children: MiniEl[] = []
  listeners: Record<string, Array<() => unknown>> = {}
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  setAttribute(k: string, v: unknown) { this.attrs[k] = String(v) }
  getAttribute(k: string) { return this.attrs[k] ?? null }
  append(...items: Array<MiniEl | null | undefined>) {
    for (const item of items) if (item) this.children.push(item)
  }
  addEventListener(type: string, fn: () => unknown) {
    (this.listeners[type] ??= []).push(fn)
  }
  click() {
    for (const fn of this.listeners.click ?? []) fn()
  }
  findAll(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = []
    if (pred(this)) out.push(this)
    for (const child of this.children) out.push(...child.findAll(pred))
    return out
  }
}

async function mountPanelVm(coord: CoordinatorServer, headers: Record<string, string>) {
  const url = `http://127.0.0.1:${coord.port}/mcp`
  const base = { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}`, ...headers }
  const initRes = await fetch(url, { method: 'POST', headers: base, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) })
  const sessionId = initRes.headers.get('mcp-session-id')!
  let seq = 1
  const root = new MiniEl('main')
  const listeners: Array<(ev: { data: unknown }) => void> = []
  const recordedCalls: Array<{ name: string; args: Record<string, unknown> }> = []
  let inflight = 0
  const deliver = (data: unknown) => { for (const fn of listeners) fn({ data }) }
  const respond = async (msg: { id?: number; method?: string; params?: Record<string, unknown> }) => {
    inflight += 1
    try {
      if (msg.method === 'ui/initialize') {
        deliver({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion, hostCapabilities: { serverTools: {} }, hostContext: {} } })
      } else if (msg.method === 'tools/call') {
        recordedCalls.push({ name: String(msg.params?.name), args: JSON.parse(JSON.stringify(msg.params?.arguments ?? {})) })
        const res = await fetch(url, { method: 'POST', headers: { ...base, 'Mcp-Session-Id': sessionId }, body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: msg.params }) })
        const payload = await res.json() as { result?: unknown; error?: unknown }
        deliver({ jsonrpc: '2.0', id: msg.id, ...(payload.error ? { error: payload.error } : { result: payload.result }) })
      }
    } finally {
      inflight -= 1
    }
  }
  const sandbox = {
    document: { activeElement: null, getElementById: () => root, createElement: (tag: string) => new MiniEl(tag), documentElement: { scrollHeight: 500, style: { setProperty: () => {} } } },
    window: { parent: { postMessage: (msg: { id?: number; method?: string; params?: Record<string, unknown> }) => { void respond(msg) } }, addEventListener: (t: string, fn: (ev: { data: unknown }) => void) => { if (t === 'message') listeners.push(fn) } },
    setInterval: () => 0,
  }
  const script = /<script>([\s\S]*)<\/script>/.exec(renderPanelHtml())![1]!
  vm.runInNewContext(script, sandbox)
  const settle = async () => {
    for (let stable = 0; stable < 4;) {
      await new Promise(r => setTimeout(r, 10))
      stable = inflight === 0 ? stable + 1 : 0
    }
  }
  await settle()
  return { root, recordedCalls, settle }
}

test('agy-app-approval: 真实面板选项按钮回调按审批/问题区分映射，reject_once 严格输出 allow=false 并阻断冲突', async () => {
  const permOptions = [
    { optionId: 'allow_once', kind: 'allow_once' },
    { optionId: 'reject_once', kind: 'reject_once' },
  ]
  await withTempDir(async dir => {
    const homeDir = join(dir, 'sa-home')
    const repoDir = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async () => 'ok',
    })
    await coord.start()
    try {
      const headers = { 'x-super-agent-surface': 'agy-app', 'x-super-agent-session': 'win-opt-1' }
      const [ticket] = coord.domain.submit({
        opId: 'opt-reject-test',
        workspace: repoDir,
        message: '审批拒绝选项反向回归',
        channel: { surface: 'agy-app', clientSessionId: 'win-opt-1' },
        tasks: [{ title: '高危命令审批', instructions: '测试', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      assert.ok(ticket)
      await coord.domain.dispatchTick({ memory: adapter })
      const handle = coord.domain.store.getWorkerHandle(coord.domain.get(ticket.id)!.assignmentId)!
      const attReject = coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'approval',
        prompt: '是否允许执行命令？',
        options: ['allow_once', 'reject_once', 'custom_unknown'],
      })

      const conflictRes = await callMcpTool(
        `http://127.0.0.1:${coord.port}/mcp`,
        coord.authToken,
        'sa_resolve_attention',
        { opId: 'conflict-1', attentionId: attReject.id, allow: true, reply: 'reject_once' },
        headers,
      )
      assert.equal(Boolean(conflictRes.json.error || conflictRes.json.result?.isError), true)
      assert.equal(coord.domain.store.getAttention(attReject.id)?.status, 'pending')

      const vm1 = await mountPanelVm(coord, headers)
      const rejectBtn = vm1.root.findAll(el => el.getAttribute('data-role') === 'attention-option' && el.getAttribute('data-option-value') === 'reject_once')[0]
      assert.ok(rejectBtn)
      assert.equal(rejectBtn.getAttribute('data-option-intent'), 'deny')
      rejectBtn.click()
      await vm1.settle()

      const resolveRejectCall = vm1.recordedCalls.find(c => c.name === 'sa_resolve_attention')
      assert.ok(resolveRejectCall)
      assert.equal(resolveRejectCall.args.allow, false)
      assert.equal(resolveRejectCall.args.reply, 'reject_once')
      const outcomeReject = selectPermissionOutcome(permOptions, Boolean(resolveRejectCall.args.allow)) as { outcome?: { optionId?: string } }
      assert.equal(outcomeReject.outcome?.optionId, 'reject_once')
      assert.equal(coord.domain.store.getAttention(attReject.id)?.status, 'resolved')
      assert.equal((coord.domain.store.getAttention(attReject.id)?.response as { allow?: boolean })?.allow, false)

      const attAllow = coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'approval',
        prompt: '再次审批',
        options: ['allow_once', 'reject_once'],
      })
      const vm2 = await mountPanelVm(coord, headers)
      const allowBtn = vm2.root.findAll(el => el.getAttribute('data-role') === 'attention-option' && el.getAttribute('data-option-value') === 'allow_once')[0]
      assert.ok(allowBtn)
      allowBtn.click()
      await vm2.settle()
      const resolveAllowCall = vm2.recordedCalls.find(c => c.name === 'sa_resolve_attention')
      assert.ok(resolveAllowCall)
      assert.equal(resolveAllowCall.args.allow, true)
      const outcomeAllow = selectPermissionOutcome(permOptions, resolveAllowCall.args.allow === true) as { outcome?: { optionId?: string } }
      assert.equal(outcomeAllow.outcome?.optionId, 'allow_once')
      assert.equal(coord.domain.store.getAttention(attAllow.id)?.status, 'resolved')

      const attUnknown = coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'approval',
        prompt: '未知选项不得自动放行',
        options: ['maybe_later', '先看看'],
      })
      const serverUnknownRes = await callMcpTool(
        `http://127.0.0.1:${coord.port}/mcp`,
        coord.authToken,
        'sa_resolve_attention',
        { opId: 'unknown-no-allow', attentionId: attUnknown.id, reply: 'maybe_later' },
        headers,
      )
      assert.equal(Boolean(serverUnknownRes.json.error || serverUnknownRes.json.result?.isError), true)
      assert.equal(coord.domain.store.getAttention(attUnknown.id)?.status, 'pending')

      const vm3 = await mountPanelVm(coord, headers)
      const unknownBtn = vm3.root.findAll(el => el.getAttribute('data-role') === 'attention-option' && el.getAttribute('data-option-value') === 'maybe_later')[0]
      assert.ok(unknownBtn)
      assert.equal(unknownBtn.getAttribute('data-option-intent'), 'unknown')
      unknownBtn.click()
      await vm3.settle()
      assert.equal(vm3.recordedCalls.filter(c => c.name === 'sa_resolve_attention').length, 0)
      assert.equal(coord.domain.store.getAttention(attUnknown.id)?.status, 'pending')
      const unknownHint = vm3.root.findAll(el => el.getAttribute('data-role') === 'approval-option-hint')[0]
      assert.ok(unknownHint)
      assert.ok(unknownHint.textContent.includes('含义未明确'))
      const explicitDenyBtn = vm3.root.findAll(el => el.getAttribute('data-action') === 'deny')[0]
      assert.ok(explicitDenyBtn)
      explicitDenyBtn.click()
      await vm3.settle()
      const resolveUnknownDeny = vm3.recordedCalls.find(c => c.name === 'sa_resolve_attention')
      assert.equal(resolveUnknownDeny?.args.allow, false)
      assert.equal(coord.domain.store.getAttention(attUnknown.id)?.status, 'resolved')

      for (const negOption of ['不批准', '不同意', '不允许', '拒绝']) {
        const attNeg = coord.domain.raiseAttention({
          id: ticket.id,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          kind: 'approval',
          prompt: `否定选项测试 ${negOption}`,
          options: ['批准', '允许', negOption],
        })
        const conflictNeg = await callMcpTool(
          `http://127.0.0.1:${coord.port}/mcp`,
          coord.authToken,
          'sa_resolve_attention',
          { opId: `conflict-neg-${negOption}`, attentionId: attNeg.id, allow: true, reply: negOption },
          headers,
        )
        assert.equal(Boolean(conflictNeg.json.error || conflictNeg.json.result?.isError), true)
        assert.equal(coord.domain.store.getAttention(attNeg.id)?.status, 'pending')

        const vmNeg = await mountPanelVm(coord, headers)
        const negBtn = vmNeg.root.findAll(el => el.getAttribute('data-role') === 'attention-option' && el.getAttribute('data-option-value') === negOption)[0]
        assert.ok(negBtn, `应渲染 ${negOption}`)
        assert.equal(negBtn.getAttribute('data-option-intent'), 'deny')
        negBtn.click()
        await vmNeg.settle()
        const callNeg = vmNeg.recordedCalls.find(c => c.name === 'sa_resolve_attention')
        assert.equal(callNeg?.args.allow, false)
        assert.equal(callNeg?.args.reply, negOption)
        const negOutcome = selectPermissionOutcome(permOptions, Boolean(callNeg?.args.allow)) as { outcome?: { optionId?: string } }
        assert.equal(negOutcome.outcome?.optionId, 'reject_once')
        assert.equal((coord.domain.store.getAttention(attNeg.id)?.response as { allow?: boolean })?.allow, false)
      }

      const attPos = coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'approval',
        prompt: '肯定中文选项',
        options: ['批准', '不批准'],
      })
      const vmPos = await mountPanelVm(coord, headers)
      const posBtn = vmPos.root.findAll(el => el.getAttribute('data-role') === 'attention-option' && el.getAttribute('data-option-value') === '批准')[0]
      assert.ok(posBtn)
      assert.equal(posBtn.getAttribute('data-option-intent'), 'allow')
      posBtn.click()
      await vmPos.settle()
      const callPos = vmPos.recordedCalls.find(c => c.name === 'sa_resolve_attention')
      assert.equal(callPos?.args.allow, true)
      assert.equal((coord.domain.store.getAttention(attPos.id)?.response as { allow?: boolean })?.allow, true)

      const attQ = coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'question',
        prompt: '请选择输出格式',
        options: ['JSON', 'CSV'],
      })
      const vm4 = await mountPanelVm(coord, headers)
      const jsonBtn = vm4.root.findAll(el => el.getAttribute('data-role') === 'attention-option' && el.getAttribute('data-option-value') === 'JSON')[0]
      assert.ok(jsonBtn)
      assert.equal(jsonBtn.getAttribute('data-option-intent'), 'reply')
      jsonBtn.click()
      await vm4.settle()
      const resolveQCall = vm4.recordedCalls.find(c => c.name === 'sa_resolve_attention')
      assert.equal(resolveQCall?.args.reply, 'JSON')
      assert.equal('allow' in (resolveQCall?.args ?? {}), false)
      assert.equal(coord.domain.store.getAttention(attQ.id)?.status, 'resolved')

      const attQNeg = coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'question',
        prompt: '普通问题文本不受审批规则影响',
        options: ['不批准', '保持原状'],
      })
      const vmQNeg = await mountPanelVm(coord, headers)
      const qNegBtn = vmQNeg.root.findAll(el => el.getAttribute('data-role') === 'attention-option' && el.getAttribute('data-option-value') === '不批准')[0]
      assert.ok(qNegBtn)
      assert.equal(qNegBtn.getAttribute('data-option-intent'), 'reply')
      qNegBtn.click()
      await vmQNeg.settle()
      const qNegCall = vmQNeg.recordedCalls.find(c => c.name === 'sa_resolve_attention')
      assert.equal(qNegCall?.args.reply, '不批准')
      assert.equal('allow' in (qNegCall?.args ?? {}), false)
      assert.equal(coord.domain.store.getAttention(attQNeg.id)?.status, 'resolved')

      const attNegFp = coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'approval',
        prompt: '允许覆盖测试文件？',
        options: ['allow_once', 'reject_once'],
      })
      const fpDeny = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-opt-1',
        workspace: repoDir,
        text: '不批准。',
        triggerId: 'trg-fp-deny-zh',
      })
      assert.equal(fpDeny.route, 'fast_path')
      const resolvedNeg = coord.domain.store.getAttention(attNegFp.id)
      assert.equal(resolvedNeg?.status, 'resolved')
      assert.equal((resolvedNeg?.response as { allow?: boolean } | null)?.allow, false)

      const attRejectFp = coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'approval',
        prompt: '允许再次执行？',
        options: ['allow_once', 'reject_once'],
      })
      const fpRejectOnce = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-opt-1',
        workspace: repoDir,
        text: 'reject_once。',
        triggerId: 'trg-fp-reject-once',
      })
      assert.equal(fpRejectOnce.route, 'fast_path')
      const resolvedRejectOnce = coord.domain.store.getAttention(attRejectFp.id)
      assert.equal(resolvedRejectOnce?.status, 'resolved')
      assert.equal((resolvedRejectOnce?.response as { allow?: boolean } | null)?.allow, false)

      const attReplyCard = coord.domain.raiseAttention({
        id: ticket.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        kind: 'approval',
        prompt: '审批回复分类？',
        options: ['allow_once', 'reject_once'],
      })
      const vmReply = await mountPanelVm(coord, headers)
      const card = vmReply.root.findAll(el => el.getAttribute('data-attention-id') === attReplyCard.id)[0]!
      const input = card.findAll(el => el.getAttribute('data-role') === 'attention-reply')[0]!
      input.value = '不批准。'
      const replyBtn = card.findAll(el => el.getAttribute('data-action') === 'reply')[0]!
      replyBtn.click()
      await vmReply.settle()
      const replyCall = vmReply.recordedCalls.find(c => c.name === 'sa_resolve_attention')
      assert.equal(replyCall?.args.allow, false)
      assert.equal(replyCall?.args.reply, '不批准。')
      assert.equal((coord.domain.store.getAttention(attReplyCard.id)?.response as { allow?: boolean } | null)?.allow, false)
    } finally {
      await coord.stop()
    }
  })
})
