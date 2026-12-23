import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { PoolKey } from './contracts.ts'
import { resolvePaths } from './paths.ts'

export interface CanaryCheckResult {
  readonly id: 'readonly' | 'isolated_write' | 'pause_then_cancel'
  readonly ok: boolean
  readonly ticketId?: string | null
  readonly status?: string | null
  readonly workspaceDir?: string | null
  readonly mainDirClean?: boolean
  readonly error?: string
  readonly durationMs: number
}

export interface CanarySuiteResult {
  readonly ok: boolean
  readonly surface: PoolKey
  readonly durationMs: number
  readonly checks: readonly CanaryCheckResult[]
  readonly sandboxDir: string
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

function readWorkerWorkspaceFromDb(dbPath: string, ticketId: string): string | null {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = db.prepare('SELECT workspace_dir FROM sa_worker_handle WHERE ticket_id = ? ORDER BY generation DESC LIMIT 1').get(ticketId) as { workspace_dir?: string } | undefined
      return typeof row?.workspace_dir === 'string' ? row.workspace_dir : null
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

async function pollTicketStatus(
  caller: CanaryMcpCaller,
  surface: PoolKey,
  sessionId: string,
  workspace: string,
  ticketId: string,
  terminalStatuses: ReadonlySet<string>,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  let lastStatus: string | null = null
  while (Date.now() < deadline) {
    const res = await caller.callTool('sa_status', { workspace, surface, includeArchived: true }, surface, sessionId, workspace)
    const tickets = Array.isArray(res.tickets) ? (res.tickets as Array<Record<string, unknown>>) : []
    const found = tickets.find(t => String(t.id ?? '') === ticketId)
    if (found && typeof found.status === 'string') {
      lastStatus = found.status
      if (terminalStatuses.has(lastStatus)) return lastStatus
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise(r => setTimeout(r, Math.min(pollIntervalMs, remaining)))
  }
  return lastStatus
}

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

  try {
    const readStart = Date.now()
    try {
      const submitRes = await options.caller.callTool('sa_submit', {
        workspace: repoDir,
        surface,
        clientSessionId: sessionId,
        message: '金丝雀只读检查：读取 CANARY.txt 内容并汇报。',
        tasks: [{ title: 'Canary read', instructions: '读取 CANARY.txt 并原样返回内容。', mode: 'live_read', role: 'worker' }],
      }, surface, sessionId, repoDir)
      const ticketId = extractFirstTicketId(submitRes)
      if (!ticketId) throw new Error('未返回只读金丝雀工单 ID')
      const status = await pollTicketStatus(options.caller, surface, sessionId, repoDir, ticketId, new Set(['completed', 'failed', 'cancelled']), timeoutMs, pollIntervalMs)
      const mainClean = isRepoClean(repoDir)
      const ok = status === 'completed' && mainClean
      checks.push({
        id: 'readonly',
        ok,
        ticketId,
        status,
        mainDirClean: mainClean,
        durationMs: Date.now() - readStart,
        ...(!ok ? { error: `只读金丝雀未达标: status=${status}, mainClean=${mainClean}` } : {}),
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
        message: '金丝雀隔离写检查：在隔离工作树写入 CANARY_WRITE.txt。',
        tasks: [{ title: 'Canary write', instructions: '创建 CANARY_WRITE.txt 内容为 ok 并汇报。', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      }, surface, sessionId, repoDir)
      const ticketId = extractFirstTicketId(submitRes)
      if (!ticketId) throw new Error('未返回写金丝雀工单 ID')
      const status = await pollTicketStatus(options.caller, surface, sessionId, repoDir, ticketId, new Set(['completed', 'failed', 'cancelled']), timeoutMs, pollIntervalMs)
      const workerWs = readWorkerWorkspaceFromDb(paths.dbPath, ticketId)
      const isolated = Boolean(workerWs && workerWs !== repoDir && workerWs.includes('/worktrees/'))
      const ok = status === 'completed' && isolated
      checks.push({
        id: 'isolated_write',
        ok,
        ticketId,
        status,
        workspaceDir: workerWs,
        mainDirClean: isRepoClean(repoDir),
        durationMs: Date.now() - writeStart,
        ...(!ok ? { error: `写金丝雀未达标: status=${status}, workerWs=${workerWs ?? 'null'}` } : {}),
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
        tasks: [{ title: 'Canary control', instructions: '等待控制指令。', mode: 'live_read', role: 'worker' }],
      }, surface, sessionId, repoDir)
      const ticketId = extractFirstTicketId(submitRes)
      if (!ticketId) throw new Error('未返回控制金丝雀工单 ID')
      await options.caller.callTool('sa_control', { id: ticketId, action: 'pause', surface, clientSessionId: sessionId }, surface, sessionId, repoDir)
      const pausedStatus = await pollTicketStatus(options.caller, surface, sessionId, repoDir, ticketId, new Set(['paused', 'cancelled', 'completed', 'failed']), timeoutMs, pollIntervalMs)
      await options.caller.callTool('sa_control', { id: ticketId, action: 'cancel', surface, clientSessionId: sessionId }, surface, sessionId, repoDir)
      const finalStatus = await pollTicketStatus(options.caller, surface, sessionId, repoDir, ticketId, new Set(['cancelled', 'completed', 'failed']), timeoutMs, pollIntervalMs)
      const ok = (pausedStatus === 'paused' || pausedStatus === 'cancelled') && finalStatus === 'cancelled'
      checks.push({
        id: 'pause_then_cancel',
        ok,
        ticketId,
        status: finalStatus,
        durationMs: Date.now() - ctrlStart,
        ...(!ok ? { error: `控制金丝雀未达标: paused=${pausedStatus}, final=${finalStatus}` } : {}),
      })
    } catch (err) {
      checks.push({
        id: 'pause_then_cancel',
        ok: false,
        durationMs: Date.now() - ctrlStart,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    void readFileSync
    return {
      ok: checks.every(c => c.ok),
      surface,
      durationMs: Date.now() - startedAt,
      checks,
      sandboxDir,
    }
  } finally {
    try { rmSync(sandboxDir, { recursive: true, force: true }) } catch {}
  }
}
