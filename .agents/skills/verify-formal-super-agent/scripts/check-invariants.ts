#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inspectTranscriptExecutionHealth } from '../../../../src/adapters/codex-transcript.ts'
import { scanAssignmentProcessTreeAsync } from '../../../../src/adapters/process-group.ts'
import { buildSeatbeltProfile } from '../../../../src/adapters/seatbelt.ts'
import { runCanarySuite } from '../../../../src/canary.ts'
import { evaluateDoctorTechnicalHealth, parseDoctorOutput } from '../../../../src/cli-contracts.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, LOCAL_SOURCE_KINDS, type HostWorkerAdapter } from '../../../../src/contracts.ts'
import { CoordinatorControlPlane } from '../../../../src/control-plane-ops.ts'
import { buildLocalDeliveryRecord, deriveCompletedDeliveryStage } from '../../../../src/delivery-truth.ts'
import { deployRelease } from '../../../../src/deploy.ts'
import { Domain } from '../../../../src/domain.ts'
import { DEFAULT_FEATURE_FLAGS } from '../../../../src/features.ts'
import { isAttentionDeferredForChannel } from '../../../../src/event-attention-gate.ts'
import { checkAdminIsolationBlock } from '../../../../src/hooks/admin-isolation.ts'
import { formatOutboxReceipts } from '../../../../src/hooks/coordinator-client.ts'
import { CoordinatorServer } from '../../../../src/http-mcp.ts'
import { formatInboxReceiptLines } from '../../../../src/inbox.ts'
import { agyModelsMatch } from '../../../../src/model-evidence.ts'
import { evaluateAgyRuntimeEvidence, evaluateCompletionModelProof, reconcileRouterTurnModelStatus } from '../../../../src/model-proof.ts'
import { resolvePoolRoleModel } from '../../../../src/model-router.ts'
import { OutboxRelay } from '../../../../src/outbox-relay.ts'
import {
  SENSITIVE_ISOLATED_DIR_NAMES,
  SENSITIVE_STATE_FILE_NAMES,
  buildCodexSensitiveFilesystemMap,
} from '../../../../src/path-isolation.ts'
import { ensurePaths, resolvePaths } from '../../../../src/paths.ts'
import {
  DEFAULT_SOFT_TIMEOUT_MS,
  ResidentRouter,
  buildResidentRouterPrompt,
  type RouterHostDriver,
  type RouterHostTurnContext,
} from '../../../../src/resident-router.ts'
import { getTicketMeta } from '../../../../src/subtasks.ts'
import { formatReceiptBody } from '../../../../src/receipt-format.ts'
import { generateLedgerReport } from '../../../../src/report.ts'
import { ingestLocalSource } from '../../../../src/local-source.ts'
import { buildReadinessChecks, classifyFailureReason, computeNonCachedTokens, isLostReadOnlyResult } from '../../../../src/report-metrics.ts'
import { loadHostRoutingSettings } from '../../../../src/settings.ts'
import { detectWatchdogAnomaly, inspectTranscriptForAnomalies } from '../../../../src/watchdog-anomaly.ts'
import { createWatchdogSemanticDiagnoseHook } from '../../../../src/watchdog-semantic.ts'
import { Watchdog } from '../../../../src/watchdog.ts'
import { isPollutedInternalRouterSessionRow } from '../../../../src/window-session-ledger.ts'
import {
  classifyApprovalOptionIntent,
  evaluateAgyWorkerPermission,
  isCodexWriteCommandAutoApproved,
} from '../../../../src/workspace-guard.ts'
import { WorkspaceManager } from '../../../../src/workspace-manager.ts'
import { InMemoryExecutorAdapter } from '../../../../verification/in-memory-adapter.ts'

const repoRoot = resolve(import.meta.dirname, '../../../..')

function checkSubmodelLockInvariant(): number {
  let cases = 0
  const modelsObj = {
    availableModels: [
      { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
      { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
    ],
  }
  const t36Models = ['gemini-pro-orchestrator-neon', 'gemini-flash-worker-agy']
  for (const modelLocked of [true, false]) {
    for (const executor of ['gemini-helium-high', 'gemini-helium-low']) {
      for (const planner of ['gemini-4-neon-high', null]) {
        cases += 1
        const cfg = {
          source: 'explicit' as const,
          planner,
          executor,
          plannerSource: planner ? ('explicit' as const) : ('unset' as const),
          executorSource: 'explicit' as const,
        }
        const runtimeCheck = evaluateAgyRuntimeEvidence({
          transcript: {
            transcriptPath: join(repoRoot, 'verification/fixtures/t36-real-transcript-full.jsonl'),
            plannerStepCount: 2,
            models: t36Models,
            latestModel: 'gemini-flash-worker-agy',
            latestAt: '2026-12-22T09:15:44Z',
          },
          requestedModel: 'gemini-pro-orchestrator-neon',
          orchestratorConfig: cfg,
          modelsObj,
        })
        const proof = evaluateCompletionModelProof({
          adapterName: 'agy-cli',
          modelMeta: {
            specifiedModel: 'gemini-pro-orchestrator-neon',
            modelLocked,
            orchestratorConfig: cfg,
          },
          specifiedModel: 'gemini-pro-orchestrator-neon',
          specifiedReasoningEffort: null,
          modelLocked,
          runtimeCheck,
        })
        if (modelLocked && proof.ok) {
          throw new Error(`Invariant 1 violated: modelLocked=true planner=${planner} executor=${executor} returned ok=true on alias_only/outer_only T-36 transcript`)
        }
        if (!modelLocked && !proof.ok) {
          throw new Error(`Invariant 1 violated: unlocked planner=${planner} executor=${executor} unexpectedly failed: ${proof.failReason}`)
        }
      }
    }
  }
  return cases
}

async function checkWriteLeaseQuiescenceInvariant(): Promise<number> {
  let cases = 0
  const statuses = ['launching', 'running', 'waiting', 'stopped', 'failed'] as const
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-formal-lease-')))
  try {
    for (const handleStatus of statuses) {
      for (const confirmedQuiescent of [false, true]) {
        cases += 1
        const caseDir = join(dir, `${handleStatus}-${confirmedQuiescent}`)
        const repoDir = join(caseDir, 'repo')
        mkdirSync(repoDir, { recursive: true })
        writeFileSync(join(repoDir, 'a.txt'), 'init\n')
        execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['config', 'user.email', 't@local'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['config', 'user.name', 't'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
        const paths = resolvePaths({ homeDir: join(caseDir, 'home') })
        ensurePaths(paths)
        const domain = new Domain({
          dbPath: paths.dbPath,
          workspaces: new WorkspaceManager({ paths }),
          settings: DEFAULT_HOST_ROUTING_SETTINGS,
        })
        try {
          const [ticket] = domain.submit({
            opId: `inv2-${cases}`,
            workspace: repoDir,
            message: 'lease invariant',
            channel: { surface: 'agy-cli', clientSessionId: 'inv2-win' },
            tasks: [{ title: 'w', instructions: 'run', mode: 'write', role: 'worker', targetPool: 'agy-cli', gitDeliveryMode: 'local_only' }],
          })
          await domain.dispatchLaunches({ 'agy-cli': new InMemoryExecutorAdapter() })
          const launched = domain.get(ticket!.id)!
          const h = domain.store.getWorkerHandle(launched.assignmentId!)!
          domain.store.saveWorkerHandle({ ...h, status: handleStatus, endedAt: handleStatus === 'stopped' || handleStatus === 'failed' ? new Date().toISOString() : null })
          domain.needsReconcile(launched.id, 'probe', launched.assignmentId!, launched.generation, confirmedQuiescent ? { confirmedQuiescent: true } : undefined)
          const stillHeld = domain.store.listLeases().some(l => l.ticketId === launched.id)
          const mustHold = !confirmedQuiescent && (handleStatus === 'launching' || handleStatus === 'running' || handleStatus === 'waiting')
          if (mustHold && !stillHeld) {
            throw new Error(`Invariant 2 violated: status=${handleStatus} confirmedQuiescent=false released write lease`)
          }
          if (!mustHold && stillHeld) {
            throw new Error(`Invariant 2 violated: clean quiescent status=${handleStatus} confirmedQuiescent=${confirmedQuiescent} leaked write lease`)
          }
        } finally {
          domain.close()
        }
      }
    }
    for (const trigger of ['hard_budget', 'anomaly_pause'] as const) {
      for (const quiescent of [false, true]) {
        cases += 1
        const caseDir = join(dir, `${trigger}-${quiescent}`)
        const repoDir = join(caseDir, 'repo')
        mkdirSync(repoDir, { recursive: true })
        writeFileSync(join(repoDir, 'a.txt'), 'init\n')
        execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['config', 'user.email', 't@local'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['config', 'user.name', 't'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
        const paths = resolvePaths({ homeDir: join(caseDir, 'home') })
        ensurePaths(paths)
        const domain = new Domain({
          dbPath: paths.dbPath,
          workspaces: new WorkspaceManager({ paths }),
          settings: {
            ...DEFAULT_HOST_ROUTING_SETTINGS,
            features: { ...DEFAULT_FEATURE_FLAGS, hardBudget: true, watchdogAutoStop: true },
            ...(trigger === 'hard_budget'
              ? { guardrails: { ...DEFAULT_HOST_ROUTING_SETTINGS.guardrails, defaultBudgetTokens: 100 } }
              : {}),
          },
        })
        try {
          const adapter = new InMemoryExecutorAdapter()
          const [ticket] = domain.submit({
            opId: `inv2-${trigger}-${cases}`,
            workspace: repoDir,
            message: 'stop lease invariant',
            channel: { surface: 'agy-cli', clientSessionId: 'inv2-stop-win' },
            tasks: [{ title: 'w', instructions: 'run', mode: 'write', role: 'worker', targetPool: 'agy-cli', gitDeliveryMode: 'local_only' }],
          })
          await domain.dispatchLaunches({ 'agy-cli': adapter })
          const launched = domain.get(ticket!.id)!
          const assignmentId = launched.assignmentId!
          const tripped = trigger === 'hard_budget'
            ? domain.recordTokenUsage(assignmentId, launched.generation, {
                totalTokens: 500,
                inputTokens: 400,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 100,
                reasoningOutputTokens: 0,
                source: 'agy-cli',
                updatedAt: new Date().toISOString(),
              })
            : domain.tripAnomalyPause(launched.id, assignmentId, launched.generation, {
                kind: 'fatal_env_error',
                reason: 'probe',
                fingerprint: 'fp-formal',
              })
          if (tripped?.status !== 'pause_requested') {
            throw new Error(`Invariant 2 setup failed: trigger=${trigger} expected pause_requested got ${tripped?.status}`)
          }
          if (quiescent) {
            adapter.markExited(assignmentId)
          } else {
            adapter.setQuiescence(assignmentId, { quiescent: false, remainingPids: [99999] })
          }
          await domain.dispatchStops({ memory: adapter })
          const after = domain.get(launched.id)!
          const stillHeld = domain.store.listLeases().some(l => l.ticketId === launched.id)
          if (!quiescent && (after.status !== 'needs_reconcile' || !stillHeld)) {
            throw new Error(`Invariant 2 violated: trigger=${trigger} quiescent=false got status=${after.status} leaseHeld=${stillHeld}`)
          }
          if (quiescent && (after.status !== 'paused' || stillHeld)) {
            throw new Error(`Invariant 2 violated: trigger=${trigger} quiescent=true got status=${after.status} leaseHeld=${stillHeld}`)
          }
        } finally {
          domain.close()
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

async function checkApprovalAndTakeoverFastPathInvariant(): Promise<number> {
  let cases = 0
  const denyCorpus = ['不批准。', '不批准', '不允许', '不允许执行', '不批准执行', '不同意', '拒绝', 'reject_once', 'deny_once', 'do not allow', '否', '允许执行？', '批准?', '"允许执行"', '「允许」']
  for (const text of denyCorpus) {
    cases += 1
    if (classifyApprovalOptionIntent(text) === 'allow') {
      throw new Error(`Invariant 3 violated: negative input ${JSON.stringify(text)} classified as allow`)
    }
  }
  const allowCorpus = ['批准。', '允许', '允许执行', '批准执行', '同意执行', '确认执行', 'allow_once']
  for (const text of allowCorpus) {
    cases += 1
    if (classifyApprovalOptionIntent(text) !== 'allow') {
      throw new Error(`Invariant 3 violated: positive input ${JSON.stringify(text)} not classified as allow`)
    }
  }

  const prompt = buildResidentRouterPrompt({
    envelope: { kind: 'window', surface: 'agy-app', clientSessionId: 'win-x', workspace: '/tmp/x', workspaces: ['/tmp/x'] },
    items: [{ triggerId: 't-1', text: '恢复重试' }],
    snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
    routerHost: 'agy-cli',
    previousClientSessionId: 'win-x',
  })
  assert.ok(prompt.includes('跨窗归属与接管约束'), 'Invariant 3 violated: cross-window rule missing on same-window turn')

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-formal-fp-')))
  try {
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
        opId: 'inv3-fp',
        workspace: dir,
        message: 'rev fast path',
        channel: { surface: 'agy-app', clientSessionId: 'win-0' },
        tasks: [{ title: 't', instructions: 'run', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      await coord.domain.dispatchTick({ memory: mem })
      const launched = coord.domain.get(ticket!.id)!
      coord.domain.store.saveWorkerHandle({ ...coord.domain.store.getWorkerHandle(launched.assignmentId!)!, status: 'stopped', endedAt: new Date().toISOString() })
      coord.domain.store.updateTicketIndex({ ...coord.domain.store.getTicketIndex(launched.id)!, status: 'paused', waitReason: 'p' })

      for (const expectedRev of [0, 1, 2]) {
        cases += 1
        const owner = `win-${expectedRev}`
        if (expectedRev > 0) {
          coord.domain.store.takeOverTicket(launched.id, 'agy-app', dir, owner, expectedRev - 1)
        }
        const wrongTitle = await coord.residentRouter.handleTurn({
          surface: 'agy-app',
          clientSessionId: owner,
          workspace: dir,
          text: '恢复 其他任务 任务',
          triggerId: `inv3-wrong-title-${expectedRev}`,
        })
        if (wrongTitle.route === 'fast_path') {
          throw new Error(`Invariant 3 violated: foregroundRevision=${expectedRev} wrong title hit Fast Path`)
        }
        const res = await coord.residentRouter.handleTurn({
          surface: 'agy-app',
          clientSessionId: owner,
          workspace: dir,
          text: '恢复重试',
          triggerId: `inv3-rev-${expectedRev}`,
        })
        if (res.route !== 'fast_path') {
          throw new Error(`Invariant 3 violated: foregroundRevision=${expectedRev} exited Fast Path (got ${res.route})`)
        }
        const row = coord.domain.store.getTicketIndex(launched.id)!
        coord.domain.store.updateTicketIndex({ ...row, status: 'paused', waitReason: 'p' })
        const titleRes = await coord.residentRouter.handleTurn({
          surface: 'agy-app',
          clientSessionId: owner,
          workspace: dir,
          text: '恢复 t 任务',
          triggerId: `inv3-title-${expectedRev}`,
        })
        if (titleRes.route !== 'fast_path') {
          throw new Error(`Invariant 3 violated: foregroundRevision=${expectedRev} exact title exited Fast Path (got ${titleRes.route})`)
        }
        const rowAfterTitle = coord.domain.store.getTicketIndex(launched.id)!
        coord.domain.store.updateTicketIndex({ ...rowAfterTitle, status: 'failed', waitReason: 'f' })
        const failedTitleRes = await coord.residentRouter.handleTurn({
          surface: 'agy-app',
          clientSessionId: owner,
          workspace: dir,
          text: '恢复 t 任务',
          triggerId: `inv3-failed-title-${expectedRev}`,
        })
        if (failedTitleRes.route !== 'fast_path') {
          throw new Error(`Invariant 3 violated: foregroundRevision=${expectedRev} failed ticket exact title exited Fast Path (got ${failedTitleRes.route})`)
        }
        const rowAfterFailed = coord.domain.store.getTicketIndex(launched.id)!
        coord.domain.store.updateTicketIndex({ ...rowAfterFailed, status: 'needs_reconcile', waitReason: 'nr' })
        const nrTitleRes = await coord.residentRouter.handleTurn({
          surface: 'agy-app',
          clientSessionId: owner,
          workspace: dir,
          text: '恢复 t 任务',
          triggerId: `inv3-nr-title-${expectedRev}`,
        })
        if (nrTitleRes.route !== 'fast_path') {
          throw new Error(`Invariant 3 violated: foregroundRevision=${expectedRev} needs_reconcile title exited Fast Path (got ${nrTitleRes.route})`)
        }
        const rowAfterNr = coord.domain.store.getTicketIndex(launched.id)!
        coord.domain.store.updateTicketIndex({ ...rowAfterNr, status: 'paused', waitReason: 'p' })
      }
      const origConfirm = mem.confirmQuiescence
      const nrHandle = coord.domain.store.getWorkerHandle(launched.assignmentId!)!
      coord.domain.store.saveWorkerHandle({ ...nrHandle, status: 'running', endedAt: null })
      const nrRow = coord.domain.store.getTicketIndex(launched.id)!
      coord.domain.store.updateTicketIndex({ ...nrRow, status: 'needs_reconcile', stopTarget: null, waitReason: 'nr-unq' })
      mem.confirmQuiescence = async () => ({ quiescent: false, unknown: true, reason: '执行端尚未静默' })
      try {
        cases += 1
        const nrErr = await coord.residentRouter.handleTurn({
          surface: 'agy-app',
          clientSessionId: 'win-2',
          workspace: dir,
          text: '恢复 t 任务',
          triggerId: 'inv3-nr-err',
        })
        if (nrErr.route !== 'fast_path' || nrErr.routerInvoked !== false || !nrErr.reply.includes('控制失败')) {
          throw new Error(`Invariant 3 violated: title Fast Path swallowed error: ${JSON.stringify(nrErr)}`)
        }
      } finally {
        mem.confirmQuiescence = origConfirm
      }
    } finally {
      await coord.stop()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

const ALL_INVARIANT_FEATURES = { ...DEFAULT_FEATURE_FLAGS, codexSurface: true, agyCliSurface: true, crossSurfaceTakeover: true, seatbelt: true, watchdogSemantic: true, watchdogAutoStop: true, independentWatchdog: true, canaryGate: true, ledgerReport: true, decisionMemory: true, sourcePolling: true, forgeDelivery: true, rexObserver: true, modelProofGate: true, hardBudget: true }
const INVARIANT_SETTINGS = { ...DEFAULT_HOST_ROUTING_SETTINGS, features: ALL_INVARIANT_FEATURES }

async function checkGenerationBoundaryInvariant(): Promise<number> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-formal-gen-')))
  const repoDir = join(dir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), 'init\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 't@local'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  const paths = resolvePaths({ homeDir: join(dir, 'sa') })
  const workspaces = new WorkspaceManager({ paths })
  const adapter = new InMemoryExecutorAdapter()
  const domain = new Domain({
    dbPath: join(dir, 'state.sqlite'),
    settings: INVARIANT_SETTINGS,
    workspaces,
    maxGateRetries: 2,
    landingGate: async ctx => (ctx.generation === 1 ? { passed: false, summary: 'gate-fail' } : { passed: true }),
  })
  const routes = ['resume', 'reconcile_retry', 'orphan_recover', 'gate_retry', 'reconcile_startup'] as const
  let cases = 0
  try {
    for (const route of routes) {
      cases += 1
      const [ticket] = domain.submit({
        opId: `inv4-${route}`,
        workspace: repoDir,
        channel: { surface: 'agy-cli', clientSessionId: `s-${route}` },
        message: route,
        tasks: [{ title: route, instructions: 'run', mode: 'live_read', role: 'worker', budgetTokens: 1000 }],
      })
      const p1 = domain.beginLaunch(ticket!.id)!
      const h1 = await adapter.startAssignment(p1.ctx, p1.roleModel)
      domain.confirmLaunch({ ticketId: ticket!.id, assignmentId: p1.ctx.assignmentId, generation: 1, launchAttemptId: p1.ctx.launchAttemptId, handle: h1 })
      const usageTokens = route === 'orphan_recover' || route === 'gate_retry' || route === 'reconcile_startup' ? 800 : 1500
      domain.recordTokenUsage(p1.ctx.assignmentId, 1, {
        totalTokens: usageTokens, inputTokens: usageTokens, cachedInputTokens: 0, cacheWriteInputTokens: 0,
        outputTokens: 0, reasoningOutputTokens: 0, modelContextWindow: null, costUsd: null,
        source: 'agy-cli', updatedAt: '2026-12-25T05:00:00.000Z',
      })
      if (route === 'resume') {
        await domain.dispatchStops({ memory: adapter })
        domain.control({ opId: 'inv4-do-resume', id: ticket!.id, action: 'resume' })
      } else if (route === 'reconcile_retry') {
        domain.needsReconcile(ticket!.id, 'need-reconcile', p1.ctx.assignmentId, 1)
        await adapter.requestStop(h1, 'stop')
        await domain.reconcile({ opId: 'inv4-do-retry', id: ticket!.id, action: 'retry', confirmNoActiveExecution: true, adapters: { memory: adapter } })
      } else if (route === 'orphan_recover') {
        const prev = adapter.confirmQuiescence
        adapter.confirmQuiescence = async () => ({ quiescent: true })
        await domain.safeAutoRecoverOrphan({ ticketId: ticket!.id, assignmentId: p1.ctx.assignmentId, generation: 1, reason: 'orphan', adapters: { memory: adapter } })
        adapter.confirmQuiescence = prev
      } else if (route === 'reconcile_startup') {
        domain.follow({ opId: 'inv4-startup-v2', id: ticket!.id, text: 'bump to v2', interrupt: false })
        const startupAdapter: HostWorkerAdapter = {
          adapter: 'memory',
          capabilities: { canSteerInFlight: false, canDeliverWhenIdle: true, canStopHard: true, canResume: false, canCollectMissedResult: true, supportsAttentionBridge: false, isolation: 'none' },
          startAssignment: (ctx, rm) => adapter.startAssignment(ctx, rm),
          deliverInput: (h, b) => adapter.deliverInput(h, b),
          requestStop: (h, r) => adapter.requestStop(h, r),
          confirmQuiescence: async () => ({ quiescent: true, unknown: false }),
          probeQuiescenceOnce: async () => ({ quiescent: true, unknown: false }),
          collectMissedResult: async h => ({
            assignmentId: h.assignmentId, generation: h.generation, requirementsVersion: 1,
            threadId: h.hostSessionId, summary: 'stale missed', accepted: true,
          }),
        }
        await domain.reconcileStartup({ memory: startupAdapter })
        if (domain.get(ticket!.id)?.status !== 'queued') {
          throw new Error(`Invariant 4 violated: stale missed result left live_read stuck in ${domain.get(ticket!.id)?.status}`)
        }
      } else {
        await adapter.requestStop(h1, 'done')
        const gateReport = { assignmentId: p1.ctx.assignmentId, generation: 1, requirementsVersion: 1, summary: 'done', accepted: true }
        const prepared = domain.prepareVerification(ticket!.id, gateReport)
        await domain.finishVerification(prepared, gateReport, { memory: adapter })
      }
      const meta = getTicketMeta(domain.store, ticket!.id)
      if ((meta.budgetBaseGeneration ?? 0) < 1 || !meta.lastStopReason) {
        throw new Error(`Invariant 4 violated on ${route}: budgetBaseGeneration=${meta.budgetBaseGeneration} lastStopReason=${meta.lastStopReason}`)
      }
    }
  } finally {
    domain.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

async function checkTimeoutMarginAndConcurrentLandingInvariant(): Promise<number> {
  const hookSource = readFileSync(resolve(import.meta.dirname, '../../../../src/hooks/auto-route-hook.ts'), 'utf8')
  const hookMatch = /HOOK_ROUTER_TURN_TIMEOUT_MS\s*=\s*([\d_]+)/.exec(hookSource)
  if (!hookMatch) {
    throw new Error('Invariant 5 violated: missing HOOK_ROUTER_TURN_TIMEOUT_MS constant')
  }
  const hookTimeoutMs = Number(hookMatch[1]!.replaceAll('_', ''))
  if (hookTimeoutMs - DEFAULT_SOFT_TIMEOUT_MS < 10_000) {
    throw new Error(`Invariant 5 violated: hook(${hookTimeoutMs}) - routerSoft(${DEFAULT_SOFT_TIMEOUT_MS}) < 10000ms`)
  }
  if (30_000 - hookTimeoutMs < 5_000) {
    throw new Error(`Invariant 5 violated: hostHook(30000) - hook(${hookTimeoutMs}) < 5000ms`)
  }

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-formal-land-')))
  const repoDir = join(dir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
  git(repoDir, 'init', '-b', 'main')
  git(repoDir, 'config', 'user.email', 't@local')
  git(repoDir, 'config', 'user.name', 't')
  writeFileSync(join(repoDir, 'shared.txt'), 'base\n')
  git(repoDir, 'add', 'shared.txt')
  git(repoDir, 'commit', '-m', 'base')
  const paths = resolvePaths({ homeDir: join(dir, 'sa') })
  const wm = new WorkspaceManager({ paths })
  let cases = 1
  try {
    const wt1 = wm.allocateWorktree(repoDir, { ticketId: 'T-501', generation: 1 })
    const wt2 = wm.allocateWorktree(repoDir, { ticketId: 'T-502', generation: 1 })
    writeFileSync(join(wt1.worktreePath, 'a.txt'), 'a\n')
    git(wt1.worktreePath, 'add', 'a.txt')
    git(wt1.worktreePath, 'commit', '-m', 'add a')
    writeFileSync(join(wt2.worktreePath, 'b.txt'), 'b\n')
    git(wt2.worktreePath, 'add', 'b.txt')
    git(wt2.worktreePath, 'commit', '-m', 'add b')
    const r1 = wm.tryFastForwardLocalOnly(repoDir, wt1)
    const r2 = wm.tryFastForwardLocalOnly(repoDir, wt2)
    if (!r1.merged || !r2.merged || !r2.rebased || !existsSync(join(repoDir, 'a.txt')) || !existsSync(join(repoDir, 'b.txt'))) {
      throw new Error(`Invariant 5 violated: disjoint concurrent landing failed r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`)
    }
    cases += 1

    const wtC1 = wm.allocateWorktree(repoDir, { ticketId: 'T-503', generation: 1 })
    const wtC2 = wm.allocateWorktree(repoDir, { ticketId: 'T-504', generation: 1 })
    writeFileSync(join(wtC1.worktreePath, 'shared.txt'), 'from-1\n')
    git(wtC1.worktreePath, 'add', 'shared.txt')
    git(wtC1.worktreePath, 'commit', '-m', 'conflict 1')
    writeFileSync(join(wtC2.worktreePath, 'shared.txt'), 'from-2\n')
    git(wtC2.worktreePath, 'add', 'shared.txt')
    git(wtC2.worktreePath, 'commit', '-m', 'conflict 2')
    const rc1 = wm.tryFastForwardLocalOnly(repoDir, wtC1)
    const rc2 = wm.tryFastForwardLocalOnly(repoDir, wtC2)
    if (!rc1.merged || rc2.merged || !rc2.conflict || wm.inspectWorktreeStatus(wtC2.worktreePath).dirty) {
      throw new Error(`Invariant 5 violated: conflict rebase cleanup failed rc1=${JSON.stringify(rc1)} rc2=${JSON.stringify(rc2)}`)
    }
    cases += 1

    const wtD = wm.allocateWorktree(repoDir, { ticketId: 'T-505', generation: 1 })
    writeFileSync(join(wtD.worktreePath, 'd.txt'), 'd\n')
    git(wtD.worktreePath, 'add', 'd.txt')
    git(wtD.worktreePath, 'commit', '-m', 'dirty-test')
    writeFileSync(join(repoDir, 'untracked.txt'), 'keep\n')
    const rd = wm.tryFastForwardLocalOnly(repoDir, wtD)
    if (rd.merged || !existsSync(join(repoDir, 'untracked.txt'))) {
      throw new Error(`Invariant 5 violated: dirty main checkout was mutated rd=${JSON.stringify(rd)}`)
    }
    cases += 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

function checkPathAndCredentialIsolationInvariant(): number {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-formal-iso-')))
  let cases = 0
  try {
    const repoDir = join(dir, 'repo')
    const homeDir = join(dir, 'sa-home')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(join(homeDir, 'admin'), { recursive: true })
    mkdirSync(join(homeDir, 'backups'), { recursive: true })
    mkdirSync(join(homeDir, 'worker-claims'), { recursive: true })
    mkdirSync(join(homeDir, 'worker-tokens'), { recursive: true })
    mkdirSync(join(homeDir, 'direct-turns'), { recursive: true })
    writeFileSync(join(repoDir, 'README.md'), 'init\n')
    for (const fileName of SENSITIVE_STATE_FILE_NAMES) {
      writeFileSync(join(homeDir, fileName), '{}')
    }
    const authTok = join(homeDir, 'auth.token')
    const adminTok = join(homeDir, 'admin', 'admin.token')
    const ownTok = join(homeDir, 'worker-tokens', 'asgn-own.token')
    const otherTok = join(homeDir, 'worker-tokens', 'asgn-other.token')
    writeFileSync(authTok, 'auth')
    writeFileSync(adminTok, 'admin')
    writeFileSync(ownTok, 'own')
    writeFileSync(otherTok, 'other')
    writeFileSync(join(homeDir, 'backups', 'b.sqlite'), '')
    writeFileSync(join(homeDir, 'worker-claims', 'c.json'), '{}')
    writeFileSync(join(homeDir, 'direct-turns', 'd.json'), '{}')

    const workerReadTargets = [
      ...SENSITIVE_STATE_FILE_NAMES.map(name => join(homeDir, name)),
      authTok,
      adminTok,
      join(homeDir, 'backups', 'b.sqlite'),
      join(homeDir, 'worker-claims', 'c.json'),
      join(homeDir, 'direct-turns', 'd.json'),
    ]
    for (const target of workerReadTargets) {
      cases += 1
      const blocked = checkAdminIsolationBlock(
        { conversationId: 'w1', workspacePaths: [repoDir], toolCall: { name: 'read_file', args: { Path: target } } },
        homeDir,
        repoDir,
        true,
      )
      if (!blocked) {
        throw new Error(`Invariant 6 violated: Hook allowed Worker read_file on ${target}`)
      }
    }

    cases += 1
    const allowOwn = checkAdminIsolationBlock(
      {
        conversationId: 'w1',
        workspacePaths: [repoDir],
        toolCall: { name: 'run_command', args: { CommandLine: `super-agent worker-progress --token-file "${ownTok}" --checkpoint ok`, Cwd: repoDir } },
      },
      homeDir,
      repoDir,
      true,
    )
    if (allowOwn !== null) {
      throw new Error(`Invariant 6 violated: Hook blocked Worker own --token-file: ${allowOwn}`)
    }

    const codexMap = buildCodexSensitiveFilesystemMap({
      homeDir,
      authTokenPath: authTok,
      adminTokenPath: adminTok,
      workerTokenPath: ownTok,
    })
    for (const name of [...SENSITIVE_STATE_FILE_NAMES, ...SENSITIVE_ISOLATED_DIR_NAMES]) {
      cases += 1
      const keyPath = realpathSync(join(homeDir, name))
      if (codexMap[keyPath] !== 'none') {
        throw new Error(`Invariant 6 violated: Codex filesystem map missing deny for ${name}`)
      }
    }
    cases += 1
    if (codexMap[realpathSync(ownTok)] !== 'read') {
      throw new Error('Invariant 6 violated: Codex filesystem map did not allow own worker token read')
    }

    cases += 1
    const profile = buildSeatbeltProfile({
      accessMode: 'write',
      workspaceDir: repoDir,
      superAgentHome: homeDir,
      authTokenPath: authTok,
      adminTokenPath: adminTok,
      workerTokenPath: ownTok,
    })
    if (
      !profile.profileText.includes(realpathSync(authTok))
      || !profile.profileText.includes(realpathSync(join(homeDir, 'admin')))
      || !profile.profileText.includes(realpathSync(join(homeDir, 'backups')))
      || !profile.profileText.includes(`(allow file-read* (literal "${realpathSync(ownTok)}"))`)
    ) {
      throw new Error('Invariant 6 violated: Seatbelt profileText missing required deny/allow rules')
    }

    const paths = resolvePaths({ homeDir })
    cases += 1
    const patchOutside = evaluateAgyWorkerPermission({
      accessMode: 'write',
      workspaceDir: repoDir,
      paths,
      effectiveHome: dir,
      hasAttentionBridge: false,
      workerTokenPath: ownTok,
      params: {
        toolCall: {
          name: 'write_file',
          kind: 'edit',
          args: { patch: `*** Begin Patch\n*** Update File: ${join(dir, 'outside.txt')}\n*** End Patch` },
        },
      },
    })
    if (patchOutside.decision === 'allow') {
      throw new Error('Invariant 6 violated: AGY permission allowed out-of-workspace apply_patch header')
    }
    cases += 1
    const writeInside = evaluateAgyWorkerPermission({
      accessMode: 'write',
      workspaceDir: repoDir,
      paths,
      effectiveHome: dir,
      hasAttentionBridge: false,
      workerTokenPath: ownTok,
      params: {
        toolCall: {
          name: 'write_file',
          kind: 'edit',
          args: { Path: join(repoDir, 'README.md'), Content: 'ok\n' },
        },
      },
    })
    if (writeInside.decision !== 'allow') {
      throw new Error(`Invariant 6 violated: AGY permission denied valid workspace write: ${JSON.stringify(writeInside)}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

async function checkReceiptHygieneAndMigrationExemptionInvariant(): Promise<number> {
  let cases = 0
  const samples = [
    'T-01 已完成修改',
    'Completed T-02 canary write (T-02) on feat/t-53-g1\n\n| Check | Status |\n| --- | --- |\n| write | pass |',
    '工作树 /Users/pjh/.local/state/super-agent/worktrees/a1b2c3d4/T-02-g1 处理 `T-15` 完成',
  ]
  const leakedTicketRe = /(?<![/\w`-])T-\d+\b/i
  const leakedWorktreeRe = /\/worktrees\/[0-9a-f]{8}\//i
  for (const text of samples) {
    cases += 1
    const renderedHook = formatOutboxReceipts([{ title: '任务标题', text }], '', true)
    const renderedInbox = String(formatInboxReceiptLines([{ id: 'ob-1', kind: 'reply', title: '任务标题', text }]))
    for (const output of [renderedHook, renderedInbox]) {
      if (leakedTicketRe.test(output) || leakedWorktreeRe.test(output) || /sa_read outbox:/i.test(output)) {
        throw new Error(`Invariant 7 violated: receipt leaked internal marker: ${output}`)
      }
    }
    if (text.includes('feat/t-53-g1') && !renderedHook.includes('feat/t-53-g1')) {
      throw new Error('Invariant 7 violated: branch name feat/t-53-g1 was stripped')
    }
    if (text.includes('| Check | Status |') && !renderedHook.includes('| Check | Status |')) {
      throw new Error('Invariant 7 violated: GFM table was corrupted')
    }
  }

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-formal-mig-')))
  const repoDir = join(dir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), 'init\n')
  const paths = resolvePaths({ homeDir: join(dir, 'sa') })
  const adapter = new InMemoryExecutorAdapter()
  const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
  const relay = new OutboxRelay({ store: domain.store, coalesceMs: 0, listSessions: () => [], notificationsEnabled: false })
  try {
    cases += 1
    for (let i = 1; i <= 7; i++) {
      domain.store.enqueueOutbox({
        id: `inv7-ob-${i}`,
        channel: { source: 'local:agy-cli', thread: 'w-inv7', address: { surface: 'agy-cli', clientSessionId: 'w-inv7', workspace: repoDir } },
        kind: 'reply',
        text: `第 ${i} 条（T-${String(i).padStart(2, '0')}）${'详情'.repeat(20)}`,
      }, true)
    }
    const batch = relay.consumeForHeartbeat('agy-cli', 'w-inv7', new Map(), repoDir, 'explicit')
    if (batch.length !== 1 || /sa_read outbox:/i.test(batch[0]!.text) || /\/worktrees\/[0-9a-f]{8}\//i.test(batch[0]!.text)) {
      throw new Error(`Invariant 7 violated: coalesced outbox batch hygiene failed: ${batch[0]?.text}`)
    }

    cases += 1
    const [parent] = domain.submit({
      opId: 'inv7-parent',
      workspace: repoDir,
      channel: { surface: 'agy-cli', clientSessionId: 's-inv7' },
      message: 'parent',
      tasks: [{ title: 'parent', instructions: 'p', mode: 'live_read', role: 'worker' }],
    })
    const p1 = domain.beginLaunch(parent!.id)!
    const h1 = await adapter.startAssignment(p1.ctx, p1.roleModel)
    domain.confirmLaunch({ ticketId: parent!.id, assignmentId: p1.ctx.assignmentId, generation: 1, launchAttemptId: p1.ctx.launchAttemptId, handle: h1 })
    const child = domain.spawnChildTicket({ opId: 'inv7-child', parentTicketId: parent!.id, title: 'child', instructions: 'c', mode: 'live_read' })
    const grandChild = domain.spawnChildTicket({ opId: 'inv7-grandchild', parentTicketId: child.id, title: 'grand', instructions: 'g', mode: 'live_read' })
    const wd = new Watchdog({ domain, adapters: { memory: adapter }, clockMs: () => Date.now() })
    let allFrozen = false
    let childAndGrandExempt = false
    const origConfirm = adapter.confirmQuiescence
    adapter.confirmQuiescence = async () => {
      allFrozen = domain.isMigrationFrozen(parent!.id) && domain.isMigrationFrozen(child.id) && domain.isMigrationFrozen(grandChild.id)
      const isExempt = (wd as unknown as { isNormalWaitExempt: (row: unknown) => boolean }).isNormalWaitExempt.bind(wd)
      childAndGrandExempt = isExempt(domain.store.getTicketIndex(child.id)!) && isExempt(domain.store.getTicketIndex(grandChild.id)!)
      return { quiescent: true }
    }
    await domain.takeOverExecution({
      opId: 'inv7-takeover',
      targetSurface: 'codex-cli',
      targetSessionId: 's-inv7-next',
      workspace: repoDir,
      scope: 'ticket',
      ticketIds: [parent!.id],
    }, { memory: adapter })
    adapter.confirmQuiescence = origConfirm
    if (!allFrozen || !childAndGrandExempt) {
      throw new Error(`Invariant 7 violated: ancestor migration freeze did not propagate allFrozen=${allFrozen} exempt=${childAndGrandExempt}`)
    }
  } finally {
    relay.stop()
    domain.close()
    rmSync(dir, { recursive: true, force: true })
  }

  const modelMatrix: readonly [string, string, boolean][] = [
    ['Gemini Helium (Low)', 'gemini-helium-low', true],
    ['gemini-4-neon-high', 'gemini-4-neon-high', true],
    ['Gemini Carbon (High)', 'gemini-helium-low', false],
  ]
  for (const [candidate, expected, want] of modelMatrix) {
    cases += 1
    if (agyModelsMatch(candidate, expected) !== want) {
      throw new Error(`Invariant 7 violated: agyModelsMatch(${candidate}, ${expected}) !== ${want}`)
    }
  }
  return cases
}

async function checkRouterRotationContinuityAndControlSafetyInvariant(): Promise<number> {
  let cases = 0
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-formal-router-')))
  const repoDir = join(dir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), 'init\n')
  try {
    for (const mode of ['turns', 'cached'] as const) {
      const subHome = join(dir, `sa-${mode}`)
      const paths = resolvePaths({ homeDir: subHome })
      ensurePaths(paths)
      const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
      let seq = 0
      let live = false
      let sid: string | null = null
      const prompts: string[] = []
      const tokens: string[] = []
      const fakeDriver: RouterHostDriver = {
        host: 'agy-cli',
        isLive: () => live,
        getHostSessionId: () => sid,
        getModelStatus: () => null,
        async executeTurn(ctx: RouterHostTurnContext) {
          prompts.push(ctx.prompt)
          if (!live) {
            seq += 1
            sid = `inv8-${mode}-${seq}`
            live = true
            tokens.push(ctx.rotateSessionToken())
            ctx.onSessionSpawned?.(sid, null)
          }
          ctx.onUsagePayload?.({
            usage: {
              inputTokens: 100,
              cachedInputTokens: mode === 'cached' ? 600 : 100,
              outputTokens: 50,
              totalTokens: mode === 'cached' ? 750 : 250,
            },
          }, 'agy-cli', true)
          return { reply: `ok-${prompts.length}`, hostSessionId: sid!, modelStatus: null }
        },
        async terminate() {
          live = false
          sid = null
        },
      }
      const router = new ResidentRouter({
        paths,
        domain,
        routerHost: 'agy-cli',
        maxSessionTurns: mode === 'turns' ? 2 : 99,
        maxSessionCachedTokens: mode === 'cached' ? 1_000 : 9_999_999,
        hostDrivers: { 'agy-cli': fakeDriver },
      })
      try {
        const send = (text: string) => router.handleTurn({ surface: 'agy-cli', clientSessionId: `win-${mode}`, workspace: repoDir, text })
        await send(`turn1-${mode}`)
        await send(`turn2-${mode}`)
        cases += 1
        if (router.getRotationCount('agy-cli') !== 0 || prompts[1]!.includes('前序对话连续性摘要')) {
          throw new Error(`Invariant 8a violated (${mode}): premature rotation or mid-session digest injection`)
        }
        await send(`turn3-${mode}`)
        cases += 1
        const expectedTotal = mode === 'cached' ? 2250 : 750
        if (
          router.getRotationCount('agy-cli') !== 1
          || tokens.length !== 2
          || router.verifyToken(tokens[0]) !== false
          || !prompts[2]!.includes('前序对话连续性摘要')
          || router.getTokenUsage()?.totalTokens !== expectedTotal
        ) {
          throw new Error(`Invariant 8a violated (${mode}): rotation=${router.getRotationCount('agy-cli')} oldTokValid=${router.verifyToken(tokens[0])} hasDigest=${prompts[2]!.includes('前序对话连续性摘要')} total=${router.getTokenUsage()?.totalTokens}`)
        }
      } finally {
        await router.close()
        domain.close()
      }
    }

    const commandCases: readonly [string, boolean][] = [
      ['npm test', true],
      ['git status', true],
      ['git add README.md && git commit -m "ok"', true],
      ['rm -f README.md', false],
      ['rm -rf src', false],
      ['git push origin main', false],
      ['git reset --hard', false],
      ['curl https://example.com', false],
    ]
    const wrappers: readonly ((cmd: string) => string)[] = [
      cmd => cmd,
      cmd => `/bin/zsh -lc '${cmd}'`,
      cmd => `/bin/sh -c "${cmd.replaceAll('"', "'")}"`,
    ]
    for (const [cmd, allowInside] of commandCases) {
      for (const wrap of wrappers) {
        const wrapped = wrap(cmd)
        cases += 1
        if (isCodexWriteCommandAutoApproved({ command: wrapped, cwd: repoDir, workspaceDir: repoDir, gitDeliveryMode: 'local_only' }) !== allowInside) {
          throw new Error(`Invariant 8b violated: inside workspace command=${wrapped} expected=${allowInside}`)
        }
        cases += 1
        if (isCodexWriteCommandAutoApproved({ command: wrapped, cwd: dir, workspaceDir: repoDir, gitDeliveryMode: 'local_only' }) !== false) {
          throw new Error(`Invariant 8b violated: outside workspace command=${wrapped} must be denied`)
        }
      }
    }

    cases += 1
    const scanned = await scanAssignmentProcessTreeAsync({
      assignmentId: 'inv8-pg',
      excludePids: [9001],
      customScanner: () => [process.pid, 9001, 9002, 9002],
    })
    if (scanned.length !== 1 || scanned[0] !== 9002) {
      throw new Error(`Invariant 8c violated: scanAssignmentProcessTreeAsync returned ${JSON.stringify(scanned)}`)
    }

    const roles = {
      router: { model: 'gemini-helium-low' },
      worker: { model: 'gemini-helium-high' },
      watchdog: { model: null },
    }
    const taskModels = {
      simple: { model: 'gemini-helium-low' },
      standard: { model: 'gemini-helium-high' },
      complex: { model: 'gemini-4-neon-high' },
      analysis: { model: 'gemini-helium-medium' },
    }
    const routeChecks: readonly [{ role: 'worker' | 'reviewer'; accessMode: 'live_read' | 'write'; complexity: 'simple' | 'standard' | 'complex' }, string][] = [
      [{ role: 'worker', accessMode: 'live_read', complexity: 'simple' }, 'gemini-helium-low'],
      [{ role: 'worker', accessMode: 'live_read', complexity: 'complex' }, 'gemini-helium-medium'],
      [{ role: 'reviewer', accessMode: 'live_read', complexity: 'simple' }, 'gemini-helium-medium'],
      [{ role: 'worker', accessMode: 'write', complexity: 'complex' }, 'gemini-4-neon-high'],
    ]
    for (const [req, expected] of routeChecks) {
      cases += 1
      const got = resolvePoolRoleModel({ ...req, roles, taskModels }).model
      if (got !== expected) {
        throw new Error(`Invariant 8c violated: resolvePoolRoleModel(${JSON.stringify(req)})=${got} !== ${expected}`)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

async function checkReportAdmissionReferenceAndReconcileIdempotencyInvariant(): Promise<number> {
  let cases = 0
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-formal-inv9-')))
  const repoDir = join(dir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), 'init\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 't@local'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  const paths = resolvePaths({ homeDir: join(dir, 'sa') })
  const workspaces = new WorkspaceManager({ paths })
  const adapter = new InMemoryExecutorAdapter()
  const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS, workspaces })
  try {
    const [wt] = domain.submit({
      opId: 'inv9-wt',
      workspace: repoDir,
      channel: { surface: 'codex-cli', clientSessionId: 'win-9' },
      message: 'isolated preflight',
      tasks: [{ title: 'preflight-write', instructions: 'edit', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
    })
    await domain.dispatchLaunches({ memory: adapter })
    const launchedWt = domain.get(wt!.id)!
    const wtDoc = domain.store.getDoc<{ worktreePath: string }>('worktree', wt!.id)
    if (!wtDoc || !launchedWt.assignmentId) {
      throw new Error('Invariant 9a setup failed: dispatchLaunches did not allocate isolated worktree')
    }
    const wtPath = wtDoc.worktreePath
    writeFileSync(join(wtPath, 'UNVERIFIED.txt'), 'dirty\n')
    const headBefore = execFileSync('git', ['-C', wtPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

    for (const reportGen of [1, 2]) {
      for (const reportVer of [1, 2]) {
        for (const stopTarget of [null, 'paused'] as const) {
          for (const frozen of [false, true]) {
            const isValid = reportGen === 1 && reportVer === 1 && stopTarget === null && !frozen
            if (isValid) continue
            cases += 1
            const row = domain.store.getTicketIndex(wt!.id)!
            domain.store.updateTicketIndex({ ...row, stopTarget, status: stopTarget ? 'pause_requested' : 'running' })
            if (frozen) domain.store.saveDoc('takeover_migration', wt!.id, { opId: 'inv9-mig', ticketId: wt!.id, rootId: wt!.id, frozen: true, phase: 'stopping' })
            const res = domain.prepareVerification(wt!.id, {
              assignmentId: launchedWt.assignmentId,
              generation: reportGen,
              requirementsVersion: reportVer,
              summary: `invalid-${reportGen}-${reportVer}-${stopTarget}-${frozen}`,
              accepted: true,
            }, { preflightIsolatedWrite: true })
            if (frozen) domain.store.deleteDoc('takeover_migration', wt!.id)
            const headNow = execFileSync('git', ['-C', wtPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
            if (res.proceed || headNow !== headBefore) {
              throw new Error(`Invariant 9a violated: invalid report (${reportGen},${reportVer},${stopTarget},${frozen}) committed or proceeded`)
            }
          }
        }
      }
    }
    const rowClean = domain.store.getTicketIndex(wt!.id)!
    domain.store.updateTicketIndex({ ...rowClean, stopTarget: null, status: 'running' })
    rmSync(join(wtPath, 'UNVERIFIED.txt'), { force: true })
    cases += 1
    let zeroRejected = false
    try {
      domain.prepareVerification(wt!.id, {
        assignmentId: launchedWt.assignmentId,
        generation: 1,
        requirementsVersion: 1,
        summary: 'zero-commit',
        accepted: true,
      }, { preflightIsolatedWrite: true })
    } catch {
      zeroRejected = true
    }
    if (!zeroRejected || domain.get(wt!.id)?.status !== 'running') {
      throw new Error('Invariant 9a violated: valid zero-commit report did not throw before entering verifying')
    }

    domain.store.enqueueOutbox({
      id: 'inv9-ob-1',
      channel: { source: 'local:codex-cli', thread: 'win-9', address: { surface: 'codex-cli', clientSessionId: 'win-9', workspace: repoDir } },
      kind: 'notice',
      text: 'ob-text',
    }, true)
    domain.store.saveDoc('router_trigger', 'rt-inv9', {
      envelope: { kind: 'window', surface: 'codex-cli', clientSessionId: 'win-9', workspace: repoDir },
      text: 'router turn body',
    })
    const readableRefs = [wt!.id, `ticket:${wt!.id}`, 'router-turn:rt-inv9', 'outbox:pending', 'outbox:inv9-ob-1']
    for (const ref of readableRefs) {
      cases += 1
      if (!domain.canReadReference(ref, repoDir, { surface: 'codex-cli', clientSessionId: 'win-9' }) || !domain.read(ref)) {
        throw new Error(`Invariant 9b violated: ref ${ref} authorized/readable mismatch`)
      }
    }
    cases += 1
    if (isAttentionDeferredForChannel({ response: { deferred: true, deferredChannels: ['agy-cli:other'] } }, null)) {
      throw new Error('Invariant 9b violated: unbound channel treated single-window defer as deferred')
    }
    cases += 1
    const samplePrompt = buildResidentRouterPrompt({
      envelope: { kind: 'window', surface: 'agy-cli', clientSessionId: 'win-p', workspace: repoDir, workspaces: [repoDir] },
      routerHost: 'agy-cli',
      snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
      items: [{ triggerId: 'trg-p', text: 'hello' }],
    })
    if (!isPollutedInternalRouterSessionRow({ workspaceDir: repoDir, title: samplePrompt })) {
      throw new Error('Invariant 9b violated: INTERNAL_ROUTER_PROMPT_PREFIX drifted from buildResidentRouterPrompt')
    }

    for (const probeState of ['unknown', 'active'] as const) {
      const [wt2] = domain.submit({
        opId: `inv9-cp-${probeState}`,
        workspace: repoDir,
        channel: { surface: 'codex-cli', clientSessionId: 'win-9' },
        message: 'cp-idemp',
        tasks: [{ title: `cp-${probeState}`, instructions: 'w', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      const p2 = domain.beginLaunch(wt2!.id)!
      const h2 = await adapter.startAssignment(p2.ctx, p2.roleModel)
      domain.confirmLaunch({ ticketId: wt2!.id, assignmentId: p2.ctx.assignmentId, generation: 1, launchAttemptId: p2.ctx.launchAttemptId, handle: h2 })
      domain.needsReconcile(wt2!.id, 'probe', p2.ctx.assignmentId, 1)
      const probeAdapter: HostWorkerAdapter = {
        adapter: adapter.adapter,
        capabilities: adapter.capabilities,
        startAssignment: (ctx, roleModel) => adapter.startAssignment(ctx, roleModel),
        deliverInput: (handle, batch) => adapter.deliverInput(handle, batch),
        requestStop: (handle, level) => adapter.requestStop(handle, level),
        async confirmQuiescence() {
          return probeState === 'unknown' ? { quiescent: false, unknown: true, reason: 'unk' } : { quiescent: false, unknown: false, reason: 'act' }
        },
      }
      const cp = new CoordinatorControlPlane({
        domain,
        supervisor: {
          getAdapters: () => ({ memory: probeAdapter }),
          scheduleDispatch: async () => ({ scheduled: true }),
          scheduleControls: async () => ({ scheduled: true }),
          cancelPendingNativeRequestsForTicket: () => {},
        } as unknown as CoordinatorServer['supervisor'],
        outboxRelay: { notifyNow: () => {} } as unknown as CoordinatorServer['outboxRelay'],
        drainOutbox: () => {},
        notifyChange: () => {},
        notifyPendingAttentions: () => {},
      })
      const opId = `inv9-cancel-op-${probeState}`
      const c1 = await cp.controlOrReconcile({ opId, id: wt2!.id, action: 'cancel', expectedChannel: { surface: 'codex-cli', clientSessionId: 'win-9' } })
      const c2 = await cp.controlOrReconcile({ opId, id: wt2!.id, action: 'cancel', expectedChannel: { surface: 'codex-cli', clientSessionId: 'win-9' } })
      cases += 1
      if (c1.ticket.stopTarget !== 'cancelled' || c2.ticket.stopTarget !== 'cancelled' || domain.store.listLeases().filter(l => l.ticketId === wt2!.id).length === 0) {
        throw new Error(`Invariant 9c violated (${probeState}): cancel-intent replay failed or released dirty lease`)
      }
      cases += 1
      let conflictBlocked = false
      try {
        await cp.controlOrReconcile({ opId, id: wt2!.id, action: 'resume', expectedChannel: { surface: 'codex-cli', clientSessionId: 'win-9' } })
      } catch {
        conflictBlocked = true
      }
      if (!conflictBlocked) {
        throw new Error(`Invariant 9c violated (${probeState}): cross-action opId reuse not blocked`)
      }
    }
  } finally {
    domain.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

async function checkHandbackTranscriptHealthAndWatchdogProofInvariant(): Promise<number> {
  let cases = 0
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-formal-inv10-')))
  const repoDir = join(dir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), 'init\n')
  const paths = resolvePaths({ homeDir: join(dir, 'sa') })
  const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
  const adapter = new InMemoryExecutorAdapter()
  try {
    const [wt] = domain.submit({
      opId: 'inv10-hb',
      workspace: repoDir,
      channel: { surface: 'codex-cli', clientSessionId: 'win-10' },
      message: 'hb',
      tasks: [{ title: 'hb-task', instructions: 'only typo', mode: 'live_read', role: 'worker' }],
    })
    const prep = domain.beginLaunch(wt!.id)!
    const h = await adapter.startAssignment(prep.ctx, prep.roleModel)
    domain.confirmLaunch({ ticketId: wt!.id, assignmentId: prep.ctx.assignmentId, generation: 1, launchAttemptId: prep.ctx.launchAttemptId, handle: h })
    domain.subscribeThread({ opId: 'inv10-sub', ticketId: wt!.id, thread: 'github:org/repo#99' })
    const ing = domain.ingestEvent({
      opId: 'inv10-evt',
      source: 'github',
      thread: 'github:org/repo#99',
      workspace: repoDir,
      text: 'refactor auth',
      human: true,
    })
    const evtId = ing.eventRef.slice('event:'.length)
    cases += 1
    let wrongGenRejected = false
    try {
      domain.handbackTrigger({ ticketId: wt!.id, assignmentId: prep.ctx.assignmentId, generation: 9, triggerRef: ing.eventRef, reason: 'bad' })
    } catch { wrongGenRejected = true }
    if (!wrongGenRejected) throw new Error('Invariant 10a violated: wrong generation handback accepted')

    cases += 1
    const hb = domain.handbackTrigger({ ticketId: wt!.id, assignmentId: prep.ctx.assignmentId, generation: 1, triggerRef: ing.eventRef, reason: 'out of scope' })
    if (!hb.queuedForEval || domain.isEventHandled(evtId)) {
      throw new Error('Invariant 10a violated: handback kept event_handled or did not queue eval')
    }
    cases += 1
    let dupRejected = false
    try {
      domain.handbackTrigger({ ticketId: wt!.id, assignmentId: prep.ctx.assignmentId, generation: 1, triggerRef: ing.eventRef, reason: 'dup' })
    } catch { dupRejected = true }
    if (!dupRejected) throw new Error('Invariant 10a violated: duplicate handback accepted')

    cases += 1
    const claimed = domain.submit({
      opId: 'inv10-reclaim',
      workspace: repoDir,
      channel: { surface: 'codex-cli', clientSessionId: 'win-10' },
      eventRef: ing.eventRef,
      message: 'new ticket',
      tasks: [{ title: 'auth-refactor', instructions: 'refactor', mode: 'live_read', role: 'worker' }],
    })
    if (claimed.length !== 1 || !domain.isEventHandled(evtId)) {
      throw new Error('Invariant 10a violated: re-claim via sa_submit failed after handback')
    }

    const fixturePath = resolve(repoRoot, 'verification/fixtures/codex-0.180.0-rollout.jsonl')
    const health = inspectTranscriptExecutionHealth(fixturePath)
    const anom = inspectTranscriptForAnomalies(fixturePath)
    cases += 1
    if (!health.shellExecuted || health.ptyErrorCount !== 0 || anom.fatalEnvErrors.length !== 0 || anom.writeToolCount !== 1) {
      throw new Error(`Invariant 10b violated: codex 0.180.0 fixture parsed wrongly: ${JSON.stringify({ health, anom })}`)
    }
    const declOnly = join(dir, 'decl-only.jsonl')
    writeFileSync(declOnly, `${readFileSync(fixturePath, 'utf8').trim().split('\n').slice(0, 3).join('\n')}\n`)
    cases += 1
    if (inspectTranscriptExecutionHealth(declOnly).shellExecuted) {
      throw new Error('Invariant 10b violated: additional_tools declaration falsely flagged shellExecuted=true')
    }

    const hook = createWatchdogSemanticDiagnoseHook({
      domain,
      paths,
      invoker: async () => ({
        text: JSON.stringify({ verdict: 'looping', confidence: 'high', evidence: 'bad', suggestedAction: 'pause', userMessage: 'stop' }),
        requestedModel: 'gpt-6.2-sol',
        confirmedModel: 'other-model',
        runtimeModelConfirmed: false,
        modelMismatch: true,
        modelEvidenceSource: 'codex_event',
        hostSessionId: 'inv10-wd',
      }),
    })
    const outboxBefore = domain.store.listOutbox('pending').length
    const wdRes = await hook({
      ticketId: wt!.id,
      assignmentId: prep.ctx.assignmentId,
      generation: 1,
      poolKey: 'codex-cli',
      role: 'watchdog',
      accessMode: 'live_read',
      workspaceDir: repoDir,
      roleModel: { model: 'gpt-6.2-sol' },
      reason: 'suspect',
      fingerprint: 'inv10-fp',
    })
    cases += 1
    if (wdRes.autoStopRecommended || domain.store.listOutbox('pending').length !== outboxBefore) {
      throw new Error('Invariant 10c violated: modelMismatch diagnosis emitted advisory or autoStopRecommended')
    }
    cases += 1
    const proj = reconcileRouterTurnModelStatus({
      host: 'codex-cli',
      requestedModel: 'gpt-6.2-sol',
      requestedEffort: 'low',
      priorStatus: null,
      configEvidenceSource: 'codex_thread_start',
      verdict: { ok: false, mismatch: false, unconfirmed: true, hasRuntimeRecords: false, confirmedModel: null, evidenceSource: 'codex_thread_start', evidenceAt: null, runtimeVerified: false },
    })
    if (!proj.status.modelUnconfirmed || proj.status.runtimeModelConfirmed) {
      throw new Error('Invariant 10c violated: missing runtime records falsely marked confirmed')
    }
  } finally {
    domain.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

async function checkDeliveryStageDraftWatchdogAndReceiptIntegrityInvariant(): Promise<number> {
  let cases = 0
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-inv11-')))
  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
  git('add', 'README.md')
  git('-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-m', 'init')
  const paths = resolvePaths({ homeDir: join(dir, 'home') })
  ensurePaths(paths)
  const wm = new WorkspaceManager({ paths })
  let nowMs = Date.parse('2026-12-26T00:00:00.000Z')
  const domain = new Domain({
    dbPath: paths.dbPath,
    settings: INVARIANT_SETTINGS,
    workspaces: wm,
    clock: () => new Date(nowMs).toISOString(),
  })
  const makeAliveAdapter = (adapter: 'agy-cli' | 'codex-app-server', modelId?: string): HostWorkerAdapter => ({
    adapter,
    capabilities: { canSteerInFlight: false, canDeliverWhenIdle: true, canStopHard: true, canResume: false, canCollectMissedResult: false, supportsAttentionBridge: true, isolation: 'process_group', canEnforceReadOnly: true },
    async startAssignment(ctx) {
      return {
        adapter,
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        hostSessionId: `${adapter}-${ctx.ticketId}-g${ctx.generation}`,
        hostTurnId: `turn-${ctx.generation}`,
        ...(modelId ? { confirmedModel: modelId, runtimeModelConfirmed: true, modelEvidenceSource: adapter === 'codex-app-server' ? 'codex_rollout' as const : 'agy_transcript' as const } : {}),
      }
    },
    async deliverInput(handle, batch) { return { attemptId: batch[0]?.attemptId ?? 'a', accepted: true, ...(handle.hostTurnId ? { hostTurnId: handle.hostTurnId } : {}) } },
    async requestStop() {},
    async confirmQuiescence() { return { quiescent: true, unknown: false, reason: 'ok' } },
    async probeQuiescenceOnce() { return { quiescent: true, unknown: false, reason: 'ok' } },
  })
  try {
    const cAdapter = makeAliveAdapter('codex-app-server', 'gpt-wrong')
    const aAdapter = makeAliveAdapter('agy-cli', 'gemini-wrong')
    const [tc] = domain.submit({ opId: 'i11-c', workspace: repo, channel: { surface: 'codex-cli', clientSessionId: 'c1' }, message: 'c', tasks: [{ title: 'c', instructions: 'i', mode: 'live_read', role: 'worker', model: 'gpt-6.2-sol' }] })
    const [ta] = domain.submit({ opId: 'i11-a', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'a1' }, message: 'a', tasks: [{ title: 'a', instructions: 'i', mode: 'live_read', role: 'worker', model: 'gemini-4-neon-high' }] })
    await domain.dispatchLaunches({ 'codex-app-server': cAdapter, 'agy-cli': aAdapter })
    for (const [t, ad, txt, surface, sid] of [[tc!, cAdapter, 'Codex full analysis', 'codex-cli', 'c1'], [ta!, aAdapter, 'AGY full analysis', 'agy-cli', 'a1']] as const) {
      const h = domain.store.getWorkerHandle(domain.get(t.id)!.assignmentId!)!
      const rep = { assignmentId: h.assignmentId, generation: h.generation, requirementsVersion: 1, summary: txt, accepted: true, evidence: [] }
      const res = await domain.finishVerification(domain.prepareVerification(t.id, rep), rep, { [ad.adapter]: ad })
      if (res.status !== 'failed' || res.deliveryStage !== 'aborted') throw new Error(`Invariant 11a violated: unexpected status/stage ${res.status}/${res.deliveryStage}`)
      const draft = domain.read(`report-draft:${t.id}`, { scope: { channel: { surface, clientSessionId: sid }, workspace: repo } })
      if (!JSON.stringify(draft).includes(txt)) throw new Error(`Invariant 11a violated: ${ad.adapter} lost report.summary on model mismatch`)
      cases += 1
    }

    const cleanA = makeAliveAdapter('agy-cli')
    const [tw] = domain.submit({ opId: 'i11-w', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'w1' }, message: 'w', tasks: [{ title: 'w', instructions: 'i', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }] })
    await domain.dispatchLaunches({ 'agy-cli': cleanA })
    const wh = domain.store.getWorkerHandle(domain.get(tw!.id)!.assignmentId!)!
    domain.raiseAttention({ id: tw!.id, assignmentId: wh.assignmentId, generation: wh.generation, kind: 'approval', prompt: 'ok?', options: ['批准', '拒绝'] })
    if (domain.get(tw!.id)?.deliveryStage !== 'working') throw new Error('Invariant 11b violated: attention wait falsely marked verified')
    cases += 1
    domain.resolveAttention({ opId: 'i11-att', attentionId: domain.store.getPendingAttentionForTicket(tw!.id)!.id, allow: true })
    await domain.dispatchDeliveries({ 'agy-cli': cleanA })
    writeFileSync(join(wh.workspaceDir, 'UNMERGED.txt'), 'hi\n', 'utf8')
    execFileSync('git', ['-C', wh.workspaceDir, 'add', 'UNMERGED.txt'], { stdio: 'pipe' })
    execFileSync('git', ['-C', wh.workspaceDir, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-m', 'feat'], { stdio: 'pipe' })
    writeFileSync(join(repo, 'README.md'), 'dirty\n', 'utf8')
    const wr = { assignmentId: wh.assignmentId, generation: wh.generation, requirementsVersion: 1, summary: 'done', accepted: true, evidence: [] }
    const wDone = await domain.finishVerification(domain.prepareVerification(tw!.id, wr, { preflightIsolatedWrite: true }), wr, { 'agy-cli': cleanA })
    if (wDone.status !== 'completed' || wDone.deliveryStage !== 'committed_unmerged') throw new Error(`Invariant 11b violated: unmerged commit reported ${wDone.deliveryStage}`)
    cases += 1

    const [tr] = domain.submit({ opId: 'i11-r', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'r1' }, message: 'r', tasks: [{ title: 'r', instructions: 'i', mode: 'live_read', role: 'worker' }] })
    await domain.dispatchLaunches({ 'agy-cli': cleanA })
    const rh = domain.store.getWorkerHandle(domain.get(tr!.id)!.assignmentId!)!
    for (let i = 0; i < 5; i++) domain.progress(tr!.id, { assignmentId: rh.assignmentId, generation: rh.generation, checkpoint: 'same', evidence: [] })
    const anom = detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 600_000, hasDiagnoseHook: true }, domain.store.getTicketIndex(tr!.id)!, rh, nowMs)
    if (anom?.kind !== 'semantic_repeated_progress' || anom.autoStop !== true) throw new Error('Invariant 11c violated: 5x identical progress did not force autoStop')
    cases += 1
    const busyA: HostWorkerAdapter = {
      ...cleanA,
      async probeQuiescenceOnce() { return { quiescent: false, unknown: false, reason: 'busy' } },
      async confirmQuiescence() { return { quiescent: false, unknown: false, reason: 'busy' } },
    }
    nowMs += 40 * 60_000
    const wd = new Watchdog({ domain, adapters: { 'agy-cli': busyA }, hardTimeoutMs: 1_000, diagnose: async () => ({ summary: 'loop', recommendation: 'pause', autoStopRecommended: true }), wakeTimeProvider: () => null, clock: () => new Date(nowMs).toISOString(), clockMs: () => nowMs })
    await wd.inspectOnce()
    if (domain.get(tr!.id)?.stopTarget !== 'paused' || !domain.store.listOutbox('pending').some(o => o.text.includes('Watchdog'))) {
      throw new Error('Invariant 11c violated: needs_reconcile + autoStopRecommended deadlocked or dropped alert')
    }
    cases += 1

    for (const blk of ['```py\nx  =  1  # T-36\n```', '~~~sh\necho   "T-99"\n~~~']) {
      const out = formatReceiptBody(`前置 (T-36)\n${blk}\n后置 T-36`, '标题').text
      if (!out.includes(blk)) throw new Error(`Invariant 11d violated: fenced code block mutated: ${out}`)
      cases += 1
    }
    if (classifyFailureReason('实际推理模型 a 与要求模型 b 不一致') !== 'model_unconfirmed') throw new Error('Invariant 11d violated: Chinese mismatch misclassified')
    if (!isLostReadOnlyResult({ accessMode: 'live_read', reasonClass: 'model_unconfirmed', latestReportId: null, hasReportDraft: false })) throw new Error('Invariant 11d violated: lost read-only result missed')
    if (computeNonCachedTokens({ totalTokens: 100, inputTokens: 80, cachedInputTokens: 50, outputTokens: 20 }) !== 50) throw new Error('Invariant 11d violated: nonCachedTokens wrong')
    cases += 3

    const e2eSrc = readFileSync(join(repoRoot, 'verification/e2e.ts'), 'utf8')
    const { readdirSync } = await import('node:fs')
    const missing = readdirSync(join(repoRoot, 'verification')).filter(f => f.endsWith('.test.ts') && !e2eSrc.includes(`./${f}`))
    if (missing.length > 0) throw new Error(`Invariant 11e violated: e2e.ts missing ${missing.join(', ')}`)
    cases += 1

    const zeroLocal = buildLocalDeliveryRecord({ fastForwardedLocal: false, branchName: 'feat/z', baseCommit: 'aaa', wtCommit: 'aaa', at: new Date(nowMs).toISOString() })
    if (zeroLocal.merged !== false || zeroLocal.noNewCommit !== true) throw new Error('Invariant 11f violated: zero-commit local_delivery double negation')
    if (deriveCompletedDeliveryStage({ accessMode: 'write', gitDeliveryMode: 'local_only', isolateWorktree: true, latestReportId: 'r1', reportAccepted: true, hasWorktree: true, worktreeBaseCommit: 'aaa', localDelivery: zeroLocal }) !== 'delivery_unconfirmed') {
      throw new Error('Invariant 11f violated: zero-commit local_delivery reported delivered')
    }
    if (deriveCompletedDeliveryStage({ accessMode: 'write', gitDeliveryMode: 'local_only', isolateWorktree: true, latestReportId: 'r1', reportAccepted: true, reportSummary: '独立工作树未产生新提交', hasWorktree: false }) !== 'delivery_unconfirmed') {
      throw new Error('Invariant 11f violated: historical zero-commit reported delivered')
    }
    if (deriveCompletedDeliveryStage({ accessMode: 'write', gitDeliveryMode: 'local_only', isolateWorktree: true, latestReportId: 'r1', reportAccepted: true, reportSummary: '已完成\n\n> 已快进合入主工作区分支 main (9aaa36f)', hasWorktree: false, workspaceInspection: { commit: '9aaa36f9e1e257687ce0698188c3f986619e6f0e', baseCommit: '20a705d138e00952d5bf400cd07306aa0ec6a0ef' } }) !== 'delivered') {
      throw new Error('Invariant 11f violated: historical merged commit misclassified')
    }
    cases += 4

    const sqlRepo = join(dir, 'sql-repo')
    mkdirSync(sqlRepo, { recursive: true })
    execFileSync('git', ['-C', sqlRepo, 'init', '-b', 'main'], { stdio: 'pipe' })
    writeFileSync(join(sqlRepo, 'README.md'), 'clean\n', 'utf8')
    execFileSync('git', ['-C', sqlRepo, 'add', 'README.md'], { stdio: 'pipe' })
    execFileSync('git', ['-C', sqlRepo, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'], { stdio: 'pipe' })
    const [tSql] = domain.submit({ opId: 'i11-sql', workspace: sqlRepo, channel: { surface: 'agy-cli', clientSessionId: 'sql1' }, message: 'sql', tasks: [{ title: 'sql', instructions: 'i', mode: 'write', role: 'worker', isolateWorktree: false }] })
    const idx0 = domain.store.getTicketIndex(tSql!.id)!
    domain.store.updateTicketIndex({ ...idx0, poolKey: 'codex-cli', repoCommonDir: '/tmp/common', isolateWorktree: true })
    const idx1 = domain.store.getTicketIndex(tSql!.id)!
    if (idx1.poolKey !== 'codex-cli' || idx1.repoCommonDir !== '/tmp/common' || idx1.isolateWorktree !== true) {
      throw new Error('Invariant 11g violated: Store.updateTicketIndex dropped poolKey/repoCommonDir/isolateWorktree')
    }
    domain.store.updateTicketIndex({ ...idx1, poolKey: 'agy-cli', repoCommonDir: idx0.repoCommonDir, isolateWorktree: false })
    const oldIso = '2026-12-01T00:00:00.000Z'
    domain.store.upsertRouterSession({ surface: 'agy-cli', clientSessionId: 'i11-stale', workspaceDir: repo, status: 'idle', transcriptPath: null, title: 's', baselineUsage: null, tokenUsage: null, createdAt: oldIso, updatedAt: oldIso })
    domain.store.archiveStaleRouterSessions(1)
    domain.store.upsertRouterSession({ surface: 'agy-cli', clientSessionId: 'i11-stale', workspaceDir: repo, status: 'active', transcriptPath: null, title: 's', baselineUsage: null, tokenUsage: null, createdAt: oldIso, updatedAt: new Date(nowMs).toISOString() })
    if (!domain.store.listRouterSessions().some(s => s.clientSessionId === 'i11-stale')) {
      throw new Error('Invariant 11g violated: Store.upsertRouterSession failed to clear archived_at')
    }
    await domain.dispatchLaunches({ 'agy-cli': cleanA })
    const sh = domain.store.getWorkerHandle(domain.get(tSql!.id)!.assignmentId!)!
    const aDeny = domain.raiseAttention({ id: tSql!.id, assignmentId: sh.assignmentId, generation: sh.generation, kind: 'approval', prompt: 'deny?', options: ['ok', 'no'] })
    domain.resolveAttention({ opId: 'i11-deny', attentionId: aDeny.id, allow: false })
    const aQ = domain.raiseAttention({ id: tSql!.id, assignmentId: sh.assignmentId, generation: sh.generation, kind: 'question', prompt: 'q?', options: ['no'] })
    domain.resolveAttention({ opId: 'i11-q', attentionId: aQ.id, allow: false, reply: '忽略' })
    const aW = domain.raiseAttention({ id: tSql!.id, assignmentId: sh.assignmentId, generation: sh.generation, kind: 'approval', prompt: 'w?', options: ['ok', 'no'] })
    domain.store.saveAttention({ ...aW, status: 'withdrawn', response: { allow: false, reply: 'withdrawn' }, resolvedAt: new Date(nowMs).toISOString() })
    const rep = generateLedgerReport({ dbPath: paths.dbPath, since: 'all' })
    if (rep.approvals.deniedOrExpiredCount !== 1) {
      throw new Error(`Invariant 11g violated: report denied=${rep.approvals.deniedOrExpiredCount}`)
    }
    const directDb = join(dir, 'direct.sqlite')
    const directDomain = new Domain({ dbPath: directDb, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    try {
      directDomain.submit({ opId: 'i11-direct', workspace: sqlRepo, channel: { surface: 'agy-cli', clientSessionId: 'd1' }, message: 'd', tasks: [{ title: 'd', instructions: 'i', mode: 'write', role: 'worker', isolateWorktree: false }] })
      await directDomain.dispatchLaunches({ 'agy-cli': cleanA })
      const directRep = generateLedgerReport({ dbPath: directDb, since: 'all' })
      if (directRep.mainDirWrites !== 1) {
        throw new Error(`Invariant 11g violated: direct mainDirWrites=${directRep.mainDirWrites}`)
      }
    } finally {
      directDomain.close()
    }
    cases += 4

    const emptyCanaryHome = join(dir, 'empty-canary')
    mkdirSync(emptyCanaryHome, { recursive: true })
    const badCanary = await runCanarySuite({
      homeDir: emptyCanaryHome,
      surface: 'agy-cli',
      verifyRealExecution: true,
      drainOutbox: async () => 0,
      caller: { callTool: async n => n === 'sa_submit' ? { tickets: [{ id: 'T-1' }] } : n === 'sa_status' ? { tickets: [{ id: 'T-1', status: 'completed' }] } : {} },
    })
    if (badCanary.ok || badCanary.checks.find(c => c.id === 'readonly')?.ok !== false || badCanary.checks.find(c => c.id === 'isolated_write')?.ok !== false) {
      throw new Error('Invariant 11h violated: canary failed open without sqlite DB')
    }
    cases += 1
  } finally {
    domain.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

const c1 = checkSubmodelLockInvariant()
const c2 = await checkWriteLeaseQuiescenceInvariant()
const c3 = await checkApprovalAndTakeoverFastPathInvariant()
const c4 = await checkGenerationBoundaryInvariant()
const c5 = await checkTimeoutMarginAndConcurrentLandingInvariant()
const c6 = checkPathAndCredentialIsolationInvariant()
const c7 = await checkReceiptHygieneAndMigrationExemptionInvariant()
const c8 = await checkRouterRotationContinuityAndControlSafetyInvariant()
const c9 = await checkReportAdmissionReferenceAndReconcileIdempotencyInvariant()
const c10 = await checkHandbackTranscriptHealthAndWatchdogProofInvariant()
async function checkCrossModuleDeliveryReadinessAndDeployClosureInvariant(): Promise<number> {
  let cases = 0
  for (const reportAccepted of [undefined, false, true] as const) {
    for (const merged of [undefined, false, true] as const) {
      const stage = deriveCompletedDeliveryStage({
        accessMode: 'write',
        gitDeliveryMode: 'local_only',
        isolateWorktree: true,
        latestReportId: 'r-m',
        reportAccepted,
        hasWorktree: true,
        worktreeBaseCommit: 'aaa',
        localDelivery: { commit: 'bbb', baseCommit: 'aaa', ...(merged !== undefined ? { merged } : {}) },
      })
      const expected = reportAccepted !== true
        ? 'delivery_unconfirmed'
        : merged === true
          ? 'delivered'
          : merged === false
            ? 'committed_unmerged'
            : 'delivery_unconfirmed'
      if (stage !== expected) {
        throw new Error(`Invariant 12a violated: accepted=${String(reportAccepted)} merged=${String(merged)} got=${stage} want=${expected}`)
      }
      cases += 1
    }
  }
  const spoof = deriveCompletedDeliveryStage({
    accessMode: 'write',
    gitDeliveryMode: 'local_only',
    isolateWorktree: true,
    latestReportId: 'r-s',
    reportAccepted: true,
    reportSummary: '已快进合入主工作区分支 main (9aaa36f9e1e2)',
    hasWorktree: false,
  })
  if (spoof !== 'delivery_unconfirmed') throw new Error(`Invariant 12a violated: spoofed text got=${spoof}`)
  cases += 1

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-inv12-')))
  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  git('config', 'user.email', 'inv@example.invalid')
  git('config', 'user.name', 'Inv')
  writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
  git('add', 'README.md')
  git('commit', '-m', 'init')
  const commitIn = (ws: string, f: string) => {
    writeFileSync(join(ws, f), `${f}\n`, 'utf8')
    execFileSync('git', ['-C', ws, 'add', f], { stdio: 'pipe' })
    execFileSync('git', ['-C', ws, '-c', 'user.email=inv@example.invalid', '-c', 'user.name=Inv', 'commit', '-m', f], { stdio: 'pipe' })
  }
  const fakeAdapter: HostWorkerAdapter = {
    adapter: 'agy-cli',
    capabilities: { canSteerInFlight: false, canDeliverWhenIdle: true, canStopHard: true, canResume: false, canCollectMissedResult: false, supportsAttentionBridge: true, isolation: 'process_group', canEnforceReadOnly: true },
    async startAssignment(ctx) { return { adapter: 'agy-cli', assignmentId: ctx.assignmentId, generation: ctx.generation, hostSessionId: `s-${ctx.ticketId}-g${ctx.generation}`, hostTurnId: `t-${ctx.generation}` } },
    async deliverInput(h, batch) { return { attemptId: batch[0]?.attemptId ?? 'ack', accepted: true, ...(h.hostTurnId ? { hostTurnId: h.hostTurnId } : {}) } },
    async requestStop() {},
    async confirmQuiescence() { return { quiescent: true, unknown: false, reason: 'inv12' } },
    async probeQuiescenceOnce() { return { quiescent: true, unknown: false, reason: 'inv12' } },
  }
  const paths = resolvePaths({ homeDir: join(dir, 'home') })
  ensurePaths(paths)
  const server = new CoordinatorServer({ paths, port: 0, watchdogIntervalMs: null, notificationsEnabled: false, adapters: { 'agy-cli': fakeAdapter } })
  await server.start()
  try {
    const d = server.domain
    const [p] = d.submit({ opId: 'i12-p', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'i12-c' }, message: 'p', tasks: [{ title: 'p', instructions: 'i', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }] })
    const c = d.spawnChildTicket({ opId: 'i12-child', parentTicketId: p!.id, title: 'c', instructions: 'i', mode: 'write', isolateWorktree: true, gitDeliveryMode: 'local_only' })
    writeFileSync(join(repo, 'DIRTY.tmp'), 'dirty\n', 'utf8')
    await d.dispatchLaunches({ 'agy-cli': fakeAdapter })
    const pc = d.get(p!.id)!; const ph = d.store.getWorkerHandle(pc.assignmentId!)!
    const cc = d.get(c.id)!; const ch = d.store.getWorkerHandle(cc.assignmentId!)!
    commitIn(ch.workspaceDir, 'c.txt')
    const cDone = await d.complete(c.id, { assignmentId: ch.assignmentId, generation: ch.generation, requirementsVersion: 1, summary: 'c', accepted: true }, fakeAdapter)
    if (cDone.deliveryStage !== 'committed_unmerged') throw new Error('Invariant 12b violated: child should be committed_unmerged')
    commitIn(ph.workspaceDir, 'p.txt')
    const pDone = await d.complete(p!.id, { assignmentId: ph.assignmentId, generation: ph.generation, requirementsVersion: 1, summary: 'p', accepted: true }, fakeAdapter)
    if (pDone.status !== 'needs_reconcile') throw new Error(`Invariant 12b violated: parent completed with unmerged child (${pDone.status})`)
    cases += 1

    const [pt] = d.submit({ opId: 'i12-pt', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'i12-t' }, message: 'pt', tasks: [{ title: 'pt', instructions: 'i', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }] })
    d.subscribeThread({ opId: 'i12-sub', ticketId: pt!.id, thread: 'github:pr-12' })
    const ct = d.spawnChildTicket({ opId: 'i12-ct', parentTicketId: pt!.id, title: 'ct', instructions: 'i', mode: 'write', isolateWorktree: true, gitDeliveryMode: 'local_only' })
    await d.dispatchLaunches({ 'agy-cli': fakeAdapter })
    const ptc = d.get(pt!.id)!; const pth = d.store.getWorkerHandle(ptc.assignmentId!)!
    const ctc = d.get(ct.id)!; const cth = d.store.getWorkerHandle(ctc.assignmentId!)!
    commitIn(cth.workspaceDir, 'ct.txt')
    await d.complete(ct.id, { assignmentId: cth.assignmentId, generation: cth.generation, requirementsVersion: 1, summary: 'ct', accepted: true }, fakeAdapter)
    commitIn(pth.workspaceDir, 'pt.txt')
    await d.complete(pt!.id, { assignmentId: pth.assignmentId, generation: pth.generation, requirementsVersion: 1, summary: 'pt', accepted: true }, fakeAdapter)
    let threadBlocked = false
    try { d.threadClosed({ opId: 'i12-close', thread: 'github:pr-12', outcome: 'merged', at: new Date().toISOString() }) } catch { threadBlocked = true }
    if (!threadBlocked) throw new Error('Invariant 12b violated: threadClosed allowed unmerged child')
    cases += 1

    const [up, dw] = d.submit({
      opId: 'i12-dep', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'i12-dep-s' }, message: 'dep',
      tasks: [
        { key: 'u', title: 'u', instructions: 'i', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' },
        { title: 'dw', instructions: 'i', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only', dependencies: ['u'] },
      ],
    })
    await d.dispatchLaunches({ 'agy-cli': fakeAdapter })
    const upc = d.get(up!.id)!; const uph = d.store.getWorkerHandle(upc.assignmentId!)!
    commitIn(uph.workspaceDir, 'u.txt')
    await d.complete(up!.id, { assignmentId: uph.assignmentId, generation: uph.generation, requirementsVersion: 1, summary: 'u', accepted: true }, fakeAdapter)
    const tick = await d.dispatchTick({ 'agy-cli': fakeAdapter })
    if (tick.launched.length > 0 || d.dependenciesCurrent(dw!.id)) throw new Error('Invariant 12c violated: downstream launched on unmerged upstream')
    const post = async (method: string, params: unknown, sid?: string) => fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${server.authToken}`, 'Content-Type': 'application/json', 'x-super-agent-workspace': repo, 'x-super-agent-surface': 'agy-cli', 'x-super-agent-client-session': 'i12-dep-s', ...(sid ? { 'Mcp-Session-Id': sid } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const sid = (await post('initialize', {})).headers.get('mcp-session-id')!
    const wr = await (await post('tools/call', { name: 'sa_wait', arguments: { ticketIds: [dw!.id], timeoutMs: 1500 } }, sid)).json() as { result?: { structuredContent?: { wokenBy?: string } } }
    if (wr.result?.structuredContent?.wokenBy !== 'blocked') throw new Error(`Invariant 12c violated: sa_wait wokenBy=${String(wr.result?.structuredContent?.wokenBy)}`)
    cases += 1

    for (const mode of ['unconfirmed', 'unmerged', 'delivered'] as const) {
      const mRepo = join(dir, `r-${mode}`)
      mkdirSync(mRepo, { recursive: true })
      execFileSync('git', ['-C', mRepo, 'init', '-b', 'main'], { stdio: 'pipe' })
      execFileSync('git', ['-C', mRepo, 'config', 'user.email', 'inv@example.invalid'], { stdio: 'pipe' })
      execFileSync('git', ['-C', mRepo, 'config', 'user.name', 'Inv'], { stdio: 'pipe' })
      writeFileSync(join(mRepo, 'README.md'), 'init\n', 'utf8')
      execFileSync('git', ['-C', mRepo, 'add', 'README.md'], { stdio: 'pipe' })
      execFileSync('git', ['-C', mRepo, 'commit', '-m', 'init'], { stdio: 'pipe' })
      if (mode === 'unmerged') writeFileSync(join(mRepo, 'D.tmp'), 'd\n', 'utf8')
      const mp = resolvePaths({ homeDir: join(dir, `h-${mode}`) })
      ensurePaths(mp)
      const md = new Domain({ dbPath: mp.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS, workspaces: new WorkspaceManager({ paths: mp }) })
      const tids: string[] = []
      try {
        for (let i = 0; i < 10; i++) {
          const [t] = md.submit({ opId: `${mode}-${i}`, workspace: mRepo, channel: { surface: 'agy-cli', clientSessionId: `ms-${mode}` }, message: 'm', tasks: [{ title: `t-${i}`, instructions: 'i', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }] })
          tids.push(t!.id)
          await md.dispatchLaunches({ 'agy-cli': fakeAdapter })
          const cur = md.get(t!.id)!; const h = md.store.getWorkerHandle(cur.assignmentId!)!
          commitIn(h.workspaceDir, `f-${i}.txt`)
          await md.complete(t!.id, { assignmentId: h.assignmentId, generation: h.generation, requirementsVersion: 1, summary: 'ok', accepted: true }, fakeAdapter)
        }
      } finally { md.close() }
      if (mode === 'unconfirmed') {
        const db = new DatabaseSync(mp.dbPath)
        try { for (const tid of tids) db.prepare("DELETE FROM sa_aggregate WHERE kind='local_delivery' AND id=?").run(tid) } finally { db.close() }
      }
      const rep = generateLedgerReport({ dbPath: mp.dbPath, since: 'all' })
      const expectStatus = mode === 'delivered' ? 'pass' : 'fail'
      if (rep.readinessGate.status !== expectStatus) throw new Error(`Invariant 12d violated: mode=${mode} readiness=${rep.readinessGate.status} want=${expectStatus}`)
      cases += 1
    }

    const emptyCanary = join(dir, 'empty-c12')
    mkdirSync(emptyCanary, { recursive: true })
    const cRes = await runCanarySuite({
      homeDir: emptyCanary,
      surface: 'agy-cli',
      verifyRealExecution: true,
      drainOutbox: async () => 0,
      caller: { callTool: async n => n === 'sa_submit' ? { tickets: [{ id: 'T-1' }] } : n === 'sa_status' ? { tickets: [{ id: 'T-1', status: 'completed', deliveryStage: 'delivered' }] } : {} },
    })
    if (cRes.checks.find(x => x.id === 'outbox_drain')?.ok !== false) throw new Error('Invariant 12e violated: missing-db outbox_drain did not fail')
    const depRepo = join(dir, 'dep-r12')
    mkdirSync(depRepo, { recursive: true })
    execFileSync('git', ['-C', depRepo, 'init', '-b', 'main'], { stdio: 'pipe' })
    execFileSync('git', ['-C', depRepo, 'config', 'user.email', 'inv@example.invalid'], { stdio: 'pipe' })
    execFileSync('git', ['-C', depRepo, 'config', 'user.name', 'Inv'], { stdio: 'pipe' })
    writeFileSync(join(depRepo, 'a.txt'), 'v1\n', 'utf8')
    execFileSync('git', ['-C', depRepo, 'add', 'a.txt'], { stdio: 'pipe' })
    execFileSync('git', ['-C', depRepo, 'commit', '-m', 'v1'], { stdio: 'pipe' })
    const sha1 = execFileSync('git', ['-C', depRepo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    commitIn(depRepo, 'v2.txt')
    const sha2 = execFileSync('git', ['-C', depRepo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    let servedSha = sha1
    const srv = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, buildInfo: { gitSha: servedSha } })) })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    try {
      const hp = (srv.address() as { port: number }).port
      const dr = join(dir, 'rel12'); const dp = resolvePaths({ homeDir: join(dir, 'dh12') }); const pl = join(dir, 'pl12')
      const r1 = await deployRelease({ sourceRepoDir: depRepo, ref: sha1, releasesRoot: dr, paths: dp, plistDir: pl, loadLaunchd: false, skipChecks: true, skipInstall: true, healthPort: hp, healthTimeoutMs: 500, restartFn: async ({ gitSha }) => { if (gitSha) servedSha = gitSha } })
      const r2 = await deployRelease({ sourceRepoDir: depRepo, ref: sha2, releasesRoot: dr, paths: dp, plistDir: pl, loadLaunchd: false, skipChecks: true, skipInstall: true, healthPort: hp, healthTimeoutMs: 500, restartFn: async ({ gitSha }) => { if (gitSha) servedSha = gitSha }, canaryFn: async () => { throw new Error('boom') } })
      if (!r1.ok || r2.ok || !r2.rolledBack || r2.canaryOk !== false || servedSha !== sha1) {
        throw new Error(`Invariant 12e violated: deploy rollback r1=${r1.ok} r2=${JSON.stringify({ ok: r2.ok, rolledBack: r2.rolledBack, canaryOk: r2.canaryOk, servedSha })}`)
      }
      cases += 1
    } finally {
      await new Promise<void>(r => srv.close(() => r()))
    }

    const lsRepo = join(dir, 'ls-r12f')
    mkdirSync(lsRepo, { recursive: true })
    execFileSync('git', ['-C', lsRepo, 'init', '-b', 'main'], { stdio: 'pipe' })
    execFileSync('git', ['-C', lsRepo, 'config', 'user.email', 'inv@example.invalid'], { stdio: 'pipe' })
    execFileSync('git', ['-C', lsRepo, 'config', 'user.name', 'Inv'], { stdio: 'pipe' })
    writeFileSync(join(lsRepo, 'README.md'), 'init\n', 'utf8')
    execFileSync('git', ['-C', lsRepo, 'add', 'README.md'], { stdio: 'pipe' })
    execFileSync('git', ['-C', lsRepo, 'commit', '-m', 'init'], { stdio: 'pipe' })
    const lsSettingsPath = join(dir, 'ls-settings.json')
    writeFileSync(lsSettingsPath, JSON.stringify({ sources: { enabled: true, local: LOCAL_SOURCE_KINDS.map(kind => ({ kind, instance: 'i.invalid', account: 'team', workspace: lsRepo, allowedAuthors: ['user'], precheck: false })) } }), 'utf8')
    const lsDb = join(dir, 'ls12f.sqlite')
    const lsDomain = new Domain({ dbPath: lsDb, settings: loadHostRoutingSettings(lsSettingsPath) })
    try {
      const mail = { source: 'email', actorId: 'user', instance: 'i.invalid', account: 'team', workspace: lsRepo, eventId: 'e12', thread: 't12', text: 'check' }
      const rc = ingestLocalSource(lsDomain, mail)!
      const [lt] = lsDomain.submit({ opId: 'i12f-ls', workspace: lsRepo, channel: { surface: 'agy-cli', clientSessionId: 'i12f-s' }, eventRef: rc.eventRef, message: 'check', tasks: [{ title: '核实', instructions: '核实', role: 'reviewer', mode: 'live_read' }] })
      await lsDomain.dispatchLaunches({ 'agy-cli': fakeAdapter })
      const lc = lsDomain.get(lt!.id)!; const lh = lsDomain.store.getWorkerHandle(lc.assignmentId!)!
      await lsDomain.complete(lt!.id, { assignmentId: lh.assignmentId, generation: lh.generation, requirementsVersion: 1, accepted: true, summary: '已核实' }, fakeAdapter)
      if (!ingestLocalSource(lsDomain, { ...mail, draftFor: lt!.id })?.draft) throw new Error('Invariant 12f violated: delivered draft blocked')
      const repId = lsDomain.get(lt!.id)!.refs.report!.slice('report:'.length)
      const rawDb = new DatabaseSync(lsDb)
      try { rawDb.prepare("DELETE FROM sa_aggregate WHERE kind='report' AND id=?").run(repId) } finally { rawDb.close() }
      let draftBlocked = false
      try { ingestLocalSource(lsDomain, { ...mail, draftFor: lt!.id }) } catch { draftBlocked = true }
      if (!draftBlocked) throw new Error('Invariant 12f violated: unconfirmed draft allowed')
      cases += 1
    } finally { lsDomain.close() }

    const cNullHome = join(dir, 'cn12f')
    const cNullPaths = resolvePaths({ homeDir: cNullHome })
    ensurePaths(cNullPaths)
    const cNullDomain = new Domain({ dbPath: cNullPaths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS, workspaces: new WorkspaceManager({ paths: cNullPaths }) })
    try {
      const cNull = await runCanarySuite({
        homeDir: cNullHome, surface: 'agy-cli', sandboxRoot: dir, timeoutMs: 3000, pollIntervalMs: 20, verifyRealExecution: true,
        caller: {
          async callTool(n, a, sv, sid, ws) {
            if (n === 'sa_submit') {
              const tasks = a.tasks as Array<{ title: string; instructions: string; mode: 'live_read' | 'write'; role: 'worker' }>
              const sub = cNullDomain.submit({ opId: `cn-${Date.now()}-${Math.random()}`, workspace: ws, message: 'm', channel: { surface: sv, clientSessionId: sid }, tasks })
              await cNullDomain.dispatchLaunches({ 'agy-cli': fakeAdapter })
              const tid = sub[0]!.id; const cur = cNullDomain.get(tid)!; const h = cNullDomain.store.getWorkerHandle(cur.assignmentId!)!
              if (tasks[0]!.mode === 'write') commitIn(h.workspaceDir, 'CANARY_WRITE.txt')
              const trDir = join(cNullHome, 'agy-gemini-workers', `${h.assignmentId}-g${h.generation}`, 'antigravity-cli', 'brain', h.hostSessionId, '.system_generated', 'logs')
              mkdirSync(trDir, { recursive: true })
              writeFileSync(join(trDir, 'transcript.jsonl'), `${JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'cat CANARY.txt' } }] })}\n`, 'utf8')
              if (!tasks[0]!.title.includes('control')) await cNullDomain.complete(tid, { assignmentId: h.assignmentId, generation: h.generation, requirementsVersion: 1, summary: 'ok', accepted: true }, fakeAdapter)
              return { tickets: sub.map(t => ({ id: t.id })) }
            }
            if (n === 'sa_status') return { tickets: cNullDomain.list({ workspace: ws, surface: sv, includeArchived: true }).map(t => ({ id: t.id, status: t.title.includes('control') ? (t.status === 'pause_requested' ? 'paused' : t.status === 'cancel_requested' ? 'cancelled' : t.status) : t.status })) }
            if (n === 'sa_control') return cNullDomain.control({ opId: `cnc-${Date.now()}-${Math.random()}`, id: String(a.id), action: String(a.action) as 'pause' | 'cancel' | 'resume' }) as unknown as Record<string, unknown>
            return {}
          },
        },
      })
      if (cNull.checks.find(x => x.id === 'readonly')?.ok !== false || cNull.checks.find(x => x.id === 'isolated_write')?.ok !== false) {
        throw new Error('Invariant 12f violated: canary strict mode accepted null deliveryStage')
      }
      cases += 1
    } finally { cNullDomain.close() }

    const baseDoc = parseDoctorOutput({
      checkedAt: '2026-12-28T00:00:00.000Z', homeDir: '/tmp/h',
      daemon: { online: true, pid: 1, port: 43124, buildInfo: null, localGitSha: 'a', versionSkew: false },
      release: { releasesRoot: '/tmp/r', localReleaseMeta: null, launchdPlistPath: '/tmp/p', launchdWorkingDir: null, launchdPointsToRelease: true },
      hooks: { agyHooksPath: '/tmp/a', codexHooksPath: '/tmp/c', agyPointsToRelease: true, codexPointsToRelease: true, hookTargetSkew: false },
      settingsHealth: { settingsPath: '/tmp/s', agyCliWorkerRole: null, agyAppWorkerRole: null, hasTaskModels: false, agyAppModelUnspecified: false, issues: [] },
      hostCompatibility: { agyVersion: '1.6.4', supportedRange: '>=1.5.29 <1.7.0', supported: true, degradationMode: 'normal', reason: 'ok' },
    })
    if (!evaluateDoctorTechnicalHealth(baseDoc).ok) throw new Error('Invariant 12f violated: valid doctor rejected')
    const docFlips = [
      { ...baseDoc, daemon: { ...baseDoc.daemon, online: false } },
      { ...baseDoc, daemon: { ...baseDoc.daemon, versionSkew: true } },
      { ...baseDoc, hooks: { ...baseDoc.hooks, hookTargetSkew: true } },
      { ...baseDoc, hostCompatibility: { ...baseDoc.hostCompatibility, supported: false } },
      { ...baseDoc, settingsHealth: { ...baseDoc.settingsHealth, issues: ['err'] } },
    ]
    for (const flipped of docFlips) {
      if (evaluateDoctorTechnicalHealth(flipped).ok) throw new Error('Invariant 12f violated: flipped doctor health still ok')
      cases += 1
    }
    const baseGate = { totalTerminal: 10, totalCompleted: 10, totalVerifiedDeliveries: 10, totalUnconfirmedDeliveries: 0, mainDirWrites: 0, avgApprovalsPerTicket: 0, lostResults: 0, minSamples: 10, minCompletionRate: 0.8, minVerifiedDeliveryRate: 0.8, maxMainDirWrites: 0, maxAvgApprovalsPerTicket: 1 }
    if (!buildReadinessChecks(baseGate).every(c => c.passed)) throw new Error('Invariant 12f violated: valid readiness rejected')
    const gateFlips = [
      { ...baseGate, totalTerminal: 9 },
      { ...baseGate, totalCompleted: 7 },
      { ...baseGate, totalVerifiedDeliveries: 7 },
      { ...baseGate, totalUnconfirmedDeliveries: 1 },
      { ...baseGate, mainDirWrites: 1 },
      { ...baseGate, avgApprovalsPerTicket: 1.1 },
      { ...baseGate, lostResults: 1 },
    ]
    for (const flipped of gateFlips) {
      if (buildReadinessChecks(flipped).every(c => c.passed)) throw new Error('Invariant 12f violated: flipped readiness still passed')
      cases += 1
    }
  } finally {
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

const c11 = await checkDeliveryStageDraftWatchdogAndReceiptIntegrityInvariant()
const c12 = await checkCrossModuleDeliveryReadinessAndDeployClosureInvariant()
process.stdout.write(`${JSON.stringify({ ok: true, invariants: { submodelLock: c1, writeLeaseQuiescence: c2, approvalAndFastPath: c3, generationBoundary: c4, timeoutAndLanding: c5, pathAndCredentialIsolation: c6, receiptHygieneAndMigrationExemption: c7, routerRotationAndControlSafety: c8, reportAdmissionReferenceAndReconcileIdempotency: c9, handbackTranscriptHealthAndWatchdogProof: c10, deliveryStageDraftWatchdogAndReceiptIntegrity: c11, crossModuleDeliveryReadinessAndDeployClosure: c12 } })}\n`)
