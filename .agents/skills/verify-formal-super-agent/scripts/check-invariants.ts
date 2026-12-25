#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../../../../src/contracts.ts'
import { Domain } from '../../../../src/domain.ts'
import { CoordinatorServer } from '../../../../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../../../../verification/in-memory-adapter.ts'
import { evaluateAgyRuntimeEvidence, evaluateCompletionModelProof } from '../../../../src/model-proof.ts'
import { ensurePaths, resolvePaths } from '../../../../src/paths.ts'
import { buildResidentRouterPrompt } from '../../../../src/resident-router.ts'
import { getTicketMeta } from '../../../../src/subtasks.ts'
import { classifyApprovalOptionIntent } from '../../../../src/workspace-guard.ts'
import { WorkspaceManager } from '../../../../src/workspace-manager.ts'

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
  const denyCorpus = ['不批准。', '不批准', '不允许', '不同意', '拒绝', 'reject_once', 'deny_once', 'do not allow', '否']
  for (const text of denyCorpus) {
    cases += 1
    if (classifyApprovalOptionIntent(text) === 'allow') {
      throw new Error(`Invariant 3 violated: negative input ${JSON.stringify(text)} classified as allow`)
    }
  }
  const allowCorpus = ['批准。', '允许', 'allow_once']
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
        coord.domain.store.updateTicketIndex({ ...rowAfterFailed, status: 'paused', waitReason: 'p' })
      }
    } finally {
      await coord.stop()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return cases
}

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
    settings: DEFAULT_HOST_ROUTING_SETTINGS,
    workspaces,
    maxGateRetries: 2,
    landingGate: async ctx => (ctx.generation === 1 ? { passed: false, summary: 'gate-fail' } : { passed: true }),
  })
  const routes = ['resume', 'reconcile_retry', 'orphan_recover', 'gate_retry'] as const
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
      const usageTokens = route === 'orphan_recover' || route === 'gate_retry' ? 800 : 1500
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

const c1 = checkSubmodelLockInvariant()
const c2 = await checkWriteLeaseQuiescenceInvariant()
const c3 = await checkApprovalAndTakeoverFastPathInvariant()
const c4 = await checkGenerationBoundaryInvariant()
process.stdout.write(`${JSON.stringify({ ok: true, invariants: { submodelLock: c1, writeLeaseQuiescence: c2, approvalAndFastPath: c3, generationBoundary: c4 } })}\n`)
