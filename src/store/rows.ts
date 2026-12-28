/** @author Pjh */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { SQLOutputValue } from 'node:sqlite'
import type { ChannelRef } from '../../vendor/deepseek/core/index.ts'
import {
  isNoWorkspace,
  type AccessMode,
  type AdapterKind,
  type AgentRole,
  type AssignmentStatus,
  type AttentionKind,
  type AttentionRecord,
  type AttentionStatus,
  type GitDeliveryMode,
  type LeaseRecord,
  type OutboxRecord,
  type OutboxStatus,
  type PoolKey,
  type TicketStatus,
  type TokenUsageSummary,
} from '../contracts.ts'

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

export type SqlRow = Record<string, SQLOutputValue>

export function textCol(row: SqlRow, key: string): string {
  return String(row[key])
}

export function nullableTextCol(row: SqlRow, key: string): string | null {
  const value = row[key]
  return value === null || value === undefined ? null : String(value)
}

export function numCol(row: SqlRow, key: string): number {
  return Number(row[key])
}

export function nullableNumCol(row: SqlRow, key: string): number | null {
  const value = row[key]
  return value === null || value === undefined ? null : Number(value)
}

export function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T
}

export function toTicketIndexRow(row: SqlRow): TicketIndexRow {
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

export function toRouterSessionRow(row: SqlRow): RouterSessionRow {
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

export function toWorkerHandleRow(row: SqlRow): WorkerHandleRow {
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

export function toAttentionRecord(row: SqlRow): AttentionRecord {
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

export function toLeaseRecord(row: SqlRow): LeaseRecord {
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

export function toOutboxRecord(row: SqlRow): OutboxRecord {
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
