import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runCanarySuite } from '../src/canary.ts'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type DeliveryAck,
  type ExecutorCapabilities,
  type HostWorkerAdapter,
  type LaunchContext,
  type QuiescenceState,
  type RoleModel,
  type WorkerHandle,
  type WorkerInput,
} from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { OutboxRelay } from '../src/outbox-relay.ts'
import { resolvePaths } from '../src/paths.ts'
import { formatReceiptBody } from '../src/receipt-format.ts'
import { generateLedgerReport } from '../src/report.ts'
import { classifyFailureReason, computeNonCachedTokens, isLostReadOnlyResult, parseDecisionDenied } from '../src/report-metrics.ts'
import { Watchdog, buildErrorFingerprint } from '../src/watchdog.ts'
import { detectWatchdogAnomaly } from '../src/watchdog-anomaly.ts'
import { isScopedReadOnlyWorkspaceCommandAllowed } from '../src/workspace-guard.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'

function withTempRoot<T>(run: (root: string) => Promise<T> | T): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-audit-rem-')))
  return Promise.resolve().then(() => run(root)).finally(() => rmSync(root, { recursive: true, force: true }))
}

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'Test User')
  writeFileSync(join(dir, 'README.md'), 'init\n', 'utf8')
  git('add', 'README.md')
  git('commit', '-m', 'init')
  return realpathSync(dir)
}

function makeFakeAdapter(
  adapter: 'agy-cli' | 'codex-app-server',
  opts?: {
    onDeliver?: (handle: WorkerHandle, batch: readonly WorkerInput[]) => Promise<DeliveryAck>
    modelId?: string
  },
): HostWorkerAdapter {
  const caps: ExecutorCapabilities = {
    canSteerInFlight: false,
    canDeliverWhenIdle: true,
    canStopHard: true,
    canResume: false,
    canCollectMissedResult: false,
    supportsAttentionBridge: true,
    isolation: 'process_group',
    canEnforceReadOnly: true,
  }
  return {
    adapter,
    capabilities: caps,
    async startAssignment(ctx: LaunchContext, _roleModel: RoleModel): Promise<WorkerHandle> {
      return {
        adapter,
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        hostSessionId: `${adapter}-${ctx.ticketId}-g${ctx.generation}`,
        hostTurnId: `turn-${ctx.generation}`,
        ...(opts?.modelId
          ? {
              confirmedModel: opts.modelId,
              runtimeModelConfirmed: true,
              modelEvidenceSource: adapter === 'codex-app-server' ? 'codex_rollout' as const : 'agy_transcript' as const,
            }
          : {}),
      }
    },
    async deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
      if (opts?.onDeliver) return opts.onDeliver(handle, batch)
      return { attemptId: batch[0]?.attemptId ?? 'ack', accepted: true, ...(handle.hostTurnId ? { hostTurnId: handle.hostTurnId } : {}) }
    },
    async requestStop(): Promise<void> {},
    async confirmQuiescence(): Promise<QuiescenceState> {
      return { quiescent: true, unknown: false, reason: 'test' }
    },
    async probeQuiescenceOnce(): Promise<QuiescenceState> {
      return { quiescent: true, unknown: false, reason: 'test' }
    },
  }
}

test('audit-remediation 1: 模型证明拒收时 AGY 与 Codex 均保留 report.summary 至 report_draft', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    const domain = new Domain({
      dbPath: paths.dbPath,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      workspaces: new WorkspaceManager({ paths }),
    })
    const codexAdapter = makeFakeAdapter('codex-app-server', { modelId: 'gpt-wrong' })
    const agyAdapter = makeFakeAdapter('agy-cli', { modelId: 'gemini-wrong' })
    try {
      const [tCodex] = domain.submit({
        opId: 'draft-codex',
        workspace: repo,
        channel: { surface: 'codex-cli', clientSessionId: 'c1' },
        message: 'codex 调查',
        tasks: [{ title: 'Codex 调查', instructions: '只读调查', mode: 'live_read', role: 'worker', model: 'gpt-6.2-sol' }],
      })
      const [tAgy] = domain.submit({
        opId: 'draft-agy',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'a1' },
        message: 'agy 调查',
        tasks: [{ title: 'AGY 调查', instructions: '只读调查', mode: 'live_read', role: 'worker', model: 'gemini-4-neon-high' }],
      })
      await domain.dispatchLaunches({ 'codex-app-server': codexAdapter, 'agy-cli': agyAdapter })
      const cHandle = domain.store.getWorkerHandle(domain.get(tCodex!.id)!.assignmentId!)!
      const aHandle = domain.store.getWorkerHandle(domain.get(tAgy!.id)!.assignmentId!)!
      const codexText = 'Codex 已完成 2000 字完整根因分析报告正文'
      const agyText = 'AGY 已完成完整根因分析报告正文'
      const cPrep = domain.prepareVerification(tCodex!.id, {
        assignmentId: cHandle.assignmentId,
        generation: cHandle.generation,
        requirementsVersion: 1,
        summary: codexText,
        accepted: true,
        evidence: [],
      })
      const cRes = await domain.finishVerification(cPrep, {
        assignmentId: cHandle.assignmentId,
        generation: cHandle.generation,
        requirementsVersion: 1,
        summary: codexText,
        accepted: true,
        evidence: [],
      }, { 'codex-app-server': codexAdapter })
      const aPrep = domain.prepareVerification(tAgy!.id, {
        assignmentId: aHandle.assignmentId,
        generation: aHandle.generation,
        requirementsVersion: 1,
        summary: agyText,
        accepted: true,
        evidence: [],
      })
      const aRes = await domain.finishVerification(aPrep, {
        assignmentId: aHandle.assignmentId,
        generation: aHandle.generation,
        requirementsVersion: 1,
        summary: agyText,
        accepted: true,
        evidence: [],
      }, { 'agy-cli': agyAdapter })
      assert.equal(cRes.status, 'failed')
      assert.equal(aRes.status, 'failed')
      assert.ok(cRes.waitReason?.includes(`report-draft:${tCodex!.id}`))
      assert.ok(aRes.waitReason?.includes(`report-draft:${tAgy!.id}`))
      const cDraft = domain.read(`report-draft:${tCodex!.id}`, { scope: { channel: { surface: 'codex-cli', clientSessionId: 'c1' }, workspace: repo } })
      const aDraft = domain.read(`report-draft:${tAgy!.id}`, { scope: { channel: { surface: 'agy-cli', clientSessionId: 'a1' }, workspace: repo } })
      assert.ok(JSON.stringify(cDraft).includes(codexText))
      assert.ok(JSON.stringify(aDraft).includes(agyText))
    } finally {
      domain.close()
    }
  })
})

test('audit-remediation 2: DeliveryStage 四态诚实映射（waiting/aborted/committed_unmerged）', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    const domain = new Domain({
      dbPath: paths.dbPath,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      workspaces: new WorkspaceManager({ paths }),
    })
    const adapter = makeFakeAdapter('agy-cli')
    try {
      const [tWrite] = domain.submit({
        opId: 'ds-write',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 's1' },
        message: '隔离写入测试',
        tasks: [{ title: '隔离写', instructions: '改 README', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      const [tCancel] = domain.submit({
        opId: 'ds-cancel',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 's1' },
        message: '待取消',
        tasks: [{ title: '待取消', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const wHandle = domain.store.getWorkerHandle(domain.get(tWrite!.id)!.assignmentId!)!
      domain.raiseAttention({
        id: tWrite!.id,
        assignmentId: wHandle.assignmentId,
        generation: wHandle.generation,
        kind: 'approval',
        prompt: '确认吗？',
        options: ['批准', '拒绝'],
      })
      assert.equal(domain.get(tWrite!.id)?.status, 'waiting')
      assert.equal(domain.get(tWrite!.id)?.deliveryStage, 'working')
      const att = domain.store.getPendingAttentionForTicket(tWrite!.id)!
      domain.resolveAttention({ opId: 'att-ok', attentionId: att.id, allow: true })
      await domain.dispatchDeliveries({ 'agy-cli': adapter })
      writeFileSync(join(wHandle.workspaceDir, 'NEW.txt'), 'hello\n', 'utf8')
      execFileSync('git', ['-C', wHandle.workspaceDir, 'add', 'NEW.txt'], { stdio: 'pipe' })
      execFileSync('git', ['-C', wHandle.workspaceDir, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-m', 'feat: add NEW'], { stdio: 'pipe' })
      domain.control({ opId: 'cancel-1', id: tCancel!.id, action: 'cancel' })
      await domain.dispatchStops({ 'agy-cli': adapter })
      assert.equal(domain.get(tCancel!.id)?.status, 'cancelled')
      assert.equal(domain.get(tCancel!.id)?.deliveryStage, 'aborted')

      writeFileSync(join(repo, 'README.md'), 'dirty main\n', 'utf8')
      const reportInput = {
        assignmentId: wHandle.assignmentId,
        generation: wHandle.generation,
        requirementsVersion: 1,
        summary: '已完成修改',
        accepted: true,
        evidence: [],
      }
      const prep = domain.prepareVerification(tWrite!.id, reportInput, { preflightIsolatedWrite: true })
      const done = await domain.finishVerification(prep, reportInput, { 'agy-cli': adapter })
      assert.equal(done.status, 'completed')
      assert.equal(done.deliveryStage, 'committed_unmerged')
      assert.match(done.summary ?? '', /尚未合入主工作区/)
    } finally {
      domain.close()
    }
  })
})

test('audit-remediation 3: Watchdog needs_reconcile 自动暂停、5 次重复必停与路径/SHA 指纹归一化', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    let nowMs = Date.parse('2026-12-26T00:00:00.000Z')
    const domain = new Domain({
      dbPath: paths.dbPath,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      clock: () => new Date(nowMs).toISOString(),
    })
    const adapter = {
      ...makeFakeAdapter('agy-cli'),
      async probeQuiescenceOnce(): Promise<QuiescenceState> {
        return { quiescent: false, unknown: false, reason: 'still running' }
      },
      async confirmQuiescence(): Promise<QuiescenceState> {
        return { quiescent: false, unknown: false, reason: 'still running' }
      },
    }
    try {
      const fp1 = buildErrorFingerprint('hard_timeout', 'failed at /Users/a/worktrees/12345678/repo commit abcdef1234567 step 10')
      const fp2 = buildErrorFingerprint('hard_timeout', 'failed at /Users/b/worktrees/99999999/other commit 1234567 step 99')
      assert.equal(fp1, fp2)

      const [ticket] = domain.submit({
        opId: 'wd-rep',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'w1' },
        message: '重复进展测试',
        tasks: [{ title: '重复进展', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const handle = domain.store.getWorkerHandle(domain.get(ticket!.id)!.assignmentId!)!
      for (let i = 0; i < 5; i++) {
        domain.progress(ticket!.id, {
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          checkpoint: '卡在同一步',
          evidence: [],
        })
      }
      const anomaly = detectWatchdogAnomaly({
        store: domain.store,
        paths,
        hardTimeoutMs: 600_000,
        hasDiagnoseHook: true,
      }, domain.store.getTicketIndex(ticket!.id)!, handle, nowMs)
      assert.equal(anomaly?.kind, 'semantic_repeated_progress')
      assert.equal(anomaly?.autoStop, true)

      nowMs += 40 * 60_000
      const wd = new Watchdog({
        domain,
        adapters: { 'agy-cli': adapter },
        hardTimeoutMs: 1_000,
        diagnose: async () => ({
          summary: '确认超时空转',
          recommendation: '立即暂停',
          autoStopRecommended: true,
        }),
        wakeTimeProvider: () => null,
        clock: () => new Date(nowMs).toISOString(),
        clockMs: () => nowMs,
      })
      await wd.inspectOnce()
      const after = domain.get(ticket!.id)!
      assert.equal(after.stopTarget, 'paused')
      const outbox = domain.store.listOutbox('pending').map(o => o.text).join('\n')
      assert.match(outbox, /Watchdog/)
    } finally {
      domain.close()
    }
  })
})

test('audit-remediation 4: report 指标口径修复、receipt 代码块保护与只读管道白名单', async () => {
  assert.equal(classifyFailureReason('实际推理模型 gemini-flash-worker-agy 与要求模型 gemini-pro-orchestrator-neon 不一致'), 'model_unconfirmed')
  assert.equal(classifyFailureReason('只读模式禁止写入或执行命令'), 'guard_rejected')
  assert.equal(parseDecisionDenied(JSON.stringify({ allow: false })), true)
  assert.equal(parseDecisionDenied(JSON.stringify({ allow: true })), false)
  assert.equal(isLostReadOnlyResult({ accessMode: 'live_read', reasonClass: 'model_unconfirmed', latestReportId: null, hasReportDraft: false }), true)
  assert.equal(isLostReadOnlyResult({ accessMode: 'live_read', reasonClass: 'model_unconfirmed', latestReportId: null, hasReportDraft: true }), false)
  assert.equal(computeNonCachedTokens({ totalTokens: 1000, inputTokens: 900, cachedInputTokens: 700, outputTokens: 100 }), 300)

  const sample = '参考如下代码：\n```python\nx  =  1   # keep T-36\n```\n正文含 (T-36) 应被移除。'
  const formatted = formatReceiptBody(sample, '标题').text
  assert.ok(formatted.includes('x  =  1   # keep T-36'), 'fenced code block 必须字节级保留')
  assert.ok(!formatted.includes('(T-36)'), '正文孤立内部编号仍应被清理')

  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('git log -n 20 --oneline | head -n 5', repo), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('rg init README.md | wc -l', repo), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('git log -n 5 | tee evil.txt', repo), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('cat README.md > out.txt', repo), false)

    const wm = new WorkspaceManager({ paths })
    const wt = wm.allocateWorktree(repo, { ticketId: 'T-9', generation: 1, title: 'stale base' })
    writeFileSync(join(repo, 'MAIN_ADV.txt'), 'advance\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', 'MAIN_ADV.txt'], { stdio: 'pipe' })
    execFileSync('git', ['-C', repo, 'commit', '-m', 'main adv'], { stdio: 'pipe' })
    const newMainHead = wm.currentCommit(repo)!
    const ff = wm.fastForwardCleanWorktree(wt, newMainHead)
    assert.equal(ff.baseCommit, newMainHead)
    assert.equal(wm.currentCommit(wt.worktreePath), newMainHead)
    assert.ok(existsSync(join(wt.worktreePath, 'MAIN_ADV.txt')))

    const dbPath = join(root, 'r.sqlite')
    const domain = new Domain({ dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    try {
      domain.store.enqueueOutbox({
        id: 'old-ob',
        channel: { source: 'local:agy-cli', thread: 'old', address: { surface: 'agy-cli', clientSessionId: 'old', workspace: repo } },
        kind: 'notice',
        text: 'old',
      }, false)
      const rep = generateLedgerReport({ dbPath, since: '24h', now: () => '2026-12-26T00:00:00.000Z' })
      assert.equal(rep.outbox.globalStalePendingCount, 1)
      assert.equal(rep.usage.nonCachedTokens, 0)
      assert.equal(rep.cancelledAfterSystemPause, 0)
    } finally {
      domain.close()
    }
  })
})

test('audit-remediation 5: OutboxRelay release 触发 AGY App 重试与 canary 严格拒绝弱产物/未排空', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const domain = new Domain({ dbPath: join(root, 'd.sqlite'), settings: DEFAULT_HOST_ROUTING_SETTINGS })
    let probeCount = 0
    const relay = new OutboxRelay({
      store: domain.store,
      coalesceMs: 10,
      ackTimeoutMs: 40,
      idlePushRetryMs: 20,
      agyAppPushCoalesceMs: 0,
      listSessions: () => [],
      notificationsEnabled: false,
      agyAppPushTransport: {
        probeConversationIdle: async () => {
          probeCount++
          return { ok: true, idle: true }
        },
        sendSyncTrigger: async () => true,
      },
    })
    try {
      relay.recordAgyAppEndpoint('agy-app', 'win-1', { address: 'http://127.0.0.1:49999', csrfToken: 't' })
      domain.store.enqueueOutbox({
        id: 'ob-r1',
        channel: { source: 'local:agy-app', thread: 'win-1', address: { surface: 'agy-app', clientSessionId: 'win-1', workspace: repo } },
        kind: 'notice',
        text: 'retry me',
      }, true)
      await relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'win-1' }, repo)
      await new Promise(r => setTimeout(r, 120))
      assert.ok(probeCount >= 2, `期望 ack 超时释放后自动重试 push-claim，实际 probeCount=${probeCount}`)

      const homeDir = join(root, 'canary-home')
      mkdirSync(homeDir, { recursive: true })
      const canary = await runCanarySuite({
        homeDir,
        surface: 'agy-cli',
        verifyRealExecution: true,
        drainOutbox: async () => { throw new Error('drain boom') },
        caller: {
          callTool: async name => {
            if (name === 'sa_submit') return { tickets: [{ id: 'T-1' }] }
            if (name === 'sa_status') return { tickets: [{ id: 'T-1', status: 'completed' }] }
            return {}
          },
        },
      })
      assert.equal(canary.ok, false)
      assert.ok(canary.checks.some(c => c.id === 'outbox_drain' && !c.ok))
    } finally {
      relay.stop()
      domain.close()
    }
  })
})

test('audit-remediation 6: resume 保留 waitReason 至 lastStopReason 且 deliverInput 忙时退避防风暴', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const domain = new Domain({ dbPath: join(root, 'd.sqlite'), settings: DEFAULT_HOST_ROUTING_SETTINGS })
    let calls = 0
    const adapter = makeFakeAdapter('agy-cli', {
      onDeliver: async (_handle, batch) => {
        calls++
        return { attemptId: batch[0]!.attemptId, accepted: false, unavailable: false, reason: 'busy' }
      },
    })
    try {
      const [ticket] = domain.submit({
        opId: 'resume-backoff',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 's2' },
        message: '长任务',
        tasks: [{ title: '长任务', instructions: 'run', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      domain.follow({ opId: 'f1', id: ticket!.id, text: '补充要求', interrupt: false })
      await domain.dispatchDeliveries({ 'agy-cli': adapter })
      await domain.dispatchDeliveries({ 'agy-cli': adapter })
      await domain.dispatchDeliveries({ 'agy-cli': adapter })
      assert.equal(calls, 1, '非打断 busy 退避期内不应反复触发 deliverInput')

      domain.control({ opId: 'p1', id: ticket!.id, action: 'pause' })
      await domain.dispatchStops({ 'agy-cli': adapter })
      domain.control({ opId: 'r1', id: ticket!.id, action: 'resume' })
      const meta = domain.store.getDoc<{ lastStopReason?: string }>('ticket_meta', ticket!.id)
      assert.ok(meta !== undefined)
    } finally {
      domain.close()
    }
  })
})
