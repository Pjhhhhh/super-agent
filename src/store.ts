/** @author Pjh */
import { chmodSync, mkdirSync, openSync, closeSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type {
  Assignment, Decision, DomainEvent, Executor, OutboundMessage, Repositories,
  Thread, Ticket, Trigger, TriggerDisposition,
} from '../vendor/deepseek/core/index.ts'
import { threadKey } from '../vendor/deepseek/core/index.ts'

/** @author Pjh 用同一 SQLite 写事务提交 Engine 聚合、派工队列与本机状态。 */
export class Store implements Repositories {
  readonly db: DatabaseSync
  private depth = 0

  constructor(path: string) {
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
      `)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  /** @author Pjh 顶层先锁定写权限，嵌套 Engine 调用使用保存点。 */
  atomic<T>(work: () => T): T {
    const outer = this.depth === 0
    const savepoint = `sa_atomic_${this.depth}`
    this.db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`)
    this.depth++
    try {
      const value = work()
      this.db.exec(outer ? 'COMMIT' : `RELEASE ${savepoint}`)
      return value
    } catch (error) {
      this.db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`)
      throw error
    } finally {
      this.depth--
    }
  }

  private get<T>(kind: string, id: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM sa_aggregate WHERE kind=? AND id=?').get(kind, id)
    return row && JSON.parse(String(row.value)) as T
  }

  private save(kind: string, id: string, value: unknown): void {
    this.db.prepare(`
      INSERT INTO sa_aggregate VALUES (?, ?, ?)
      ON CONFLICT(kind, id) DO UPDATE SET value=excluded.value
    `).run(kind, id, JSON.stringify(value))
  }

  private values<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args).map(row => JSON.parse(String(row.value)) as T)
  }

  readonly triggers = {
    get: (id: string) => this.get<Trigger>('trigger', id),
    save: (trigger: Trigger) => this.atomic(() => {
      this.save('trigger', trigger.id, trigger)
      this.db.prepare('DELETE FROM sa_trigger_thread WHERE id=?').run(trigger.id)
      const insert = this.db.prepare('INSERT INTO sa_trigger_thread VALUES (?, ?, ?)')
      for (const ref of trigger.threads) insert.run(threadKey(ref), trigger.id, trigger.at)
    }),
    disposition: (id: string) => this.get<TriggerDisposition>('disposition', id),
    saveDisposition: (id: string, value: TriggerDisposition) => this.save('disposition', id, value),
  }

  readonly threads = {
    get: (id: string) => this.get<Thread>('thread', id),
    save: (thread: Thread) => this.save('thread', thread.key, thread),
    list: () => this.values<Thread>("SELECT value FROM sa_aggregate WHERE kind='thread' ORDER BY rowid"),
    active: () => this.threads.list().filter(thread => !!thread.evaluating || thread.pending.length > 0),
  }

  readonly tickets = {
    get: (id: string) => this.get<Ticket>('ticket', id),
    save: (ticket: Ticket) => this.save('ticket', ticket.id, ticket),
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
    get: (id: string) => this.get<Decision>('decision', id),
    save: (decision: Decision) => this.save('decision', decision.id, decision),
    byThread: (id: string) => this.values<Decision>(`
      SELECT value FROM sa_aggregate WHERE kind='decision' AND value ->> '$.threadKey'=? ORDER BY rowid
    `, id),
  }

  readonly outbox = {
    send: (message: OutboundMessage) => {
      if (!this.get('outbox', message.id)) this.save('outbox', message.id, { ...message, status: 'pending' })
    },
    status: (id: string) => this.get<{ status: 'pending' | 'dropped' }>('outbox', id)?.status,
    withdraw: (id: string) => {
      const message = this.get<OutboundMessage>('outbox', id)
      if (message && this.outbox.status(id) === 'pending') this.save('outbox', id, { ...message, status: 'dropped' })
    },
  }

  readonly executor: Executor = {
    start: (ticket, assignment) => this.enqueue('launch', ticket.id, assignment),
    deliver: (ticket, assignment) => this.enqueue('delivery', ticket.id, assignment),
    stop: (_ticket, assignment) => {
      this.db.prepare('DELETE FROM sa_engine_effect WHERE id=?').run(assignment.id)
    },
  }

  private enqueue(kind: 'launch' | 'delivery', ticketId: string, assignment: Assignment): void {
    this.db.prepare('INSERT OR IGNORE INTO sa_engine_effect VALUES (?, ?, ?)').run(kind, assignment.id, ticketId)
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
}
