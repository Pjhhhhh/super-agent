/** @author Pjh */
import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite'
import type {
  Assignment, ChannelRef, Decision, DomainEvent, Executor, OutboundMessage, Repositories,
  ReplyStatus, Thread, Ticket, Trigger, TriggerDisposition,
} from '../vendor/deepseek/core/index.ts'
import { threadKey } from '../vendor/deepseek/core/index.ts'
import { scanAndRedactSecrets } from './privacy-guard.ts'
import {
  isNoWorkspace,
  type AccessMode, type AdapterKind, type AgentRole, type AssignmentStatus, type AttentionKind, type AttentionRecord,
  type AttentionStatus, type ExecutionPoolKey, type GitDeliveryMode, type LeaseRecord, type OutboxRecord, type PoolKey,
  type OutboxStatus, type TicketStatus, type TokenUsageSummary,
} from './contracts.ts'

export interface TicketIndexRow {
  readonly seq: number
  readonly id: string
  readonly coreId: string
  readonly surface: PoolKey
  readonly poolKey: PoolKey
  readonly clientSessionId: string
  readonly repoCommonDir: string
  readonly workspaceDir: string
  readonly isolateWorktree: boolean
  readonly title: string
  readonly role: AgentRole
  readonly accessMode: AccessMode
  readonly gitDeliveryMode: GitDeliveryMode
  readonly status: TicketStatus
  readonly requirementsVersion: number
  readonly activeAssignmentId: string | null
  readonly activeGeneration: number
  readonly launchAttemptId: string | null
  readonly gateRetries: number
  readonly dependencies: readonly string[]
  readonly stopTarget: 'paused' | 'cancelled' | 'queued' | null
  readonly waitReason: string | null
  readonly summary: string | null
  readonly latestReportId: string | null
  readonly eventId: string
  readonly threadKey: string
  readonly checkpointAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface WorkerHandleRow {
  readonly assignmentId: string
  readonly ticketId: string
  readonly generation: number
  readonly adapter: AdapterKind
  readonly hostSessionId: string
  readonly hostTurnId: string | null
  readonly pgid: number | null
  readonly launchAttemptId: string
  readonly requirementsVersion: number
  readonly accessMode: AccessMode
  readonly workspaceDir: string
  readonly dependencyReports: Readonly<Record<string, string>>
  readonly tokenUsage?: TokenUsageSummary | null
  readonly status: AssignmentStatus
  readonly startedAt: string
  readonly endedAt: string | null
}

export interface RouterSessionRow {
  readonly surface: PoolKey
  readonly clientSessionId: string
  readonly workspaceDir: string
  readonly status: 'active' | 'idle'
  readonly transcriptPath: string | null
  readonly title: string | null
  readonly baselineUsage: TokenUsageSummary | null
  readonly tokenUsage: TokenUsageSummary | null
  readonly archivedAt?: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface EngineEffectRow {
  readonly kind: 'launch' | 'delivery'
  readonly id: string
  readonly ticketId: string
}

export interface AfterCommitErrorRecord {
  readonly id: string
  readonly message: string
  readonly at: string
}

type SqlRow = Record<string, SQLOutputValue>

function textCol(row: SqlRow, key: string): string {
  return String(row[key])
}

function nullableTextCol(row: SqlRow, key: string): string | null {
  const value = row[key]
  return value === null || value === undefined ? null : String(value)
}

function numCol(row: SqlRow, key: string): number {
  return Number(row[key])
}

function nullableNumCol(row: SqlRow, key: string): number | null {
  const value = row[key]
  return value === null || value === undefined ? null : Number(value)
}

function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T
}

function toTicketIndexRow(row: SqlRow): TicketIndexRow {
  return {
    seq: numCol(row, 'seq'),
    id: textCol(row, 'id'),
    coreId: textCol(row, 'core_id'),
    surface: textCol(row, 'surface') as PoolKey,
    poolKey: textCol(row, 'pool_key') as PoolKey,
    clientSessionId: nullableTextCol(row, 'client_session_id') ?? 'default',
    repoCommonDir: textCol(row, 'repo_common_dir'),
    workspaceDir: textCol(row, 'workspace_dir'),
    isolateWorktree: numCol(row, 'isolate_worktree') === 1,
    title: textCol(row, 'title'),
    role: textCol(row, 'role') as AgentRole,
    accessMode: textCol(row, 'access_mode') as AccessMode,
    gitDeliveryMode: textCol(row, 'git_delivery_mode') as GitDeliveryMode,
    status: textCol(row, 'status') as TicketStatus,
    requirementsVersion: numCol(row, 'requirements_version'),
    activeAssignmentId: nullableTextCol(row, 'active_assignment_id'),
    activeGeneration: numCol(row, 'active_generation'),
    launchAttemptId: nullableTextCol(row, 'launch_attempt_id'),
    gateRetries: numCol(row, 'gate_retries'),
    dependencies: parseJson<string[]>(textCol(row, 'dependencies_json')),
    stopTarget: nullableTextCol(row, 'stop_target') as TicketIndexRow['stopTarget'],
    waitReason: nullableTextCol(row, 'wait_reason'),
    summary: nullableTextCol(row, 'summary'),
    latestReportId: nullableTextCol(row, 'latest_report_id'),
    eventId: textCol(row, 'event_id'),
    threadKey: textCol(row, 'thread_key'),
    checkpointAt: nullableTextCol(row, 'checkpoint_at'),
    createdAt: textCol(row, 'created_at'),
    updatedAt: textCol(row, 'updated_at'),
  }
}

function toRouterSessionRow(row: SqlRow): RouterSessionRow {
  const rawBaseline = nullableTextCol(row, 'baseline_usage_json')
  const rawUsage = nullableTextCol(row, 'usage_json')
  return {
    surface: textCol(row, 'surface') as PoolKey,
    clientSessionId: textCol(row, 'client_session_id'),
    workspaceDir: textCol(row, 'workspace_dir'),
    status: textCol(row, 'status') === 'active' ? 'active' : 'idle',
    transcriptPath: nullableTextCol(row, 'transcript_path'),
    title: nullableTextCol(row, 'title'),
    baselineUsage: rawBaseline === null ? null : parseJson<TokenUsageSummary>(rawBaseline),
    tokenUsage: rawUsage === null ? null : parseJson<TokenUsageSummary>(rawUsage),
    archivedAt: nullableTextCol(row, 'archived_at'),
    createdAt: textCol(row, 'created_at'),
    updatedAt: textCol(row, 'updated_at'),
  }
}

function toWorkerHandleRow(row: SqlRow): WorkerHandleRow {
  const rawUsage = nullableTextCol(row, 'usage_json')
  return {
    assignmentId: textCol(row, 'assignment_id'),
    ticketId: textCol(row, 'ticket_id'),
    generation: numCol(row, 'generation'),
    adapter: textCol(row, 'adapter') as AdapterKind,
    hostSessionId: textCol(row, 'host_session_id'),
    hostTurnId: nullableTextCol(row, 'host_turn_id'),
    pgid: nullableNumCol(row, 'pgid'),
    launchAttemptId: textCol(row, 'launch_attempt_id'),
    requirementsVersion: numCol(row, 'requirements_version'),
    accessMode: textCol(row, 'access_mode') as AccessMode,
    workspaceDir: textCol(row, 'workspace_dir'),
    dependencyReports: parseJson<Record<string, string>>(textCol(row, 'dependency_reports_json')),
    tokenUsage: rawUsage === null ? null : parseJson<TokenUsageSummary>(rawUsage),
    status: textCol(row, 'status') as AssignmentStatus,
    startedAt: textCol(row, 'started_at'),
    endedAt: nullableTextCol(row, 'ended_at'),
  }
}

function toAttentionRecord(row: SqlRow): AttentionRecord {
  const rawOptions = nullableTextCol(row, 'options_json')
  const rawResponse = nullableTextCol(row, 'response_json')
  return {
    id: textCol(row, 'id'),
    coreAttentionId: nullableTextCol(row, 'core_attention_id'),
    ticketId: textCol(row, 'ticket_id'),
    assignmentId: textCol(row, 'assignment_id'),
    generation: numCol(row, 'generation'),
    kind: textCol(row, 'kind') as AttentionKind,
    prompt: textCol(row, 'prompt'),
    options: rawOptions === null ? null : parseJson<string[]>(rawOptions),
    status: textCol(row, 'status') as AttentionStatus,
    response: rawResponse === null ? null : parseJson<unknown>(rawResponse),
    createdAt: textCol(row, 'created_at'),
    resolvedAt: nullableTextCol(row, 'resolved_at'),
    expiresAt: nullableTextCol(row, 'expires_at'),
  }
}

function toLeaseRecord(row: SqlRow): LeaseRecord {
  return {
    workspaceDir: textCol(row, 'workspace_dir'),
    ticketId: textCol(row, 'ticket_id'),
    repoCommonDir: textCol(row, 'repo_common_dir'),
    assignmentId: textCol(row, 'assignment_id'),
    generation: numCol(row, 'generation'),
    mode: textCol(row, 'mode') as AccessMode,
    dirty: numCol(row, 'dirty') === 1,
    acquiredAt: textCol(row, 'acquired_at'),
  }
}

function toOutboxRecord(row: SqlRow): OutboxRecord {
  const ticketId = nullableTextCol(row, 'ticket_id')
  return {
    id: textCol(row, 'id'),
    channel: parseJson<ChannelRef>(textCol(row, 'channel_json')),
    kind: textCol(row, 'kind') as OutboxRecord['kind'],
    ...(ticketId !== null ? { ticketId } : {}),
    text: textCol(row, 'text'),
    immediate: numCol(row, 'immediate') === 1,
    status: textCol(row, 'status') as OutboxStatus,
    createdAt: textCol(row, 'created_at'),
    updatedAt: textCol(row, 'updated_at'),
  }
}

export interface OutboxScope {
  readonly source: string
  readonly thread: string
  readonly workspace: string
  readonly ids?: readonly string[]
}

export function outboxWorkspace(workspace: string): string {
  if (isNoWorkspace(workspace)) return workspace
  try { return realpathSync(workspace) } catch { return resolve(workspace) }
}

export class Store implements Repositories {
  readonly db: DatabaseSync
  private savepointSeq = 0
  private afterCommitErrorSeq = 0
  private readonly afterCommitCallbacks: Array<() => void> = []
  private readonly afterCommitErrors: AfterCommitErrorRecord[] = []

  constructor(path: string, private readonly now: () => string = () => new Date().toISOString()) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      closeSync(openSync(path, 'a', 0o600))
      chmodSync(path, 0o600)
    }
    this.db = new DatabaseSync(path)
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS sa_aggregate (
          kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (kind, id)
        );
        CREATE TABLE IF NOT EXISTS sa_trigger_thread (
          thread TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (thread, id)
        );
        CREATE INDEX IF NOT EXISTS sa_trigger_timeline ON sa_trigger_thread(thread, at, id);
        CREATE TABLE IF NOT EXISTS sa_engine_effect (
          kind TEXT NOT NULL, id TEXT NOT NULL, ticket_id TEXT NOT NULL, PRIMARY KEY (kind, id)
        );
        CREATE TABLE IF NOT EXISTS sa_engine_event (
          seq INTEGER PRIMARY KEY, value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sa_ticket_index (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          core_id TEXT NOT NULL UNIQUE,
          surface TEXT NOT NULL,
          pool_key TEXT NOT NULL,
          client_session_id TEXT NOT NULL DEFAULT 'default',
          repo_common_dir TEXT NOT NULL,
          workspace_dir TEXT NOT NULL,
          isolate_worktree INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL,
          role TEXT NOT NULL,
          access_mode TEXT NOT NULL,
          git_delivery_mode TEXT NOT NULL,
          status TEXT NOT NULL,
          requirements_version INTEGER NOT NULL,
          active_assignment_id TEXT,
          active_generation INTEGER NOT NULL DEFAULT 0,
          launch_attempt_id TEXT,
          gate_retries INTEGER NOT NULL DEFAULT 0,
          dependencies_json TEXT NOT NULL,
          stop_target TEXT,
          wait_reason TEXT,
          summary TEXT,
          latest_report_id TEXT,
          event_id TEXT NOT NULL,
          thread_key TEXT NOT NULL,
          checkpoint_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sa_ticket_pool_queue ON sa_ticket_index(pool_key, status, seq);
        CREATE INDEX IF NOT EXISTS sa_ticket_repo_status ON sa_ticket_index(repo_common_dir, status);
        CREATE TABLE IF NOT EXISTS sa_worker_handle (
          assignment_id TEXT PRIMARY KEY,
          ticket_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          adapter TEXT NOT NULL,
          host_session_id TEXT NOT NULL,
          host_turn_id TEXT,
          pgid INTEGER,
          launch_attempt_id TEXT NOT NULL,
          requirements_version INTEGER NOT NULL,
          access_mode TEXT NOT NULL,
          workspace_dir TEXT NOT NULL,
          dependency_reports_json TEXT NOT NULL,
          usage_json TEXT,
          status TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          UNIQUE (ticket_id, generation)
        );
        CREATE TABLE IF NOT EXISTS sa_attention (
          id TEXT PRIMARY KEY,
          core_attention_id TEXT,
          ticket_id TEXT NOT NULL,
          assignment_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          kind TEXT NOT NULL,
          prompt TEXT NOT NULL,
          options_json TEXT,
          status TEXT NOT NULL,
          response_json TEXT,
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          expires_at TEXT
        );
        CREATE INDEX IF NOT EXISTS sa_attention_ticket ON sa_attention(ticket_id, status);
        CREATE TABLE IF NOT EXISTS sa_outbox (
          id TEXT PRIMARY KEY,
          channel_source TEXT NOT NULL,
          channel_thread TEXT NOT NULL,
          channel_json TEXT NOT NULL,
          kind TEXT NOT NULL,
          ticket_id TEXT,
          text TEXT NOT NULL,
          immediate INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sa_outbox_channel_pending ON sa_outbox(channel_source, channel_thread, status);
        CREATE TABLE IF NOT EXISTS sa_lease (
          workspace_dir TEXT NOT NULL,
          ticket_id TEXT NOT NULL,
          repo_common_dir TEXT NOT NULL,
          assignment_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          mode TEXT NOT NULL,
          dirty INTEGER NOT NULL DEFAULT 0,
          acquired_at TEXT NOT NULL,
          PRIMARY KEY (workspace_dir, ticket_id)
        );
        CREATE INDEX IF NOT EXISTS sa_lease_repo ON sa_lease(repo_common_dir, mode);
        CREATE TABLE IF NOT EXISTS sa_router_session (
          surface TEXT NOT NULL,
          client_session_id TEXT NOT NULL,
          workspace_dir TEXT NOT NULL,
          status TEXT NOT NULL,
          transcript_path TEXT,
          title TEXT,
          baseline_usage_json TEXT,
          usage_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (surface, client_session_id)
        );
      `)
      const ticketCols = this.db.prepare('PRAGMA table_info(sa_ticket_index)').all() as Array<{ name?: string }>
      if (!ticketCols.some(col => col.name === 'client_session_id')) {
        this.db.exec("ALTER TABLE sa_ticket_index ADD COLUMN client_session_id TEXT NOT NULL DEFAULT 'default'")
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS sa_ticket_client_session ON sa_ticket_index(surface, client_session_id, status)')
      const handleCols = this.db.prepare('PRAGMA table_info(sa_worker_handle)').all() as Array<{ name?: string }>
      if (!handleCols.some(col => col.name === 'usage_json')) {
        this.db.exec('ALTER TABLE sa_worker_handle ADD COLUMN usage_json TEXT')
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS sa_worker_handle_host_session ON sa_worker_handle(host_session_id)')
      const routerCols = this.db.prepare('PRAGMA table_info(sa_router_session)').all() as Array<{ name?: string }>
      if (!routerCols.some(col => col.name === 'archived_at')) {
        this.db.exec('ALTER TABLE sa_router_session ADD COLUMN archived_at TEXT')
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private runAfterCommitCallback(callback: () => void): void {
    try {
      callback()
    } catch (error) {
      const nowAt = this.now()
      const parsedMs = Date.parse(nowAt)
      const tsMs = Number.isFinite(parsedMs) ? Math.max(0, Math.trunc(parsedMs)) : Date.now()
      const record: AfterCommitErrorRecord = {
        id: `after-commit-${String(tsMs).padStart(15, '0')}-${String(++this.afterCommitErrorSeq).padStart(6, '0')}-${randomBytes(4).toString('hex')}`,
        message: error instanceof Error ? error.message : String(error),
        at: nowAt,
      }
      this.afterCommitErrors.push(record)
      if (this.afterCommitErrors.length > 100) {
        this.afterCommitErrors.splice(0, this.afterCommitErrors.length - 100)
      }
      try {
        this.saveDoc('after_commit_error', record.id, record)
      } catch {}
    }
  }

  listAfterCommitErrors(): readonly AfterCommitErrorRecord[] {
    const compareRecords = (a: AfterCommitErrorRecord, b: AfterCommitErrorRecord): number => (
      a.at.localeCompare(b.at) || a.id.localeCompare(b.id)
    )
    try {
      const rows = this.db
        .prepare("SELECT value FROM sa_aggregate WHERE kind = 'after_commit_error' ORDER BY id ASC")
        .all() as SqlRow[]
      const persisted = rows
        .map(row => parseJson<AfterCommitErrorRecord>(String(row.value)))
        .sort(compareRecords)
      if (persisted.length > 0) return persisted
    } catch {}
    return [...this.afterCommitErrors].sort(compareRecords)
  }

  onAfterCommit(callback: () => void): void {
    if (!this.db.isTransaction) {
      this.runAfterCommitCallback(callback)
      return
    }
    this.afterCommitCallbacks.push(callback)
  }

  atomic<T>(work: () => T): T {
    const outer = !this.db.isTransaction
    const mark = this.afterCommitCallbacks.length
    const savepoint = `sa_atomic_${++this.savepointSeq}`
    this.db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`)
    let committed = false
    try {
      const value = work()
      this.db.exec(outer ? 'COMMIT' : `RELEASE ${savepoint}`)
      committed = true
      if (outer && this.afterCommitCallbacks.length > 0) {
        const callbacks = this.afterCommitCallbacks.splice(0)
        for (const cb of callbacks) {
          this.runAfterCommitCallback(cb)
        }
      }
      return value
    } catch (error) {
      if (!committed) {
        this.afterCommitCallbacks.length = outer ? 0 : mark
        if (this.db.isTransaction) {
          try {
            this.db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`)
          } catch {
          }
        }
      }
      throw error
    }
  }

  getDoc<T>(kind: string, id: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM sa_aggregate WHERE kind=? AND id=?').get(kind, id)
    return row ? parseJson<T>(String(row.value)) : undefined
  }

  saveDoc(kind: string, id: string, value: unknown): void {
    this.db.prepare(`
      INSERT INTO sa_aggregate VALUES (?, ?, ?)
      ON CONFLICT(kind, id) DO UPDATE SET value=excluded.value
    `).run(kind, id, JSON.stringify(value))
  }

  deleteDoc(kind: string, id: string): void {
    this.db.prepare('DELETE FROM sa_aggregate WHERE kind=? AND id=?').run(kind, id)
  }

  listDocs<T>(kind: string): { id: string; value: T }[] {
    return this.db.prepare('SELECT id, value FROM sa_aggregate WHERE kind=?').all(kind)
      .map(row => ({ id: String(row.id), value: parseJson<T>(String(row.value)) }))
  }

  private values<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args).map(row => parseJson<T>(String(row.value)))
  }

  readonly triggers = {
    get: (id: string) => this.getDoc<Trigger>('trigger', id),
    save: (trigger: Trigger) => this.atomic(() => {
      this.saveDoc('trigger', trigger.id, trigger)
      this.db.prepare('DELETE FROM sa_trigger_thread WHERE id=?').run(trigger.id)
      const insert = this.db.prepare('INSERT INTO sa_trigger_thread VALUES (?, ?, ?)')
      for (const ref of trigger.threads) insert.run(threadKey(ref), trigger.id, trigger.at)
    }),
    disposition: (id: string) => this.getDoc<TriggerDisposition>('disposition', id),
    saveDisposition: (id: string, value: TriggerDisposition) => this.saveDoc('disposition', id, value),
  }

  readonly threads = {
    get: (id: string) => this.getDoc<Thread>('thread', id),
    save: (thread: Thread) => this.saveDoc('thread', thread.key, thread),
    list: () => this.values<Thread>("SELECT value FROM sa_aggregate WHERE kind='thread' ORDER BY rowid"),
    active: () => this.threads.list().filter(thread => !!thread.evaluating || thread.pending.length > 0),
  }

  readonly tickets = {
    get: (id: string) => this.getDoc<Ticket>('ticket', id),
    save: (ticket: Ticket) => this.saveDoc('ticket', ticket.id, ticket),
    list: () => this.values<Ticket>("SELECT value FROM sa_aggregate WHERE kind='ticket' ORDER BY rowid DESC"),
    open: () => this.tickets.list().filter(ticket => !ticket.ended),
    active: () => this.values<Ticket>(`
      SELECT value FROM sa_aggregate WHERE kind='ticket' AND (
        json_array_length(value, '$.undelivered') > 0 OR
        value ->> '$.assignments[#-1].state' IN ('pending', 'running')
      ) ORDER BY rowid DESC
    `),
  }

  readonly decisions = {
    get: (id: string) => this.getDoc<Decision>('decision', id),
    save: (decision: Decision) => this.saveDoc('decision', decision.id, decision),
    byThread: (id: string) => this.values<Decision>(`
      SELECT value FROM sa_aggregate WHERE kind='decision' AND value ->> '$.threadKey'=? ORDER BY rowid
    `, id),
  }

  readonly outbox = {
    send: (message: OutboundMessage) => this.enqueueOutbox(message, false),
    status: (id: string): ReplyStatus | undefined => {
      const row = this.db.prepare('SELECT status FROM sa_outbox WHERE id=?').get(id)
      return row ? (String(row.status) as ReplyStatus) : undefined
    },
    withdraw: (id: string) => {
      this.db.prepare("UPDATE sa_outbox SET status='dropped', updated_at=? WHERE id=? AND status='pending'")
        .run(this.now(), id)
    },
  }

  markOutboxImmediate(id: string): void {
    this.db.prepare("UPDATE sa_outbox SET immediate=1, updated_at=? WHERE id=? AND status='pending'").run(this.now(), id)
  }

  foregroundRevisions(): Map<string, number> {
    const rows = this.db.prepare("SELECT id, value FROM sa_aggregate WHERE kind='foreground_revision'").all()
    return new Map(rows.map(row => [String(row.id), Number(row.value)]))
  }

  foregroundRevision(id: string): number {
    return this.getDoc<number>('foreground_revision', id) ?? 0
  }

  takeOverTicket(id: string, surface: PoolKey, workspace: string, session: string, expected: number) {
    return this.atomic(() => {
      const ticket = this.getTicketIndex(id)
      if (!ticket || ticket.surface !== surface || isNoWorkspace(workspace) ||
          ticket.workspaceDir !== outboxWorkspace(workspace) || !session.trim() ||
          this.isKnownWorkerHostSessionId(session)) throw new Error('前台入口、会话或目录不匹配')
      const revision = this.foregroundRevision(ticket.id)
      if (expected !== revision) throw new Error('前台已变化，请重新核对接管版本')
      if (ticket.clientSessionId === session) return { revision, moved: [] as string[] }
      const pending = this.pendingOutbox({ source: 'local:' + surface, thread: ticket.clientSessionId, workspace: ticket.workspaceDir })
        .filter(item => item.ticketId === ticket.coreId || item.ticketId === ticket.id)
      const next = revision + 1
      this.db.prepare('UPDATE sa_ticket_index SET client_session_id=? WHERE id=?').run(session, ticket.id)
      this.saveDoc('foreground_revision', ticket.id, next)
      this.saveDoc('foreground_change', ticket.id + ':' + next, {
        at: this.now(), from: ticket.clientSessionId, to: session, surface, workspace: ticket.workspaceDir,
      })
      const update = this.db.prepare(`UPDATE sa_outbox SET channel_thread=?, channel_json=?, updated_at=?
        WHERE id=? AND status='pending'`)
      for (const item of pending) {
        const channel = { ...item.channel, thread: session, address: { ...item.channel.address, clientSessionId: session } }
        update.run(session, JSON.stringify(channel), this.now(), item.id)
      }
      return { revision: next, moved: pending.map(item => item.id) }
    })
  }

  transferTicketForeground(input: {
    readonly ticketId: string
    readonly targetSurface: PoolKey
    readonly targetPool: ExecutionPoolKey
    readonly targetSessionId: string
    readonly expectedRevision?: number
    readonly allowCrossSurface?: boolean
  }) {
    return this.atomic(() => {
      const ticket = this.getTicketIndex(input.ticketId)
      const targetSessionId = input.targetSessionId.trim()
      if (!ticket || !targetSessionId || this.isKnownWorkerHostSessionId(targetSessionId)) {
        throw new Error('前台入口或目标会话无效')
      }
      if (!input.allowCrossSurface && ticket.surface !== input.targetSurface) {
        throw new Error('未授权跨入口接管')
      }
      const revision = this.foregroundRevision(ticket.id)
      if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
        throw new Error('前台已变化，请重新核对接管版本')
      }
      const next = revision + 1
      const fromSource = 'local:' + ticket.surface
      const toSource = 'local:' + input.targetSurface
      const pending = this.pendingOutbox({
        source: fromSource,
        thread: ticket.clientSessionId,
        workspace: ticket.workspaceDir,
      }).filter(item => item.ticketId === ticket.coreId || item.ticketId === ticket.id)
      this.db.prepare('UPDATE sa_ticket_index SET surface=?, pool_key=?, client_session_id=?, updated_at=? WHERE id=?')
        .run(input.targetSurface, input.targetPool, targetSessionId, this.now(), ticket.id)
      this.saveDoc('foreground_revision', ticket.id, next)
      this.saveDoc('foreground_change', ticket.id + ':' + next, {
        at: this.now(),
        from: ticket.clientSessionId,
        to: targetSessionId,
        fromSurface: ticket.surface,
        surface: input.targetSurface,
        fromPool: ticket.poolKey,
        poolKey: input.targetPool,
        workspace: ticket.workspaceDir,
      })
      const update = this.db.prepare(`UPDATE sa_outbox SET channel_source=?, channel_thread=?, channel_json=?, updated_at=?
        WHERE id=? AND status='pending'`)
      for (const item of pending) {
        const channel = {
          ...item.channel,
          source: toSource,
          thread: targetSessionId,
          address: {
            ...item.channel.address,
            surface: input.targetSurface,
            clientSessionId: targetSessionId,
          },
        }
        update.run(toSource, targetSessionId, JSON.stringify(channel), this.now(), item.id)
      }
      return { revision: next, moved: pending.map(item => item.id) }
    })
  }

  enqueueOutbox(message: OutboundMessage, immediate: boolean): void {
    const existing = this.db.prepare('SELECT immediate, status FROM sa_outbox WHERE id=?').get(message.id)
    if (existing) {
      if (immediate && Number(existing.immediate) === 0 && String(existing.status) === 'pending') {
        this.db.prepare('UPDATE sa_outbox SET immediate=1, updated_at=? WHERE id=?').run(this.now(), message.id)
      }
      return
    }
    const at = this.now()
    const original = message.channel
    const normalizedWorkspace = original.address.workspace ? outboxWorkspace(original.address.workspace) : undefined
    const ticket = message.ticketId && original.source.startsWith('local:') ? this.getTicketIndex(message.ticketId) : undefined
    const channel = ticket && this.foregroundRevision(ticket.id) > 0 && normalizedWorkspace === ticket.workspaceDir
      ? {
          ...original,
          source: 'local:' + ticket.surface,
          thread: ticket.clientSessionId,
          address: { ...original.address, surface: ticket.surface, clientSessionId: ticket.clientSessionId },
        }
      : original
    const workspace = channel.address.workspace
    const target = channel.source.startsWith('local:') && workspace
      ? { ...channel, address: { ...channel.address, workspace: outboxWorkspace(workspace) } }
      : channel
    this.db.prepare(`
      INSERT INTO sa_outbox (
        id, channel_source, channel_thread, channel_json, kind, ticket_id, text, immediate, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(
      message.id,
      channel.source,
      channel.thread,
      JSON.stringify(target),
      message.kind,
      message.ticketId ?? null,
      scanAndRedactSecrets(message.text).redacted,
      immediate ? 1 : 0,
      at,
      at,
    )
    this.saveDoc('delivery_audit', message.id, {
      outboxId: message.id,
      ticketId: message.ticketId ?? null,
      source: channel.source,
      thread: channel.thread,
      workspace: target.address.workspace ?? null,
      generatedAt: at,
      attempts: [],
      hostAcceptedAt: null,
      nativeCompletedAt: null,
      foregroundVisibleAt: null,
      userReadAt: null,
    })
  }

  pendingOutbox({ source, thread, workspace, ids }: OutboxScope): OutboxRecord[] {
    if (!workspace) return []
    const rows = this.db.prepare(`
      SELECT * FROM sa_outbox
      WHERE channel_source=? AND channel_thread=? AND status='pending'
        AND json_extract(channel_json, '$.address.workspace')=?
      ORDER BY rowid
    `).all(source, thread, outboxWorkspace(workspace))
    const selected = ids ? new Set(ids) : null
    return rows.map(toOutboxRecord).filter(item => !selected || selected.has(item.id))
  }

  flushOutbox(
    scope: OutboxScope,
    stages: {
      readonly hostAcceptedAt?: string
      readonly nativeCompletedAt?: string
      readonly foregroundVisibleAt?: string
    } = {},
  ): OutboxRecord[] {
    return this.atomic(() => {
      const pending = this.pendingOutbox(scope)
      if (!pending.length) return []
      const at = this.now()
      const update = this.db.prepare("UPDATE sa_outbox SET status='sent', updated_at=? WHERE id=? AND status='pending'")
      for (const item of pending) {
        update.run(at, item.id)
        const audit = this.getDoc<Record<string, unknown>>('delivery_audit', item.id)
        if (audit) {
          this.saveDoc('delivery_audit', item.id, {
            ...audit,
            hostAcceptedAt: audit.hostAcceptedAt ?? stages.hostAcceptedAt ?? at,
            nativeCompletedAt: audit.nativeCompletedAt ?? stages.nativeCompletedAt ?? null,
            foregroundVisibleAt: audit.foregroundVisibleAt ?? stages.foregroundVisibleAt ?? null,
          })
        }
      }
      return pending.map(item => ({ ...item, status: 'sent', updatedAt: at }))
    })
  }

  getOutboxById(id: string): OutboxRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sa_outbox WHERE id=?').get(id)
    return row ? toOutboxRecord(row) : undefined
  }

  expireStaleOutbox(ttlMs: number): number {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return 0
    const nowIso = this.now()
    const nowMs = Date.parse(nowIso)
    if (Number.isNaN(nowMs)) return 0
    const cutoffIso = new Date(nowMs - ttlMs).toISOString()
    const result = this.db.prepare(
      "UPDATE sa_outbox SET status='expired', updated_at=? WHERE status='pending' AND created_at < ?",
    ).run(nowIso, cutoffIso)
    return Number(result.changes ?? 0)
  }

  archiveStaleRouterSessions(ttlMs: number): number {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return 0
    const nowIso = this.now()
    const nowMs = Date.parse(nowIso)
    if (Number.isNaN(nowMs)) return 0
    const cutoffIso = new Date(nowMs - ttlMs).toISOString()
    const result = this.db.prepare(
      "UPDATE sa_router_session SET archived_at=?, status='idle' WHERE archived_at IS NULL AND updated_at < ?",
    ).run(nowIso, cutoffIso)
    return Number(result.changes ?? 0)
  }

  listOutbox(status?: OutboxStatus): OutboxRecord[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM sa_outbox WHERE status=? ORDER BY rowid').all(status)
      : this.db.prepare('SELECT * FROM sa_outbox ORDER BY rowid').all()
    return rows.map(toOutboxRecord)
  }

  listRecentOutbox(limit: number): OutboxRecord[] {
    const safeLimit = Math.max(1, Math.trunc(limit))
    return this.db.prepare('SELECT * FROM sa_outbox ORDER BY rowid DESC LIMIT ?').all(safeLimit).map(toOutboxRecord).reverse()
  }

  readonly executor: Executor = {
    start: (ticket, assignment) => this.enqueueEffect('launch', ticket.id, assignment),
    deliver: (ticket, assignment) => this.enqueueEffect('delivery', ticket.id, assignment),
    stop: (_ticket, assignment) => {
      this.db.prepare('DELETE FROM sa_engine_effect WHERE id=?').run(assignment.id)
    },
  }

  private enqueueEffect(kind: 'launch' | 'delivery', ticketId: string, assignment: Assignment): void {
    this.db.prepare('INSERT OR IGNORE INTO sa_engine_effect VALUES (?, ?, ?)').run(kind, assignment.id, ticketId)
  }

  hasEffect(kind: 'launch' | 'delivery', assignmentId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM sa_engine_effect WHERE kind=? AND id=?').get(kind, assignmentId)
  }

  listEffects(kind?: 'launch' | 'delivery'): EngineEffectRow[] {
    const rows = kind
      ? this.db.prepare('SELECT kind, id, ticket_id FROM sa_engine_effect WHERE kind=? ORDER BY rowid').all(kind)
      : this.db.prepare('SELECT kind, id, ticket_id FROM sa_engine_effect ORDER BY rowid').all()
    return rows.map(row => ({
      kind: textCol(row, 'kind') as EngineEffectRow['kind'],
      id: textCol(row, 'id'),
      ticketId: textCol(row, 'ticket_id'),
    }))
  }

  launched(assignmentId: string): boolean {
    return this.db.prepare("DELETE FROM sa_engine_effect WHERE kind='launch' AND id=?").run(assignmentId).changes === 1
  }

  delivered(assignmentId: string): void {
    this.db.prepare("DELETE FROM sa_engine_effect WHERE kind='delivery' AND id=?").run(assignmentId)
  }

  emit(event: DomainEvent): void {
    this.db.prepare('INSERT INTO sa_engine_event(value) VALUES (?)').run(JSON.stringify(event))
  }

  timeline(thread: string): string[] {
    return this.db.prepare('SELECT id FROM sa_trigger_thread WHERE thread=? ORDER BY at, id')
      .all(thread).map(row => String(row.id))
  }

  nextTicketSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM sa_ticket_index').get()
    return Number(row?.seq ?? 0) + 1
  }

  insertTicketIndex(row: TicketIndexRow): void {
    this.db.prepare(`
      INSERT INTO sa_ticket_index (
        seq, id, core_id, surface, pool_key, client_session_id, repo_common_dir, workspace_dir, isolate_worktree,
        title, role, access_mode, git_delivery_mode, status, requirements_version,
        active_assignment_id, active_generation, launch_attempt_id, gate_retries, dependencies_json,
        stop_target, wait_reason, summary, latest_report_id, event_id, thread_key,
        checkpoint_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.seq,
      row.id,
      row.coreId,
      row.surface,
      row.poolKey,
      row.clientSessionId,
      row.repoCommonDir,
      row.workspaceDir,
      row.isolateWorktree ? 1 : 0,
      row.title,
      row.role,
      row.accessMode,
      row.gitDeliveryMode,
      row.status,
      row.requirementsVersion,
      row.activeAssignmentId,
      row.activeGeneration,
      row.launchAttemptId,
      row.gateRetries,
      JSON.stringify(row.dependencies),
      row.stopTarget,
      row.waitReason,
      row.summary,
      row.latestReportId,
      row.eventId,
      row.threadKey,
      row.checkpointAt,
      row.createdAt,
      row.updatedAt,
    )
  }

  updateTicketIndex(row: TicketIndexRow): void {
    this.db.prepare(`
      UPDATE sa_ticket_index SET
        access_mode=?, status=?, requirements_version=?, active_assignment_id=?, active_generation=?,
        launch_attempt_id=?, gate_retries=?, stop_target=?, wait_reason=?, summary=?,
        latest_report_id=?, checkpoint_at=?, updated_at=?
      WHERE id=?
    `).run(
      row.accessMode,
      row.status,
      row.requirementsVersion,
      row.activeAssignmentId,
      row.activeGeneration,
      row.launchAttemptId,
      row.gateRetries,
      row.stopTarget,
      row.waitReason,
      row.summary,
      row.latestReportId,
      row.checkpointAt,
      row.updatedAt,
      row.id,
    )
  }

  getTicketIndex(idOrCoreId: string): TicketIndexRow | undefined {
    const row = this.db.prepare('SELECT * FROM sa_ticket_index WHERE id=? OR core_id=?')
      .get(idOrCoreId.toUpperCase(), idOrCoreId)
    return row ? toTicketIndexRow(row) : undefined
  }

  listTicketIndices(filter?: {
    workspaceDir?: string
    surface?: PoolKey
    status?: TicketStatus
  }): TicketIndexRow[] {
    const clauses: string[] = []
    const args: SQLInputValue[] = []
    if (filter?.workspaceDir !== undefined) {
      clauses.push('workspace_dir=?')
      args.push(filter.workspaceDir)
    }
    if (filter?.surface !== undefined) {
      clauses.push('surface=?')
      args.push(filter.surface)
    }
    if (filter?.status !== undefined) {
      clauses.push('status=?')
      args.push(filter.status)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    return this.db.prepare(`SELECT * FROM sa_ticket_index ${where} ORDER BY seq`).all(...args).map(toTicketIndexRow)
  }

  saveWorkerHandle(row: WorkerHandleRow): void {
    const usageJson = row.tokenUsage ? JSON.stringify(row.tokenUsage) : null
    this.db.prepare(`
      INSERT INTO sa_worker_handle (
        assignment_id, ticket_id, generation, adapter, host_session_id, host_turn_id, pgid,
        launch_attempt_id, requirements_version, access_mode, workspace_dir,
        dependency_reports_json, usage_json, status, started_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(assignment_id) DO UPDATE SET
        adapter=excluded.adapter,
        host_session_id=excluded.host_session_id,
        host_turn_id=excluded.host_turn_id,
        pgid=excluded.pgid,
        requirements_version=excluded.requirements_version,
        usage_json=COALESCE(excluded.usage_json, sa_worker_handle.usage_json),
        status=excluded.status,
        ended_at=excluded.ended_at
    `).run(
      row.assignmentId,
      row.ticketId,
      row.generation,
      row.adapter,
      row.hostSessionId,
      row.hostTurnId,
      row.pgid,
      row.launchAttemptId,
      row.requirementsVersion,
      row.accessMode,
      row.workspaceDir,
      JSON.stringify(row.dependencyReports),
      usageJson,
      row.status,
      row.startedAt,
      row.endedAt,
    )
  }

  updateWorkerUsage(assignmentId: string, generation: number, usage: TokenUsageSummary): boolean {
    const res = this.db.prepare(
      'UPDATE sa_worker_handle SET usage_json=? WHERE assignment_id=? AND generation=?',
    ).run(JSON.stringify(usage), assignmentId, generation)
    return Number(res.changes) > 0
  }

  getWorkerHandle(assignmentId: string | null): WorkerHandleRow | undefined {
    if (!assignmentId) return undefined
    const row = this.db.prepare('SELECT * FROM sa_worker_handle WHERE assignment_id=?').get(assignmentId)
    return row ? toWorkerHandleRow(row) : undefined
  }

  listWorkerHandlesByTicket(ticketId: string): WorkerHandleRow[] {
    return this.db.prepare('SELECT * FROM sa_worker_handle WHERE ticket_id=? ORDER BY generation')
      .all(ticketId).map(toWorkerHandleRow)
  }

  listAllWorkerHandles(): WorkerHandleRow[] {
    return this.db.prepare('SELECT * FROM sa_worker_handle ORDER BY ticket_id ASC, generation ASC')
      .all().map(toWorkerHandleRow)
  }

  listAllWorkerHostSessionIds(limit = 5000): string[] {
    const safeLimit = Math.max(1, Math.trunc(limit))
    return this.db.prepare(
      'SELECT host_session_id FROM sa_worker_handle ORDER BY rowid DESC LIMIT ?',
    ).all(safeLimit).map(row => String(row.host_session_id))
  }

  isKnownWorkerHostSessionId(hostSessionId: string): boolean {
    const trimmed = hostSessionId.trim()
    if (!trimmed) return false
    return !!this.db.prepare('SELECT 1 FROM sa_worker_handle WHERE host_session_id=? LIMIT 1').get(trimmed)
  }

  getRouterSession(surface: PoolKey, clientSessionId: string): RouterSessionRow | undefined {
    const row = this.db.prepare(
      'SELECT * FROM sa_router_session WHERE surface=? AND client_session_id=?',
    ).get(surface, clientSessionId)
    return row ? toRouterSessionRow(row) : undefined
  }

  upsertRouterSession(row: RouterSessionRow): void {
    this.db.prepare(`
      INSERT INTO sa_router_session (
        surface, client_session_id, workspace_dir, status, transcript_path, title,
        baseline_usage_json, usage_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(surface, client_session_id) DO UPDATE SET
        workspace_dir=excluded.workspace_dir,
        status=excluded.status,
        transcript_path=COALESCE(excluded.transcript_path, sa_router_session.transcript_path),
        title=COALESCE(excluded.title, sa_router_session.title),
        baseline_usage_json=COALESCE(sa_router_session.baseline_usage_json, excluded.baseline_usage_json),
        usage_json=COALESCE(excluded.usage_json, sa_router_session.usage_json),
        updated_at=excluded.updated_at
    `).run(
      row.surface,
      row.clientSessionId,
      row.workspaceDir,
      row.status,
      row.transcriptPath,
      row.title,
      row.baselineUsage ? JSON.stringify(row.baselineUsage) : null,
      row.tokenUsage ? JSON.stringify(row.tokenUsage) : null,
      row.createdAt,
      row.updatedAt,
    )
  }

  listRouterSessions(filter?: { workspaceDir?: string; surface?: PoolKey; includeArchived?: boolean }): RouterSessionRow[] {
    const clauses: string[] = []
    if (filter?.includeArchived !== true) {
      clauses.push('archived_at IS NULL')
    }
    const args: SQLInputValue[] = []
    if (filter?.workspaceDir !== undefined) {
      clauses.push('workspace_dir=?')
      args.push(filter.workspaceDir)
    }
    if (filter?.surface !== undefined) {
      clauses.push('surface=?')
      args.push(filter.surface)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    return this.db.prepare(`SELECT * FROM sa_router_session ${where} ORDER BY updated_at DESC`).all(...args).map(toRouterSessionRow)
  }

  saveAttention(record: AttentionRecord): void {
    this.db.prepare(`
      INSERT INTO sa_attention (
        id, core_attention_id, ticket_id, assignment_id, generation, kind, prompt,
        options_json, status, response_json, created_at, resolved_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status=excluded.status,
        response_json=excluded.response_json,
        resolved_at=excluded.resolved_at,
        expires_at=excluded.expires_at
    `).run(
      record.id,
      record.coreAttentionId,
      record.ticketId,
      record.assignmentId,
      record.generation,
      record.kind,
      record.prompt,
      record.options === null ? null : JSON.stringify(record.options),
      record.status,
      record.response === null ? null : JSON.stringify(record.response),
      record.createdAt,
      record.resolvedAt,
      record.expiresAt,
    )
  }

  getAttention(id: string): AttentionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sa_attention WHERE id=?').get(id)
    return row ? toAttentionRecord(row) : undefined
  }

  getPendingAttentionForTicket(ticketId: string): AttentionRecord | undefined {
    const row = this.db.prepare(
      "SELECT * FROM sa_attention WHERE ticket_id=? AND status='pending' ORDER BY rowid DESC LIMIT 1",
    ).get(ticketId)
    return row ? toAttentionRecord(row) : undefined
  }

  listPendingAttentions(): AttentionRecord[] {
    return this.db.prepare(
      "SELECT * FROM sa_attention WHERE status='pending' ORDER BY rowid DESC",
    ).all().map(toAttentionRecord)
  }

  listAttentions(ticketId: string): AttentionRecord[] {
    return this.db.prepare('SELECT * FROM sa_attention WHERE ticket_id=? ORDER BY rowid').all(ticketId).map(toAttentionRecord)
  }

  acquireLease(lease: LeaseRecord): void {
    if (isNoWorkspace(lease.workspaceDir) || isNoWorkspace(lease.repoCommonDir)) {
      throw new Error('禁止为无目录工单写入物理目录租约 sa_lease')
    }
    this.db.prepare(`
      INSERT INTO sa_lease (
        workspace_dir, ticket_id, repo_common_dir, assignment_id, generation, mode, dirty, acquired_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_dir, ticket_id) DO UPDATE SET
        repo_common_dir=excluded.repo_common_dir,
        assignment_id=excluded.assignment_id,
        generation=excluded.generation,
        mode=excluded.mode,
        dirty=excluded.dirty,
        acquired_at=excluded.acquired_at
    `).run(
      lease.workspaceDir,
      lease.ticketId,
      lease.repoCommonDir,
      lease.assignmentId,
      lease.generation,
      lease.mode,
      lease.dirty ? 1 : 0,
      lease.acquiredAt,
    )
  }

  markLeaseDirty(ticketId: string, assignmentId: string, generation: number, dirty: boolean): void {
    this.db.prepare(
      'UPDATE sa_lease SET dirty=? WHERE ticket_id=? AND assignment_id=? AND generation=?',
    ).run(dirty ? 1 : 0, ticketId, assignmentId, generation)
  }

  releaseLease(ticketId: string, assignmentId?: string): void {
    if (assignmentId !== undefined) {
      this.db.prepare('DELETE FROM sa_lease WHERE ticket_id=? AND assignment_id=?').run(ticketId, assignmentId)
      return
    }
    this.db.prepare('DELETE FROM sa_lease WHERE ticket_id=?').run(ticketId)
  }

  listLeases(workspaceDir?: string): LeaseRecord[] {
    const rows = workspaceDir !== undefined
      ? this.db.prepare('SELECT * FROM sa_lease WHERE workspace_dir=? ORDER BY rowid').all(workspaceDir)
      : this.db.prepare('SELECT * FROM sa_lease ORDER BY rowid').all()
    return rows.map(toLeaseRecord)
  }

  listTableNames(): string[] {
    return this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all().map(row => String(row.name))
  }
}
