import { existsSync, readdirSync, readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TicketStatus } from './contracts.ts'
import type { SuperAgentPaths } from './paths.ts'
import { DEFAULT_HARD_TIMEOUT_MS, DEFAULT_WAKE_GRACE_MS, readMacOsWakeTimeMsAsync } from './watchdog.ts'

interface ObservationOptions {
  now?: () => number
  wakeTime?: () => Promise<number | null>
  timeoutMs?: number
}

async function probe(path: string, timeoutMs: number) {
  let info: { pid?: number, port?: number }
  try {
    info = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { state: 'absent', reason: '未发现 Coordinator 登记' }
      : { state: 'invalid', reason: '无法读取 Coordinator 登记' }
  }
  const pid = info?.pid
  const port = info?.port
  if (!pid || !Number.isSafeInteger(pid) || pid < 1 || port === undefined ||
      !Number.isSafeInteger(port) || port < 0 || port > 65535) {
    return { state: 'invalid', reason: 'Coordinator 进程或端口登记无效' }
  }
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return { state: 'exited', pid, reason: '登记的 Coordinator 进程已退出，需核对原执行' }
    }
    return { state: 'unknown', pid, reason: '无法核实 Coordinator 进程' }
  }
  if (!port) return { state: 'starting', pid, reason: '进程存在，尚未登记监听端口' }

  const signal = AbortSignal.timeout(timeoutMs)
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/healthz', {
      signal, redirect: 'error',
    })
    if (!response.ok) {
      await response.body?.cancel()
      return { state: 'unavailable', pid, reason: '健康检查返回 HTTP ' + response.status }
    }
    const data = await response.json() as { ok?: boolean, port?: number, pid?: number }
    if (data?.ok !== true || data.port !== port || (data.pid !== undefined && data.pid !== pid)) {
      return { state: 'mismatch', pid, reason: '健康检查响应与 Coordinator 登记不符' }
    }
    return { state: 'responsive', pid, reason: 'Coordinator 健康接口已响应' }
  } catch {
    return signal.aborted
      ? { state: 'timeout', pid, timeoutMs, reason: '进程存在，健康接口未在时限内响应' }
      : { state: 'unreachable', pid, reason: '进程存在，未取得有效健康响应' }
  }
}

interface Observation {
  ticketId: string
  assignmentId: string | null
  generation: number
  status: TicketStatus
  updatedAt: string
  checkpointAt: string | null
  startedAt: string | null
  rateLimited: number
  version: number
  workerVersion: number | null
  waitReason?: string | null
  waitingChildren?: number
}

function explain(row: Observation, ageMs: number | null, repeated: boolean, inWakeGrace: boolean, hardTimeoutMs = DEFAULT_HARD_TIMEOUT_MS) {
  switch (row.status) {
    case 'waiting': return { signal: 'waiting', reason: '等待人工答复或审批，请核对原请求' }
    case 'queued': return row.rateLimited
      ? { signal: 'rate_limited', reason: '上次启动遇到 429，工单已退回队列' }
      : { signal: 'queued', reason: '等待调度，请核对依赖、运行槽与工作区租约' }
    case 'needs_reconcile': return { signal: 'needs_reconcile', reason: '执行状态待核对，请先确认原执行和现场' }
    case 'paused': {
      const waitReason = typeof row.waitReason === 'string' ? row.waitReason.trim() : ''
      if (waitReason && /^(?:\[Watchdog|\[预算熔断)/.test(waitReason)) {
        return { signal: 'paused', reason: waitReason }
      }
      return { signal: 'paused', reason: '工单已暂停' }
    }
    case 'completed':
    case 'cancelled':
    case 'failed': return { signal: 'ended', reason: '工单已结束' }
  }

  if (row.status === 'verifying') {
    if (row.waitingChildren) return { signal: 'waiting_children', reason: '主单本地已验收，正常等待子工单完成汇聚' }
  }
  if (inWakeGrace) return { signal: 'wake_grace', reason: '系统刚唤醒，宽限期内暂缓判断停滞' }
  if (ageMs === null) return { signal: 'unknown', reason: '缺少可信时间记录，无法判断停滞' }
  if (row.status === 'running') {
    if (row.workerVersion === null) return { signal: 'unknown', reason: '原执行缺少匹配的句柄，请先核对' }
    if (row.workerVersion !== row.version) {
      return { signal: 'requirements_changed', reason: '当前执行与工单版本不同，请先核对追加要求是否送达' }
    }
    if (repeated) return { signal: 'repeated', reason: '同一代次最近三份进展与证据相同，请检查是否反复执行同一步' }
  }
  if (ageMs >= hardTimeoutMs) {
    return { signal: 'stalled', reason: '超过巡检时限仍未记录新进展，请核对宿主和产物，勿直接重跑' }
  }
  if (row.status === 'verifying') return { signal: 'verifying', reason: '报告已到，等待静默或交付验收' }
  if (row.status === 'launching') return { signal: 'launching', reason: '启动请求尚未确认' }
  if (row.status !== 'running') return { signal: 'stopping', reason: '已请求停止，等待原执行退出' }
  if (ageMs >= hardTimeoutMs / 2) return { signal: 'slow', reason: '较长时间没有新检查点，尚未超过巡检时限' }
  return { signal: 'recent', reason: '最近启动或记录过进展' }
}

const repeatedProgress = `
  SELECT count(*) = 3 AND count(DISTINCT r.value ->> '$.summary') = 1
    AND count(DISTINCT e.value) = 1 AS repeated
  FROM sa_aggregate AS idx
  JOIN json_each(json_extract(idx.value, '$[#-1]', '$[#-2]', '$[#-3]')) AS recent
  JOIN sa_aggregate AS r ON r.kind = 'report' AND r.id = recent.value
  JOIN sa_aggregate AS e ON e.kind = 'evidence' AND e.id = r.id
  WHERE idx.kind = 'reports:' || ?1 AND idx.id = ?1
    AND r.value ->> '$.assignmentId' = ?1 AND r.value ->> '$.generation' = ?2
    AND r.value ->> '$.requirementsVersion' = ?3 AND r.value ->> '$.state' = 'progress'`

const WORKTREE_TICKET_PATTERN = /(?:^|[-_])(T-\d+)(?:$|[-_])/i

function lastActivityTimestampMs(row: Pick<Observation, 'status' | 'startedAt' | 'checkpointAt' | 'updatedAt'>): number {
  if (row.status === 'running' && row.startedAt) {
    return Math.max(Date.parse(row.startedAt), row.checkpointAt ? Date.parse(row.checkpointAt) : 0)
  }
  return Date.parse(row.updatedAt)
}

function readSnapshot(
  paths: SuperAgentPaths,
  ticketId: string | undefined,
  now: number,
  wakeTime: number | null,
  policy: { readonly hardTimeoutMs: number; readonly wakeGraceMs: number },
) {
  const normalizedId = ticketId?.trim() ? ticketId.trim().toUpperCase() : undefined
  const db = new DatabaseSync(paths.dbPath, { readOnly: true, timeout: 250 })
  try {
    db.exec('BEGIN')
    const heartbeat = db.prepare(`
      SELECT value ->> '$.updatedAt' AS updatedAt, value ->> '$.graceUntilMs' AS graceUntilMs
      FROM sa_aggregate WHERE kind='watchdog_state' AND id='heartbeat'
    `).get()
    const inWakeGrace = Number(heartbeat?.graceUntilMs) > now ||
      (wakeTime !== null && wakeTime <= now && now - wakeTime < policy.wakeGraceMs)
    const rows = db.prepare(`
      SELECT t.id AS ticketId, t.active_assignment_id AS assignmentId, t.active_generation AS generation,
        t.status, t.updated_at AS updatedAt, t.checkpoint_at AS checkpointAt, h.started_at AS startedAt,
        t.requirements_version AS version, h.requirements_version AS workerVersion,
        t.wait_reason AS waitReason,
        t.wait_reason LIKE '宿主限流退避:%' AS rateLimited,
        EXISTS (SELECT 1 FROM sa_aggregate p WHERE p.kind='parent_join' AND p.id=t.id) AS waitingChildren
      FROM sa_ticket_index t
      LEFT JOIN sa_worker_handle h ON h.assignment_id = t.active_assignment_id
        AND h.ticket_id = t.id AND h.generation = t.active_generation
      WHERE ${normalizedId === undefined ? "t.status NOT IN ('completed', 'cancelled', 'failed')" : 't.id = ?'}
      ORDER BY t.seq
    `).all(...(normalizedId === undefined ? [] : [normalizedId])) as unknown as Observation[]
    const check = db.prepare(repeatedProgress)
    const tickets = rows.map(row => {
      const { ticketId, assignmentId, generation, status, checkpointAt, updatedAt } = row
      const last = lastActivityTimestampMs(row)
      const ageMs = Number.isFinite(last) && last <= now ? now - last : null
      const repeated = status === 'running' && !!assignmentId && !!checkpointAt &&
        check.get({ '1': assignmentId, '2': generation, '3': row.version })?.repeated === 1
      return { ticketId, assignmentId, generation, status, checkpointAt, updatedAt, ageMs,
        ...explain(row, ageMs, repeated, inWakeGrace, policy.hardTimeoutMs) }
    })
    const infrastructure = inspectInfrastructure(db, paths, now, policy.hardTimeoutMs)
    return { ledger: 'available', heartbeatAt: heartbeat?.updatedAt ?? null, inWakeGrace, tickets, infrastructure }
  } finally {
    db.close()
  }
}

export interface WatchdogPolicyEntry {
  readonly version: number
  readonly opId: string
  readonly author: string
  readonly reason: string
  readonly hardTimeoutMs: number
  readonly wakeGraceMs: number
  readonly at: string
  readonly rolledBackFrom?: number
}

function watchdogPolicyHistoryPath(paths: SuperAgentPaths): string {
  return paths.homeDir + '/watchdog-policy-history.json'
}

export function listWatchdogPolicyHistory(paths: SuperAgentPaths): WatchdogPolicyEntry[] {
  const file = watchdogPolicyHistoryPath(paths)
  if (!existsSync(file)) return []
  return JSON.parse(readFileSync(file, 'utf8')) as WatchdogPolicyEntry[]
}

export function getActiveWatchdogPolicy(paths: SuperAgentPaths): { hardTimeoutMs: number; wakeGraceMs: number } {
  const latest = listWatchdogPolicyHistory(paths).at(-1)
  return {
    hardTimeoutMs: latest?.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS,
    wakeGraceMs: latest?.wakeGraceMs ?? DEFAULT_WAKE_GRACE_MS,
  }
}

export function applyWatchdogPolicyAdjustment(
  paths: SuperAgentPaths,
  input: {
    readonly opId: string
    readonly author: string
    readonly reason: string
    readonly hardTimeoutMs?: number
    readonly wakeGraceMs?: number
    readonly rolledBackFrom?: number
  },
): WatchdogPolicyEntry {
  const history = listWatchdogPolicyHistory(paths)
  const existing = history.find(e => e.opId === input.opId)
  if (existing) return existing
  const prev = history.at(-1)
  const entry: WatchdogPolicyEntry = {
    version: (prev?.version ?? 0) + 1,
    opId: input.opId,
    author: input.author,
    reason: input.reason,
    hardTimeoutMs: input.hardTimeoutMs ?? prev?.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS,
    wakeGraceMs: input.wakeGraceMs ?? prev?.wakeGraceMs ?? DEFAULT_WAKE_GRACE_MS,
    at: new Date().toISOString(),
    ...(input.rolledBackFrom !== undefined ? { rolledBackFrom: input.rolledBackFrom } : {}),
  }
  const file = watchdogPolicyHistoryPath(paths)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmpFile = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmpFile, JSON.stringify([...history, entry], null, 2) + '\n', { mode: 0o600 })
  chmodSync(tmpFile, 0o600)
  renameSync(tmpFile, file)
  return entry
}

export function rollbackWatchdogPolicy(paths: SuperAgentPaths, targetVersion: number): WatchdogPolicyEntry {
  const history = listWatchdogPolicyHistory(paths)
  const target = history.find(e => e.version === targetVersion)
  if (!target) throw new Error(`找不到 Watchdog 策略版本 v${targetVersion}`)
  return applyWatchdogPolicyAdjustment(paths, {
    opId: `rollback-${targetVersion}-${Date.now()}`,
    author: 'user',
    reason: `回滚至版本 v${targetVersion}`,
    hardTimeoutMs: target.hardTimeoutMs,
    wakeGraceMs: target.wakeGraceMs,
    rolledBackFrom: history.at(-1)?.version,
  })
}

function inspectInfrastructure(
  db: DatabaseSync,
  paths: SuperAgentPaths,
  now: number,
  hardTimeoutMs = DEFAULT_HARD_TIMEOUT_MS,
) {
  const activeIds = new Set(
    (db.prepare("SELECT id FROM sa_ticket_index WHERE status NOT IN ('completed', 'cancelled', 'failed')").all() as Array<{ id: string }>)
      .map(r => r.id.toUpperCase()),
  )
  const orphanedLeases = (db.prepare('SELECT ticket_id AS ticketId, workspace_dir AS workspaceDir, dirty FROM sa_lease').all() as Array<{ ticketId: string; workspaceDir: string; dirty: number }>)
    .filter(l => !activeIds.has(l.ticketId.toUpperCase()))
    .map(l => ({ ticketId: l.ticketId, workspaceDir: l.workspaceDir, dirty: l.dirty === 1 }))
  const staleCutoff = new Date(now - hardTimeoutMs).toISOString()
  const staleOutbox = (db.prepare("SELECT id, ticket_id AS ticketId, created_at AS createdAt FROM sa_outbox WHERE status='pending' AND created_at < ?").all(staleCutoff) as Array<{ id: string; ticketId: string | null; createdAt: string }>)
  let orphanedWorktrees: string[] = []
  if (existsSync(paths.worktreeDir)) {
    for (const entry of readdirSync(paths.worktreeDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory() && /^[0-9a-f]{8}$/i.test(entry.name)) {
        const hashDir = join(paths.worktreeDir, entry.name)
        const subs = readdirSync(hashDir, { withFileTypes: true }).filter(s => !s.name.startsWith('.'))
        if (subs.length === 0) {
          orphanedWorktrees.push(entry.name)
          continue
        }
        for (const sub of subs) {
          if (!sub.isDirectory()) continue
          const matched = WORKTREE_TICKET_PATTERN.exec(sub.name)
          if (matched && activeIds.has(matched[1]!.toUpperCase())) continue
          const subPath = join(hashDir, sub.name)
          const gitFile = join(subPath, '.git')
          let dangling = !existsSync(gitFile)
          if (!dangling) {
            try {
              const gm = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitFile, 'utf8'))
              if (gm?.[1] && !existsSync(resolve(subPath, gm[1].trim()))) dangling = true
            } catch {}
          }
          if (!matched || dangling) orphanedWorktrees.push(`${entry.name}/${sub.name}`)
        }
        continue
      }
      const matched = WORKTREE_TICKET_PATTERN.exec(entry.name)
      if (!matched || !activeIds.has(matched[1]!.toUpperCase())) orphanedWorktrees.push(entry.name)
    }
  }
  return { orphanedWorktrees, orphanedLeases, staleOutbox }
}

export class IndependentWatchdog {
  constructor(private readonly paths: SuperAgentPaths, private readonly options: ObservationOptions = {}) {}

  async inspectOnce(ticketId?: string) {
    const [coordinator, wakeTime] = await Promise.all([
      probe(this.paths.daemonInfoPath, this.options.timeoutMs ?? 1500),
      (this.options.wakeTime ?? readMacOsWakeTimeMsAsync)(),
    ])
    const now = (this.options.now ?? Date.now)()
    const policy = getActiveWatchdogPolicy(this.paths)
    const report = { mode: 'observe', checkedAt: new Date(now).toISOString(), coordinator, policy }
    try {
      return { ...report, ...readSnapshot(this.paths, ticketId, now, wakeTime, policy) }
    } catch (error) {
      const code = (error as { errcode?: number }).errcode
      return { ...report, ledger: 'unavailable', sqliteCode: code ?? null, tickets: [],
        reason: '无法读取账本，工单状态未知' }
    }
  }

  async explainTicket(ticketId: string) {
    const normalizedId = ticketId.trim().toUpperCase()
    const snapshot = await this.inspectOnce(normalizedId)
    const entry = snapshot.tickets[0]
    if (!entry) {
      return {
        ticketId: normalizedId,
        found: false,
        status: 'unknown',
        reason: '账本中未找到该工单或账本不可读',
        recommendation: 'request_reconcile',
        evidenceRefs: [] as string[],
      }
    }
    const evidenceRefs: string[] = [`ticket:${entry.ticketId}`]
    if (entry.assignmentId) evidenceRefs.push(`assignment:${entry.assignmentId}`)
    const recommendation =
      entry.signal === 'repeated' ? 'switch_model' :
      entry.signal === 'requirements_changed' ? 'replan' :
      entry.signal === 'stalled' || entry.signal === 'needs_reconcile' || (entry.signal === 'paused' && entry.reason !== '工单已暂停') ? 'request_reconcile' :
      entry.signal === 'waiting' ? 'notify_user' : 'continue_observe'
    return {
      ticketId: entry.ticketId,
      found: true,
      status: entry.status,
      signal: entry.signal,
      reason: entry.reason,
      ageMs: entry.ageMs,
      coordinatorState: snapshot.coordinator.state,
      recommendation,
      evidenceRefs,
    }
  }
}
