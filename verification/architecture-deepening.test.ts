import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type WorkerHandle, type WorkerInput } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { formatWorkerInputEnvelope } from '../src/input-evidence.ts'
import { formatInboxReceiptLines } from '../src/inbox.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { resolvePaths } from '../src/paths.ts'
import { getTicketMeta } from '../src/subtasks.ts'
import { detectWatchdogAnomaly, inspectTranscriptForAnomalies } from '../src/watchdog-anomaly.ts'
import { classifyApprovalOptionIntent } from '../src/workspace-guard.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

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
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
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
