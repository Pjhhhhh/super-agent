import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type WorkerHandle, type WorkerInput } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { formatOutboxReceipts } from '../src/hooks/coordinator-client.ts'
import { formatWorkerInputEnvelope } from '../src/input-evidence.ts'
import { formatInboxReceiptLines } from '../src/inbox.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { resolvePaths } from '../src/paths.ts'
import { getTicketMeta } from '../src/subtasks.ts'
import { callDecisionMemory } from '../src/decision-memory.ts'
import { OutboxRelay } from '../src/outbox-relay.ts'
import { applyTurnEnvelopeToToolArgs, buildResidentRouterPrompt } from '../src/resident-router.ts'
import { buildRouterContinuityLines, recordRouterTurnDigest } from '../src/router-context-cache.ts'
import { pruneExpiredCompletedWorktrees } from '../src/worktree-lifecycle.ts'
import { detectWatchdogAnomaly, inspectTranscriptForAnomalies } from '../src/watchdog-anomaly.ts'
import { symlinkSync } from 'node:fs'
import { AssignmentSupervisor } from '../src/assignment-supervisor.ts'
import { CoordinatorControlPlane } from '../src/control-plane-ops.ts'
import { assertNoAssignmentProcessesSync, terminateAssignmentProcessTree } from '../src/adapters/process-group.ts'
import { ResidentRouter, type RouterHostDriver, type RouterHostTurnContext } from '../src/resident-router.ts'
import { isCodexWriteCommandAutoApproved } from '../src/workspace-guard.ts'
import { classifyApprovalOptionIntent, evaluateAgyWorkerPermission } from '../src/workspace-guard.ts'
import { resolveTranscriptPathForHandle } from '../src/watchdog-anomaly.ts'
import { createDefaultSemanticModelInvoker } from '../src/watchdog-semantic.ts'
import { Watchdog } from '../src/watchdog.ts'
import { agyModelsMatch } from '../src/adapters/agy-model-session.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { withFeatures } from './test-features.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const HOOK_BIN = join(REPO_ROOT, 'bin', 'auto-route-hook.mjs')

function withTempRoot<T>(run: (root: string) => Promise<T> | T): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-arch-deep-')))
  return Promise.resolve().then(() => run(root)).finally(() => rmSync(root, { recursive: true, force: true }))
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8')
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  assert.equal(spawnSync('git', ['-C', repoDir, 'init', '-b', 'main'], { env }).status, 0)
  assert.equal(spawnSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.invalid'], { env }).status, 0)
  assert.equal(spawnSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { env }).status, 0)
  assert.equal(spawnSync('git', ['-C', repoDir, 'add', 'README.md'], { env }).status, 0)
  assert.equal(spawnSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { env }).status, 0)
  return spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).stdout.trim()
}

function runHook(
  args: readonly string[],
  payload: Record<string, unknown>,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawnSync(process.execPath, [HOOK_BIN, ...args], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, ...extraEnv },
      timeout: 10_000,
    })
    if (child.error) {
      rejectDone(child.error)
      return
    }
    resolveDone({ code: child.status ?? 1, stdout: child.stdout ?? '', stderr: child.stderr ?? '' })
  })
}

function writeTranscriptFile(brainDir: string, sessionId: string, fileName: string, lines: readonly string[]): string {
  const logsDir = join(brainDir, sessionId, '.system_generated', 'logs')
  mkdirSync(logsDir, { recursive: true })
  const target = join(logsDir, fileName)
  writeFileSync(target, `${lines.join('\n')}\n`, 'utf8')
  return target
}

test('Watchdog 去启发式误杀: 分段精读大文件与 35 步高缓存写单不硬暂停，致命错误与同区间死循环仍硬暂停', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    initGitRepo(ws)
    const homeDir = join(root, 'sa-home')
    const paths = resolvePaths({ homeDir })
    const brainDir = join(paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
    const nowMs = Date.parse('2026-12-25T05:00:00.000Z')

    const read25Lines: string[] = []
    for (let i = 0; i < 25; i++) {
      const start = i * 350 + 1
      read25Lines.push(JSON.stringify({
        step_index: i + 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'read_file', args: { Path: `"${join(ws, 'big.ts')}"`, StartLine: start, EndLine: start + 349 } }],
      }))
    }
    writeTranscriptFile(brainDir, 'sess-read-25', 'transcript.jsonl', read25Lines)

    const readThenWriteLines = [
      ...read25Lines,
      JSON.stringify({ step_index: 26, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: `"${join(ws, 'big.ts')}"` } }] }),
    ]
    const readThenWriteFile = writeTranscriptFile(brainDir, 'sess-read-write', 'transcript.jsonl', readThenWriteLines)
    const afterWriteInspection = inspectTranscriptForAnomalies(readThenWriteFile)
    assert.equal(afterWriteInspection.maxSingleFileReads, 0, '写操作后必须同时清零 readFileCounts')
    assert.equal(afterWriteInspection.maxRepeatedReadSig, 0, '写操作后必须同时清零 readSigCounts')

    const steps42Lines: string[] = []
    for (let i = 0; i < 42; i++) {
      steps42Lines.push(JSON.stringify({
        step_index: i + 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'read_file', args: { Path: `"${join(ws, `f${i}.ts`)}"`, StartLine: 1, EndLine: 200 } }],
      }))
    }
    writeTranscriptFile(brainDir, 'sess-42-steps', 'transcript.jsonl', steps42Lines)

    const dup4Lines = Array.from({ length: 4 }, (_, i) => JSON.stringify({
      step_index: i + 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'read_file', args: { Path: `"${join(ws, 'same.ts')}"`, StartLine: 10, EndLine: 60 } }],
    }))
    writeTranscriptFile(brainDir, 'sess-dup-4', 'transcript.jsonl', dup4Lines)

    const fatalLines = [
      JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'DONE', content: 'Command failed to run: failed to create PTY' }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Command failed to run: failed to create PTY' }),
    ]
    writeTranscriptFile(brainDir, 'sess-fatal-pty', 'transcript.jsonl', fatalLines)

    const adapter = new InMemoryExecutorAdapter()
    const domain = new Domain({ dbPath: join(root, 'state.sqlite'), settings: DEFAULT_HOST_ROUTING_SETTINGS })
    try {
      const launch = async (opId: string, hostSessionId: string, ageMs: number, tokens: { total: number; input: number; cached: number; out: number }) => {
        const caseWs = join(root, `repo-${opId}`)
        initGitRepo(caseWs)
        const [ticket] = domain.submit({
          opId,
          workspace: caseWs,
          channel: { surface: 'agy-cli', clientSessionId: `s-${opId}` },
          message: opId,
          tasks: [{ title: opId, instructions: 'read then edit', mode: 'write', role: 'worker', isolateWorktree: false }],
        })
        const plan = domain.beginLaunch(ticket!.id)!
        const handle = await adapter.startAssignment(plan.ctx, plan.roleModel)
        domain.confirmLaunch({
          ticketId: ticket!.id,
          assignmentId: plan.ctx.assignmentId,
          generation: plan.ctx.generation,
          launchAttemptId: plan.ctx.launchAttemptId,
          handle: { ...handle, adapter: 'agy-cli', hostSessionId },
        })
        domain.recordTokenUsage(plan.ctx.assignmentId, plan.ctx.generation, {
          totalTokens: tokens.total,
          inputTokens: tokens.input,
          cachedInputTokens: tokens.cached,
          cacheWriteInputTokens: 0,
          outputTokens: tokens.out,
          reasoningOutputTokens: 0,
          modelContextWindow: null,
          costUsd: null,
          source: 'agy-cli',
          updatedAt: new Date(nowMs).toISOString(),
        })
        return {
          row: { ...domain.store.getTicketIndex(ticket!.id)!, checkpointAt: new Date(nowMs - ageMs).toISOString() },
          handle: domain.store.getWorkerHandle(plan.ctx.assignmentId)!,
        }
      }

      const c25 = await launch('read-25', 'sess-read-25', 120_000, { total: 500_000, input: 480_000, cached: 400_000, out: 20_000 })
      const s25 = detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 1_800_000, brainDirs: [brainDir], hasDiagnoseHook: false }, c25.row, c25.handle, nowMs)
      assert.equal(s25?.autoStop ?? false, false, '跨段精读同一大文件 25 次不得触发 Watchdog 硬暂停')

      const c42 = await launch('steps-42', 'sess-42-steps', 700_000, { total: 4_500_000, input: 4_400_000, cached: 4_000_000, out: 100_000 })
      const s42 = detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 1_800_000, brainDirs: [brainDir], hasDiagnoseHook: false }, c42.row, c42.handle, nowMs)
      assert.equal(s42?.autoStop ?? false, false, '35~42 步高缓存写单在零编辑阶段不得触发 Watchdog 硬暂停')

      const cDup = await launch('dup-4', 'sess-dup-4', 60_000, { total: 100_000, input: 95_000, cached: 0, out: 5_000 })
      const sDup = detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 1_800_000, brainDirs: [brainDir], hasDiagnoseHook: false }, cDup.row, cDup.handle, nowMs)
      assert.equal(sDup?.autoStop, true, '完全相同行号区间死循环重复 4 次仍必须硬暂停')

      const cFatal = await launch('fatal-pty', 'sess-fatal-pty', 10_000, { total: 50_000, input: 45_000, cached: 0, out: 5_000 })
      const sFatal = detectWatchdogAnomaly({ store: domain.store, paths, hardTimeoutMs: 1_800_000, brainDirs: [brainDir], hasDiagnoseHook: false }, cFatal.row, cFatal.handle, nowMs)
      assert.equal(sFatal?.kind, 'fatal_env_error')
      assert.equal(sFatal?.autoStop, true, '真实致命环境错误仍必须硬暂停')
    } finally {
      domain.close()
    }
  })
})

test('PreToolUse Hook 去自锁误拦: 搜索模式串与 passthrough 只读检查 worktrees 放行，真实凭证访问仍硬拦截', async () => {
  await withTempRoot(async root => {
    const homeDir = join(root, 'home')
    const repo = join(root, 'repo')
    const adminDir = join(homeDir, 'admin')
    const backupsDir = join(homeDir, 'backups')
    const wtDir = join(homeDir, 'worktrees', 'abcdef01', 'item-g1')
    mkdirSync(repo, { recursive: true })
    mkdirSync(adminDir, { recursive: true })
    mkdirSync(backupsDir, { recursive: true })
    mkdirSync(wtDir, { recursive: true })
    const adminTokenPath = join(adminDir, 'admin.token')
    writeFileSync(adminTokenPath, 'secret\n', 'utf8')
    writeFileSync(join(repo, 'src.ts'), 'export const x = 1\n', 'utf8')
    const paths = resolvePaths({ homeDir })
    const server = new CoordinatorServer({ paths, port: 0 })
    await server.start()
    try {
      server.domain.setAutoRoutePolicy({ defaultMode: 'passthrough', resetSurfaces: true })
      writeFileSync(join(homeDir, 'auto-route-policy.json'), JSON.stringify(server.domain.getAutoRoutePolicy()), 'utf8')

      const searchCmds = [
        'grep -rn "admin.token|reconcile-cancel|--confirm-no-active-execution" src/',
        'rg -n "/admin/reconcile-cancel" src/',
        'rg -e "SUPER_AGENT_ADMIN_TOKEN" src/',
      ]
      for (const cmd of searchCmds) {
        const agyPass = await runHook(['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir], {
          conversationId: 'pass-conv',
          workspacePaths: [repo],
          toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: repo } },
        }, { SUPER_AGENT_HOME: homeDir })
        assert.equal(JSON.parse(agyPass.stdout).decision, 'allow', `passthrough AGY 应放行搜索模式: ${cmd}`)

        const codexPass = await runHook(['--host', 'codex', '--event', 'PreToolUse', '--home', homeDir], {
          session_id: 'pass-codex',
          cwd: repo,
          tool_name: 'Bash',
          tool_input: { command: cmd },
        }, { SUPER_AGENT_HOME: homeDir })
        assert.notEqual(JSON.parse(codexPass.stdout).decision, 'block', `passthrough Codex 应放行搜索模式: ${cmd}`)

        const agyWorker = await runHook(['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir], {
          conversationId: 'worker-conv',
          workspacePaths: [repo],
          toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: repo } },
        }, { SA_WORKER_HOST: '1', SUPER_AGENT_HOME: homeDir })
        assert.equal(JSON.parse(agyWorker.stdout).decision, 'allow', `仓库内 Worker 应放行搜索模式: ${cmd}`)
      }

      const multiSearchAndWatchdog = [
        'rg -n "admin.token" src/ && grep -rn "/admin/reconcile-cancel" src/',
        `"${process.execPath}" "${join(REPO_ROOT, 'bin', 'super-agent.mjs')}" watchdog --policy-history --home "${homeDir}"`,
      ]
      for (const cmd of multiSearchAndWatchdog) {
        const res = await runHook(['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir], {
          conversationId: 'pass-conv',
          workspacePaths: [repo],
          toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: repo } },
        }, { SUPER_AGENT_HOME: homeDir })
        assert.equal(JSON.parse(res.stdout).decision, 'allow', `passthrough 应放行多段搜索与官方只读 CLI: ${cmd}`)
      }

      const denyCmds = [
        `cat "${join(wtDir, 'file.txt')}"`,
        `cat "${adminTokenPath}"`,
        `grep -f "${adminTokenPath}" src.ts`,
        `rg . "${homeDir}"`,
        'curl http://127.0.0.1:43123/admin/reconcile-cancel',
        `super-agent cancel T-01 --confirm-no-active-execution --home "${homeDir}"`,
      ]
      for (const cmd of denyCmds) {
        const res = await runHook(['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir], {
          conversationId: 'pass-conv',
          workspacePaths: [repo],
          toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: repo } },
        }, { SUPER_AGENT_HOME: homeDir })
        assert.equal(JSON.parse(res.stdout).decision, 'deny', `真实越权/凭证命令仍必须硬拒绝: ${cmd}`)
      }

      const workerWtDenied = await runHook(['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir], {
        conversationId: 'worker-conv',
        workspacePaths: [repo],
        toolCall: { name: 'run_command', args: { CommandLine: `cat "${join(wtDir, 'file.txt')}"`, Cwd: repo } },
      }, { SA_WORKER_HOST: '1', SUPER_AGENT_HOME: homeDir })
      assert.equal(JSON.parse(workerWtDenied.stdout).decision, 'deny', 'Worker 仍必须禁止直接访问受管 worktrees 外部目录')
    } finally {
      await server.stop()
    }
  })
})

test('Domain 升代边界单一漏斗: 四条恢复/重试路径全部推进 budgetBaseGeneration 并保留 lastStopReason', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    initGitRepo(ws)
    const adapter = new InMemoryExecutorAdapter()
    const paths = resolvePaths({ homeDir: join(root, 'sa-home') })
    const workspaces = new WorkspaceManager({ paths })
    const domain = new Domain({
      dbPath: join(root, 'state.sqlite'),
      settings: withFeatures(['hardBudget']),
      workspaces,
      maxGateRetries: 2,
      landingGate: async ctx => {
        if (ctx.generation === 1) return { passed: false, summary: 'first gate fail' }
        return { passed: true }
      },
    })
    const sendUsage = (assignmentId: string, generation: number, inputTokens: number) => {
      domain.recordTokenUsage(assignmentId, generation, {
        totalTokens: inputTokens,
        inputTokens,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        modelContextWindow: null,
        costUsd: null,
        source: 'agy-cli',
        updatedAt: '2026-12-25T05:00:00.000Z',
      })
    }
    try {
      const [tResume] = domain.submit({
        opId: 'gen-resume',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's-1' },
        message: 'resume',
        tasks: [{ title: 'gen-resume', instructions: 'run', mode: 'live_read', role: 'worker', budgetTokens: 1000 }],
      })
      const p1 = domain.beginLaunch(tResume!.id)!
      const h1 = await adapter.startAssignment(p1.ctx, p1.roleModel)
      domain.confirmLaunch({ ticketId: tResume!.id, assignmentId: p1.ctx.assignmentId, generation: 1, launchAttemptId: p1.ctx.launchAttemptId, handle: h1 })
      sendUsage(p1.ctx.assignmentId, 1, 1500)
      await domain.dispatchStops({ memory: adapter })
      domain.control({ opId: 'do-resume', id: tResume!.id, action: 'resume' })
      const p1g2 = domain.beginLaunch(tResume!.id)!
      assert.equal(p1g2.ctx.generation, 2)
      const h1g2 = await adapter.startAssignment(p1g2.ctx, p1g2.roleModel)
      domain.confirmLaunch({ ticketId: tResume!.id, assignmentId: p1g2.ctx.assignmentId, generation: 2, launchAttemptId: p1g2.ctx.launchAttemptId, handle: h1g2 })
      sendUsage(p1g2.ctx.assignmentId, 2, 200)
      assert.equal(domain.get(tResume!.id)?.status, 'running', 'control(resume) 后第 2 代低增量不应被前代超限误熔断')
      assert.ok(getTicketMeta(domain.store, tResume!.id).lastStopReason)

      const [tReconcile] = domain.submit({
        opId: 'gen-reconcile',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's-2' },
        message: 'reconcile',
        tasks: [{ title: 'gen-reconcile', instructions: 'run', mode: 'live_read', role: 'worker', budgetTokens: 1000 }],
      })
      const p2 = domain.beginLaunch(tReconcile!.id)!
      const h2 = await adapter.startAssignment(p2.ctx, p2.roleModel)
      domain.confirmLaunch({ ticketId: tReconcile!.id, assignmentId: p2.ctx.assignmentId, generation: 1, launchAttemptId: p2.ctx.launchAttemptId, handle: h2 })
      sendUsage(p2.ctx.assignmentId, 1, 1500)
      domain.needsReconcile(tReconcile!.id, 'manual check needed', p2.ctx.assignmentId, 1)
      await adapter.requestStop(h2, 'manual stop')
      await domain.reconcile({ opId: 'do-retry', id: tReconcile!.id, action: 'retry', confirmNoActiveExecution: true, adapters: { memory: adapter } })
      const p2g2 = domain.beginLaunch(tReconcile!.id)!
      const h2g2 = await adapter.startAssignment(p2g2.ctx, p2g2.roleModel)
      domain.confirmLaunch({ ticketId: tReconcile!.id, assignmentId: p2g2.ctx.assignmentId, generation: p2g2.ctx.generation, launchAttemptId: p2g2.ctx.launchAttemptId, handle: h2g2 })
      sendUsage(p2g2.ctx.assignmentId, p2g2.ctx.generation, 200)
      assert.equal(domain.get(tReconcile!.id)?.status, 'running', 'reconcile(retry) 后新代低增量不应误熔断')
      assert.match(getTicketMeta(domain.store, tReconcile!.id).lastStopReason ?? '', /manual check needed/)

      const [tOrphan] = domain.submit({
        opId: 'gen-orphan',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's-3' },
        message: 'orphan',
        tasks: [{ title: 'gen-orphan', instructions: 'run', mode: 'live_read', role: 'worker', budgetTokens: 1000 }],
      })
      const p3 = domain.beginLaunch(tOrphan!.id)!
      const h3 = await adapter.startAssignment(p3.ctx, p3.roleModel)
      domain.confirmLaunch({ ticketId: tOrphan!.id, assignmentId: p3.ctx.assignmentId, generation: 1, launchAttemptId: p3.ctx.launchAttemptId, handle: h3 })
      sendUsage(p3.ctx.assignmentId, 1, 800)
      const prevConfirm = adapter.confirmQuiescence
      adapter.confirmQuiescence = async () => ({ quiescent: true })
      const recovered = await domain.safeAutoRecoverOrphan({
        ticketId: tOrphan!.id,
        assignmentId: p3.ctx.assignmentId,
        generation: 1,
        reason: 'orphan process disappeared',
        adapters: { memory: adapter },
      })
      adapter.confirmQuiescence = prevConfirm
      assert.equal(recovered.applied, true)
      const p3g2 = domain.beginLaunch(tOrphan!.id)!
      const h3g2 = await adapter.startAssignment(p3g2.ctx, p3g2.roleModel)
      domain.confirmLaunch({ ticketId: tOrphan!.id, assignmentId: p3g2.ctx.assignmentId, generation: p3g2.ctx.generation, launchAttemptId: p3g2.ctx.launchAttemptId, handle: h3g2 })
      sendUsage(p3g2.ctx.assignmentId, p3g2.ctx.generation, 500)
      assert.equal(domain.get(tOrphan!.id)?.status, 'running', 'safeAutoRecoverOrphan 后新代 500 不应叠加前代 800 误熔断')
      assert.match(getTicketMeta(domain.store, tOrphan!.id).lastStopReason ?? '', /orphan process disappeared/)

      const [tGate] = domain.submit({
        opId: 'gen-gate',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's-4' },
        message: 'gate',
        tasks: [{ title: 'gen-gate', instructions: 'run', mode: 'live_read', role: 'worker', budgetTokens: 1000 }],
      })
      const p4 = domain.beginLaunch(tGate!.id)!
      const h4 = await adapter.startAssignment(p4.ctx, p4.roleModel)
      domain.confirmLaunch({ ticketId: tGate!.id, assignmentId: p4.ctx.assignmentId, generation: 1, launchAttemptId: p4.ctx.launchAttemptId, handle: h4 })
      sendUsage(p4.ctx.assignmentId, 1, 800)
      await adapter.requestStop(h4, 'done')
      const gateReport = { assignmentId: p4.ctx.assignmentId, generation: 1, requirementsVersion: 1, summary: 'done', accepted: true }
      const prepared = domain.prepareVerification(tGate!.id, gateReport)
      await domain.finishVerification(prepared, gateReport, { memory: adapter })
      assert.equal(domain.get(tGate!.id)?.status, 'queued')
      const p4g2 = domain.beginLaunch(tGate!.id)!
      const h4g2 = await adapter.startAssignment(p4g2.ctx, p4g2.roleModel)
      domain.confirmLaunch({ ticketId: tGate!.id, assignmentId: p4g2.ctx.assignmentId, generation: p4g2.ctx.generation, launchAttemptId: p4g2.ctx.launchAttemptId, handle: h4g2 })
      sendUsage(p4g2.ctx.assignmentId, p4g2.ctx.generation, 500)
      assert.equal(domain.get(tGate!.id)?.status, 'running', '门禁失败自动重试后新代 500 不应叠加前代 800 误熔断')
      assert.match(getTicketMeta(domain.store, tGate!.id).lastStopReason ?? '', /first gate fail/)
    } finally {
      domain.close()
    }
  })
})

test('WorkspaceManager 深化: 统一隔离写汇报准备漏斗与隔离测试构造期防泄漏护栏', async () => {
  await withTempRoot(async root => {
    const repo = join(root, 'repo')
    initGitRepo(repo)
    const paths = resolvePaths({ homeDir: join(root, 'sa-home') })
    const manager = new WorkspaceManager({ paths })
    const wt = manager.allocateWorktree(repo, { ticketId: 'WT-TEST', generation: 1 })

    const codexZero = manager.prepareIsolatedWriteReport({ tree: wt, title: 'zero commit', adapter: 'codex-app-server', reportSource: 'report' })
    assert.equal(codexZero.ok, false)
    if (!codexZero.ok) assert.match(codexZero.error, /尚无新改动/)

    writeFileSync(join(wt.worktreePath, 'credentials.json'), '{"k":"v"}\n', 'utf8')
    const codexProtected = manager.prepareIsolatedWriteReport({ tree: wt, title: 'secret', adapter: 'codex-app-server', reportSource: 'report' })
    assert.equal(codexProtected.ok, false)
    rmSync(join(wt.worktreePath, 'credentials.json'))

    writeFileSync(join(wt.worktreePath, 'change.txt'), 'ok\n', 'utf8')
    const codexMissed = manager.prepareIsolatedWriteReport({ tree: wt, title: 'missed', adapter: 'codex-app-server', reportSource: 'missed_recovery' })
    assert.equal(codexMissed.ok, false, 'missed_recovery 严禁自动提交脏工作树')

    const agyDirty = manager.prepareIsolatedWriteReport({ tree: wt, title: 'agy', adapter: 'agy-cli', reportSource: 'report' })
    assert.equal(agyDirty.ok, false)
    if (!agyDirty.ok) assert.match(agyDirty.error, /git commit/)

    const codexOk = manager.prepareIsolatedWriteReport({ tree: wt, title: 'valid change', adapter: 'codex-app-server', reportSource: 'report' })
    assert.equal(codexOk.ok, true)
    if (codexOk.ok) assert.notEqual(codexOk.headCommit, wt.baseCommit)

    const prevIso = process.env.SA_ISOLATED_TEST
    const prevHome = process.env.SUPER_AGENT_HOME
    try {
      process.env.SA_ISOLATED_TEST = '1'
      delete process.env.SUPER_AGENT_HOME
      assert.throws(() => Reflect.construct(WorkspaceManager, []), /隔离测试/)
    } finally {
      if (prevIso === undefined) delete process.env.SA_ISOLATED_TEST
      else process.env.SA_ISOLATED_TEST = prevIso
      if (prevHome === undefined) delete process.env.SUPER_AGENT_HOME
      else process.env.SUPER_AGENT_HOME = prevHome
    }
  })
})

test('审批意图同源与 AGY 双转录穿透: 面板编译同源且 transcript_full 解决 >2KB 截断对账', async () => {
  await withTempRoot(async root => {
    const html = renderPanelHtml()
    assert.ok(html.includes('function classifyApprovalOption(optText)'))
    const sampleMatch = /function classifyApprovalOption\(optText\) \{[\s\S]*?\n  \}/.exec(html)
    assert.ok(sampleMatch)
    for (const opt of ['allow_once', 'reject_once', '批准', '不批准', '不同意', 'maybe_later', 'do not allow']) {
      const fn = new Function('optText', `${sampleMatch[0]}\nreturn classifyApprovalOption(optText);`) as (v: string) => string
      assert.equal(fn(opt), classifyApprovalOptionIntent(opt), `面板与服务端对「${opt}」判定必须同源一致`)
    }

    const brainDir = join(root, 'brain')
    const paths = resolvePaths({ homeDir: join(root, 'sa-home') })
    const longText = `需求全文：${'架构深化核验'.repeat(220)}`
    const input: WorkerInput = {
      id: 'inp-full-1',
      attemptId: 'att-full-1',
      assignmentId: 'asg-full-1',
      generation: 1,
      requirementsVersion: 1,
      kind: 'follow',
      ref: 'ev-full-1',
      text: longText,
    }
    const handle: WorkerHandle = { adapter: 'agy-cli', assignmentId: 'asg-full-1', generation: 1, hostSessionId: 'sess-full-rec' }
    const envelope = formatWorkerInputEnvelope(input, handle)
    writeTranscriptFile(brainDir, 'sess-full-rec', 'transcript.jsonl', [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: envelope.slice(0, 400), truncated_fields: ['content'] }),
    ])
    const adapter = new AgyCliAdapter({ paths, transcriptBrainDir: brainDir })
    assert.equal(adapter.checkInputInHistory(handle, input), 'unknown', '仅截断 transcript.jsonl 时仍安全返回 unknown')

    writeTranscriptFile(brainDir, 'sess-full-rec', 'transcript_full.jsonl', [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: envelope }),
    ])
    assert.equal(adapter.checkInputInHistory(handle, input), 'found', '存在 transcript_full.jsonl 时应精确匹配 found')
    assert.equal(adapter.checkInputInHistory(handle, { ...input, id: 'inp-absent', ref: 'ev-absent', text: '不存在的消息' }), 'missing')

    const inboxLine = formatInboxReceiptLines([{
      id: 'ob-1',
      ticketId: 'T-10',
      title: '复合校验任务',
      kind: 'reply',
      text: '已完成检查。\n\n| Check | Status |\n| --- | --- |\n| write | pass |\n\n工作树 /tmp/worktrees/abcdef01/T-10-g1',
    }])
    assert.doesNotMatch(inboxLine, /\bT-\d+\b/i)
    assert.doesNotMatch(inboxLine, /\/worktrees\/[0-9a-f]{8}\//i)
    assert.ok(inboxLine.includes('| Check | Status |\n| --- | --- |\n| write | pass |'))
  })
})

test('WorktreeLifecycle: 并发双写自动变基合入、金丝雀即时回收与归档工作树回收', async () => {
  await withTempRoot(async root => {
    const repo = join(root, 'repo')
    initGitRepo(repo)
    const paths = resolvePaths({ homeDir: join(root, 'sa-home') })
    const manager = new WorkspaceManager({ paths })
    const adapter = new InMemoryExecutorAdapter()
    let nowMs = Date.parse('2026-12-25T10:00:00.000Z')
    const domain = new Domain({
      dbPath: paths.dbPath,
      settings: withFeatures(['canaryGate']),
      workspaces: manager,
      clock: () => new Date(nowMs).toISOString(),
      clockMs: () => nowMs,
    })
    try {
      const [tA, tB] = domain.submit({
        opId: 'conc-ab',
        workspace: repo,
        message: '并发修改 A 和 B',
        channel: { surface: 'agy-cli', clientSessionId: 'canary-conc-1' },
        tasks: [
          { title: '写文件 A', instructions: 'add A', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' },
          { title: '写文件 B', instructions: 'add B', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' },
        ],
      })
      await domain.dispatchTick({ memory: adapter })
      const leases = domain.store.listLeases()
      const leaseA = leases.find(l => l.ticketId === tA!.id)!
      const leaseB = leases.find(l => l.ticketId === tB!.id)!
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
      const commitIn = (dir: string, file: string, content: string) => {
        writeFileSync(join(dir, file), content, 'utf8')
        assert.equal(spawnSync('git', ['-C', dir, 'add', file], { env }).status, 0)
        assert.equal(spawnSync('git', ['-C', dir, 'commit', '-m', `add ${file}`], { env }).status, 0)
      }
      commitIn(leaseA.workspaceDir, 'A.txt', 'alpha\n')
      commitIn(leaseB.workspaceDir, 'B.txt', 'beta\n')
      const viewA = domain.get(tA!.id)!
      const viewB = domain.get(tB!.id)!
      adapter.markExited(viewA.assignmentId!)
      adapter.markExited(viewB.assignmentId!)
      const doneA = await domain.verifyAndComplete(tA!.id, { assignmentId: viewA.assignmentId!, generation: viewA.generation, requirementsVersion: 1, summary: 'A done', accepted: true }, { memory: adapter })
      const doneB = await domain.verifyAndComplete(tB!.id, { assignmentId: viewB.assignmentId!, generation: viewB.generation, requirementsVersion: 1, summary: 'B done', accepted: true }, { memory: adapter })
      assert.equal(doneA.status, 'completed')
      assert.equal(doneB.status, 'completed')
      assert.equal(readFileSync(join(repo, 'A.txt'), 'utf8'), 'alpha\n')
      assert.equal(readFileSync(join(repo, 'B.txt'), 'utf8'), 'beta\n')
      assert.equal(existsSync(leaseA.workspaceDir), false, '金丝雀已合入 worktree 应即时回收')
      assert.equal(existsSync(leaseB.workspaceDir), false, '金丝雀已合入 worktree 应即时回收')

      const [tOld] = domain.submit({
        opId: 'old-completed',
        workspace: repo,
        message: '普通完工工单',
        channel: { surface: 'agy-cli', clientSessionId: 'user-win-1' },
        tasks: [{ title: '写文件 C', instructions: 'add C', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      await domain.dispatchTick({ memory: adapter })
      const leaseC = domain.store.listLeases().find(l => l.ticketId === tOld!.id)!
      commitIn(leaseC.workspaceDir, 'C.txt', 'gamma\n')
      const viewC = domain.get(tOld!.id)!
      adapter.markExited(viewC.assignmentId!)
      const doneC = await domain.verifyAndComplete(tOld!.id, { assignmentId: viewC.assignmentId!, generation: viewC.generation, requirementsVersion: 1, summary: 'C done', accepted: true }, { memory: adapter })
      assert.equal(doneC.status, 'completed')
      assert.equal(existsSync(leaseC.workspaceDir), true, '普通未过期完工 worktree 应保留')
      const pruned = pruneExpiredCompletedWorktrees({
        store: domain.store,
        manager,
        retentionMs: 14 * 86_400_000,
        nowMs: nowMs + 15 * 86_400_000,
        nowIso: new Date(nowMs + 15 * 86_400_000).toISOString(),
      })
      assert.ok(pruned.reclaimed.includes(tOld!.id))
      assert.equal(existsSync(leaseC.workspaceDir), false)
    } finally {
      domain.close()
    }
  })
})

test('RouterContextCache 与 Hook 超时防重: 轮转恢复摘要、未建单写入长期决定与超时拦截', async () => {
  await withTempRoot(async root => {
    const repo = join(root, 'repo')
    initGitRepo(repo)
    const homeDir = join(root, 'sa-home')
    const paths = resolvePaths({ homeDir })
    let capturedContinuityPrompt = ''
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: withFeatures(['decisionMemory', 'agyCliSurface']),
      residentRouterHandler: async input => {
        const trgId = input.items.at(-1)!.triggerId
        if (input.items.some(i => i.text.includes('Vitest'))) {
          const res = await input.callTool('sa_memory', {
            action: 'record',
            scope: 'project',
            topic: 'test-runner',
            text: '统一使用 Vitest',
          })
          assert.equal(((res as { structuredContent?: { replayed?: boolean } }).structuredContent)?.replayed, false)
          return '已记住使用 Vitest'
        }
        const continuityLines = buildRouterContinuityLines({ domain: coord.domain, envelope: input.envelope, includeTurnDigest: true })
        capturedContinuityPrompt = buildResidentRouterPrompt({
          envelope: input.envelope,
          items: input.items,
          snapshot: input.snapshot,
          continuityLines,
        })
        assert.ok(trgId)
        return 'ok'
      },
    })
    await coord.start()
    try {
      const turn1 = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-ctx-1',
        workspace: repo,
        text: '记住我们统一用 Vitest',
        triggerId: 'trg-pre-ticket-1',
      })
      assert.equal(turn1.reply, '已记住使用 Vitest')
      await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-ctx-1',
        workspace: repo,
        text: '开始写测试',
        triggerId: 'trg-pre-ticket-2',
      })
      assert.ok(capturedContinuityPrompt.includes('[project:test-runner] 统一使用 Vitest'))
      assert.ok(capturedContinuityPrompt.includes('前序对话连续性摘要'))
      assert.ok(capturedContinuityPrompt.includes('interrupt: false'))
      assert.ok(capturedContinuityPrompt.includes('sa_memory'))
    } finally {
      await coord.stop()
    }

    const slowHome = join(root, 'slow-hook-home')
    mkdirSync(slowHome, { recursive: true })
    writeFileSync(join(slowHome, 'auto-route-policy.json'), JSON.stringify({
      version: 1,
      defaultMode: 'auto-route',
      surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
      updatedAt: new Date().toISOString(),
    }))
    const hangServer = createServer(() => {})
    await new Promise<void>(r => hangServer.listen(0, '127.0.0.1', () => r()))
    const addr = hangServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const sockDir = join(root, 'hang-sock')
    mkdirSync(sockDir, { recursive: true })
    writeFileSync(join(sockDir, 'events.sock'), '')
    writeFileSync(join(slowHome, 'auth.token'), 'test-token-1234567890123456789012\n', { mode: 0o600 })
    writeFileSync(join(slowHome, 'daemon.json'), JSON.stringify({
      pid: process.pid,
      port,
      socketDir: sockDir,
      startedAt: new Date().toISOString(),
      hostCompatibility: { agyVersion: '1.6.4', supported: true, degradationMode: 'normal', reason: 'ok' },
      features: { agyCliSurface: true },
    }))
    try {
      const res = await new Promise<{ status: number | null; stdout: string }>(resolveRun => {
        const child = spawn(process.execPath, [HOOK_BIN, '--host', 'agy', '--event', 'PreInvocation', '--home', slowHome], {
          env: { ...process.env, SUPER_AGENT_HOME: slowHome },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let stdout = ''
        child.stdout.on('data', c => { stdout += String(c) })
        child.on('exit', status => resolveRun({ status, stdout }))
        child.stdin.end(JSON.stringify({ conversationId: 'conv-hang', workspacePaths: [repo], lastUserInput: 'run task', invocationNum: 0, appDataDir: 'antigravity-cli' }))
      })
      assert.equal(res.status, 0)
      const parsed = JSON.parse(res.stdout) as { terminationBehavior?: string }
      assert.equal(parsed.terminationBehavior, 'terminate', '请求超时绝不得 Fail-Open 放行前台重模型')
      assert.match(JSON.stringify(parsed), /后台处理中/)
    } finally {
      hangServer.closeAllConnections?.()
      await new Promise<void>(r => hangServer.close(() => r()))
    }
  })
})

test('无损 follow 队列、Outbox 人类提示卫生与 onExternalEventDecision 落盘', async () => {
  await withTempRoot(async root => {
    const repo = join(root, 'repo')
    initGitRepo(repo)
    const paths = resolvePaths({ homeDir: join(root, 'sa-home') })
    const fakeBin = join(root, 'fake-agy.mjs')
    const logPath = join(root, 'agy.log')
    writeFileSync(fakeBin, [
      '#!/usr/bin/env node',
      'import { appendFileSync } from "node:fs";',
      'import readline from "node:readline";',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", line => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  appendFileSync(process.env.FAKE_LOG, (msg.method ?? "resp") + "\\n");',
      '  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");',
      '  else if (msg.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-non-int", models: { currentModelId: "m1" } } }) + "\\n");',
      '});',
    ].join('\n'), { mode: 0o755 })
    process.env.FAKE_LOG = logPath
    const tokPath = join(root, 'tok')
    writeFileSync(tokPath, 'dummy-tok\n', 'utf8')
    const adapter = new AgyCliAdapter({ paths, agyBin: fakeBin, baseArgs: [] })
    try {
      const handle = await adapter.startAssignment({
        ticketId: 'T-01', assignmentId: 'asgn-ni-1', generation: 1, launchAttemptId: 'la-1', requirementsVersion: 1,
        accessMode: 'live_read', role: 'worker', repoCommonDir: repo, workspaceDir: repo, instructions: 'init',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker', workerTokenPath: tokPath,
      }, { model: '' })
      const ack = await adapter.deliverInput(handle, [{ id: 'inp-1', ref: 'ev-1', attemptId: 'att-1', kind: 'follow', interrupt: false, text: 'append later' }])
      assert.equal(ack.accepted, false)
      assert.match(ack.reason ?? '', /无损投递/)
      assert.ok(!readFileSync(logPath, 'utf8').includes('session/cancel'), 'interrupt=false 严禁发送 session/cancel')
    } finally {
      delete process.env.FAKE_LOG
      adapter.close()
    }

    const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    const relay = new OutboxRelay({ store: domain.store, coalesceMs: 0, listSessions: () => [], notificationsEnabled: false })
    try {
      for (let i = 1; i <= 7; i++) {
        domain.store.enqueueOutbox({
          id: `ob-batch-${i}`,
          channel: { source: 'local:agy-cli', thread: 'w-batch', address: { surface: 'agy-cli', clientSessionId: 'w-batch', workspace: repo } },
          kind: 'reply',
          text: `完成第 ${i} 项检查：${'详情'.repeat(20)}`,
        }, true)
      }
      const batch = relay.consumeForHeartbeat('agy-cli', 'w-batch', new Map(), repo, 'explicit')
      assert.equal(batch.length, 1)
      assert.ok(!batch[0]!.text.includes('sa_read outbox:'), '人类回执不得泄露内部 sa_read 工具语法')
      assert.ok(batch[0]!.text.includes('面板「回执」页签'))
      const cleaned = formatOutboxReceipts([{
        title: '金丝雀写验收',
        text: 'Completed T-02 canary write (T-02) on feat/agy-cli-live\n\n| Check | Status |\n| --- | --- |\n| write | pass |',
      }], '', true)
      assert.doesNotMatch(cleaned, /\bT-\d+\b/i)
      assert.doesNotMatch(cleaned, /\(\s*\)/)
      assert.match(cleaned, /feat\/agy-cli-live/)
      assert.match(cleaned, /\|\s*Check\s*\|\s*Status\s*\|\n\|\s*---/)
    } finally {
      relay.stop()
      domain.close()
    }
  })
})

test('Wave 1 深化回归: Hook Worker 敏感文件全集、apply_patch 越界拦截、隔离转录定位、父冻结豁免与 AGY 模型参数序', async () => {
  await withTempRoot(async root => {
    const repo = join(root, 'repo')
    initGitRepo(repo)
    const homeDir = join(root, 'sa-home')
    mkdirSync(join(homeDir, 'worker-tokens'), { recursive: true })
    mkdirSync(join(homeDir, 'direct-turns'), { recursive: true })
    writeFileSync(join(homeDir, 'auto-route-policy.json'), '{}')
    writeFileSync(join(homeDir, 'worker-sessions.json'), '{}')
    writeFileSync(join(homeDir, 'settings.json'), '{}')
    const ownTok = join(homeDir, 'worker-tokens', 'asgn-own.token')
    writeFileSync(ownTok, 'tok')

    const runWorkerHook = (toolName: string, args: Record<string, unknown>) => spawnSync(
      process.execPath,
      [HOOK_BIN, '--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
      {
        input: JSON.stringify({ conversationId: 'w-iso', workspacePaths: [repo], toolCall: { name: toolName, args } }),
        env: { ...process.env, SA_WORKER_HOST: '1', SUPER_AGENT_HOME: homeDir },
        encoding: 'utf8',
      },
    )
    for (const rel of ['auto-route-policy.json', 'worker-sessions.json', 'settings.json', 'direct-turns/a.json']) {
      const res = runWorkerHook('read_file', { Path: join(homeDir, rel) })
      assert.equal(JSON.parse(res.stdout).decision, 'deny', `Worker 读取 ${rel} 必拒`)
    }
    const allowOwnTok = runWorkerHook('run_command', { CommandLine: `super-agent worker-progress --token-file "${ownTok}" --checkpoint ok`, Cwd: repo })
    assert.notEqual(JSON.parse(allowOwnTok.stdout).decision, 'deny', 'Worker 使用自身 --token-file 应放行')

    const paths = resolvePaths({ homeDir })
    const patchOutside = evaluateAgyWorkerPermission({
      accessMode: 'write',
      workspaceDir: repo,
      paths,
      effectiveHome: root,
      hasAttentionBridge: false,
      workerTokenPath: ownTok,
      params: {
        toolCall: {
          name: 'write_file',
          kind: 'edit',
          args: { patch: `*** Begin Patch\n*** Update File: ${join(root, 'outside.txt')}\n*** End Patch` },
        },
      },
    })
    assert.notEqual(patchOutside.decision, 'allow', '携带越界 apply_patch 补丁头的写调用必拒')
    const writeInside = evaluateAgyWorkerPermission({
      accessMode: 'write',
      workspaceDir: repo,
      paths,
      effectiveHome: root,
      hasAttentionBridge: false,
      workerTokenPath: ownTok,
      params: {
        toolCall: {
          name: 'write_file',
          kind: 'edit',
          args: { Path: join(repo, 'README.md'), Content: 'ok\n' },
        },
      },
    })
    assert.equal(writeInside.decision, 'allow', '工作区内结构化写入应放行')

    const isoBrain = join(homeDir, 'agy-gemini-workers', 'asgn-iso-1-g2', 'antigravity-cli', 'brain', 'sid-iso', '.system_generated', 'logs')
    mkdirSync(isoBrain, { recursive: true })
    const isoTranscript = join(isoBrain, 'transcript.jsonl')
    writeFileSync(isoTranscript, `${JSON.stringify({ type: 'USER_INPUT', content: 'hello isolated worker' })}\n`)
    const located = resolveTranscriptPathForHandle(paths, {
      assignmentId: 'asgn-iso-1',
      generation: 2,
      adapter: 'agy-cli',
      hostSessionId: 'sid-iso',
      workspaceDir: repo,
    } as never)
    assert.equal(located, isoTranscript)

    assert.equal(agyModelsMatch('Gemini Helium (Low)', 'gemini-helium-low'), true)
    assert.equal(agyModelsMatch('Gemini Carbon (High)', 'gemini-helium-low'), false)
    assert.equal(typeof createDefaultSemanticModelInvoker, 'function')

    const adapter = new InMemoryExecutorAdapter()
    const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS })
    try {
      const [parent] = domain.submit({
        opId: 'w1-parent-mig',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 's-mig' },
        message: 'parent',
        tasks: [{ title: 'parent', instructions: 'p', mode: 'live_read', role: 'worker' }],
      })
      const p1 = domain.beginLaunch(parent!.id)!
      const h1 = await adapter.startAssignment(p1.ctx, p1.roleModel)
      domain.confirmLaunch({ ticketId: parent!.id, assignmentId: p1.ctx.assignmentId, generation: 1, launchAttemptId: p1.ctx.launchAttemptId, handle: h1 })
      const child = domain.spawnChildTicket({
        opId: 'w1-child-mig',
        parentTicketId: parent!.id,
        title: 'child',
        instructions: 'c',
        mode: 'live_read',
      })
      const origConfirm = adapter.confirmQuiescence
      let parentFrozenDuringTakeover = false
      let childFrozenDuringTakeover = false
      let watchdogExemptDuringTakeover = false
      const wd = new Watchdog({ domain, adapters: { memory: adapter }, clockMs: () => Date.now() })
      adapter.confirmQuiescence = async () => {
        parentFrozenDuringTakeover = domain.isMigrationFrozen(parent!.id)
        childFrozenDuringTakeover = domain.isMigrationFrozen(child.id)
        const childRow = domain.store.getTicketIndex(child.id)!
        watchdogExemptDuringTakeover = (wd as unknown as { isNormalWaitExempt: (row: unknown) => boolean }).isNormalWaitExempt(childRow)
        return { quiescent: true }
      }
      await domain.takeOverExecution({
        opId: 'w1-takeover-mig',
        targetSurface: 'codex-cli',
        targetSessionId: 's-mig-2',
        workspace: repo,
        scope: 'ticket',
        ticketIds: [parent!.id],
      }, { memory: adapter })
      adapter.confirmQuiescence = origConfirm
      assert.equal(parentFrozenDuringTakeover, true)
      assert.equal(childFrozenDuringTakeover, true, '子工单应继承父工单迁移冻结状态')
      assert.equal(watchdogExemptDuringTakeover, true, 'Watchdog 应豁免父工单迁移冻结中的子工单')
    } finally {
      domain.close()
    }
  })
})

test('Wave 2: ResidentRouter 轮换前重注滚动摘要、淘汰旧会话凭证并无损归档 Token', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    initGitRepo(ws)
    const paths = resolvePaths({ homeDir: join(root, 'sa-home') })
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
          sid = `fake-router-${seq}`
          live = true
          tokens.push(ctx.rotateSessionToken())
          ctx.onSessionSpawned?.(sid, null)
        }
        ctx.onUsagePayload?.({
          usage: {
            inputTokens: 100,
            cachedInputTokens: 600,
            outputTokens: 50,
            totalTokens: 750,
          },
        }, 'agy-cli', true)
        return { reply: `turn-${prompts.length}`, hostSessionId: sid!, modelStatus: null }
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
      maxSessionTurns: 2,
      maxSessionCachedTokens: 1_000,
      hostDrivers: { 'agy-cli': fakeDriver },
    })
    try {
      const turn = async (text: string) => router.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'win-rot',
        workspace: ws,
        text,
      })
      await turn('first unique alpha')
      const tok1 = tokens[0]!
      assert.equal(router.getRotationCount('agy-cli'), 0)
      assert.equal(prompts[0]!.includes('前序对话连续性摘要'), false)
      await turn('second beta')
      assert.equal(router.getRotationCount('agy-cli'), 0)
      assert.equal(prompts[1]!.includes('前序对话连续性摘要'), false, '会话内续轮不应重复注入摘要')
      await turn('third gamma')
      assert.equal(router.getRotationCount('agy-cli'), 1, '达到 maxSessionTurns 后应触发轮换')
      assert.equal(tokens.length, 2)
      assert.notEqual(tokens[1], tok1)
      assert.equal(prompts[2]!.includes('前序对话连续性摘要'), true, '触发轮换的新回合必须重新注入滚动摘要')
      assert.equal(router.verifyToken(tok1), false, '轮换前旧会话凭证必须立即失效')
      assert.equal(router.getTokenUsage()?.totalTokens, 2250, '轮换后累计 Token 不得丢失')
    } finally {
      await router.close()
      domain.close()
    }
  })
})

test('Wave 2: CoordinatorControlPlane 幂等写入 cancel-intent、Store.takeOverTicket 符号链接迁移与进程组守护', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    initGitRepo(ws)
    const alias = join(root, 'repo-alias')
    symlinkSync(ws, alias)
    const paths = resolvePaths({ homeDir: join(root, 'sa-home') })
    const workspaces = new WorkspaceManager({ paths })
    const adapter = new InMemoryExecutorAdapter()
    const domain = new Domain({ dbPath: paths.dbPath, settings: DEFAULT_HOST_ROUTING_SETTINGS, workspaces })
    const outboxRelay = new OutboxRelay({
      store: domain.store,
      coalesceMs: 0,
      listSessions: () => [],
      notificationsEnabled: false,
    })
    const supervisor = new AssignmentSupervisor({
      domain,
      paths,
      adapters: { memory: adapter },
      onDrainOutbox: () => {},
      onNotifyChange: () => {},
      onNotifyTerminalDesktop: () => {},
      onNotifyAttentionDesktop: () => {},
    })
    const cp = new CoordinatorControlPlane({
      domain,
      supervisor,
      outboxRelay,
      drainOutbox: () => {},
      notifyChange: () => {},
      notifyPendingAttentions: () => {},
    })
    try {
      const [ticket] = domain.submit({
        opId: 'cp-1',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'win-a' },
        message: 'write test',
        tasks: [{ title: 'write task', instructions: 'do write', mode: 'write', role: 'worker' }],
      })
      const started = domain.beginLaunch(ticket!.id)!
      const handle = await adapter.startAssignment(started.ctx, started.roleModel)
      domain.confirmLaunch({ ticketId: ticket!.id, assignmentId: started.ctx.assignmentId, generation: 1, launchAttemptId: started.ctx.launchAttemptId, handle })
      domain.store.enqueueOutbox({
        id: 'ob-sym-1',
        channel: { source: 'local:agy-cli', thread: 'win-a', address: { surface: 'agy-cli', clientSessionId: 'win-a', workspace: ws } },
        kind: 'reply',
        ticketId: ticket!.coreId,
        text: 'hello',
      }, false)
      const moved = cp.takeoverSingleTicket({ id: ticket!.id, surface: 'agy-cli', workspace: alias, clientSessionId: 'win-b', expectedRevision: 0 })
      assert.equal(moved.foregroundRevision, 1)
      assert.equal(moved.pending, 1)

      domain.observeWorkerEvent({
        ticketId: ticket!.id,
        assignmentId: handle.assignmentId,
        generation: 1,
        kind: 'timeout',
        message: 'unconfirmed',
      })
      assert.equal(domain.get(ticket!.id)?.status, 'needs_reconcile')
      adapter.confirmQuiescence = async () => ({ quiescent: false, reason: 'still running' })
      const res = await cp.controlOrReconcile({
        opId: 'cp-cancel-1',
        id: ticket!.id,
        action: 'cancel',
        expectedRevision: 1,
        expectedChannel: { surface: 'agy-cli', clientSessionId: 'win-b' },
        expectedWorkspace: ws,
        actor: { surface: 'agy-cli', clientSessionId: 'win-b' },
      })
      assert.equal(res.ticket.stopTarget, 'cancelled')
      assert.ok(domain.store.listLeases().some(l => l.ticketId === ticket!.id), '未确认静默时写租约不得提前释放')

      assert.equal(isCodexWriteCommandAutoApproved({ command: "/bin/zsh -lc 'npm test'", cwd: ws, workspaceDir: ws, gitDeliveryMode: 'local_only' }), true)
      assert.equal(isCodexWriteCommandAutoApproved({ command: "/bin/sh -c 'rm -rf src'", cwd: ws, workspaceDir: ws, gitDeliveryMode: 'local_only' }), false)
      assert.equal(isCodexWriteCommandAutoApproved({ command: 'git push origin main', cwd: ws, workspaceDir: ws, gitDeliveryMode: 'local_only' }), false)
      assert.equal(isCodexWriteCommandAutoApproved({ command: 'npm test', cwd: root, workspaceDir: ws, gitDeliveryMode: 'local_only' }), false)

      const tag = `sa-w2-pg-${Date.now()}`
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        env: { ...process.env, SA_ASSIGNMENT_ID: tag },
        stdio: 'ignore',
      })
      assert.ok(child.pid && child.pid > 0)
      try {
        assert.equal(assertNoAssignmentProcessesSync([tag]).has(tag), true)
        const preserved = await terminateAssignmentProcessTree({
          assignmentId: tag,
          excludePids: [child.pid],
          stopGraceMs: 300,
          killWaitMs: 300,
        })
        assert.deepEqual(preserved, [], 'excludePids 保护的共享宿主进程不得被误杀')
        assert.equal(assertNoAssignmentProcessesSync([tag]).has(tag), true)
        const left = await terminateAssignmentProcessTree({
          assignmentId: tag,
          stopGraceMs: 500,
          killWaitMs: 300,
        })
        assert.deepEqual(left, [])
      } finally {
        try { child.kill('SIGKILL') } catch {}
      }
    } finally {
      outboxRelay.stop()
      await supervisor.stop()
      domain.close()
    }
  })
})

test('审批意图复合词与疑问/引号反例: 后端与面板同源一致且经真实 Fast Path 拒绝/放行', async () => {
  const html = renderPanelHtml()
  const fnMatch = /function classifyApprovalOption\(optText\)\s*\{[\s\S]*?\n\}/.exec(html)
  assert.ok(fnMatch, '面板 HTML 应内联 classifyApprovalOption')
  const panelClassify = new Function(`${fnMatch![0]}; return classifyApprovalOption;`)() as (v: unknown) => string

  const cases: readonly [string, 'allow' | 'deny' | 'unknown'][] = [
    ['允许', 'allow'],
    ['批准。', 'allow'],
    ['允许执行', 'allow'],
    ['批准执行', 'allow'],
    ['同意执行', 'allow'],
    ['确认执行', 'allow'],
    ['放行执行', 'allow'],
    ['继续执行', 'allow'],
    ['仅本次允许', 'allow'],
    ['allow_once', 'allow'],
    ['allow execution', 'allow'],
    ['拒绝执行', 'deny'],
    ['不允许执行', 'deny'],
    ['不批准执行', 'deny'],
    ['不同意', 'deny'],
    ['不要执行', 'deny'],
    ['暂不执行', 'deny'],
    ['取消', 'deny'],
    ['do not allow', 'deny'],
    ['允许？', 'unknown'],
    ['允许执行?', 'unknown'],
    ['批准执行？', 'unknown'],
    ['"允许执行"', 'unknown'],
    ['「允许」', 'unknown'],
  ]
  for (const [text, expected] of cases) {
    assert.equal(classifyApprovalOptionIntent(text), expected, `后端 classifyApprovalOptionIntent(${JSON.stringify(text)})`)
    assert.equal(panelClassify(text), expected, `面板 classifyApprovalOption(${JSON.stringify(text)})`)
  }

  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    initGitRepo(ws)
    const paths = resolvePaths({ homeDir: join(root, 'sa-home') })
    const mem = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: mem },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    const port = await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'att-compound-1',
        workspace: ws,
        message: '复合审批测试',
        channel: { surface: 'agy-cli', clientSessionId: 'win-att' },
        tasks: [{ title: '复合审批', instructions: 'run', mode: 'live_read', role: 'worker', targetPool: 'agy-cli' }],
      })
      await coord.domain.dispatchTick({ memory: mem })
      const launched = coord.domain.get(ticket!.id)!
      const postTurn = async (text: string, triggerId: string) => {
        const res = await fetch(`http://127.0.0.1:${port}/router/turn`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
          body: JSON.stringify({ surface: 'agy-cli', clientSessionId: 'win-att', workspace: ws, text, triggerId }),
        })
        assert.equal(res.status, 200)
        return await res.json() as { route: string; routerInvoked: boolean }
      }

      const att1 = coord.domain.raiseAttention({
        id: launched.id,
        assignmentId: launched.assignmentId!,
        generation: launched.generation,
        kind: 'approval',
        prompt: '是否允许删除？',
        options: ['允许执行', '拒绝执行'],
      })
      const r1 = await postTurn('拒绝执行', 'trg-att-deny')
      assert.equal(r1.route, 'fast_path')
      assert.equal(r1.routerInvoked, false)
      assert.equal((coord.domain.store.getAttention(att1.id)?.response as { allow?: boolean } | null)?.allow, false)

      const att2 = coord.domain.raiseAttention({
        id: launched.id,
        assignmentId: launched.assignmentId!,
        generation: launched.generation,
        kind: 'approval',
        prompt: '是否允许输出摘要？',
        options: ['允许执行', '拒绝执行'],
      })
      const r2 = await postTurn('允许执行', 'trg-att-allow')
      assert.equal(r2.route, 'fast_path')
      assert.equal(r2.routerInvoked, false)
      assert.equal((coord.domain.store.getAttention(att2.id)?.response as { allow?: boolean } | null)?.allow, true)
    } finally {
      await coord.stop()
    }
  })
})
