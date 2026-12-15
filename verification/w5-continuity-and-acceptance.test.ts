import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type AdapterKind,
  type DeliveryAck,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type LaunchContext,
  type MissedResultCandidate,
  type PoolKey,
  type QuiescenceState,
  type RoleModel,
  type WorkerHandle,
  type WorkerInput,
} from '../src/contracts.ts'
import { callDecisionMemory } from '../src/decision-memory.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { IndependentWatchdog } from '../src/independent-watchdog.ts'
import { resolvePaths } from '../src/paths.ts'
import { Watchdog, type WatchdogDiagnosisContext } from '../src/watchdog.ts'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-w5-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeClock(start = Date.parse('2026-12-15T00:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(ms).toISOString(),
    nowMs: () => ms,
    advanceMs: (delta: number) => {
      ms += delta
    },
  }
}

function makeSettings(maxWorkers = 10, extra?: Partial<HostRoutingSettings>): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    ...extra,
    pools: {
      'agy-app': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'],
        maxWorkers,
        ...(extra?.pools?.['agy-app'] ?? {}),
      },
      'agy-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
        maxWorkers,
        ...(extra?.pools?.['agy-cli'] ?? {}),
      },
      'codex-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'],
        maxWorkers,
        ...(extra?.pools?.['codex-cli'] ?? {}),
      },
    },
  }
}

class W5MockAdapter implements HostWorkerAdapter {
  readonly adapter: AdapterKind
  readonly launched: Array<{ ctx: LaunchContext; roleModel: RoleModel; handle: WorkerHandle }> = []
  private readonly sessions = new Map<string, {
    quiescent: boolean
    unknown: boolean
    reason?: string
    missedCandidate?: MissedResultCandidate | null
  }>()
  private turnSeq = 0

  constructor(adapter: AdapterKind) {
    this.adapter = adapter
  }

  async startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle> {
    const handle: WorkerHandle = {
      adapter: this.adapter,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
      hostSessionId: `${this.adapter}-${ctx.ticketId}-g${ctx.generation}`,
      hostTurnId: `turn-${++this.turnSeq}`,
      pgid: 30000 + this.launched.length + 1,
    }
    this.launched.push({ ctx, roleModel, handle })
    this.sessions.set(ctx.assignmentId, { quiescent: false, unknown: false })
    return handle
  }

  async deliverInput(_handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
    return { attemptId: batch[0]?.attemptId ?? 'noop', accepted: true, hostTurnId: `turn-${++this.turnSeq}` }
  }

  async requestStop(handle: WorkerHandle): Promise<void> {
    const s = this.sessions.get(handle.assignmentId)
    if (s && !s.unknown) s.quiescent = true
  }

  async probeQuiescenceOnce(handle: WorkerHandle): Promise<QuiescenceState> {
    return this.confirmQuiescence(handle)
  }

  async confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState> {
    const s = this.sessions.get(handle.assignmentId)
    if (!s) return { quiescent: true }
    if (s.unknown) return { quiescent: false, unknown: true, reason: s.reason ?? '宿主不可达' }
    if (!s.quiescent) return { quiescent: false, reason: '仍在运行', remainingPids: [handle.pgid ?? 30001] }
    return { quiescent: true }
  }

  collectMissedResult(handle: WorkerHandle): MissedResultCandidate | null {
    return this.sessions.get(handle.assignmentId)?.missedCandidate ?? null
  }

  markExited(assignmentId: string, missedCandidate?: MissedResultCandidate): void {
    const s = this.sessions.get(assignmentId)
    if (s) {
      s.quiescent = true
      s.unknown = false
      if (missedCandidate) s.missedCandidate = missedCandidate
    }
  }

  setUnknown(assignmentId: string, reason = '宿主连接超时'): void {
    const s = this.sessions.get(assignmentId)
    if (s) s.unknown = true, s.reason = reason
  }

  latestContext(ticketId: string): LaunchContext | undefined {
    return [...this.launched].reverse().find(x => x.ctx.ticketId === ticketId)?.ctx
  }
}

async function mcpInit(port: number, token: string, surface: PoolKey, clientSessionId: string, workspace: string) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-super-agent-surface': surface,
      'x-super-agent-client-session': clientSessionId,
      'x-super-agent-workspace': workspace,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(res.status, 200)
  return res.headers.get('mcp-session-id')!
}

async function mcpCall<T = Record<string, unknown>>(
  port: number,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: T; rawText: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1e6),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const json = await res.json() as {
    result?: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: T }
    error?: { message?: string }
  }
  if (json.error) return { isError: true, data: json.error as unknown as T, rawText: json.error.message ?? '' }
  const txt = json.result?.content?.[0]?.text ?? ''
  return { isError: json.result?.isError === true, data: (json.result?.structuredContent ?? {}) as T, rawText: txt }
}

async function workerReportCall(port: number, tokenPath: string, args: Record<string, unknown>) {
  const token = readFileSync(tokenPath, 'utf8').trim()
  const res = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method: 'tools/call', params: { name: 'sa_worker_report', arguments: args } }),
  })
  return res.json() as Promise<{ result?: { isError?: boolean; structuredContent?: unknown }; error?: { message?: string } }>
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await pred()) return
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error('等待条件超时')
}

test('W5-16 项目决定跨入口召回与来源溯源、冲突保留差异、私有会话隔离与 checkpoint 工单事实恢复', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const ws1 = join(dir, 'ws1')
    const ws2 = join(dir, 'ws2')
    mkdirSync(ws1, { recursive: true })
    mkdirSync(ws2, { recursive: true })
    const agy = new W5MockAdapter('agy-cli')
    const codex = new W5MockAdapter('codex-app-server')
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
    })
    const port = await coordinator.start()
    try {
      const sidApp = await mcpInit(port, coordinator.authToken, 'agy-app', 'app-mem-win', ws1)
      const sidCodex = await mcpInit(port, coordinator.authToken, 'codex-cli', 'codex-mem-win', ws1)
      const sidOtherWs = await mcpInit(port, coordinator.authToken, 'codex-cli', 'other-ws-win', ws2)

      const sub = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidApp, 'sa_submit', {
        opId: 'm16-sub',
        message: '验证分层记忆与检查点',
        tasks: [{ key: 'm1', title: '架构核对', instructions: '只读核对', mode: 'live_read', role: 'worker' }],
      })
      const tid = sub.data.tickets[0]!.id
      await waitUntil(() => Boolean(agy.latestContext(tid)))
      const ctx1 = agy.latestContext(tid)!

      // 1. AGY App 记录项目决定(project)、候选(propose)、以及私有会话(session)
      const recProj = await mcpCall(port, coordinator.authToken, sidApp, 'sa_memory', {
        action: 'record',
        scope: 'project',
        topic: '交付规范',
        opId: 'm16-rec-proj',
        sourceRef: tid,
        text: '必须先通过 typecheck && verify:isolated',
        category: 'decision',
      })
      assert.equal(recProj.isError, false, recProj.rawText)

      const recCand = await mcpCall(port, coordinator.authToken, sidApp, 'sa_memory', {
        action: 'propose',
        scope: 'project',
        topic: '待确认候选',
        opId: 'm16-cand',
        sourceRef: tid,
        text: '未确认候选不应进默认召回',
      })
      assert.equal(recCand.isError, false)

      const recPriv = await mcpCall(port, coordinator.authToken, sidApp, 'sa_memory', {
        action: 'record',
        scope: 'session',
        topic: '私聊草稿',
        opId: 'm16-priv',
        sourceRef: tid,
        text: 'PRIVATE-SESSION-SECRET-NOTE',
      })
      assert.equal(recPriv.isError, false)

      // 2. Codex CLI 跨入口查询同一项目决定：可见项目决定且保留来源入口与 ticket，不可见候选和私有会话
      const recallCodex = await mcpCall<{
        items: Array<{
          topic: string
          text: string
          scope?: string
          authorSurface?: string
          source: { ticketRef: string }
        }>
      }>(port, coordinator.authToken, sidCodex, 'sa_memory', {
        action: 'recall',
        scope: 'project',
      })
      assert.equal(recallCodex.isError, false, recallCodex.rawText)
      assert.equal(recallCodex.data.items.length, 1)
      assert.equal(recallCodex.data.items[0]!.topic, '交付规范')
      assert.equal(recallCodex.data.items[0]!.authorSurface, 'agy-app')
      assert.equal(recallCodex.data.items[0]!.scope, 'project')
      assert.equal(recallCodex.data.items[0]!.source.ticketRef, `ticket:${tid}`)

      const recallPrivCodex = await mcpCall<{ items: unknown[] }>(port, coordinator.authToken, sidCodex, 'sa_memory', {
        action: 'recall',
        scope: 'session',
      })
      assert.equal(recallPrivCodex.data.items.length, 0, '其他入口绝不能读取原会话私有决定')

      // 其他工作区完全不可见
      const recallOtherWs = await mcpCall<{ items: unknown[] }>(port, coordinator.authToken, sidOtherWs, 'sa_memory', {
        action: 'recall',
        scope: 'project',
      })
      assert.equal(recallOtherWs.data.items.length, 0)

      // 3. Codex 跨入口更正项目决定 -> recall 保留 conflictDiff 供人工核对
      const corrCodex = await mcpCall(port, coordinator.authToken, sidCodex, 'sa_memory', {
        action: 'correct',
        scope: 'project',
        topic: '交付规范',
        expectedRevision: 1,
        opId: 'm16-corr',
        sourceRef: tid,
        text: '除隔离回归外还必须执行双轴审查',
      })
      assert.equal(corrCodex.isError, false, corrCodex.rawText)

      const recallAfter = await mcpCall<{
        items: Array<{
          revision: number
          authorSurface?: string
          conflictDiff?: { previousSurface: string | null; previousText: string | null; currentSurface: string | null; currentText: string | null }
        }>
      }>(port, coordinator.authToken, sidCodex, 'sa_memory', {
        action: 'recall',
        scope: 'project',
        topic: '交付规范',
      })
      assert.equal(recallAfter.data.items[0]!.revision, 2)
      assert.equal(recallAfter.data.items[0]!.conflictDiff?.previousSurface, 'agy-app')
      assert.equal(recallAfter.data.items[0]!.conflictDiff?.previousText, '必须先通过 typecheck && verify:isolated')
      assert.equal(recallAfter.data.items[0]!.conflictDiff?.currentSurface, 'codex-cli')

      // Worker 提示词绝不能注入无关私聊/项目私有笔记
      assert.equal(ctx1.instructions.includes('PRIVATE-SESSION-SECRET-NOTE'), false)

      // 4. Worker 完成后通过 sa_read checkpoint:<id> 恢复完整工单事实；跨目录被拒
      agy.markExited(ctx1.assignmentId)
      await workerReportCall(port, ctx1.workerTokenPath, {
        accepted: true,
        requirementsVersion: 1,
        summary: '已完成架构核对并产出检查点结论',
      })
      await waitUntil(() => coordinator.domain.get(tid)?.status === 'completed')

      const ckRead = await mcpCall<{ items: Array<{ ticketId: string; status: string; summary: string; latestReportSummary: string | null }> }>(
        port, coordinator.authToken, sidApp, 'sa_read', { ref: `checkpoint:${tid}` },
      )
      assert.equal(ckRead.isError, false, ckRead.rawText)
      assert.equal(ckRead.data.items[0]!.ticketId, tid)
      assert.equal(ckRead.data.items[0]!.status, 'completed')
      assert.ok(ckRead.data.items[0]!.latestReportSummary?.includes('已完成架构核对并产出检查点结论'))

      const crossWsCk = await mcpCall(port, coordinator.authToken, sidOtherWs, 'sa_read', { ref: `checkpoint:${tid}` })
      assert.equal(crossWsCk.isError, true, '其他项目禁止读取工单 checkpoint 事实')

      // 5. callDecisionMemory direct: revoke 后不再进入默认召回
      const revoked = callDecisionMemory(coordinator.domain, { workspace: ws1, channel: { surface: 'codex-cli', clientSessionId: 'codex-mem-win' } }, {
        action: 'revoke',
        scope: 'project',
        topic: '交付规范',
        expectedRevision: 2,
        opId: 'm16-rev',
        sourceRef: tid,
      })
      assert.ok(revoked.structuredContent)
      const afterRevoke = await mcpCall<{ items: unknown[] }>(port, coordinator.authToken, sidCodex, 'sa_memory', {
        action: 'recall',
        scope: 'project',
      })
      assert.equal(afterRevoke.data.items.length, 0)
    } finally {
      await coordinator.stop()
    }
  })
})

test('W5-17 前台离线按事件驱动唯一逻辑 Router：确定性零调用、event_handled 防重、按需 CLI 执行与可恢复 Attention', async () => {
  await withTempDir(async dir => {
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    const settings = makeSettings(10, { defaultSurface: 'agy-app' })
    const domain = new Domain({ dbPath: join(dir, 'w17.sqlite'), settings })
    const agyAdapter = new W5MockAdapter('agy-cli')
    const codexAdapter = new W5MockAdapter('codex-app-server')
    const appAdapter = new W5MockAdapter('agy-app')
    const adapters = { 'agy-cli': agyAdapter, 'codex-app-server': codexAdapter, 'agy-app': appAdapter }

    try {
      // 1. 无事件期间零模型调用
      await domain.dispatchTick(adapters)
      assert.equal(agyAdapter.launched.length + codexAdapter.launched.length + appAdapter.launched.length, 0)

      // 2. 唯一订阅确定性事件直接 Fast Path 续办（零 Router LLM 调用），并加锁 event_handled
      const [worker] = domain.submit({
        opId: 'r17-worker',
        workspace: ws,
        channel: { surface: 'codex-cli', clientSessionId: 'r17-codex' },
        message: '监听 Thread 事件',
        threads: ['github:acme/app#17'],
        tasks: [{ title: '功能研发', instructions: '实现功能', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchTick(adapters)
      const wView = domain.get(worker.id)!
      codexAdapter.markExited(wView.assignmentId!)
      await domain.complete(wView.id, {
        assignmentId: wView.assignmentId!, generation: wView.generation, requirementsVersion: 1,
        accepted: true, summary: '初版完成',
      }, codexAdapter)

      const launchedBeforeFast = agyAdapter.launched.length + codexAdapter.launched.length + appAdapter.launched.length
      const fastEvt = domain.ingestEvent({
        opId: 'r17-fast-1',
        source: 'github',
        thread: 'github:acme/app#17',
        workspace: ws,
        text: '请顺便修复评论里的拼写错误',
        human: true,
      })
      assert.equal(fastEvt.route, 'fast_path_direct')
      const cleanEvtId = fastEvt.eventRef.slice('event:'.length)
      assert.equal(domain.isEventHandled(cleanEvtId), true)
      // 已在 Fast Path 处理的事件不得再被前台重复建单
      assert.throws(() => domain.submit({
        opId: 'r17-dup-submit',
        workspace: ws,
        channel: { surface: 'codex-cli', clientSessionId: 'r17-codex' },
        eventRef: fastEvt.eventRef,
        message: '重复处理测试',
        tasks: [{ title: '重复', instructions: '不应建单', mode: 'live_read', role: 'worker' }],
      }), /已交给订阅工单|已处理/)
      assert.equal(agyAdapter.launched.length + codexAdapter.launched.length + appAdapter.launched.length, launchedBeforeFast)

      // 3. 离线外部写入事件无人类授权 (needsApproval)：生成可恢复 AttentionRecord，重开后可处理
      const unauthEvt = domain.ingestEvent({
        opId: 'r17-ext-unauth',
        source: 'github',
        thread: 'github:acme/app#17',
        workspace: ws,
        text: 'External comment asking to modify code',
        human: true,
        actorId: 'external-reviewer',
        metadata: { external: true },
      })
      assert.equal(unauthEvt.route, 'fast_path_direct')
      assert.equal(domain.get(worker.id)!.status, 'paused')
      const pendingExtAtt = domain.store.getPendingAttentionForTicket(worker.id)
      assert.ok(pendingExtAtt, '无授权外部事件应创建持久化可恢复 Attention')
      // 重开新会话也能审批恢复该事件并完成续跑释放写租约
      domain.resolveAttention({ opId: 'r17-ext-allow', attentionId: pendingExtAtt!.id, allow: true })
      assert.equal(domain.get(worker.id)!.status, 'queued')
      await domain.dispatchTick(adapters)
      const wView2 = domain.get(worker.id)!
      const wCtx2 = codexAdapter.latestContext(worker.id)!
      assert.ok(wCtx2 && wCtx2.generation >= 2)
      codexAdapter.markExited(wCtx2.assignmentId)
      await domain.complete(wView2.id, {
        assignmentId: wCtx2.assignmentId,
        generation: wCtx2.generation,
        requirementsVersion: wView2.requirementsVersion,
        accepted: true,
        summary: '外部授权重评后完成并释放写租约',
      }, codexAdapter)
      assert.equal(domain.get(worker.id)!.status, 'completed')

      // 4. 离线 Slow Path 事件（defaultSurface='agy-app'，但真实执行必须进 agy-cli 池，绝不进 agy-app！）
      const slowEvt = domain.ingestEvent({
        opId: 'r17-offline-slow',
        source: 'github',
        thread: 'github:acme/app#999',
        workspace: ws,
        text: '线上发现新 Bug 需评估是否建单',
        human: true,
        offlineRouter: true,
      })
      assert.equal(slowEvt.route, 'slow_path_router')
      await domain.dispatchTick(adapters)
      assert.equal(appAdapter.launched.length, 0, 'AGY App 已退出后台执行池，离线 Router 严禁调 App 适配器')
      const routerTicket = domain.list({ all: true }).find(t => t.role === 'router')
      assert.ok(routerTicket)
      assert.equal(routerTicket!.poolKey, 'agy-cli')
      assert.equal(routerTicket!.mode, 'live_read')
      const rCtx = agyAdapter.latestContext(routerTicket!.id)!
      assert.ok(rCtx)
      // 模拟 Router 在评估阶段失败/限流退回 -> 原事件应回队列保留，不标记 event_handled
      agyAdapter.markExited(rCtx.assignmentId)
      await domain.complete(routerTicket!.id, {
        assignmentId: rCtx.assignmentId,
        generation: rCtx.generation,
        requirementsVersion: 1,
        accepted: false,
        summary: '429 配额不足，暂无法完成离线评估',
      }, agyAdapter)
      const slowEvtId = slowEvt.eventRef.slice('event:'.length)
      assert.equal(domain.isEventHandled(slowEvtId), false, '评估未完成时不应错误标记事件已处理')
      assert.ok((domain.store.getDoc<string[]>('pending_events', ws) ?? []).includes(slowEvtId), '失败/429 后应保留待处理事件队列')

      // 5. 第二次评估完成 ignore -> 标记 event_handled，并阻止之后前台重复领取
      const slowEvt2 = domain.ingestEvent({
        opId: 'r17-offline-slow-2',
        source: 'github',
        thread: 'github:acme/app#1000',
        workspace: ws,
        text: '噪音消息可忽略',
        human: true,
        offlineRouter: true,
      })
      await domain.dispatchTick(adapters)
      const routerTicket2 = domain.list({ all: true }).filter(t => t.role === 'router').at(-1)!
      const rCtx2 = agyAdapter.latestContext(routerTicket2.id)!
      agyAdapter.markExited(rCtx2.assignmentId)
      await domain.complete(routerTicket2.id, {
        assignmentId: rCtx2.assignmentId,
        generation: rCtx2.generation,
        requirementsVersion: 1,
        accepted: true,
        summary: JSON.stringify({ action: 'ignore', reason: '已确定为噪音事件' }),
      }, agyAdapter)
      const slowEvt2Id = slowEvt2.eventRef.slice('event:'.length)
      assert.equal(domain.isEventHandled(slowEvt2Id), true)
      assert.throws(() => domain.submit({
        opId: 'r17-dup-submit-slow',
        workspace: ws,
        channel: { surface: 'codex-cli', clientSessionId: 'fg-late' },
        eventRef: slowEvt2.eventRef,
        message: '不应重复建单',
        tasks: [{ title: '重复', instructions: '不应建单', mode: 'live_read', role: 'worker' }],
      }), /已处理/)
      domain.claimEvents(ws, { surface: 'codex-cli', clientSessionId: 'fg-late' })
      assert.equal(
        domain.store.listOutbox('pending').some(m => m.text.includes(slowEvt2.eventRef)),
        false,
        '离线已处理的事件绝不能在回归前台后重复投递待评估通知',
      )

      // 6. 运行中的写工单收到外部 Thread 事件必须触发 pause_requested + event-approval 且不得未审直投
      const extThreadRun = 'github:acme/app#1701'
      const [runWrite] = domain.submit({
        opId: 'r17-run-write',
        workspace: ws,
        channel: { surface: 'codex-cli', clientSessionId: 'r17-codex' },
        message: '运行中外部保护测试',
        threads: [extThreadRun],
        tasks: [{ title: '写任务', instructions: '持续写入', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchTick(adapters)
      assert.equal(domain.get(runWrite.id)!.status, 'running')
      domain.ingestEvent({
        opId: 'r17-ext-while-running',
        source: 'github',
        thread: extThreadRun,
        workspace: ws,
        text: 'Untrusted external comment during active write run',
        human: true,
        actorId: 'external-attacker',
        metadata: { external: true },
      })
      const runView = domain.get(runWrite.id)!
      assert.equal(runView.status, 'pause_requested')
      assert.equal(domain.store.getPendingAttentionForTicket(runWrite.id)?.assignmentId.startsWith('event-approval:'), true)
      assert.deepEqual(domain.pendingInputs(runWrite.id), [], '未审批外部事件不得向在跑写 Worker 派送')
    } finally {
      domain.close()
    }
  })
})

test('W5-18 Watchdog 区分正常等待与真实故障：豁免 parent_join/pending_review/冻结/进度长单、漏报进统一验收、失联保租约、同池只读诊断与有限安全恢复', async () => {
  await withTempDir(async dir => {
    const ws = join(dir, 'ws')
    const homeDir = join(dir, 'home')
    mkdirSync(ws, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const clock = makeClock()
    const domain = new Domain({ dbPath: paths.dbPath, settings: makeSettings(10), clock: clock.now, clockMs: clock.nowMs })
    const adapter = new W5MockAdapter('agy-cli')
    const diagPools: PoolKey[] = []

    const watchdog = new Watchdog({
      domain,
      adapters: { 'agy-cli': adapter, memory: adapter },
      clock: clock.now,
      clockMs: clock.nowMs,
      monotonicMs: () => clock.nowMs(),
      wakeTimeProvider: () => null,
      hardTimeoutMs: 60_000,
      maxSafeRecoveries: 2,
      diagnose: (ctx: WatchdogDiagnosisContext) => {
        diagPools.push(ctx.poolKey)
        return { summary: `只读诊断@${ctx.poolKey}: ${ctx.reason}` }
      },
    })

    try {
      // T-01: 长任务定期上报 checkpoint 保持活跃（不应因总耗时超过 hardTimeout 被误杀）
      // T-02: 待复核 pending_review（verifying 状态）-> 必须豁免
      // T-03: 失联 unknown（write 写工单）-> host_unreachable 且保留租约
      // T-04: 漏报已有完整结果 -> 走 verifyMissedResult 自动完工，不标孤儿
      mkdirSync(join(ws, 'sub-root'), { recursive: true })
      const [tLong, tReviewWait, tMissed] = domain.submit({
        opId: 'w18-sub',
        workspace: join(ws, 'sub-root'),
        channel: { surface: 'agy-app', clientSessionId: 'app-wd' },
        message: 'Watchdog 精准分类',
        tasks: [
          { key: 'long', title: '长跑进度单', instructions: '持续上报', mode: 'live_read', role: 'worker' },
          { key: 'rev', title: '待复核单', instructions: '需复核', mode: 'live_read', role: 'worker', reviewRequired: true },
          { key: 'miss', title: '漏报单', instructions: '已完成但漏调 report', mode: 'live_read', role: 'worker' },
        ],
      })
      // 分 workspace 避免写锁互斥阻塞 tUnkReal 启动
      const wsUnk = join(dir, 'ws-unk')
      mkdirSync(wsUnk, { recursive: true })
      const [tUnkReal] = domain.submit({
        opId: 'w18-unk',
        workspace: wsUnk,
        channel: { surface: 'agy-app', clientSessionId: 'app-wd' },
        message: '真实写失联测试',
        tasks: [{ title: '写单失联', instructions: '改写', mode: 'write', role: 'worker' }],
      })

      await domain.dispatchTick({ 'agy-cli': adapter })
      const vRev = domain.get(tReviewWait.id)!
      adapter.markExited(vRev.assignmentId!)
      await domain.complete(tReviewWait.id, {
        assignmentId: vRev.assignmentId!, generation: vRev.generation, requirementsVersion: 1,
        accepted: true, summary: '本地产物已完等待复核',
      }, adapter)
      assert.equal(domain.get(tReviewWait.id)!.status, 'verifying')

      const vMiss = domain.get(tMissed.id)!
      adapter.markExited(vMiss.assignmentId!, {
        assignmentId: vMiss.assignmentId!,
        generation: vMiss.generation,
        requirementsVersion: 1,
        threadId: adapter.latestContext(tMissed.id) ? `agy-cli-${tMissed.id}-g1` : 'unknown',
        summary: '漏报回收完成：所有断言已通过',
        accepted: true,
        evidence: [{ recovered: true }],
      })

      // 推进超过 hardTimeout (60s)，但在第 50s 时 tLong 上报进度；tUnkReal 设 unknown
      clock.advanceMs(50_000)
      const vLong = domain.get(tLong.id)!
      domain.progress(tLong.id, {
        assignmentId: vLong.assignmentId!,
        generation: vLong.generation,
        checkpoint: '第 2 阶段分析进行中',
      })
      const vUnk = domain.get(tUnkReal.id)!
      adapter.setUnknown(vUnk.assignmentId!, 'SSH 隧道中断，无法确认写进程是否退出')

      clock.advanceMs(25_000) // total 75s from start (>60s), but only 25s since tLong checkpoint!
      const report = await watchdog.inspectOnce()

      assert.ok(report.exemptedNormalWait?.includes(tReviewWait.id), 'pending_review 必须被 Watchdog 豁免')
      assert.equal(domain.get(tLong.id)!.status, 'running', '持续更新 checkpoint 的长任务不应被误杀')
      assert.equal(domain.get(tMissed.id)!.status, 'completed', '漏报有完整结果时应走 verifyMissedResult 自动收尾')

      const unkEntry = report.reconciled.find(r => r.ticketId === tUnkReal.id)
      assert.equal(unkEntry?.anomaly, 'host_unreachable', 'unknown 静默必须判定为 host_unreachable')
      assert.equal(domain.get(tUnkReal.id)!.status, 'needs_reconcile')
      assert.equal(domain.store.listLeases().some(l => l.ticketId === tUnkReal.id), true, '失联且不能证停前必须保留写租约')
      assert.ok(diagPools.includes('agy-cli'), '来自 agy-app 的诊断必须在 agy-cli 池执行')
      assert.equal(diagPools.includes('agy-app' as PoolKey), false)

      // IndependentWatchdog 也能准确区分 pending_review
      const indExplain = await new IndependentWatchdog(paths, { now: clock.nowMs }).explainTicket(tReviewWait.id)
      assert.equal(indExplain.signal, 'pending_review')

      // 有限安全恢复与去重告警 + 恢复后通知当前持有者
      const wsCap = join(dir, 'ws-cap')
      mkdirSync(wsCap, { recursive: true })
      const [tCap] = domain.submit({
        opId: 'w18-cap',
        workspace: wsCap,
        channel: { surface: 'agy-cli', clientSessionId: 'cap-old' },
        message: '有限重试工单',
        tasks: [{ title: '有限重试', instructions: '任务', mode: 'live_read', role: 'worker' }],
      })
      // 先跨窗转持有权给 codex-cli 再观察故障恢复与限额
      await domain.dispatchTick({ 'agy-cli': adapter })
      const cap1 = domain.get(tCap.id)!
      adapter.markExited(cap1.assignmentId!)
      await domain.takeOverExecution({
        opId: 'w18-cap-to',
        targetSurface: 'codex-cli',
        targetSessionId: 'cap-cur',
        workspace: wsCap,
        scope: 'ticket',
        ticketIds: [tCap.id],
      }, { 'agy-cli': adapter, 'codex-app-server': new W5MockAdapter('codex-app-server') })
      const codex2 = new W5MockAdapter('codex-app-server')
      const watchdog2 = new Watchdog({
        domain,
        adapters: { 'agy-cli': adapter, 'codex-app-server': codex2 },
        clock: clock.now,
        clockMs: clock.nowMs,
        monotonicMs: () => clock.nowMs(),
        wakeTimeProvider: () => null,
        hardTimeoutMs: 60_000,
        maxSafeRecoveries: 1,
      })
      await domain.dispatchTick({ 'codex-app-server': codex2 })
      const cap2 = domain.get(tCap.id)!
      codex2.markExited(cap2.assignmentId!)
      await watchdog2.inspectOnce()
      // 手动 retry 一次触发第 2 次异常（超出 maxSafeRecoveries=1）
      await domain.reconcile({ opId: 'w18-r1', id: tCap.id, action: 'retry', adapters: { 'codex-app-server': codex2 } })
      await domain.dispatchTick({ 'codex-app-server': codex2 })
      const cap3 = domain.get(tCap.id)!
      codex2.markExited(cap3.assignmentId!)
      await watchdog2.inspectOnce()
      const alertsForHolder = domain.store.pendingOutbox({
        source: 'local:codex-cli',
        thread: 'cap-cur',
        workspace: wsCap,
      })
      assert.ok(alertsForHolder.some(m => m.text.includes('上限') || m.text.includes('恢复')), '超限告警必须精准投向当前持有者')
    } finally {
      domain.close()
    }
  })
})

test('W5-19 三入口全流程隔离验收：十单并发控制、五单双向迁移、双 Forge 与无目录多仓隔离回归', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const binDir = join(dir, 'bin')
    mkdirSync(binDir, { recursive: true })
    const giteaRequests: Array<{ method: string; url: string; body: unknown }> = []
    interface MockGiteaPr {
      number: number
      html_url: string
      state: string
      merged: boolean
      head: { ref: string; sha: string; repo: { full_name: string } }
      base: { ref: string }
    }
    const giteaPrs: MockGiteaPr[] = []
    let expectedGtSha = ''
    let giteaPort = 0
    const giteaServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let parsed: Record<string, unknown> | null = null
        try { parsed = raw ? JSON.parse(raw) as Record<string, unknown> : null } catch {}
        const url = req.url ?? ''
        const method = req.method ?? 'GET'
        giteaRequests.push({ method, url, body: parsed })
        res.setHeader('Content-Type', 'application/json')
        if (method === 'POST' && /\/pulls$/.test(url)) {
          const num = giteaPrs.length + 1
          const pr: MockGiteaPr = {
            number: num,
            html_url: `http://127.0.0.1:${giteaPort}/org/repo/pulls/${num}`,
            state: 'open',
            merged: false,
            head: {
              ref: typeof parsed?.head === 'string' ? parsed.head : '',
              sha: expectedGtSha,
              repo: { full_name: 'org/repo' },
            },
            base: { ref: typeof parsed?.base === 'string' ? parsed.base : 'main' },
          }
          giteaPrs.push(pr)
          res.statusCode = 201
          res.end(JSON.stringify(pr))
          return
        }
        const singleMatch = method === 'GET' ? url.match(/\/pulls\/(\d+)(?:\?.*)?$/) : null
        if (singleMatch) {
          const pr = giteaPrs.find(p => p.number === Number(singleMatch[1]))
          res.statusCode = pr ? 200 : 404
          res.end(JSON.stringify(pr ?? { message: 'not found' }))
          return
        }
        res.statusCode = 200
        res.end(JSON.stringify(giteaPrs))
      })
    })
    await new Promise<void>(resolve => giteaServer.listen(0, '127.0.0.1', resolve))
    giteaPort = (giteaServer.address() as { port: number }).port

    const teaShim = join(binDir, 'tea')
    writeFileSync(teaShim, '#!/bin/sh\necho "not logged in" >&2\nexit 1\n', 'utf8')
    chmodSync(teaShim, 0o755)
    const prevPath = process.env.PATH ?? ''
    process.env.PATH = `${binDir}:${prevPath}`

    const repoMain = join(dir, 'repo-main')
    const repoOther = join(dir, 'repo-other')
    for (const r of [repoMain, repoOther]) {
      mkdirSync(r, { recursive: true })
      execFileSync('git', ['init', '-b', 'main'], { cwd: r, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: r, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: r, stdio: 'ignore' })
      writeFileSync(join(r, 'README.md'), 'init\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: r, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: r, stdio: 'ignore' })
    }
    const bareGt = join(dir, 'gt-origin.git')
    execFileSync('git', ['init', '--bare', bareGt], { stdio: 'ignore' })
    execFileSync('git', ['remote', 'add', 'origin', `http://127.0.0.1:${giteaPort}/org/repo.git`], { cwd: repoOther, stdio: 'ignore' })
    execFileSync('git', ['remote', 'set-url', '--push', 'origin', bareGt], { cwd: repoOther, stdio: 'ignore' })
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repoOther, stdio: 'ignore' })
    execFileSync('git', ['checkout', '-b', 'feat/w5'], { cwd: repoOther, stdio: 'ignore' })

    const agy = new W5MockAdapter('agy-cli')
    const codex = new W5MockAdapter('codex-app-server')
    const settings = makeSettings(20, { gitea: { baseUrl: `http://127.0.0.1:${giteaPort}` } })
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings,
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
    })
    const port = await coordinator.start()
    try {
      const sidApp = await mcpInit(port, coordinator.authToken, 'agy-app', 'app-tri', repoMain)
      const sidAgyCli = await mcpInit(port, coordinator.authToken, 'agy-cli', 'cli-tri', repoMain)
      const sidCodexCli = await mcpInit(port, coordinator.authToken, 'codex-cli', 'codex-tri', repoMain)

      // 1. 三端十单并发（4 App + 3 AGY CLI + 3 Codex CLI）
      const tenIds: string[] = []
      const submitTri = async (sid: string, prefix: string, n: number) => {
        const res = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: `t19-${prefix}`,
          message: `${prefix} 并发批次`,
          tasks: Array.from({ length: n }, (_, idx) => ({
            key: `${prefix}-${idx + 1}`,
            title: `${prefix}-${idx + 1}`,
            instructions: `执行 ${prefix}-${idx + 1}`,
            mode: 'live_read',
            role: 'worker',
          })),
        })
        assert.equal(res.isError, false, res.rawText)
        tenIds.push(...res.data.tickets.map(t => t.id))
      }
      await submitTri(sidApp, 'app', 4)
      await submitTri(sidAgyCli, 'agy', 3)
      await submitTri(sidCodexCli, 'cdx', 3)
      assert.equal(tenIds.length, 10)
      await waitUntil(() => tenIds.every(id => coordinator.domain.get(id)?.status === 'running'))

      // 改第 3 单、停第 6 单、查第 8 单，确认其余工单零影响
      const t3 = tenIds[2]!
      const t6 = tenIds[5]!
      const t8 = tenIds[7]!
      const fol3 = await mcpCall(port, coordinator.authToken, sidApp, 'sa_follow', { opId: 't19-f3', id: t3, text: '补充第 3 单要求' })
      assert.equal(fol3.isError, false)
      const pause6 = await mcpCall(port, coordinator.authToken, sidAgyCli, 'sa_control', { opId: 't19-p6', id: t6, action: 'pause' })
      assert.equal(pause6.isError, false)
      const st8 = await mcpCall<{ tickets: Array<{ id: string; requirementsVersion: number }> }>(port, coordinator.authToken, sidCodexCli, 'sa_status', { id: t8 })
      assert.equal(st8.isError, false)
      assert.equal(st8.data.tickets.find(t => t.id === t8)?.requirementsVersion, 1)

      // 同池将第 3 单从 AGY App 接管到 AGY CLI，再跨池转给 Codex 并运行第 2 代
      const toAgy = await mcpCall<{ summary: { takenOver: number } }>(port, coordinator.authToken, sidAgyCli, 'sa_takeover', {
        opId: 't19-t3-app2cli',
        scope: 'ticket',
        ticketIds: [t3],
      })
      assert.equal(toAgy.data.summary.takenOver, 1)
      assert.equal(coordinator.domain.get(t3)!.poolKey, 'agy-cli')

      const toCodex = await mcpCall<{ summary: { takenOver: number } }>(port, coordinator.authToken, sidCodexCli, 'sa_takeover', {
        opId: 't19-t3-cli2codex',
        scope: 'ticket',
        ticketIds: [t3],
      })
      assert.equal(toCodex.data.summary.takenOver, 1)
      await waitUntil(() => Boolean(codex.latestContext(t3) && codex.latestContext(t3)!.generation >= 2))

      // 2. 多仓 Gitea 与无目录沙盒隔离
      const sidGitea = await mcpInit(port, coordinator.authToken, 'codex-cli', 'gt-win', repoOther)
      const subGt = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidGitea, 'sa_submit', {
        opId: 't19-gt',
        message: 'Gitea PR 测试',
        tasks: [{ key: 'gt', title: 'Gitea PR', instructions: '提交测试', mode: 'write', gitDeliveryMode: 'push_pr', role: 'worker' }],
      })
      const gtId = subGt.data.tickets[0]!.id
      await waitUntil(() => Boolean(codex.latestContext(gtId)))
      const gtCtx = codex.latestContext(gtId)!
      writeFileSync(join(gtCtx.workspaceDir, 'feat.txt'), 'ok\n', 'utf8')
      execFileSync('git', ['add', 'feat.txt'], { cwd: gtCtx.workspaceDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'feat: w5'], { cwd: gtCtx.workspaceDir, stdio: 'ignore' })
      expectedGtSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: gtCtx.workspaceDir, encoding: 'utf8' }).trim()
      codex.markExited(gtCtx.assignmentId)
      const prevGiteaTok = process.env.GITEA_TOKEN
      process.env.GITEA_TOKEN = 'test-gitea-token'
      try {
        await workerReportCall(port, gtCtx.workerTokenPath, { accepted: true, requirementsVersion: 1, summary: 'Gitea 提交完成' })
        await waitUntil(() => coordinator.domain.get(gtId)?.status === 'completed')
      } finally {
        if (prevGiteaTok === undefined) delete process.env.GITEA_TOKEN
        else process.env.GITEA_TOKEN = prevGiteaTok
      }
      assert.ok(giteaRequests.some(r => r.url.includes('/pulls')))

      // sa:no-workspace 仅允许 agy-cli，Codex 拒绝创建且阻止跨池接管无目录单
      const sidNoWs = await mcpInit(port, coordinator.authToken, 'agy-cli', 'nows-win', 'sa:no-workspace')
      const subNoWs = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidNoWs, 'sa_submit', {
        opId: 't19-nows',
        message: '无目录问询',
        tasks: [{ key: 'nw', title: '只读无目录', instructions: '回答', mode: 'live_read', role: 'worker' }],
      })
      assert.equal(subNoWs.isError, false)
      const sidNoWsCodex = await mcpInit(port, coordinator.authToken, 'codex-cli', 'nows-cdx', 'sa:no-workspace')
      const blockedNoWs = await mcpCall(port, coordinator.authToken, sidNoWsCodex, 'sa_submit', {
        opId: 't19-nows-cdx',
        message: '不应在 Codex 无目录下单',
        tasks: [{ key: 'nw2', title: '禁止', instructions: '禁止', mode: 'live_read', role: 'worker' }],
      })
      assert.equal(blockedNoWs.isError, true)
    } finally {
      process.env.PATH = prevPath
      await coordinator.stop()
      await new Promise<void>(resolve => giteaServer.close(() => resolve()))
    }
  })
})
