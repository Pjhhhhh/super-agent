/** @author Pjh */
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  Engine, key, latestAssignment, threadKey, type Policy, type ThreadRef, type Ticket, type Trigger,
} from '../vendor/deepseek/core/index.ts'
import { Store } from './store.ts'

export type Mode = 'read' | 'write'
export type Role = 'worker' | 'analysis'
export type Status = 'queued' | 'running' | 'waiting' | 'pause_requested' | 'paused'
  | 'cancel_requested' | 'cancelled' | 'completed' | 'failed' | 'needs_reconcile'
export type ControlAction = 'pause' | 'cancel' | 'resume'

export interface TaskInput {
  key?: string
  title: string
  instructions: string
  mode: Mode
  role: Role
  dependencies?: string[]
}

export interface TicketView {
  id: string
  coreId: string
  workspace: string
  title: string
  instructions: string
  mode: Mode
  role: Role
  status: Status
  holdsSlot: boolean
  requirementsVersion: number
  executionRequirementsVersion: number | null
  assignmentId: string | null
  threadId: string | null
  turnId: string | null
  summary: string | null
  waitReason: string | null
  dependencies: string[]
  checkpointAt: string | null
  stopTarget: 'paused' | 'cancelled' | 'queued' | null
  createdAt: string
  updatedAt: string
  ref: string
  refs: { event: string; thread: string; assignment: string | null; report: string | null }
}

export interface AssignmentView {
  id: string
  ticketId: string
  generation: number
  threadId: string
  turnId: string | null
  requirementsVersion: number
  mode: Mode
  status: 'running' | 'stopped' | 'completed' | 'failed' | 'interrupted'
  dependencyReports: Record<string, string>
  startedAt: string
  endedAt: string | null
  ref: string
}

export interface InputView {
  id: string
  text: string
  kind: 'follow' | 'event' | 'note'
  ref: string
  requirementsVersion?: number
}

export interface ReadPage {
  ref: string
  items: unknown[]
  nextOffset: number | null
}

interface LocalTicket {
  id: string
  coreId: string
  workspace: string
  title: string
  mode: Mode
  role: Role
  status: Status
  requirementsVersion: number
  assignmentId: string | null
  summary: string | null
  waitReason: string | null
  dependencies: string[]
  checkpointAt: string | null
  createdAt: string
  updatedAt: string
  thread: string
  eventId: string
  reportId: string | null
  stopTarget: 'paused' | 'cancelled' | 'queued' | null
}

interface EventRecord {
  id: string
  workspace: string
  source: 'user' | 'event'
  topic?: string
  triggerId?: string
  summary: string
  text: string
  at: string
}

interface ReportInput {
  assignmentId: string
  threadId: string
  turnId: string
  requirementsVersion: number
  summary: string
  evidence: unknown
  accepted: boolean
}

interface ReportRecord extends Omit<ReportInput, 'evidence' | 'turnId'> {
  id: string
  ticketId: string
  turnId: string | null
  state: 'completed' | 'rejected' | 'stale' | 'progress'
  at: string
}

interface ProgressInput {
  checkpoint?: string
  waitReason?: string | null
  evidence?: unknown
  assignmentId?: string
}

const now = () => new Date().toISOString()
const terminal = new Set<Status>(['cancelled', 'completed', 'failed'])
const stopRequested = new Set<Status>(['pause_requested', 'cancel_requested'])
const localThread = (id: string): ThreadRef => ({ source: 'local', id })
const topicThread = (workspace: string, topic: string): ThreadRef => ({ source: 'local-event', id: key(workspace, topic) })
const ticketRef = (id: string) => `ticket:${id}`
const eventRef = (id: string) => `event:${id}`
const reportRef = (id: string) => `report:${id}`
const bounded = (text: string, length = 360): string => text.length > length ? `${text.slice(0, length)}…` : text
const evidenceList = (value: unknown): unknown[] => value == null ? [] : Array.isArray(value) ? value : [value]

const policy: Policy = {
  version: 'local-v1',
  paused: false,
  evalTimeoutMs: 60_000,
  gate: (trigger) => trigger.human
    ? { admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: 'direct' } }
    : { admissible: true, strength: 'inferred', basis: { via: 'bot', observation: { mode: 'auto' } } },
  revalidate: () => true,
  admitsInferred: (rules) => rules.length === 1 && rules[0] === 'local-precheck',
}

function requiredText(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 不能为空`)
}

/** @author Pjh 将 Engine 工单映射到本机执行，只有已核对的退出回执可以释放执行占用。 */
export class Domain {
  readonly db: DatabaseSync
  private readonly store: Store
  private readonly engine: Engine

  constructor({ dbPath }: { dbPath: string }) {
    this.store = new Store(dbPath)
    this.db = this.store.db
    try {
      this.store.atomic(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS sa_local_ticket (
          seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, core_id TEXT NOT NULL UNIQUE,
          workspace TEXT NOT NULL, value TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sa_local_workspace ON sa_local_ticket(workspace, seq);
        CREATE INDEX IF NOT EXISTS sa_local_ticket_event ON sa_local_ticket(value ->> '$.eventId');
        CREATE TABLE IF NOT EXISTS sa_requirements (
          ticket_id TEXT NOT NULL, version INTEGER NOT NULL, trigger_id TEXT NOT NULL, mode TEXT NOT NULL,
          PRIMARY KEY (ticket_id, version)
        );
        CREATE TABLE IF NOT EXISTS sa_local_operation (
          id TEXT PRIMARY KEY, scope TEXT NOT NULL, value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sa_local_event (
          id TEXT PRIMARY KEY, value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sa_local_event_thread (
          event_id TEXT NOT NULL, thread TEXT NOT NULL, PRIMARY KEY (event_id, thread)
        );
        CREATE TABLE IF NOT EXISTS sa_local_assignment (
          id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, generation INTEGER NOT NULL, value TEXT NOT NULL,
          UNIQUE (ticket_id, generation)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS sa_local_active_assignment ON sa_local_assignment(ticket_id)
          WHERE value ->> '$.status'='running';
        CREATE TABLE IF NOT EXISTS sa_local_turn (
          assignment_id TEXT NOT NULL, turn_id TEXT NOT NULL, version INTEGER NOT NULL, at TEXT NOT NULL,
          PRIMARY KEY (assignment_id, turn_id, version)
        );
        CREATE TABLE IF NOT EXISTS sa_local_report (
          id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL, value TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sa_local_report_assignment ON sa_local_report(assignment_id);
        CREATE TABLE IF NOT EXISTS sa_local_evidence (
          report_id TEXT NOT NULL, position INTEGER NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY (report_id, position)
        );
      `))
      this.engine = new Engine({
        repo: this.store,
        policy: () => policy,
        scope: { scope: () => ({ listened: true, observed: true }) },
        assessor: { request: () => {} },
        executor: this.store.executor,
        outbox: this.store.outbox,
        emit: event => this.store.emit(event),
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void { this.db.close() }

  private operation<T>(id: string, scope: string, apply: () => T): T {
    requiredText(id, '操作编号')
    return this.store.atomic(() => {
      const prior = this.db.prepare('SELECT scope, value FROM sa_local_operation WHERE id=?').get(id)
      if (prior) {
        if (prior.scope !== scope) throw new Error(`操作编号 ${id} 已用于其他请求`)
        return JSON.parse(String(prior.value)) as T
      }
      const value = apply()
      this.db.prepare('INSERT INTO sa_local_operation VALUES (?, ?, ?)').run(id, scope, JSON.stringify(value))
      return value
    })
  }

  private local(id: string): LocalTicket | undefined {
    const row = this.db.prepare('SELECT value FROM sa_local_ticket WHERE id=? OR core_id=?').get(id.toUpperCase(), id)
    return row && JSON.parse(String(row.value)) as LocalTicket
  }

  private byCore(coreId: string): LocalTicket | undefined { return this.local(coreId) }

  private require(id: string): LocalTicket {
    const ticket = this.local(id)
    if (!ticket) throw new Error(`找不到工单 ${id}`)
    return ticket
  }

  private core(local: LocalTicket): Ticket {
    const ticket = this.store.tickets.get(local.coreId)
    if (!ticket) throw new Error(`找不到工单 ${local.id} 的 Engine 记录`)
    return ticket
  }

  private assignment(id: string | null): AssignmentView | undefined {
    if (!id) return undefined
    const row = this.db.prepare('SELECT value FROM sa_local_assignment WHERE id=?').get(id)
    return row && JSON.parse(String(row.value)) as AssignmentView
  }

  private active(local: LocalTicket): AssignmentView | undefined {
    const assignment = this.assignment(local.assignmentId)
    return assignment?.status === 'running' ? assignment : undefined
  }

  private saveTicket(ticket: LocalTicket): void {
    ticket.updatedAt = now()
    this.db.prepare('UPDATE sa_local_ticket SET value=? WHERE id=?').run(JSON.stringify(ticket), ticket.id)
  }

  private saveAssignment(assignment: AssignmentView): void {
    this.db.prepare(`
      INSERT INTO sa_local_assignment VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET value=excluded.value
    `).run(assignment.id, assignment.ticketId, assignment.generation, JSON.stringify(assignment))
  }

  private requirements(id: string) {
    return this.db.prepare('SELECT version, trigger_id, mode FROM sa_requirements WHERE ticket_id=? ORDER BY version')
      .all(id).map(row => ({
        version: Number(row.version),
        triggerId: String(row.trigger_id),
        mode: row.mode as Mode,
        text: this.triggerText(this.store.triggers.get(String(row.trigger_id))),
      }))
  }

  private blocked(ticket: LocalTicket): string | null {
    for (const id of ticket.dependencies) {
      const upstream = this.require(id)
      if (upstream.status !== 'completed' || !upstream.reportId) return `等待 ${id} 的验收产物（${upstream.status}）`
    }
    return null
  }

  private writer(workspace: string): string | null {
    const row = this.db.prepare(`
      SELECT ticket.id FROM sa_local_assignment AS assignment
      JOIN sa_local_ticket AS ticket ON ticket.id=assignment.ticket_id
      WHERE ticket.workspace=? AND assignment.value ->> '$.status'='running'
        AND assignment.value ->> '$.mode'='write'
    `).get(workspace)
    return row ? String(row.id) : null
  }

  private view(ticket: LocalTicket): TicketView {
    const { thread, eventId, reportId, ...fields } = ticket
    const assignment = this.assignment(ticket.assignmentId)
    const blocked = ticket.status === 'queued' ? this.blocked(ticket) : null
    const writer = ticket.status === 'queued' && ticket.mode === 'write' ? this.writer(ticket.workspace) : null
    const instructions = this.requirements(ticket.id).map(item => item.text).join('\n\n')
    return {
      ...fields, instructions,
      status: blocked ? 'waiting' : ticket.status,
      waitReason: blocked ?? (writer ? `等待 ${writer} 释放目录写入占用` : ticket.waitReason),
      holdsSlot: assignment?.status === 'running',
      executionRequirementsVersion: assignment?.requirementsVersion ?? null,
      threadId: assignment?.threadId ?? null,
      turnId: assignment?.turnId ?? null,
      ref: ticketRef(ticket.id),
      refs: { event: eventRef(eventId), thread: `thread:${thread}`, assignment: assignment?.ref ?? null, report: reportId && reportRef(reportId) },
    }
  }

  get(id: string): TicketView | undefined {
    const ticket = this.local(id)
    return ticket && this.view(ticket)
  }

  private tickets(workspace?: string): LocalTicket[] {
    const rows = workspace === undefined
      ? this.db.prepare('SELECT value FROM sa_local_ticket ORDER BY seq').all()
      : this.db.prepare('SELECT value FROM sa_local_ticket WHERE workspace=? ORDER BY seq').all(workspace)
    return rows.map(row => JSON.parse(String(row.value)) as LocalTicket)
  }

  list(workspace?: string): TicketView[] {
    return this.tickets(workspace === undefined ? undefined : this.workspace(workspace)).map(ticket => this.view(ticket))
  }

  private workspace(path: string): string {
    requiredText(path, '工作目录')
    try { return realpathSync(path) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return resolve(path)
    }
  }

  private saveEvent(event: EventRecord, threads: ThreadRef[]): void {
    this.db.prepare('INSERT INTO sa_local_event VALUES (?, ?)').run(event.id, JSON.stringify(event))
    for (const thread of threads) this.linkEvent(event.id, thread)
  }

  private linkEvent(eventId: string, thread: ThreadRef): void {
    this.db.prepare('INSERT OR IGNORE INTO sa_local_event_thread VALUES (?, ?)').run(eventId, threadKey(thread))
  }

  private eventRecord(id: string): EventRecord | undefined {
    const row = this.db.prepare('SELECT value FROM sa_local_event WHERE id=?').get(id)
    return row && JSON.parse(String(row.value)) as EventRecord
  }

  private eventTickets(id: string): string[] {
    return this.db.prepare("SELECT id FROM sa_local_ticket WHERE value ->> '$.eventId'=? ORDER BY seq")
      .all(id).map(row => String(row.id))
  }

  private triggerText(trigger: Trigger | undefined): string {
    if (!trigger || trigger.text) return trigger?.text ?? ''
    return typeof trigger.meta.eventId === 'string' ? this.eventRecord(trigger.meta.eventId)?.text ?? '' : ''
  }

  private trigger(id: string, threads: ThreadRef[], text: string, eventId: string, human: boolean): Trigger {
    const source = human ? 'local' : 'local-event'
    return {
      id, source, threads, text, human, at: now(), actor: { source, id: human ? 'owner' : 'local-source' },
      ...(human ? { addressed: 'direct' } : {}), meta: { eventId },
    }
  }

  /** @author Pjh 拆单编号、依赖、原始消息和 Engine 创建记录共同提交。 */
  submit(input: { opId: string; workspace: string; message: string; tasks: TaskInput[]; eventRef?: string }): TicketView[] {
    const workspace = this.workspace(input.workspace)
    const ids = this.operation(input.opId, `submit:${workspace}`, () => {
      const eventId = input.eventRef ? input.eventRef.replace(/^event:/, '') : key('message', input.opId)
      const event = input.eventRef ? this.eventRecord(eventId) : undefined
      if (input.eventRef && (event?.source !== 'event' || event.workspace !== workspace)) {
        throw new Error('预查工单需要关联同目录的本机事件')
      }
      if (event) {
        const existing = this.eventTickets(eventId)
        if (existing.length) return existing
        const subscribed = event.triggerId && this.store.triggers.disposition(event.triggerId)?.fanout.length
        if (subscribed) throw new Error('事件已交给订阅工单')
      } else {
        requiredText(input.message, '原始消息')
        this.saveEvent({ id: eventId, workspace, source: 'user', summary: bounded(input.message), text: input.message, at: now() }, [])
      }
      return this.createTickets(workspace, eventId, input.tasks, event !== undefined)
    })
    return ids.map(id => this.view(this.require(id)))
  }

  private createTickets(workspace: string, eventId: string, tasks: TaskInput[], precheck: boolean): string[] {
    if (!Array.isArray(tasks) || !tasks.length) throw new Error('至少需要一项工作')
    const first = Number(this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM sa_local_ticket').get()?.seq) + 1
    const ids = tasks.map((_task, index) => `T-${String(first + index).padStart(2, '0')}`)
    const aliases = new Map<string, string>()
    for (const [index, task] of tasks.entries()) {
      requiredText(task.title, '工单标题')
      requiredText(task.instructions, '工单要求')
      if (!['read', 'write'].includes(task.mode) || !['worker', 'analysis'].includes(task.role)) throw new Error('工单模式或角色无效')
      if ((precheck || task.role === 'analysis') && task.mode !== 'read') throw new Error('分析角色仅允许创建只读工单')
      if (task.key !== undefined) {
        requiredText(task.key, '批内工单标识')
        if (/^T-\d+$/i.test(task.key) || aliases.has(task.key)) throw new Error(`不可用的批内工单标识 ${task.key}`)
        aliases.set(task.key, ids[index]!)
      }
      if (task.dependencies !== undefined && (!Array.isArray(task.dependencies) || task.dependencies.some(id => typeof id !== 'string'))) {
        throw new Error('工单依赖应为工单标识数组')
      }
    }
    const dependencies = tasks.map(task => [...new Set((task.dependencies ?? []).map(dependency => {
      const id = aliases.get(dependency) ?? dependency.toUpperCase()
      if (ids.includes(id)) return id
      const existing = this.require(id)
      if (existing.workspace !== workspace) throw new Error(`依赖 ${id} 属于其他目录`)
      return id
    }))])
    const incoming = new Map(ids.map((id, index) => [id, dependencies[index]!]))
    const visited = new Set<string>()
    const visiting = new Set<string>()
    const visit = (id: string) => {
      if (visiting.has(id)) throw new Error(`工单依赖形成循环 ${id}`)
      if (visited.has(id) || !incoming.has(id)) return
      visiting.add(id)
      for (const dependency of incoming.get(id)!) visit(dependency)
      visiting.delete(id)
      visited.add(id)
    }
    for (const id of ids) visit(id)

    const event = this.eventRecord(eventId)
    for (const [index, task] of tasks.entries()) {
      const id = ids[index]!
      const thread = localThread(id)
      const text = task.instructions === event?.text ? '' : task.instructions
      const trigger = this.trigger(key('split', eventId, id), [thread], text, eventId, !precheck)
      this.linkEvent(eventId, thread)
      this.engine.receive(trigger)
      const decision = this.engine.decide(trigger.id, {
        kind: 'accept', title: task.title, scope: task.mode, reason: precheck ? '本机事件预查' : '用户明确派工',
        ...(precheck ? { rules: ['local-precheck'] } : {}),
      })
      if (!decision.ticketId) throw new Error(`Engine 未创建工单 ${id}`)
      const at = now()
      const ticket: LocalTicket = {
        id, coreId: decision.ticketId, workspace, title: task.title, mode: task.mode, role: precheck ? 'analysis' : task.role,
        status: 'queued', requirementsVersion: 1, assignmentId: null, summary: null, waitReason: null,
        dependencies: dependencies[index]!, checkpointAt: null, createdAt: at, updatedAt: at,
        thread: threadKey(thread), eventId, reportId: null, stopTarget: null,
      }
      this.db.prepare('INSERT INTO sa_local_ticket VALUES (?, ?, ?, ?, ?)')
        .run(first + index, id, decision.ticketId, workspace, JSON.stringify(ticket))
      this.db.prepare('INSERT INTO sa_requirements VALUES (?, 1, ?, ?)').run(id, trigger.id, task.mode)
    }
    return ids
  }

  private available(limit: number): LocalTicket[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Worker 上限须为正整数')
    const occupied = this.db.prepare(`
      SELECT ticket.workspace, assignment.value FROM sa_local_assignment AS assignment
      JOIN sa_local_ticket AS ticket ON ticket.id=assignment.ticket_id
      WHERE assignment.value ->> '$.status'='running'
    `).all()
    let free = limit - occupied.length
    if (free <= 0) return []
    const writers = new Set(occupied.filter(row => (JSON.parse(String(row.value)) as AssignmentView).mode === 'write')
      .map(row => String(row.workspace)))
    const queue = this.db.prepare("SELECT value FROM sa_local_ticket WHERE value ->> '$.status'='queued' ORDER BY seq").all()
    const ready: LocalTicket[] = []
    for (const row of queue) {
      const ticket = JSON.parse(String(row.value)) as LocalTicket
      if (this.blocked(ticket) || (ticket.mode === 'write' && writers.has(ticket.workspace))) continue
      ready.push(ticket)
      if (ticket.mode === 'write') writers.add(ticket.workspace)
      if (--free === 0) break
    }
    return ready
  }

  runnable(limit = 8): TicketView[] { return this.available(limit).map(ticket => this.view(ticket)) }

  /** @author Pjh 在同一写事务内重新核对容量、依赖和目录占用，再绑定实际线程。 */
  start(id: string, { threadId, limit = 8 }: { threadId: string; limit?: number }): AssignmentView {
    requiredText(threadId, '执行线程')
    return this.store.atomic(() => {
      const ticket = this.require(id)
      if (!this.available(limit).some(candidate => candidate.id === ticket.id)) throw new Error(`工单 ${ticket.id} 当前不可派发`)
      const core = this.core(ticket)
      const assignment = latestAssignment(core)
      if (!assignment || assignment.state !== 'pending' || !this.store.launched(assignment.id)) {
        throw new Error(`工单 ${ticket.id} 缺少待派发的 Engine 执行记录`)
      }
      const previous = this.assignment(ticket.assignmentId)
      const binding: AssignmentView = {
        id: assignment.id, ticketId: ticket.id, generation: (previous?.generation ?? 0) + 1,
        threadId, turnId: null, requirementsVersion: ticket.requirementsVersion, mode: ticket.mode, status: 'running',
        dependencyReports: Object.fromEntries(ticket.dependencies.map(id => [id, reportRef(this.require(id).reportId!)])),
        startedAt: now(), endedAt: null, ref: `assignment:${assignment.id}`,
      }
      this.saveAssignment(binding)
      ticket.assignmentId = binding.id
      ticket.status = 'running'
      ticket.waitReason = null
      this.saveTicket(ticket)
      this.engine.assignmentStarted(ticket.coreId, binding.id)
      return binding
    })
  }

  /** @author Pjh 只将 Codex 已确认接收的要求版本绑定到实际执行轮，历史绑定继续用于回报归属。 */
  setTurn(id: string, turnId: string, assignmentId?: string, requirementsVersion?: number): TicketView {
    requiredText(turnId, '执行轮')
    return this.store.atomic(() => {
      const ticket = this.require(id)
      const assignment = this.active(ticket)
      if (!assignment || (assignmentId && assignment.id !== assignmentId)) return this.view(ticket)
      const version = requirementsVersion ?? assignment.requirementsVersion
      const known = this.db.prepare('SELECT 1 FROM sa_local_turn WHERE assignment_id=? AND turn_id=?').get(assignment.id, turnId)
      if ((known && assignment.turnId !== turnId) || version < assignment.requirementsVersion) return this.view(ticket)
      if (!Number.isSafeInteger(version) || version > ticket.requirementsVersion) throw new Error(`工单 ${ticket.id} 的要求版本无效`)
      this.db.prepare('INSERT OR IGNORE INTO sa_local_turn VALUES (?, ?, ?, ?)').run(assignment.id, turnId, version, now())
      this.saveAssignment({ ...assignment, turnId, requirementsVersion: version })
      this.saveTicket(ticket)
      return this.view(ticket)
    })
  }

  private updateInputs(ticket: LocalTicket, assignmentId: string, inputIds: string[]): void {
    if (!inputIds.length) return
    this.engine.inputsDelivered(ticket.coreId, assignmentId, inputIds)
    this.engine.inputsRead(ticket.coreId, inputIds)
    if (!this.core(ticket).undelivered.length) this.store.delivered(assignmentId)
  }

  pendingInputs(id: string): InputView[] {
    const ticket = this.require(id)
    if (stopRequested.has(ticket.status) || terminal.has(ticket.status) || ['paused', 'needs_reconcile'].includes(ticket.status)) return []
    const core = this.core(ticket)
    const versions = new Map(this.requirements(ticket.id).map(item => [item.triggerId, item.version]))
    const inputs: InputView[] = []
    for (const input of core.inputs) {
      if (!core.undelivered.includes(input.id)) continue
      if (input.kind === 'trigger') {
        const trigger = this.store.triggers.get(input.triggerId)
        if (!trigger) continue
        const requirementsVersion = versions.get(trigger.id)
        if (!requirementsVersion && ticket.status === 'waiting' && ticket.waitReason) continue
        const reference = typeof trigger.meta.eventId === 'string' ? eventRef(trigger.meta.eventId) : `trigger:${trigger.id}`
        inputs.push({
          id: input.id, text: this.triggerText(trigger), kind: requirementsVersion ? 'follow' : 'event', ref: reference,
          ...(requirementsVersion ? { requirementsVersion } : {}),
        })
      } else if (input.kind === 'text') {
        inputs.push({ id: input.id, text: input.text, kind: 'note', ref: `input:${ticket.id}:${input.id}` })
      }
    }
    return inputs
  }

  markInputsDelivered(id: string, assignmentId: string, inputIds: string[]): void {
    this.store.atomic(() => {
      const ticket = this.require(id)
      if (this.active(ticket)?.id === assignmentId) this.updateInputs(ticket, assignmentId, inputIds)
    })
  }

  /** @author Pjh 续问只进入工单的逻辑 Thread，改成写入权限时等待旧执行确认退出。 */
  follow({ opId, id, text, mode }: { opId: string; id: string; text: string; mode?: Mode }): TicketView {
    const ticketId = this.require(id).id
    this.operation(opId, `follow:${ticketId}`, () => {
      requiredText(text, '补充要求')
      const ticket = this.require(ticketId)
      if (ticket.status === 'cancelled' || ticket.status === 'cancel_requested') throw new Error(`工单 ${ticket.id} 已撤回执行授权`)
      if (mode !== undefined && !['read', 'write'].includes(mode)) throw new Error('工单模式无效')
      const nextMode = mode ?? ticket.mode
      if (ticket.role === 'analysis' && nextMode === 'write') throw new Error('分析角色只允许读取')
      const eventId = key('follow', opId)
      const thread = localThread(ticket.id)
      const trigger = this.trigger(key('trigger', eventId), [thread], '', eventId, true)
      this.saveEvent({ id: eventId, workspace: ticket.workspace, source: 'user', summary: bounded(text), text, at: now() }, [thread])
      this.engine.receive(trigger)
      this.db.prepare('INSERT INTO sa_requirements VALUES (?, ?, ?, ?)')
        .run(ticket.id, ++ticket.requirementsVersion, trigger.id, nextMode)
      const assignment = this.active(ticket)
      if (assignment && assignment.mode !== nextMode && !stopRequested.has(ticket.status) && ticket.status !== 'needs_reconcile') {
        ticket.status = 'pause_requested'
        ticket.stopTarget = 'queued'
        ticket.waitReason = '等待旧执行退出并重新取得执行权限'
      } else if (!assignment && ['completed', 'failed'].includes(ticket.status)) {
        ticket.status = 'queued'
        ticket.waitReason = null
      }
      ticket.mode = nextMode
      ticket.reportId = null
      ticket.summary = null
      this.saveTicket(ticket)
      return ticketId
    })
    return this.view(this.require(ticketId))
  }

  /** @author Pjh 暂停或取消即时撤销继续授权，已持有的槽与写入占用等执行端确认后释放。 */
  control({ opId, id, action }: { opId: string; id: string; action: ControlAction }): TicketView {
    const ticketId = this.require(id).id
    this.operation(opId, `control:${ticketId}:${action}`, () => {
      const ticket = this.require(ticketId)
      const active = this.active(ticket)
      if (action === 'resume') {
        if (active || !['paused', 'failed'].includes(ticket.status)) {
          if (ticket.status === 'queued' || ticket.status === 'running') return ticketId
          throw new Error(`工单 ${ticket.id} 当前无法继续，状态为 ${ticket.status}`)
        }
        ticket.status = 'queued'
        ticket.waitReason = null
      } else if (action === 'pause' || action === 'cancel') {
        if (['cancelled', 'completed', 'cancel_requested'].includes(ticket.status)
          || (ticket.status === 'failed' && action === 'pause')) return ticketId
        const target = action === 'cancel' ? 'cancelled' : 'paused'
        if (active) {
          ticket.status = action === 'cancel' ? 'cancel_requested' : 'pause_requested'
          ticket.stopTarget = target
          ticket.waitReason = '等待执行轮与后台工作退出'
        } else {
          ticket.status = target
          ticket.waitReason = null
          if (target === 'cancelled') this.engine.stopTicket(ticket.coreId, '用户取消')
        }
      } else throw new Error('工单控制动作无效')
      this.saveTicket(ticket)
      return ticketId
    })
    return this.view(this.require(ticketId))
  }

  private finishAssignment(ticket: LocalTicket, assignment: AssignmentView, status: AssignmentView['status'], reason: string): void {
    this.saveAssignment({ ...assignment, status, endedAt: now() })
    this.engine.report(ticket.coreId, { state: 'failed', summary: reason })
    // Engine 保留同一工单并生成待派发的下一执行。只有本机状态重新进入队列时才消费它。
    this.engine.retryTicket(ticket.coreId)
  }

  confirmStopped(id: string, assignmentId: string): TicketView {
    return this.store.atomic(() => {
      const ticket = this.require(id)
      const assignment = this.active(ticket)
      const target = ticket.stopTarget
      if (!assignment || assignment.id !== assignmentId || !target) return this.view(ticket)
      if (target === 'cancelled') {
        this.saveAssignment({ ...assignment, status: 'stopped', endedAt: now() })
        this.engine.stopTicket(ticket.coreId, '用户取消')
      } else this.finishAssignment(ticket, assignment, 'stopped', target === 'paused' ? '用户暂停' : '执行权限变更')
      ticket.status = target
      ticket.stopTarget = null
      ticket.waitReason = null
      this.saveTicket(ticket)
      return this.view(ticket)
    })
  }

  confirmInterrupted(id: string, assignmentId: string, reason: string): TicketView {
    return this.store.atomic(() => {
      const ticket = this.require(id)
      if (ticket.stopTarget) return this.confirmStopped(id, assignmentId)
      const assignment = this.active(ticket)
      if (!assignment || assignment.id !== assignmentId) return this.view(ticket)
      this.finishAssignment(ticket, assignment, 'interrupted', reason)
      ticket.status = 'queued'
      ticket.waitReason = reason
      this.saveTicket(ticket)
      return this.view(ticket)
    })
  }

  progress(id: string, progress: ProgressInput): TicketView {
    return this.store.atomic(() => {
      const ticket = this.require(id)
      const assignment = this.active(ticket)
      if (!assignment || (progress.assignmentId && assignment.id !== progress.assignmentId)
        || stopRequested.has(ticket.status) || ticket.status === 'needs_reconcile') return this.view(ticket)
      if (progress.checkpoint !== undefined || progress.evidence !== undefined) {
        ticket.checkpointAt = now()
        const summary = progress.checkpoint ?? ticket.summary ?? '执行检查点'
        const { id: assignmentId, threadId, turnId, requirementsVersion } = assignment
        const reportId = randomUUID()
        this.saveReport({
          id: reportId, ticketId: ticket.id, assignmentId, threadId, turnId, requirementsVersion,
          summary, accepted: false, state: 'progress', at: ticket.checkpointAt,
        }, evidenceList(progress.evidence))
        ticket.summary = bounded(summary)
        ticket.reportId = reportId
      }
      if (progress.waitReason !== undefined) {
        ticket.waitReason = progress.waitReason
        ticket.status = progress.waitReason ? 'waiting' : 'running'
      }
      this.saveTicket(ticket)
      return this.view(ticket)
    })
  }

  private saveReport(report: ReportRecord, evidence: unknown[]): boolean {
    const stored = this.db.prepare('INSERT OR IGNORE INTO sa_local_report VALUES (?, ?, ?)')
      .run(report.id, report.assignmentId, JSON.stringify(report))
    if (stored.changes !== 1) return false
    const insert = this.db.prepare('INSERT INTO sa_local_evidence VALUES (?, ?, ?)')
    for (const [position, value] of evidence.entries()) insert.run(report.id, position, JSON.stringify(value) ?? 'null')
    return true
  }

  /** @author Pjh 复核当前工单、执行代次、线程、轮次与要求版本，过期回报只进入历史。 */
  complete(id: string, report: ReportInput): TicketView {
    requiredText(report.assignmentId, '执行记录')
    requiredText(report.threadId, '执行线程')
    requiredText(report.turnId, '执行轮')
    if (!Number.isSafeInteger(report.requirementsVersion) || report.requirementsVersion < 1) throw new Error('回报的要求版本无效')
    requiredText(report.summary, '回报摘要')
    return this.store.atomic(() => {
      const ticket = this.require(id)
      const assignment = this.assignment(report.assignmentId)
      if (!assignment || assignment.ticketId !== ticket.id) throw new Error(`回报的执行记录不属于工单 ${ticket.id}`)
      const evidence = evidenceList(report.evidence)
      const valid = ['running', 'waiting', 'needs_reconcile'].includes(ticket.status) && !ticket.stopTarget
        && assignment.status === 'running' && ticket.assignmentId === assignment.id
        && report.threadId === assignment.threadId && report.turnId === assignment.turnId
        && report.requirementsVersion === assignment.requirementsVersion && report.requirementsVersion === ticket.requirementsVersion
      const accepted = valid && report.accepted === true
      const { evidence: _evidence, ...metadata } = report
      const state = valid ? (accepted ? 'completed' : 'rejected') : 'stale'
      const reportId = key('report', assignment.id, report.threadId, report.turnId, String(report.requirementsVersion),
        report.summary, JSON.stringify(evidence), String(report.accepted))
      const previous = this.report(reportId)
      if (previous && !(previous.state === 'stale' && valid)) return this.view(ticket)
      // 回报比确认回执先到时，两条记录各自保留其接收时可证实的状态。
      const storedId = previous ? key('reconciled-report', reportId) : reportId
      if (!this.saveReport({ ...metadata, id: storedId, ticketId: ticket.id, accepted, state, at: now() }, evidence) || !valid) {
        return this.view(ticket)
      }
      if (accepted) {
        this.engine.report(ticket.coreId, { state: 'ready', summary: report.summary })
        this.saveAssignment({ ...assignment, status: 'completed', endedAt: now() })
      } else this.finishAssignment(ticket, assignment, 'failed', report.summary)
      ticket.status = accepted ? 'completed' : 'failed'
      ticket.summary = bounded(report.summary)
      ticket.waitReason = accepted ? null : '结果待回修'
      ticket.reportId = storedId
      ticket.checkpointAt = now()
      this.saveTicket(ticket)
      return this.view(ticket)
    })
  }

  fail(id: string, reason: string, assignmentId?: string): TicketView {
    return this.store.atomic(() => {
      const ticket = this.require(id)
      const assignment = this.active(ticket)
      if (terminal.has(ticket.status) || ticket.status === 'paused' || (assignmentId && assignment?.id !== assignmentId)) return this.view(ticket)
      if (assignment && ticket.stopTarget) return this.confirmStopped(ticket.id, assignment.id)
      if (assignment) this.finishAssignment(ticket, assignment, 'failed', reason)
      ticket.status = 'failed'
      ticket.waitReason = reason
      this.saveTicket(ticket)
      return this.view(ticket)
    })
  }

  needsReconcile(id: string, reason: string, assignmentId?: string): TicketView {
    return this.store.atomic(() => {
      const ticket = this.require(id)
      if (terminal.has(ticket.status) || ticket.status === 'paused'
        || (assignmentId && this.active(ticket)?.id !== assignmentId)) return this.view(ticket)
      ticket.status = 'needs_reconcile'
      ticket.waitReason = reason
      this.saveTicket(ticket)
      return this.view(ticket)
    })
  }

  subscribe({ opId, id, topic }: { opId: string; id: string; topic: string }): TicketView {
    const ticketId = this.require(id).id
    requiredText(topic, '事件主题')
    this.operation(opId, `subscribe:${ticketId}:${topic}`, () => {
      const ticket = this.require(ticketId)
      if (terminal.has(ticket.status) || ticket.status === 'cancel_requested') throw new Error(`工单 ${ticket.id} 已结束`)
      this.engine.followForContext(ticket.coreId, topicThread(ticket.workspace, topic))
      return ticketId
    })
    return this.view(this.require(ticketId))
  }

  /** @author Pjh 由已通过项目规则的事件触发订阅分发或只读路由，每个事件只记录一次。 */
  event(input: {
    opId: string; workspace: string; topic: string; summary: string; text?: string; tasks?: TaskInput[]
  }): { ref: string; tickets: TicketView[]; route: boolean } {
    const workspace = this.workspace(input.workspace)
    requiredText(input.topic, '事件主题')
    const result = this.operation(input.opId, `event:${workspace}:${input.topic}`, () => {
      requiredText(input.summary, '事件摘要')
      const id = key('event', input.opId)
      const thread = topicThread(workspace, input.topic)
      const triggerId = key('trigger', id)
      this.saveEvent({
        id, workspace, source: 'event', topic: input.topic, summary: bounded(input.summary),
        text: input.text ?? input.summary, triggerId, at: now(),
      }, [thread])
      this.engine.receive(this.trigger(triggerId, [thread], '', id, false))
      const fanout = this.store.triggers.disposition(triggerId)?.fanout ?? []
      const subscribed = fanout.flatMap(coreId => {
        const ticket = this.byCore(coreId)
        return ticket ? [ticket.id] : []
      })
      this.engine.decide(triggerId, { kind: 'ignore', reason: subscribed.length ? '转交已订阅的工单' : '等候本机 Router 路由' })
      if (subscribed.length) return { id, ticketIds: subscribed, route: false }
      if (input.tasks?.length) return { id, ticketIds: this.createTickets(workspace, id, input.tasks, true), route: false }
      return { id, ticketIds: [], route: true }
    })
    const ticketIds = result.route ? this.eventTickets(result.id) : result.ticketIds
    return { ref: eventRef(result.id), tickets: ticketIds.map(id => this.view(this.require(id))), route: result.route && !ticketIds.length }
  }

  private report(id: string): ReportRecord | undefined {
    const row = this.db.prepare('SELECT value FROM sa_local_report WHERE id=?').get(id)
    return row && JSON.parse(String(row.value)) as ReportRecord
  }

  private chunks(kind: string, value: string) {
    const size = 3000
    const parts = Math.ceil(value.length / size)
    return Array.from({ length: parts }, (_value, index) => ({
      kind, part: index + 1, text: value.slice(index * size, (index + 1) * size),
    }))
  }

  private describeTrigger(id: string): unknown[] | undefined {
    const trigger = this.store.triggers.get(id)
    if (!trigger) return undefined
    const { text, threads, ...info } = trigger
    return [
      {
        kind: 'trigger', ...info, summary: bounded(this.triggerText(trigger)),
        eventRef: typeof trigger.meta.eventId === 'string' ? eventRef(trigger.meta.eventId) : null,
        threadRefs: threads.map(thread => `thread:${threadKey(thread)}`),
      },
      ...this.chunks('text', text),
    ]
  }

  private describeEvent(id: string): unknown[] | undefined {
    const event = this.eventRecord(id)
    if (!event) return undefined
    const { text, ...info } = event
    const threads = this.db.prepare('SELECT thread FROM sa_local_event_thread WHERE event_id=? ORDER BY rowid').all(id)
    return [
      { kind: 'event', ref: eventRef(id), ...info },
      ...threads.map(({ thread }) => ({ kind: 'thread', ref: `thread:${thread}` })),
      ...this.chunks('text', text),
    ]
  }

  private describeThread(id: string): unknown[] | undefined {
    const thread = this.store.threads.get(id)
    if (!thread) return undefined
    return [
      { kind: 'thread', ref: `thread:${id}`, source: thread.ref.source, createdAt: thread.createdAt, lastAt: thread.lastAt },
      ...thread.subscriptions.flatMap(coreId => {
        const ticket = this.byCore(coreId)
        return ticket ? [{ kind: 'ticket', ref: ticketRef(ticket.id), title: ticket.title, status: ticket.status }] : []
      }),
      ...this.store.timeline(id).flatMap(triggerId => {
        const trigger = this.store.triggers.get(triggerId)
        if (!trigger) return []
        const eventId = trigger.meta.eventId
        return [{
          kind: 'trigger', ref: `trigger:${triggerId}`, at: trigger.at,
          eventRef: typeof eventId === 'string' ? eventRef(eventId) : null,
        }]
      }),
    ]
  }

  private describeTicket(id: string): unknown[] | undefined {
    const ticket = this.local(id)
    if (!ticket) return undefined
    const { instructions, ...summary } = this.view(ticket)
    const assignments = this.db.prepare('SELECT value FROM sa_local_assignment WHERE ticket_id=? ORDER BY generation').all(ticket.id)
    return [
      { kind: 'ticket', ...summary, instructions: bounded(instructions) },
      ...ticket.dependencies.map(dependency => ({ kind: 'dependency', ref: ticketRef(dependency) })),
      ...this.requirements(ticket.id).map(({ triggerId, text, version, mode }) => ({
        kind: 'requirements', version, mode, ref: `trigger:${triggerId}`, summary: bounded(text),
      })),
      ...assignments.map(row => {
        const assignment = JSON.parse(String(row.value)) as AssignmentView
        return { kind: 'assignment', ref: assignment.ref, generation: assignment.generation, status: assignment.status }
      }),
    ]
  }

  private describeAssignment(id: string): unknown[] | undefined {
    const assignment = this.assignment(id)
    if (!assignment) return undefined
    const ticket = this.require(assignment.ticketId)
    const turns = this.db.prepare('SELECT turn_id, version, at FROM sa_local_turn WHERE assignment_id=? ORDER BY rowid').all(id)
    const reports = this.db.prepare('SELECT value FROM sa_local_report WHERE assignment_id=? ORDER BY rowid').all(id)
    return [
      { kind: 'assignment', ...assignment, ticketRef: ticketRef(assignment.ticketId), threadRef: `thread:${ticket.thread}` },
      ...turns.map(({ turn_id, version, at }) => ({ kind: 'turn', threadId: assignment.threadId, turnId: turn_id, requirementsVersion: version, at })),
      ...this.core(ticket).inputs.flatMap(input => input.kind === 'trigger' && input.deliveredTo === id ? [{
        kind: 'input', ref: `trigger:${input.triggerId}`,
      }] : []),
      ...reports.map(row => {
        const report = JSON.parse(String(row.value)) as ReportRecord
        return { kind: 'report', ref: reportRef(report.id), state: report.state, summary: bounded(report.summary), at: report.at }
      }),
    ]
  }

  private describeReport(id: string): unknown[] | undefined {
    const report = this.report(id)
    if (!report) return undefined
    const entries = this.db.prepare('SELECT position FROM sa_local_evidence WHERE report_id=? ORDER BY position').all(id)
    return [
      { kind: 'report', ...report, summary: bounded(report.summary), assignmentRef: `assignment:${report.assignmentId}`, ticketRef: ticketRef(report.ticketId) },
      ...entries.map(({ position }) => ({ kind: 'evidence', ref: `evidence:${id}:${position}` })),
      ...this.chunks('text', report.summary),
    ]
  }

  private describeEvidence(id: string): unknown[] | undefined {
    const [reportId, position] = id.split(':')
    if (!reportId || position === undefined || !/^\d+$/.test(position)) return undefined
    const row = this.db.prepare('SELECT value FROM sa_local_evidence WHERE report_id=? AND position=?').get(reportId, Number(position))
    if (!row) return undefined
    const value: unknown = JSON.parse(String(row.value))
    return [
      { kind: 'evidence', ref: `evidence:${id}`, reportRef: reportRef(reportId), format: typeof value === 'string' ? 'text' : 'json' },
      ...this.chunks('value', typeof value === 'string' ? value : String(row.value)),
    ]
  }

  private describeInput(id: string): unknown[] | undefined {
    const [ticketId, inputId] = id.split(':')
    const ticket = ticketId && this.local(ticketId)
    if (!ticket || !inputId) return undefined
    const input = this.core(ticket).inputs.find(value => value.id === inputId)
    if (input?.kind !== 'text') return undefined
    return [{ kind: 'input', ticketRef: ticketRef(ticket.id), at: input.at }, ...this.chunks('text', input.text)]
  }

  /** @author Pjh 从事件、Thread 或工单进入对应的执行和原始证据，正文分段按位置读取。 */
  read(ref: string, { offset = 0, limit = 20 }: { offset?: number; limit?: number } = {}): ReadPage | undefined {
    requiredText(ref, '查询引用')
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('分页位置须为非负整数，每页须在 1 至 100 项之间')
    }
    const address = /^T-\d+$/i.test(ref) ? ticketRef(ref.toUpperCase()) : ref
    const separator = address.indexOf(':')
    if (separator < 0) return undefined
    const kind = address.slice(0, separator)
    const id = address.slice(separator + 1)
    let items: unknown[] | undefined
    switch (kind) {
      case 'event': items = this.describeEvent(id); break
      case 'thread': items = this.describeThread(id); break
      case 'ticket': items = this.describeTicket(id); break
      case 'assignment': items = this.describeAssignment(id); break
      case 'report': items = this.describeReport(id); break
      case 'evidence': items = this.describeEvidence(id); break
      case 'trigger': items = this.describeTrigger(id); break
      case 'input': items = this.describeInput(id); break
      default: return undefined
    }
    if (!items) return undefined
    return { ref: address, items: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null }
  }
}
