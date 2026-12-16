/** @author Pjh */
import type { ChannelRef } from '../vendor/deepseek/core/index.ts'
import type { ReplyStatus } from '../vendor/deepseek/core/ports.ts'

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
export type AttentionKind = 'question' | 'approval' | 'takeover_review_conflict'
export type AttentionStatus = 'pending' | 'resolved' | 'expired' | 'withdrawn'
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface RoleModel {
  readonly provider?: string
  readonly model: string | null
  readonly reasoningEffort?: ReasoningEffort
  readonly fallbacks?: readonly RoleModel[]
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

// 仅由宿主提供当前 Assignment 的额度、授权及配置确认。返回值在路由入口校验。
export type RateLimitEvidenceProvider = (context: RateLimitContext) => unknown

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
  readonly routing: 'same-surface'
  readonly guardrails: {
    readonly maxExclusiveExec: number
  }
  readonly archiveRetentionDays?: number
  readonly gitea?: {
    readonly baseUrl?: string
  }
  readonly diagnoseStalls?: boolean
  readonly verification?: Readonly<Record<string, readonly (readonly string[])[]>>
  readonly sources?: SourcePollerConfig
  readonly pools: Record<PoolKey, SurfacePoolConfig>
}

const DEFAULT_ROLE_MODEL: RoleModel = { model: null }

export const DEFAULT_HOST_ROUTING_SETTINGS: HostRoutingSettings = {
  schemaVersion: 2,
  defaultSurface: 'codex-cli',
  routing: 'same-surface',
  guardrails: { maxExclusiveExec: 4 },
  archiveRetentionDays: 14,
  pools: {
    'agy-app': {
      maxWorkers: 8,
      adapter: 'agy-cli',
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
  readonly threads?: readonly string[]
  readonly priority?: number
  readonly budgetTokens?: number
  readonly complexity?: 'simple' | 'standard' | 'complex'
  readonly model?: string | null
  readonly provider?: string
  readonly reasoningEffort?: ReasoningEffort
  readonly modelLocked?: boolean
  readonly account?: string
  readonly reviewRequired?: boolean
  readonly reviewTargetTicketId?: string
}

export interface LaunchContext {
  readonly requirementsVersion?: number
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
}

export interface WorkerInput {
  readonly id: string
  readonly attemptId: string
  readonly kind: 'follow' | 'event' | 'note' | 'attention_reply'
  readonly text: string
  readonly ref: string
  readonly requirementsVersion?: number
  readonly assignmentId?: string
  readonly generation?: number
  readonly sentAt?: string
  readonly hostTurnId?: string | null
}

export type WorkerInputIdentityMatch = 'match' | 'incomplete' | 'none'

export type WorkerInputIdentityDetail = 'match' | 'legacy_ambiguous' | 'corrupted' | 'none'

export interface WorkerInputIdentityOptions {
  readonly frameDelimiters?: readonly ('\n\n' | '\n')[]
}

const ANCHORED_ENVELOPE_RE = /^\[sa-input\s+([^\n\]]+)\]\n\[(follow|event|note|attention_reply)(?:[ \t]+requirementsVersion=\d+)?(?:[ \t]+[^\n\]]*)?\](?: |(?=\n|$))/
const DEFAULT_FRAME_DELIMITERS: readonly ('\n\n' | '\n')[] = ['\n\n', '\n']
const TAIL_SA_INPUT_RE = /\[sa-input(?=$|[\s\]])/g

interface ParsedSaInputHeader {
  readonly fields: Readonly<Record<string, string>>
  readonly len: { readonly kind: 'absent' } | { readonly kind: 'invalid' } | { readonly kind: 'valid'; readonly value: number }
  readonly duplicateIdentity: boolean
}

function parseSaInputHeaderRaw(rawParams: string): ParsedSaInputHeader {
  const fields: Record<string, string> = {}
  let lenCount = 0
  let lenValue: number | null = null
  let lenInvalid = false
  let duplicateIdentity = false
  for (const token of rawParams.trim().split(/\s+/).filter(Boolean)) {
    if (token === 'len') {
      lenCount += 1
      lenInvalid = true
      continue
    }
    if (token.startsWith('len=')) {
      lenCount += 1
      const rawVal = token.slice(4)
      if (!/^\d+$/.test(rawVal)) {
        lenInvalid = true
      } else {
        const numVal = Number(rawVal)
        if (!Number.isSafeInteger(numVal)) {
          lenInvalid = true
        } else {
          lenValue = numVal
        }
      }
      continue
    }
    const eq = token.indexOf('=')
    if (eq <= 0) continue
    const k = token.slice(0, eq).trim()
    const v = token.slice(eq + 1).trim()
    if (!k || !v) continue
    if ((k === 'id' || k === 'attempt' || k === 'assignment' || k === 'gen') && k in fields) {
      duplicateIdentity = true
    }
    fields[k] = v
  }
  const len = lenCount === 0
    ? { kind: 'absent' as const }
    : (lenCount > 1 || lenInvalid || lenValue === null)
      ? { kind: 'invalid' as const }
      : { kind: 'valid' as const, value: lenValue }
  return { fields, len, duplicateIdentity }
}

function collectConservativeTailClues(
  text: string,
  fromOffset: number,
  outHeaders: Record<string, string>[],
  onMissingId: () => void,
): void {
  const re = new RegExp(TAIL_SA_INPUT_RE.source, 'g')
  re.lastIndex = Math.max(0, fromOffset)
  while (true) {
    const m = re.exec(text)
    if (!m) break
    const lineEnd = text.indexOf('\n', m.index)
    const headerLine = lineEnd >= 0 ? text.slice(m.index, lineEnd) : text.slice(m.index)
    const closeBracket = headerLine.indexOf(']')
    const paramSlice = closeBracket >= 0
      ? headerLine.slice('[sa-input'.length, closeBracket)
      : headerLine.slice('[sa-input'.length)
    const parsed = parseSaInputHeaderRaw(paramSlice)
    if (parsed.fields.id) outHeaders.push(parsed.fields)
    else onMissingId()
  }
}

function parseAnchoredEnvelopeBlocks(
  text: string,
  frameDelimiters: readonly ('\n\n' | '\n')[] = DEFAULT_FRAME_DELIMITERS,
): {
  readonly tags: ReadonlyArray<{ readonly fields: Readonly<Record<string, string>>; readonly lenVerified: boolean }>
  readonly corruptedHeaders: ReadonlyArray<Readonly<Record<string, string>>>
  readonly legacyTailHeaders: ReadonlyArray<Readonly<Record<string, string>>>
  readonly truncatedWithoutId: boolean
} {
  if (!text.startsWith('[sa-input')) {
    return { tags: [], corruptedHeaders: [], legacyTailHeaders: [], truncatedWithoutId: false }
  }
  const tags: Array<{ readonly fields: Readonly<Record<string, string>>; readonly lenVerified: boolean }> = []
  const corruptedHeaders: Record<string, string>[] = []
  const legacyTailHeaders: Record<string, string>[] = []
  let truncatedWithoutId = false
  let pos = 0
  while (pos >= 0 && pos < text.length) {
    const slice = text.slice(pos)
    const match = ANCHORED_ENVELOPE_RE.exec(slice)
    if (match) {
      const header = parseSaInputHeaderRaw(match[1]!)
      const bodyStart = pos + match[0].length
      if (header.len.kind === 'valid' && !header.duplicateIdentity) {
        const nextPos = bodyStart + header.len.value
        if (nextPos > text.length) {
          if (header.fields.id) corruptedHeaders.push(header.fields)
          else truncatedWithoutId = true
          collectConservativeTailClues(text, bodyStart, corruptedHeaders, () => { truncatedWithoutId = true })
          break
        }
        if (nextPos === text.length) {
          if (header.fields.id) tags.push({ fields: header.fields, lenVerified: true })
          else truncatedWithoutId = true
          break
        }
        const matchedDelim = frameDelimiters.find(
          delim => text.startsWith(delim, nextPos) && text.startsWith('[sa-input', nextPos + delim.length),
        )
        if (matchedDelim) {
          if (header.fields.id) tags.push({ fields: header.fields, lenVerified: true })
          else truncatedWithoutId = true
          pos = nextPos + matchedDelim.length
          continue
        }
        if (header.fields.id) corruptedHeaders.push(header.fields)
        else truncatedWithoutId = true
        collectConservativeTailClues(text, nextPos, corruptedHeaders, () => { truncatedWithoutId = true })
        break
      }
      if (header.len.kind === 'invalid' || header.duplicateIdentity) {
        if (header.fields.id) corruptedHeaders.push(header.fields)
        else truncatedWithoutId = true
        collectConservativeTailClues(text, bodyStart, corruptedHeaders, () => { truncatedWithoutId = true })
        break
      }
      if (header.fields.id) tags.push({ fields: header.fields, lenVerified: false })
      else truncatedWithoutId = true
      collectConservativeTailClues(text, bodyStart, legacyTailHeaders, () => { truncatedWithoutId = true })
      break
    }
    const lineEnd = text.indexOf('\n', pos)
    const firstLine = lineEnd >= 0 ? text.slice(pos, lineEnd) : slice
    const closeBracket = firstLine.indexOf(']')
    const paramSlice = closeBracket >= 0
      ? firstLine.slice('[sa-input'.length, closeBracket)
      : firstLine.slice('[sa-input'.length)
    const header = parseSaInputHeaderRaw(paramSlice)
    if (header.fields.id) corruptedHeaders.push(header.fields)
    else truncatedWithoutId = true
    if (lineEnd >= 0) {
      collectConservativeTailClues(text, lineEnd + 1, corruptedHeaders, () => { truncatedWithoutId = true })
    }
    break
  }
  return { tags, corruptedHeaders, legacyTailHeaders, truncatedWithoutId }
}

export function formatWorkerInputEnvelope(
  item: WorkerInput,
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
): string {
  const assignmentId = item.assignmentId ?? handle?.assignmentId ?? ''
  const generation = item.generation ?? handle?.generation
  const metaParts = [
    `id=${item.id}`,
    `attempt=${item.attemptId}`,
    `len=${item.text.length}`,
    ...(assignmentId ? [`assignment=${assignmentId}`] : []),
    ...(generation !== undefined ? [`gen=${generation}`] : []),
  ]
  const versionTag = item.requirementsVersion !== undefined ? ` requirementsVersion=${item.requirementsVersion}` : ''
  return `[sa-input ${metaParts.join(' ')}]\n[${item.kind}${versionTag} ${item.ref}] ${item.text}`
}

export function extractWorkerInputTags(text: string): ReadonlyArray<Readonly<Record<string, string>>> {
  return parseAnchoredEnvelopeBlocks(text).tags.map(t => t.fields)
}

function isSameAssignmentAndGeneration(
  tag: Readonly<Record<string, string>>,
  expectedAssignment: string | undefined,
  expectedGen: number | undefined,
): 'match' | 'mismatch' | 'incomplete' {
  const hasValidAssignment = typeof tag.assignment === 'string' && tag.assignment.length > 0
  const hasValidGen = typeof tag.gen === 'string' && /^\d+$/.test(tag.gen) && Number.isSafeInteger(Number(tag.gen))
  if (hasValidAssignment && expectedAssignment && tag.assignment !== expectedAssignment) return 'mismatch'
  if (hasValidGen && expectedGen !== undefined && Number(tag.gen) !== expectedGen) return 'mismatch'
  if (!hasValidAssignment || !hasValidGen) return 'incomplete'
  return 'match'
}

export function inspectWorkerInputIdentityDetail(
  text: string,
  input: WorkerInput,
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
  options?: WorkerInputIdentityOptions,
): WorkerInputIdentityDetail {
  const delimiters = options?.frameDelimiters ?? DEFAULT_FRAME_DELIMITERS
  const parsed = parseAnchoredEnvelopeBlocks(text, delimiters)
  const expectedAssignment = input.assignmentId ?? handle?.assignmentId
  const expectedGen = input.generation ?? handle?.generation
  let sawLenVerifiedMatch = false
  let sawUnframedMatch = false
  let sawOwnCorrupted = false
  let sawOwnLegacy = false

  for (const tagEntry of parsed.tags) {
    const tag = tagEntry.fields
    if (tag.id !== input.id) continue
    const binding = isSameAssignmentAndGeneration(tag, expectedAssignment, expectedGen)
    if (binding === 'mismatch') continue
    if (binding === 'incomplete') {
      sawOwnCorrupted = true
      continue
    }
    if (typeof tag.attempt !== 'string' || tag.attempt.length === 0) {
      sawOwnCorrupted = true
      continue
    }
    if (tagEntry.lenVerified) sawLenVerifiedMatch = true
    else sawUnframedMatch = true
  }

  for (const corrupted of parsed.corruptedHeaders) {
    if (corrupted.id !== input.id) continue
    const binding = isSameAssignmentAndGeneration(corrupted, expectedAssignment, expectedGen)
    if (binding === 'mismatch') continue
    sawOwnCorrupted = true
  }

  for (const legacyTail of parsed.legacyTailHeaders) {
    if (legacyTail.id !== input.id) continue
    const binding = isSameAssignmentAndGeneration(legacyTail, expectedAssignment, expectedGen)
    if (binding === 'mismatch') continue
    sawOwnLegacy = true
  }

  if (sawOwnCorrupted) return 'corrupted'
  if (sawLenVerifiedMatch) return 'match'
  if (parsed.truncatedWithoutId) return 'corrupted'
  if (sawUnframedMatch) return 'match'
  if (sawOwnLegacy) return 'legacy_ambiguous'
  return 'none'
}

export function inspectWorkerInputIdentity(
  text: string,
  input: WorkerInput,
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
  options?: WorkerInputIdentityOptions,
): WorkerInputIdentityMatch {
  const detail = inspectWorkerInputIdentityDetail(text, input, handle, options)
  if (detail === 'match' || detail === 'none') return detail
  return 'incomplete'
}

export function matchesWorkerInputIdentity(
  text: string,
  input: WorkerInput,
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
): boolean {
  return inspectWorkerInputIdentity(text, input, handle) === 'match'
}

export interface DeliveryAck {
  readonly attemptId: string
  readonly accepted: boolean
  readonly hostTurnId?: string
  /** 宿主明确声明无法向同一 Assignment 追加 Input。 */
  readonly unavailable?: boolean
  readonly reason?: string
}

export interface QuiescenceState {
  readonly unknown?: boolean
  readonly quiescent: boolean
  readonly reason?: string
  readonly remainingPids?: readonly number[]
}

export interface ExecutorCapabilities {
  readonly canSteerInFlight: boolean
  readonly canDeliverWhenIdle: boolean
  readonly canStopHard: boolean
  readonly canResume: boolean
  readonly canCollectMissedResult: boolean
  readonly supportsAttentionBridge: boolean
  readonly isolation: 'seatbelt' | 'process_group' | 'app_policy' | 'none'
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
export type TakeoverReviewConflictDecision = 'reassign' | 'keep_original' | 'keep_paused'

export function parseTakeoverReviewConflictDecision(value: unknown): TakeoverReviewConflictDecision {
  if (value === 'reassign' || value === 'keep_original' || value === 'keep_paused') return value
  throw new Error(`复核冲突审批决定无效：${String(value)}`)
}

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

/**
 * HostWorkerAdapter 异步事件。状态所有权在 Domain：旧 ticket / assignment / generation 不得改变新代次。
 * rate_limit 走退避；exit 表示进程已退出；timeout 与 error 表示结果不明或执行失败。
 */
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

export interface HostWorkerAdapter {
  readonly adapter: AdapterKind
  readonly capabilities?: ExecutorCapabilities
  startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle>
  deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck>
  requestStop(handle: WorkerHandle, reason: string): Promise<void>
  probeQuiescenceOnce?(handle: WorkerHandle): Promise<QuiescenceState>
  confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState>
  checkInputInHistory?(
    handle: WorkerHandle,
    input: WorkerInput,
  ): Promise<'found' | 'missing' | 'unknown'> | 'found' | 'missing' | 'unknown'
  collectMissedResult?(
    handle: WorkerHandle,
    context: {
      readonly ticketId: string
      readonly accessMode: AccessMode
      readonly gitDeliveryMode: GitDeliveryMode
      readonly workspaceDir: string
    },
  ): Promise<MissedResultCandidate | null> | MissedResultCandidate | null
  resumeSession?(handle: WorkerHandle): Promise<{ readonly resumed: boolean; readonly reason?: string }>
  /** 可选。Coordinator 绑定后，适配器把异步失败交回 Domain，而不是只清内部状态。 */
  setAsyncEventCallback?(cb: (event: WorkerAsyncEvent) => void): void
}

export type DeliveryStage = 'working' | 'verified' | 'pending_review' | 'pending_delivery' | 'delivered' | 'needs_reconcile'
export type ReviewVerdict = 'approved' | 'changes_requested' | 'rejected' | 'inconclusive'
export type ReviewStatus =
  | 'not_required'
  | 'pending_review'
  | 'approved'
  | 'changes_requested'
  | 'rejected'
  | 'inconclusive'
  | 'stale'

export interface ReviewReportPayload {
  readonly verdict: ReviewVerdict
  readonly targetTicketId: string
  readonly targetRequirementsVersion?: number
  readonly targetArtifactDigest?: string | null
  readonly summary?: string
}

export function parseReviewVerdict(value: unknown): ReviewVerdict {
  if (value === 'approved' || value === 'changes_requested' || value === 'rejected' || value === 'inconclusive') {
    return value
  }
  throw new Error('复核结论 verdict 无效：仅支持 approved | changes_requested | rejected | inconclusive')
}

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
}

export interface LandingGateResult {
  readonly verifiedCommit?: string
  readonly passed: boolean
  readonly summary?: string
  readonly evidence?: readonly unknown[]
  readonly needsReconcile?: boolean
  readonly satisfied?: readonly string[]
  readonly missing?: readonly string[]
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

export interface TokenUsageSummary {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly cacheWriteInputTokens: number
  readonly outputTokens: number
  readonly reasoningOutputTokens: number
  readonly modelContextWindow?: number | null
  readonly costUsd?: number | null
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
  readonly status: ReplyStatus
  readonly createdAt: string
  readonly updatedAt: string
}

export interface TicketSummaryView {
  readonly id: string
  readonly coreId: string
  readonly surface: PoolKey
  readonly originSurface?: SurfaceKey
  readonly poolKey: PoolKey
  readonly clientSessionId: string
  readonly repoCommonDir: string
  readonly workspace: string
  readonly isolateWorktree: boolean
  readonly title: string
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
  readonly verification?: VerificationFinding | null
  readonly reviewRequired?: boolean
  readonly reviewStatus?: ReviewStatus
  readonly reviewVerdict?: ReviewVerdict | null
  readonly reviewerTicketId?: string | null
  readonly reviewedRequirementsVersion?: number | null
  readonly reviewedArtifactDigest?: string | null
  readonly deliveryStage?: DeliveryStage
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
  const cachedRaw = readTokenCounter(obj, 'cachedInputTokens', 'cached_input_tokens', 'cacheReadInputTokens', 'cache_read_input_tokens')
  const cacheWriteRaw = readTokenCounter(obj, 'cacheWriteInputTokens', 'cache_write_input_tokens', 'cacheCreationInputTokens', 'cache_creation_input_tokens')
  const outputRaw = readTokenCounter(obj, 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens')
  const reasoningRaw = readTokenCounter(obj, 'reasoningOutputTokens', 'reasoning_output_tokens', 'reasoningTokens', 'reasoning_tokens')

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

  const inputTokens = inputRaw ?? 0
  const cachedInputTokens = cachedRaw ?? 0
  const cacheWriteInputTokens = cacheWriteRaw ?? 0
  const outputTokens = outputRaw ?? 0
  const reasoningOutputTokens = reasoningRaw ?? 0
  const totalTokens = totalRaw ?? (inputTokens + outputTokens)
  const contextWindow = readTokenCounter(root, 'modelContextWindow', 'model_context_window', 'contextWindow', 'context_window')
    ?? readTokenCounter(obj, 'modelContextWindow', 'model_context_window')
  const costUsd = readNonNegativeFloat(root, 'costUsd', 'cost_usd', 'totalCostUsd', 'total_cost_usd')
    ?? readNonNegativeFloat(obj, 'costUsd', 'cost_usd')

  return {
    totalTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    ...(contextWindow !== undefined ? { modelContextWindow: contextWindow } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    source: typeof root.source === 'string' && (
      root.source === 'codex-app-server'
      || root.source === 'codex-rollout'
      || root.source === 'agy-cli'
      || root.source === 'agy-app'
      || root.source === 'worker-report'
      || root.source === 'aggregated'
    ) ? root.source : source,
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

  for (const item of valid) {
    totalTokens += item.totalTokens
    inputTokens += item.inputTokens
    cachedInputTokens += item.cachedInputTokens
    cacheWriteInputTokens += item.cacheWriteInputTokens
    outputTokens += item.outputTokens
    reasoningOutputTokens += item.reasoningOutputTokens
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
