#!/usr/bin/env node
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extractLatestReportDraftFromTranscript } from '../../../../src/adapters/agy-cli.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings } from '../../../../src/contracts.ts'
import { Domain } from '../../../../src/domain.ts'
import { CoordinatorServer } from '../../../../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../../../../verification/in-memory-adapter.ts'
import { evaluateAgyRuntimeEvidence, evaluateCompletionModelProof } from '../../../../src/model-proof.ts'
import { resolvePaths } from '../../../../src/paths.ts'
import { buildResidentRouterPrompt } from '../../../../src/resident-router.ts'
import { readAgyAppOrchestratorSettings } from '../../../../src/settings.ts'
import { classifyApprovalOptionIntent } from '../../../../src/workspace-guard.ts'

const repoRoot = resolve(import.meta.dirname, '../../../..')

function parseFlags(argv: readonly string[]) {
  let feature = 'all'
  let evidenceDir = resolve(repoRoot, '.gemini/tmp/verify-evidence')
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--feature' && argv[i + 1]) feature = argv[++i]!
    else if (argv[i] === '--evidence-dir' && argv[i + 1]) evidenceDir = resolve(argv[++i]!)
  }
  return { feature, evidenceDir }
}

async function withTempHome(run: (dir: string) => Promise<void>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-verify-skill-')))
  try {
    await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function verify01ModelConfigAndProof(): Promise<Record<string, unknown>> {
  let out: Record<string, unknown> = {}
  await withTempHome(async dir => {
    const appCfgPath = join(dir, 'config.json')
    writeFileSync(appCfgPath, JSON.stringify({
      userSettings: {
        orchestratorModel: 'MODEL_UNSPECIFIED',
        orchestratorExecutorModel: 'MODEL_UNSPECIFIED',
      },
    }))
    const snap = readAgyAppOrchestratorSettings({ configPath: appCfgPath, model: 'gemini-pro-orchestrator-neon' })
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    const settings: HostRoutingSettings = {
      ...DEFAULT_HOST_ROUTING_SETTINGS,
      pools: {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
        'agy-cli': {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
          roles: {
            ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
            worker: { model: 'gemini-pro-orchestrator-neon', orchestrator: { source: 'agy-app' } },
          },
        },
      },
    }
    const domain = new Domain({ dbPath: paths.dbPath, settings, agyAppConfigPath: appCfgPath })
    try {
      const [tLocked] = domain.submit({
        opId: 'vs-01-locked',
        workspace: dir,
        message: '锁定子模型空配置阻断',
        channel: { surface: 'agy-cli', clientSessionId: 'vs-01-win' },
        tasks: [{
          title: '锁定空配置任务',
          instructions: 'run',
          mode: 'live_read',
          role: 'worker',
          targetPool: 'agy-cli',
          model: 'gemini-pro-orchestrator-neon',
          modelLocked: true,
        }],
      })
      const handle = domain.beginLaunch(tLocked!.id)
      const after = domain.get(tLocked!.id)!

      const checkSub = (executor: string, locked: boolean) => {
        const cfg = {
          source: 'explicit' as const,
          planner: 'gemini-4-neon-high',
          executor,
          plannerSource: 'explicit' as const,
          executorSource: 'explicit' as const,
        }
        const runtimeCheck = evaluateAgyRuntimeEvidence({
          transcript: {
            transcriptPath: join(repoRoot, 'verification/fixtures/t36-real-transcript-full.jsonl'),
            plannerStepCount: 2,
            models: ['gemini-pro-orchestrator-neon', 'gemini-flash-worker-agy'],
            latestModel: 'gemini-flash-worker-agy',
            latestAt: '2026-12-22T09:15:44Z',
          },
          requestedModel: 'gemini-pro-orchestrator-neon',
          orchestratorConfig: cfg,
          modelsObj: { availableModels: [{ modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }] },
        })
        return evaluateCompletionModelProof({
          adapterName: 'agy-cli',
          modelMeta: {
            specifiedModel: 'gemini-pro-orchestrator-neon',
            modelLocked: locked,
            orchestratorConfig: cfg,
          },
          specifiedModel: 'gemini-pro-orchestrator-neon',
          specifiedReasoningEffort: null,
          modelLocked: locked,
          runtimeCheck,
        })
      }
      const lockedHigh = checkSub('gemini-helium-high', true)
      const lockedLow = checkSub('gemini-helium-low', true)
      const unlockedOuter = checkSub('gemini-helium-high', false)

      assert.equal(snap.planner, null)
      assert.equal(snap.executor, null)
      assert.ok(snap.warning && snap.warning.length > 0)
      assert.equal(handle, null)
      assert.equal(after.status, 'paused')
      assert.equal(lockedHigh.ok, false)
      assert.equal(lockedLow.ok, false)
      assert.equal(unlockedOuter.ok, true)

      out = {
        passed: true,
        agyAppUnspecifiedWarning: snap.warning,
        lockedUnspecifiedBlocked: handle === null && after.status === 'paused',
        lockedT36HeliumHighOk: lockedHigh.ok,
        lockedT36HeliumLowOk: lockedLow.ok,
        outerOnlyUnlockedOk: unlockedOuter.ok,
      }
    } finally {
      domain.close()
    }
  })
  return out
}

async function verify02ReportDraftAndRecovery(): Promise<Record<string, unknown>> {
  let out: Record<string, unknown> = {}
  await withTempHome(async dir => {
    const homeDir = join(dir, 'home')
    const brainDir = join(homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
    const fullSid = 't36-real-full'
    const compactSid = 't36-real-compact'
    const fullLogDir = join(brainDir, fullSid, '.system_generated', 'logs')
    const compactLogDir = join(brainDir, compactSid, '.system_generated', 'logs')
    mkdirSync(fullLogDir, { recursive: true })
    mkdirSync(compactLogDir, { recursive: true })
    const fixtureFull = join(repoRoot, 'verification/fixtures/t36-real-transcript-full.jsonl')
    const fixtureCompact = join(repoRoot, 'verification/fixtures/t36-real-transcript.jsonl')
    copyFileSync(fixtureFull, join(fullLogDir, 'transcript_full.jsonl'))
    copyFileSync(fixtureCompact, join(fullLogDir, 'transcript.jsonl'))
    copyFileSync(fixtureCompact, join(compactLogDir, 'transcript.jsonl'))

    const fullDraft = extractLatestReportDraftFromTranscript([brainDir], fullSid)
    const compactTruncatedDraft = extractLatestReportDraftFromTranscript([brainDir], compactSid)
    assert.ok(fullDraft && fullDraft.summary.length === 8099)
    assert.ok(fullDraft.deniedReason && fullDraft.deniedReason.includes('sa_worker_report'))
    assert.equal(compactTruncatedDraft, null)

    const paths = resolvePaths({ homeDir })
    const repoDir = join(dir, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const mem = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: mem },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'vs-02-async',
        workspace: repoDir,
        message: '真实异步失败留存草稿',
        channel: { surface: 'agy-app', clientSessionId: 'vs-02-win' },
        tasks: [{ title: 'T36真实回放', instructions: 'run', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      const fakeAgy = {
        ...mem,
        adapter: 'agy-cli' as const,
        startAssignment: async (ctx: Parameters<typeof mem.startAssignment>[0], rm: Parameters<typeof mem.startAssignment>[1]) => {
          const h = await mem.startAssignment(ctx, rm)
          return { ...h, adapter: 'agy-cli' as const, hostSessionId: fullSid }
        },
        deliverInput: mem.deliverInput.bind(mem),
        requestStop: mem.requestStop.bind(mem),
        confirmQuiescence: mem.confirmQuiescence.bind(mem),
      }
      await coord.domain.dispatchLaunches({ 'agy-cli': fakeAgy })
      const launched = coord.domain.get(ticket!.id)!
      coord.domain.observeWorkerEvent({
        kind: 'error',
        ticketId: launched.id,
        assignmentId: launched.assignmentId!,
        generation: launched.generation,
        message: 'permission denied on sa_worker_report',
      })
      const failed = coord.domain.get(launched.id)!
      assert.equal(failed.status, 'failed')
      assert.ok((failed.waitReason ?? '').includes(`report-draft:${launched.id}`))

      const chunks: string[] = []
      let offset: number | null = 0
      let draftStatus: string | null = null
      let draftVerified: boolean | null = null
      while (offset !== null) {
        const page = coord.domain.read(`report-draft:${launched.id}`, { offset, limit: 50 })
        assert.ok(page)
        for (const item of page.items as Array<{ kind?: string; text?: string; status?: string; verified?: boolean }>) {
          if (item.kind === 'report_draft') {
            draftStatus = item.status ?? null
            draftVerified = item.verified ?? null
          }
          if (item.kind === 'text' && typeof item.text === 'string') chunks.push(item.text)
        }
        offset = page.nextOffset
      }
      const joined = chunks.join('')
      assert.equal(joined.length, 8099)
      assert.equal(joined, fullDraft.summary)
      assert.equal(draftStatus, 'unverified_draft')
      assert.equal(draftVerified, false)

      out = {
        passed: true,
        fullExtractLength: fullDraft.summary.length,
        compactTruncatedReturnsNull: compactTruncatedDraft === null,
        asyncErrorSavedDraft: true,
        paginatedTotalChars: joined.length,
        draftStatus,
        draftVerified,
      }
    } finally {
      await coord.stop()
    }
  })
  return out
}

async function verify03ApprovalAndFastPath(): Promise<Record<string, unknown>> {
  let out: Record<string, unknown> = {}
  await withTempHome(async dir => {
    const negs = ['不批准。', 'reject_once', '不允许', '不同意']
    const negResults = negs.map(text => classifyApprovalOptionIntent(text))
    assert.ok(negResults.every(r => r === 'deny'))

    const prompt4 = buildResidentRouterPrompt({
      envelope: { kind: 'window', surface: 'agy-app', clientSessionId: 'win-b', workspace: dir, workspaces: [dir] },
      items: [{ triggerId: 't-4', text: '恢复重试' }],
      snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
      routerHost: 'agy-cli',
      previousClientSessionId: 'win-b',
    })
    assert.ok(prompt4.includes('跨窗归属与接管约束'))

    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    const mem = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: mem },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'vs-03-fp',
        workspace: dir,
        message: '测试接管后 Fast Path',
        channel: { surface: 'agy-app', clientSessionId: 'win-a' },
        tasks: [{ title: '可恢复工单', instructions: 'run', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      await coord.domain.dispatchTick({ memory: mem })
      const launched = coord.domain.get(ticket!.id)!
      coord.domain.store.saveWorkerHandle({ ...coord.domain.store.getWorkerHandle(launched.assignmentId!)!, status: 'stopped', endedAt: new Date().toISOString() })
      coord.domain.store.updateTicketIndex({ ...coord.domain.store.getTicketIndex(launched.id)!, status: 'paused', waitReason: '暂停' })

      coord.domain.store.takeOverTicket(launched.id, 'agy-app', dir, 'win-b', 0)
      assert.equal(coord.domain.store.foregroundRevision(launched.id), 1)
      const fp1 = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-b',
        workspace: dir,
        text: '恢复重试',
        triggerId: 'vs-03-r1',
      })
      assert.equal(fp1.route, 'fast_path')

      const curRow = coord.domain.store.getTicketIndex(launched.id)!
      coord.domain.store.updateTicketIndex({ ...curRow, status: 'paused', waitReason: '再次暂停' })
      coord.domain.store.takeOverTicket(launched.id, 'agy-app', dir, 'win-c', 1)
      assert.equal(coord.domain.store.foregroundRevision(launched.id), 2)
      const fp2 = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-c',
        workspace: dir,
        text: '恢复重试',
        triggerId: 'vs-03-r2',
      })
      assert.equal(fp2.route, 'fast_path')

      out = {
        passed: true,
        negationsAllDenied: true,
        fourthTurnHasCrossWindowRule: prompt4.includes('跨窗归属与接管约束'),
        fastPathRev1Route: fp1.route,
        fastPathRev2Route: fp2.route,
      }
    } finally {
      await coord.stop()
    }
  })
  return out
}

async function verify04PanelAndRouterSessions(): Promise<Record<string, unknown>> {
  let out: Record<string, unknown> = {}
  await withTempHome(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    const oldAt = '2026-12-21T04:00:00.000Z'
    const c1 = new CoordinatorServer({ paths, port: 0, adapters: { memory: new InMemoryExecutorAdapter() }, watchdogIntervalMs: null, notificationsEnabled: false })
    await c1.start()
    c1.domain.store.upsertRouterSession({
      surface: 'agy-app',
      clientSessionId: 'vs-04-stale',
      workspaceDir: dir,
      status: 'active',
      transcriptPath: null,
      title: '历史窗口',
      baselineUsage: null,
      tokenUsage: { totalTokens: 800, inputTokens: 600, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 0, source: 'agy-app', updatedAt: oldAt },
      createdAt: oldAt,
      updatedAt: oldAt,
    })
    await c1.stop()

    const c2 = new CoordinatorServer({ paths, port: 0, adapters: { memory: new InMemoryExecutorAdapter() }, watchdogIntervalMs: null, notificationsEnabled: false })
    await c2.start()
    try {
      const row = c2.domain.store.getRouterSession('agy-app', 'vs-04-stale')
      const initRes = await fetch(`http://127.0.0.1:${c2.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c2.authToken}`, 'x-super-agent-multiplexed': '1' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = initRes.headers.get('mcp-session-id')!
      const statusRes = await fetch(`http://127.0.0.1:${c2.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c2.authToken}`, 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sa_status', arguments: { all: true } } }),
      })
      const st = (await statusRes.json() as any).result.structuredContent
      assert.equal(row?.status, 'idle')
      assert.equal(row?.updatedAt, oldAt)
      assert.equal(st.routerSessions.length, 0)
      assert.equal(st.routerSelfTokenUsage?.totalTokens, 800)

      out = {
        passed: true,
        staleResetToIdle: row?.status === 'idle',
        updatedAtPreserved: row?.updatedAt === oldAt,
        inUseCountWhenIdle: st.routerSessions.length,
        historicalSelfTokensPreserved: st.routerSelfTokenUsage?.totalTokens ?? 0,
      }
    } finally {
      await c2.stop()
    }
  })
  return out
}

const { feature, evidenceDir } = parseFlags(process.argv.slice(2))
mkdirSync(evidenceDir, { recursive: true })
const map: Record<string, () => Promise<Record<string, unknown>>> = {
  '01-model-config-and-proof': verify01ModelConfigAndProof,
  '02-report-draft-and-recovery': verify02ReportDraftAndRecovery,
  '03-approval-and-fast-path': verify03ApprovalAndFastPath,
  '04-panel-and-router-sessions': verify04PanelAndRouterSessions,
}
const selected = feature === 'all' ? Object.keys(map) : [feature]
const summary: Record<string, unknown> = {}
for (const name of selected) {
  const fn = map[name]
  if (!fn) throw new Error(`Unknown feature: ${name}`)
  const res = await fn()
  const outPath = join(evidenceDir, `${name}.json`)
  writeFileSync(outPath, `${JSON.stringify({ feature: name, verifiedAt: new Date().toISOString(), ...res }, null, 2)}\n`, 'utf8')
  assert.ok(existsSync(outPath) && readFileSync(outPath, 'utf8').length > 0)
  summary[name] = res
}
process.stdout.write(`${JSON.stringify({ ok: true, evidenceDir, summary }, null, 2)}\n`)
