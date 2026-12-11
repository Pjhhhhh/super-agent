/** @author Pjh Super Agent 核心类型契约与边界校验（零外部模型代号硬编码）。 */
import type { ChannelRef } from '../vendor/deepseek/core/index.ts'
import type { ReplyStatus } from '../vendor/deepseek/core/ports.ts'

export const POOL_KEYS = ['agy-app', 'agy-cli', 'codex-cli'] as const
export type PoolKey = (typeof POOL_KEYS)[number]

export const NO_WORKSPACE_SCOPE = 'sa:no-workspace' as const
export type NoWorkspaceScope = typeof NO_WORKSPACE_SCOPE

export function isNoWorkspace(value: unknown): value is NoWorkspaceScope {
  return value === NO_WORKSPACE_SCOPE
}

export const POOL_SUPPORTS_NO_WORKSPACE: Readonly<Record<PoolKey, boolean>> = {
  'agy-app': true,
  'agy-cli': true,
  'codex-cli': false,
}

export function poolSupportsNoWorkspace(pool: PoolKey): boolean {
  return POOL_SUPPORTS_NO_WORKSPACE[pool]
}

export type AdapterKind = 'agy-app' | 'agy-cli' | 'codex-app-server' | 'memory'
export type AccessMode = 'live_read' | 'exclusive_exec' | 'write'
export type AgentRole = 'router' | 'worker' | 'reviewer' | 'watchdog'
export type GitDeliveryMode = 'local_only' | 'push_pr' | 'auto_merge_authorized'
export type ControlAction = 'pause' | 'cancel' | 'resume'

export type TicketStatus =
  | 'queued'
  | 'launching'
  | 'running'
  | 'waiting'
  | 'verifying'
  | 'pause_requested'
  | 'paused'
  | 'cancel_requested'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'needs_reconcile'

export type AssignmentStatus = 'launching' | 'running' | 'waiting' | 'stopped' | 'completed' | 'failed' | 'interrupted'
export type AttentionKind = 'question' | 'approval'
export type AttentionStatus = 'pending' | 'resolved' | 'expired' | 'withdrawn'
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface RoleModel {
  readonly provider?: string
  readonly model: string | null
  readonly reasoningEffort?: ReasoningEffort
}

export interface SurfacePoolConfig {
  readonly maxWorkers: number
  readonly adapter: Exclude<AdapterKind, 'memory'>
  readonly roles: {
    readonly router: RoleModel
    readonly worker: RoleModel
    readonly reviewer?: RoleModel
    readonly watchdog: RoleModel
  }
}

export interface HostRoutingSettings {
  readonly schemaVersion: number
  readonly listenPort?: number
  readonly defaultSurface: PoolKey
  readonly routing: 'same-surface'
  readonly guardrails: {
    readonly maxExclusiveExec: number
  }
  readonly gitea?: {
    readonly baseUrl?: string
  }
  readonly pools: Record<PoolKey, SurfacePoolConfig>
}

const DEFAULT_ROLE_MODEL: RoleModel = { model: null }

export const DEFAULT_HOST_ROUTING_SETTINGS: HostRoutingSettings = {
  schemaVersion: 2,
  defaultSurface: 'codex-cli',
  routing: 'same-surface',
  guardrails: { maxExclusiveExec: 4 },
  pools: {
    'agy-app': {
      maxWorkers: 8,
      adapter: 'agy-app',
      roles: { router: DEFAULT_ROLE_MODEL, worker: DEFAULT_ROLE_MODEL, watchdog: DEFAULT_ROLE_MODEL },
    },
    'agy-cli': {
      maxWorkers: 8,
      adapter: 'agy-cli',
      roles: { router: DEFAULT_ROLE_MODEL, worker: DEFAULT_ROLE_MODEL, watchdog: DEFAULT_ROLE_MODEL },
    },
    'codex-cli': {
      maxWorkers: 8,
      adapter: 'codex-app-server',
      roles: { router: DEFAULT_ROLE_MODEL, worker: DEFAULT_ROLE_MODEL, watchdog: DEFAULT_ROLE_MODEL },
    },
  },
}

export interface ChannelContext {
  readonly surface: PoolKey
  readonly clientSessionId: string
}

export interface TaskInput {
  readonly key?: string
  readonly title: string
  readonly instructions: string
  readonly mode: AccessMode | 'read'
  readonly role: AgentRole | 'analysis'
  readonly dependencies?: readonly string[]
  readonly targetPool?: PoolKey
  readonly isolateWorktree?: boolean
  readonly gitDeliveryMode?: GitDeliveryMode
}

export interface LaunchContext {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly launchAttemptId: string
  readonly role: AgentRole
  readonly accessMode: AccessMode
  readonly repoCommonDir: string
  readonly workspaceDir: string
  readonly instructions: string
  readonly workerMcpUrl: string
  readonly workerTokenPath: string
}

export interface WorkerHandle {
  readonly adapter: AdapterKind
  readonly assignmentId: string
  readonly generation: number
  readonly hostSessionId: string
  readonly hostTurnId?: string | null
  readonly pgid?: number | null
}

export interface WorkerInput {
  readonly id: string
  readonly attemptId: string
  readonly kind: 'follow' | 'event' | 'note' | 'attention_reply'
  readonly text: string
  readonly ref: string
  readonly requirementsVersion?: number
}

export interface DeliveryAck {
  readonly attemptId: string
  readonly accepted: boolean
  readonly hostTurnId?: string
}

export interface QuiescenceState {
  readonly quiescent: boolean
  readonly reason?: string
  readonly remainingPids?: readonly number[]
}

export interface HostWorkerAdapter {
  readonly adapter: AdapterKind
  startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle>
  deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck>
  requestStop(handle: WorkerHandle, reason: string): Promise<void>
  confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState>
}

export interface LandingGateContext {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly accessMode: AccessMode
  readonly gitDeliveryMode: GitDeliveryMode
  readonly repoCommonDir: string
  readonly workspaceDir: string
  readonly summary: string
  readonly evidence: readonly unknown[]
}

export interface LandingGateResult {
  readonly passed: boolean
  readonly summary?: string
  readonly evidence?: readonly unknown[]
}

export type LandingGateCheck = (ctx: LandingGateContext) => Promise<LandingGateResult> | LandingGateResult

export interface AttentionRecord {
  readonly id: string
  readonly coreAttentionId: string | null
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly kind: AttentionKind
  readonly prompt: string
  readonly options: readonly string[] | null
  readonly status: AttentionStatus
  readonly response: unknown | null
  readonly createdAt: string
  readonly resolvedAt: string | null
  readonly expiresAt: string | null
}

export interface LeaseRecord {
  readonly workspaceDir: string
  readonly ticketId: string
  readonly repoCommonDir: string
  readonly assignmentId: string
  readonly generation: number
  readonly mode: AccessMode
  readonly dirty: boolean
  readonly acquiredAt: string
}

export interface OutboxRecord {
  readonly id: string
  readonly channel: ChannelRef
  readonly kind: 'acknowledgement' | 'reply' | 'notice'
  readonly ticketId?: string
  readonly text: string
  readonly immediate: boolean
  readonly status: ReplyStatus
  readonly createdAt: string
  readonly updatedAt: string
}

export interface TicketView {
  readonly id: string
  readonly coreId: string
  readonly surface: PoolKey
  readonly poolKey: PoolKey
  readonly repoCommonDir: string
  readonly workspace: string
  readonly isolateWorktree: boolean
  readonly title: string
  readonly instructions: string
  readonly mode: AccessMode
  readonly role: AgentRole
  readonly gitDeliveryMode: GitDeliveryMode
  readonly status: TicketStatus
  readonly holdsSlot: boolean
  readonly requirementsVersion: number
  readonly executionRequirementsVersion: number | null
  readonly assignmentId: string | null
  readonly generation: number
  readonly threadId: string | null
  readonly turnId: string | null
  readonly summary: string | null
  readonly waitReason: string | null
  readonly dependencies: readonly string[]
  readonly checkpointAt: string | null
  readonly stopTarget: 'paused' | 'cancelled' | 'queued' | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly ref: string
  readonly refs: {
    readonly event: string
    readonly thread: string
    readonly assignment: string | null
    readonly report: string | null
    readonly attention: string | null
  }
}

export interface AssignmentView {
  readonly id: string
  readonly ticketId: string
  readonly generation: number
  readonly adapter: AdapterKind
  readonly hostSessionId: string
  readonly turnId: string | null
  readonly pgid: number | null
  readonly launchAttemptId: string
  readonly requirementsVersion: number
  readonly mode: AccessMode
  readonly workspace: string
  readonly status: AssignmentStatus
  readonly dependencyReports: Readonly<Record<string, string>>
  readonly startedAt: string
  readonly endedAt: string | null
  readonly ref: string
}

export interface ReadPage {
  readonly ref: string
  readonly items: readonly unknown[]
  readonly nextOffset: number | null
}

export function isPoolKey(value: unknown): value is PoolKey {
  return value === 'agy-app' || value === 'agy-cli' || value === 'codex-cli'
}

export function parsePoolKey(value: unknown, field = 'poolKey'): PoolKey {
  if (!isPoolKey(value)) throw new Error(`${field} 无效：必须为 ${POOL_KEYS.join(' | ')}`)
  return value
}

export function parseAccessMode(value: unknown): AccessMode {
  if (value === 'read' || value === 'live_read') return 'live_read'
  if (value === 'exclusive_exec' || value === 'write') return value
  throw new Error('工单访问模式无效：仅支持 live_read | exclusive_exec | write')
}

export function parseAgentRole(value: unknown): AgentRole {
  if (value === 'analysis') return 'reviewer'
  if (value === 'router' || value === 'worker' || value === 'reviewer' || value === 'watchdog') return value
  throw new Error('工单角色无效：仅支持 router | worker | reviewer | watchdog')
}

export function parseGitDeliveryMode(value: unknown): GitDeliveryMode {
  if (value === undefined) return 'push_pr'
  if (value === 'local_only' || value === 'push_pr' || value === 'auto_merge_authorized') return value
  throw new Error('Git 交付策略无效')
}
