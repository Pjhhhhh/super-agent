import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs'
import { join, posix } from 'node:path'
import WebSocket from 'ws'
import { discoverConfiguredMcpServers } from './adapters/codex-app-server.ts'
import { canonicalizeSandboxPath } from './adapters/seatbelt.ts'
import { readAgyTranscriptModelEvidence, snapshotAgyTranscriptBoundary } from './adapters/agy-transcript.ts'
import { readCodexRolloutModelEvidence, snapshotCodexRolloutBoundary } from './adapters/codex-transcript.ts'
import {
  agyModelsMatch,
  composeAgyObservedModel,
  extractEffortFromModelName,
  extractModelConfigFromOptions,
  extractModelConfigFromUpdate,
  parseEffortValue,
  readAgyServerLogModelEvidence,
  resolveAgyModelEntry,
  type AgyObservedModelConfig,
} from './model-evidence.ts'
import {
  aggregateTokenUsage,
  DEFAULT_AGY_ROUTER_MODEL,
  DEFAULT_CODEX_ROUTER_MODEL,
  isNoWorkspace,
  NO_WORKSPACE_SCOPE,
  parseTokenUsage,
  resolveDefaultExecutionPool,
  type ChannelContext,
  type ControlAction,
  type ExecutionPoolKey,
  type ModelEvidenceSource,
  type PoolKey,
  type RoleModel,
  type TokenUsageSummary,
} from './contracts.ts'
import type { Domain } from './domain.ts'
import { IndependentWatchdog } from './independent-watchdog.ts'
import type { HeartbeatOutboxItem } from './outbox-relay.ts'
import { ensureIsolatedAgyGeminiDir, type SuperAgentPaths } from './paths.ts'

function buildLocalChannelRef(channel: ChannelContext, workspaceDir: string) {
  return {
    source: `local:${channel.surface}`,
    thread: channel.clientSessionId,
    address: {
      surface: channel.surface,
      clientSessionId: channel.clientSessionId,
      workspace: workspaceDir,
    },
  }
}

export const RESIDENT_ROUTER_TOKEN_HEADER = 'x-super-agent-resident-router-token'
const DEFAULT_SOFT_TIMEOUT_MS = 12_000
const DEFAULT_HARD_TIMEOUT_MS = 60_000
const DEFAULT_STOP_GRACE_MS = 1_500
const DEFAULT_MAX_SESSION_TURNS = 35
const DEFAULT_MAX_SESSION_CACHED_TOKENS = 1_000_000
const APPROVAL_ALLOW_TERMS = new Set(['allow', 'approve', 'approved', 'yes', '批准', '允许', '同意'])
const APPROVAL_DENY_TERMS = new Set(['deny', 'reject', 'rejected', 'no', '拒绝', '不同意', '否决', '不允许'])
const WINDOW_MUTATING_TOOLS = new Set([
  'sa_submit',
  'sa_follow',
  'sa_control',
  'sa_resolve_attention',
  'sa_wait',
  'sa_subscribe',
  'sa_spawn_subtask',
  'sa_takeover',
  'sa_policy',
])
const READ_ONLY_MEMORY_ACTIONS = new Set(['recall', 'history'])
const WRITE_MEMORY_ACTIONS = new Set(['record', 'correct', 'revoke', 'propose', 'confirm', 'forget'])
const ALLOWED_ROUTER_TOOLS = new Set([
  'sa_submit',
  'sa_follow',
  'sa_status',
  'sa_read',
  'sa_control',
  'sa_resolve_attention',
  'sa_wait',
  'sa_subscribe',
  'sa_spawn_subtask',
  'sa_takeover',
  'sa_memory',
  'sa_diagnose',
  'sa_open_panel',
])
const ROUTER_FORBIDDEN_FILE_TOOL_PATTERN = /^(?:read_file|view_file|view_file_outline|view_code_item|list_dir|grep_search|find_by_name|read|grep|glob|ls|fetch)$/i
const ROUTER_SENSITIVE_FILE_PATTERN = /(?:^|[\\/\s"'])(?:auth\.token|admin\.token|state\.sqlite(?:-wal|-shm)?|direct-turns|worker-tokens|worker-claims|daemon\.json|agy-app-endpoint\.json|auto-route-policy\.json|worker-sessions\.json|cli-sessions\.json|settings\.json)(?:$|[\\/\s"'])/i
const ROUTER_SENSITIVE_SUBDIRS = ['admin', 'backups', 'worker-tokens', 'worker-claims'] as const
const ROUTER_WRITE_OR_SHELL_PATTERN = /(?:write_file|edit_file|write_to_file|replace_file_content|create_file|delete_file|move_file|run_command|apply_patch|\bbash\b|\bshell\b|\bexec_command\b|terminal)/i
const RESIDENT_ROUTER_MCP_NAME = 'super-agent-router'
const SA_POLICY_PATTERN = /(?:^|[^a-z0-9])sa_policy(?:$|[^a-z0-9])/i
const COLD_BOOT_MODEL_CATALOG_PATTERN = /(?:Unknown model ID|plan model not specified|model catalog unavailable|loadCodeAssist|failed to get model config)/i

export type TurnEnvelope =
  | {
      readonly kind: 'window'
      readonly surface: PoolKey
      readonly clientSessionId: string
      readonly workspace: string
      readonly workspaces: readonly string[]
    }
  | {
      readonly kind: 'external_source'
      readonly sourceScope: string
      readonly workspace: string
    }

export interface ResidentRouterModelStatus {
  readonly requestedModel: string | null
  readonly resolvedModelId?: string | null
  readonly confirmedModel: string | null
  readonly hostModelName?: string | null
  readonly modelApplied?: boolean
  readonly modelConfirmed: boolean
  readonly modelMismatch: boolean
  readonly modelUnconfirmed?: boolean
  readonly modelEvidenceSource?: ModelEvidenceSource | null
  readonly modelEvidenceAt?: string | null
  readonly acpVersion?: string | null
  readonly modelEvidenceLogPath?: string | null
  readonly runtimeModelConfirmed?: boolean
  readonly runtimeConfirmedModel?: string | null
  readonly requestedReasoningEffort: string | null
  readonly confirmedReasoningEffort: string | null
  readonly reasoningConfirmed: boolean
  readonly reasoningMismatch: boolean
  readonly reasoningEvidenceSource?: ModelEvidenceSource | null
  readonly warning: string | null
}

export interface AppliedRouterOp {
  readonly toolName: string
  readonly opId?: string
  readonly ticketId?: string
  readonly ticketIds?: readonly string[]
  readonly attentionId?: string
  readonly recordedAt: string
}

export interface RouterTurnBinding {
  readonly triggerIds: readonly string[]
  readonly executionId: string
  readonly envelope: TurnEnvelope
  readonly text: string
}

export interface PersistedRouterTriggerDoc {
  readonly triggerId: string
  readonly envelopeKey: string
  readonly envelope: TurnEnvelope
  readonly text: string
  readonly status: string
  readonly fastPathKind?: 'command' | 'control' | 'explain' | 'thread_direct' | 'attention_reply'
  readonly reply?: string
  readonly ticketId?: string
  readonly attentionId?: string
  readonly error?: string
  readonly turnExecutionId?: string
  readonly appliedOps?: readonly AppliedRouterOp[]
  readonly updatedAt: string
}

export interface RouterReconcileSummary {
  readonly requeued: number
  readonly reconciled: number
  readonly needsReconcile: number
}

export interface ResidentRouterContextSnapshot {
  readonly activeTickets: readonly {
    readonly id: string
    readonly title: string
    readonly status: string
    readonly mode: string
    readonly workspace: string
    readonly foregroundRevision: number
    readonly waitReason?: string | null
  }[]
  readonly recentTerminalTickets: readonly {
    readonly id: string
    readonly title: string
    readonly status: string
    readonly workspace: string
    readonly foregroundRevision: number
    readonly summary: string | null
    readonly updatedAt: string
  }[]
  readonly pendingAttentions: readonly {
    readonly id: string
    readonly ticketId: string
    readonly title: string
    readonly kind: string
    readonly prompt: string
    readonly options: readonly string[] | null
    readonly workspace: string
    readonly foregroundRevision: number
    readonly deferred?: boolean
  }[]
}

export interface ResidentRouterTurnRequest {
  readonly surface: PoolKey
  readonly clientSessionId: string
  readonly workspace: string
  readonly workspaces?: readonly string[]
  readonly text: string
  readonly transcriptPath?: string
  readonly triggerId?: string
  readonly requireOutboxAck?: boolean
  readonly softTimeoutMs?: number
}

export interface ResidentRouterTurnResponse {
  readonly status: 'completed' | 'accepted_async'
  readonly route: 'fast_path' | 'resident_router'
  readonly fastPathKind?: 'command' | 'control' | 'explain' | 'thread_direct' | 'attention_reply'
  readonly reply: string
  readonly deliveredOutbox: readonly HeartbeatOutboxItem[]
  readonly ackIds: readonly string[]
  readonly triggerId: string
  readonly ticketId?: string
  readonly attentionId?: string
  readonly routerInvoked: boolean
}

export interface ResidentRouterHandlerInput {
  readonly envelope: TurnEnvelope
  readonly items: readonly {
    readonly triggerId: string
    readonly text: string
    readonly receivedAt: string
  }[]
  readonly snapshot: ResidentRouterContextSnapshot
  readonly routerToken: string
  readonly mcpUrl: string
  readonly routerHost: ExecutionPoolKey
  readonly routerModel: RoleModel
  readonly callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>
  readonly recordTokenUsage: (usage: TokenUsageSummary) => void
}

export type ResidentRouterHandlerResult =
  | string
  | {
      readonly reply: string
      readonly tokenUsage?: TokenUsageSummary | null
      readonly ticketId?: string
      readonly attentionId?: string
    }

export type ResidentRouterHandler = (input: ResidentRouterHandlerInput) => Promise<ResidentRouterHandlerResult>

export interface ResidentRouterOptions {
  readonly paths: SuperAgentPaths
  readonly domain: Domain
  readonly routerHost?: ExecutionPoolKey
  readonly routerModel?: RoleModel
  readonly routerModels?: Partial<Record<ExecutionPoolKey, RoleModel>>
  readonly softTimeoutMs?: number
  readonly hardTimeoutMs?: number
  readonly stopGraceMs?: number
  readonly maxSessionTurns?: number
  readonly maxSessionCachedTokens?: number
  readonly handler?: ResidentRouterHandler
  readonly invokeTool?: (name: string, args: Record<string, unknown>, envelope: TurnEnvelope) => Promise<unknown>
  readonly getMcpUrl?: () => string
  readonly registerWindow?: (req: ResidentRouterTurnRequest) => {
    readonly deliveredOutbox: readonly HeartbeatOutboxItem[]
    readonly ackIds: readonly string[]
    readonly snapshot: ResidentRouterContextSnapshot
    readonly isWorker: boolean
  }
  readonly onAfterFastPath?: (info: {
    readonly kind: 'command' | 'control' | 'explain' | 'thread_direct' | 'attention_reply'
    readonly ticketId?: string
  }) => Promise<void> | void
  readonly onTakeover?: (req: {
    readonly opId: string
    readonly ticketId: string
    readonly surface: PoolKey
    readonly clientSessionId: string
    readonly workspace: string
    readonly expectedRevision: number
  }) => Promise<{ readonly outcome: string; readonly foregroundRevision?: number; readonly reason?: string }>
  readonly onControlTicket?: (req: {
    readonly opId: string
    readonly id: string
    readonly action: ControlAction
    readonly surface: PoolKey
    readonly clientSessionId: string
    readonly workspace: string
    readonly expectedRevision?: number
  }) => Promise<{ readonly status: string }>
  readonly onResolveAttention?: (req: {
    readonly opId: string
    readonly attentionId: string
    readonly allow?: boolean
    readonly reply?: string
    readonly callerChannel: ChannelContext
    readonly callerWorkspace: string
    readonly expectedRevision?: number
  }) => Promise<{ readonly id: string }>
  readonly onAsyncReply?: (envelope: TurnEnvelope, triggerId: string, reply: string, ticketId?: string) => void
  readonly onWindowTurnSettled?: (surface: PoolKey, clientSessionId: string) => void
  readonly onExternalEventDecision?: (
    eventRefs: readonly string[],
    decision: { readonly action: string; readonly reason: string; readonly reply: string },
  ) => void
  readonly agyBin?: string
  readonly codexBin?: string
}

interface QueuedTurnItem {
  readonly envelope: TurnEnvelope
  readonly envelopeKey: string
  readonly triggerId: string
  readonly text: string
  readonly receivedAt: string
  readonly snapshot: ResidentRouterContextSnapshot
  readonly resolve: (value: {
    readonly reply: string
    readonly ticketId?: string
    readonly attentionId?: string
  }) => void
  readonly reject: (reason: unknown) => void
  timedOut: boolean
}

interface PersistedResidentRouterState {
  readonly archivedTokenUsage?: TokenUsageSummary | null
  readonly currentSessionTokenUsage?: TokenUsageSummary | null
  readonly tokenUsage?: TokenUsageSummary | null
  readonly handledTurnCount: number
  readonly hostSessionId?: string | null
  readonly modelStatus?: ResidentRouterModelStatus | null
  readonly hostStates?: Partial<Record<ExecutionPoolKey, {
    readonly hostSessionId?: string | null
    readonly modelStatus?: ResidentRouterModelStatus | null
    readonly currentSessionTokenUsage?: TokenUsageSummary | null
    readonly sessionTurnCount?: number
    readonly sessionCachedTokens?: number
    readonly rotationCount?: number
  }>>
  readonly updatedAt: string
}

interface LiveRouterHostSlot {
  readonly host: ExecutionPoolKey
  readonly model: RoleModel
  activeSessionToken: string | null
  activeSessionTokenHash: string | null
  currentSessionTokenUsage: TokenUsageSummary | null
  agyTurnInFlight: boolean
  latestAgyTurnUsage: TokenUsageSummary | null
  sessionTurnCount: number
  sessionCachedTokens: number
  rotationCount: number
  hostSessionId: string | null
  modelStatus: ResidentRouterModelStatus | null
  liveChild: ChildProcess | null
  livePgid: number | null
  liveStderrTail: string
  liveNextRpcId: number
  readonly livePending: Map<number, PendingRpcCall>
  liveBuffer: string
  liveReplyText: string
  liveAgyTurnError: string | null
  liveAgyModelsObj: Record<string, unknown>
  expectedModelName: string | null
  observedModelConfig: AgyObservedModelConfig | null
  configEvidenceSource: ModelEvidenceSource | null
  liveWs: WebSocket | null
  liveCodexSocketPath: string | null
  liveCodexTurnResolve: ((text: string) => void) | null
  liveCodexTurnReject: ((err: Error) => void) | null
}

interface FastPathMatch {
  readonly kind: 'command' | 'control' | 'explain' | 'thread_direct' | 'attention_reply'
  readonly reply: string
  readonly ticketId?: string
  readonly attentionId?: string
}

interface PendingRpcCall {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function firstNonEmptyString(...candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return ''
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function isMutatingToolCall(toolName: string, args: Record<string, unknown>): boolean {
  if (WINDOW_MUTATING_TOOLS.has(toolName)) return true
  if (toolName === 'sa_memory') {
    const action = typeof args.action === 'string' ? args.action.trim() : ''
    return WRITE_MEMORY_ACTIONS.has(action)
  }
  return false
}

function extractOpMetadata(
  toolName: string,
  args: Record<string, unknown>,
  result: unknown,
): AppliedRouterOp {
  const resRec = asRecord(result)
  const sc = asRecord(resRec.structuredContent)
  const ticketObj = asRecord(sc.ticket)
  const ticketsArr = Array.isArray(sc.tickets) ? sc.tickets : []
  const collectedIds = [...new Set(
    ticketsArr
      .map(entry => firstNonEmptyString(asRecord(entry).id))
      .filter(Boolean),
  )]
  const opId = firstNonEmptyString(args.opId, sc.opId) || undefined
  const ticketId = firstNonEmptyString(
    sc.ticketId,
    sc.id && /^T-\d+$/i.test(String(sc.id)) ? sc.id : '',
    ticketObj.id,
    collectedIds[0] ?? '',
    args.ticketId,
    args.id && /^T-\d+$/i.test(String(args.id)) ? args.id : '',
  ) || undefined
  const ticketIds = collectedIds.length > 0
    ? collectedIds
    : (ticketId ? [ticketId] : undefined)
  const attentionId = firstNonEmptyString(sc.attentionId, args.attentionId) || undefined
  return {
    toolName,
    ...(opId ? { opId } : {}),
    ...(ticketId ? { ticketId } : {}),
    ...(ticketIds ? { ticketIds } : {}),
    ...(attentionId ? { attentionId } : {}),
    recordedAt: new Date().toISOString(),
  }
}

function parseSoftTimeoutEnv(): number | undefined {
  const raw = Number(process.env.SA_ROUTER_TURN_SOFT_TIMEOUT_MS)
  if (!Number.isFinite(raw) || raw < 20 || raw > 25_000) return undefined
  return Math.trunc(raw)
}

function parsePositiveIntEnv(name: string): number | undefined {
  const raw = Number(process.env[name])
  if (!Number.isFinite(raw) || raw < 1) return undefined
  return Math.trunc(raw)
}

function isPgidAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function buildSanitizedRouterEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIGRAVITY_')) {
      delete env[key]
    } else if (key.startsWith('CODEX_') && key !== 'CODEX_HOME' && key !== 'CODEX_API_KEY') {
      delete env[key]
    }
  }
  delete env.SA_WRAPPER_CLIENT_SESSION_ID
  delete env.SA_SURFACE
  env.SA_RESIDENT_ROUTER_SELF = '1'
  return env
}

function isColdBootModelCatalogError(msg: string): boolean {
  return COLD_BOOT_MODEL_CATALOG_PATTERN.test(msg)
}

function extractUsageCandidate(payload: unknown): unknown {
  const rec = asRecord(payload)
  if (rec.tokenUsage) return rec.tokenUsage
  if (rec.token_usage) return rec.token_usage
  if (rec.usage) return rec.usage
  const update = asRecord(rec.update)
  if (update.tokenUsage) return update.tokenUsage
  if (update.token_usage) return update.token_usage
  if (update.usage) return update.usage
  const agyTurnUsage = asRecord(asRecord(update._meta).antigravity).turnUsage
  if (agyTurnUsage) return agyTurnUsage
  if (update.sessionUpdate === 'usage_update' || update.sessionUpdate === 'token_usage') {
    return update
  }
  return null
}

function selectAgyPermissionOutcome(rawOptions: unknown, allow: boolean): Record<string, unknown> {
  const options = Array.isArray(rawOptions)
    ? rawOptions
        .map(item => {
          const obj = asRecord(item)
          const optionId = firstNonEmptyString(obj.optionId)
          return optionId ? { optionId, kind: firstNonEmptyString(obj.kind).toLowerCase() } : null
        })
        .filter((x): x is { optionId: string; kind: string } => x !== null)
    : []
  if (allow) {
    const chosen = options.find(opt => opt.kind === 'allow_once') ?? options.find(opt => opt.kind.includes('allow'))
    return chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } }
  }
  const rejected = options.find(opt => opt.kind.includes('reject') || opt.kind.includes('deny'))
  return rejected ? { outcome: { outcome: 'selected', optionId: rejected.optionId } } : { outcome: { outcome: 'cancelled' } }
}

function collectPathVariants(rawHome: string): string[] {
  const cleaned = rawHome.replace(/\\/g, '/').replace(/\/+$/, '')
  const variants = new Set<string>()
  if (cleaned) {
    variants.add(cleaned)
    variants.add(posix.normalize(cleaned))
  }
  try {
    const resolved = realpathSync(rawHome).replace(/\\/g, '/').replace(/\/+$/, '')
    if (resolved) variants.add(resolved)
  } catch {}
  return [...variants]
}

function escapeRegExpForRouter(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseExactRouterToolRef(rawName: string): { server: string | null; tool: string } | null {
  const trimmed = rawName.trim()
  if (!trimmed) return null
  const mcpParen = /^mcp\(([^/\s()]+)\/([^/\s()]+)\)$/i.exec(trimmed)
  if (mcpParen) {
    return { server: mcpParen[1]!.trim(), tool: mcpParen[2]!.trim() }
  }
  const mcpDoubleUnderscore = /^mcp__([^_\s]+(?:[-_][^_\s]+)*?)__(sa_[a-z_]+)$/i.exec(trimmed)
  if (mcpDoubleUnderscore) {
    return { server: mcpDoubleUnderscore[1]!.trim(), tool: mcpDoubleUnderscore[2]!.trim() }
  }
  const slashOrColon = /^([A-Za-z0-9._-]+)[/:]([A-Za-z0-9._-]+)$/.exec(trimmed)
  if (slashOrColon) {
    return { server: slashOrColon[1]!.trim(), tool: slashOrColon[2]!.trim() }
  }
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return { server: null, tool: trimmed }
  }
  return null
}

function touchesSensitiveHomeSubdir(serialized: string, homeDir: string): boolean {
  const homeVariants = collectPathVariants(homeDir)
  const stringCandidates: string[] = [serialized]
  const pathTokenPattern = /(?:file:\/\/)?\/[^\s"'`,;)}\]]+/g
  let tokenMatch: RegExpExecArray | null
  while ((tokenMatch = pathTokenPattern.exec(serialized)) !== null) {
    const rawPath = tokenMatch[0]!.replace(/^file:\/\//i, '').replace(/\\/g, '/')
    stringCandidates.push(posix.normalize(rawPath))
  }
  for (const variant of homeVariants) {
    for (const sub of ROUTER_SENSITIVE_SUBDIRS) {
      const targetRe = new RegExp(`(?:^|[\\s"'=:,({\\[]|file://)${escapeRegExpForRouter(`${variant}/${sub}`)}(?:$|[/"'\\s\`,;)}\\]])`, 'i')
      for (const candidate of stringCandidates) {
        if (targetRe.test(candidate)) return true
      }
    }
  }
  return false
}

export function isRouterPermissionAllowed(params: Record<string, unknown>, homeDir: string): boolean {
  const serialized = JSON.stringify(params)
  if (
    ROUTER_SENSITIVE_FILE_PATTERN.test(serialized)
    || touchesSensitiveHomeSubdir(serialized, homeDir)
    || SA_POLICY_PATTERN.test(serialized)
  ) {
    return false
  }
  const toolCall = asRecord(params.toolCall)
  const rawInputs = [asRecord(params.rawInput), asRecord(toolCall.rawInput)]
  const primaryName = firstNonEmptyString(toolCall.name, params.toolName)
  const title = firstNonEmptyString(toolCall.title)
  const combinedLabel = `${primaryName} ${title}`.trim()
  if (SA_POLICY_PATTERN.test(combinedLabel) || ROUTER_WRITE_OR_SHELL_PATTERN.test(combinedLabel)) {
    return false
  }
  const outerLower = primaryName.toLowerCase()
  if (outerLower && ROUTER_FORBIDDEN_FILE_TOOL_PATTERN.test(outerLower)) {
    return false
  }
  if (outerLower === 'call_mcp_tool') {
    for (const rawInput of rawInputs) {
      const rawServer = firstNonEmptyString(rawInput.ServerName, rawInput.serverName, rawInput.server)
      const rawToolName = firstNonEmptyString(rawInput.ToolName, rawInput.toolName)
      if (!rawServer || !rawToolName) continue
      if (rawServer.toLowerCase() === RESIDENT_ROUTER_MCP_NAME && ALLOWED_ROUTER_TOOLS.has(rawToolName)) {
        return true
      }
      return false
    }
    return false
  }
  for (const rawInput of rawInputs) {
    const rawServer = firstNonEmptyString(rawInput.ServerName, rawInput.serverName, rawInput.server)
    if (rawServer && rawServer.toLowerCase() !== RESIDENT_ROUTER_MCP_NAME) {
      return false
    }
    const rawToolName = firstNonEmptyString(rawInput.ToolName, rawInput.toolName)
    if (rawToolName && !ALLOWED_ROUTER_TOOLS.has(rawToolName)) {
      return false
    }
  }
  const titleRef = title ? parseExactRouterToolRef(title) : null
  if (titleRef?.server !== null && titleRef?.server !== undefined && titleRef.server.toLowerCase() !== RESIDENT_ROUTER_MCP_NAME) {
    return false
  }
  if (titleRef?.tool && /^sa_/i.test(titleRef.tool) && !ALLOWED_ROUTER_TOOLS.has(titleRef.tool)) {
    return false
  }
  if (/super[-_]agent/i.test(combinedLabel)) {
    const serverCheckRe = /super[-_]agent(?:[-_][a-z0-9]+)*/gi
    let serverMatch: RegExpExecArray | null
    while ((serverMatch = serverCheckRe.exec(combinedLabel)) !== null) {
      const before = combinedLabel.slice(0, serverMatch.index)
      if (before && !/(?:^|[\s:/(]|__)$/.test(before)) return false
      if (serverMatch[0]!.toLowerCase() !== RESIDENT_ROUTER_MCP_NAME) return false
    }
  }
  const candidateRef = primaryName || title
  const parsed = parseExactRouterToolRef(candidateRef)
  if (!parsed) return false
  if (parsed.server !== null && parsed.server.toLowerCase() !== RESIDENT_ROUTER_MCP_NAME) {
    return false
  }
  return ALLOWED_ROUTER_TOOLS.has(parsed.tool)
}

function formatTomlKeySegment(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : JSON.stringify(value)
}

export function turnEnvelopeKey(envelope: TurnEnvelope): string {
  if (envelope.kind === 'external_source') {
    return `external:${envelope.sourceScope}\0${envelope.workspace}`
  }
  return `window:${envelope.surface}\0${envelope.clientSessionId}\0${envelope.workspace}`
}

export function applyTurnEnvelopeToToolArgs(
  envelope: TurnEnvelope,
  toolName: string,
  args: Record<string, unknown>,
  defaultMessage?: string,
): Record<string, unknown> {
  if (envelope.kind === 'external_source') {
    if (WINDOW_MUTATING_TOOLS.has(toolName)) {
      throw new Error(`external_source 信封禁止调用窗口变更工具 ${toolName} 或伪装用户窗口身份`)
    }
    if (toolName === 'sa_memory') {
      const action = typeof args.action === 'string' ? args.action.trim() : ''
      if (!READ_ONLY_MEMORY_ACTIONS.has(action)) {
        throw new Error(`external_source 信封禁止执行写入型 sa_memory(${action || 'unknown'})`)
      }
    }
    if (args.surface !== undefined || args.clientSessionId !== undefined) {
      throw new Error('external_source 信封禁止传入或伪装用户窗口身份')
    }
    const scoped: Record<string, unknown> = { ...args }
    delete scoped.surface
    delete scoped.clientSessionId
    if (toolName === 'sa_status') {
      scoped.workspace = envelope.workspace
      scoped.all = false
    } else if (toolName === 'sa_read' && scoped.workspace !== undefined) {
      scoped.workspace = envelope.workspace
    }
    return scoped
  }
  if (toolName === 'sa_memory') {
    const memScoped: Record<string, unknown> = { ...args }
    delete memScoped.surface
    delete memScoped.clientSessionId
    delete memScoped.workspace
    return memScoped
  }
  const scoped: Record<string, unknown> = {
    ...args,
    surface: envelope.surface,
    clientSessionId: envelope.clientSessionId,
  }
  if (toolName === 'sa_submit') {
    scoped.workspace = envelope.workspace
    if (defaultMessage && (typeof scoped.message !== 'string' || !scoped.message.trim())) {
      scoped.message = defaultMessage
    }
  } else if (toolName === 'sa_status' || toolName === 'sa_open_panel') {
    scoped.workspace = envelope.workspace
    scoped.all = false
  } else if (scoped.workspace !== undefined) {
    scoped.workspace = envelope.workspace
  }
  return scoped
}

function isQuestionLikeOrAmbiguousForAttention(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  if (/[?？]/.test(trimmed)) return true
  return /(?:是什么|什么是|为什么|为何|怎么|如何|进度|状态|汇报|总结|查询|暂停|取消|停止|恢复|吗$)/.test(trimmed)
}

function hasQuestionOrQuoteFraming(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  if (/[?？]/.test(trimmed)) return true
  if (/^["'“”‘’「」『』《》`()（）]|["'“”‘’「」『』《》`()（）]$/.test(trimmed)) return true
  return false
}

function stripTerminalCommandPunctuation(value: string): string {
  return value.trim().replace(/[。.!！,，;；\s]+$/g, '')
}

function parseExplicitOptionMatch(
  text: string,
  kind: string,
  options: readonly string[] | null,
): { readonly allow?: boolean; readonly reply: string } | null {
  const trimmed = text.trim()
  if (hasQuestionOrQuoteFraming(trimmed)) return null
  const cleaned = stripTerminalCommandPunctuation(trimmed)
  const lower = cleaned.toLowerCase()
  if (!lower) return null
  if (Array.isArray(options) && options.length > 0) {
    const matched = options.find(opt => stripTerminalCommandPunctuation(opt).toLowerCase() === lower)
    if (matched) {
      if (kind === 'approval') {
        const optLower = stripTerminalCommandPunctuation(matched).toLowerCase()
        if (APPROVAL_ALLOW_TERMS.has(optLower)) return { allow: true, reply: trimmed }
        if (APPROVAL_DENY_TERMS.has(optLower)) return { allow: false, reply: trimmed }
      }
      return { reply: matched.trim() }
    }
  }
  if (kind === 'approval') {
    if (APPROVAL_ALLOW_TERMS.has(lower)) return { allow: true, reply: trimmed }
    if (APPROVAL_DENY_TERMS.has(lower)) return { allow: false, reply: trimmed }
  }
  return null
}

function resolveDefaultRouterModel(host: ExecutionPoolKey, candidate?: RoleModel): RoleModel {
  const fallback = host === 'codex-cli' ? DEFAULT_CODEX_ROUTER_MODEL : DEFAULT_AGY_ROUTER_MODEL
  if (!candidate || !candidate.model || !candidate.model.trim()) return fallback
  return { ...candidate, model: candidate.model.trim() }
}

export function buildResidentRouterPrompt(input: {
  readonly envelope: TurnEnvelope
  readonly items: readonly { readonly triggerId: string; readonly text: string }[]
  readonly snapshot: ResidentRouterContextSnapshot
  readonly routerHost?: ExecutionPoolKey
}): string {
  const isCodexTarget = input.envelope.kind === 'window'
    ? input.envelope.surface === 'codex-cli'
    : input.routerHost === 'codex-cli'
  const hostTmpDir = isCodexTarget ? '.codex/tmp/<ticketId>/' : '.gemini/tmp/<ticketId>/'
  const hostQuarantineDir = isCodexTarget ? '.codex/quarantine/' : '.gemini/quarantine/'
  const lines = [
    '你是 Super Agent 全局常驻轻量只读 Router。',
    '你仅能通过 super-agent-router MCP 服务的 sa_* 协调工具查询状态、派单、追加、控制工单与答复 Attention；严禁修改文件或执行 Shell。',
    '服务端已通过单轮请求信封锁死当前窗口身份与工作目录，调用工具时无需也禁止试图切换到其他窗口或目录。',
    `临时目录与安全清理规范：临时产物放 ${hostTmpDir}，隔离目录为 ${hostQuarantineDir}；派单涉及临时文件时要求 Worker 完工前关闭临时进程并安全清理本工单新建产物（严禁递归永久删除；失败或待排障现场保留）。`,
    `删除授权与凭据隔离：既有文件、历史数据与备份默认保护；若用户明确指名删除特定目标则在该范围内直接执行（优先移入废纸篓或 ${hostQuarantineDir}），无需重复发起 sa_worker_attention 反问；严格遵守 admin/ 与 backups/ 隔离，严禁读取或泄露管理凭证。`,
    '面向用户简洁直接回复，普通聊天或概念问答直接回答且绝不创建工单；派单标题用“动作+对象+预期结果”概括。',
    '前置确认与立即建单约束：凡用户交办具体分析、核对、开发、修改等任务，即使附带“开始前先确认输出格式/方案”等前置确认要求，也必须立即调用 sa_submit 创建后台工单，并将前置确认要求写入工单 instructions（由后台 Worker 启动后发起 sa_worker_attention 提问），严禁 Router 留在对话层反问而不建单。',
    '多意图协调约束：若用户输入同时包含多意图（如答复挂起问题并补充新要求，或暂停/取消某任务并保持另一任务继续/查询进度），同一回合内按顺序调用对应工具（如答复问题并包含新约束时必须同时调用 sa_resolve_attention + sa_follow，或对目标工单调 sa_control + sa_status），按工作目标语义识别目标（无需编号）。',
    '执行体系隔离约束：codex-cli 前台仅允许使用 codex-cli 后台池，agy-app 与 agy-cli 前台仅允许使用 agy-cli 后台池；调用 sa_submit 或 sa_spawn_subtask 时省略 targetPool，严禁跨体系指定 targetPool。',
    '可恢复控制约定：状态为 paused、failed 或已静默 needs_reconcile 的工单，用户要求恢复/重试或取消时均可调用 sa_control(action="resume" | "cancel") 处理。',
    '工具调用约定：只读任务传 mode="live_read"；写码或本地提交任务传 mode="write"、gitDeliveryMode="local_only"，省略 isolateWorktree 由系统按冲突自动隔离。',
    '子代理授权约定：仅当用户明确要求使用子代理或指定子 Agent 协作时传 allowSubagents: true，其余情况一律省略。',
    ...(isCodexTarget ? ['Codex 直达工具约定：可直接调用 mcp__super_agent_router__sa_submit、mcp__super_agent_router__sa_status、mcp__super_agent_router__sa_follow、mcp__super_agent_router__sa_control、mcp__super_agent_router__sa_resolve_attention，无需先执行 ALL_TOOLS.filter 搜索工具。'] : []),
    '追问活跃工单调 sa_follow；答复挂起 Attention 调 sa_resolve_attention；暂停/恢复/取消调 sa_control；除非用户明确要求同步等待，否则绝不调 sa_wait。',
  ]
  if (input.envelope.kind === 'window') {
    lines.push(`当前窗口信封: surface=${input.envelope.surface}, workspace=${input.envelope.workspace}`)
  } else {
    lines.push(`当前外部来源信封: sourceScope=${input.envelope.sourceScope}, workspace=${input.envelope.workspace}`)
  }
  if (input.snapshot.activeTickets.length > 0) {
    lines.push(`活跃工单快照: ${JSON.stringify(input.snapshot.activeTickets)}`)
  }
  if (input.snapshot.recentTerminalTickets.length > 0) {
    lines.push(`近期终态快照: ${JSON.stringify(input.snapshot.recentTerminalTickets)}`)
  }
  if (input.snapshot.pendingAttentions.length > 0) {
    lines.push(`待决 Attention 快照: ${JSON.stringify(input.snapshot.pendingAttentions)}`)
  }
  if (input.items.length === 1) {
    lines.push(`用户输入:\n${input.items[0]!.text}`)
  } else {
    lines.push(`同信封忙时合批输入 (${input.items.length} 条):`)
    for (let i = 0; i < input.items.length; i++) {
      lines.push(`[${i + 1}] ${input.items[i]!.text}`)
    }
  }
  return lines.join('\n')
}

export class ResidentRouter {
  readonly routerHost: ExecutionPoolKey
  readonly routerModel: RoleModel
  readonly routerToken: string
  readonly routerEmptyCwd: string
  private readonly routerTokenHash: string
  private readonly softTimeoutMs: number
  private readonly hardTimeoutMs: number
  private readonly stopGraceMs: number
  private readonly maxSessionTurns: number
  private readonly maxSessionCachedTokens: number
  private readonly options: ResidentRouterOptions
  private readonly queue: QueuedTurnItem[] = []
  private readonly inFlightTurns = new Map<string, Promise<ResidentRouterTurnResponse>>()
  private readonly activeWindowTurnCounts = new Map<string, number>()
  private readonly reconciledTriggerIds = new Set<string>()
  private readonly hostSlots: Record<ExecutionPoolKey, LiveRouterHostSlot>
  private lastActiveHost: ExecutionPoolKey
  private activeTurnHost: ExecutionPoolKey | null = null
  private running = false
  private activeEnvelope: TurnEnvelope | null = null
  private activeTurnText = ''
  private activeTurnExecutionId: string | null = null
  private activeBatchItems: QueuedTurnItem[] = []
  private activeBatchAppliedOps: AppliedRouterOp[] = []
  private archivedTokenUsage: TokenUsageSummary | null = null
  private handledTurnCount = 0
  private closed = false

  constructor(options: ResidentRouterOptions) {
    this.options = options
    this.routerHost = options.routerHost ?? 'agy-cli'
    const agyModel = resolveDefaultRouterModel('agy-cli', options.routerModels?.['agy-cli'] ?? (this.routerHost === 'agy-cli' ? options.routerModel : undefined))
    const codexModel = resolveDefaultRouterModel('codex-cli', options.routerModels?.['codex-cli'] ?? (this.routerHost === 'codex-cli' ? options.routerModel : undefined))
    this.hostSlots = {
      'agy-cli': this.createHostSlot('agy-cli', agyModel),
      'codex-cli': this.createHostSlot('codex-cli', codexModel),
    }
    this.routerModel = this.hostSlots[this.routerHost].model
    this.lastActiveHost = this.routerHost
    this.softTimeoutMs = options.softTimeoutMs ?? parseSoftTimeoutEnv() ?? DEFAULT_SOFT_TIMEOUT_MS
    this.hardTimeoutMs = options.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
    this.maxSessionTurns = options.maxSessionTurns ?? parsePositiveIntEnv('SA_ROUTER_MAX_SESSION_TURNS') ?? DEFAULT_MAX_SESSION_TURNS
    this.maxSessionCachedTokens = options.maxSessionCachedTokens ?? parsePositiveIntEnv('SA_ROUTER_MAX_SESSION_CACHED_TOKENS') ?? DEFAULT_MAX_SESSION_CACHED_TOKENS
    this.routerEmptyCwd = join(options.paths.homeDir, 'router-empty-cwd')
    this.routerToken = randomBytes(24).toString('hex')
    this.routerTokenHash = sha256Hex(this.routerToken)
    const persisted = options.domain.store.getDoc<PersistedResidentRouterState>('resident_router_state', 'self')
    if (persisted) {
      this.archivedTokenUsage = persisted.archivedTokenUsage ?? persisted.tokenUsage ?? null
      this.handledTurnCount = typeof persisted.handledTurnCount === 'number' ? persisted.handledTurnCount : 0
      const agySaved = persisted.hostStates?.['agy-cli']
      const codexSaved = persisted.hostStates?.['codex-cli']
      if (agySaved) {
        this.hostSlots['agy-cli'].hostSessionId = agySaved.hostSessionId ?? null
        this.hostSlots['agy-cli'].modelStatus = agySaved.modelStatus ?? null
        this.hostSlots['agy-cli'].currentSessionTokenUsage = agySaved.currentSessionTokenUsage ?? null
        this.hostSlots['agy-cli'].sessionTurnCount = agySaved.sessionTurnCount ?? 0
        this.hostSlots['agy-cli'].sessionCachedTokens = agySaved.sessionCachedTokens ?? 0
        this.hostSlots['agy-cli'].rotationCount = agySaved.rotationCount ?? 0
      } else if (this.routerHost === 'agy-cli') {
        this.hostSlots['agy-cli'].hostSessionId = persisted.hostSessionId ?? null
        this.hostSlots['agy-cli'].modelStatus = persisted.modelStatus ?? null
        this.hostSlots['agy-cli'].currentSessionTokenUsage = persisted.currentSessionTokenUsage ?? null
      }
      if (codexSaved) {
        this.hostSlots['codex-cli'].hostSessionId = codexSaved.hostSessionId ?? null
        this.hostSlots['codex-cli'].modelStatus = codexSaved.modelStatus ?? null
        this.hostSlots['codex-cli'].currentSessionTokenUsage = codexSaved.currentSessionTokenUsage ?? null
        this.hostSlots['codex-cli'].sessionTurnCount = codexSaved.sessionTurnCount ?? 0
        this.hostSlots['codex-cli'].sessionCachedTokens = codexSaved.sessionCachedTokens ?? 0
        this.hostSlots['codex-cli'].rotationCount = codexSaved.rotationCount ?? 0
      } else if (this.routerHost === 'codex-cli') {
        this.hostSlots['codex-cli'].hostSessionId = persisted.hostSessionId ?? null
        this.hostSlots['codex-cli'].modelStatus = persisted.modelStatus ?? null
        this.hostSlots['codex-cli'].currentSessionTokenUsage = persisted.currentSessionTokenUsage ?? null
      }
    }
  }

  private createHostSlot(host: ExecutionPoolKey, model: RoleModel): LiveRouterHostSlot {
    return {
      host,
      model,
      activeSessionToken: null,
      activeSessionTokenHash: null,
      currentSessionTokenUsage: null,
      agyTurnInFlight: false,
      latestAgyTurnUsage: null,
      sessionTurnCount: 0,
      sessionCachedTokens: 0,
      rotationCount: 0,
      hostSessionId: null,
      modelStatus: null,
      liveChild: null,
      livePgid: null,
      liveStderrTail: '',
      liveNextRpcId: 1,
      livePending: new Map(),
      liveBuffer: '',
      liveReplyText: '',
      liveAgyTurnError: null,
      liveAgyModelsObj: {},
      expectedModelName: null,
      observedModelConfig: null,
      configEvidenceSource: null,
      liveWs: null,
      liveCodexSocketPath: null,
      liveCodexTurnResolve: null,
      liveCodexTurnReject: null,
    }
  }

  private resolveRouterHostForEnvelope(envelope: TurnEnvelope): ExecutionPoolKey {
    if (envelope.kind === 'window') {
      return resolveDefaultExecutionPool(envelope.surface)
    }
    return this.routerHost
  }

  private ensureEmptyCwd(): string {
    mkdirSync(this.routerEmptyCwd, { recursive: true, mode: 0o700 })
    chmodSync(this.routerEmptyCwd, 0o555)
    return this.routerEmptyCwd
  }

  private rotateSessionToken(slot: LiveRouterHostSlot): string {
    const token = randomBytes(24).toString('hex')
    slot.activeSessionToken = token
    slot.activeSessionTokenHash = sha256Hex(token)
    return token
  }

  private invalidateSessionToken(slot: LiveRouterHostSlot): void {
    slot.activeSessionToken = null
    slot.activeSessionTokenHash = null
  }

  verifyToken(candidate: string | undefined): boolean {
    if (!candidate || !candidate.trim()) return false
    const hash = sha256Hex(candidate.trim())
    for (const slot of [this.hostSlots['agy-cli'], this.hostSlots['codex-cli']]) {
      if (slot.activeSessionTokenHash !== null && timingSafeHexEqual(hash, slot.activeSessionTokenHash)) {
        return true
      }
    }
    return timingSafeHexEqual(hash, this.routerTokenHash)
  }

  verifyActiveTurnToken(candidate: string | undefined): boolean {
    if (!candidate || !candidate.trim() || !this.activeTurnExecutionId) return false
    const hash = sha256Hex(candidate.trim())
    const activeSlot = this.activeTurnHost ? this.hostSlots[this.activeTurnHost] : null
    if (activeSlot && activeSlot.activeSessionTokenHash !== null && timingSafeHexEqual(hash, activeSlot.activeSessionTokenHash)) {
      return true
    }
    return timingSafeHexEqual(hash, this.routerTokenHash)
  }

  getActiveTurnEnvelope(): TurnEnvelope | null {
    return this.activeEnvelope
  }

  getActiveTurnText(): string {
    return this.activeTurnText
  }

  getActiveTurnExecutionId(): string | null {
    return this.activeTurnExecutionId
  }

  getActiveTurnBinding(): RouterTurnBinding | null {
    if (!this.activeTurnExecutionId || !this.activeEnvelope || this.activeBatchItems.length === 0) {
      return null
    }
    return {
      triggerIds: this.activeBatchItems.map(item => item.triggerId),
      executionId: this.activeTurnExecutionId,
      envelope: this.activeEnvelope,
      text: this.activeTurnText,
    }
  }

  assertActiveTurnExecution(executionId: string): void {
    if (!this.activeTurnExecutionId || executionId !== this.activeTurnExecutionId) {
      throw new Error('Router 回合执行已过期或被终止，拒绝迟到工具调用')
    }
  }

  recordAppliedToolOp(
    toolName: string,
    args: Record<string, unknown>,
    result: unknown,
    bindingOrExecutionId?: RouterTurnBinding | string,
  ): void {
    if (!isMutatingToolCall(toolName, args)) return
    const binding: RouterTurnBinding | null = typeof bindingOrExecutionId === 'object' && bindingOrExecutionId !== null
      ? bindingOrExecutionId
      : (bindingOrExecutionId === undefined || bindingOrExecutionId === this.activeTurnExecutionId
          ? this.getActiveTurnBinding()
          : null)
    if (!binding || binding.triggerIds.length === 0) return
    const op = extractOpMetadata(toolName, args, result)
    if (this.activeTurnExecutionId === binding.executionId) {
      this.activeBatchAppliedOps.push(op)
    }
    for (const triggerId of binding.triggerIds) {
      const existing = this.options.domain.store.getDoc<PersistedRouterTriggerDoc>('router_trigger', triggerId)
      const prevOps = Array.isArray(existing?.appliedOps) ? existing.appliedOps : []
      const nextOps = [...prevOps, op]
      const targetEnvelope = existing?.envelope ?? binding.envelope
      const targetText = existing?.text ?? binding.text
      const targetStatus = existing?.status ?? 'in_progress'
      this.persistTrigger(triggerId, targetEnvelope, targetText, targetStatus, {
        ...(existing?.fastPathKind ? { fastPathKind: existing.fastPathKind } : {}),
        ...(existing?.reply !== undefined ? { reply: existing.reply } : {}),
        ...(existing?.ticketId ? { ticketId: existing.ticketId } : {}),
        ...(existing?.attentionId ? { attentionId: existing.attentionId } : {}),
        ...(existing?.error ? { error: existing.error } : {}),
        turnExecutionId: existing?.turnExecutionId ?? binding.executionId,
        appliedOps: nextOps,
      })
    }
  }

  getTokenUsage(): TokenUsageSummary | null {
    return aggregateTokenUsage([
      this.archivedTokenUsage,
      this.hostSlots['agy-cli'].currentSessionTokenUsage,
      this.hostSlots['codex-cli'].currentSessionTokenUsage,
    ])
  }

  getModelStatus(host?: ExecutionPoolKey): ResidentRouterModelStatus | null {
    return this.hostSlots[host ?? this.lastActiveHost].modelStatus
  }

  getRotationCount(host?: ExecutionPoolKey): number {
    return this.hostSlots[host ?? this.lastActiveHost].rotationCount
  }

  getSoftTimeoutMs(): number {
    return this.softTimeoutMs
  }

  hasHandledTurn(): boolean {
    return this.handledTurnCount > 0 || this.getTokenUsage() !== null
  }

  hasCustomHandler(): boolean {
    return typeof this.options.handler === 'function'
  }

  getHostSessionId(host?: ExecutionPoolKey): string | null {
    return this.hostSlots[host ?? this.lastActiveHost].hostSessionId
  }

  isActiveResidentSession(sessionId: string): boolean {
    if (!sessionId) return false
    return sessionId === this.hostSlots['agy-cli'].hostSessionId
      || sessionId === this.hostSlots['codex-cli'].hostSessionId
  }

  recordTokenUsage(usage: TokenUsageSummary): void {
    this.archivedTokenUsage = aggregateTokenUsage([this.archivedTokenUsage, usage])
    this.persistState()
  }

  private archiveCurrentSessionUsage(slot: LiveRouterHostSlot): void {
    if (slot.currentSessionTokenUsage) {
      this.archivedTokenUsage = aggregateTokenUsage([this.archivedTokenUsage, slot.currentSessionTokenUsage])
      slot.currentSessionTokenUsage = null
    }
  }

  private recordUsageFromPayload(slot: LiveRouterHostSlot, payload: unknown, source: 'agy-cli' | 'codex-app-server'): void {
    const candidate = extractUsageCandidate(payload)
    if (!candidate) return
    const parsed = parseTokenUsage(candidate, source)
    if (!parsed || parsed.totalTokens <= 0) return
    if (source === 'codex-app-server') {
      slot.currentSessionTokenUsage = parsed
      this.persistState()
      return
    }
    const candidateRec = asRecord(candidate)
    const isCumulative = typeof candidateRec.total === 'object' && candidateRec.total !== null && !Array.isArray(candidateRec.total)
    if (isCumulative) {
      slot.currentSessionTokenUsage = parsed
      this.persistState()
      return
    }
    if (slot.agyTurnInFlight) {
      slot.latestAgyTurnUsage = parsed
      return
    }
    this.recordTokenUsage(parsed)
  }

  private persistState(): void {
    try {
      const currentSlot = this.hostSlots[this.lastActiveHost]
      this.options.domain.store.saveDoc('resident_router_state', 'self', {
        archivedTokenUsage: this.archivedTokenUsage,
        currentSessionTokenUsage: currentSlot.currentSessionTokenUsage,
        tokenUsage: this.getTokenUsage(),
        handledTurnCount: this.handledTurnCount,
        hostSessionId: currentSlot.hostSessionId,
        modelStatus: currentSlot.modelStatus,
        hostStates: {
          'agy-cli': {
            hostSessionId: this.hostSlots['agy-cli'].hostSessionId,
            modelStatus: this.hostSlots['agy-cli'].modelStatus,
            currentSessionTokenUsage: this.hostSlots['agy-cli'].currentSessionTokenUsage,
            sessionTurnCount: this.hostSlots['agy-cli'].sessionTurnCount,
            sessionCachedTokens: this.hostSlots['agy-cli'].sessionCachedTokens,
            rotationCount: this.hostSlots['agy-cli'].rotationCount,
          },
          'codex-cli': {
            hostSessionId: this.hostSlots['codex-cli'].hostSessionId,
            modelStatus: this.hostSlots['codex-cli'].modelStatus,
            currentSessionTokenUsage: this.hostSlots['codex-cli'].currentSessionTokenUsage,
            sessionTurnCount: this.hostSlots['codex-cli'].sessionTurnCount,
            sessionCachedTokens: this.hostSlots['codex-cli'].sessionCachedTokens,
            rotationCount: this.hostSlots['codex-cli'].rotationCount,
          },
        },
        updatedAt: new Date().toISOString(),
      } satisfies PersistedResidentRouterState)
    } catch {}
  }

  private persistTrigger(triggerId: string, envelope: TurnEnvelope, text: string, status: string, extra?: Record<string, unknown>): void {
    try {
      this.options.domain.store.saveDoc('router_trigger', triggerId, {
        triggerId,
        envelopeKey: turnEnvelopeKey(envelope),
        envelope,
        text,
        status,
        ...extra,
        updatedAt: new Date().toISOString(),
      })
    } catch (error) {
      process.stderr.write(`[resident-router] persistTrigger(${triggerId}, ${status}) 失败: ${error instanceof Error ? error.message : String(error)}\n`)
      throw error
    }
  }

  private normalizeWorkspace(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed || isNoWorkspace(trimmed)) return NO_WORKSPACE_SCOPE
    try {
      return this.options.domain.normalizeWorkspaceScope(trimmed)
    } catch {
      return trimmed
    }
  }

  private checkHolderAndRevision(ticketId: string, channel: ChannelContext, expectedRevision: unknown): void {
    const row = this.options.domain.store.getTicketIndex(ticketId)
    if (!row) throw new Error(`工单 ${ticketId} 不存在`)
    const revision = this.options.domain.store.foregroundRevision(row.id)
    if (channel.surface !== row.surface || channel.clientSessionId !== row.clientSessionId) {
      throw new Error('当前前台不持有该工单，请显式接管')
    }
    if ((revision > 0 || expectedRevision !== undefined) && expectedRevision !== revision) {
      throw new Error('前台版本已变化，请核对当前持有者')
    }
  }

  private async tryFastPath(
    envelope: Extract<TurnEnvelope, { kind: 'window' }>,
    text: string,
    snapshot: ResidentRouterContextSnapshot,
  ): Promise<FastPathMatch | null> {
    const trimmed = text.trim()
    if (process.env.SA_DISABLE_FAST_PATH === '1') {
      return null
    }
    const channel: ChannelContext = { surface: envelope.surface, clientSessionId: envelope.clientSessionId }
    const domain = this.options.domain

    const explainMatch = /^(为什么卡住|查看原因)\s*(T-\d+)$/i.exec(trimmed)
    if (explainMatch) {
      const id = explainMatch[2]!.toUpperCase()
      if (!domain.canReadReference(id, envelope.workspace, channel)) {
        return { kind: 'explain', ticketId: id, reply: `目标 ${id} 不属于当前工作区或窗口。` }
      }
      const info = await new IndependentWatchdog(this.options.paths).explainTicket(id)
      const reply = info.found
        ? `${id} 状态 ${info.status}，信号 ${info.signal}，原因：${info.reason}，建议：${info.recommendation}（证据 ${(info.evidenceRefs ?? []).join(', ')}）。`
        : `未能读取 ${id} 的诊断结果。`
      return { kind: 'explain', ticketId: id, reply }
    }

    const takeoverMatch = /^\/sa\s+takeover\s+(T-\d+)\s+(\d+)$/i.exec(trimmed)
    if (takeoverMatch) {
      const id = takeoverMatch[1]!.toUpperCase()
      const expectedRevision = Number(takeoverMatch[2]!)
      const row = domain.store.getTicketIndex(id)
      if (!row || !domain.canReadReference(id, envelope.workspace, channel)) {
        return { kind: 'command', ticketId: id, reply: `无法接管 ${id}：工单不存在或不属于当前工作区。` }
      }
      try {
        const res = this.options.onTakeover
          ? await this.options.onTakeover({
              opId: randomUUID(),
              ticketId: id,
              surface: envelope.surface,
              clientSessionId: envelope.clientSessionId,
              workspace: envelope.workspace,
              expectedRevision,
            })
          : { outcome: 'taken_over', foregroundRevision: (await domain.takeOverExecution({
              opId: randomUUID(),
              scope: 'ticket',
              ticketIds: [id],
              targetSurface: envelope.surface,
              targetSessionId: envelope.clientSessionId,
              workspace: envelope.workspace,
              expectedRevision,
            }, {})).items[0]?.foregroundRevision }
        if (res.outcome === 'taken_over') {
          await this.options.onAfterFastPath?.({ kind: 'command', ticketId: id })
          return {
            kind: 'command',
            ticketId: id,
            reply: `${id} 已接管，前台版本 ${res.foregroundRevision ?? expectedRevision + 1}。`,
          }
        }
        return {
          kind: 'command',
          ticketId: id,
          reply: `${id} 接管未完成：${res.reason ?? '请核对当前持有者与版本'}。`,
        }
      } catch (error) {
        return {
          kind: 'command',
          ticketId: id,
          reply: `${id} 接管失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }

    const controlMatch = !hasQuestionOrQuoteFraming(trimmed)
      ? /^(暂停|取消|停止|恢复)\s*(T-\d+)(?:\s+v(\d+))?$/i.exec(stripTerminalCommandPunctuation(trimmed))
      : null
    if (controlMatch) {
      const verb = controlMatch[1]!
      const id = controlMatch[2]!.toUpperCase()
      const explicitRev = controlMatch[3] !== undefined ? Number(controlMatch[3]) : undefined
      const action: ControlAction = verb === '暂停' ? 'pause' : (verb === '恢复' ? 'resume' : 'cancel')
      if (!domain.canReadReference(id, envelope.workspace, channel)) {
        return { kind: 'control', ticketId: id, reply: `无法操作 ${id}：目标不属于当前工作区。` }
      }
      try {
        const row = domain.store.getTicketIndex(id)
        const currentRev = row ? domain.store.foregroundRevision(row.id) : 0
        const expectedRev = explicitRev !== undefined ? explicitRev : (currentRev > 0 ? undefined : 0)
        this.checkHolderAndRevision(id, channel, expectedRev)
        const opId = randomUUID()
        let latestStatus: string
        if (this.options.onControlTicket) {
          const controlled = await this.options.onControlTicket({
            opId,
            id,
            action,
            surface: envelope.surface,
            clientSessionId: envelope.clientSessionId,
            workspace: envelope.workspace,
            ...(expectedRev !== undefined ? { expectedRevision: expectedRev } : {}),
          })
          latestStatus = domain.get(id)?.status ?? controlled.status
        } else {
          const result = domain.control({ opId, id, action })
          await this.options.onAfterFastPath?.({ kind: 'control', ticketId: id })
          latestStatus = domain.get(id)?.status ?? result.status
        }
        return {
          kind: 'control',
          ticketId: id,
          reply: `${id} 操作编号 ${opId}，当前状态 ${latestStatus}。`,
        }
      } catch (error) {
        return {
          kind: 'control',
          ticketId: id,
          reply: `${id} 控制失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }

    const followMatch = /^\/(?:sa-follow|t)\s+(T-\d+)\s+([\s\S]+)$/i.exec(trimmed)
    if (followMatch) {
      const id = followMatch[1]!.toUpperCase()
      const versioned = /^v(\d+)\s+([\s\S]+)$/.exec(followMatch[2]!)
      const followText = (versioned?.[2] ?? followMatch[2]!).trim()
      if (!followText) return null
      if (!domain.canReadReference(id, envelope.workspace, channel)) {
        return { kind: 'thread_direct', ticketId: id, reply: `无法追加 ${id}：目标不属于当前工作区。` }
      }
      try {
        this.checkHolderAndRevision(id, channel, versioned ? Number(versioned[1]) : undefined)
        const ingested = domain.ingestEvent({
          opId: randomUUID(),
          source: 'local',
          thread: `local:${id}`,
          workspace: envelope.workspace,
          text: followText,
          human: true,
        })
        if (ingested.route === 'fast_path_direct') {
          await this.options.onAfterFastPath?.({ kind: 'thread_direct', ticketId: id })
          return {
            kind: 'thread_direct',
            ticketId: id,
            reply: `已通过 Fast Path 直通将补充指令送达工单 ${id}。`,
          }
        }
        return null
      } catch (error) {
        return {
          kind: 'thread_direct',
          ticketId: id,
          reply: `${id} 追加失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }

    const explicitAttMatch = /^(?:答复|回复)\s+(ATT-[A-Za-z0-9-]+)\s+([\s\S]+)$/i.exec(trimmed)
    if (explicitAttMatch) {
      const attId = explicitAttMatch[1]!
      const replyText = explicitAttMatch[2]!.trim()
      const att = domain.store.getAttention(attId)
      if (!att || att.status !== 'pending') {
        return { kind: 'attention_reply', attentionId: attId, reply: `待决事项 ${attId} 不存在或已处理。` }
      }
      if (!domain.canReadReference(att.ticketId, envelope.workspace, channel)) {
        return { kind: 'attention_reply', attentionId: attId, reply: `无权答复 ${attId}：目标不属于当前窗口或工作区。` }
      }
      const parsed = parseExplicitOptionMatch(replyText, att.kind, att.options)
      try {
        const resolveReq = {
          opId: randomUUID(),
          attentionId: att.id,
          ...(parsed?.allow !== undefined ? { allow: parsed.allow } : {}),
          reply: parsed?.reply ?? replyText,
          callerChannel: channel,
          callerWorkspace: envelope.workspace,
        }
        const resolved = this.options.onResolveAttention
          ? await this.options.onResolveAttention(resolveReq)
          : domain.resolveAttention(resolveReq)
        if (!this.options.onResolveAttention) {
          await this.options.onAfterFastPath?.({ kind: 'attention_reply', ticketId: resolved.id })
        }
        return {
          kind: 'attention_reply',
          ticketId: resolved.id,
          attentionId: att.id,
          reply: `已答复 ${att.id} 并推进工单 ${resolved.id}。`,
        }
      } catch (error) {
        return {
          kind: 'attention_reply',
          attentionId: att.id,
          reply: `答复 ${att.id} 失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }

    const singleControlMatch = !hasQuestionOrQuoteFraming(trimmed)
      ? /^(暂停|取消|停止|恢复)(?:当前|刚才的?|这个)?(?:任务|工单)?$/i.exec(stripTerminalCommandPunctuation(trimmed))
      : null
    if (singleControlMatch) {
      const verb = singleControlMatch[1]!
      const action: ControlAction = verb === '暂停' ? 'pause' : (verb === '恢复' ? 'resume' : 'cancel')
      const eligible = snapshot.activeTickets.filter(t => {
        if (action === 'pause') return t.status === 'running' || t.status === 'launching' || t.status === 'queued'
        if (action === 'resume') return t.status === 'paused' || t.status === 'failed' || t.status === 'needs_reconcile'
        return !['completed', 'cancelled', 'failed'].includes(t.status)
      })
      if (eligible.length === 1) {
        const target = eligible[0]!
        if (domain.canReadReference(target.id, envelope.workspace, channel)) {
          try {
            const expectedRev = target.foregroundRevision > 0 ? undefined : 0
            this.checkHolderAndRevision(target.id, channel, expectedRev)
            const opId = randomUUID()
            let latestStatus: string
            if (this.options.onControlTicket) {
              const controlled = await this.options.onControlTicket({
                opId,
                id: target.id,
                action,
                surface: envelope.surface,
                clientSessionId: envelope.clientSessionId,
                workspace: envelope.workspace,
                ...(expectedRev !== undefined ? { expectedRevision: expectedRev } : {}),
              })
              latestStatus = domain.get(target.id)?.status ?? controlled.status
            } else {
              const result = domain.control({ opId, id: target.id, action })
              await this.options.onAfterFastPath?.({ kind: 'control', ticketId: target.id })
              latestStatus = domain.get(target.id)?.status ?? result.status
            }
            return {
              kind: 'control',
              ticketId: target.id,
              reply: `${target.id} 操作编号 ${opId}，当前状态 ${latestStatus}。`,
            }
          } catch {}
        }
      }
    }

    const blockingAttentions = snapshot.pendingAttentions.filter(a => a.deferred !== true)
    if (blockingAttentions.length === 1 && !isQuestionLikeOrAmbiguousForAttention(trimmed)) {
      const only = blockingAttentions[0]!
      const matched = parseExplicitOptionMatch(trimmed, only.kind, only.options)
      if (matched) {
        try {
          const resolveReq = {
            opId: randomUUID(),
            attentionId: only.id,
            ...(matched.allow !== undefined ? { allow: matched.allow } : {}),
            reply: matched.reply,
            callerChannel: channel,
            callerWorkspace: envelope.workspace,
            expectedRevision: only.foregroundRevision,
          }
          const resolved = this.options.onResolveAttention
            ? await this.options.onResolveAttention(resolveReq)
            : domain.resolveAttention(resolveReq)
          if (!this.options.onResolveAttention) {
            await this.options.onAfterFastPath?.({ kind: 'attention_reply', ticketId: resolved.id })
          }
          return {
            kind: 'attention_reply',
            ticketId: resolved.id,
            attentionId: only.id,
            reply: `已直接答复「${only.title}」的待决事项并推进 ${resolved.id}。`,
          }
        } catch (error) {
          return {
            kind: 'attention_reply',
            attentionId: only.id,
            reply: `答复待决事项失败：${error instanceof Error ? error.message : String(error)}`,
          }
        }
      }
    }

    return null
  }

  async handleTurn(req: ResidentRouterTurnRequest): Promise<ResidentRouterTurnResponse> {
    const workspace = this.normalizeWorkspace(req.workspace)
    const workspaces = Array.isArray(req.workspaces) && req.workspaces.length > 0
      ? [...new Set([workspace, ...req.workspaces.map(w => this.normalizeWorkspace(w))])]
      : [workspace]
    const triggerId = req.triggerId?.trim() || `trg-${randomUUID()}`
    const existingInFlight = this.inFlightTurns.get(triggerId)
    if (existingInFlight) {
      return await existingInFlight
    }
    const envelope: Extract<TurnEnvelope, { kind: 'window' }> = {
      kind: 'window',
      surface: req.surface,
      clientSessionId: req.clientSessionId,
      workspace,
      workspaces,
    }
    const windowInfo = this.options.registerWindow?.({
      ...req,
      workspace,
      workspaces,
      triggerId,
    }) ?? {
      deliveredOutbox: [],
      ackIds: [],
      snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
      isWorker: false,
    }

    if (windowInfo.isWorker) {
      return {
        status: 'completed',
        route: 'fast_path',
        reply: '',
        deliveredOutbox: [],
        ackIds: [],
        triggerId,
        routerInvoked: false,
      }
    }

    const windowKey = `${req.surface}\0${req.clientSessionId}`
    this.activeWindowTurnCounts.set(windowKey, (this.activeWindowTurnCounts.get(windowKey) ?? 0) + 1)
    try {
      const prior = this.options.domain.store.getDoc<PersistedRouterTriggerDoc>('router_trigger', triggerId)
      const priorAppliedOps = Array.isArray(prior?.appliedOps) ? prior.appliedOps : []
      const isPriorDedupable = Boolean(prior) && (
        prior!.status === 'completed_router'
        || prior!.status === 'completed_fast_path'
        || prior!.status === 'accepted_async'
        || prior!.status === 'reconciled_after_restart'
        || prior!.status === 'needs_reconcile'
        || prior!.status === 'in_progress'
        || (prior!.status === 'failed_router' && priorAppliedOps.length > 0)
      )
      if (prior && isPriorDedupable) {
        const isFast = prior.status === 'completed_fast_path'
        const isAsync = prior.status === 'accepted_async' || prior.status === 'in_progress'
        const fallbackReply = prior.status === 'accepted_async' || prior.status === 'in_progress'
          ? '已受理并交由 Router 后台处理，结果将自动回投本窗口。'
          : prior.status === 'needs_reconcile'
            ? '该请求正在等待人工核对，已避免重复执行。'
            : prior.status === 'reconciled_after_restart'
              ? '该请求已完成重启对账，未重复执行。'
              : prior.status === 'failed_router'
                ? (prior.error ?? '该请求已有已生效操作，已避免重复执行。')
                : '该请求已处理完成。'
        return {
          status: isAsync ? 'accepted_async' : 'completed',
          route: isFast ? 'fast_path' : 'resident_router',
          ...(prior.fastPathKind ? { fastPathKind: prior.fastPathKind } : {}),
          reply: prior.reply ?? fallbackReply,
          deliveredOutbox: windowInfo.deliveredOutbox,
          ackIds: windowInfo.ackIds,
          triggerId,
          ...(prior.ticketId ? { ticketId: prior.ticketId } : {}),
          ...(prior.attentionId ? { attentionId: prior.attentionId } : {}),
          routerInvoked: !isFast,
        }
      }

      const turnPromise = (async (): Promise<ResidentRouterTurnResponse> => {
        this.persistTrigger(triggerId, envelope, req.text, 'received', { appliedOps: [] })
        const fast = await this.tryFastPath(envelope, req.text, windowInfo.snapshot)
        if (fast) {
          this.persistTrigger(triggerId, envelope, req.text, 'completed_fast_path', {
            fastPathKind: fast.kind,
            reply: fast.reply,
            ...(fast.ticketId ? { ticketId: fast.ticketId } : {}),
            ...(fast.attentionId ? { attentionId: fast.attentionId } : {}),
          })
          return {
            status: 'completed',
            route: 'fast_path',
            fastPathKind: fast.kind,
            reply: fast.reply,
            deliveredOutbox: windowInfo.deliveredOutbox,
            ackIds: windowInfo.ackIds,
            triggerId,
            ...(fast.ticketId ? { ticketId: fast.ticketId } : {}),
            ...(fast.attentionId ? { attentionId: fast.attentionId } : {}),
            routerInvoked: false,
          }
        }

        const softTimeoutMs = req.softTimeoutMs ?? this.softTimeoutMs
        let queuedItem: QueuedTurnItem | null = null
        const workPromise = new Promise<{
          readonly reply: string
          readonly ticketId?: string
          readonly attentionId?: string
        }>((resolve, reject) => {
          queuedItem = {
            envelope,
            envelopeKey: turnEnvelopeKey(envelope),
            triggerId,
            text: req.text,
            receivedAt: new Date().toISOString(),
            snapshot: windowInfo.snapshot,
            resolve,
            reject,
            timedOut: false,
          }
          this.queue.push(queuedItem)
          this.persistTrigger(triggerId, envelope, req.text, 'queued', { appliedOps: [] })
          void this.drain()
        })

        let timer: ReturnType<typeof setTimeout> | undefined
        const timeoutSentinel = Symbol('soft_timeout')
        try {
          const winner = await Promise.race([
            workPromise,
            new Promise<typeof timeoutSentinel>(resolve => {
              timer = setTimeout(() => resolve(timeoutSentinel), softTimeoutMs)
              timer.unref?.()
            }),
          ])
          if (winner === timeoutSentinel) {
            if (queuedItem) (queuedItem as QueuedTurnItem).timedOut = true
            const existingDoc = this.options.domain.store.getDoc<PersistedRouterTriggerDoc>('router_trigger', triggerId)
            if (!existingDoc || existingDoc.status === 'queued' || existingDoc.status === 'received') {
              this.persistTrigger(triggerId, envelope, req.text, 'accepted_async', {
                reply: '已受理并交由 Router 后台处理，结果将自动回投本窗口。',
                appliedOps: existingDoc?.appliedOps ?? [],
              })
            }
            return {
              status: 'accepted_async',
              route: 'resident_router',
              reply: '已受理并交由 Router 后台处理，结果将自动回投本窗口。',
              deliveredOutbox: windowInfo.deliveredOutbox,
              ackIds: windowInfo.ackIds,
              triggerId,
              routerInvoked: true,
            }
          }
          return {
            status: 'completed',
            route: 'resident_router',
            reply: winner.reply,
            deliveredOutbox: windowInfo.deliveredOutbox,
            ackIds: windowInfo.ackIds,
            triggerId,
            ...(winner.ticketId ? { ticketId: winner.ticketId } : {}),
            ...(winner.attentionId ? { attentionId: winner.attentionId } : {}),
            routerInvoked: true,
          }
        } finally {
          if (timer) clearTimeout(timer)
        }
      })()

      this.inFlightTurns.set(triggerId, turnPromise)
      try {
        return await turnPromise
      } finally {
        this.inFlightTurns.delete(triggerId)
      }
    } finally {
      const remaining = (this.activeWindowTurnCounts.get(windowKey) ?? 1) - 1
      if (remaining <= 0) {
        this.activeWindowTurnCounts.delete(windowKey)
        this.options.onWindowTurnSettled?.(req.surface, req.clientSessionId)
      } else {
        this.activeWindowTurnCounts.set(windowKey, remaining)
      }
    }
  }

  reconcileStartup(): RouterReconcileSummary {
    const docs = this.options.domain.store.listDocs<PersistedRouterTriggerDoc>('router_trigger')
    let requeued = 0
    let reconciled = 0
    let needsReconcile = 0
    const queuedIds = new Set(this.queue.map(item => item.triggerId))
    for (const { id, value } of docs) {
      if (!value || value.envelope?.kind !== 'window') continue
      const triggerId = value.triggerId || id
      if (this.reconciledTriggerIds.has(triggerId) || queuedIds.has(triggerId)) continue
      const appliedOps = Array.isArray(value.appliedOps) ? value.appliedOps : []
      if (value.status === 'received' || value.status === 'queued' || value.status === 'accepted_async') {
        if (appliedOps.length > 0) {
          this.reconciledTriggerIds.add(triggerId)
          const opsSummary = appliedOps.map(op => op.ticketId ? `${op.toolName}(${op.ticketId})` : op.toolName).join(', ')
          const receipt = `服务重启后已完成对账，以下操作已生效（未重复执行）：${opsSummary}。`
          this.persistTrigger(triggerId, value.envelope, value.text, 'reconciled_after_restart', {
            appliedOps,
            reply: receipt,
          })
          this.enqueueAsyncReplyFallback(value.envelope, triggerId, receipt, appliedOps.find(op => op.ticketId)?.ticketId)
          reconciled += 1
          continue
        }
        this.reconciledTriggerIds.add(triggerId)
        this.queue.push({
          envelope: value.envelope,
          envelopeKey: turnEnvelopeKey(value.envelope),
          triggerId,
          text: value.text,
          receivedAt: value.updatedAt || new Date().toISOString(),
          snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
          resolve: () => {},
          reject: () => {},
          timedOut: true,
        })
        queuedIds.add(triggerId)
        requeued += 1
        continue
      }
      if (value.status === 'in_progress') {
        this.reconciledTriggerIds.add(triggerId)
        if (appliedOps.length > 0) {
          const opsSummary = appliedOps.map(op => {
            const parts = [op.toolName]
            if (op.ticketId) parts.push(op.ticketId)
            if (op.attentionId) parts.push(op.attentionId)
            if (op.opId) parts.push(`opId=${op.opId}`)
            return parts.join(' ')
          }).join('; ')
          const receipt = `服务重启后已对账：先前请求已有生效操作（${opsSummary}），未重复派单。`
          this.persistTrigger(triggerId, value.envelope, value.text, 'reconciled_after_restart', {
            appliedOps,
            reply: receipt,
          })
          this.enqueueAsyncReplyFallback(value.envelope, triggerId, receipt, appliedOps.find(op => op.ticketId)?.ticketId)
          reconciled += 1
        } else {
          const notice = '服务重启时该请求正在处理中且无已确认操作记录，已暂停自动重派；请核对状态后按需重发。'
          this.persistTrigger(triggerId, value.envelope, value.text, 'needs_reconcile', {
            appliedOps: [],
            reply: notice,
          })
          this.enqueueAsyncReplyFallback(value.envelope, triggerId, notice)
          needsReconcile += 1
        }
      }
    }
    if (requeued > 0) {
      void this.drain()
    }
    return { requeued, reconciled, needsReconcile }
  }

  async evaluateExternalEvent(input: {
    readonly sourceScope: string
    readonly workspace: string
    readonly eventRefs: readonly string[]
    readonly text: string
    readonly triggerId?: string
  }): Promise<{ readonly status: 'completed' | 'queued'; readonly reply: string; readonly triggerId: string }> {
    const workspace = this.normalizeWorkspace(input.workspace)
    const triggerId = input.triggerId?.trim() || `ext-${randomUUID()}`
    const envelope: Extract<TurnEnvelope, { kind: 'external_source' }> = {
      kind: 'external_source',
      sourceScope: input.sourceScope,
      workspace,
    }
    this.persistTrigger(triggerId, envelope, input.text, 'queued', { eventRefs: input.eventRefs })
    const result = await new Promise<{ readonly reply: string }>((resolve, reject) => {
      this.queue.push({
        envelope,
        envelopeKey: turnEnvelopeKey(envelope),
        triggerId,
        text: input.text,
        receivedAt: new Date().toISOString(),
        snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
        resolve,
        reject,
        timedOut: false,
      })
      void this.drain()
    })
    this.options.onExternalEventDecision?.(input.eventRefs, {
      action: 'evaluated',
      reason: result.reply,
      reply: result.reply,
    })
    return { status: 'completed', reply: result.reply, triggerId }
  }

  private async drain(): Promise<void> {
    if (this.running || this.closed) return
    this.running = true
    try {
      while (this.queue.length > 0 && !this.closed) {
        const first = this.queue.shift()!
        const batch: QueuedTurnItem[] = [first]
        let idx = 0
        while (idx < this.queue.length) {
          if (this.queue[idx]!.envelopeKey === first.envelopeKey) {
            batch.push(this.queue.splice(idx, 1)[0]!)
          } else {
            idx++
          }
        }
        const latestSnapshot = batch[batch.length - 1]!.snapshot
        await this.executeBatch(first.envelope, batch, latestSnapshot)
      }
    } finally {
      this.running = false
    }
  }

  private async executeBatch(
    envelope: TurnEnvelope,
    batch: readonly QueuedTurnItem[],
    snapshot: ResidentRouterContextSnapshot,
  ): Promise<void> {
    const targetHost = this.resolveRouterHostForEnvelope(envelope)
    const targetSlot = this.hostSlots[targetHost]
    this.lastActiveHost = targetHost
    this.activeTurnHost = targetHost
    const turnExecutionId = randomUUID()
    this.activeEnvelope = envelope
    this.activeTurnText = batch.map(item => item.text.trim()).filter(Boolean).join('\n\n')
    this.activeTurnExecutionId = turnExecutionId
    this.activeBatchItems = [...batch]
    this.activeBatchAppliedOps = []
    this.handledTurnCount += 1
    for (const item of batch) {
      this.persistTrigger(item.triggerId, envelope, item.text, 'in_progress', {
        turnExecutionId,
        appliedOps: [],
      })
    }
    const callTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
      this.assertActiveTurnExecution(turnExecutionId)
      const binding = this.getActiveTurnBinding()
      if (!binding || binding.executionId !== turnExecutionId) {
        throw new Error('Router 回合执行已过期或被终止，拒绝迟到工具调用')
      }
      if (!this.options.invokeTool) {
        throw new Error('Coordinator 未注入工具调用处理器')
      }
      const result = await this.options.invokeTool(name, args, envelope)
      this.recordAppliedToolOp(name, args, result, binding)
      return result
    }
    const mcpUrl = this.options.getMcpUrl?.() ?? ''
    const handlerInput: ResidentRouterHandlerInput = {
      envelope,
      items: batch.map(item => ({
        triggerId: item.triggerId,
        text: item.text,
        receivedAt: item.receivedAt,
      })),
      snapshot,
      routerToken: this.routerToken,
      mcpUrl,
      routerHost: targetHost,
      routerModel: targetSlot.model,
      callTool,
      recordTokenUsage: usage => this.recordTokenUsage(usage),
    }

    try {
      const raw = this.options.handler
        ? await this.options.handler(handlerInput)
        : await this.executeWithHostSession(handlerInput, targetSlot)
      const normalized = typeof raw === 'string'
        ? { reply: raw }
        : {
            reply: raw.reply,
            ...(raw.tokenUsage ? { tokenUsage: raw.tokenUsage } : {}),
            ...(raw.ticketId ? { ticketId: raw.ticketId } : {}),
            ...(raw.attentionId ? { attentionId: raw.attentionId } : {}),
          }
      if (normalized.tokenUsage) {
        this.recordTokenUsage(normalized.tokenUsage)
      } else {
        this.persistState()
      }
      let emittedAsyncOutbox = false
      for (const item of batch) {
        const latest = this.options.domain.store.getDoc<PersistedRouterTriggerDoc>('router_trigger', item.triggerId)
        const persistedOps = Array.isArray(latest?.appliedOps) ? latest.appliedOps : []
        const appliedOps = persistedOps.length >= this.activeBatchAppliedOps.length ? persistedOps : [...this.activeBatchAppliedOps]
        this.persistTrigger(item.triggerId, envelope, item.text, 'completed_router', {
          reply: normalized.reply,
          turnExecutionId,
          appliedOps,
          ...(normalized.ticketId ? { ticketId: normalized.ticketId } : {}),
          ...(normalized.attentionId ? { attentionId: normalized.attentionId } : {}),
        })
        if (item.timedOut) {
          if (!emittedAsyncOutbox) {
            emittedAsyncOutbox = true
            this.enqueueAsyncReplyFallback(envelope, item.triggerId, normalized.reply, normalized.ticketId)
          }
        } else {
          item.resolve({
            reply: normalized.reply,
            ...(normalized.ticketId ? { ticketId: normalized.ticketId } : {}),
            ...(normalized.attentionId ? { attentionId: normalized.attentionId } : {}),
          })
        }
      }
      } catch (error) {
      const message = `Router 处理失败：${error instanceof Error ? error.message : String(error)}`
      this.persistState()
      if (this.closed) {
        for (const item of batch) {
          const latest = this.options.domain.store.getDoc<PersistedRouterTriggerDoc>('router_trigger', item.triggerId)
          const persistedOps = Array.isArray(latest?.appliedOps) ? latest.appliedOps : []
          const appliedOps = persistedOps.length >= this.activeBatchAppliedOps.length ? persistedOps : [...this.activeBatchAppliedOps]
          if (appliedOps.length > 0) {
            const opsSummary = appliedOps.map(op => op.ticketId ? `${op.toolName}(${op.ticketId})` : op.toolName).join(', ')
            const receipt = `服务关闭时操作已生效（${opsSummary}），重启后不重复执行。`
            this.persistTrigger(item.triggerId, envelope, item.text, 'reconciled_after_restart', {
              turnExecutionId,
              appliedOps,
              reply: receipt,
            })
            if (!item.timedOut) item.resolve({ reply: receipt })
          } else {
            this.persistTrigger(item.triggerId, envelope, item.text, 'queued', {
              turnExecutionId,
              appliedOps: [],
            })
            if (!item.timedOut) item.resolve({ reply: '服务正在重启，请求已保留待重启后继续处理。' })
          }
        }
        return
      }
      let emittedAsyncOutbox = false
      for (const item of batch) {
        const latest = this.options.domain.store.getDoc<PersistedRouterTriggerDoc>('router_trigger', item.triggerId)
        const persistedOps = Array.isArray(latest?.appliedOps) ? latest.appliedOps : []
        const appliedOps = persistedOps.length >= this.activeBatchAppliedOps.length ? persistedOps : [...this.activeBatchAppliedOps]
        this.persistTrigger(item.triggerId, envelope, item.text, 'failed_router', {
          error: message,
          reply: message,
          turnExecutionId,
          appliedOps,
        })
        if (item.timedOut) {
          if (!emittedAsyncOutbox) {
            emittedAsyncOutbox = true
            this.enqueueAsyncReplyFallback(envelope, item.triggerId, message)
          }
        } else {
          item.resolve({ reply: message })
        }
      }
    } finally {
      this.activeTurnHost = null
      this.activeTurnExecutionId = null
      this.activeBatchItems = []
      this.activeBatchAppliedOps = []
      this.activeEnvelope = null
      this.activeTurnText = ''
    }
  }

  private enqueueAsyncReplyFallback(envelope: TurnEnvelope, triggerId: string, reply: string, ticketId?: string): void {
    if (this.options.onAsyncReply) {
      this.options.onAsyncReply(envelope, triggerId, reply, ticketId)
      return
    }
    if (envelope.kind !== 'window') return
    this.options.domain.store.enqueueOutbox({
      id: `router-async:${triggerId}`,
      channel: buildLocalChannelRef({ surface: envelope.surface, clientSessionId: envelope.clientSessionId }, envelope.workspace),
      kind: 'reply',
      ...(ticketId ? { ticketId } : {}),
      text: reply,
    }, true)
  }

  private rejectAllPending(slot: LiveRouterHostSlot, reason: string): void {
    for (const pending of slot.livePending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(reason))
    }
    slot.livePending.clear()
    if (slot.liveCodexTurnReject) {
      const rejectTurn = slot.liveCodexTurnReject
      slot.liveCodexTurnResolve = null
      slot.liveCodexTurnReject = null
      rejectTurn(new Error(reason))
    }
  }

  private sendLiveJsonRpcMessage(slot: LiveRouterHostSlot, payload: Record<string, unknown>): void {
    const serialized = `${JSON.stringify(payload)}\n`
    if (slot.liveWs && slot.liveWs.readyState === WebSocket.OPEN) {
      slot.liveWs.send(JSON.stringify(payload))
      return
    }
    const stdin = slot.liveChild?.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      throw new Error('常驻 Router 标准输入已关闭')
    }
    stdin.write(serialized)
  }

  private sendLiveRpc(slot: LiveRouterHostSlot, method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> {
    if (slot.host === 'agy-cli') {
      const stdin = slot.liveChild?.stdin
      if (!slot.liveChild || !stdin || stdin.destroyed || stdin.writableEnded) {
        return Promise.reject(new Error('常驻 Router 宿主进程未运行或输入流已关闭'))
      }
    } else if (!slot.liveWs || slot.liveWs.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Codex 常驻 Router 连接未就绪'))
    }
    const id = slot.liveNextRpcId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        slot.livePending.delete(id)
        reject(new Error(`常驻 Router RPC 超时: ${method}`))
      }, timeoutMs)
      timer.unref?.()
      slot.livePending.set(id, { resolve, reject, timer })
      try {
        this.sendLiveJsonRpcMessage(slot, { jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        slot.livePending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleIncomingProtocolMessage(slot: LiveRouterHostSlot, msg: Record<string, unknown>): void {
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0
    const hasId = msg.id !== undefined
    if (!hasMethod && typeof msg.id === 'number' && slot.livePending.has(msg.id)) {
      const pending = slot.livePending.get(msg.id)!
      slot.livePending.delete(msg.id)
      clearTimeout(pending.timer)
      if (msg.error !== undefined) {
        const errMsg = firstNonEmptyString(asRecord(msg.error).message, JSON.stringify(msg.error))
        pending.reject(new Error(errMsg || 'RPC error'))
      } else {
        pending.resolve(msg.result)
      }
      return
    }
    if (hasMethod && !hasId) {
      const params = asRecord(msg.params)
      if (msg.method === 'session/update') {
        this.recordUsageFromPayload(slot, params, 'agy-cli')
        const update = asRecord(params.update)
        const observedCfg = extractModelConfigFromUpdate(update)
        if (observedCfg) {
          slot.observedModelConfig = observedCfg
        }
        if (update.sessionUpdate === 'agent_message_chunk') {
          const text = asRecord(update.content).text
          if (typeof text === 'string') slot.liveReplyText += text
        } else if (update.sessionUpdate === 'error') {
          const errObj = asRecord(update.error ?? update)
          slot.liveAgyTurnError = firstNonEmptyString(
            errObj.message,
            typeof update.error === 'string' ? update.error : '',
            update.message,
            JSON.stringify(update),
          )
        }
      } else if (msg.method === 'session/error' || msg.method === 'error') {
        const errObj = asRecord(params.error ?? params)
        slot.liveAgyTurnError = firstNonEmptyString(
          errObj.message,
          typeof params.error === 'string' ? params.error : '',
          params.message,
          JSON.stringify(params),
        )
      } else if (msg.method === 'thread/tokenUsage/updated') {
        this.recordUsageFromPayload(slot, params, 'codex-app-server')
      } else if (msg.method === 'item/agentMessage/delta') {
        if (typeof params.delta === 'string') slot.liveReplyText += params.delta
      } else if (msg.method === 'item/completed') {
        const item = asRecord(params.item)
        if (item.type === 'agentMessage' && typeof item.text === 'string' && !slot.liveReplyText) {
          slot.liveReplyText = item.text
        }
      } else if (msg.method === 'turn/completed') {
        const turn = asRecord(params.turn)
        const turnStatus = firstNonEmptyString(turn.status).toLowerCase()
        const turnError = turn.error
        const resolveTurn = slot.liveCodexTurnResolve
        const rejectTurn = slot.liveCodexTurnReject
        slot.liveCodexTurnResolve = null
        slot.liveCodexTurnReject = null
        if (turnStatus === 'failed' || turnStatus === 'interrupted' || (turnError !== undefined && turnError !== null)) {
          const detail = firstNonEmptyString(
            asRecord(turnError).message,
            typeof turnError === 'string' ? turnError : '',
            turnStatus || 'failed',
          )
          rejectTurn?.(new Error(`Codex 常驻 Router 回合失败: ${detail}`))
        } else {
          resolveTurn?.(slot.liveReplyText.trim())
        }
      }
      return
    }
    if (hasMethod && hasId) {
      const rpcId = typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null ? msg.id : null
      const params = asRecord(msg.params)
      if (msg.method === 'session/request_permission') {
        const allow = isRouterPermissionAllowed(params, this.options.paths.homeDir)
        try {
          this.sendLiveJsonRpcMessage(slot, {
            jsonrpc: '2.0',
            id: rpcId,
            result: selectAgyPermissionOutcome(params.options, allow),
          })
        } catch {}
        return
      }
      if (String(msg.method).includes('requestApproval')) {
        try {
          this.sendLiveJsonRpcMessage(slot, {
            jsonrpc: '2.0',
            id: rpcId,
            result: { decision: 'decline' },
          })
        } catch {}
        return
      }
      try {
        this.sendLiveJsonRpcMessage(slot, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32601, message: `常驻 Router 不支持客户端方法: ${String(msg.method)}` },
        })
      } catch {}
    }
  }

  private handleLiveStdoutChunk(slot: LiveRouterHostSlot, chunk: string): void {
    slot.liveBuffer += chunk
    let nl = slot.liveBuffer.indexOf('\n')
    while (nl !== -1) {
      const raw = slot.liveBuffer.slice(0, nl).trim()
      slot.liveBuffer = slot.liveBuffer.slice(nl + 1)
      nl = slot.liveBuffer.indexOf('\n')
      if (!raw) continue
      try {
        this.handleIncomingProtocolMessage(slot, JSON.parse(raw) as Record<string, unknown>)
      } catch {}
    }
  }

  private resolveAgyLogDirCandidates(): string[] {
    const isolatedLog = join(this.options.paths.homeDir, 'agy-gemini', 'antigravity-cli', 'log')
    return [isolatedLog]
  }

  private async applyAgyRouterModel(
    slot: LiveRouterHostSlot,
    sessionId: string,
    currentModelId: string | null,
    modelsObj: Record<string, unknown> = {},
  ): Promise<ResidentRouterModelStatus & { readonly explicitModelMismatch: boolean }> {
    const requestedModelId = slot.model.model?.trim() || null
    const resolvedEntry = requestedModelId
      ? resolveAgyModelEntry(requestedModelId, modelsObj)
      : { modelId: null, name: null }
    const modelId = resolvedEntry.modelId
    const expectedName = resolvedEntry.name
    slot.expectedModelName = expectedName
    const requestedEffort = slot.model.reasoningEffort ?? null
    let resolvedModelId: string | null = modelId
    let confirmedModel: string | null = null
    let hostModelName: string | null = expectedName
    let modelApplied = !modelId
    let modelConfirmed = false
    let modelMismatch = false
    let modelUnconfirmed = false
    let explicitModelMismatch = false
    let modelEvidenceSource: ModelEvidenceSource | null = null
    let modelEvidenceAt: string | null = null
    let acpVersion: string | null = null
    let modelEvidenceLogPath: string | null = null
    let confirmedEffort: string | null = null
    let reasoningConfirmed = !requestedEffort
    let reasoningMismatch = false
    let reasoningEvidenceSource: ModelEvidenceSource | null = null
    const warnings: string[] = []

    const evaluateCandidate = (
      candidate: string,
      source: ModelEvidenceSource,
      at = new Date().toISOString(),
      candidateName?: string | null,
    ): void => {
      confirmedModel = candidateName?.trim() || candidate
      modelEvidenceSource = source
      modelEvidenceAt = at
      if (modelId && (agyModelsMatch(candidate, modelId, expectedName, modelsObj) || agyModelsMatch(candidate, requestedModelId!, expectedName, modelsObj))) {
        modelApplied = true
        modelConfirmed = true
        modelMismatch = false
        modelUnconfirmed = false
        explicitModelMismatch = false
      } else {
        modelApplied = false
        modelConfirmed = false
        modelMismatch = true
        modelUnconfirmed = false
        explicitModelMismatch = true
        warnings.push(`${source} 返回模型 ${confirmedModel} 与请求 ${requestedModelId} 不一致`)
      }
    }

    const recordModelReply = (raw: unknown, viaSource: 'acp_set_model_result' | 'acp_config_options') => {
      const rec = asRecord(raw)
      const returned = firstNonEmptyString(rec.modelId, rec.model)
      if (returned) {
        evaluateCandidate(returned, viaSource)
        return
      }
      const cfg = extractModelConfigFromOptions(rec.configOptions, viaSource)
      if (cfg?.modelId && modelId) {
        const composed = composeAgyObservedModel(cfg, modelId, expectedName)
        evaluateCandidate(composed.candidateId, cfg.source, cfg.at, composed.candidateName)
        return
      }
      modelApplied = true
      modelConfirmed = false
      modelMismatch = false
      explicitModelMismatch = false
    }

    if (modelId) {
      slot.observedModelConfig = null
      const readObserved = (): AgyObservedModelConfig | null => slot.observedModelConfig
      try {
        const res = await this.sendLiveRpc(slot, 'session/set_model', { sessionId, modelId })
        recordModelReply(res, 'acp_set_model_result')
      } catch (err) {
        try {
          const fallbackRes = await this.sendLiveRpc(slot, 'session/set_config_option', {
            sessionId,
            configId: 'model',
            value: modelId,
          })
          recordModelReply(fallbackRes, 'acp_config_options')
        } catch (fallbackErr) {
          modelApplied = false
          if (currentModelId && !agyModelsMatch(currentModelId, modelId, expectedName, modelsObj)) {
            confirmedModel = currentModelId
            modelMismatch = true
            explicitModelMismatch = true
          }
          warnings.push(`模型设置失败(${err instanceof Error ? err.message : String(err)} / ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)})`)
        }
      }

      const obs1 = readObserved()
      if (!modelConfirmed && !explicitModelMismatch && obs1?.modelId) {
        const composed = composeAgyObservedModel(obs1, modelId, expectedName)
        evaluateCandidate(composed.candidateId, obs1.source, obs1.at, composed.candidateName)
      }

      if (!modelConfirmed && !explicitModelMismatch && modelApplied) {
        try {
          const cfgRes = await this.sendLiveRpc(slot, 'session/set_config_option', {
            sessionId,
            configId: 'model',
            value: modelId,
          })
          recordModelReply(cfgRes, 'acp_config_options')
        } catch {}
      }

      const obs2 = readObserved()
      if (!modelConfirmed && !explicitModelMismatch && obs2?.modelId) {
        const composed = composeAgyObservedModel(obs2, modelId, expectedName)
        evaluateCandidate(composed.candidateId, obs2.source, obs2.at, composed.candidateName)
      }

      if (!modelConfirmed && !explicitModelMismatch && modelApplied) {
        for (const logDir of this.resolveAgyLogDirCandidates()) {
          const logEv = readAgyServerLogModelEvidence({ logDir, sessionId, pid: slot.liveChild?.pid ?? null })
          if (!logEv) continue
          acpVersion = logEv.acpVersion
          modelEvidenceLogPath = logEv.logPath
          hostModelName = logEv.hostModelName
          if (logEv.resolvedModelId) resolvedModelId = logEv.resolvedModelId
          evaluateCandidate(logEv.hostModelName, 'agy_acp_server_log', logEv.at, logEv.hostModelName)
          break
        }
      }

      if (!modelConfirmed && !explicitModelMismatch) {
        modelUnconfirmed = true
        warnings.push(`model_unconfirmed: 无法证明实际模型（请求 ${requestedModelId}）`)
      }
    }

    if (requestedEffort && !explicitModelMismatch) {
      const mapped = requestedEffort === 'max' ? 'xhigh' : requestedEffort
      try {
        const res = await this.sendLiveRpc(slot, 'session/set_config_option', {
          sessionId,
          configId: 'thought_level',
          value: mapped,
        })
        const resRec = asRecord(res)
        const directEffort = firstNonEmptyString(resRec.value, resRec.thoughtLevel, resRec.effort)
        const cfgEffort = extractModelConfigFromOptions(resRec.configOptions, 'acp_config_options')?.thoughtLevel
          ?? slot.observedModelConfig?.thoughtLevel
          ?? null
        const resolvedEffort = parseEffortValue(directEffort) ?? cfgEffort
        if (resolvedEffort) {
          confirmedEffort = resolvedEffort
          reasoningEvidenceSource = directEffort ? 'acp_config_options' : (slot.observedModelConfig?.source ?? 'acp_config_options')
          if (resolvedEffort === mapped || resolvedEffort === requestedEffort) {
            reasoningConfirmed = true
          } else {
            reasoningConfirmed = false
            reasoningMismatch = true
            warnings.push(`推理档位返回 ${resolvedEffort} 与请求 ${mapped} 不一致`)
          }
        }
      } catch (err) {
        reasoningConfirmed = false
        warnings.push(`推理档位设置失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    return {
      requestedModel: requestedModelId,
      resolvedModelId,
      confirmedModel,
      hostModelName,
      modelApplied,
      modelConfirmed,
      modelMismatch,
      modelUnconfirmed,
      explicitModelMismatch,
      modelEvidenceSource,
      modelEvidenceAt,
      acpVersion,
      modelEvidenceLogPath,
      requestedReasoningEffort: requestedEffort,
      confirmedReasoningEffort: confirmedEffort,
      reasoningConfirmed,
      reasoningMismatch,
      reasoningEvidenceSource,
      warning: warnings.length ? warnings.join('; ') : null,
    }
  }

  private attachChildLifecycle(slot: LiveRouterHostSlot, child: ChildProcess, label: string): void {
    slot.liveChild = child
    slot.livePgid = child.pid ?? null
    slot.liveStderrTail = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => {
      slot.liveStderrTail = `${slot.liveStderrTail}${String(chunk)}`.slice(-4096)
    })
    child.stdin?.on('error', () => {})
    child.once('error', error => {
      if (slot.liveChild === child) {
        this.archiveCurrentSessionUsage(slot)
        slot.liveChild = null
        slot.livePgid = null
        slot.hostSessionId = null
        slot.liveAgyModelsObj = {}
        this.persistState()
      }
      this.rejectAllPending(slot, `${label} 启动失败: ${error.message}`)
    })
    child.once('exit', (code, signal) => {
      if (slot.liveChild === child) {
        this.archiveCurrentSessionUsage(slot)
        slot.liveChild = null
        slot.livePgid = null
        slot.hostSessionId = null
        slot.liveAgyModelsObj = {}
        this.persistState()
      }
      this.rejectAllPending(slot, `${label} 已退出 (code=${String(code)}, signal=${String(signal)})${slot.liveStderrTail ? `: ${slot.liveStderrTail.trim()}` : ''}`)
    })
  }

  private buildCodexRouterPermissions(): Record<string, 'none' | 'read' | 'write'> {
    const filesystem: Record<string, 'none' | 'read' | 'write'> = { '/': 'read' }
    const homeDir = this.options.paths.homeDir
    for (const sensitiveName of [
      'state.sqlite',
      'state.sqlite-wal',
      'state.sqlite-shm',
      'daemon.json',
      'auto-route-policy.json',
      'worker-sessions.json',
      'agy-app-endpoint.json',
    ]) {
      filesystem[canonicalizeSandboxPath(join(homeDir, sensitiveName), sensitiveName)] = 'none'
    }
    filesystem[canonicalizeSandboxPath(this.options.paths.authTokenPath, 'authTokenPath')] = 'none'
    filesystem[canonicalizeSandboxPath(this.options.paths.adminTokenPath, 'adminTokenPath')] = 'none'
    for (const dirName of ['admin', 'backups', 'worker-claims', 'worker-tokens']) {
      filesystem[canonicalizeSandboxPath(join(homeDir, dirName), dirName)] = 'none'
    }
    return filesystem
  }

  private shouldRotateSession(slot: LiveRouterHostSlot): boolean {
    return slot.sessionTurnCount >= this.maxSessionTurns
      || slot.sessionCachedTokens >= this.maxSessionCachedTokens
  }

  private async ensureLiveAgySession(slot: LiveRouterHostSlot, mcpUrl: string): Promise<string> {
    if (this.closed) throw new Error('ResidentRouter 已关闭')
    if (slot.liveChild && slot.liveChild.exitCode === null && !slot.liveChild.killed && slot.hostSessionId) {
      if (this.shouldRotateSession(slot)) {
        await this.terminateLiveProcess(slot)
        slot.sessionTurnCount = 0
        slot.sessionCachedTokens = 0
        slot.rotationCount += 1
        this.persistState()
      } else {
        if (Boolean(slot.model.model?.trim()) && !slot.modelStatus?.modelConfirmed) {
          const applied = await this.applyAgyRouterModel(
            slot,
            slot.hostSessionId,
            slot.modelStatus?.confirmedModel ?? null,
            slot.liveAgyModelsObj,
          )
          const { explicitModelMismatch, ...status } = applied
          slot.modelStatus = status
          if (this.closed) throw new Error('ResidentRouter 已关闭')
          this.persistState()
          if (explicitModelMismatch) {
            await this.terminateLiveProcess(slot)
            throw new Error(status.warning || `AGY Router 模型不匹配: ${status.confirmedModel}`)
          }
          if (!status.modelConfirmed) {
            await this.terminateLiveProcess(slot)
            throw new Error(status.warning || `model_unconfirmed: 无法证明实际模型（请求 ${status.requestedModel}）`)
          }
        }
        return slot.hostSessionId
      }
    }
    const maxAttempts = 3
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.closed) throw new Error('ResidentRouter 已关闭')
      if (slot.liveChild || slot.liveWs || slot.liveCodexSocketPath) {
        await this.terminateLiveProcess(slot)
      }
      if (this.closed) throw new Error('ResidentRouter 已关闭')
      this.archiveCurrentSessionUsage(slot)
      const emptyCwd = this.ensureEmptyCwd()
      const isolatedGeminiDir = ensureIsolatedAgyGeminiDir(this.options.paths.homeDir)
      const agyBin = this.options.agyBin?.trim() || 'agy'
      const child = spawn(agyBin, ['acp', '--stdio', '--gemini-dir', isolatedGeminiDir, '--app-data-dir', 'antigravity-cli'], {
        cwd: emptyCwd,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildSanitizedRouterEnv(),
      })
      slot.liveBuffer = ''
      const sessionToken = this.rotateSessionToken(slot)
      this.attachChildLifecycle(slot, child, 'AGY 常驻 Router')
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', chunk => this.handleLiveStdoutChunk(slot, String(chunk)))
      try {
        await this.sendLiveRpc(slot, 'initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        })
        const created = asRecord(await this.sendLiveRpc(slot, 'session/new', {
          cwd: emptyCwd,
          mcpServers: [
            {
              name: RESIDENT_ROUTER_MCP_NAME,
              type: 'http',
              url: mcpUrl,
              headers: [
                { name: RESIDENT_ROUTER_TOKEN_HEADER, value: sessionToken },
              ],
            },
          ],
        }))
        const sessionId = firstNonEmptyString(created.sessionId)
        if (!sessionId) throw new Error('常驻 Router session/new 未返回 sessionId')
        slot.hostSessionId = sessionId
        const modelsObj = asRecord(created.models)
        slot.liveAgyModelsObj = modelsObj
        const currentModelId = firstNonEmptyString(modelsObj.currentModelId, created.currentModelId) || null
        const applied = await this.applyAgyRouterModel(slot, sessionId, currentModelId, modelsObj)
        const { explicitModelMismatch, ...status } = applied
        slot.configEvidenceSource = status.modelEvidenceSource ?? null
        slot.modelStatus = status
        this.persistState()
        if (
          attempt < maxAttempts
          && !this.closed
          && Boolean(slot.model.model?.trim())
          && !slot.modelStatus.modelApplied
          && !slot.modelStatus.modelConfirmed
          && isColdBootModelCatalogError(slot.modelStatus.warning ?? '')
        ) {
          await this.terminateLiveProcess(slot)
          await sleep(500)
          continue
        }
        if (explicitModelMismatch) {
          throw new Error(status.warning || `AGY Router 模型不匹配: ${status.confirmedModel}`)
        }
        if (Boolean(slot.model.model?.trim()) && !status.modelConfirmed) {
          throw new Error(status.warning || `model_unconfirmed: 无法证明实际模型（请求 ${status.requestedModel}）`)
        }
        return sessionId
      } catch (error) {
        await this.terminateLiveProcess(slot)
        throw error
      }
    }
    throw new Error('AGY 常驻 Router 冷启动失败')
  }

  private async ensureLiveCodexSession(slot: LiveRouterHostSlot, mcpUrl: string): Promise<string> {
    if (
      slot.liveChild
      && slot.liveChild.exitCode === null
      && !slot.liveChild.killed
      && slot.liveWs?.readyState === WebSocket.OPEN
      && slot.hostSessionId
    ) {
      if (this.shouldRotateSession(slot)) {
        await this.terminateLiveProcess(slot)
        slot.sessionTurnCount = 0
        slot.sessionCachedTokens = 0
        slot.rotationCount += 1
        this.persistState()
      } else {
        return slot.hostSessionId
      }
    }
    if (slot.liveChild || slot.liveWs || slot.liveCodexSocketPath) {
      await this.terminateLiveProcess(slot)
    }
    this.archiveCurrentSessionUsage(slot)
    const emptyCwd = this.ensureEmptyCwd()
    const codexBin = this.options.codexBin?.trim() || 'codex'
    const sockPath = join(this.options.paths.socketDir, `router-${randomUUID().slice(0, 8)}.sock`)
    if (existsSync(sockPath)) {
      try { unlinkSync(sockPath) } catch {}
    }
    slot.liveCodexSocketPath = sockPath
    const sessionToken = this.rotateSessionToken(slot)
    const disabledMcpNames = discoverConfiguredMcpServers(process.env.CODEX_HOME)
      .filter(name => name !== RESIDENT_ROUTER_MCP_NAME)
    const args = [
      'app-server',
      '--listen',
      `unix://${sockPath}`,
      '-c',
      'features.plugins=false',
      '-c',
      'features.hooks=false',
      '-c',
      'project_doc_max_bytes=0',
      '-c',
      `mcp_servers.${formatTomlKeySegment(RESIDENT_ROUTER_MCP_NAME)}.url=${JSON.stringify(mcpUrl)}`,
      '-c',
      `mcp_servers.${formatTomlKeySegment(RESIDENT_ROUTER_MCP_NAME)}.http_headers.${formatTomlKeySegment(RESIDENT_ROUTER_TOKEN_HEADER)}=${JSON.stringify(sessionToken)}`,
      '-c',
      `mcp_servers.${formatTomlKeySegment(RESIDENT_ROUTER_MCP_NAME)}.default_tools_approval_mode="approve"`,
    ]
    for (const serverName of disabledMcpNames) {
      args.push('-c', `mcp_servers.${formatTomlKeySegment(serverName)}.enabled=false`)
    }
    const child = spawn(codexBin, args, {
      cwd: emptyCwd,
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: buildSanitizedRouterEnv(),
    })
    this.attachChildLifecycle(slot, child, 'Codex 常驻 Router')
    try {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        if (!slot.liveChild) throw new Error(`Codex 常驻 Router 提前退出${slot.liveStderrTail ? `: ${slot.liveStderrTail.trim()}` : ''}`)
        if (existsSync(sockPath)) break
        await sleep(25)
      }
      if (!existsSync(sockPath)) {
        throw new Error('Codex 常驻 Router Unix Socket 未就绪')
      }
      const ws = new WebSocket(`ws+unix://${sockPath}:/`)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Codex 常驻 Router WebSocket 连接超时')), 5_000)
        timer.unref?.()
        ws.once('open', () => { clearTimeout(timer); resolve() })
        ws.once('error', err => { clearTimeout(timer); reject(err) })
      })
      slot.liveWs = ws
      ws.on('message', raw => {
        try {
          this.handleIncomingProtocolMessage(slot, JSON.parse(String(raw)) as Record<string, unknown>)
        } catch {}
      })
      ws.on('error', err => {
        if (slot.liveWs === ws) slot.liveWs = null
        this.rejectAllPending(slot, `Codex 常驻 Router WebSocket 错误: ${err.message}`)
        if (!this.closed) void this.terminateLiveProcess(slot)
      })
      ws.once('close', () => {
        if (slot.liveWs === ws) slot.liveWs = null
        this.rejectAllPending(slot, 'Codex 常驻 Router WebSocket 已关闭')
        if (!this.closed) void this.terminateLiveProcess(slot)
      })
      await this.sendLiveRpc(slot, 'initialize', {
        clientInfo: { name: 'super-agent-resident-router', title: 'Super Agent Resident Router', version: '0.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      })
      this.sendLiveJsonRpcMessage(slot, { jsonrpc: '2.0', method: 'initialized', params: {} })
      const threadConfig: Record<string, unknown> = {
        project_doc_max_bytes: 0,
        [`mcp_servers.${formatTomlKeySegment(RESIDENT_ROUTER_MCP_NAME)}.default_tools_approval_mode`]: 'approve',
        default_permissions: 'sa_router',
        permissions: {
          sa_router: {
            filesystem: this.buildCodexRouterPermissions(),
            network: { enabled: false },
          },
        },
        ...(slot.model.reasoningEffort ? { model_reasoning_effort: slot.model.reasoningEffort } : {}),
      }
      for (const serverName of disabledMcpNames) {
        threadConfig[`mcp_servers.${formatTomlKeySegment(serverName)}.enabled`] = false
      }
      const started = asRecord(await this.sendLiveRpc(slot, 'thread/start', {
        cwd: emptyCwd,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        config: threadConfig,
        ...(slot.model.model ? { model: slot.model.model } : {}),
        ...(slot.model.provider ? { modelProvider: slot.model.provider } : {}),
      }))
      const threadId = firstNonEmptyString(asRecord(started.thread).id)
      if (!threadId) throw new Error('Codex 常驻 Router thread/start 未返回 thread.id')
      slot.hostSessionId = threadId
      const confirmedModel = firstNonEmptyString(started.model, asRecord(started.thread).model) || null
      const modelMismatch = Boolean(slot.model.model && confirmedModel && confirmedModel !== slot.model.model)
      const confirmedEffort = parseEffortValue(firstNonEmptyString(started.effort, started.reasoningEffort, asRecord(started.thread).effort, asRecord(started.thread).reasoningEffort))
      const reasoningMismatch = Boolean(slot.model.reasoningEffort && confirmedEffort && confirmedEffort !== slot.model.reasoningEffort)
      slot.configEvidenceSource = confirmedModel ? 'codex_thread_start' : null
      slot.modelStatus = {
        requestedModel: slot.model.model ?? null,
        resolvedModelId: slot.model.model ?? null,
        confirmedModel,
        modelApplied: !modelMismatch,
        modelConfirmed: Boolean(slot.model.model && confirmedModel === slot.model.model),
        modelMismatch,
        modelUnconfirmed: Boolean(slot.model.model && !confirmedModel),
        modelEvidenceSource: confirmedModel ? 'codex_thread_start' : null,
        modelEvidenceAt: confirmedModel ? new Date().toISOString() : null,
        requestedReasoningEffort: slot.model.reasoningEffort ?? null,
        confirmedReasoningEffort: confirmedEffort,
        reasoningConfirmed: !slot.model.reasoningEffort || confirmedEffort === slot.model.reasoningEffort,
        reasoningMismatch,
        reasoningEvidenceSource: confirmedEffort ? 'codex_thread_start' : null,
        warning: modelMismatch
          ? `Codex thread/start 返回模型 ${confirmedModel} 与请求 ${slot.model.model} 不一致`
          : (reasoningMismatch ? `Codex thread/start 返回档位 ${confirmedEffort} 与请求 ${slot.model.reasoningEffort} 不一致` : null),
      }
      this.persistState()
      if (modelMismatch) {
        throw new Error(slot.modelStatus.warning || `Codex Router 模型不匹配: ${confirmedModel}`)
      }
      if (reasoningMismatch) {
        throw new Error(slot.modelStatus.warning || `Codex Router 推理档位不匹配: ${confirmedEffort}`)
      }
      if (slot.model.model && confirmedModel === null) {
        throw new Error(`model_unconfirmed: Codex thread/start 未返回模型标识（请求 ${slot.model.model}）`)
      }
      return threadId
    } catch (error) {
      await this.terminateLiveProcess(slot)
      throw error
    }
  }

  private async executeWithHostSession(input: ResidentRouterHandlerInput, slot: LiveRouterHostSlot): Promise<ResidentRouterHandlerResult> {
    const prompt = buildResidentRouterPrompt({
      envelope: input.envelope,
      items: input.items,
      snapshot: input.snapshot,
      routerHost: slot.host,
    })
    if (slot.host === 'codex-cli') {
      const threadId = await this.ensureLiveCodexSession(slot, input.mcpUrl)
      slot.liveReplyText = ''
      let timer: ReturnType<typeof setTimeout> | undefined
      const completion = new Promise<string>((resolve, reject) => {
        timer = setTimeout(() => {
          slot.liveCodexTurnResolve = null
          slot.liveCodexTurnReject = null
          reject(new Error('Codex 常驻 Router 回合超时'))
        }, this.hardTimeoutMs)
        timer.unref?.()
        slot.liveCodexTurnResolve = text => {
          if (timer) clearTimeout(timer)
          resolve(text)
        }
        slot.liveCodexTurnReject = err => {
          if (timer) clearTimeout(timer)
          reject(err)
        }
      })
      completion.catch(() => {})
      try {
        const turnStartedAt = new Date().toISOString()
        const codexBoundary = snapshotCodexRolloutBoundary({
          threadId,
          codexHomeDir: process.env.CODEX_HOME,
        })
        const rawTurnStart = await this.sendLiveRpc(slot, 'turn/start', {
          threadId,
          input: [{ type: 'text', text: prompt, text_elements: [] }],
          ...(slot.model.reasoningEffort ? { effort: slot.model.reasoningEffort } : {}),
        }, this.hardTimeoutMs)
        const turnResp = asRecord(rawTurnStart)
        const turnObj = asRecord(turnResp.turn)
        const turnId = firstNonEmptyString(turnObj.id, turnObj.turnId, turnResp.turnId) || null
        const reqModelBefore = slot.model.model?.trim() || null
        const reqEffortBefore = slot.model.reasoningEffort ?? null
        const turnModel = firstNonEmptyString(turnObj.model, turnResp.model) || null
        const turnEffort = parseEffortValue(firstNonEmptyString(turnObj.effort, turnResp.effort, turnObj.reasoningEffort, turnResp.reasoningEffort))
        if (turnModel && reqModelBefore && turnModel !== reqModelBefore) {
          throw new Error(`Codex turn/start 返回模型 ${turnModel} 与要求 ${reqModelBefore} 不一致`)
        }
        if (turnEffort && reqEffortBefore && turnEffort !== reqEffortBefore) {
          throw new Error(`Codex turn/start 返回推理档位 ${turnEffort} 与要求 ${reqEffortBefore} 不一致`)
        }
        const text = await completion
        const rolloutEv = readCodexRolloutModelEvidence({
          threadId,
          codexHomeDir: process.env.CODEX_HOME,
          minTimestamp: turnStartedAt,
          boundary: codexBoundary,
          turnId,
        })
        if (rolloutEv && rolloutEv.turnContextCount > 0) {
          const reqModel = slot.model.model?.trim() || null
          const reqEffort = slot.model.reasoningEffort ?? null
          const actualModel = rolloutEv.latestModel ?? rolloutEv.models[0] ?? turnModel ?? slot.modelStatus?.confirmedModel ?? null
          const actualEffort = rolloutEv.latestEffort ?? rolloutEv.efforts[0] ?? turnEffort ?? slot.modelStatus?.confirmedReasoningEffort ?? null
          const modelMismatch = Boolean(reqModel && rolloutEv.models.some(m => m !== reqModel))
          const effortMismatch = Boolean(reqEffort && rolloutEv.efforts.some(e => e !== reqEffort))
          const modelConfirmed = Boolean(reqModel && !modelMismatch && rolloutEv.models.length > 0 && rolloutEv.models.every(m => m === reqModel))
          const reasoningConfirmed = !reqEffort || (!effortMismatch && rolloutEv.efforts.length > 0 && rolloutEv.efforts.every(e => e === reqEffort))
          slot.modelStatus = {
            requestedModel: reqModel,
            resolvedModelId: reqModel,
            confirmedModel: actualModel,
            modelApplied: !modelMismatch,
            modelConfirmed,
            modelMismatch,
            modelUnconfirmed: Boolean(reqModel && !modelConfirmed && !modelMismatch),
            modelEvidenceSource: 'codex_rollout',
            modelEvidenceAt: rolloutEv.latestAt ?? new Date().toISOString(),
            runtimeModelConfirmed: modelConfirmed,
            runtimeConfirmedModel: actualModel,
            requestedReasoningEffort: reqEffort,
            confirmedReasoningEffort: actualEffort,
            reasoningConfirmed,
            reasoningMismatch: effortMismatch,
            reasoningEvidenceSource: actualEffort ? 'codex_rollout' : null,
            warning: modelMismatch
              ? `Codex 实际推理模型 ${actualModel} 与要求 ${reqModel} 不一致`
              : (effortMismatch
                ? `Codex 实际推理档位 ${actualEffort} 与要求 ${reqEffort} 不一致`
                : (reqModel && !modelConfirmed
                  ? `model_unconfirmed: Codex rollout 缺少模型标识（要求 ${reqModel}）`
                  : (reqEffort && !reasoningConfirmed
                    ? `reasoning_unconfirmed: Codex rollout 缺少推理档位标识（要求 ${reqEffort}）`
                    : null))),
          }
          this.persistState()
          if (modelMismatch || effortMismatch) {
            throw new Error(slot.modelStatus.warning || 'Codex 实际推理模型或档位不匹配')
          }
          if ((reqModel && !modelConfirmed) || (reqEffort && !reasoningConfirmed)) {
            throw new Error(slot.modelStatus.warning || 'model_unconfirmed')
          }
        } else if (slot.model.model?.trim() || slot.model.reasoningEffort) {
          const reqModel = slot.model.model?.trim() || null
          const reqEffort = slot.model.reasoningEffort ?? null
          const fallbackCfgSource = slot.configEvidenceSource
            ?? (slot.modelStatus?.modelEvidenceSource === 'codex_rollout'
              ? 'codex_thread_start'
              : (slot.modelStatus?.modelEvidenceSource ?? null))
          slot.modelStatus = {
            ...(slot.modelStatus ?? {
              requestedModel: reqModel,
              resolvedModelId: reqModel,
              confirmedModel: null,
              modelApplied: false,
              modelConfirmed: false,
              modelMismatch: false,
              requestedReasoningEffort: reqEffort,
              confirmedReasoningEffort: null,
              reasoningConfirmed: !reqEffort,
              reasoningMismatch: false,
              warning: null,
            }),
            modelUnconfirmed: true,
            runtimeModelConfirmed: false,
            runtimeConfirmedModel: null,
            modelEvidenceSource: fallbackCfgSource,
            modelEvidenceAt: null,
            reasoningEvidenceSource: slot.modelStatus?.reasoningEvidenceSource === 'codex_rollout'
              ? (slot.modelStatus?.confirmedReasoningEffort ? 'codex_thread_start' : null)
              : (slot.modelStatus?.reasoningEvidenceSource ?? null),
            warning: 'model_unconfirmed: 当前回合缺少实际推理记录，未沿用上轮运行时证明',
          }
          this.persistState()
        }
        slot.sessionTurnCount += 1
        slot.sessionCachedTokens = slot.currentSessionTokenUsage?.cachedInputTokens ?? slot.sessionCachedTokens
        this.persistState()
        return { reply: text || '已完成处理。' }
      } catch (error) {
        await this.terminateLiveProcess(slot)
        throw error
      } finally {
        if (timer) clearTimeout(timer)
        slot.liveCodexTurnResolve = null
        slot.liveCodexTurnReject = null
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.closed) throw new Error('ResidentRouter 已关闭')
      const sessionId = await this.ensureLiveAgySession(slot, input.mcpUrl)
      slot.liveReplyText = ''
      slot.liveAgyTurnError = null
      slot.agyTurnInFlight = true
      slot.latestAgyTurnUsage = null
      try {
        const turnStartedAt = new Date().toISOString()
        const brainDir = join(this.options.paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
        const agyBoundary = snapshotAgyTranscriptBoundary({
          brainDir,
          conversationId: sessionId,
        })
        const promptResult = await this.sendLiveRpc(slot, 'session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: prompt }],
        }, this.hardTimeoutMs)
        this.recordUsageFromPayload(slot, promptResult, 'agy-cli')
        if (slot.liveAgyTurnError) {
          throw new Error(slot.liveAgyTurnError)
        }
        const resRec = asRecord(promptResult)
        const stopReason = firstNonEmptyString(resRec.stopReason, resRec.stop_reason)
        if (stopReason && stopReason !== 'end_turn') {
          throw new Error(`AGY 常驻 Router 回合未正常结束 (stopReason=${stopReason})`)
        }
        const reqModel = slot.model.model?.trim() || null
        if (reqModel) {
          const trEv = readAgyTranscriptModelEvidence({
            brainDir,
            conversationId: sessionId,
            minTimestamp: turnStartedAt,
            boundary: agyBoundary,
          })
          if (trEv && trEv.plannerStepCount > 0) {
            const resolvedId = slot.modelStatus?.resolvedModelId ?? reqModel
            const expectedName = slot.expectedModelName ?? slot.modelStatus?.hostModelName ?? null
            if (trEv.models.length === 0) {
              slot.modelStatus = {
                ...(slot.modelStatus ?? {
                  requestedModel: reqModel,
                  confirmedModel: null,
                  modelConfirmed: false,
                  modelMismatch: false,
                  requestedReasoningEffort: slot.model.reasoningEffort ?? null,
                  confirmedReasoningEffort: null,
                  reasoningConfirmed: !slot.model.reasoningEffort,
                  reasoningMismatch: false,
                  warning: null,
                }),
                modelConfirmed: false,
                modelUnconfirmed: true,
                runtimeModelConfirmed: false,
                warning: `model_unconfirmed: Router transcript 存在推理步骤但缺少 model 字段`,
              }
              this.persistState()
              throw new Error(slot.modelStatus.warning ?? 'model_unconfirmed')
            }
            const badModel = trEv.models.find(m => !agyModelsMatch(m, resolvedId, expectedName, slot.liveAgyModelsObj) && !agyModelsMatch(m, reqModel, expectedName, slot.liveAgyModelsObj))
            if (badModel) {
              slot.modelStatus = {
                ...(slot.modelStatus ?? {
                  requestedModel: reqModel,
                  confirmedModel: badModel,
                  modelConfirmed: false,
                  modelMismatch: true,
                  requestedReasoningEffort: slot.model.reasoningEffort ?? null,
                  confirmedReasoningEffort: null,
                  reasoningConfirmed: !slot.model.reasoningEffort,
                  reasoningMismatch: false,
                  warning: null,
                }),
                confirmedModel: badModel,
                modelConfirmed: false,
                modelMismatch: true,
                modelUnconfirmed: false,
                runtimeModelConfirmed: false,
                runtimeConfirmedModel: badModel,
                modelEvidenceSource: 'agy_transcript',
                modelEvidenceAt: trEv.latestAt ?? new Date().toISOString(),
                warning: `AGY Router 实际推理模型 ${badModel} 与要求 ${reqModel} 不一致`,
              }
              this.persistState()
              throw new Error(slot.modelStatus.warning ?? 'AGY Router 实际推理模型不匹配')
            }
            const actualModel = trEv.latestModel ?? trEv.models[0] ?? slot.modelStatus?.confirmedModel ?? null
            const inferredEffort = extractEffortFromModelName(actualModel)
            const reqEffort = slot.model.reasoningEffort ?? null
            const confirmedEffort = inferredEffort ?? slot.modelStatus?.confirmedReasoningEffort ?? null
            slot.modelStatus = {
              ...(slot.modelStatus ?? {
                requestedModel: reqModel,
                confirmedModel: actualModel,
                modelConfirmed: true,
                modelMismatch: false,
                requestedReasoningEffort: reqEffort,
                confirmedReasoningEffort: confirmedEffort,
                reasoningConfirmed: !reqEffort || confirmedEffort === reqEffort,
                reasoningMismatch: false,
                warning: null,
              }),
              confirmedModel: actualModel,
              modelConfirmed: true,
              modelMismatch: false,
              modelUnconfirmed: false,
              runtimeModelConfirmed: true,
              runtimeConfirmedModel: trEv.latestModel ?? trEv.models[0] ?? null,
              modelEvidenceSource: 'agy_transcript',
              modelEvidenceAt: trEv.latestAt ?? new Date().toISOString(),
              confirmedReasoningEffort: confirmedEffort,
              reasoningConfirmed: !reqEffort || confirmedEffort === reqEffort,
              ...(inferredEffort ? { reasoningEvidenceSource: 'agy_transcript' as const } : {}),
              warning: null,
            }
            this.persistState()
          } else {
            const fallbackCfgSource = slot.configEvidenceSource
              ?? (slot.modelStatus?.modelEvidenceSource === 'agy_transcript'
                ? 'acp_config_options'
                : (slot.modelStatus?.modelEvidenceSource ?? null))
            slot.modelStatus = {
              ...(slot.modelStatus ?? {
                requestedModel: reqModel,
                confirmedModel: null,
                modelConfirmed: false,
                modelMismatch: false,
                requestedReasoningEffort: slot.model.reasoningEffort ?? null,
                confirmedReasoningEffort: null,
                reasoningConfirmed: !slot.model.reasoningEffort,
                reasoningMismatch: false,
                warning: null,
              }),
              modelUnconfirmed: true,
              runtimeModelConfirmed: false,
              runtimeConfirmedModel: null,
              modelEvidenceSource: fallbackCfgSource,
              modelEvidenceAt: null,
              warning: 'model_unconfirmed: 当前回合缺少实际推理记录，未沿用上轮运行时证明',
            }
            this.persistState()
          }
        }
        slot.sessionTurnCount += 1
        const readLatestAgyUsage = (): TokenUsageSummary | null => slot.latestAgyTurnUsage
        const cachedDelta = readLatestAgyUsage()?.cachedInputTokens ?? 0
        slot.sessionCachedTokens = Math.max(slot.sessionCachedTokens, slot.currentSessionTokenUsage?.cachedInputTokens ?? 0) + cachedDelta
        this.persistState()
        return { reply: slot.liveReplyText.trim() || '已完成处理。' }
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error)
        if (attempt === 0 && !this.closed && !slot.liveReplyText && isColdBootModelCatalogError(errMsg)) {
          await this.terminateLiveProcess(slot)
          await sleep(500)
          continue
        }
        await this.terminateLiveProcess(slot)
        throw error
      } finally {
        slot.agyTurnInFlight = false
        if (slot.latestAgyTurnUsage) {
          const usage = slot.latestAgyTurnUsage
          slot.latestAgyTurnUsage = null
          this.recordTokenUsage(usage)
        }
      }
    }
    throw new Error('AGY 常驻 Router 回合失败')
  }

  private async terminateLiveProcess(slot: LiveRouterHostSlot): Promise<void> {
    this.archiveCurrentSessionUsage(slot)
    const ws = slot.liveWs
    slot.liveWs = null
    if (ws) {
      try { ws.close() } catch {}
    }
    const child = slot.liveChild
    const pgid = slot.livePgid
    slot.liveChild = null
    slot.livePgid = null
    this.invalidateSessionToken(slot)
    slot.hostSessionId = null
    slot.liveAgyModelsObj = {}
    slot.configEvidenceSource = null
    slot.liveBuffer = ''
    slot.liveReplyText = ''
    slot.liveAgyTurnError = null
    slot.sessionTurnCount = 0
    slot.sessionCachedTokens = 0
    this.rejectAllPending(slot, '常驻 Router 会话已终止')
    if (child && !child.killed) {
      try { child.stdin?.end() } catch {}
    }
    if (pgid && pgid > 0 && isPgidAlive(pgid)) {
      try { process.kill(-pgid, 'SIGTERM') } catch {}
      const deadline = Date.now() + this.stopGraceMs
      while (Date.now() < deadline && isPgidAlive(pgid)) {
        await sleep(25)
      }
      if (isPgidAlive(pgid)) {
        try { process.kill(-pgid, 'SIGKILL') } catch {}
      }
    }
    if (slot.liveCodexSocketPath) {
      const sock = slot.liveCodexSocketPath
      slot.liveCodexSocketPath = null
      if (existsSync(sock)) {
        try { unlinkSync(sock) } catch {}
      }
    }
    this.persistState()
  }

  async close(): Promise<void> {
    this.closed = true
    const drainDeadline = Date.now() + 3_000
    while (this.running && Date.now() < drainDeadline) {
      await sleep(30)
    }
    this.rejectAllPending(this.hostSlots['agy-cli'], 'ResidentRouter 正在关闭')
    this.rejectAllPending(this.hostSlots['codex-cli'], 'ResidentRouter 正在关闭')
    await Promise.all([
      this.terminateLiveProcess(this.hostSlots['agy-cli']),
      this.terminateLiveProcess(this.hostSlots['codex-cli']),
    ])
    if (existsSync(this.routerEmptyCwd)) {
      try { chmodSync(this.routerEmptyCwd, 0o700) } catch {}
    }
    while (this.queue.length > 0) {
      const item = this.queue.shift()!
      if (!item.timedOut) {
        item.resolve({ reply: '服务正在重启，请求已保留待重启后继续处理。' })
      }
    }
  }
}
