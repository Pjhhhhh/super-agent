import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolveAgyBrainDirCandidates, resolveAgyTranscriptPath } from './adapters/agy-result.ts'
import { resolveCodexRolloutPath } from './adapters/codex-transcript.ts'
import type { DoctorHooksInfo, DoctorSettingsHealth } from './cli-contracts.ts'
import type { PoolKey } from './contracts.ts'
import { listenInbox } from './inbox.ts'
import { resolvePaths } from './paths.ts'
import { inspectTranscriptExecutionHealth } from './adapters/codex-transcript.ts'

export interface CanaryCheckResult {
  readonly id: 'readonly' | 'isolated_write' | 'pause_then_cancel' | 'outbox_drain'
  readonly ok: boolean
  readonly ticketId?: string | null
  readonly status?: string | null
  readonly workspaceDir?: string | null
  readonly mainDirClean?: boolean
  readonly shellExecuted?: boolean
  readonly ptyErrorCount?: number
  readonly writeArtifactVerified?: boolean
  readonly transcriptPath?: string | null
  readonly approvalCount?: number
  readonly error?: string
  readonly durationMs: number
}

export interface CanarySuiteResult {
  readonly ok: boolean
  readonly surface: PoolKey
  readonly durationMs: number
  readonly checks: readonly CanaryCheckResult[]
  readonly sandboxDir: string
  readonly outboxDrained?: number
}

export interface CanaryMcpCaller {
  callTool(toolName: string, args: Record<string, unknown>, surface: PoolKey, sessionId: string, workspace: string): Promise<Record<string, unknown>>
}

export interface RunCanarySuiteOptions {
  readonly homeDir: string
  readonly surface?: PoolKey
  readonly sandboxRoot?: string
  readonly timeoutMs?: number
  readonly pollIntervalMs?: number
  readonly caller: CanaryMcpCaller
  readonly skipPauseCancelWait?: boolean
  readonly verifyRealExecution?: boolean
  readonly codexHomeDir?: string
  readonly drainOutbox?: (args: {
    readonly surface: PoolKey
    readonly clientSessionId: string
    readonly workspace: string
  }) => Promise<number>
}

interface WorkerHandleRow {
  readonly workspaceDir: string | null
  readonly hostSessionId: string | null
  readonly adapter: string | null
  readonly assignmentId: string | null
  readonly generation: number | null
  readonly dbError?: string
}

function openReadOnlyDb(dbPath: string): DatabaseSync {
  if (!existsSync(dbPath)) throw new Error(`missing db: ${dbPath}`)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  db.exec('PRAGMA busy_timeout = 5000;')
  return db
}

function initCanaryRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(repoDir, 'CANARY.txt'), 'canary-ok\n', 'utf8')
  git('add', 'CANARY.txt')
  git('-c', 'user.email=canary@example.invalid', '-c', 'user.name=Canary', 'commit', '-m', 'canary init')
  return realpathSync(repoDir)
}

function isRepoClean(repoDir: string): boolean {
  const out = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  return out === ''
}

function readWorkerHandleFromDb(dbPath: string, ticketId: string): WorkerHandleRow {
  try {
    const db = openReadOnlyDb(dbPath)
    try {
      const row = db.prepare('SELECT workspace_dir, host_session_id, adapter, assignment_id, generation FROM sa_worker_handle WHERE ticket_id = ? ORDER BY generation DESC LIMIT 1').get(ticketId) as Record<string, unknown> | undefined
      return {
        workspaceDir: typeof row?.workspace_dir === 'string' ? row.workspace_dir : null,
        hostSessionId: typeof row?.host_session_id === 'string' ? row.host_session_id : null,
        adapter: typeof row?.adapter === 'string' ? row.adapter : null,
        assignmentId: typeof row?.assignment_id === 'string' ? row.assignment_id : null,
        generation: typeof row?.generation === 'number' ? row.generation : null,
      }
    } finally { db.close() }
  } catch (err) {
    return { workspaceDir: null, hostSessionId: null, adapter: null, assignmentId: null, generation: null, dbError: err instanceof Error ? err.message : String(err) }
  }
}

function countTicketApprovalsFromDb(dbPath: string, ticketId: string): number {
  try {
    const db = openReadOnlyDb(dbPath)
    try {
      const row = db.prepare("SELECT COUNT(*) AS cnt FROM sa_attention WHERE ticket_id = ? AND kind = 'approval'").get(ticketId) as { cnt?: unknown } | undefined
      return typeof row?.cnt === 'number' && Number.isFinite(row.cnt) ? row.cnt : -1
    } finally { db.close() }
  } catch { return -1 }
}

function findWorkerTranscriptPath(homeDir: string, handle: WorkerHandleRow, codexHomeDir?: string): string | null {
  const sessionId = handle.hostSessionId?.trim() ?? ''
  if (handle.adapter === 'codex-app-server') {
    if (!sessionId) return null
    return resolveCodexRolloutPath({
      threadId: sessionId,
      ...(codexHomeDir ? { codexHomeDir } : {}),
      skipNegativeCache: true,
    })
  }
  const brainDirs = resolveAgyBrainDirCandidates({
    homeDir,
    assignmentId: handle.assignmentId,
    generation: handle.generation,
  })
  return resolveAgyTranscriptPath({
    brainDirs,
    hostSessionId: sessionId,
    preferFull: false,
    allowSingleDirFallback: true,
  })
}

function inspectTranscriptHealth(transcriptPath: string | null): { readonly ptyErrorCount: number; readonly shellExecuted: boolean } {
  return inspectTranscriptExecutionHealth(transcriptPath)
}

function readAssignmentModelProofOk(dbPath: string, assignmentId: string | null, generation: number | null, strictReal: boolean, isRealAdapter: boolean): { readonly ok: boolean; readonly status: string | null } {
  const mustVerify = strictReal && isRealAdapter
  if (!assignmentId || generation === null) return mustVerify ? { ok: false, status: 'missing_handle' } : { ok: true, status: null }
  try {
    const db = openReadOnlyDb(dbPath)
    try {
      const row = db.prepare("SELECT value FROM sa_aggregate WHERE kind='assignment_model' AND id=?").get(`${assignmentId}:${generation}`) as { value?: string } | undefined
      if (!row?.value) return mustVerify ? { ok: false, status: 'missing_assignment_model' } : { ok: true, status: null }
      const parsed = JSON.parse(row.value) as Record<string, unknown>
      const proof = typeof parsed.modelProof === 'string' ? parsed.modelProof : null
      const bad = proof === 'unconfirmed' || proof === 'mismatch' || parsed.modelUnconfirmed === true || parsed.modelMismatch === true
      if (bad) return { ok: false, status: proof ?? 'unconfirmed' }
      const hasTarget = Boolean(parsed.specifiedModel || parsed.requestedModel || parsed.specifiedReasoningEffort)
      if (!hasTarget) return { ok: true, status: proof ?? 'host_default' }
      if (mustVerify && proof !== 'confirmed' && parsed.modelConfirmed !== true) return { ok: false, status: proof ?? 'unconfirmed' }
      return { ok: true, status: proof ?? 'confirmed' }
    } finally { db.close() }
  } catch { return mustVerify ? { ok: false, status: 'db_error' } : { ok: true, status: null } }
}

function countPendingOutboxForSession(dbPath: string, sessionId: string): number {
  try {
    const db = openReadOnlyDb(dbPath)
    try {
      const row = db.prepare("SELECT COUNT(*) AS cnt FROM sa_outbox WHERE status='pending' AND channel_thread=?").get(sessionId) as { cnt?: unknown } | undefined
      return typeof row?.cnt === 'number' && Number.isFinite(row.cnt) ? row.cnt : -1
    } finally { db.close() }
  } catch { return -1 }
}

function countActiveLeaseForTicket(dbPath: string, ticketId: string): number {
  try {
    const db = openReadOnlyDb(dbPath)
    try {
      const row = db.prepare('SELECT COUNT(*) AS cnt FROM sa_lease WHERE ticket_id=?').get(ticketId) as { cnt?: unknown } | undefined
      return typeof row?.cnt === 'number' && Number.isFinite(row.cnt) ? row.cnt : -1
    } finally { db.close() }
  } catch { return -1 }
}

function verifyWriteArtifact(repoDir: string, _workerWs: string | null): boolean {
  const mainTarget = join(repoDir, 'CANARY_WRITE.txt')
  if (!isRepoClean(repoDir) || !existsSync(mainTarget)) return false
  try {
    return readFileSync(mainTarget, 'utf8').trim() === 'canary-write-ok'
  } catch {
    return false
  }
}

async function pollTicketSnapshot(
  caller: CanaryMcpCaller,
  surface: PoolKey,
  sessionId: string,
  workspace: string,
  ticketId: string,
  terminalStatuses: ReadonlySet<string>,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<{ readonly status: string | null; readonly deliveryStage: string | null }> {
  const deadline = Date.now() + timeoutMs
  let lastStatus: string | null = null
  let lastStage: string | null = null
  while (Date.now() < deadline) {
    const res = await caller.callTool('sa_status', { workspace, surface, includeArchived: true }, surface, sessionId, workspace)
    const tickets = Array.isArray(res.tickets) ? (res.tickets as Array<Record<string, unknown>>) : []
    const found = tickets.find(t => String(t.id ?? '') === ticketId)
    if (found && typeof found.status === 'string') {
      lastStatus = found.status
      lastStage = typeof found.deliveryStage === 'string' ? found.deliveryStage : null
      if (terminalStatuses.has(lastStatus)) return { status: lastStatus, deliveryStage: lastStage }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise(r => setTimeout(r, Math.min(pollIntervalMs, remaining)))
  }
  return { status: lastStatus, deliveryStage: lastStage }
}
async function pollTicketStatus(c: CanaryMcpCaller, s: PoolKey, sid: string, ws: string, tid: string, ts: ReadonlySet<string>, tm: number, pi: number): Promise<string | null> { return (await pollTicketSnapshot(c, s, sid, ws, tid, ts, tm, pi)).status }

function extractFirstTicketId(submitResult: Record<string, unknown>): string | null {
  const tickets = Array.isArray(submitResult.tickets) ? (submitResult.tickets as Array<Record<string, unknown>>) : []
  const first = tickets[0]
  if (first && typeof first.id === 'string') return first.id
  if (Array.isArray(submitResult.ticketIds) && typeof submitResult.ticketIds[0] === 'string') return submitResult.ticketIds[0]
  if (typeof submitResult.id === 'string') return submitResult.id
  return null
}

export async function runCanarySuite(options: RunCanarySuiteOptions): Promise<CanarySuiteResult> {
  const startedAt = Date.now()
  const surface: PoolKey = options.surface ?? 'agy-cli'
  const timeoutMs = options.timeoutMs ?? 60_000
  const pollIntervalMs = options.pollIntervalMs ?? 200
  const paths = resolvePaths({ homeDir: options.homeDir })
  const sandboxParent = options.sandboxRoot ?? tmpdir()
  mkdirSync(sandboxParent, { recursive: true })
  const sandboxDir = mkdtempSync(join(sandboxParent, 'sa-canary-'))
  const repoDir = initCanaryRepo(join(sandboxDir, 'repo'))
  const sessionId = `canary-${Date.now()}`
  const checks: CanaryCheckResult[] = []
  let allocatedWriteWorktree: string | null = null

  try {
    const readStart = Date.now()
    try {
      const submitRes = await options.caller.callTool('sa_submit', {
        workspace: repoDir,
        surface,
        clientSessionId: sessionId,
        message: '金丝雀只读检查：通过 Shell 读取 CANARY.txt 与 Git 短哈希并汇报。',
        tasks: [{ title: 'Canary read', instructions: '通过 Shell 命令（如 cat CANARY.txt && git rev-parse --short HEAD）读取 CANARY.txt 内容与当前 Git 短哈希并原样汇报，不要修改任何文件。', mode: 'live_read', role: 'worker', complexity: 'simple' }],
      }, surface, sessionId, repoDir)
      const ticketId = extractFirstTicketId(submitRes)
      if (!ticketId) throw new Error('未返回只读金丝雀工单 ID')
      const snap = await pollTicketSnapshot(options.caller, surface, sessionId, repoDir, ticketId, new Set(['completed', 'failed', 'cancelled']), timeoutMs, pollIntervalMs)
      const status = snap.status
      const mainClean = isRepoClean(repoDir)
      const handle = readWorkerHandleFromDb(paths.dbPath, ticketId)
      const transcriptPath = findWorkerTranscriptPath(paths.homeDir, handle, options.codexHomeDir)
      const health = inspectTranscriptHealth(transcriptPath)
      const approvalCount = countTicketApprovalsFromDb(paths.dbPath, ticketId)
      const strictReal = options.verifyRealExecution === true
      const handleExists = !handle.dbError && handle.adapter !== null && handle.assignmentId !== null
      const isRealAdapter = Boolean(handle.adapter && handle.adapter !== 'memory')
      const shellOk = !strictReal || !isRealAdapter || (transcriptPath !== null && health.shellExecuted)
      const approvalOk = !strictReal || approvalCount === 0
      const proof = readAssignmentModelProofOk(paths.dbPath, handle.assignmentId, handle.generation, strictReal, isRealAdapter || handle.adapter === null)
      const modelProofOk = !strictReal || (handleExists && (!isRealAdapter || proof.ok))
      const stageOk = !strictReal || snap.deliveryStage === 'delivered'
      const ok = status === 'completed' && stageOk && mainClean && health.ptyErrorCount === 0 && shellOk && approvalOk && modelProofOk
      checks.push({
        id: 'readonly',
        ok,
        ticketId,
        status,
        mainDirClean: mainClean,
        shellExecuted: health.shellExecuted,
        ptyErrorCount: health.ptyErrorCount,
        transcriptPath,
        approvalCount,
        durationMs: Date.now() - readStart,
        ...(!ok ? { error: `只读金丝雀未达标: status=${status}, stage=${snap.deliveryStage ?? 'null'}, mainClean=${mainClean}, ptyErrors=${health.ptyErrorCount}, shellExecuted=${health.shellExecuted}, approvals=${approvalCount}, modelProof=${proof.status ?? 'null'}` } : {}),
      })
    } catch (err) {
      checks.push({
        id: 'readonly',
        ok: false,
        durationMs: Date.now() - readStart,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    const writeStart = Date.now()
    try {
      const submitRes = await options.caller.callTool('sa_submit', {
        workspace: repoDir,
        surface,
        clientSessionId: sessionId,
        message: '金丝雀隔离写检查：在隔离工作树写入 CANARY_WRITE.txt 并通过 Shell 核验。',
        tasks: [{ title: 'Canary write', instructions: surface === 'codex-cli'
          ? '在当前隔离工作树中创建 CANARY_WRITE.txt（内容为 canary-write-ok），通过 Shell 命令（如 test -f CANARY_WRITE.txt && cat CANARY_WRITE.txt）核验后直接汇报（请勿执行 git add/commit/push）。'
          : '在当前隔离工作树中创建 CANARY_WRITE.txt（内容为 canary-write-ok），通过 Shell 命令（如 test -f CANARY_WRITE.txt && cat CANARY_WRITE.txt）核验并执行 git add CANARY_WRITE.txt && git commit -m "chore: canary write" 提交到当前分支（严禁 git push）后汇报。', mode: 'write', role: 'worker', complexity: 'simple', gitDeliveryMode: 'local_only' }],
      }, surface, sessionId, repoDir)
      const ticketId = extractFirstTicketId(submitRes)
      if (!ticketId) throw new Error('未返回写金丝雀工单 ID')
      const snap = await pollTicketSnapshot(options.caller, surface, sessionId, repoDir, ticketId, new Set(['completed', 'failed', 'cancelled']), timeoutMs, pollIntervalMs)
      const status = snap.status
      const handle = readWorkerHandleFromDb(paths.dbPath, ticketId)
      const workerWs = handle.workspaceDir
      const isolated = Boolean(workerWs && workerWs !== repoDir && workerWs.includes('/worktrees/'))
      if (isolated && workerWs) allocatedWriteWorktree = workerWs
      const mainClean = isRepoClean(repoDir)
      const transcriptPath = findWorkerTranscriptPath(paths.homeDir, handle, options.codexHomeDir)
      const health = inspectTranscriptHealth(transcriptPath)
      const approvalCount = countTicketApprovalsFromDb(paths.dbPath, ticketId)
      const writeArtifactVerified = verifyWriteArtifact(repoDir, workerWs)
      const strictReal = options.verifyRealExecution === true
      const handleExists = !handle.dbError && handle.adapter !== null && handle.assignmentId !== null
      const isRealAdapter = Boolean(handle.adapter && handle.adapter !== 'memory')
      const artifactOk = !strictReal || writeArtifactVerified
      const shellOk = !strictReal || !isRealAdapter || (transcriptPath !== null && health.shellExecuted)
      const worktreeReclaimed = !strictReal || !isRealAdapter || !workerWs || !existsSync(workerWs)
      const approvalOk = !strictReal || approvalCount === 0
      const proof = readAssignmentModelProofOk(paths.dbPath, handle.assignmentId, handle.generation, strictReal, isRealAdapter || handle.adapter === null)
      const modelProofOk = !strictReal || (handleExists && (!isRealAdapter || proof.ok))
      const stageOk = !strictReal || snap.deliveryStage === 'delivered'
      const ok = status === 'completed' && stageOk && isolated && (!strictReal || mainClean) && health.ptyErrorCount === 0 && artifactOk && shellOk && worktreeReclaimed && approvalOk && modelProofOk
      checks.push({
        id: 'isolated_write',
        ok,
        ticketId,
        status,
        workspaceDir: workerWs,
        mainDirClean: mainClean,
        shellExecuted: health.shellExecuted,
        ptyErrorCount: health.ptyErrorCount,
        writeArtifactVerified,
        transcriptPath,
        approvalCount,
        durationMs: Date.now() - writeStart,
        ...(!ok ? { error: `写金丝雀未达标: status=${status}, stage=${snap.deliveryStage ?? 'null'}, workerWs=${workerWs ?? 'null'}, mainClean=${mainClean}, ptyErrors=${health.ptyErrorCount}, artifact=${writeArtifactVerified}, shellExecuted=${health.shellExecuted}, reclaimed=${worktreeReclaimed}, approvals=${approvalCount}, modelProof=${proof.status ?? 'null'}` } : {}),
      })
    } catch (err) {
      checks.push({
        id: 'isolated_write',
        ok: false,
        durationMs: Date.now() - writeStart,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    const ctrlStart = Date.now()
    try {
      const submitRes = await options.caller.callTool('sa_submit', {
        workspace: repoDir,
        surface,
        clientSessionId: sessionId,
        message: '金丝雀控制检查：暂停后取消。',
        tasks: [{ title: 'Canary control', instructions: '等待控制指令。', mode: 'live_read', role: 'worker', complexity: 'simple' }],
      }, surface, sessionId, repoDir)
      const ticketId = extractFirstTicketId(submitRes)
      if (!ticketId) throw new Error('未返回控制金丝雀工单 ID')
      await options.caller.callTool('sa_control', { id: ticketId, action: 'pause', surface, clientSessionId: sessionId }, surface, sessionId, repoDir)
      const pausedStatus = await pollTicketStatus(options.caller, surface, sessionId, repoDir, ticketId, new Set(['paused', 'cancelled', 'completed', 'failed']), timeoutMs, pollIntervalMs)
      await options.caller.callTool('sa_control', { id: ticketId, action: 'cancel', surface, clientSessionId: sessionId }, surface, sessionId, repoDir)
      const finalStatus = await pollTicketStatus(options.caller, surface, sessionId, repoDir, ticketId, new Set(['cancelled', 'completed', 'failed']), timeoutMs, pollIntervalMs)
      const leaseRemaining = options.verifyRealExecution === true ? countActiveLeaseForTicket(paths.dbPath, ticketId) : 0
      const pauseOk = options.verifyRealExecution === true ? pausedStatus === 'paused' : (pausedStatus === 'paused' || pausedStatus === 'cancelled')
      const ok = pauseOk && finalStatus === 'cancelled' && leaseRemaining === 0
      checks.push({
        id: 'pause_then_cancel',
        ok,
        ticketId,
        status: finalStatus,
        durationMs: Date.now() - ctrlStart,
        ...(!ok ? { error: `控制金丝雀未达标: paused=${pausedStatus}, final=${finalStatus}, leases=${leaseRemaining}` } : {}),
      })
    } catch (err) {
      checks.push({
        id: 'pause_then_cancel',
        ok: false,
        durationMs: Date.now() - ctrlStart,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    let outboxDrained = 0
    let outboxDrainError: string | null = null
    let pendingRemaining = 0
    if (options.drainOutbox) {
      try {
        outboxDrained = await options.drainOutbox({ surface, clientSessionId: sessionId, workspace: repoDir })
      } catch (err) {
        outboxDrainError = err instanceof Error ? err.message : String(err)
      }
      pendingRemaining = countPendingOutboxForSession(paths.dbPath, sessionId)
      if (outboxDrainError || pendingRemaining !== 0) {
        checks.push({
          id: 'outbox_drain', ok: false, durationMs: 0,
          error: outboxDrainError ? `金丝雀回执排空失败: ${outboxDrainError}` : pendingRemaining < 0 ? '金丝雀回执账本查询失败' : `金丝雀回执排空后仍滞留 ${pendingRemaining} 条 pending`,
        })
      }
    }

    return {
      ok: checks.every(c => c.ok),
      surface,
      durationMs: Date.now() - startedAt,
      checks,
      sandboxDir,
      outboxDrained,
    }
  } finally {
    if (allocatedWriteWorktree && existsSync(allocatedWriteWorktree)) {
      try { execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', allocatedWriteWorktree], { stdio: 'ignore' }) } catch {}
      try {
        const parentHashDir = dirname(allocatedWriteWorktree)
        if (existsSync(parentHashDir) && readdirSync(parentHashDir).length === 0) rmdirSync(parentHashDir)
      } catch {}
    }
    try { rmSync(sandboxDir, { recursive: true, force: true }) } catch {}
  }
}

export async function drainCanaryOutboxViaInbox(
  conn: { readonly port: number; readonly authToken: string },
  args: { readonly surface: PoolKey; readonly clientSessionId: string; readonly workspace: string },
): Promise<number> {
  let drained = 0
  for (let i = 0; i < 10; i++) {
    let received = 0
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 600)
    try {
      await listenInbox({
        surface: args.surface,
        clientSessionId: args.clientSessionId,
        workspace: args.workspace,
        once: true,
        signal: abort.signal,
        connect: () => conn,
        display: async items => {
          received += items.length
          drained += items.length
        },
      })
    } catch (err) {
      if (abort.signal.aborted) break
      throw err
    } finally {
      clearTimeout(timer)
    }
    if (received === 0) break
  }
  return drained
}

export function readHookCommandFromFile(filePath: string, host: 'agy' | 'codex'): string | null {
  if (!existsSync(filePath)) return null
  try {
    const parsedJson = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    if (host === 'agy') {
      const group = (parsedJson['super-agent-auto-route'] as Record<string, unknown> | undefined)
        ?? (parsedJson.hooks as Record<string, unknown> | undefined)
      const pre = group?.PreInvocation ?? (parsedJson.hooks as Record<string, unknown> | undefined)?.PreInvocation
      const entries = Array.isArray(pre) ? pre : []
      for (const entry of entries) {
        const hooks = Array.isArray((entry as Record<string, unknown>)?.hooks) ? ((entry as Record<string, unknown>).hooks as unknown[]) : [entry]
        for (const h of hooks) {
          const cmd = (h as Record<string, unknown>)?.command
          if (typeof cmd === 'string' && cmd.includes('auto-route-hook.mjs')) return cmd
        }
      }
      const match = /([^"]*auto-route-hook\.mjs[^"]*)/.exec(JSON.stringify(parsedJson))
      return match ? match[1]! : null
    }
    const hooksObj = (parsedJson.hooks as Record<string, unknown> | undefined) ?? parsedJson
    for (const value of Object.values(hooksObj)) {
      if (!Array.isArray(value)) continue
      for (const entry of value) {
        const nested = Array.isArray((entry as Record<string, unknown>)?.hooks) ? ((entry as Record<string, unknown>).hooks as unknown[]) : [entry]
        for (const h of nested) {
          const cmd = (h as Record<string, unknown>)?.command
          if (typeof cmd === 'string' && cmd.includes('auto-route-hook.mjs')) return cmd
        }
      }
    }
    return null
  } catch {
    return null
  }
}

export function inspectDoctorDiagnostics(options: {
  readonly agyHooksPath: string
  readonly codexHooksPath: string
  readonly settingsFile: string
  readonly launchdPointsToRelease: boolean
  readonly agyAppConfigPath?: string
}): { readonly hooks: DoctorHooksInfo; readonly settingsHealth: DoctorSettingsHealth } {
  const agyCommand = readHookCommandFromFile(options.agyHooksPath, 'agy')
  const codexCommand = readHookCommandFromFile(options.codexHooksPath, 'codex')
  const agyPointsToRelease = Boolean(agyCommand && (agyCommand.includes('/releases/') || agyCommand.includes('/current/bin/auto-route-hook.mjs')))
  const codexPointsToRelease = Boolean(codexCommand && (codexCommand.includes('/releases/') || codexCommand.includes('/current/bin/auto-route-hook.mjs')))
  const hookTargetSkew = Boolean(
    (agyCommand && options.launchdPointsToRelease && !agyPointsToRelease)
    || (codexCommand && options.launchdPointsToRelease && !codexPointsToRelease),
  )
  const settingsIssues: string[] = []
  let agyCliWorkerRole: string | null = null
  let agyAppWorkerRole: string | null = null
  let hasTaskModels = false
  let usesAgyAppOrchestrator = false
  const readModelName = (role: unknown): string | null => {
    if (typeof role === 'string') return role
    if (role && typeof role === 'object' && 'model' in role) {
      const m = (role as { model?: unknown }).model
      return typeof m === 'string' ? m : null
    }
    return null
  }
  const roleUsesAgyAppOrchestrator = (role: unknown, isAgyAppPool: boolean): boolean => {
    const model = readModelName(role)
    if (!model?.includes('orchestrator')) return false
    const orch = role && typeof role === 'object' && 'orchestrator' in role
      ? (role as { orchestrator?: { source?: unknown } }).orchestrator
      : undefined
    const source = typeof orch?.source === 'string' ? orch.source : null
    if (source === 'agy-app') return true
    return isAgyAppPool && source !== 'agy-cli' && source !== 'explicit'
  }
  if (existsSync(options.settingsFile)) {
    try {
      const s = JSON.parse(readFileSync(options.settingsFile, 'utf8')) as {
        pools?: Record<string, { roles?: { worker?: unknown; reviewer?: unknown }; taskModels?: Record<string, unknown> }>
      }
      const agyCliRoles = s.pools?.['agy-cli']?.roles
      const agyAppRoles = s.pools?.['agy-app']?.roles
      agyCliWorkerRole = readModelName(agyCliRoles?.worker)
      agyAppWorkerRole = readModelName(agyAppRoles?.worker)
      usesAgyAppOrchestrator = roleUsesAgyAppOrchestrator(agyAppRoles?.worker, true)
        || roleUsesAgyAppOrchestrator(agyAppRoles?.reviewer, true)
        || roleUsesAgyAppOrchestrator(agyCliRoles?.worker, false)
        || roleUsesAgyAppOrchestrator(agyCliRoles?.reviewer, false)
      hasTaskModels = Boolean(
        (s.pools?.['agy-cli']?.taskModels && Object.keys(s.pools['agy-cli'].taskModels).length > 0)
        || (s.pools?.['agy-app']?.taskModels && Object.keys(s.pools['agy-app'].taskModels).length > 0),
      )
      if ((agyCliWorkerRole?.includes('orchestrator') || agyAppWorkerRole?.includes('orchestrator')) && !hasTaskModels) {
        settingsIssues.push('默认 Worker 仍为 Orchestrator 模型且未配置 taskModels')
      }
    } catch {
      settingsIssues.push('settings.json 解析失败')
    }
  }
  let agyAppModelUnspecified = false
  const agyAppCfgPath = options.agyAppConfigPath ?? join(homedir(), '.gemini', 'config', 'config.json')
  if (existsSync(agyAppCfgPath)) {
    try {
      if (readFileSync(agyAppCfgPath, 'utf8').includes('MODEL_UNSPECIFIED')) {
        agyAppModelUnspecified = true
        if (usesAgyAppOrchestrator) {
          settingsIssues.push('~/.gemini/config/config.json 存在 MODEL_UNSPECIFIED')
        }
      }
    } catch {}
  }
  return {
    hooks: {
      agyHooksPath: options.agyHooksPath,
      codexHooksPath: options.codexHooksPath,
      agyCommand,
      codexCommand,
      agyPointsToRelease,
      codexPointsToRelease,
      hookTargetSkew,
    },
    settingsHealth: {
      settingsPath: options.settingsFile,
      agyCliWorkerRole,
      agyAppWorkerRole,
      hasTaskModels,
      agyAppModelUnspecified,
      issues: settingsIssues,
    },
  }
}
