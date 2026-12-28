/** @author Pjh */
import type { ChannelRef } from '../vendor/deepseek/core/index.ts'
import type { ReplyStatus } from '../vendor/deepseek/core/ports.ts'
import { DEFAULT_FEATURE_FLAGS, type FeatureFlags } from './features.ts'

export const POOL_KEYS = ['agy-app', 'agy-cli', 'codex-cli'] as const
export type PoolKey = (typeof POOL_KEYS)[number]

export const SURFACE_KEYS = ['agy-app', 'agy-cli', 'codex-cli'] as const
export type SurfaceKey = (typeof SURFACE_KEYS)[number]

export const EXECUTION_POOL_KEYS = ['agy-cli', 'codex-cli'] as const
export type ExecutionPoolKey = (typeof EXECUTION_POOL_KEYS)[number]

export const DEFAULT_SURFACE_TO_EXECUTION_POOL: Readonly<Record<SurfaceKey, ExecutionPoolKey>> = {
  'agy-app': 'agy-cli',
  'agy-cli': 'agy-cli',
  'codex-cli': 'codex-cli',
}

export function isSurfaceKey(value: unknown): value is SurfaceKey {
  return value === 'agy-app' || value === 'agy-cli' || value === 'codex-cli'
}

export function parseSurfaceKey(value: unknown, field = 'surface'): SurfaceKey {
  if (!isSurfaceKey(value)) throw new Error(`${field} 无效：必须为 ${SURFACE_KEYS.join(' | ')}`)
  return value
}

export function isExecutionPoolKey(value: unknown): value is ExecutionPoolKey {
  return value === 'agy-cli' || value === 'codex-cli'
}

export function parseExecutionPoolKey(value: unknown, field = 'targetPool'): ExecutionPoolKey {
  if (value === 'agy-app') {
    throw new Error('AGY App 已退出后台执行池，禁止指定 agy-app；仅支持 agy-cli | codex-cli')
  }
  if (!isExecutionPoolKey(value)) {
    throw new Error(`${field} 无效：必须为 ${EXECUTION_POOL_KEYS.join(' | ')}`)
  }
  return value
}

export function resolveDefaultExecutionPool(surface: SurfaceKey): ExecutionPoolKey {
  return DEFAULT_SURFACE_TO_EXECUTION_POOL[surface]
}

export function resolveEffectiveExecutionPool(poolKey: PoolKey): ExecutionPoolKey {
  return poolKey === 'agy-app' ? 'agy-cli' : poolKey
}

export function executionPoolSupportsNoWorkspace(pool: ExecutionPoolKey): boolean {
  return pool === 'agy-cli'
}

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

export type ModelEvidenceSource =
  | 'acp_set_model_result'
  | 'acp_config_options'
  | 'acp_session_update'
  | 'agy_transcript'
  | 'agy_acp_server_log'
  | 'codex_thread_start'
  | 'codex_turn_start'
  | 'codex_rollout'

export type OrchestratorConfigSource = 'agy-app' | 'agy-cli' | 'explicit'

export interface RoleOrchestratorConfig {
  readonly source: OrchestratorConfigSource
  readonly planner?: string | null
  readonly executor?: string | null
}

export interface ResolvedOrchestratorSnapshot {
  readonly source: OrchestratorConfigSource
  readonly configFile?: string | null
  readonly planner: string | null
  readonly executor: string | null
  readonly plannerSource: 'explicit' | 'agy-app-setting' | 'agy-app-unspecified' | 'agy-cli-setting' | 'unset'
  readonly executorSource: 'explicit' | 'agy-app-setting' | 'agy-app-unspecified' | 'agy-cli-setting' | 'unset'
  readonly failed?: boolean
  readonly unmappedPlannerEnum?: string | null
  readonly unmappedExecutorEnum?: string | null
  readonly warning?: string | null
}

export interface OrchestratorRoleProof {
  readonly requested: string | null
  readonly hostRecorded?: string | null
  readonly actual: string | null
  readonly effort?: ReasoningEffort | null
  readonly status: 'confirmed' | 'outer_only' | 'alias_only' | 'not_invoked' | 'unconfirmed' | 'mismatch'
}

export interface OrchestratorModelProof {
  readonly source?: OrchestratorConfigSource | null
  readonly planner: OrchestratorRoleProof
  readonly executor: OrchestratorRoleProof
}

export type ModelProofStatus = 'confirmed' | 'unconfirmed' | 'mismatch' | 'not_required'
export type OutboxStatus = ReplyStatus | 'expired'

export interface ModelEvidenceFields {
  readonly resolvedModelId?: string | null
  readonly hostModelName?: string | null
  readonly modelUnconfirmed?: boolean
  readonly modelProof?: ModelProofStatus
  readonly modelEvidenceSource?: ModelEvidenceSource | null
  readonly modelEvidenceAt?: string | null
  readonly acpVersion?: string | null
  readonly modelEvidenceLogPath?: string | null
  readonly runtimeModelConfirmed?: boolean
  readonly runtimeConfirmedModel?: string | null
  readonly reasoningEvidenceSource?: ModelEvidenceSource | null
  readonly orchestratorConfig?: ResolvedOrchestratorSnapshot | null
  readonly orchestratorProof?: OrchestratorModelProof | null
}

export interface RoleModel {
  readonly provider?: string
  readonly model: string | null
  readonly reasoningEffort?: ReasoningEffort
  readonly fallbacks?: readonly RoleModel[]
  readonly orchestrator?: RoleOrchestratorConfig
  readonly resolvedOrchestrator?: ResolvedOrchestratorSnapshot
}

export interface RateLimitContext {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly poolKey: PoolKey
  readonly accessMode: AccessMode
  readonly source: RoleModel
}

export interface RateLimitEvidence {
  readonly poolKey: PoolKey
  readonly model: string
  readonly provider?: string
  readonly independentQuota: boolean
  readonly permittedMode: AccessMode
  readonly modelConfirmed: boolean
  readonly remainingTokens: number
  readonly requiredTokens: number
}

export type RateLimitDecision =
  | { readonly kind: 'backoff'; readonly reason: string; readonly evidence: RateLimitEvidence | null }
  | { readonly kind: 'fallback'; readonly reason: string; readonly evidence: RateLimitEvidence; readonly selected: RoleModel }

export type AssignmentRateLimit = RateLimitContext & RateLimitDecision & {
  readonly retryAtMs: number
}

export type RateLimitEvidenceProvider = (context: RateLimitContext) => unknown

export interface TaskModelPolicy {
  readonly simple?: RoleModel
  readonly standard?: RoleModel
  readonly complex?: RoleModel
  readonly analysis?: RoleModel
}

export interface SurfacePoolConfig {
  readonly maxWorkers: number
  readonly adapter: Exclude<AdapterKind, 'memory'>
  readonly account?: string
  readonly roles: {
    readonly router: RoleModel
    readonly worker: RoleModel
    readonly reviewer?: RoleModel
    readonly watchdog: RoleModel
  }
  readonly taskModels?: TaskModelPolicy
}

export interface SourceTargetConfig {
  readonly kind: 'github' | 'gitea'
  readonly repo: string
  readonly workspace?: string
  readonly allowedAuthors?: readonly string[]
  readonly precheck?: boolean
  readonly baseUrl?: string
  readonly enabled?: boolean
}

export const LOCAL_SOURCE_KINDS = ['issue', 'ci', 'chat', 'email', 'calendar'] as const

export interface LocalSourceConfig {
  readonly kind: typeof LOCAL_SOURCE_KINDS[number]
  readonly instance: string
  readonly account: string
  readonly workspace: string
  readonly allowedAuthors: readonly string[]
  readonly precheck?: boolean
}

export interface SourcePollerConfig {
  readonly local?: readonly LocalSourceConfig[]
  readonly enabled: boolean
  readonly intervalMs?: number
  readonly targets: readonly SourceTargetConfig[]
}

export interface HostRoutingSettings {
  readonly schemaVersion: number
  readonly listenPort?: number
  readonly defaultSurface: PoolKey
  readonly routerHost?: ExecutionPoolKey
  readonly routing: 'same-surface'
  readonly guardrails: {
    readonly maxExclusiveExec: number
    readonly defaultBudgetTokens?: number
    readonly defaultMaxDurationMs?: number
    readonly defaultMaxSteps?: number
  }
  readonly archiveRetentionDays?: number
  readonly outboxRetentionDays?: number
  readonly routerSessionArchiveDays?: number
  readonly gitea?: {
    readonly baseUrl?: string
  }
  readonly diagnoseStalls?: boolean
  readonly verification?: Readonly<Record<string, readonly (readonly string[])[]>>
  readonly sources?: SourcePollerConfig
  readonly features?: FeatureFlags
  readonly pools: Record<PoolKey, SurfacePoolConfig>
}
const DEFAULT_ROLE_MODEL: RoleModel = { model: null }
export const DEFAULT_AGY_ROUTER_MODEL: RoleModel = { model: 'gemini-helium-low' }
export const DEFAULT_CODEX_ROUTER_MODEL: RoleModel = { model: 'gpt-6.2-sol', reasoningEffort: 'low' }
export const DEFAULT_HOST_ROUTING_SETTINGS: HostRoutingSettings = {
  schemaVersion: 2,
  defaultSurface: 'codex-cli',
  routerHost: 'agy-cli',
  routing: 'same-surface',
  guardrails: { maxExclusiveExec: 4 },
  archiveRetentionDays: 14,
  outboxRetentionDays: 7,
  routerSessionArchiveDays: 7,
  features: DEFAULT_FEATURE_FLAGS,
  pools: {
    'agy-app': {
      maxWorkers: 8,
      adapter: 'agy-cli',
      roles: { router: DEFAULT_AGY_ROUTER_MODEL, worker: DEFAULT_ROLE_MODEL, watchdog: DEFAULT_ROLE_MODEL },
    },
    'agy-cli': {
      maxWorkers: 8,
      adapter: 'agy-cli',
      roles: { router: DEFAULT_AGY_ROUTER_MODEL, worker: DEFAULT_ROLE_MODEL, watchdog: DEFAULT_ROLE_MODEL },
    },
    'codex-cli': {
      maxWorkers: 8,
      adapter: 'codex-app-server',
      roles: { router: DEFAULT_CODEX_ROUTER_MODEL, worker: DEFAULT_ROLE_MODEL, watchdog: DEFAULT_ROLE_MODEL },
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
  readonly threads?: readonly string[]
  readonly priority?: number
  readonly budgetTokens?: number
  readonly maxDurationMs?: number
  readonly maxSteps?: number
  readonly complexity?: 'simple' | 'standard' | 'complex'
  readonly model?: string | null
  readonly provider?: string
  readonly reasoningEffort?: ReasoningEffort
  readonly modelLocked?: boolean
  readonly account?: string
  readonly allowSubagents?: boolean
}

export interface LaunchContext {
  readonly requirementsVersion?: number
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly launchAttemptId: string
  readonly role: AgentRole
  readonly accessMode: AccessMode
  readonly gitDeliveryMode?: GitDeliveryMode
  readonly repoCommonDir: string
  readonly workspaceDir: string
  readonly instructions: string
  readonly workerMcpUrl: string
  readonly workerTokenPath: string
  readonly allowSubagents?: boolean
}

export interface WorkerHandle extends ModelEvidenceFields {
  readonly adapter: AdapterKind
  readonly assignmentId: string
  readonly generation: number
  readonly hostSessionId: string
  readonly hostTurnId?: string | null
  readonly pgid?: number | null
  readonly requirementsVersion?: number
  readonly requestedModel?: string | null
  readonly confirmedModel?: string | null
  readonly modelConfirmed?: boolean
  readonly modelMismatch?: boolean
  readonly requestedReasoningEffort?: ReasoningEffort | null
  readonly confirmedReasoningEffort?: ReasoningEffort | null
  readonly reasoningConfirmed?: boolean
  readonly reasoningMismatch?: boolean
  readonly modelWarning?: string | null
  readonly account?: string | null
  readonly startedAt?: string | null
}

export interface WorkerInput {
  readonly id: string
  readonly attemptId: string
  readonly kind: 'follow' | 'event' | 'note' | 'attention_reply'
  readonly text: string
  readonly ref: string
  readonly requirementsVersion?: number
  readonly interrupt?: boolean
  readonly assignmentId?: string
  readonly generation?: number
  readonly sentAt?: string
  readonly hostTurnId?: string | null
}

export {
  evaluateHostInputHistory,
  extractWorkerInputTags,
  formatWorkerInputEnvelope,
  inspectWorkerInputIdentity,
  inspectWorkerInputIdentityDetail,
  matchesWorkerInputIdentity,
  type HostHistoryEvidence,
  type InputHistoryVerdict,
  type WorkerInputIdentityDetail,
  type WorkerInputIdentityMatch,
  type WorkerInputIdentityOptions,
} from './input-evidence.ts'

export interface DeliveryAck {
  readonly attemptId: string
  readonly accepted: boolean
  readonly hostTurnId?: string
  readonly unavailable?: boolean
  readonly reason?: string
}

export interface QuiescenceState {
  readonly unknown?: boolean
  readonly conflict?: boolean
  readonly quiescent: boolean
  readonly reason?: string
  readonly remainingPids?: readonly number[]
}

export interface QuiescenceProbeOptions {
  readonly allowOfflineHistory?: boolean
  readonly forVerification?: boolean
}

export type ReconcileProbeState =
  | 'quiescent'
  | 'active'
  | 'conflict'
  | 'unknown'
  | 'adapter_missing'
  | 'no_handle'

export type ReconcileAuditMode =
  | 'quiescent_verified'
  | 'manual_no_handle'
  | 'manual_unknown_handle'

export interface ReconcileAuditRecord {
  readonly id: string
  readonly opId: string
  readonly ticketId: string
  readonly action: 'retry' | 'cancel'
  readonly mode: ReconcileAuditMode
  readonly assignmentId: string | null
  readonly generation: number
  readonly adapter: AdapterKind | null
  readonly hostSessionId: string | null
  readonly hostTurnId: string | null
  readonly leaseMode: AccessMode | null
  readonly leaseDirty: boolean
  readonly ackDirtyLease: boolean
  readonly adminAuthorized: boolean
  readonly handleFinalStatus: 'stopped' | 'interrupted' | null
  readonly probeState: ReconcileProbeState
  readonly probeReason: string
  readonly confirmNoActiveExecution: boolean
  readonly actorSurface: PoolKey | null
  readonly actorSessionId: string | null
  readonly note: string | null
  readonly at: string
}

export interface ExecutorCapabilities {
  readonly canSteerInFlight: boolean
  readonly canDeliverWhenIdle: boolean
  readonly canStopHard: boolean
  readonly canResume: boolean
  readonly canCollectMissedResult: boolean
  readonly supportsAttentionBridge: boolean
  readonly isolation: 'seatbelt' | 'process_group' | 'app_policy' | 'none'
  readonly canEnforceReadOnly?: boolean
}

export interface MissedResultCandidate {
  readonly assignmentId: string
  readonly generation: number
  readonly requirementsVersion: number
  readonly threadId: string
  readonly turnId?: string | null
  readonly summary: string
  readonly accepted: boolean
  readonly evidence?: readonly unknown[]
}

export type TakeoverScope = 'ticket' | 'project' | 'pool'
export type TakeoverItemOutcome = 'taken_over' | 'blocked' | 'skipped'
export type TakeoverMigrationState =
  | 'kept_execution'
  | 'stopped_queued'
  | 'waiting_approval'
  | 'needs_reconcile'
  | 'preserved_state'
  | 'skipped'

export interface TakeoverItemResult {
  readonly ticketId: string
  readonly outcome: TakeoverItemOutcome
  readonly migrationState?: TakeoverMigrationState
  readonly reason: string
  readonly originSurface: SurfaceKey
  readonly fromSurface: PoolKey
  readonly toSurface: PoolKey
  readonly fromPool: ExecutionPoolKey
  readonly toPool: ExecutionPoolKey
  readonly foregroundRevision: number
  readonly movedOutboxCount: number
  readonly movedOutboxIds?: readonly string[]
  readonly keptExecution?: boolean
  readonly attentionId?: string | null
}

export interface TakeoverBatchResult {
  readonly opId: string
  readonly targetSurface: SurfaceKey
  readonly targetPool: ExecutionPoolKey
  readonly targetSessionId: string
  readonly items: readonly TakeoverItemResult[]
  readonly summary: {
    readonly takenOver: number
    readonly blocked: number
    readonly skipped: number
  }
}

export type StopState = 'none' | 'stop_requested' | 'stopped' | 'unknown'
export type CodexErrorCategory = 'rate_limit' | 'context_exhausted' | 'steer_unavailable' | 'sandbox_denied' | 'network_error' | 'unknown'
export type InputDeliveryState = 'queued' | 'host_accepted' | 'in_history' | 'unknown'

export interface RetainedServiceRecord {
  readonly id: string
  readonly label: string
  readonly command?: string | null
  readonly pid?: number | null
  readonly url?: string | null
  readonly recordedAt: string
}

export interface InputDeliveryView {
  readonly inputId: string
  readonly attemptId: string
  readonly kind: string
  readonly textPreview: string
  readonly state: InputDeliveryState
  readonly attempts: number
  readonly hostTurnId?: string | null
  readonly updatedAt: string
}

export interface WorkerAsyncEvent {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly kind: 'rate_limit' | 'error' | 'exit' | 'timeout' | 'idle'
  readonly message: string
  readonly retryAfterMs?: number | null
  readonly model?: string | null
  readonly account?: string | null
  readonly stopReason?: string | null
  readonly errorCategory?: CodexErrorCategory
}

export interface NativeAttentionBridgeRequest {
  readonly method?: string; readonly requestId?: string | number; readonly ticketId: string
  readonly assignmentId: string; readonly generation: number; readonly threadId?: string
  readonly turnId?: string; readonly itemId?: string; readonly rawParams?: Record<string, unknown>
  readonly kind: AttentionKind; readonly prompt: string; readonly options?: readonly string[]; readonly signal?: AbortSignal
}

export interface NativeAttentionBridgeDecision {
  readonly allow: boolean; readonly scope?: 'once' | 'session' | 'turn'
  readonly reply?: string; readonly answers?: Readonly<Record<string, readonly string[]>>
}

export interface HostWorkerAdapter {
  readonly adapter: AdapterKind
  readonly capabilities?: ExecutorCapabilities
  startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle>
  deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck>
  requestStop(handle: WorkerHandle, reason: string): Promise<void>
  probeQuiescenceOnce?(handle: WorkerHandle, options?: QuiescenceProbeOptions): Promise<QuiescenceState>
  tryRecoverPrematureIdle?(handle: WorkerHandle): { readonly recovered: boolean; readonly reason: string }
  confirmQuiescence(handle: WorkerHandle, options?: QuiescenceProbeOptions): Promise<QuiescenceState>
  checkInputInHistory?(handle: WorkerHandle, input: WorkerInput): Promise<'found' | 'missing' | 'unknown'> | 'found' | 'missing' | 'unknown'
  collectMissedResult?(handle: WorkerHandle, context: { readonly ticketId: string; readonly accessMode: AccessMode; readonly gitDeliveryMode: GitDeliveryMode; readonly workspaceDir: string }): Promise<MissedResultCandidate | null> | MissedResultCandidate | null
  resumeSession?(handle: WorkerHandle): Promise<{ readonly resumed: boolean; readonly reason?: string }>
  verifyRuntimeModelEvidence?(handle: WorkerHandle): {
    readonly ok: boolean; readonly mismatch: boolean; readonly unconfirmed: boolean
    readonly confirmedModel: string | null; readonly confirmedReasoningEffort?: ReasoningEffort | null
    readonly reasoningConfirmed?: boolean; readonly reasoningMismatch?: boolean
    readonly evidenceSource: ModelEvidenceSource | null; readonly evidenceAt: string | null
    readonly runtimeVerified?: boolean; readonly orchestratorProof?: OrchestratorModelProof | null; readonly reason?: string
  }
  hasExplicitAttentionBridge?(): boolean
  setNativeAttentionBridge?(bridge: (request: NativeAttentionBridgeRequest) => Promise<NativeAttentionBridgeDecision>): void
  hasExplicitTokenUsageCallback?(): boolean
  setTokenUsageCallback?(cb: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void): void
  setAsyncEventCallback?(cb: (event: WorkerAsyncEvent) => void): void
  close?(): Promise<void> | void
}

export type DeliveryStage = 'working' | 'verified' | 'pending_delivery' | 'committed_unmerged' | 'delivery_unconfirmed' | 'delivered' | 'needs_reconcile' | 'aborted'

export function parseOptionalReasoningEffort(value: unknown, field = 'reasoningEffort'): ReasoningEffort | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (trimmed === 'low' || trimmed === 'medium' || trimmed === 'high' || trimmed === 'xhigh' || trimmed === 'max') {
      return trimmed
    }
  }
  throw new Error(`${field} 无效: ${String(value)}`)
}

export interface VerificationFinding {
  readonly passed: boolean
  readonly source: 'report' | 'missed_recovery' | 'resume_verification'
  readonly satisfied: readonly string[]
  readonly missing: readonly string[]
  readonly at: string
}
export interface TicketStateProjection {
  readonly status: TicketStatus; readonly verification?: VerificationFinding | null; readonly deliveryStage: DeliveryStage
}

export interface ChildBlockerView {
  readonly id: string
  readonly title: string
  readonly status: TicketStatus
  readonly reason: string
}

export interface LandingGateContext {
  readonly requirementsVersion?: number
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly accessMode: AccessMode
  readonly gitDeliveryMode: GitDeliveryMode
  readonly repoCommonDir: string
  readonly workspaceDir: string
  readonly summary: string
  readonly evidence: readonly unknown[]
  readonly skipRemoteDelivery?: boolean
  readonly requireCleanWorktree?: boolean
  readonly baseCommit?: string
  readonly expectedVerifyCommands?: readonly (readonly string[])[]
}

export interface LandingGateResult {
  readonly verifiedCommit?: string
  readonly passed: boolean
  readonly summary?: string
  readonly evidence?: readonly unknown[]
  readonly needsReconcile?: boolean
  readonly satisfied?: readonly string[]
  readonly missing?: readonly string[]
  readonly testsConfigured?: boolean
  readonly expectedVerifyCommands?: readonly (readonly string[])[]
  readonly verifyCommands?: readonly {
    readonly command: readonly string[]
    readonly cwd: string
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly truncated: boolean
  }[]
  readonly workspaceInspection?: Record<string, unknown>
}

export type LandingGateCheck = (ctx: LandingGateContext) => Promise<LandingGateResult> | LandingGateResult

export type TokenUsageSource = 'codex-app-server' | 'codex-rollout' | 'agy-cli' | 'agy-app' | 'worker-report' | 'aggregated'
export type AutoRouteDecisionMode = 'auto-route' | 'passthrough'
export type AutoRouteMode = 'inherit' | AutoRouteDecisionMode

export interface AutoRoutePolicy {
  readonly version: number
  readonly defaultMode: AutoRouteDecisionMode
  readonly surfaces: Readonly<Record<PoolKey, AutoRouteMode>>
  readonly updatedAt: string
}

export const DEFAULT_AUTO_ROUTE_POLICY: AutoRoutePolicy = {
  version: 1,
  defaultMode: 'passthrough',
  surfaces: {
    'agy-app': 'inherit',
    'agy-cli': 'inherit',
    'codex-cli': 'inherit',
  },
  updatedAt: '1970-01-01T00:00:00.000Z',
}

export interface RouterSessionView {
  readonly surface: PoolKey
  readonly clientSessionId: string
  readonly workspace: string
  readonly status: 'active' | 'idle'
  readonly title: string | null
  readonly selfTokenUsage: TokenUsageSummary | null
  readonly spawnedWorkerTokenUsage: TokenUsageSummary | null
  readonly attributedTokenUsage: TokenUsageSummary | null
  readonly isPartial: boolean
  readonly ticketIds: readonly string[]
  readonly activeTicketCount: number
  readonly updatedAt: string
}

export interface TokenUsageBreakdown {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly cacheWriteInputTokens: number
  readonly outputTokens: number
  readonly reasoningOutputTokens: number
}

export interface TokenUsageSummary {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly cacheWriteInputTokens: number
  readonly outputTokens: number
  readonly reasoningOutputTokens: number
  readonly modelContextWindow?: number | null
  readonly costUsd?: number | null
  readonly workerTokenUsage?: TokenUsageBreakdown | null
  readonly subagentTokenUsage?: TokenUsageBreakdown | null
  readonly subagentSessionIds?: readonly string[]
  readonly source: TokenUsageSource
  readonly updatedAt: string
}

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
  readonly status: OutboxStatus
  readonly createdAt: string
  readonly updatedAt: string
}

export interface TicketSummaryView extends ModelEvidenceFields, TicketStateProjection {
  readonly id: string
  readonly coreId: string
  readonly surface: PoolKey
  readonly originSurface?: SurfaceKey
  readonly poolKey: PoolKey
  readonly clientSessionId: string
  readonly foregroundRevision?: number
  readonly repoCommonDir: string
  readonly workspace: string
  readonly isolateWorktree: boolean
  readonly title: string
  readonly mode: AccessMode
  readonly role: AgentRole
  readonly gitDeliveryMode: GitDeliveryMode
  readonly holdsSlot: boolean
  readonly requirementsVersion: number
  readonly executionRequirementsVersion: number | null
  readonly assignmentId: string | null
  readonly generation: number
  readonly threadId: string | null
  readonly turnId: string | null
  readonly summary: string | null
  readonly waitReason: string | null
  readonly rateLimit?: AssignmentRateLimit
  readonly queueReason?: string | null
  readonly specifiedModel?: string | null
  readonly specifiedReasoningEffort?: ReasoningEffort | null
  readonly modelLocked?: boolean
  readonly requestedModel?: string | null
  readonly selectedModel?: string | null
  readonly confirmedModel?: string | null
  readonly modelConfirmed?: boolean
  readonly modelMismatch?: boolean
  readonly requestedReasoningEffort?: ReasoningEffort | null
  readonly confirmedReasoningEffort?: ReasoningEffort | null
  readonly reasoningConfirmed?: boolean
  readonly reasoningMismatch?: boolean
  readonly modelWarning?: string | null
  readonly degraded?: boolean
  readonly degradeReason?: string | null
  readonly retryAt?: string | null
  readonly retryAtKnown?: boolean
  readonly account?: string | null
  readonly priority?: number
  readonly parentTicketId?: string | null
  readonly childTicketIds?: readonly string[]
  readonly childBlockers?: readonly ChildBlockerView[]
  readonly dependencies: readonly string[]
  readonly checkpointAt: string | null
  readonly stopTarget: 'paused' | 'cancelled' | 'queued' | null
  readonly stopState?: StopState
  readonly retainedServices?: readonly RetainedServiceRecord[]
  readonly inputDeliveries?: readonly InputDeliveryView[]
  readonly explicitPool?: ExecutionPoolKey | null
  readonly migrationFrozen?: boolean
  readonly tokenUsage: TokenUsageSummary | null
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

export interface TicketView extends TicketSummaryView {
  readonly instructions: string
}

export interface AssignmentView extends ModelEvidenceFields {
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
  readonly rateLimit?: AssignmentRateLimit
  readonly specifiedModel?: string | null
  readonly specifiedReasoningEffort?: ReasoningEffort | null
  readonly modelLocked?: boolean
  readonly requestedModel?: string | null
  readonly selectedModel?: string | null
  readonly confirmedModel?: string | null
  readonly modelConfirmed?: boolean
  readonly modelMismatch?: boolean
  readonly requestedReasoningEffort?: ReasoningEffort | null
  readonly confirmedReasoningEffort?: ReasoningEffort | null
  readonly reasoningConfirmed?: boolean
  readonly reasoningMismatch?: boolean
  readonly modelWarning?: string | null
  readonly degraded?: boolean
  readonly degradeReason?: string | null
  readonly retryAt?: string | null
  readonly retryAtKnown?: boolean
  readonly account?: string | null
  readonly dependencyReports: Readonly<Record<string, string>>
  readonly tokenUsage: TokenUsageSummary | null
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
  if (value === undefined) return 'local_only'
  if (value === 'local_only' || value === 'push_pr' || value === 'auto_merge_authorized') return value
  throw new Error('Git 交付策略无效')
}

export function parseAutoRouteDecisionMode(value: unknown): AutoRouteDecisionMode {
  if (value === 'auto-route' || value === 'passthrough') return value
  throw new Error('Auto-Route 默认模式无效：仅支持 auto-route | passthrough')
}

export function parseAutoRouteMode(value: unknown): AutoRouteMode {
  if (value === 'inherit' || value === 'auto-route' || value === 'passthrough') return value
  throw new Error('Auto-Route 接入端模式无效：仅支持 inherit | auto-route | passthrough')
}

export function parseAutoRoutePolicy(raw: unknown): AutoRoutePolicy {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return DEFAULT_AUTO_ROUTE_POLICY
  }
  const obj = raw as Record<string, unknown>
  const version = typeof obj.version === 'number' && Number.isSafeInteger(obj.version) && obj.version >= 1
    ? obj.version
    : DEFAULT_AUTO_ROUTE_POLICY.version
  const defaultMode: AutoRouteDecisionMode = obj.defaultMode === 'auto-route' || obj.defaultMode === 'passthrough'
    ? obj.defaultMode
    : DEFAULT_AUTO_ROUTE_POLICY.defaultMode
  const rawSurfaces = typeof obj.surfaces === 'object' && obj.surfaces !== null && !Array.isArray(obj.surfaces)
    ? (obj.surfaces as Record<string, unknown>)
    : {}
  const pickMode = (key: PoolKey): AutoRouteMode => {
    const val = rawSurfaces[key]
    return val === 'inherit' || val === 'auto-route' || val === 'passthrough' ? val : 'inherit'
  }
  const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt.trim()
    ? obj.updatedAt.trim()
    : DEFAULT_AUTO_ROUTE_POLICY.updatedAt
  return {
    version,
    defaultMode,
    surfaces: {
      'agy-app': pickMode('agy-app'),
      'agy-cli': pickMode('agy-cli'),
      'codex-cli': pickMode('codex-cli'),
    },
    updatedAt,
  }
}

export function resolveSurfaceAutoRoute(
  policy: AutoRoutePolicy,
  surface: PoolKey,
): { readonly effective: AutoRouteDecisionMode; readonly mode: AutoRouteMode } {
  const mode = policy.surfaces[surface] ?? 'inherit'
  return {
    mode,
    effective: mode === 'inherit' ? policy.defaultMode : mode,
  }
}

function readTokenCounter(obj: Record<string, unknown>, ...keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.trunc(value)
    }
  }
  return undefined
}

function readNonNegativeFloat(obj: Record<string, unknown>, ...keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return value
    }
  }
  return undefined
}

export function parseTokenUsage(
  raw: unknown,
  source: TokenUsageSource,
  updatedAt = new Date().toISOString(),
): TokenUsageSummary | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const root = raw as Record<string, unknown>
  const obj = typeof root.total === 'object' && root.total !== null && !Array.isArray(root.total)
    ? (root.total as Record<string, unknown>)
    : root

  const totalRaw = readTokenCounter(obj, 'totalTokens', 'total_tokens', 'total')
  const inputRaw = readTokenCounter(obj, 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens')
  const cachedRaw = readTokenCounter(
    obj,
    'cachedInputTokens',
    'cached_input_tokens',
    'cacheReadInputTokens',
    'cache_read_input_tokens',
    'cacheReadTokens',
    'cache_read_tokens',
    'cachedReadTokens',
    'cached_read_tokens',
  )
  const cacheWriteRaw = readTokenCounter(
    obj,
    'cacheWriteInputTokens',
    'cache_write_input_tokens',
    'cacheCreationInputTokens',
    'cache_creation_input_tokens',
    'cacheWriteTokens',
    'cache_write_tokens',
    'cachedWriteTokens',
    'cached_write_tokens',
  )
  const outputRaw = readTokenCounter(obj, 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens')
  const reasoningRaw = readTokenCounter(
    obj,
    'reasoningOutputTokens',
    'reasoning_output_tokens',
    'reasoningTokens',
    'reasoning_tokens',
    'thinkingTokens',
    'thinking_tokens',
    'thoughtTokens',
    'thought_tokens',
  )

  if (
    totalRaw === undefined
    && inputRaw === undefined
    && cachedRaw === undefined
    && cacheWriteRaw === undefined
    && outputRaw === undefined
    && reasoningRaw === undefined
  ) {
    return null
  }

  const rawInput = inputRaw ?? 0
  const cachedInputTokens = cachedRaw ?? 0
  const cacheWriteInputTokens = cacheWriteRaw ?? 0
  const outputTokens = outputRaw ?? 0
  const reasoningOutputTokens = reasoningRaw ?? 0
  const isNonOverlappingAgy = source !== 'codex-app-server'
    && source !== 'codex-rollout'
    && cachedInputTokens + cacheWriteInputTokens > 0
    && (
      (totalRaw === undefined && (source === 'agy-cli' || source === 'agy-app'))
      || (totalRaw !== undefined && (
        rawInput + cachedInputTokens + cacheWriteInputTokens + outputTokens === totalRaw
        || rawInput + cachedInputTokens + cacheWriteInputTokens + outputTokens + reasoningOutputTokens === totalRaw
      ))
    )
  const inputTokens = isNonOverlappingAgy
    ? rawInput + cachedInputTokens + cacheWriteInputTokens
    : rawInput
  const totalTokens = totalRaw ?? (inputTokens + outputTokens)
  const contextWindow = readTokenCounter(root, 'modelContextWindow', 'model_context_window', 'contextWindow', 'context_window')
    ?? readTokenCounter(obj, 'modelContextWindow', 'model_context_window')
  const costUsd = readNonNegativeFloat(root, 'costUsd', 'cost_usd', 'totalCostUsd', 'total_cost_usd')
    ?? readNonNegativeFloat(obj, 'costUsd', 'cost_usd')

  const sourceTag = typeof root.source === 'string' && (
    root.source === 'codex-app-server'
    || root.source === 'codex-rollout'
    || root.source === 'agy-cli'
    || root.source === 'agy-app'
    || root.source === 'worker-report'
    || root.source === 'aggregated'
  ) ? root.source : source
  return {
    totalTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    ...(contextWindow !== undefined ? { modelContextWindow: contextWindow } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    source: sourceTag,
    updatedAt: typeof root.updatedAt === 'string' && root.updatedAt ? root.updatedAt : updatedAt,
  }
}

export function subtractTokenUsage(
  cumulative: TokenUsageSummary | null | undefined,
  baseline: TokenUsageSummary | null | undefined,
): TokenUsageSummary | null {
  if (!cumulative) return null
  if (!baseline) return cumulative
  const inputTokens = Math.max(0, cumulative.inputTokens - baseline.inputTokens)
  const cachedInputTokens = Math.max(0, cumulative.cachedInputTokens - baseline.cachedInputTokens)
  const cacheWriteInputTokens = Math.max(0, cumulative.cacheWriteInputTokens - baseline.cacheWriteInputTokens)
  const outputTokens = Math.max(0, cumulative.outputTokens - baseline.outputTokens)
  const reasoningOutputTokens = Math.max(0, cumulative.reasoningOutputTokens - baseline.reasoningOutputTokens)
  const totalTokens = Math.max(0, cumulative.totalTokens - baseline.totalTokens)
  const costUsd = typeof cumulative.costUsd === 'number' && typeof baseline.costUsd === 'number'
    ? Math.max(0, Number((cumulative.costUsd - baseline.costUsd).toFixed(6)))
    : cumulative.costUsd
  return {
    totalTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    ...(cumulative.modelContextWindow !== undefined ? { modelContextWindow: cumulative.modelContextWindow } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    source: cumulative.source,
    updatedAt: cumulative.updatedAt,
  }
}

export function isSameTokenUsage(
  a: TokenUsageSummary | null | undefined,
  b: TokenUsageSummary | null | undefined,
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.totalTokens === b.totalTokens
    && a.inputTokens === b.inputTokens
    && a.cachedInputTokens === b.cachedInputTokens
    && a.cacheWriteInputTokens === b.cacheWriteInputTokens
    && a.outputTokens === b.outputTokens
    && a.reasoningOutputTokens === b.reasoningOutputTokens
    && (a.workerTokenUsage?.totalTokens ?? 0) === (b.workerTokenUsage?.totalTokens ?? 0)
    && (a.subagentTokenUsage?.totalTokens ?? 0) === (b.subagentTokenUsage?.totalTokens ?? 0)
    && (a.costUsd ?? null) === (b.costUsd ?? null)
  )
}

export function aggregateTokenUsage(
  items: readonly (TokenUsageSummary | null | undefined)[],
): TokenUsageSummary | null {
  const valid = items.filter((item): item is TokenUsageSummary => item !== null && item !== undefined)
  if (valid.length === 0) return null
  if (valid.length === 1) return valid[0]!

  let totalTokens = 0
  let inputTokens = 0
  let cachedInputTokens = 0
  let cacheWriteInputTokens = 0
  let outputTokens = 0
  let reasoningOutputTokens = 0
  let updatedAt = valid[0]!.updatedAt
  let modelContextWindow: number | null | undefined = undefined
  let costSum = 0
  let allHaveCost = true
  let hasSubagent = false
  let wTotal = 0
  let wInput = 0
  let wCached = 0
  let wCacheWrite = 0
  let wOutput = 0
  let wReasoning = 0
  let sTotal = 0
  let sInput = 0
  let sCached = 0
  let sCacheWrite = 0
  let sOutput = 0
  let sReasoning = 0
  const subagentIdSet = new Set<string>()

  for (const item of valid) {
    totalTokens += item.totalTokens
    inputTokens += item.inputTokens
    cachedInputTokens += item.cachedInputTokens
    cacheWriteInputTokens += item.cacheWriteInputTokens
    outputTokens += item.outputTokens
    reasoningOutputTokens += item.reasoningOutputTokens
    if (item.subagentTokenUsage && item.subagentTokenUsage.totalTokens > 0) {
      hasSubagent = true
      const w = item.workerTokenUsage
      wTotal += w?.totalTokens ?? Math.max(0, item.totalTokens - item.subagentTokenUsage.totalTokens)
      wInput += w?.inputTokens ?? Math.max(0, item.inputTokens - item.subagentTokenUsage.inputTokens)
      wCached += w?.cachedInputTokens ?? Math.max(0, item.cachedInputTokens - item.subagentTokenUsage.cachedInputTokens)
      wCacheWrite += w?.cacheWriteInputTokens ?? Math.max(0, item.cacheWriteInputTokens - item.subagentTokenUsage.cacheWriteInputTokens)
      wOutput += w?.outputTokens ?? Math.max(0, item.outputTokens - item.subagentTokenUsage.outputTokens)
      wReasoning += w?.reasoningOutputTokens ?? Math.max(0, item.reasoningOutputTokens - item.subagentTokenUsage.reasoningOutputTokens)
      sTotal += item.subagentTokenUsage.totalTokens
      sInput += item.subagentTokenUsage.inputTokens
      sCached += item.subagentTokenUsage.cachedInputTokens
      sCacheWrite += item.subagentTokenUsage.cacheWriteInputTokens
      sOutput += item.subagentTokenUsage.outputTokens
      sReasoning += item.subagentTokenUsage.reasoningOutputTokens
      for (const sid of item.subagentSessionIds ?? []) {
        if (sid) subagentIdSet.add(sid)
      }
    } else {
      wTotal += item.totalTokens
      wInput += item.inputTokens
      wCached += item.cachedInputTokens
      wCacheWrite += item.cacheWriteInputTokens
      wOutput += item.outputTokens
      wReasoning += item.reasoningOutputTokens
    }
    if (item.updatedAt > updatedAt) updatedAt = item.updatedAt
    if (typeof item.modelContextWindow === 'number' && item.modelContextWindow > 0) {
      modelContextWindow = Math.max(modelContextWindow ?? 0, item.modelContextWindow)
    }
    if (typeof item.costUsd === 'number' && Number.isFinite(item.costUsd) && item.costUsd >= 0) {
      costSum += item.costUsd
    } else {
      allHaveCost = false
    }
  }

  return {
    totalTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
    ...(allHaveCost ? { costUsd: Number(costSum.toFixed(6)) } : {}),
    ...(hasSubagent
      ? {
          workerTokenUsage: {
            totalTokens: wTotal,
            inputTokens: wInput,
            cachedInputTokens: wCached,
            cacheWriteInputTokens: wCacheWrite,
            outputTokens: wOutput,
            reasoningOutputTokens: wReasoning,
          },
          subagentTokenUsage: {
            totalTokens: sTotal,
            inputTokens: sInput,
            cachedInputTokens: sCached,
            cacheWriteInputTokens: sCacheWrite,
            outputTokens: sOutput,
            reasoningOutputTokens: sReasoning,
          },
          subagentSessionIds: [...subagentIdSet],
        }
      : {}),
    source: 'aggregated',
    updatedAt,
  }
}

export interface EffectiveTokenBreakdown {
  readonly uncachedInputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly cacheHitRate: number
}

export function computeEffectiveTokens(usage: TokenUsageSummary | null | undefined): EffectiveTokenBreakdown | null {
  if (!usage) return null
  const uncachedInputTokens = Math.max(0, usage.inputTokens - usage.cachedInputTokens)
  const cacheHitRate = usage.inputTokens > 0
    ? Number(((usage.cachedInputTokens / usage.inputTokens) * 100).toFixed(1))
    : 0
  return {
    uncachedInputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    cacheHitRate,
  }
}

export function nonCachedTokenCount(usage: TokenUsageSummary | null | undefined): number {
  if (!usage) return 0
  if (usage.inputTokens === 0 && usage.outputTokens === 0) return Math.max(0, usage.totalTokens)
  return Math.max(0, usage.inputTokens - usage.cachedInputTokens) + Math.max(0, usage.outputTokens)
}

export type AmbiguousAttentionAction =
  | { readonly action: 'route'; readonly targetTicketId: string; readonly reply?: string }
  | { readonly action: 'defer'; readonly reply?: string }
  | { readonly action: 'dismiss'; readonly reply?: string }

export interface AmbiguousAttentionActionInput {
  readonly allow?: unknown
  readonly defer?: unknown
  readonly targetTicketId?: unknown
  readonly reply?: unknown
}

export function parseAmbiguousAttentionAction(input: AmbiguousAttentionActionInput): AmbiguousAttentionAction {
  if (input.defer !== undefined && typeof input.defer !== 'boolean') {
    throw new Error('defer 必须为布尔值')
  }
  if (input.allow !== undefined && typeof input.allow !== 'boolean') {
    throw new Error('allow 必须为布尔值')
  }
  if (input.targetTicketId !== undefined && typeof input.targetTicketId !== 'string') {
    throw new Error('targetTicketId 必须为工单编号字符串')
  }
  if (input.reply !== undefined && typeof input.reply !== 'string') {
    throw new Error('reply 必须为字符串')
  }

  const rawTarget = typeof input.targetTicketId === 'string' ? input.targetTicketId.trim() : ''
  if (input.targetTicketId !== undefined && !rawTarget) {
    throw new Error('targetTicketId 不能为空')
  }
  if (rawTarget && !/^T-\d+$/i.test(rawTarget)) {
    throw new Error(`无效目标工单编号: ${rawTarget}`)
  }
  const structuredTarget = rawTarget ? rawTarget.toUpperCase() : undefined
  const replyTrim = typeof input.reply === 'string' ? input.reply.trim() : ''
  const deferFlag = input.defer === true
  const allowFlag = typeof input.allow === 'boolean' ? input.allow : undefined

  if (deferFlag && allowFlag !== undefined) {
    throw new Error('defer 与 allow 不能同时指定')
  }
  if (deferFlag && structuredTarget) {
    throw new Error('targetTicketId 与 defer 不能同时指定')
  }
  if (allowFlag === false && structuredTarget) {
    throw new Error('targetTicketId 与 allow=false 不能同时指定')
  }

  const replyDefer = replyTrim === '暂不处理'
  const replyDismiss = replyTrim === '忽略事件'
  const exactRouteMatch = /^(?:转入\s*)?(T-\d+)$/i.exec(replyTrim)
  const replyRouteTarget = exactRouteMatch ? exactRouteMatch[1]!.toUpperCase() : undefined
  const allReplyTicketIds = [...new Set([...replyTrim.matchAll(/\b(T-\d+)\b/gi)].map(m => m[1]!.toUpperCase()))]

  if (deferFlag) {
    if (replyDismiss || allReplyTicketIds.length > 0) {
      throw new Error('暂缓操作不能与忽略事件或目标工单指令混用')
    }
    return { action: 'defer', ...(replyTrim ? { reply: replyTrim } : {}) }
  }

  if (allowFlag === false) {
    if (replyDefer || allReplyTicketIds.length > 0) {
      throw new Error('全局忽略操作不能与暂缓或目标工单指令混用')
    }
    return { action: 'dismiss', ...(replyTrim ? { reply: replyTrim } : {}) }
  }

  if (structuredTarget) {
    if (replyDefer || replyDismiss) {
      throw new Error(`已指定目标工单 ${structuredTarget}，不能同时指定暂缓或忽略事件`)
    }
    if (allReplyTicketIds.some(id => id !== structuredTarget)) {
      throw new Error(`目标工单冲突：结构化目标为 ${structuredTarget}，但回复包含其他工单 ${allReplyTicketIds.join(', ')}`)
    }
    if (/(?:不要|别|并非|取消|拒绝)(?:\s*(?:转入|选择|路由))?\s*T-\d+/i.test(replyTrim)) {
      throw new Error(`回复指令与目标工单 ${structuredTarget} 矛盾`)
    }
    return { action: 'route', targetTicketId: structuredTarget, ...(replyTrim ? { reply: replyTrim } : {}) }
  }

  if (replyDefer) {
    if (allowFlag === true) {
      throw new Error('allow=true 不能用于暂缓多义事件，请改用 defer=true 或省略 allow')
    }
    return { action: 'defer', reply: replyTrim }
  }

  if (replyDismiss) {
    if (allowFlag === true) {
      throw new Error('allow=true 不能用于全局忽略多义事件，请改用 allow=false')
    }
    return { action: 'dismiss', reply: replyTrim }
  }

  if (replyRouteTarget) {
    return { action: 'route', targetTicketId: replyRouteTarget, reply: replyTrim }
  }

  if (allReplyTicketIds.length > 1) {
    throw new Error(`多义事件存在多个冲突目标 (${allReplyTicketIds.join(', ')})，请通过 targetTicketId 明确指定唯一工单`)
  }
  if (replyTrim) {
    throw new Error('无法识别的多义事件指令：请明确指定 targetTicketId，或仅回复“T-编号” / “转入 T-编号” / “暂不处理” / “忽略事件”')
  }
  throw new Error('多义事件必须明确指定 targetTicketId、defer=true 或 allow=false')
}
