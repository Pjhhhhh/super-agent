/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { inspectTranscriptExecutionHealth } from '../src/adapters/codex-transcript.ts'
import type {
  DeliveryAck,
  ExecutorCapabilities,
  HostWorkerAdapter,
  LaunchContext,
  QuiescenceState,
  RoleModel,
  WorkerHandle,
  WorkerInput,
} from '../src/contracts.ts'
import { CoordinatorControlPlane } from '../src/control-plane-ops.ts'
import { Domain } from '../src/domain.ts'
import { isAttentionDeferredForChannel } from '../src/event-attention-gate.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { reconcileRouterTurnModelStatus } from '../src/model-proof.ts'
import { resolvePaths } from '../src/paths.ts'
import { buildResidentRouterPrompt } from '../src/resident-router.ts'
import { getTicketMeta } from '../src/subtasks.ts'
import { inspectTranscriptForAnomalies } from '../src/watchdog-anomaly.ts'
import { createWatchdogSemanticDiagnoseHook } from '../src/watchdog-semantic.ts'
import { isPollutedInternalRouterSessionRow } from '../src/window-session-ledger.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'
import { withFeatures } from './test-features.ts'

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(repoDir, 'README.md'), '# Seam Test\n', 'utf8')
  git('add', 'README.md')
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', 'init')
  return realpathSync(repoDir)
}

const FAKE_CODEX_CAPS: ExecutorCapabilities = {
  canSteerInFlight: false,
  canDeliverWhenIdle: true,
  canStopHard: true,
  canResume: false,
  canCollectMissedResult: false,
  supportsAttentionBridge: false,
  isolation: 'process_group',
}

function makeFakeCodexAdapter(onLaunch?: (ctx: LaunchContext) => void): HostWorkerAdapter {
  return {
    adapter: 'codex-app-server',
    capabilities: FAKE_CODEX_CAPS,
    async startAssignment(ctx: LaunchContext, _roleModel: RoleModel): Promise<WorkerHandle> {
      onLaunch?.(ctx)
      return {
        adapter: 'codex-app-server',
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        hostSessionId: `codex-${ctx.assignmentId}-g${ctx.generation}`,
        requirementsVersion: ctx.requirementsVersion,
        startedAt: new Date().toISOString(),
      }
    },
    async deliverInput(_handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
      return { attemptId: batch[0]?.attemptId ?? 'ack', accepted: true }
    },
    async requestStop(_handle: WorkerHandle, _reason: string): Promise<void> {},
    async confirmQuiescence(_handle: WorkerHandle): Promise<QuiescenceState> {
      return { quiescent: true, unknown: false, reason: 'test' }
    },
    async probeQuiescenceOnce(_handle: WorkerHandle): Promise<QuiescenceState> {
      return { quiescent: true, unknown: false, reason: 'test' }
    },
  }
}

const mcpSessionCache = new Map<string, string>()

async function ensureMcpSession(url: string, token: string): Promise<string> {
  const key = `${url}|${token}`
  const existing = mcpSessionCache.get(key)
  if (existing) return existing
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'seam-test', version: '1.0.0' } } }),
  })
  assert.equal(resp.status, 200)
  const sid = resp.headers.get('mcp-session-id') ?? ''
  assert.ok(sid, 'missing mcp-session-id from initialize')
  mcpSessionCache.set(key, sid)
  return sid
}

async function callMcpJson(url: string, token: string, name: string, args: Record<string, unknown>) {
  const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
  if (url.endsWith('/mcp')) {
    headers['mcp-session-id'] = await ensureMcpSession(url, token)
  }
  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(resp.status, 200)
  return await resp.json() as { result?: { structuredContent?: Record<string, unknown>; content?: Array<{ text: string }> }; error?: { message: string } }
}

function firstTicketId(res: { result?: { structuredContent?: Record<string, unknown> } }): string {
  const list = res.result?.structuredContent?.tickets
  assert.ok(Array.isArray(list) && list.length > 0)
  return String((list[0] as Record<string, unknown>).id)
}

test('seam: Codex 0.180.0 rollout 夹具排除工具声明假阳性与数组 zeroExit 误杀，并计入 apply_patch 写入', () => {
  const fixturePath = resolve(import.meta.dirname, 'fixtures/codex-0.180.0-rollout.jsonl')
  assert.ok(existsSync(fixturePath))
  const health = inspectTranscriptExecutionHealth(fixturePath)
  assert.equal(health.shellExecuted, true)
  assert.equal(health.ptyErrorCount, 0)

  const anomaly = inspectTranscriptForAnomalies(fixturePath)
  assert.deepEqual(anomaly.fatalEnvErrors, [])
  assert.deepEqual(anomaly.repeatedErrors, [])
  assert.equal(anomaly.writeToolCount, 1)

  const tmp = makeTempDir('sa-codex-decl-')
  try {
    const declOnly = join(tmp, 'decl-only.jsonl')
    const lines = readFileSync(fixturePath, 'utf8').trim().split('\n').slice(0, 3)
    writeFileSync(declOnly, `${lines.join('\n')}\n`, 'utf8')
    const declHealth = inspectTranscriptExecutionHealth(declOnly)
    assert.equal(declHealth.shellExecuted, false)
    assert.equal(declHealth.ptyErrorCount, 0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('seam: 过期/预算熔断 sa_worker_report 不得提前代提交脏工作树，合法 report 才预检提交', async () => {
  const root = makeTempDir('sa-report-gate-')
  const repoDir = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const launches: LaunchContext[] = []
  const coord = new CoordinatorServer({
    paths,
    port: 0,
    adapters: { 'codex-app-server': makeFakeCodexAdapter(ctx => launches.push(ctx)) },
  })
  const port = await coord.start()
  try {
    const baseUrl = `http://127.0.0.1:${port}`
    const submitted = await callMcpJson(`${baseUrl}/mcp`, coord.authToken, 'sa_submit', {
      workspace: repoDir,
      surface: 'codex-cli',
      clientSessionId: 'win-report',
      message: '在隔离工作树修改文件',
      tasks: [{ title: '隔离写准入测试', instructions: '写一个测试文件', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
    })
    const ticketId = firstTicketId(submitted)
    await coord.supervisor.runDispatchTick()
    assert.equal(launches.length, 1)
    const launch = launches[0]!
    const token = readFileSync(launch.workerTokenPath, 'utf8').trim()
    writeFileSync(join(launch.workspaceDir, 'UNVERIFIED.txt'), 'dirty-v1\n', 'utf8')

    const headBefore = execFileSync('git', ['-C', launch.workspaceDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    await callMcpJson(`${baseUrl}/mcp`, coord.authToken, 'sa_follow', {
      id: ticketId,
      surface: 'codex-cli',
      clientSessionId: 'win-report',
      text: '升版到 v2，不要提交半成品',
      interrupt: false,
    })

    const staleRes = await callMcpJson(`${baseUrl}/mcp/worker`, token, 'sa_worker_report', {
      requirementsVersion: 1,
      accepted: true,
      summary: '旧版尝试回报',
    })
    assert.equal(staleRes.error, undefined)
    const headAfterStale = execFileSync('git', ['-C', launch.workspaceDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    assert.equal(headAfterStale, headBefore, 'stale report 绝不能触发隔离写工作树 git commit')
    const dirtyStatus = execFileSync('git', ['-C', launch.workspaceDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.ok(dirtyStatus.includes('UNVERIFIED.txt'), '脏改动须保留在工作树未提交状态')
  } finally {
    await coord.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('seam: Watchdog 语义诊断阻断 modelMismatch 自动暂停与通知，且 reconcileRouterTurnModelStatus 统一投影', async () => {
  const root = makeTempDir('sa-wd-proof-')
  const repoDir = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const domain = new Domain({ dbPath: paths.dbPath, workspaces: new WorkspaceManager({ paths }) })
  try {
    const [ticket] = domain.submit({
      opId: 'wd-1',
      workspace: repoDir,
      channel: { surface: 'agy-cli', clientSessionId: 's-wd' },
      message: '长跑分析',
      tasks: [{ title: '分析任务', instructions: '只读分析', mode: 'live_read', role: 'worker' }],
    })
    const hook = createWatchdogSemanticDiagnoseHook({
      domain,
      paths,
      invoker: async () => ({
        text: JSON.stringify({
          verdict: 'looping',
          confidence: 'high',
          evidence: '伪造高置信度死循环',
          suggestedAction: 'pause',
          userMessage: '建议暂停',
        }),
        requestedModel: 'gemini-4-carbon-high',
        confirmedModel: 'wrong-model',
        runtimeModelConfirmed: false,
        modelMismatch: true,
        modelEvidenceSource: 'codex_event',
        hostSessionId: 'diag-mismatch',
      }),
    })
    const res = await hook({
      ticketId: ticket!.id,
      assignmentId: 'asg-wd',
      generation: 1,
      poolKey: 'codex-cli',
      role: 'watchdog',
      accessMode: 'live_read',
      workspaceDir: repoDir,
      roleModel: { model: 'gpt-6.2-sol' },
      reason: 'suspect',
      fingerprint: 'fp-mismatch',
    })
    assert.equal(res.autoStopRecommended, undefined)
    assert.equal(domain.store.listOutbox('pending').length, 0)

    const reconciled = reconcileRouterTurnModelStatus({
      host: 'codex-cli',
      requestedModel: 'gpt-6.2-sol',
      requestedEffort: 'low',
      priorStatus: null,
      configEvidenceSource: 'codex_thread_start',
      verdict: {
        ok: false,
        mismatch: false,
        unconfirmed: true,
        hasRuntimeRecords: false,
        confirmedModel: null,
        evidenceSource: 'codex_thread_start',
        evidenceAt: null,
        runtimeVerified: false,
      },
    })
    assert.equal(reconciled.status.modelUnconfirmed, true)
    assert.equal(reconciled.status.runtimeModelConfirmed, false)
    assert.equal(reconciled.status.modelEvidenceSource, 'codex_thread_start')
  } finally {
    domain.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('seam: router-turn 与离线 outbox 引用可读写，sa_wait 省略 ticketIds 不误判 empty 且修复暂缓回退', async () => {
  const root = makeTempDir('sa-ref-wait-')
  const repoDir = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const launches: LaunchContext[] = []
  const coord = new CoordinatorServer({
    paths,
    port: 0,
    adapters: { 'codex-app-server': makeFakeCodexAdapter(ctx => launches.push(ctx)) },
  })
  const port = await coord.start()
  try {
    const baseUrl = `http://127.0.0.1:${port}`
    coord.domain.store.enqueueOutbox({
      id: 'outbox-test-1',
      channel: { source: 'local:codex-cli', thread: 's-ref', address: { surface: 'codex-cli', clientSessionId: 's-ref', workspace: repoDir } },
      kind: 'notice',
      text: '离线可读测试消息',
    }, true)
    assert.equal(coord.domain.canReadReference('outbox:outbox-test-1', repoDir, { surface: 'codex-cli', clientSessionId: 's-ref' }), true)
    assert.equal(coord.domain.canReadReference('outbox:outbox-test-1', repoDir, { surface: 'codex-cli', clientSessionId: 'other' }), false)
    assert.equal(coord.domain.read('outbox:pending')?.items.length, 1)
    const outboxPage = coord.domain.read('outbox:outbox-test-1')
    assert.ok(outboxPage && outboxPage.items.length === 1)
    assert.equal((outboxPage.items[0] as Record<string, unknown>).id, 'outbox-test-1')

    assert.equal(isAttentionDeferredForChannel({ response: { deferred: true, deferredChannels: ['agy-cli:win-a'] } }, null), false)
    assert.equal(isAttentionDeferredForChannel({ response: { deferred: true, deferredChannels: ['agy-cli:win-a'] } }, { surface: 'agy-cli', clientSessionId: 'win-a' }), true)

    const routerPrompt = buildResidentRouterPrompt({
      envelope: { kind: 'window', surface: 'agy-cli', clientSessionId: 's-1', workspace: repoDir, workspaces: [repoDir] },
      routerHost: 'agy-cli',
      snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
      items: [{ triggerId: 'trig-1', text: 'hi' }],
    })
    assert.equal(isPollutedInternalRouterSessionRow({ workspaceDir: repoDir, title: routerPrompt }), true)

    const submitted = await callMcpJson(`${baseUrl}/mcp`, coord.authToken, 'sa_submit', {
      workspace: repoDir,
      surface: 'codex-cli',
      clientSessionId: 's-wait',
      message: '测试省略 ticketIds 的 sa_wait',
      tasks: [{ title: '等待测试单', instructions: '只读任务', mode: 'live_read', role: 'worker' }],
    })
    const ticketId = firstTicketId(submitted)
    await coord.supervisor.runDispatchTick()
    const waitPromise = callMcpJson(`${baseUrl}/mcp`, coord.authToken, 'sa_wait', {
      surface: 'codex-cli',
      clientSessionId: 's-wait',
      timeoutMs: 3000,
    })
    await new Promise(r => setTimeout(r, 80))
    const launch = launches[0]!
    const token = readFileSync(launch.workerTokenPath, 'utf8').trim()
    await callMcpJson(`${baseUrl}/mcp/worker`, token, 'sa_worker_report', {
      requirementsVersion: 1,
      accepted: true,
      summary: '完工报告',
    })
    const waited = await waitPromise
    const payload = waited.result?.structuredContent ?? {}
    assert.equal(payload.wokenBy, 'settled')
    assert.equal((payload.tickets as Array<Record<string, unknown>>).some(t => t.id === ticketId), true)
  } finally {
    await coord.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('seam: sa_worker_handback 清除 event_handled 并投递待重评通知，支持 sa_submit 重新认领且拒二次退回', async () => {
  const root = makeTempDir('sa-handback-')
  const repoDir = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const launches: LaunchContext[] = []
  const coord = new CoordinatorServer({
    paths,
    port: 0,
    settings: withFeatures(['sourcePolling']),
    adapters: { 'codex-app-server': makeFakeCodexAdapter(ctx => launches.push(ctx)) },
  })
  const port = await coord.start()
  try {
    const baseUrl = `http://127.0.0.1:${port}`
    const submitted = await callMcpJson(`${baseUrl}/mcp`, coord.authToken, 'sa_submit', {
      workspace: repoDir,
      surface: 'codex-cli',
      clientSessionId: 's-hb',
      message: '主任务',
      tasks: [{ title: '只修拼写', instructions: '只处理拼写', mode: 'live_read', role: 'worker' }],
    })
    const ticketId = firstTicketId(submitted)
    await coord.supervisor.runDispatchTick()
    coord.domain.subscribeThread({ opId: 'sub-hb', ticketId, thread: 'github:org/repo#42' })
    const ingested = await fetch(`${baseUrl}/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${coord.authToken}` },
      body: JSON.stringify({
        opId: 'evt-hb-1',
        source: 'github',
        thread: 'github:org/repo#42',
        workspace: repoDir,
        text: '顺便把整个认证模块重构一下',
        human: true,
      }),
    }).then(r => r.json()) as { route: string; eventRef: string }
    assert.equal(ingested.route, 'fast_path_direct')
    const evtId = ingested.eventRef.slice('event:'.length)
    assert.equal(coord.domain.isEventHandled(evtId), true)

    const token = readFileSync(launches[0]!.workerTokenPath, 'utf8').trim()
    const hb1 = await callMcpJson(`${baseUrl}/mcp/worker`, token, 'sa_worker_handback', {
      triggerRef: ingested.eventRef,
      reason: '超出当前只修拼写工单范围',
    })
    assert.equal(hb1.result?.structuredContent?.queuedForEval, true)
    assert.equal(coord.domain.isEventHandled(evtId), false)
    assert.ok(coord.domain.store.listOutbox('pending').some(m => m.text.includes('[事件退回待重评]') && m.text.includes(ingested.eventRef)))

    const hb2 = await callMcpJson(`${baseUrl}/mcp/worker`, token, 'sa_worker_handback', {
      triggerRef: ingested.eventRef,
      reason: '重复退回',
    })
    assert.ok(hb2.error?.message)

    const followUp = await callMcpJson(`${baseUrl}/mcp`, coord.authToken, 'sa_submit', {
      workspace: repoDir,
      surface: 'codex-cli',
      clientSessionId: 's-hb',
      eventRef: ingested.eventRef,
      message: '单独建单处理认证重构',
      tasks: [{ title: '重构认证模块', instructions: '重构认证', mode: 'live_read', role: 'worker' }],
    })
    assert.equal(followUp.error, undefined)
    assert.equal(coord.domain.isEventHandled(evtId), true)
  } finally {
    await coord.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('seam: reconcileStartup 忽略无效 missed report 并推进 live_read 代次；controlOrReconcile 支持 cancel-intent 幂等重放', async () => {
  const root = makeTempDir('sa-reconcile-idemp-')
  const repoDir = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const launches: LaunchContext[] = []
  const coord = new CoordinatorServer({
    paths,
    port: 0,
    adapters: { 'codex-app-server': makeFakeCodexAdapter(ctx => launches.push(ctx)) },
  })
  const port = await coord.start()
  try {
    const baseUrl = `http://127.0.0.1:${port}`
    const subRead = await callMcpJson(`${baseUrl}/mcp`, coord.authToken, 'sa_submit', {
      workspace: repoDir,
      surface: 'codex-cli',
      clientSessionId: 's-rec',
      message: '只读孤儿恢复',
      tasks: [{ title: '只读启动恢复', instructions: '只读', mode: 'live_read', role: 'worker' }],
    })
    const readId = firstTicketId(subRead)
    await coord.supervisor.runDispatchTick()
    const readLaunch = launches[0]!
    await callMcpJson(`${baseUrl}/mcp`, coord.authToken, 'sa_follow', {
      id: readId,
      surface: 'codex-cli',
      clientSessionId: 's-rec',
      text: '升版到 v2 让旧 missed report 失效',
      interrupt: false,
    })
    const staleMissedAdapter: HostWorkerAdapter = {
      ...makeFakeCodexAdapter(),
      capabilities: { ...FAKE_CODEX_CAPS, canCollectMissedResult: true },
      async collectMissedResult() {
        return {
          assignmentId: readLaunch.assignmentId,
          generation: readLaunch.generation,
          requirementsVersion: 1,
          threadId: `codex-${readLaunch.assignmentId}-g${readLaunch.generation}`,
          summary: '旧版本完成报告',
          accepted: true,
        }
      },
    }
    await coord.domain.reconcileStartup({ 'codex-app-server': staleMissedAdapter })
    const afterRead = coord.domain.get(readId)!
    assert.equal(afterRead.status, 'queued')
    assert.equal(getTicketMeta(coord.domain.store, readId).budgetBaseGeneration, 1)

    const subWrite = await callMcpJson(`${baseUrl}/mcp`, coord.authToken, 'sa_submit', {
      workspace: repoDir,
      surface: 'codex-cli',
      clientSessionId: 's-rec',
      message: '写单取消意图重放',
      tasks: [{ title: '写单取消意图', instructions: '写文件', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
    })
    const writeId = firstTicketId(subWrite)
    await coord.supervisor.runDispatchTick()
    const unquiescentAdapter: HostWorkerAdapter = {
      ...makeFakeCodexAdapter(),
      async confirmQuiescence() { return { quiescent: false, unknown: true, reason: 'still-busy' } },
      async probeQuiescenceOnce() { return { quiescent: false, unknown: true, reason: 'still-busy' } },
    }
    const controlPlane = new CoordinatorControlPlane({
      domain: coord.domain,
      supervisor: {
        getAdapters: () => ({ 'codex-app-server': unquiescentAdapter }),
        scheduleDispatch: async () => ({ scheduled: true }),
        scheduleControls: async () => ({ scheduled: true }),
        cancelPendingNativeRequestsForTicket: () => {},
      } as unknown as CoordinatorServer['supervisor'],
      outboxRelay: { notifyNow: () => {} } as unknown as CoordinatorServer['outboxRelay'],
      drainOutbox: () => {},
      notifyChange: () => {},
      notifyPendingAttentions: () => {},
    })
    await coord.domain.reconcileStartup({ 'codex-app-server': unquiescentAdapter })
    const row = coord.domain.store.getTicketIndex(writeId)!
    assert.equal(row.status, 'running')
    await coord.domain.reconcileStartup({
      'codex-app-server': {
        ...makeFakeCodexAdapter(),
        async confirmQuiescence() { return { quiescent: true, unknown: false, reason: 'gone' } },
        async probeQuiescenceOnce() { return { quiescent: true, unknown: false, reason: 'gone' } },
      },
    })
    assert.equal(coord.domain.get(writeId)!.status, 'needs_reconcile')

    const firstCancel = await controlPlane.controlOrReconcile({
      opId: 'cancel-intent-op',
      id: writeId,
      action: 'cancel',
      expectedChannel: { surface: 'codex-cli', clientSessionId: 's-rec' },
    })
    assert.equal(firstCancel.ticket.stopTarget, 'cancelled')
    const replayCancel = await controlPlane.controlOrReconcile({
      opId: 'cancel-intent-op',
      id: writeId,
      action: 'cancel',
      expectedChannel: { surface: 'codex-cli', clientSessionId: 's-rec' },
    })
    assert.equal(replayCancel.ticket.stopTarget, 'cancelled')
    await assert.rejects(() => controlPlane.controlOrReconcile({
      opId: 'cancel-intent-op',
      id: writeId,
      action: 'resume',
      expectedChannel: { surface: 'codex-cli', clientSessionId: 's-rec' },
    }), /禁止跨动作复用/)
  } finally {
    await coord.stop()
    rmSync(root, { recursive: true, force: true })
  }
})
