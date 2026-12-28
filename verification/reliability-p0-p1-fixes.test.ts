import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { withFeatures } from './test-features.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings, type HostWorkerAdapter } from '../src/contracts.ts'
import { runCanarySuite } from '../src/canary.ts'
import { deployRelease } from '../src/deploy.ts'
import { Domain } from '../src/domain.ts'
import { isAgyVersionSupported, probeAgyHostCompatibility } from '../src/host-version.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { ensurePaths, readReleaseMeta, resolvePaths, resolveRepoGitSha, resolveSuperAgentHome } from '../src/paths.ts'
import { formatReportText, generateLedgerReport, parseDurationMs } from '../src/report.ts'
import { Watchdog } from '../src/watchdog.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-rel-fix-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function initGitRepo(repoDir: string, content = 'v1\n'): { readonly dir: string; readonly sha: string } {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe', encoding: 'utf8' })
  git('init', '-b', 'main')
  writeFileSync(join(repoDir, 'README.md'), content, 'utf8')
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }), 'utf8')
  git('add', 'README.md', 'package.json')
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', 'init')
  return { dir: realpathSync(repoDir), sha: git('rev-parse', '--short', 'HEAD').trim() }
}

function commitFile(repoDir: string, fileName: string, content: string, message: string): string {
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe', encoding: 'utf8' })
  writeFileSync(join(repoDir, fileName), content, 'utf8')
  git('add', fileName)
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', message)
  return git('rev-parse', '--short', 'HEAD').trim()
}

function makeBudgetSettings(overrides?: { defaultBudgetTokens?: number; defaultMaxDurationMs?: number; defaultMaxSteps?: number }): HostRoutingSettings {
  return {
    ...withFeatures(['hardBudget', 'canaryGate', 'ledgerReport']),
    guardrails: {
      ...DEFAULT_HOST_ROUTING_SETTINGS.guardrails,
      ...overrides,
    },
  }
}

test('P0-1: deployRelease 独立发布目录、开发目录变更隔离与坏版本/金丝雀失败自动回滚', async () => {
  await withTempDir(async dir => {
    const src = initGitRepo(join(dir, 'src-repo'), 'release-1\n')
    const homeDir = join(dir, 'sa-home')
    const releasesRoot = join(dir, 'releases-root')
    const plistDir = join(dir, 'launch-agents')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)

    let activeServer: CoordinatorServer | null = null
    let activePort = 0
    const startServerFor = async (releaseDir: string, gitSha: string | null) => {
      if (activeServer) {
        await activeServer.stop()
        activeServer = null
      }
      activeServer = new CoordinatorServer({
        paths,
        port: 0,
        gitShaOverride: gitSha ?? undefined,
        watchdogIntervalMs: null,
        notificationsEnabled: false,
        adapters: { memory: new InMemoryExecutorAdapter() },
      })
      activePort = await activeServer.start()
      assert.ok(releaseDir.includes('/releases/'))
    }

    try {
      const r1 = await deployRelease({
        sourceRepoDir: src.dir,
        releasesRoot,
        paths,
        plistDir,
        skipChecks: true,
        skipInstall: true,
        healthTimeoutMs: 5_000,
        healthPort: () => activePort || null,
        restartFn: async ctx => { await startServerFor(ctx.releaseDir, ctx.gitSha) },
      })
      assert.equal(r1.ok, true)
      assert.equal(r1.gitSha, src.sha)
      assert.equal(r1.rolledBack, false)
      assert.equal(readReleaseMeta(r1.releaseDir)?.gitSha, src.sha)
      assert.equal(resolveRepoGitSha(r1.releaseDir), src.sha)
      const plistXml = readFileSync(join(plistDir, 'io.super-agent.coordinator.plist'), 'utf8')
      assert.ok(plistXml.includes(r1.releaseDir))
      assert.ok(plistXml.includes('SUPER_AGENT_RELEASE_DIR'))

      rmSync(join(src.dir, 'README.md'))
      assert.equal(readFileSync(join(r1.currentLink, 'README.md'), 'utf8'), 'release-1\n')
      const hz = await fetch(`http://127.0.0.1:${activePort}/healthz`).then(r => r.json()) as { ok: boolean; buildInfo: { gitSha: string } }
      assert.equal(hz.ok, true)
      assert.equal(hz.buildInfo.gitSha, src.sha)

      const sha2 = commitFile(src.dir, 'README.md', 'release-2-bad\n', 'bad release')
      const r2 = await deployRelease({
        sourceRepoDir: src.dir,
        releasesRoot,
        paths,
        plistDir,
        skipChecks: true,
        skipInstall: true,
        healthTimeoutMs: 600,
        healthPort: () => activePort || null,
        restartFn: async ctx => {
          if (ctx.isRollback) {
            await startServerFor(ctx.releaseDir, ctx.gitSha)
          } else {
            await startServerFor(ctx.releaseDir, 'wrong-sha')
          }
        },
      })
      assert.equal(r2.ok, false)
      assert.equal(r2.gitSha, sha2)
      assert.equal(r2.rolledBack, true)
      assert.equal(r2.activeReleaseDir, r1.releaseDir)
      assert.equal(realpathSync(readlinkSync(join(releasesRoot, 'current'))), realpathSync(r1.releaseDir))

      const sha3 = commitFile(src.dir, 'README.md', 'release-3-canary-fail\n', 'canary fail release')
      const r3 = await deployRelease({
        sourceRepoDir: src.dir,
        releasesRoot,
        paths,
        plistDir,
        skipChecks: true,
        skipInstall: true,
        healthTimeoutMs: 5_000,
        healthPort: () => activePort || null,
        restartFn: async ctx => { await startServerFor(ctx.releaseDir, ctx.gitSha) },
        canaryFn: async () => ({ ok: false, error: 'simulated canary failure' }),
      })
      assert.equal(r3.ok, false)
      assert.equal(r3.gitSha, sha3)
      assert.equal(r3.rolledBack, true)
      assert.equal(r3.activeReleaseDir, r1.releaseDir)
    } finally {
      const srvToStop = activeServer as CoordinatorServer | null
      if (srvToStop) await srvToStop.stop()
    }
  })
})

test('P0-2: Git 写单强制隔离、自身仓库拒绝直写与只读主目录脏检', async () => {
  await withTempDir(async dir => {
    const targetRepo = initGitRepo(join(dir, 'target-repo'))
    const selfRepo = initGitRepo(join(dir, 'self-repo'))
    const paths = resolvePaths({ homeDir: join(dir, 'sa-home') })
    ensurePaths(paths)
    const workspaces = new WorkspaceManager({ paths })
    const adapter = new InMemoryExecutorAdapter()
    const domain = new Domain({
      dbPath: paths.dbPath,
      workspaces,
      selfRepoDirs: [selfRepo.dir],
    })
    try {
      assert.throws(
        () => domain.submit({
          opId: 'self-deny',
          workspace: selfRepo.dir,
          message: 'attempt self direct write',
          channel: { surface: 'agy-app', clientSessionId: 'win-1' },
          tasks: [{ title: 'bad', instructions: 'edit self', mode: 'write', role: 'worker', isolateWorktree: false }],
        }),
        /禁止对 Super Agent 自身仓库设置 isolateWorktree: false/,
      )

      const [wtTicket] = domain.submit({
        opId: 'force-iso',
        workspace: targetRepo.dir,
        message: 'write with explicit false on git repo',
        channel: { surface: 'agy-app', clientSessionId: 'win-1' },
        tasks: [{ title: 'forced iso', instructions: 'edit readme', mode: 'write', role: 'worker', isolateWorktree: false }],
      })
      await domain.dispatchLaunches({ memory: adapter })
      const wtHandle = domain.store.getWorkerHandle(domain.get(wtTicket!.id)!.assignmentId!)
      assert.ok(wtHandle)
      assert.ok(wtHandle.workspaceDir.includes('/worktrees/'))
      assert.notEqual(wtHandle.workspaceDir, targetRepo.dir)

      adapter.markExited(wtHandle.assignmentId)
      const wtDone = await domain.verifyAndComplete(wtTicket!.id, {
        assignmentId: wtHandle.assignmentId,
        generation: wtHandle.generation,
        requirementsVersion: 1,
        summary: 'done in worktree',
        accepted: true,
      }, { memory: adapter })
      assert.equal(wtDone.status, 'completed')

      writeFileSync(join(targetRepo.dir, 'pre-existing.txt'), 'already dirty\n', 'utf8')
      const [cleanRead] = domain.submit({
        opId: 'read-pre-dirty',
        workspace: targetRepo.dir,
        message: 'read with preexisting dirty file',
        channel: { surface: 'agy-app', clientSessionId: 'win-1' },
        tasks: [{ title: 'ro clean', instructions: 'read only', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches({ memory: adapter })
      const cleanReadHandle = domain.store.getWorkerHandle(domain.get(cleanRead!.id)!.assignmentId!)!
      adapter.markExited(cleanReadHandle.assignmentId)
      const cleanReadDone = await domain.verifyAndComplete(cleanRead!.id, {
        assignmentId: cleanReadHandle.assignmentId,
        generation: cleanReadHandle.generation,
        requirementsVersion: 1,
        summary: 'ok',
        accepted: true,
      }, { memory: adapter })
      assert.equal(cleanReadDone.status, 'completed')

      const [dirtyRead] = domain.submit({
        opId: 'read-new-dirty',
        workspace: targetRepo.dir,
        message: 'read that mutates main repo',
        channel: { surface: 'agy-app', clientSessionId: 'win-1' },
        tasks: [{ title: 'ro dirty', instructions: 'read only', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches({ memory: adapter })
      const dirtyReadHandle = domain.store.getWorkerHandle(domain.get(dirtyRead!.id)!.assignmentId!)!
      writeFileSync(join(targetRepo.dir, 'unexpected.txt'), 'oops\n', 'utf8')
      adapter.markExited(dirtyReadHandle.assignmentId)
      const dirtyReadResult = await domain.verifyAndComplete(dirtyRead!.id, {
        assignmentId: dirtyReadHandle.assignmentId,
        generation: dirtyReadHandle.generation,
        requirementsVersion: 1,
        summary: 'claimed ok',
        accepted: true,
      }, { memory: adapter })
      assert.equal(dirtyReadResult.status, 'needs_reconcile')
      assert.match(dirtyReadResult.waitReason ?? '', /只读工单期间检测到主目录变更/)
    } finally {
      domain.close()
    }
  })
})

test('P0-3: 只读单模型未证实保留完整结论并标注，写单同条件必须阻断失败', async () => {
  await withTempDir(async dir => {
    const repo = initGitRepo(join(dir, 'repo'))
    const paths = resolvePaths({ homeDir: join(dir, 'sa-home') })
    ensurePaths(paths)
    const workspaces = new WorkspaceManager({ paths })
    const makeUnconfirmedAdapter = (): HostWorkerAdapter => ({
      adapter: 'agy-cli',
      async startAssignment(ctx) {
        return {
          adapter: 'agy-cli',
          assignmentId: ctx.assignmentId,
          generation: ctx.generation,
          hostSessionId: `sess-${ctx.ticketId}`,
          hostTurnId: `turn-${ctx.ticketId}`,
          pgid: 1,
          requestedModel: 'gemini-helium-low',
          confirmedModel: 'gemini-flash-worker-agy',
          modelConfirmed: false,
          modelUnconfirmed: true,
          modelEvidenceSource: 'acp_config_options',
        }
      },
      async deliverInput(_h, b) { return { attemptId: b[0]?.attemptId ?? 'a', accepted: true, hostTurnId: 't' } },
      async requestStop() {},
      async confirmQuiescence() { return { quiescent: true, unknown: false, reason: 'done' } },
      verifyRuntimeModelEvidence: () => ({
        ok: false,
        mismatch: false,
        unconfirmed: true,
        hasRuntimeRecords: true,
        confirmedModel: 'gemini-flash-worker-agy',
        evidenceSource: 'agy_transcript',
        evidenceAt: new Date().toISOString(),
        runtimeVerified: false,
        reason: 'model_unconfirmed: only alias recorded',
      }),
    })

    const domain = new Domain({ dbPath: paths.dbPath, settings: withFeatures(['modelProofGate']), workspaces })
    const adapter = makeUnconfirmedAdapter()
    try {
      const [roTicket] = domain.submit({
        opId: 'ro-unconf',
        workspace: repo.dir,
        message: 'readonly analysis',
        channel: { surface: 'agy-app', clientSessionId: 'win-ro' },
        tasks: [{ title: 'ro', instructions: 'analyze', mode: 'live_read', role: 'worker', model: 'gemini-helium-low', modelLocked: true }],
      })
      const [wrTicket] = domain.submit({
        opId: 'wr-unconf',
        workspace: repo.dir,
        message: 'write change',
        channel: { surface: 'agy-app', clientSessionId: 'win-wr' },
        tasks: [{ title: 'wr', instructions: 'edit', mode: 'write', role: 'worker', model: 'gemini-helium-low', modelLocked: true }],
      })
      await domain.dispatchLaunches({ 'agy-cli': adapter })
      const roLaunched = domain.get(roTicket!.id)!
      const roRes = await domain.verifyAndComplete(roTicket!.id, {
        assignmentId: roLaunched.assignmentId!,
        generation: roLaunched.generation,
        requirementsVersion: 1,
        summary: '完整只读分析结论XYZ',
        accepted: true,
      }, { 'agy-cli': adapter })
      assert.equal(roRes.status, 'completed')
      assert.equal(roRes.modelProof, 'unconfirmed')
      assert.equal(roRes.modelUnconfirmed, true)
      const roOutbox = domain.store.listOutbox().filter(o => o.ticketId === roTicket!.id || o.ticketId === roTicket!.coreId)
      assert.ok(roOutbox.some(o => o.text.includes('[模型未证实]') && o.text.includes('完整只读分析结论XYZ')))

      const wrLaunched = domain.get(wrTicket!.id)!
      const wrRes = await domain.verifyAndComplete(wrTicket!.id, {
        assignmentId: wrLaunched.assignmentId!,
        generation: wrLaunched.generation,
        requirementsVersion: 1,
        summary: 'write done without proof',
        accepted: true,
      }, { 'agy-cli': adapter })
      assert.ok(wrRes.status === 'failed' || wrRes.status === 'needs_reconcile')
      assert.equal(wrRes.modelProof, 'unconfirmed')
      assert.match(wrRes.waitReason ?? '', /model_unconfirmed/)
    } finally {
      domain.close()
    }
  })
})

test('P0-4: 运行中硬预算熔断覆盖 Token、步数与时长，Watchdog 自动停稳为 paused', async () => {
  await withTempDir(async dir => {
    const repo = initGitRepo(join(dir, 'repo'))
    let nowMs = Date.parse('2026-12-23T00:00:00.000Z')
    const clock = () => new Date(nowMs).toISOString()
    const domain = new Domain({
      dbPath: join(dir, 'state.sqlite'),
      settings: makeBudgetSettings({ defaultBudgetTokens: 1_000, defaultMaxDurationMs: 10_000, defaultMaxSteps: 2 }),
      clock,
      clockMs: () => nowMs,
    })
    const adapter = new InMemoryExecutorAdapter()
    const watchdog = new Watchdog({ domain, adapters: { memory: adapter }, clock, clockMs: () => nowMs })
    try {
      const [tTok] = domain.submit({
        opId: 'b-tok',
        workspace: repo.dir,
        message: 'token budget',
        channel: { surface: 'agy-app', clientSessionId: 'win-b1' },
        tasks: [{ title: 'tok', instructions: 'work', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches({ memory: adapter })
      const tokRun = domain.get(tTok!.id)!
      const okUpdate = domain.recordTokenUsage(tokRun.assignmentId!, tokRun.generation, { inputTokens: 200, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0, totalTokens: 300, source: 'agy-cli', updatedAt: clock() })
      assert.equal(okUpdate?.status, 'running')
      const trippedTok = domain.recordTokenUsage(tokRun.assignmentId!, tokRun.generation, { inputTokens: 800, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 400, reasoningOutputTokens: 0, totalTokens: 1_200, source: 'agy-cli', updatedAt: clock() })
      assert.equal(trippedTok?.status, 'pause_requested')
      await domain.dispatchStops({ memory: adapter })
      assert.equal(domain.get(tTok!.id)?.status, 'paused')
      assert.ok(domain.store.listOutbox().some(o => o.ticketId === tTok!.id && o.text.includes('[预算熔断自动暂停]')))

      const [tStep] = domain.submit({
        opId: 'b-step',
        workspace: repo.dir,
        message: 'step budget',
        channel: { surface: 'agy-app', clientSessionId: 'win-b2' },
        tasks: [{ title: 'step', instructions: 'work', mode: 'live_read', role: 'worker', budgetTokens: 100_000, maxSteps: 2 }],
      })
      await domain.dispatchLaunches({ memory: adapter })
      const stepRun = domain.get(tStep!.id)!
      domain.progress(tStep!.id, { assignmentId: stepRun.assignmentId!, generation: stepRun.generation, checkpoint: 's1' })
      domain.progress(tStep!.id, { assignmentId: stepRun.assignmentId!, generation: stepRun.generation, checkpoint: 's2' })
      const trippedStep = domain.progress(tStep!.id, { assignmentId: stepRun.assignmentId!, generation: stepRun.generation, checkpoint: 's3' })
      assert.equal(trippedStep.status, 'pause_requested')
      await domain.dispatchStops({ memory: adapter })
      assert.equal(domain.get(tStep!.id)?.status, 'paused')

      const [tDur] = domain.submit({
        opId: 'b-dur',
        workspace: repo.dir,
        message: 'duration budget',
        channel: { surface: 'agy-app', clientSessionId: 'win-b3' },
        tasks: [{ title: 'dur', instructions: 'work', mode: 'live_read', role: 'worker', budgetTokens: 100_000, maxDurationMs: 5_000 }],
      })
      await domain.dispatchLaunches({ memory: adapter })
      nowMs += 6_000
      await watchdog.inspectOnce()
      assert.equal(domain.get(tDur!.id)?.status, 'paused')
    } finally {
      domain.close()
    }
  })
})

test('P1-1 + P1-3: 只读指标报告、Outbox 过期、Router 会话归档与测试泄漏硬拦截', async () => {
  await withTempDir(async dir => {
    const dbPath = join(dir, 'state.sqlite')
    const baseMs = Date.parse('2026-12-23T12:00:00.000Z')
    const oldIso = new Date(baseMs - 10 * 86_400_000).toISOString()
    const recentIso = new Date(baseMs - 60_000).toISOString()
    const domain = new Domain({ dbPath, clock: () => oldIso, clockMs: () => Date.parse(oldIso) })
    try {
      domain.store.enqueueOutbox({
        id: 'old-pending',
        channel: { source: 'local:agy-app', thread: 'w1', address: { workspace: '/repo' } },
        kind: 'notice',
        text: 'stale',
      }, false)
      domain.store.upsertRouterSession({
        surface: 'agy-app',
        clientSessionId: 'polluted',
        workspaceDir: '/tmp/sa-polluted-test',
        status: 'active',
        transcriptPath: null,
        title: 'old',
        baselineUsage: null,
        tokenUsage: null,
        createdAt: oldIso,
        updatedAt: oldIso,
      })
    } finally {
      domain.close()
    }

    const domain2 = new Domain({ dbPath, clock: () => new Date(baseMs).toISOString(), clockMs: () => baseMs })
    try {
      domain2.store.enqueueOutbox({
        id: 'fresh-pending',
        channel: { source: 'local:agy-app', thread: 'w2', address: { workspace: '/repo' } },
        kind: 'notice',
        text: 'fresh',
      }, false)
      domain2.store.upsertRouterSession({
        surface: 'agy-app',
        clientSessionId: 'active-win',
        workspaceDir: '/Users/pjh/code/demo',
        status: 'active',
        transcriptPath: null,
        title: 'fresh',
        baselineUsage: null,
        tokenUsage: null,
        createdAt: recentIso,
        updatedAt: recentIso,
      })
      const expired = domain2.store.expireStaleOutbox(7 * 86_400_000)
      assert.equal(expired, 1)
      assert.equal(domain2.store.getOutboxById('old-pending')?.status, 'expired')
      assert.equal(domain2.store.getOutboxById('fresh-pending')?.status, 'pending')

      const archived = domain2.store.archiveStaleRouterSessions(7 * 86_400_000)
      assert.equal(archived, 1)
      assert.equal(domain2.store.listRouterSessions().length, 1)
      assert.equal(domain2.store.listRouterSessions({ includeArchived: true }).length, 2)
    } finally {
      domain2.close()
    }

    assert.equal(parseDurationMs('24h'), 86_400_000)
    assert.equal(parseDurationMs('all'), null)
    const report = generateLedgerReport({ dbPath, since: '24h', now: () => new Date(baseMs).toISOString() })
    assert.equal(report.outbox.pendingCount, 1)
    assert.equal(report.outbox.expiredCount, 1)
    assert.equal(report.hygiene.testSessionPollutionCount, 0)
    assert.equal(report.readinessGate.status, 'insufficient_data')
    assert.ok(formatReportText(report).includes('Super Agent 账本报告'))

    const prevIso = process.env.SA_ISOLATED_TEST
    const prevHome = process.env.SUPER_AGENT_HOME
    try {
      process.env.SA_ISOLATED_TEST = '1'
      delete process.env.SUPER_AGENT_HOME
      assert.throws(() => resolveSuperAgentHome(), /隔离测试禁止访问正式 SUPER_AGENT_HOME/)
      assert.throws(
        () => resolveSuperAgentHome(join(homedir(), '.local', 'state', 'super-agent')),
        /隔离测试禁止访问正式 SUPER_AGENT_HOME/,
      )
    } finally {
      if (prevIso === undefined) delete process.env.SA_ISOLATED_TEST
      else process.env.SA_ISOLATED_TEST = prevIso
      if (prevHome === undefined) delete process.env.SUPER_AGENT_HOME
      else process.env.SUPER_AGENT_HOME = prevHome
    }
  })
})

test('P1-2: runCanarySuite 对隔离 Coordinator 完成只读、隔离写与暂停后取消三单验收', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'canary-home')
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const server = new CoordinatorServer({
      paths,
      port: 0,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      adapters: { memory: adapter },
    })
    await server.start()
    try {
      const done = new Set<string>()
      const pump = setInterval(() => {
        void (async () => {
          await server.runDispatchTick()
          for (const t of server.domain.list({ all: true })) {
            const dk = `${t.id}:${t.generation}`
            if (t.status === 'running' && t.assignmentId && !done.has(dk) && !t.title.includes('control')) {
              done.add(dk)
              const handle = server.domain.store.getWorkerHandle(t.assignmentId)
              if (handle && t.mode === 'write' && existsSync(handle.workspaceDir)) {
                writeFileSync(join(handle.workspaceDir, 'CANARY_WRITE.txt'), 'canary-write-ok\n', 'utf8')
                execFileSync('git', ['-C', handle.workspaceDir, 'add', 'CANARY_WRITE.txt'], { stdio: 'pipe' })
                execFileSync('git', ['-C', handle.workspaceDir, '-c', 'user.email=t@local', '-c', 'user.name=T', 'commit', '-m', 'canary'], { stdio: 'pipe' })
              }
              adapter.markExited(t.assignmentId)
              await server.domain.verifyAndComplete(t.id, {
                assignmentId: t.assignmentId,
                generation: t.generation,
                requirementsVersion: 1,
                summary: 'canary-ok',
                accepted: true,
              }, { memory: adapter })
            }
          }
        })()
      }, 30)
      try {
        const res = await runCanarySuite({
          homeDir,
          surface: 'agy-cli',
          sandboxRoot: dir,
          timeoutMs: 10_000,
          pollIntervalMs: 30,
          caller: {
            async callTool(toolName, args, surface, sessionId, workspace) {
              if (toolName === 'sa_submit') {
                const tasks = (args.tasks as Array<{ title: string; instructions: string; mode: 'live_read' | 'write'; role: 'worker' }>)
                const submitted = server.domain.submit({
                  opId: `c-${Date.now()}-${Math.random()}`,
                  workspace,
                  message: String(args.message ?? ''),
                  channel: { surface, clientSessionId: sessionId },
                  tasks,
                })
                return { ticketIds: submitted.map(t => t.id), tickets: submitted }
              }
              if (toolName === 'sa_status') {
                return { tickets: server.domain.list({ workspace, surface, includeArchived: true }) }
              }
              if (toolName === 'sa_control') {
                const action = String(args.action) as 'pause' | 'cancel' | 'resume'
                return server.domain.control({ opId: `${action}-${Date.now()}`, id: String(args.id), action }) as unknown as Record<string, unknown>
              }
              throw new Error(`unexpected tool: ${toolName}`)
            },
          },
        })
        assert.equal(res.ok, true, JSON.stringify(res.checks))
        assert.equal(res.checks.length, 3)
        assert.ok(res.checks.every(c => c.ok))
      } finally {
        clearInterval(pump)
      }
    } finally {
      await server.stop()
    }
  })
})

test('故障直通与 AGY 版本兼容门控：/router/turn 500 及不支持版本自动退回 passthrough', async () => {
  assert.equal(isAgyVersionSupported('1.5.29'), true)
  assert.equal(isAgyVersionSupported('1.6.3'), true)
  assert.equal(isAgyVersionSupported('1.5.28'), false)
  assert.equal(isAgyVersionSupported('1.7.0'), false)
  assert.equal(probeAgyHostCompatibility({ versionOverride: '1.6.3' }).degradationMode, 'normal')
  assert.equal(probeAgyHostCompatibility({ versionOverride: '1.8.0' }).degradationMode, 'passthrough')

  await withTempDir(async dir => {
    const homeDir = join(dir, 'hook-home')
    mkdirSync(homeDir, { recursive: true })
    writeFileSync(join(homeDir, 'auth.token'), 'test-token-1234567890\n', { mode: 0o600 })
    writeFileSync(join(homeDir, 'auto-route-policy.json'), JSON.stringify({
      version: 1,
      defaultMode: 'auto-route',
      surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
      updatedAt: new Date().toISOString(),
    }))

    const srv = createServer((req, res) => {
      if (req.url === '/router/turn') {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'boom' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const addr = srv.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const sockDir = join(dir, 'sock')
    mkdirSync(sockDir, { recursive: true })
    writeFileSync(join(sockDir, 'events.sock'), '')
    writeFileSync(join(homeDir, 'daemon.json'), JSON.stringify({
      pid: process.pid,
      port,
      socketDir: sockDir,
      startedAt: new Date().toISOString(),
      hostCompatibility: { agyVersion: '1.6.3', supported: true, degradationMode: 'normal', reason: 'ok' },
    }))

    try {
      const hookPath = join(REPO_ROOT, 'bin', 'auto-route-hook.mjs')
      const payload = JSON.stringify({
        conversationId: 'conv-fault',
        workspacePaths: [dir],
        lastUserInput: 'hello',
        invocationNum: 0,
        appDataDir: 'antigravity',
      })

      const runHookAsync = (args: string[], env: NodeJS.ProcessEnv) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
          const child = spawn(process.execPath, [hookPath, ...args], { env })
          let stdout = ''
          let stderr = ''
          const timer = setTimeout(() => { child.kill('SIGKILL'); rejectRun(new Error('hook timeout')) }, 5_000)
          child.stdout.on('data', chunk => { stdout += String(chunk) })
          child.stderr.on('data', chunk => { stderr += String(chunk) })
          child.on('error', err => { clearTimeout(timer); rejectRun(err) })
          child.on('exit', status => { clearTimeout(timer); resolveRun({ status, stdout, stderr }) })
          child.stdin.end(payload)
        })

      const faultRun = await runHookAsync(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], { ...process.env, SUPER_AGENT_HOME: homeDir })
      assert.equal(faultRun.status, 0)
      assert.equal(faultRun.stdout.trim(), '{}')
      assert.match(faultRun.stderr, /falling back to passthrough/)

      const versionRun = await runHookAsync(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], { ...process.env, SUPER_AGENT_HOME: homeDir, SA_AGY_VERSION_OVERRIDE: '1.8.0' })
      assert.equal(versionRun.status, 0)
      assert.equal(versionRun.stdout.trim(), '{}')
      assert.match(versionRun.stderr, /host compatibility fallback to passthrough/)

      const officialGuard = await runHookAsync(['--host', 'agy', '--event', 'PreInvocation'], { ...process.env, SA_ISOLATED_TEST: '1', SUPER_AGENT_HOME: join(homedir(), '.local', 'state', 'super-agent') })
      assert.equal(officialGuard.status, 0)
      assert.equal(existsSync(join(homeDir, 'daemon.json')), true)
    } finally {
      await new Promise<void>(r => srv.close(() => r()))
    }
  })
})

test('默认配置取消硬 Token/时长/步数熔断（复现高缓存 5.09M 真实任务）', async () => {
  await withTempDir(async dir => {
    const repo = initGitRepo(join(dir, 'repo'))
    let nowMs = Date.parse('2026-12-24T08:51:00.000Z')
    const clock = () => new Date(nowMs).toISOString()
    const domain = new Domain({
      dbPath: join(dir, 'state.sqlite'),
      settings: withFeatures(['hardBudget']),
      clock,
      clockMs: () => nowMs,
    })
    const adapter = new InMemoryExecutorAdapter()
    const watchdog = new Watchdog({ domain, adapters: { memory: adapter }, clock, clockMs: () => nowMs })
    try {
      const [ticket] = domain.submit({
        opId: 'default-no-breaker',
        workspace: repo.dir,
        message: '高缓存长任务',
        channel: { surface: 'agy-app', clientSessionId: 'win-default-1' },
        tasks: [{ title: '文档与架构图同步', instructions: 'work', mode: 'write', role: 'worker', isolateWorktree: false }],
      })
      await domain.dispatchLaunches({ memory: adapter })
      const run = domain.get(ticket!.id)!
      const updated = domain.recordTokenUsage(run.assignmentId!, run.generation, {
        totalTokens: 5_093_254,
        inputTokens: 5_023_899,
        cachedInputTokens: 4_783_648,
        cacheWriteInputTokens: 0,
        outputTokens: 69_355,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: clock(),
      })
      assert.equal(updated?.status, 'running')
      nowMs += 20 * 60 * 1000
      domain.progress(ticket!.id, { assignmentId: run.assignmentId!, generation: run.generation, checkpoint: 'midway' })
      nowMs += 20 * 60 * 1000
      await watchdog.inspectOnce()
      assert.equal(domain.get(ticket!.id)?.status, 'running')
      const notices = domain.store.listOutbox().filter(o => o.ticketId === ticket!.id)
      assert.equal(notices.some(o => o.text.includes('[预算熔断自动暂停]')), false)
      assert.equal(notices.some(o => o.text.includes('[预算提醒]')), false)
    } finally {
      domain.close()
    }
  })
})

test('显式预算按非缓存 Token 核算且人工恢复按新代次重计', async () => {
  await withTempDir(async dir => {
    const repo = initGitRepo(join(dir, 'repo'))
    let nowMs = Date.parse('2026-12-24T09:00:00.000Z')
    const clock = () => new Date(nowMs).toISOString()
    const domain = new Domain({
      dbPath: join(dir, 'state.sqlite'),
      settings: withFeatures(['hardBudget']),
      clock,
      clockMs: () => nowMs,
    })
    const adapter = new InMemoryExecutorAdapter()
    try {
      const [ticket] = domain.submit({
        opId: 'explicit-noncached-budget',
        workspace: repo.dir,
        message: '显式非缓存预算',
        channel: { surface: 'agy-app', clientSessionId: 'win-exp-1' },
        tasks: [{ title: '显式预算任务', instructions: 'work', mode: 'live_read', role: 'worker', budgetTokens: 500_000 }],
      })
      await domain.dispatchLaunches({ memory: adapter })
      const gen1 = domain.get(ticket!.id)!
      assert.equal(gen1.generation, 1)

      const highCache = domain.recordTokenUsage(gen1.assignmentId!, gen1.generation, {
        totalTokens: 5_093_254,
        inputTokens: 5_023_899,
        cachedInputTokens: 4_783_648,
        cacheWriteInputTokens: 0,
        outputTokens: 69_355,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: clock(),
      })
      assert.equal(highCache?.status, 'running')
      assert.equal(domain.store.listOutbox().filter(o => o.text.includes('[预算提醒]')).length, 0)
      assert.equal(domain.store.listOutbox().filter(o => o.text.includes('[预算熔断自动暂停]')).length, 0)

      nowMs += 1_000
      const warn80 = domain.recordTokenUsage(gen1.assignmentId!, gen1.generation, {
        totalTokens: 5_170_000,
        inputTokens: 5_100_000,
        cachedInputTokens: 4_750_000,
        cacheWriteInputTokens: 0,
        outputTokens: 70_000,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: clock(),
      })
      assert.equal(warn80?.status, 'running')
      assert.equal(domain.store.listOutbox().filter(o => o.text.includes('[预算提醒]')).length, 1)

      nowMs += 1_000
      const breach1 = domain.recordTokenUsage(gen1.assignmentId!, gen1.generation, {
        totalTokens: 5_270_000,
        inputTokens: 5_200_000,
        cachedInputTokens: 4_750_000,
        cacheWriteInputTokens: 0,
        outputTokens: 70_000,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: clock(),
      })
      assert.equal(breach1?.status, 'pause_requested')
      await domain.dispatchStops({ memory: adapter })
      assert.equal(domain.get(ticket!.id)?.status, 'paused')
      assert.equal(domain.store.listOutbox().filter(o => o.text.includes('[预算熔断自动暂停]')).length, 1)

      domain.control({ opId: 'resume-budget-1', id: ticket!.id, action: 'resume' })
      await domain.dispatchLaunches({ memory: adapter })
      const gen2 = domain.get(ticket!.id)!
      assert.equal(gen2.generation, 2)
      assert.equal(gen2.status, 'running')

      nowMs += 1_000
      const gen2Ok = domain.recordTokenUsage(gen2.assignmentId!, gen2.generation, {
        totalTokens: 1_000_000,
        inputTokens: 980_000,
        cachedInputTokens: 900_000,
        cacheWriteInputTokens: 0,
        outputTokens: 20_000,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: clock(),
      })
      assert.equal(gen2Ok?.status, 'running')

      nowMs += 1_000
      const gen2Breach = domain.recordTokenUsage(gen2.assignmentId!, gen2.generation, {
        totalTokens: 1_420_000,
        inputTokens: 1_400_000,
        cachedInputTokens: 900_000,
        cacheWriteInputTokens: 0,
        outputTokens: 20_000,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: clock(),
      })
      assert.equal(gen2Breach?.status, 'pause_requested')
    } finally {
      domain.close()
    }
  })
})
