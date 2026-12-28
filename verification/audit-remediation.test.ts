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
import { buildLocalDeliveryRecord, deriveCompletedDeliveryStage } from '../src/delivery-truth.ts'
import { Domain } from '../src/domain.ts'
import { deployRelease, rollbackRelease } from '../src/deploy.ts'
import { OutboxRelay } from '../src/outbox-relay.ts'
import { resolvePaths } from '../src/paths.ts'
import { formatReceiptBody } from '../src/receipt-format.ts'
import { generateLedgerReport } from '../src/report.ts'
import { classifyFailureReason, computeNonCachedTokens, isLostReadOnlyResult, parseDecisionDenied } from '../src/report-metrics.ts'
import { Watchdog, buildErrorFingerprint } from '../src/watchdog.ts'
import { detectWatchdogAnomaly } from '../src/watchdog-anomaly.ts'
import { isScopedReadOnlyWorkspaceCommandAllowed } from '../src/workspace-guard.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'
import { withFeatures } from './test-features.ts'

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
      settings: withFeatures(['modelProofGate']),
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
      settings: withFeatures(['modelProofGate']),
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
      settings: withFeatures(['watchdogAutoStop', 'watchdogSemantic']),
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
        drainOutbox: async () => 0,
        caller: {
          callTool: async name => {
            if (name === 'sa_submit') return { tickets: [{ id: 'T-1' }] }
            if (name === 'sa_status') return { tickets: [{ id: 'T-1', status: 'completed' }] }
            return {}
          },
        },
      })
      assert.equal(canary.ok, false)
      assert.equal(canary.checks.find(c => c.id === 'readonly')?.ok, false, '缺库缺句柄时 readonly 金丝雀必须 Fail-Closed')
      assert.equal(canary.checks.find(c => c.id === 'isolated_write')?.ok, false, '缺库缺句柄时 isolated_write 金丝雀必须 Fail-Closed')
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
    const adapter = {
      ...makeFakeAdapter('agy-cli', {
        onDeliver: async (_handle, batch) => {
          calls++
          return { attemptId: batch[0]!.attemptId, accepted: false, unavailable: false, reason: 'busy' }
        },
      }),
      async probeQuiescenceOnce(): Promise<QuiescenceState> {
        return { quiescent: false, unknown: false, reason: 'still busy' }
      },
    }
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

      const handle = domain.store.getWorkerHandle(domain.get(ticket!.id)!.assignmentId!)!
      domain.tripBudgetBreaker(ticket!.id, handle.assignmentId, handle.generation, { kind: 'tokens', actual: 2000, limit: 1000 })
      await domain.dispatchStops({ 'agy-cli': adapter })
      domain.control({ opId: 'r1', id: ticket!.id, action: 'resume' })
      const meta = domain.store.getDoc<{ lastStopReason?: string }>('ticket_meta', ticket!.id)
      assert.match(meta?.lastStopReason ?? '', /预算熔断/)
    } finally {
      domain.close()
    }
  })
})

test('audit-remediation 7: SQLite 写回契约、归档会话复活与真库审批/直写/Surface 报表口径', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    const adapter = makeFakeAdapter('agy-cli')
    try {
      const [tWrite] = domain.submit({
        opId: 'sql-contract-write',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'win-sql' },
        message: '直写主目录与审批',
        tasks: [{ title: '直写测试', instructions: 'edit', mode: 'write', role: 'worker', isolateWorktree: false }],
      })
      const idxBefore = domain.store.getTicketIndex(tWrite!.id)!
      domain.store.updateTicketIndex({ ...idxBefore, poolKey: 'codex-cli', repoCommonDir: '/custom/common', isolateWorktree: true })
      const idxAfter = domain.store.getTicketIndex(tWrite!.id)!
      assert.equal(idxAfter.poolKey, 'codex-cli')
      assert.equal(idxAfter.repoCommonDir, '/custom/common')
      assert.equal(idxAfter.isolateWorktree, true)
      domain.store.updateTicketIndex({ ...idxAfter, poolKey: 'agy-cli', repoCommonDir: idxBefore.repoCommonDir, isolateWorktree: false })

      const oldIso = '2026-12-01T00:00:00.000Z'
      domain.store.upsertRouterSession({ surface: 'agy-cli', clientSessionId: 'stale-win', workspaceDir: repo, status: 'idle', transcriptPath: null, title: '旧窗', baselineUsage: null, tokenUsage: null, createdAt: oldIso, updatedAt: oldIso })
      domain.store.archiveStaleRouterSessions(1)
      assert.equal(domain.store.listRouterSessions().some(s => s.clientSessionId === 'stale-win'), false)
      domain.store.upsertRouterSession({ surface: 'agy-cli', clientSessionId: 'stale-win', workspaceDir: repo, status: 'active', transcriptPath: null, title: '旧窗复活', baselineUsage: null, tokenUsage: null, createdAt: oldIso, updatedAt: '2026-12-25T00:00:00.000Z' })
      assert.equal(domain.store.listRouterSessions().some(s => s.clientSessionId === 'stale-win'), true)

      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const handle = domain.store.getWorkerHandle(domain.get(tWrite!.id)!.assignmentId!)!
      const attDenied = domain.raiseAttention({ id: tWrite!.id, assignmentId: handle.assignmentId, generation: handle.generation, kind: 'approval', prompt: '允许吗？', options: ['允许', '拒绝'] })
      domain.resolveAttention({ opId: 'deny-sql', attentionId: attDenied.id, allow: false })
      const attQ = domain.raiseAttention({ id: tWrite!.id, assignmentId: handle.assignmentId, generation: handle.generation, kind: 'question', prompt: '多义问题？', options: ['忽略'] })
      domain.resolveAttention({ opId: 'q-ignore-sql', attentionId: attQ.id, allow: false, reply: '忽略' })
      const attW = domain.raiseAttention({ id: tWrite!.id, assignmentId: handle.assignmentId, generation: handle.generation, kind: 'approval', prompt: '自动撤回？', options: ['允许', '拒绝'] })
      domain.store.saveAttention({ ...attW, status: 'withdrawn', response: { allow: false, reply: 'withdrawn' }, resolvedAt: new Date().toISOString() })
      domain.store.enqueueOutbox({ id: 'ob-agy-stale', channel: { source: 'local:agy-cli', thread: 'win-sql', address: { surface: 'agy-cli', clientSessionId: 'win-sql', workspace: repo } }, kind: 'notice', text: 'agy pending' }, false)

      const repAll = generateLedgerReport({ dbPath: paths.dbPath, since: 'all' })
      assert.equal(repAll.mainDirWrites, 1, 'isolateWorktree=false 主目录直写必须计入 mainDirWrites')
      assert.equal(repAll.approvals.approvalCount, 2)
      assert.equal(repAll.approvals.deniedOrExpiredCount, 1, '仅 resolved+allow:false 的 approval 计入拒绝，排除 question 与 withdrawn')
      assert.ok(repAll.outbox.globalStalePendingCount >= 1)
      const repCodex = generateLedgerReport({ dbPath: paths.dbPath, since: 'all', surface: 'codex-cli' })
      assert.equal(repCodex.outbox.globalStalePendingCount, 0, '指定 surface 过滤时不应串入其他端滞留')
    } finally {
      domain.close()
    }
  })
})

test('audit-remediation 8: 交付真值防反算、verifyMissedResult 预检、回滚验活与默认模型金丝雀兼容', async () => {
  const zeroRec = buildLocalDeliveryRecord({ fastForwardedLocal: false, branchName: 'feat/zero', baseCommit: 'aaa', wtCommit: 'aaa', at: '2026-12-27T00:00:00.000Z' })
  assert.equal(zeroRec.merged, false)
  assert.equal(zeroRec.noNewCommit, true)
  assert.equal(deriveCompletedDeliveryStage({ accessMode: 'write', gitDeliveryMode: 'local_only', isolateWorktree: true, latestReportId: 'r1', reportAccepted: true, hasWorktree: true, worktreeBaseCommit: 'aaa', localDelivery: zeroRec }), 'delivery_unconfirmed')
  assert.equal(deriveCompletedDeliveryStage({ accessMode: 'write', gitDeliveryMode: 'local_only', isolateWorktree: true, latestReportId: 'r1', reportAccepted: true, reportSummary: '独立工作树未产生新提交', hasWorktree: false }), 'delivery_unconfirmed')
  assert.equal(deriveCompletedDeliveryStage({ accessMode: 'write', gitDeliveryMode: 'local_only', isolateWorktree: true, latestReportId: null, reportAccepted: true, reportSummary: 'empty', hasWorktree: false }), 'delivery_unconfirmed')
  assert.equal(deriveCompletedDeliveryStage({ accessMode: 'write', gitDeliveryMode: 'local_only', isolateWorktree: true, latestReportId: 'r1', reportAccepted: true, reportSummary: '已完成\n\n> 已快进合入主工作区分支 main (9aaa36f9e1e2)', hasWorktree: false, workspaceInspection: { commit: '9aaa36f9e1e257687ce0698188c3f986619e6f0e', baseCommit: '20a705d138e00952d5bf400cd07306aa0ec6a0ef' } }), 'delivered')
  assert.equal(deriveCompletedDeliveryStage({ accessMode: 'write', gitDeliveryMode: 'local_only', isolateWorktree: false, latestReportId: 'r1', reportAccepted: true, hasWorktree: false }), 'delivered')
  assert.equal(deriveCompletedDeliveryStage({ accessMode: 'write', gitDeliveryMode: 'push_pr', isolateWorktree: true, latestReportId: 'r1', reportAccepted: true, hasWorktree: true, forgeResult: null }), 'delivery_unconfirmed')
  assert.equal(deriveCompletedDeliveryStage({ accessMode: 'write', gitDeliveryMode: 'auto_merge_authorized', isolateWorktree: true, latestReportId: 'r1', reportAccepted: true, hasWorktree: true, forgeResult: { pushed: true, prCreated: true, prNumber: 7, merged: false } }), 'committed_unmerged')

  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS, workspaces: new WorkspaceManager({ paths }) })
    const adapter = makeFakeAdapter('agy-cli')
    try {
      const [tMissed] = domain.submit({
        opId: 'missed-zero-commit',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'm1' },
        message: '漏报零提交测试',
        tasks: [{ title: '隔离写漏报', instructions: 'edit', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const mHandle = domain.store.getWorkerHandle(domain.get(tMissed!.id)!.assignmentId!)!
      await assert.rejects(
        () => domain.verifyMissedResult(tMissed!.id, {
          assignmentId: mHandle.assignmentId,
          generation: mHandle.generation,
          requirementsVersion: 1,
          summary: '声称已完成但没提交',
          accepted: true,
          evidence: [],
        }, { 'agy-cli': adapter }),
        /尚无新提交/,
        'verifyMissedResult 必须拦截零提交隔离写单',
      )
    } finally {
      domain.close()
    }

    const releasesRoot = join(root, 'releases')
    const prevDir = join(releasesRoot, 'prev-sha')
    mkdirSync(prevDir, { recursive: true })
    writeFileSync(join(prevDir, '.release-meta.json'), JSON.stringify({ gitSha: 'prev111' }))
    const badMetaDir = join(releasesRoot, 'bad-cur')
    mkdirSync(badMetaDir, { recursive: true })
    writeFileSync(join(badMetaDir, '.release-meta.json'), JSON.stringify({ gitSha: 'bad222' }))
    const prevNoMetaDir = join(releasesRoot, 'prev-nometa')
    mkdirSync(prevNoMetaDir, { recursive: true })
    const { symlinkSync } = await import('node:fs')
    const { createServer } = await import('node:http')
    let servedSha = 'bad222'
    const srv = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, buildInfo: { gitSha: servedSha } }))
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const addr = srv.address() as { port: number }
    try {
      symlinkSync(badMetaDir, join(releasesRoot, 'current'))
      symlinkSync(prevNoMetaDir, join(releasesRoot, 'previous'))
      const rb = await rollbackRelease({
        releasesRoot,
        paths: resolvePaths({ homeDir: join(root, 'rb-home') }),
        plistDir: join(root, 'plist'),
        loadLaunchd: false,
        healthPort: addr.port,
        healthTimeoutMs: 400,
      })
      assert.equal(rb.ok, false)
      assert.match(rb.error ?? '', /故障版本/)

      servedSha = execFileSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
      const rbDeploy = await deployRelease({
        sourceRepoDir: repo,
        releasesRoot,
        paths: resolvePaths({ homeDir: join(root, 'dep-home') }),
        plistDir: join(root, 'plist2'),
        loadLaunchd: false,
        skipChecks: true,
        skipInstall: true,
        healthPort: addr.port,
        healthTimeoutMs: 300,
        canaryFn: async () => ({ ok: false, error: 'boom' }),
      })
      assert.equal(rbDeploy.ok, false)
      assert.equal(rbDeploy.rolledBack, false)
      assert.match(rbDeploy.error ?? '', /回滚健康检查失败/)
    } finally {
      await new Promise<void>(r => srv.close(() => r()))
    }
  })
})
