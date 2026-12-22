/** @author Pjh */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import {
  formatWorkerInputEnvelope,
  parseTokenUsage,
  type AccessMode,
  type AttentionKind,
  type CodexErrorCategory,
  type DeliveryAck,
  type ExecutorCapabilities,
  type GitDeliveryMode,
  type HostWorkerAdapter,
  type LaunchContext,
  type MissedResultCandidate,
  type QuiescenceProbeOptions,
  type QuiescenceState,
  type ReasoningEffort,
  type RoleModel,
  type TokenUsageSummary,
  type WorkerAsyncEvent,
  type WorkerHandle,
  type WorkerInput,
} from '../contracts.ts'
import { classifyCodexMessages, hasCodexInputInHistory, readCodexAnswer, readCodexTurnCompletionEvidence } from '../codex-result.ts'
import { isScopedLocalWorktreeCommandAllowed } from './agy-cli.ts'
import { readCodexRolloutModelEvidence } from './codex-transcript.ts'
import { resolvePaths } from '../paths.ts'
import {
  buildSeatbeltProfile,
  canonicalizeSandboxPath,
  writeSeatbeltProfileFile,
  type SeatbeltProfile,
} from './seatbelt.ts'

const MAX_UNIX_SOCKET_BYTES = 80
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const DEFAULT_RPC_TIMEOUT_MS = 30_000
const DEFAULT_STOP_GRACE_MS = 1_500
const DEFAULT_KILL_WAIT_MS = 500
const DEFAULT_QUIESCENCE_POLL_MS = 200
const DEFAULT_QUIESCENCE_TIMEOUT_MS = 15_000
const DEFAULT_ALLOWED_MCP_SERVERS = ['super-agent-worker'] as const

const WORKER_BRIDGE_PATH = fileURLToPath(new URL('../../bin/worker-mcp-bridge.mjs', import.meta.url))

export type CodexRequestId = string | number
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type CodexTurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress'
export type CodexMcpConnectionStatus =
  | 'notStarted'
  | 'starting'
  | 'connected'
  | 'authenticationRequired'
  | 'failed'
  | 'cancelled'
  | 'disabled'

export type CodexSandboxPolicy =
  | { readonly type: 'readOnly'; readonly networkAccess: boolean }
  | {
    readonly type: 'workspaceWrite'
    readonly writableRoots: readonly string[]
    readonly networkAccess: boolean
    readonly excludeTmpdirEnvVar: boolean
    readonly excludeSlashTmp: boolean
  }

export interface CodexUserInputText {
  readonly type: 'text'
  readonly text: string
  readonly text_elements: readonly unknown[]
}

export interface CodexInitializeParams {
  readonly clientInfo: {
    readonly name: string
    readonly title: string | null
    readonly version: string
  }
  readonly capabilities: {
    readonly experimentalApi: boolean
    readonly requestAttestation: boolean
  }
}

export interface CodexInitializeResponse {
  readonly userAgent: string
  readonly codexHome: string
  readonly platformFamily: string
  readonly platformOs: string
}

export interface CodexMcpTool {
  readonly name: string
  readonly annotations?: unknown
}

export interface CodexMcpServerStatus {
  readonly name: string
  readonly runtimeStatus: CodexMcpConnectionStatus | null
  readonly tools: Readonly<Record<string, CodexMcpTool | undefined>>
  readonly toolsError?: string | null
}

export interface CodexListMcpServerStatusResponse {
  readonly data: readonly CodexMcpServerStatus[]
  readonly nextCursor: string | null
}

export interface CodexThreadStatus {
  readonly type: 'notLoaded' | 'idle' | 'systemError' | 'active'
  readonly activeFlags?: readonly string[]
}

export interface CodexTurn {
  readonly id: string
  readonly status: CodexTurnStatus
}

export interface CodexThread {
  readonly id: string
  readonly status: CodexThreadStatus
  readonly turns?: readonly CodexTurn[]
}

export type CodexApprovalMethod =
  | 'item/commandExecution/requestApproval'
  | 'item/fileChange/requestApproval'
  | 'item/permissions/requestApproval'
  | 'item/tool/requestUserInput'
  | 'mcpServer/elicitation/request'
  | 'execCommandApproval'
  | 'applyPatchApproval'

export interface CodexApprovalBridgeRequest {
  readonly method: CodexApprovalMethod
  readonly requestId: CodexRequestId
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly threadId: string
  readonly turnId: string
  readonly itemId: string
  readonly kind: AttentionKind
  readonly prompt: string
  readonly options: readonly string[]
  readonly rawParams: Record<string, unknown>
  readonly signal?: AbortSignal
}

export interface CodexApprovalBridgeDecision {
  readonly allow: boolean
  readonly reply?: string
  readonly scope?: 'turn' | 'session'
  readonly answers?: Readonly<Record<string, readonly string[]>>
}

export type CodexAttentionBridge = (
  request: CodexApprovalBridgeRequest,
) => Promise<CodexApprovalBridgeDecision> | CodexApprovalBridgeDecision

export interface CodexServerNotification {
  readonly method: string
  readonly params: Record<string, unknown>
}

export interface CodexAppServerAdapterOptions {
  readonly codexSocketPath?: string
  readonly superAgentHome?: string
  readonly authTokenPath?: string
  readonly adminTokenPath?: string
  readonly seatbeltProfileDir?: string
  readonly codexBin?: string
  readonly codexHome?: string
  readonly autoSpawn?: boolean
  readonly discoverConfigMcpServers?: boolean
  readonly allowedMcpServers?: readonly string[]
  readonly disabledMcpServers?: readonly string[]
  readonly connectTimeoutMs?: number
  readonly rpcTimeoutMs?: number
  readonly stopGraceMs?: number
  readonly quiescencePollMs?: number
  readonly quiescenceTimeoutMs?: number
  readonly isTicketVerifying?: (assignmentId: string) => boolean
  readonly attentionBridge?: CodexAttentionBridge
  readonly onNotification?: (notification: CodexServerNotification) => void
  readonly onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  readonly processScanner?: (assignmentId: string) => readonly number[]
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

function errorToMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error === undefined || error === null) return ''
  try {
    const serialized = JSON.stringify(error)
    return typeof serialized === 'string' ? serialized : String(error)
  } catch {
    return String(error)
  }
}

export function classifyCodexError(error: unknown): {
  readonly category: CodexErrorCategory
  readonly retryable: boolean
  readonly triggersQuotaCooldown: boolean
  readonly message: string
} {
  const message = errorToMessage(error)
  const lower = message.toLowerCase()
  const status = typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status: unknown }).status)
    : undefined
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code).toLowerCase()
    : ''
  if (
    status === 429
    || lower.includes('rate_limit')
    || lower.includes('rate limit')
    || lower.includes('usage_limit')
    || lower.includes('usage limit')
    || lower.includes('too many requests')
    || lower.includes('quota exceeded')
  ) {
    return { category: 'rate_limit', retryable: true, triggersQuotaCooldown: true, message }
  }
  if (
    lower.includes('context_length_exceeded')
    || lower.includes('maximum context length')
    || lower.includes('context window')
    || lower.includes('token limit exceeded')
  ) {
    return { category: 'context_exhausted', retryable: false, triggersQuotaCooldown: false, message }
  }
  if (
    lower.includes('cannot steer')
    || (lower.includes('steer') && (
      lower.includes('unavailable')
      || lower.includes('not supported')
      || lower.includes('no active turn')
      || lower.includes('invalid turn')
    ))
  ) {
    return { category: 'steer_unavailable', retryable: true, triggersQuotaCooldown: false, message }
  }
  if (
    lower.includes('sandbox')
    || lower.includes('permission denied')
    || lower.includes('operation not permitted')
    || lower.includes('seatbelt')
  ) {
    return { category: 'sandbox_denied', retryable: false, triggersQuotaCooldown: false, message }
  }
  if (
    code === 'econnrefused'
    || code === 'econnreset'
    || code === 'etimedout'
    || code === 'enotfound'
    || lower.includes('econnrefused')
    || lower.includes('econnreset')
    || lower.includes('etimedout')
    || lower.includes('enotfound')
    || lower.includes('fetch failed')
    || lower.includes('socket hang up')
    || lower.includes('network')
  ) {
    return { category: 'network_error', retryable: true, triggersQuotaCooldown: false, message }
  }
  return { category: 'unknown', retryable: false, triggersQuotaCooldown: false, message }
}

interface ActiveSession {
  readonly ctx: LaunchContext
  readonly threadId: string
  readonly seatbeltProfile: SeatbeltProfile
  readonly seatbeltProfilePath: string
  activeTurnId: string | null
  turnActive: boolean
  stopped: boolean
  threadStatus: CodexThreadStatus['type']
  readonly earlyTurnEvents: Map<string, Array<{ method: string; params: Record<string, unknown> }>>
  readonly settledTurnIds: Set<string>
  readonly rolledOverTurnIds: Set<string>
  readonly turnMessages: Map<string, Array<{ phase?: string | null; text: string }>>
  readonly turnCompletedStatus: Map<string, { status: string; error?: string; category?: CodexErrorCategory }>
  lastErrorCategory?: CodexErrorCategory
}

interface PendingApprovalEntry {
  readonly requestId: CodexRequestId
  readonly method: CodexApprovalMethod
  readonly threadId: string
  readonly turnId: string
  readonly controller: AbortController
  resolved: boolean
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function isRequestId(value: unknown): value is CodexRequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function formatTomlKeySegment(segment: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(segment)) return segment
  return `"${segment.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export function buildCodexResumeCommand(threadId: string): string {
  const trimmed = threadId.trim()
  if (!trimmed || /[\s"'`$&|;<>\\\0\r\n]/.test(trimmed)) {
    throw new Error(`无效的 Codex threadId，拒绝构造接管命令: ${threadId}`)
  }
  return `codex resume ${trimmed}`
}

export function discoverConfiguredMcpServers(codexHome?: string): string[] {
  const baseDir = codexHome?.trim() || process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  const configPath = join(baseDir, 'config.toml')
  if (!existsSync(configPath)) return []
  let content: string
  try {
    content = readFileSync(configPath, 'utf8')
  } catch {
    return []
  }
  const names = new Set<string>()
  const headerRe = /^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.[^\]\s]+)?\]\s*(?:#.*)?$/
  for (const line of content.split(/\r?\n/)) {
    const match = headerRe.exec(line)
    const name = match?.[1] ?? match?.[2] ?? match?.[3]
    if (name) names.add(name)
  }
  return [...names]
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const execFileAsync = promisify(execFile)
const PS_SNAPSHOT_TTL_MS = 100
let psSnapshotCache: { expiresAt: number; envOutput: string; treeOutput: string } | null = null
let psSnapshotInFlight: Promise<{ envOutput: string; treeOutput: string }> | null = null

function invalidatePsSnapshotCache(): void {
  psSnapshotCache = null
  psSnapshotInFlight = null
}

async function readPsSnapshotAsync(): Promise<{ envOutput: string; treeOutput: string }> {
  const nowMs = Date.now()
  if (psSnapshotCache && nowMs < psSnapshotCache.expiresAt) {
    return psSnapshotCache
  }
  if (psSnapshotInFlight) {
    return psSnapshotInFlight
  }
  const run = (async () => {
    const [envRes, treeRes] = await Promise.all([
      execFileAsync('/bin/ps', ['eww', '-axo', 'pid=,pgid=,command='], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }),
      execFileAsync('/bin/ps', ['-axo', 'pid=,ppid='], {
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      }),
    ])
    if (!envRes.stdout.trim() || !treeRes.stdout.trim()) throw new Error('无法读取受控进程快照')
    const snap = {
      expiresAt: Date.now() + PS_SNAPSHOT_TTL_MS,
      envOutput: envRes.stdout,
      treeOutput: treeRes.stdout,
    }
    psSnapshotCache = snap
    return snap
  })()
  psSnapshotInFlight = run
  try {
    return await run
  } finally {
    if (psSnapshotInFlight === run) {
      psSnapshotInFlight = null
    }
  }
}

function collectAssignmentProcessIdsFromOutputs(
  envOutput: string,
  treeOutput: string,
  assignmentId: string,
  excludePids: ReadonlySet<number>,
): number[] {
  const trimmed = assignmentId.trim()
  if (!trimmed || !envOutput) return []

  const markerRe = new RegExp(`(?:^|\\s)SA_ASSIGNMENT_ID=${escapeRegExp(trimmed)}(?:\\s|$)`)
  const roots = new Set<number>()
  for (const rawLine of envOutput.split('\n')) {
    const line = rawLine.trim()
    if (!line || !markerRe.test(line)) continue
    const match = /^(\d+)\s+\d+\s+/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || excludePids.has(pid)) continue
    roots.add(pid)
  }

  if (roots.size === 0) return []

  const childrenByParent = new Map<number, number[]>()
  for (const rawLine of treeOutput.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(rawLine)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue
    const list = childrenByParent.get(ppid) ?? []
    list.push(pid)
    childrenByParent.set(ppid, list)
  }

  const collected = new Set<number>(roots)
  const queue = [...roots]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const childPid of childrenByParent.get(current) ?? []) {
      if (childPid === process.pid || excludePids.has(childPid) || collected.has(childPid)) continue
      collected.add(childPid)
      queue.push(childPid)
    }
  }
  return [...collected].sort((a, b) => a - b)
}

export function findAssignmentProcessIds(
  assignmentId: string,
  excludePids: ReadonlySet<number> = new Set(),
): number[] {
  const trimmed = assignmentId.trim()
  if (!trimmed) return []
  let envOutput = ''
  try {
    envOutput = execFileSync('/bin/ps', ['eww', '-axo', 'pid=,pgid=,command='], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch {
    return []
  }
  let treeOutput = ''
  try {
    treeOutput = execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    })
  } catch {}
  return collectAssignmentProcessIdsFromOutputs(envOutput, treeOutput, trimmed, excludePids)
}

export async function findAssignmentProcessIdsAsync(
  assignmentId: string,
  excludePids: ReadonlySet<number> = new Set(),
): Promise<number[]> {
  const trimmed = assignmentId.trim()
  if (!trimmed) return []
  const { envOutput, treeOutput } = await readPsSnapshotAsync()
  return collectAssignmentProcessIdsFromOutputs(envOutput, treeOutput, trimmed, excludePids)
}

function isToolExplicitlyReadOnly(tool: CodexMcpTool | undefined): boolean {
  if (!tool) return false
  const annotations = asRecord(tool.annotations)
  return annotations.readOnlyHint === true
}

function findDisallowedActiveMcpServers(
  servers: readonly CodexMcpServerStatus[],
  allowed: ReadonlySet<string>,
): string[] {
  const violations: string[] = []
  for (const server of servers) {
    if (allowed.has(server.name)) continue
    const connectedOrStarting = server.runtimeStatus === 'connected' || server.runtimeStatus === 'starting'
    const tools = Object.values(server.tools ?? {}).filter((item): item is CodexMcpTool => item !== undefined)
    const writableTools = tools.filter(tool => !isToolExplicitlyReadOnly(tool))
    if (connectedOrStarting || writableTools.length > 0) {
      const detail = writableTools.length > 0
        ? `tools=[${writableTools.map(t => t.name).slice(0, 5).join(',')}]`
        : `status=${String(server.runtimeStatus)}`
      violations.push(`${server.name}(${detail})`)
    }
  }
  return violations
}

function mapAccessModeToSandbox(
  accessMode: AccessMode,
  writableRoots: readonly string[],
): { readonly sandbox: CodexSandboxMode; readonly sandboxPolicy: CodexSandboxPolicy } {
  switch (accessMode) {
    case 'live_read':
    case 'exclusive_exec':
      return {
        sandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      }
    case 'write':
      return {
        sandbox: 'workspace-write',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots,
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
      }
    default: {
      const _exhaustive: never = accessMode
      throw new Error(`未知 AccessMode: ${String(_exhaustive)}`)
    }
  }
}

function buildWorkerDeveloperInstructions(
  ctx: LaunchContext,
  seatbeltProfilePath: string,
): string {
  const modeRule = ctx.accessMode === 'write'
    ? `当前访问模式为 write，仅允许在 ${ctx.workspaceDir} 及必要仓库元数据目录 ${ctx.repoCommonDir} 内写入。运行 Python 测试或脚本时请使用 PYTHONDONTWRITEBYTECODE=1（避免产生 __pycache__ 或调用 rm -rf）；无需手动删除缓存目录。`
    : `当前访问模式为 ${ctx.accessMode}，严禁修改工作区文件或执行写入操作。`
  return [
    `[Super Agent Worker 契约]`,
    `ticketId=${ctx.ticketId} assignmentId=${ctx.assignmentId} generation=${ctx.generation} requirementsVersion=${ctx.requirementsVersion ?? 1} role=${ctx.role} accessMode=${ctx.accessMode}`,
    modeRule,
    '结束前调用 sa_worker_report，提供 summary、accepted 布尔值、evidence 和实际处理的 requirementsVersion。仅在处理完追加要求后上报对应版本。收到 verifying 后立即结束本轮。由 Coordinator 负责授权后的 PR 交付。',
    `进度与完工回报端点: ${ctx.workerMcpUrl}`,
    `短期凭证只读文件路径: ${ctx.workerTokenPath}（严禁通过命令行参数传递令牌，严禁读取 auth.token）`,
    `隔离环境变量: SA_ASSIGNMENT_ID=${ctx.assignmentId}`,
    `Seatbelt 策略快照: ${seatbeltProfilePath}`,
  ].join('\n')
}

function formatWorkerInputBatch(
  batch: readonly WorkerInput[],
  handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>,
): CodexUserInputText[] {
  return batch.map(item => ({
    type: 'text',
    text: formatWorkerInputEnvelope(item, handle),
    text_elements: [],
  }))
}

function extractApprovalSummary(
  method: CodexApprovalMethod,
  params: Record<string, unknown>,
): { readonly kind: AttentionKind; readonly prompt: string; readonly options: readonly string[] } {
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const command = typeof params.command === 'string' && params.command.trim() ? params.command.trim() : '(未提供命令)'
      const reason = typeof params.reason === 'string' && params.reason.trim() ? `；原因：${params.reason.trim()}` : ''
      const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? `（目录：${params.cwd.trim()}）` : ''
      return {
        kind: 'approval',
        prompt: `Codex 请求执行命令审批：${command}${cwd}${reason}`,
        options: ['accept', 'decline'],
      }
    }
    case 'item/fileChange/requestApproval': {
      const reason = typeof params.reason === 'string' && params.reason.trim() ? params.reason.trim() : '修改工作区外文件'
      const grantRoot = typeof params.grantRoot === 'string' && params.grantRoot.trim() ? `（目录：${params.grantRoot.trim()}）` : ''
      return {
        kind: 'approval',
        prompt: `Codex 请求文件修改审批：${reason}${grantRoot}`,
        options: ['accept', 'decline'],
      }
    }
    case 'item/permissions/requestApproval': {
      const reason = typeof params.reason === 'string' && params.reason.trim() ? params.reason.trim() : '请求额外沙箱权限'
      return {
        kind: 'approval',
        prompt: `Codex 请求权限扩展审批：${reason}`,
        options: ['accept', 'decline'],
      }
    }
    case 'item/tool/requestUserInput': {
      const questions = Array.isArray(params.questions) ? params.questions : []
      const firstQuestion = asRecord(questions[0])
      const text = typeof firstQuestion.question === 'string' && firstQuestion.question.trim()
        ? firstQuestion.question.trim()
        : 'Codex 请求人工补充输入'
      const opts = Array.isArray(firstQuestion.options)
        ? firstQuestion.options.map(item => String(asRecord(item).label ?? '')).filter(Boolean)
        : []
      return {
        kind: 'question',
        prompt: text,
        options: opts,
      }
    }
    case 'mcpServer/elicitation/request': {
      const serverName = typeof params.serverName === 'string' && params.serverName.trim()
        ? params.serverName.trim()
        : '(未知 MCP)'
      const message = typeof params.message === 'string' && params.message.trim()
        ? params.message.trim()
        : `Codex 请求调用 MCP 服务 ${serverName}`
      return {
        kind: 'approval',
        prompt: message,
        options: ['accept', 'decline'],
      }
    }
    case 'execCommandApproval': {
      const command = Array.isArray(params.command)
        ? params.command.map(String).join(' ')
        : String(params.command ?? '(未提供命令)')
      return {
        kind: 'approval',
        prompt: `Codex 请求命令审批：${command}`,
        options: ['approved', 'denied'],
      }
    }
    case 'applyPatchApproval': {
      const reason = typeof params.reason === 'string' && params.reason.trim() ? params.reason.trim() : '应用代码补丁'
      return {
        kind: 'approval',
        prompt: `Codex 请求补丁审批：${reason}`,
        options: ['approved', 'denied'],
      }
    }
  }
}

function firstString(...values: readonly unknown[]): string {
  for (const val of values) {
    if (typeof val === 'string' && val.length > 0) return val
  }
  return ''
}

function buildApprovalRpcResult(
  method: CodexApprovalMethod,
  params: Record<string, unknown>,
  decision: CodexApprovalBridgeDecision,
  cancelled = false,
): Record<string, unknown> {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': {
      if (cancelled) return { decision: 'cancel' }
      if (decision.allow !== true) return { decision: 'decline' }
      return { decision: decision.scope === 'session' ? 'acceptForSession' : 'accept' }
    }
    case 'item/permissions/requestApproval':
      return {
        permissions: !cancelled && decision.allow === true ? asRecord(params.permissions) : {},
        scope: decision.scope === 'session' ? 'session' : 'turn',
      }
    case 'item/tool/requestUserInput': {
      const answers: Record<string, { readonly answers: readonly string[] }> = {}
      if (!cancelled && decision.allow === true) {
        if (decision.answers) {
          for (const [qId, values] of Object.entries(decision.answers)) {
            answers[qId] = { answers: [...values] }
          }
        } else {
          const questions = Array.isArray(params.questions) ? params.questions : []
          const replyText = decision.reply?.trim()
          if (!replyText || questions.length !== 1) return {answers}
          for (const item of questions) {
            const qId = asRecord(item).id
            if (typeof qId === 'string' && qId) {
              answers[qId] = { answers: [replyText] }
            }
          }
        }
      }
      return { answers }
    }
    case 'mcpServer/elicitation/request': {
      if (cancelled) return { action: 'cancel', content: null, _meta: null }
      if (decision.allow !== true) return { action: 'decline', content: null, _meta: null }
      return { action: 'accept', content: {}, _meta: null }
    }
    case 'execCommandApproval':
    case 'applyPatchApproval': {
      if (cancelled) return { decision: 'abort' }
      if (decision.allow !== true) {
        return { decision: { denied: { rejection: decision.reply?.trim() || 'Super Agent 拒绝该审批请求' } } }
      }
      return { decision: decision.scope === 'session' ? 'approved_for_session' : 'approved' }
    }
  }
}

function isApprovalMethod(method: string): method is CodexApprovalMethod {
  return method === 'item/commandExecution/requestApproval'
    || method === 'item/fileChange/requestApproval'
    || method === 'item/permissions/requestApproval'
    || method === 'item/tool/requestUserInput'
    || method === 'mcpServer/elicitation/request'
    || method === 'execCommandApproval'
    || method === 'applyPatchApproval'
}

export class CodexAppServerAdapter implements HostWorkerAdapter {
  readonly adapter = 'codex-app-server' as const
  readonly capabilities: ExecutorCapabilities = {
    canSteerInFlight: true,
    canDeliverWhenIdle: true,
    canStopHard: true,
    canResume: true,
    canCollectMissedResult: true,
    supportsAttentionBridge: true,
    isolation: 'seatbelt',
    canEnforceReadOnly: true,
  }
  readonly codexSocketPath: string
  readonly superAgentHome: string
  readonly authTokenPath: string
  readonly adminTokenPath: string
  private readonly seatbeltProfileDir: string
  private readonly codexBin: string
  private readonly codexHome?: string
  private readonly autoSpawn: boolean
  private readonly discoverConfigMcpServers: boolean
  private readonly allowedMcpServers: ReadonlySet<string>
  private readonly configuredDisabledMcpServers: readonly string[]
  private readonly connectTimeoutMs: number
  private readonly rpcTimeoutMs: number
  private readonly stopGraceMs: number
  private readonly quiescencePollMs: number
  private readonly quiescenceTimeoutMs: number
  private verifyingCheck?: (assignmentId: string) => boolean
  private attentionBridge?: CodexAttentionBridge
  private readonly onNotification?: (notification: CodexServerNotification) => void
  private onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  private onAsyncEvent?: (event: WorkerAsyncEvent) => void
  private readonly processScanner?: (assignmentId: string) => readonly number[]

  private managedProcess: ChildProcess | null = null
  private managedStderrTail = ''
  private ws: WebSocket | null = null
  private initializedInfo: CodexInitializeResponse | null = null
  private connectPromise: Promise<void> | null = null
  private nextRpcId = 1
  private readonly pendingRpcs = new Map<CodexRequestId, PendingRpc>()
  private readonly sessionsByAssignment = new Map<string, ActiveSession>()
  private readonly assignmentByThread = new Map<string, string>()
  private readonly pendingApprovals = new Map<CodexRequestId, PendingApprovalEntry>()
  private discoveredExternalMcpNames = new Set<string>()
  private closed = false

  constructor(options: CodexAppServerAdapterOptions = {}) {
    const resolvedPaths = resolvePaths({
      ...(options.superAgentHome ? { homeDir: options.superAgentHome } : {}),
    })
    this.superAgentHome = resolvedPaths.homeDir
    this.authTokenPath = options.authTokenPath?.trim() || resolvedPaths.authTokenPath
    this.adminTokenPath = options.adminTokenPath?.trim() || resolvedPaths.adminTokenPath
    this.codexSocketPath = options.codexSocketPath?.trim() || resolvedPaths.codexSockPath
    const socketBytes = Buffer.byteLength(this.codexSocketPath, 'utf8')
    if (socketBytes >= MAX_UNIX_SOCKET_BYTES) {
      throw new Error(`codexSocketPath 须严格低于 ${MAX_UNIX_SOCKET_BYTES} 字节 (实际 ${socketBytes}): ${this.codexSocketPath}`)
    }

    this.seatbeltProfileDir = options.seatbeltProfileDir?.trim() || join(this.superAgentHome, 'seatbelt')
    this.codexBin = options.codexBin?.trim() || 'codex'
    this.codexHome = options.codexHome
    this.autoSpawn = options.autoSpawn ?? true
    this.discoverConfigMcpServers = options.discoverConfigMcpServers ?? true
    this.allowedMcpServers = new Set([
      ...DEFAULT_ALLOWED_MCP_SERVERS,
      ...(options.allowedMcpServers ?? []),
    ])
    this.configuredDisabledMcpServers = [...(options.disabledMcpServers ?? [])]
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
    this.quiescencePollMs = options.quiescencePollMs ?? DEFAULT_QUIESCENCE_POLL_MS
    this.quiescenceTimeoutMs = options.quiescenceTimeoutMs ?? DEFAULT_QUIESCENCE_TIMEOUT_MS
    this.verifyingCheck = options.isTicketVerifying
    this.attentionBridge = options.attentionBridge
    this.onNotification = options.onNotification
    this.onTokenUsage = options.onTokenUsage
    this.processScanner = options.processScanner
  }

  hasExplicitAttentionBridge(): boolean {
    return this.attentionBridge !== undefined
  }

  setAttentionBridge(bridge: CodexAttentionBridge): void {
    this.attentionBridge = bridge
  }

  hasExplicitVerifyingCheck(): boolean {
    return this.verifyingCheck !== undefined
  }

  setVerifyingCheck(check: (assignmentId: string) => boolean): void {
    this.verifyingCheck = check
  }

  hasExplicitTokenUsageCallback(): boolean {
    return this.onTokenUsage !== undefined
  }

  setTokenUsageCallback(cb: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void): void {
    this.onTokenUsage = cb
  }

  get serverInfo(): CodexInitializeResponse | null {
    return this.initializedInfo
  }

  getResumeCommand(handle: Pick<WorkerHandle, 'hostSessionId'>): string {
    return buildCodexResumeCommand(handle.hostSessionId)
  }

  getSeatbeltProfile(assignmentId: string): SeatbeltProfile | undefined {
    return this.sessionsByAssignment.get(assignmentId)?.seatbeltProfile
  }

  private collectPreSpawnDisabledMcpNames(): string[] {
    const names = new Set<string>(this.configuredDisabledMcpServers)
    if (this.discoverConfigMcpServers) {
      for (const discovered of discoverConfiguredMcpServers(this.codexHome)) {
        names.add(discovered)
      }
    }
    for (const allowed of this.allowedMcpServers) names.delete(allowed)
    return [...names].sort()
  }

  private openSocketOnce(timeoutMs: number): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws+unix://${this.codexSocketPath}:/`)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { ws.terminate() } catch {}
        reject(new Error(`连接 Codex App Server Unix Socket 超时 (${timeoutMs}ms): ${this.codexSocketPath}`))
      }, timeoutMs)

      ws.once('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(ws)
      })
      ws.once('error', err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      })
    })
  }

  private spawnManagedAppServer(): void {
    if (this.managedProcess && this.managedProcess.exitCode === null && !this.managedProcess.killed) {
      return
    }
    const sockDir = dirname(this.codexSocketPath)
    mkdirSync(sockDir, { recursive: true, mode: 0o700 })
    if (existsSync(this.codexSocketPath)) {
      try { unlinkSync(this.codexSocketPath) } catch {}
    }

    const disabledNames = this.collectPreSpawnDisabledMcpNames()
    const args: string[] = [
      'app-server',
      '--listen',
      `unix://${this.codexSocketPath}`,
      '-c',
      'features.plugins=false',
      '-c',
      'features.hooks=false',
    ]
    for (const serverName of disabledNames) {
      args.push('-c', `mcp_servers.${formatTomlKeySegment(serverName)}.enabled=false`)
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SA_WORKER_HOST: '1',
    }
    delete env.SA_WRAPPER_CLIENT_SESSION_ID
    delete env.SA_SURFACE
    delete env.SA_RESIDENT_ROUTER_SELF
    if (this.codexHome) env.CODEX_HOME = this.codexHome

    const child = spawn(this.codexBin, args, {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    this.managedStderrTail = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      this.managedStderrTail = (this.managedStderrTail + chunk.toString('utf8')).slice(-4096)
    })
    child.unref()
    child.on('exit', () => {
      if (this.managedProcess === child) this.managedProcess = null
    })
    this.managedProcess = child
  }

  private rejectOutstanding(reason: string): void {
    this.withdrawApprovals()
    for (const [id, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(reason))
      this.pendingRpcs.delete(id)
    }
  }

  private attachSocketListeners(ws: WebSocket): void {
    ws.on('message', raw => {
      if (this.ws !== ws) return
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return
      }
      this.handleIncomingMessage(asRecord(parsed))
    })

    const handleDisconnect = (reason: string) => {
      if (this.ws !== ws) return
      this.ws = null
      this.initializedInfo = null
      this.rejectOutstanding(reason)
    }

    ws.on('close', () => handleDisconnect('Codex App Server 连接已关闭'))
    ws.on('error', err => handleDisconnect(`Codex App Server 连接异常: ${err.message}`))
  }

  private async connectAndInitialize(): Promise<void> {
    if (this.closed) throw new Error('CodexAppServerAdapter 已关闭')
    let ws: WebSocket | null = null
    try {
      ws = await this.openSocketOnce(Math.min(this.connectTimeoutMs, 1500))
    } catch (initialError) {
      if (!this.autoSpawn) throw initialError
      this.spawnManagedAppServer()
      const deadline = Date.now() + this.connectTimeoutMs
      let lastErr: Error = initialError instanceof Error ? initialError : new Error(String(initialError))
      while (Date.now() < deadline) {
        if (this.managedProcess && this.managedProcess.exitCode !== null) {
          const detail = this.managedStderrTail.trim() ? `: ${this.managedStderrTail.trim()}` : ''
          throw new Error(`受管 codex app-server 提前退出 (code=${this.managedProcess.exitCode})${detail}`)
        }
        try {
          ws = await this.openSocketOnce(Math.min(1000, Math.max(100, deadline - Date.now())))
          break
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err))
          await sleep(100)
        }
      }
      if (!ws) throw lastErr
    }

    if (this.ws && this.ws !== ws) this.rejectOutstanding('Codex App Server 连接已更换')
    this.ws = ws
    this.attachSocketListeners(ws)

    const initParams: CodexInitializeParams = {
      clientInfo: {
        name: 'super-agent',
        title: 'Super Agent Coordinator',
        version: '0.1.0',
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
      },
    }
    const rawInit = await this.sendRequest('initialize', initParams)
    const initObj = asRecord(rawInit)
    this.initializedInfo = {
      userAgent: String(initObj.userAgent ?? ''),
      codexHome: String(initObj.codexHome ?? ''),
      platformFamily: String(initObj.platformFamily ?? ''),
      platformOs: String(initObj.platformOs ?? ''),
    }
    this.sendNotification('initialized')
    await this.refreshConfiguredExternalMcpNames()
  }

  async ensureConnected(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.initializedInfo) return
    if (!this.connectPromise) {
      this.connectPromise = this.connectAndInitialize().finally(() => {
        this.connectPromise = null
      })
    }
    await this.connectPromise
  }

  private sendRaw(payload: Record<string, unknown>): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('Codex App Server Socket 未就绪')
    }
    ws.send(JSON.stringify(payload))
  }

  private sendNotification(method: string, params?: unknown): void {
    this.sendRaw({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    })
  }

  private sendRequest(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextRpcId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id)
        reject(new Error(`Codex RPC ${method} 超时 (${this.rpcTimeoutMs}ms)`))
      }, this.rpcTimeoutMs)
      this.pendingRpcs.set(id, { resolve, reject, timer })
      try {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        })
      } catch (error) {
        clearTimeout(timer)
        this.pendingRpcs.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private sendServerResponse(id: CodexRequestId, result: Record<string, unknown>): void {
    try {
      this.sendRaw({ jsonrpc: '2.0', id, result })
    } catch {}
  }

  private sendServerError(id: CodexRequestId, code: number, message: string): void {
    try {
      this.sendRaw({ jsonrpc: '2.0', id, error: { code, message } })
    } catch {}
  }

  private handleIncomingMessage(msg: Record<string, unknown>): void {
    const hasId = isRequestId(msg.id)
    const method = typeof msg.method === 'string' ? msg.method : null

    if (hasId && ('result' in msg || 'error' in msg)) {
      const pending = this.pendingRpcs.get(msg.id as CodexRequestId)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pendingRpcs.delete(msg.id as CodexRequestId)
      if ('error' in msg && msg.error !== undefined && msg.error !== null) {
        const errObj = asRecord(msg.error)
        const errMessage = typeof errObj.message === 'string' ? errObj.message : JSON.stringify(msg.error)
        const err = new Error(errMessage) as Error & { code?: number; status?: number }
        if (typeof errObj.code === 'number') err.code = errObj.code
        if (errObj.code === 429 || /\b429\b|rate.?limit/i.test(errMessage)) err.status = 429
        pending.reject(err)
      } else {
        pending.resolve(msg.result)
      }
      return
    }

    if (hasId && method) {
      void this.handleServerRequest(msg.id as CodexRequestId, method, asRecord(msg.params))
      return
    }

    if (method) {
      this.handleServerNotification(method, asRecord(msg.params))
    }
  }

  setAsyncEventCallback(cb: (event: WorkerAsyncEvent) => void): void {
    this.onAsyncEvent = cb
  }

  private extractNotificationTurnId(params: Record<string, unknown>): string | null {
    const turn = asRecord(params.turn)
    if (typeof turn.id === 'string' && turn.id.trim()) return turn.id.trim()
    if (typeof params.turnId === 'string' && params.turnId.trim()) return params.turnId.trim()
    const item = asRecord(params.item)
    if (typeof item.turnId === 'string' && item.turnId.trim()) return item.turnId.trim()
    if (typeof item.turn_id === 'string' && item.turn_id.trim()) return item.turn_id.trim()
    return null
  }

  private replayEarlyTurnEvents(session: ActiveSession, threadId: string, turnId: string): void {
    const queued = session.earlyTurnEvents.get(turnId)
    if (!queued?.length) return
    session.earlyTurnEvents.delete(turnId)
    for (const evt of queued) {
      this.applyTurnNotification(session, session.ctx.assignmentId, threadId, evt.method, evt.params)
    }
  }

  private applyTurnNotification(
    session: ActiveSession,
    assignmentId: string,
    threadId: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (method === 'turn/started') {
      const turn = asRecord(params.turn)
      if (typeof turn.id === 'string') {
        if (session.activeTurnId !== turn.id) this.withdrawApprovals(threadId)
        session.activeTurnId = turn.id
      }
      session.turnActive = true
      session.threadStatus = 'active'
      return
    }
    if (method === 'item/completed') {
      const item = asRecord(params.item)
      const turnId = this.extractNotificationTurnId(params) ?? session.activeTurnId
      if (!turnId) return
      const itemType = String(item.type ?? '')
      if (itemType === 'agentMessage' || itemType === 'agent_message' || (itemType === 'message' && item.role === 'assistant')) {
        const phase = typeof item.phase === 'string' ? item.phase : null
        let text = ''
        if (typeof item.text === 'string') text = item.text.trim()
        else if (Array.isArray(item.content)) {
          text = item.content
            .map(c => (typeof c === 'object' && c !== null && typeof (c as { text?: unknown }).text === 'string'
              ? String((c as { text: string }).text).trim()
              : ''))
            .filter(Boolean)
            .join('\n')
            .trim()
        }
        if (text) {
          const list = session.turnMessages.get(turnId) ?? []
          list.push({ phase, text })
          session.turnMessages.set(turnId, list)
        }
      }
      return
    }
    if (method === 'turn/completed') {
      const turn = asRecord(params.turn)
      const turnId = this.extractNotificationTurnId(params) ?? session.activeTurnId
      if (!turnId || session.activeTurnId !== turnId) return
      if (session.settledTurnIds.has(turnId)) return
      session.settledTurnIds.add(turnId)
      this.withdrawApprovals(threadId, turnId)
      session.turnActive = false
      session.threadStatus = 'idle'
      const status = typeof turn.status === 'string' ? turn.status : 'completed'
      if (status === 'failed' || turn.error !== undefined) {
        const classified = classifyCodexError(turn.error ?? status)
        session.lastErrorCategory = classified.category
        session.turnCompletedStatus.set(turnId, { status, error: classified.message, category: classified.category })
        this.onAsyncEvent?.({
          ticketId: session.ctx.ticketId,
          assignmentId,
          generation: session.ctx.generation,
          kind: classified.triggersQuotaCooldown ? 'rate_limit' : 'error',
          message: classified.message,
          errorCategory: classified.category,
          model: null,
        })
      } else {
        session.turnCompletedStatus.set(turnId, { status })
        if (status === 'completed') {
          this.onAsyncEvent?.({
            ticketId: session.ctx.ticketId,
            assignmentId,
            generation: session.ctx.generation,
            kind: 'idle',
            message: 'Codex turn/completed',
            model: null,
          })
        }
      }
    }
  }

  private handleServerNotification(method: string, params: Record<string, unknown>): void {
    const threadId = typeof params.threadId === 'string' ? params.threadId : null
    if (threadId) {
      const assignmentId = this.assignmentByThread.get(threadId)
      const session = assignmentId ? this.sessionsByAssignment.get(assignmentId) : undefined
      if (session) {
        const eventTurnId = this.extractNotificationTurnId(params)
        if (
          eventTurnId
          && (method === 'turn/started' || method === 'item/completed' || method === 'turn/completed')
          && session.activeTurnId !== eventTurnId
        ) {
          if (!session.settledTurnIds.has(eventTurnId)) {
            const list = session.earlyTurnEvents.get(eventTurnId) ?? []
            if (list.length < 200) {
              list.push({ method, params })
              session.earlyTurnEvents.set(eventTurnId, list)
            }
          }
        } else if (method === 'turn/started' || method === 'item/completed' || method === 'turn/completed') {
          this.applyTurnNotification(session, assignmentId!, threadId, method, params)
        } else if (method === 'thread/status/changed') {
          const statusObj = asRecord(params.status)
          const statusType = statusObj.type
          if (statusType === 'active' || statusType === 'idle' || statusType === 'notLoaded' || statusType === 'systemError') {
            session.threadStatus = statusType
            if (statusType !== 'active') session.turnActive = false
          }
        } else if (method === 'thread/closed') {
          this.withdrawApprovals(threadId)
          session.turnActive = false
          session.threadStatus = 'notLoaded'
        } else if (method === 'thread/tokenUsage/updated' && assignmentId) {
          const parsed = parseTokenUsage(params.tokenUsage, 'codex-app-server')
          if (parsed) {
            this.onTokenUsage?.(assignmentId, session.ctx.generation, parsed)
          }
        }
      }
    }
    this.onNotification?.({ method, params })
  }

  private withdrawApprovals(threadId?: string, turnId?: string): void {
    for (const [id, entry] of this.pendingApprovals) {
      if ((threadId && threadId !== entry.threadId) || (turnId && turnId !== entry.turnId)) continue
      entry.resolved = true
      this.pendingApprovals.delete(id)
      entry.controller.abort()
    }
  }

  private async handleServerRequest(
    requestId: CodexRequestId,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (!isApprovalMethod(method)) {
      this.sendServerError(requestId, -32601, `Super Agent 未实现服务端请求方法: ${method}`)
      return
    }

    const threadId = firstString(params.threadId, params.conversationId)
    const turnId = firstString(params.turnId)
    const itemId = firstString(params.itemId, params.callId) || String(requestId)

    const assignmentId = this.assignmentByThread.get(threadId)
    const session = assignmentId ? this.sessionsByAssignment.get(assignmentId) : undefined
    if (!session || session.stopped || !turnId || !session.turnActive || session.activeTurnId !== turnId) {
      this.sendServerResponse(requestId, buildApprovalRpcResult(method, params, {allow:false}, Boolean(session?.stopped)))
      return
    }
    if (this.pendingApprovals.has(requestId)) return
    const entry: PendingApprovalEntry = {
      requestId, method, threadId, turnId, controller: new AbortController(), resolved:false,
    }
    this.pendingApprovals.set(requestId, entry)

    try {
      if (method === 'mcpServer/elicitation/request') {
        const serverName = typeof params.serverName === 'string' ? params.serverName.trim() : ''
        if (serverName === 'super-agent-worker' && this.allowedMcpServers.has(serverName)) {
          if (!entry.resolved) {
            entry.resolved = true
            this.sendServerResponse(requestId, { action: 'accept', content: {}, _meta: null })
          }
          return
        }
      }

      if (
        (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval')
        && session.ctx.accessMode === 'write'
      ) {
        const rawCmd = Array.isArray(params.command)
          ? params.command.map(String).join(' ')
          : (typeof params.command === 'string' ? params.command : '')
        const unwrapped = rawCmd.trim().replace(/^\/bin\/(?:z?sh)\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/, '$2').trim()
        const cmdToCheck = unwrapped || rawCmd.trim()
        const reqCwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : session.ctx.workspaceDir
        const safeCwd = (() => {
          try {
            const cReq = canonicalizeSandboxPath(reqCwd, 'cwd')
            const cWs = canonicalizeSandboxPath(session.ctx.workspaceDir, 'workspaceDir')
            return cReq === cWs || cReq.startsWith(cWs + '/')
          } catch {
            return false
          }
        })()
        const hasRm = /(?:^|[\s;&])rm(?:\s|$)/.test(cmdToCheck)
        const hasPushOrForce = /\bgit\s+(?:push|reset|clean|rebase|checkout|switch)\b|\s--force\b/.test(cmdToCheck)
        if (
          safeCwd
          && cmdToCheck
          && !hasRm
          && !hasPushOrForce
          && isScopedLocalWorktreeCommandAllowed(cmdToCheck, reqCwd, 'write', session.ctx.gitDeliveryMode ?? 'local_only')
        ) {
          if (!entry.resolved) {
            entry.resolved = true
            this.sendServerResponse(requestId, buildApprovalRpcResult(method, params, { allow: true }, false))
          }
          return
        }
      }

      if (!this.attentionBridge) {
        const result = buildApprovalRpcResult(method, params, { allow: false }, Boolean(session?.stopped))
        if (!entry.resolved) {
          entry.resolved = true
          this.sendServerResponse(requestId, result)
        }
        return
      }

      const summary = extractApprovalSummary(method, params)
      const decision = await this.attentionBridge({
        method,
        requestId,
        ticketId: session.ctx.ticketId,
        assignmentId: session.ctx.assignmentId,
        generation: session.ctx.generation,
        threadId,
        turnId,
        itemId,
        kind: summary.kind,
        prompt: summary.prompt,
        options: summary.options,
        rawParams: params,
        signal: entry.controller.signal,
      })

      if (!entry.resolved) {
        entry.resolved = true
        const invalidated = session.stopped || session.activeTurnId !== turnId || !session.turnActive
        const result = buildApprovalRpcResult(method, params, decision, invalidated)
        this.sendServerResponse(requestId, result)
      }
    } catch {
      if (!entry.resolved) {
        entry.resolved = true
        this.sendServerResponse(requestId, buildApprovalRpcResult(method, params, { allow: false }, false))
      }
    } finally {
      if (this.pendingApprovals.get(requestId) === entry) this.pendingApprovals.delete(requestId)
    }
  }

  private async refreshConfiguredExternalMcpNames(cwd?: string): Promise<string[]> {
    const names = new Set<string>(this.collectPreSpawnDisabledMcpNames())
    for (const prev of this.discoveredExternalMcpNames) names.add(prev)
    try {
      const raw = await this.sendRequest('config/read', {
        includeLayers: false,
        ...(cwd ? { cwd } : {}),
      })
      const cfg = asRecord(asRecord(raw).config)
      const mcpServers = asRecord(cfg.mcp_servers)
      for (const name of Object.keys(mcpServers)) {
        if (!this.allowedMcpServers.has(name)) names.add(name)
      }
    } catch {}
    for (const allowed of this.allowedMcpServers) names.delete(allowed)
    this.discoveredExternalMcpNames = names
    return [...names].sort()
  }

  private async listMcpServerStatusesRaw(threadId?: string): Promise<CodexMcpServerStatus[]> {
    const all: CodexMcpServerStatus[] = []
    let cursor: string | null = null
    for (let page = 0; page < 32; page++) {
      const raw = await this.sendRequest('mcpServerStatus/list', {
        detail: 'toolsAndAuthOnly',
        ...(threadId ? { threadId } : {}),
        ...(cursor ? { cursor } : {}),
      })
      const obj = asRecord(raw)
      const data = Array.isArray(obj.data) ? obj.data : []
      for (const item of data) {
        const rec = asRecord(item)
        if (typeof rec.name !== 'string') continue
        const rawTools = asRecord(rec.tools)
        const tools: Record<string, CodexMcpTool> = {}
        for (const [toolKey, toolVal] of Object.entries(rawTools)) {
          const toolObj = asRecord(toolVal)
          tools[toolKey] = {
            name: typeof toolObj.name === 'string' ? toolObj.name : toolKey,
            ...(toolObj.annotations !== undefined ? { annotations: toolObj.annotations } : {}),
          }
        }
        const status = typeof rec.runtimeStatus === 'string'
          ? (rec.runtimeStatus as CodexMcpConnectionStatus)
          : null
        all.push({
          name: rec.name,
          runtimeStatus: status,
          tools,
          ...(typeof rec.toolsError === 'string' || rec.toolsError === null ? { toolsError: rec.toolsError } : {}),
        })
      }
      cursor = typeof obj.nextCursor === 'string' && obj.nextCursor ? obj.nextCursor : null
      if (!cursor) break
    }
    return all
  }

  async listMcpServerStatuses(threadId?: string): Promise<CodexMcpServerStatus[]> {
    await this.ensureConnected()
    return this.listMcpServerStatusesRaw(threadId)
  }

  async assertExternalWritableMcpDisabled(threadId?: string): Promise<void> {
    const statuses = await this.listMcpServerStatuses(threadId)
    const violations = findDisallowedActiveMcpServers(statuses, this.allowedMcpServers)
    if (violations.length > 0) {
      throw new Error(`外部可写 MCP 未禁用，拒绝启动 Codex Worker: ${violations.join(', ')}`)
    }
  }

  private buildThreadConfigOverrides(
    ctx: LaunchContext,
    roleModel: RoleModel,
    seatbeltProfile: SeatbeltProfile,
    seatbeltProfilePath: string,
    disabledMcpNames: readonly string[],
  ): Record<string, unknown> {
    const filesystem: Record<string, 'none' | 'read' | 'write'> = {
      '/': 'read',
    }
    for (const root of seatbeltProfile.writableRoots) {
      filesystem[root] = 'write'
    }
    for (const sensitiveName of [
      'state.sqlite',
      'state.sqlite-wal',
      'state.sqlite-shm',
      'daemon.json',
      'auto-route-policy.json',
      'worker-sessions.json',
      'agy-app-endpoint.json',
    ]) {
      filesystem[canonicalizeSandboxPath(join(this.superAgentHome, sensitiveName), sensitiveName)] = 'none'
    }
    filesystem[seatbeltProfile.authTokenPath] = 'none'
    if (seatbeltProfile.adminTokenPath) {
      filesystem[seatbeltProfile.adminTokenPath] = 'none'
    }
    for (const dirName of ['leases', 'logs', 'seatbelt']) {
      filesystem[canonicalizeSandboxPath(join(this.superAgentHome, dirName), dirName)] = 'read'
    }
    for (const dirName of ['admin', 'backups', 'worker-claims', 'worker-tokens']) {
      filesystem[canonicalizeSandboxPath(join(this.superAgentHome, dirName), dirName)] = 'none'
    }
    if (
      seatbeltProfile.workerTokenPath
      && seatbeltProfile.workerTokenPath !== seatbeltProfile.authTokenPath
      && seatbeltProfile.workerTokenPath !== seatbeltProfile.adminTokenPath
    ) {
      filesystem[seatbeltProfile.workerTokenPath] = 'read'
    }

    const config: Record<string, unknown> = {
      default_permissions: 'sa_worker',
      permissions: {
        sa_worker: {
          filesystem,
          network: { enabled: false },
        },
      },
      'shell_environment_policy.set.SA_ASSIGNMENT_ID': ctx.assignmentId,
      'shell_environment_policy.set.SA_TICKET_ID': ctx.ticketId,
      'shell_environment_policy.set.SA_GENERATION': String(ctx.generation),
      'shell_environment_policy.set.SA_ROLE': ctx.role,
      'shell_environment_policy.set.SA_ACCESS_MODE': ctx.accessMode,
      'shell_environment_policy.set.SA_WORKER_MCP_URL': ctx.workerMcpUrl,
      'shell_environment_policy.set.SA_WORKER_TOKEN_PATH': ctx.workerTokenPath,
      'shell_environment_policy.set.SA_SEATBELT_PROFILE_PATH': seatbeltProfilePath,
    }
    for (const serverName of disabledMcpNames) {
      config[`mcp_servers.${formatTomlKeySegment(serverName)}.enabled`] = false
    }
    if (existsSync(ctx.workerTokenPath)) {
      config['mcp_servers.super-agent-worker.command'] = process.execPath
      config['mcp_servers.super-agent-worker.args'] = [WORKER_BRIDGE_PATH]
      config['mcp_servers.super-agent-worker.env.SA_WORKER_MCP_URL'] = ctx.workerMcpUrl
      config['mcp_servers.super-agent-worker.env.SA_WORKER_TOKEN_PATH'] = ctx.workerTokenPath
      config['mcp_servers.super-agent-worker.enabled'] = true
      config['mcp_servers.super-agent-worker.default_tools_approval_mode'] = 'approve'
    }
    if (roleModel.reasoningEffort !== undefined) {
      config.model_reasoning_effort = roleModel.reasoningEffort
    }
    return config
  }

  async startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle> {
    await this.ensureConnected()
    const canonicalWorkspace = canonicalizeSandboxPath(ctx.workspaceDir, 'workspaceDir')
    const canonicalRepoCommon = canonicalizeSandboxPath(ctx.repoCommonDir, 'repoCommonDir')
    const workspaceRoots = [...new Set([canonicalWorkspace, canonicalRepoCommon])]

    const seatbeltProfile = buildSeatbeltProfile({
      accessMode: ctx.accessMode,
      workspaceDir: canonicalWorkspace,
      repoCommonDir: canonicalRepoCommon,
      superAgentHome: this.superAgentHome,
      authTokenPath: this.authTokenPath,
      adminTokenPath: this.adminTokenPath,
      workerTokenPath: ctx.workerTokenPath,
    })
    const seatbeltProfilePath = writeSeatbeltProfileFile(
      this.seatbeltProfileDir,
      ctx.assignmentId,
      ctx.generation,
      seatbeltProfile,
    )

    const disabledMcpNames = await this.refreshConfiguredExternalMcpNames(canonicalWorkspace)
    const { sandbox, sandboxPolicy } = mapAccessModeToSandbox(ctx.accessMode, seatbeltProfile.writableRoots)

    const threadStartParams: Record<string, unknown> = {
      cwd: canonicalWorkspace,
      runtimeWorkspaceRoots: workspaceRoots,
      approvalPolicy: 'on-request',
      sandbox,
      developerInstructions: buildWorkerDeveloperInstructions(ctx, seatbeltProfilePath),
      config: this.buildThreadConfigOverrides(ctx, roleModel, seatbeltProfile, seatbeltProfilePath, disabledMcpNames),
      ...(roleModel.model !== null ? { model: roleModel.model } : {}),
      ...(roleModel.provider !== undefined ? { modelProvider: roleModel.provider } : {}),
    }

    const rawThreadStart = await this.sendRequest('thread/start', threadStartParams)
    const threadResp = asRecord(rawThreadStart)
    const threadObj = asRecord(threadResp.thread)
    const threadId = typeof threadObj.id === 'string' && threadObj.id.trim() ? threadObj.id.trim() : ''
    if (!threadId) {
      throw new Error('Codex thread/start 响应缺少有效的 thread.id')
    }
    const pickStr = (...vals: readonly unknown[]) => {
      for (const v of vals) if (typeof v === 'string' && v.trim()) return v.trim()
      return null
    }
    const parseEffort = (v: string | null): ReasoningEffort | null => (
      v === 'low' || v === 'medium' || v === 'high' || v === 'xhigh' || v === 'max' ? v : null
    )
    const requestedModel = roleModel.model?.trim() || null
    const requestedReasoningEffort: ReasoningEffort | null = roleModel.reasoningEffort ?? null
    const threadModel = pickStr(threadObj.model, threadResp.model)
    const threadEffort = parseEffort(pickStr(threadObj.effort, threadResp.effort, threadObj.reasoningEffort, threadResp.reasoningEffort))
    if (requestedModel && threadModel && threadModel !== requestedModel) {
      throw new Error(`Codex thread/start 返回模型 ${threadModel} 与请求 ${requestedModel} 不一致`)
    }
    if (requestedReasoningEffort && threadEffort && threadEffort !== requestedReasoningEffort) {
      throw new Error(`Codex thread/start 返回档位 ${threadEffort} 与请求 ${requestedReasoningEffort} 不一致`)
    }

    const session: ActiveSession = {
      ctx,
      threadId,
      seatbeltProfile,
      seatbeltProfilePath,
      activeTurnId: null,
      turnActive: false,
      stopped: false,
      threadStatus: 'idle',
      earlyTurnEvents: new Map(),
      settledTurnIds: new Set(),
      rolledOverTurnIds: new Set(),
      turnMessages: new Map(),
      turnCompletedStatus: new Map(),
    }
    this.sessionsByAssignment.set(ctx.assignmentId, session)
    this.assignmentByThread.set(threadId, ctx.assignmentId)

    try {
      await this.assertExternalWritableMcpDisabled(threadId)

      const turnStartParams: Record<string, unknown> = {
        threadId,
        input: [{ type: 'text', text: ctx.instructions, text_elements: [] }],
        cwd: canonicalWorkspace,
        runtimeWorkspaceRoots: workspaceRoots,
        approvalPolicy: 'on-request',
        sandboxPolicy,
        ...(roleModel.model !== null ? { model: roleModel.model } : {}),
        ...(roleModel.reasoningEffort !== undefined ? { effort: roleModel.reasoningEffort } : {}),
      }
      const rawTurnStart = await this.sendRequest('turn/start', turnStartParams)
      const turnObj = asRecord(asRecord(rawTurnStart).turn)
      const turnId = typeof turnObj.id === 'string' && turnObj.id.trim() ? turnObj.id.trim() : ''
      if (!turnId) {
        throw new Error('Codex turn/start 响应缺少有效的 turn.id')
      }
      session.activeTurnId = turnId
      session.turnActive = turnObj.status !== 'completed' && turnObj.status !== 'interrupted' && turnObj.status !== 'failed'
      session.threadStatus = session.turnActive ? 'active' : 'idle'
      this.replayEarlyTurnEvents(session, threadId, turnId)

      const turnResp = asRecord(rawTurnStart)
      const turnModel = pickStr(turnObj.model, turnResp.model)
      const confirmedModel = turnModel ?? threadModel
      const modelConfirmed = Boolean(requestedModel && confirmedModel === requestedModel)
      const modelMismatch = Boolean(requestedModel && confirmedModel && confirmedModel !== requestedModel)
      const modelEvidenceSource = turnModel ? 'codex_turn_start' as const : (threadModel ? 'codex_thread_start' as const : null)
      const turnEffort = parseEffort(pickStr(turnObj.effort, turnResp.effort, turnObj.reasoningEffort, turnResp.reasoningEffort))
      const confirmedReasoningEffort = turnEffort ?? threadEffort
      const reasoningConfirmed = Boolean(requestedReasoningEffort && confirmedReasoningEffort === requestedReasoningEffort)
      const reasoningMismatch = Boolean(requestedReasoningEffort && confirmedReasoningEffort && confirmedReasoningEffort !== requestedReasoningEffort)
      const reasoningEvidenceSource = turnEffort ? 'codex_turn_start' as const : (threadEffort ? 'codex_thread_start' as const : null)
      const warnings: string[] = []
      if (modelMismatch) warnings.push(`Codex 实证模型 ${confirmedModel} 与请求 ${requestedModel} 不一致`)
      if (reasoningMismatch) warnings.push(`Codex 实证档位 ${confirmedReasoningEffort} 与请求 ${requestedReasoningEffort} 不一致`)
      if (modelMismatch || reasoningMismatch) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          try {
            await this.sendRequest('turn/interrupt', { threadId, turnId })
          } catch {}
        }
        throw new Error(warnings.join('; '))
      }

      return {
        adapter: this.adapter,
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        hostSessionId: threadId,
        hostTurnId: turnId,
        requestedModel,
        resolvedModelId: requestedModel,
        confirmedModel,
        modelConfirmed,
        modelMismatch,
        modelUnconfirmed: Boolean(requestedModel && !modelConfirmed && !modelMismatch),
        modelEvidenceSource,
        modelEvidenceAt: modelEvidenceSource ? new Date().toISOString() : null,
        requestedReasoningEffort,
        confirmedReasoningEffort,
        reasoningConfirmed,
        reasoningMismatch,
        reasoningEvidenceSource,
        ...(warnings.length ? { modelWarning: warnings.join('; ') } : {}),
      }
    } catch (error) {
      session.stopped = true
      session.turnActive = false
      this.sessionsByAssignment.delete(ctx.assignmentId)
      this.assignmentByThread.delete(threadId)
      throw error
    }
  }

  async deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
    const attemptId = batch[0]?.attemptId ?? `${handle.assignmentId}:empty`
    if (batch.length === 0) return { attemptId, accepted: true, ...(handle.hostTurnId ? { hostTurnId: handle.hostTurnId } : {}) }

    const session = this.sessionsByAssignment.get(handle.assignmentId)
    if (session?.stopped || session && (session.ctx.generation !== handle.generation || session.threadId !== handle.hostSessionId)) {
      return { attemptId, accepted: false }
    }

    await this.ensureConnected()
    const input = formatWorkerInputBatch(batch, handle)
    const expectedTurnId = session?.activeTurnId ?? handle.hostTurnId ?? null

    if (!expectedTurnId || session?.stopped) return {attemptId, accepted:false}
    if (session?.turnActive ?? true) {
      try {
        const rawSteer = await this.sendRequest('turn/steer', {
          threadId: handle.hostSessionId,
          expectedTurnId,
          input,
        })
        const turnId = typeof asRecord(rawSteer).turnId === 'string'
          ? String(asRecord(rawSteer).turnId)
          : expectedTurnId
        if (session) {
          session.activeTurnId = turnId
          session.turnActive = true
          session.threadStatus = 'active'
        }
        return { attemptId, accepted: true, hostTurnId: turnId }
      } catch (error) {
        const classified = classifyCodexError(error)
        if (session) session.lastErrorCategory = classified.category
        if (classified.triggersQuotaCooldown) {
          throw error
        }
        if (classified.category === 'steer_unavailable') {
          return { attemptId, accepted: false, unavailable: false, reason: classified.message }
        }
        if (!(error instanceof Error && 'code' in error && typeof error.code === 'number')) {
          throw error
        }
      }
    }

    const previous = await this.probeQuiescenceOnce(handle)
    if (!previous.quiescent || !this.ws || this.ws.readyState !== WebSocket.OPEN || session?.stopped || (session && session.activeTurnId !== expectedTurnId)) {
      return {attemptId, accepted:false}
    }
    const rawTurnStart = await this.sendRequest('turn/start', {
      threadId: handle.hostSessionId,
      input,
    })
    const turnObj = asRecord(asRecord(rawTurnStart).turn)
    const turnId = typeof turnObj.id === 'string' ? turnObj.id : undefined
    if (session && turnId) {
      if (expectedTurnId && expectedTurnId !== turnId) {
        session.rolledOverTurnIds.add(expectedTurnId)
      }
      session.activeTurnId = turnId
      session.turnActive = turnObj.status !== 'completed' && turnObj.status !== 'interrupted' && turnObj.status !== 'failed'
      session.threadStatus = session.turnActive ? 'active' : 'idle'
      this.replayEarlyTurnEvents(session, handle.hostSessionId, turnId)
    }
    return { attemptId, accepted: Boolean(turnId), ...(turnId ? { hostTurnId: turnId } : {}) }
  }

  private async scanAssignmentProcessesAsync(assignmentId: string): Promise<number[]> {
    if (this.processScanner) {
      return [...new Set(this.processScanner(assignmentId))].filter(
        pid => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && pid !== this.managedProcess?.pid,
      )
    }
    const exclude = new Set<number>()
    if (this.managedProcess?.pid) exclude.add(this.managedProcess.pid)
    return findAssignmentProcessIdsAsync(assignmentId, exclude)
  }

  private async terminateAssignmentProcesses(assignmentId: string): Promise<number[]> {
    invalidatePsSnapshotCache()
    let pids = await this.scanAssignmentProcessesAsync(assignmentId)
    if (pids.length === 0) return []

    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM') } catch {}
    }

    const graceDeadline = Date.now() + this.stopGraceMs
    while (Date.now() < graceDeadline) {
      invalidatePsSnapshotCache()
      pids = (await this.scanAssignmentProcessesAsync(assignmentId)).filter(isPidAlive)
      if (pids.length === 0) {
        invalidatePsSnapshotCache()
        return []
      }
      await sleep(50)
    }

    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL') } catch {}
    }

    const killDeadline = Date.now() + DEFAULT_KILL_WAIT_MS
    while (Date.now() < killDeadline) {
      invalidatePsSnapshotCache()
      pids = (await this.scanAssignmentProcessesAsync(assignmentId)).filter(isPidAlive)
      if (pids.length === 0) {
        invalidatePsSnapshotCache()
        return []
      }
      await sleep(50)
    }
    invalidatePsSnapshotCache()
    return (await this.scanAssignmentProcessesAsync(assignmentId)).filter(isPidAlive)
  }

  async requestStop(handle: WorkerHandle, _reason: string): Promise<void> {
    const session = this.sessionsByAssignment.get(handle.assignmentId)
    if (session && (session.ctx.generation !== handle.generation || session.threadId !== handle.hostSessionId)) {
      throw new Error('Codex 停止请求与当前执行不匹配')
    }
    if (session) session.stopped = true

    for (const [reqId, pending] of this.pendingApprovals.entries()) {
      if (pending.threadId !== handle.hostSessionId || pending.resolved) continue
      pending.resolved = true
      pending.controller.abort()
      this.sendServerResponse(reqId, buildApprovalRpcResult(pending.method, {}, { allow: false }, true))
      this.pendingApprovals.delete(reqId)
    }

    const turnId = session?.activeTurnId ?? handle.hostTurnId ?? null
    if (turnId && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        await this.sendRequest('turn/interrupt', {
          threadId: handle.hostSessionId,
          turnId,
        })
      } catch {}
    }

    await this.terminateAssignmentProcesses(handle.assignmentId)
  }

  private async scanProcessesChecked(
    assignmentId: string,
  ): Promise<{ readonly ok: true; readonly pids: number[] } | { readonly ok: false; readonly reason: string }> {
    try {
      return { ok: true, pids: await this.scanAssignmentProcessesAsync(assignmentId) }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return { ok: false, reason: `进程扫描失败，无法确认无残留子进程 (${detail})` }
    }
  }

  private async failProbeWithProcessCheck(
    handle: WorkerHandle,
    reason: string,
    conflict: boolean,
  ): Promise<QuiescenceState> {
    const scan = await this.scanProcessesChecked(handle.assignmentId)
    if (!scan.ok) {
      return { quiescent: false, unknown: true, conflict: true, reason: scan.reason }
    }
    if (scan.pids.length > 0) {
      return { quiescent: false, reason: '仍存在带 SA_ASSIGNMENT_ID 标签的残留受控子进程', remainingPids: scan.pids }
    }
    return { quiescent: false, unknown: true, ...(conflict ? { conflict: true } : {}), reason }
  }

  private async probeOfflineQuiescence(
    handle: WorkerHandle,
    turnId: string,
    fallbackReason: string,
    expectedSocket: WebSocket | null,
  ): Promise<QuiescenceState> {
    const scan = await this.scanProcessesChecked(handle.assignmentId)
    if (!scan.ok) {
      return { quiescent: false, unknown: true, conflict: true, reason: scan.reason }
    }
    if (scan.pids.length > 0) {
      return { quiescent: false, reason: '仍存在带 SA_ASSIGNMENT_ID 标签的残留受控子进程', remainingPids: scan.pids }
    }
    if (this.sessionsByAssignment.has(handle.assignmentId)) {
      return { quiescent: false, unknown: true, conflict: true, reason: '存在内存执行会话，禁止使用离线转录核对' }
    }
    const evidence = readCodexTurnCompletionEvidence(handle.hostSessionId, turnId, this.codexHome)
    if (this.ws !== expectedSocket || this.sessionsByAssignment.has(handle.assignmentId)) {
      return { quiescent: false, unknown: true, conflict: true, reason: 'Codex 静默探测期间连接或会话已变化' }
    }
    if (evidence.kind === 'completed') {
      return {
        quiescent: true,
        remainingPids: [],
        reason: `Codex 离线 rollout 已确认轮次完结 (${evidence.eventType})`,
      }
    }
    if (evidence.kind === 'incomplete' || evidence.kind === 'conflict') {
      return { quiescent: false, unknown: true, conflict: true, reason: evidence.reason }
    }
    return { quiescent: false, unknown: true, reason: `${fallbackReason}（${evidence.reason}）` }
  }

  async probeQuiescenceOnce(handle: WorkerHandle, options?: QuiescenceProbeOptions): Promise<QuiescenceState> {
    const allowOffline = options?.allowOfflineHistory === true
    const session = this.sessionsByAssignment.get(handle.assignmentId)
    if (session && (session.ctx.generation !== handle.generation || session.threadId !== handle.hostSessionId)) {
      return this.failProbeWithProcessCheck(handle, 'Codex 会话与当前执行记录不一致', true)
    }
    const allowRolledOverTurn = Boolean(
      !allowOffline
      && session
      && handle.hostTurnId
      && session.activeTurnId
      && session.rolledOverTurnIds.has(handle.hostTurnId),
    )
    if (
      session
      && handle.hostTurnId
      && !allowRolledOverTurn
      && (
        (session.activeTurnId !== null && session.activeTurnId !== handle.hostTurnId)
        || (session.turnActive && session.activeTurnId !== handle.hostTurnId)
      )
    ) {
      return this.failProbeWithProcessCheck(handle, 'Codex 内存活动轮次与句柄轮次归属冲突', true)
    }
    const turnId = allowRolledOverTurn ? session!.activeTurnId : (handle.hostTurnId ?? session?.activeTurnId ?? null)
    if (!turnId || !handle.hostSessionId) {
      return this.failProbeWithProcessCheck(handle, '缺少 Codex 会话或轮次标识', false)
    }
    const socket = this.ws
    const hasActiveMemSession = Boolean(session && (session.turnActive || session.threadStatus === 'active'))
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      if (allowOffline && !session) {
        return this.probeOfflineQuiescence(handle, turnId, 'Codex 连接不可用，无法确认静默', socket)
      }
      return this.failProbeWithProcessCheck(
        handle,
        hasActiveMemSession ? 'Codex 活跃内存会话连接已断开，无法确认静默' : 'Codex 连接不可用，无法确认静默',
        hasActiveMemSession,
      )
    }
    try {
      const rawRead = await this.sendRequest('thread/read', {
        threadId: handle.hostSessionId,
        includeTurns: true,
      })
      const thread = asRecord(asRecord(rawRead).thread)
      const status = asRecord(thread.status).type
      const turns = Array.isArray(thread.turns) ? thread.turns : []
      const latest = asRecord(turns.at(-1) ?? null)
      if (thread.id !== handle.hostSessionId) {
        return this.failProbeWithProcessCheck(handle, 'Codex 会话归属不符', true)
      }
      const anyInProgress = turns.some(t => asRecord(t).status === 'inProgress')
      const active = status === 'active' || anyInProgress
      if (active) {
        const remainingPids = await this.scanAssignmentProcessesAsync(handle.assignmentId).catch(() => [])
        if (
          session
          && this.ws === socket
          && socket.readyState === WebSocket.OPEN
          && this.sessionsByAssignment.get(handle.assignmentId) === session
          && session.activeTurnId === turnId
          && !session.settledTurnIds.has(turnId)
          && session.threadStatus !== 'notLoaded'
        ) {
          session.turnActive = true
          session.threadStatus = 'active'
        }
        return { quiescent: false, reason: 'Codex 执行轮仍处于运行态', remainingPids }
      }
      if (status === 'notLoaded') {
        if (session) {
          return this.failProbeWithProcessCheck(handle, '内存执行会话仍在但宿主报告线程未加载，状态冲突', true)
        }
        if (turns.length > 0 && latest.id !== turnId) {
          return this.failProbeWithProcessCheck(handle, 'Codex 末轮归属不符', true)
        }
        if (allowOffline) {
          return this.probeOfflineQuiescence(handle, turnId, 'Codex 线程未加载且缺少离线完结证据', socket)
        }
        return this.failProbeWithProcessCheck(handle, 'Codex 线程未加载，无法确认静默', false)
      }
      if (latest.id !== turnId) {
        return this.failProbeWithProcessCheck(handle, 'Codex 末轮归属不符', true)
      }
      if (status !== 'idle' || !['completed', 'interrupted', 'failed'].includes(String(latest.status))) {
        return this.failProbeWithProcessCheck(handle, 'Codex 宿主未确认执行轮已结束', true)
      }
      const scan = await this.scanProcessesChecked(handle.assignmentId)
      if (!scan.ok) {
        return { quiescent: false, unknown: true, conflict: true, reason: scan.reason }
      }
      if (scan.pids.length > 0) {
        return { quiescent: false, reason: '仍存在带 SA_ASSIGNMENT_ID 标签的残留受控子进程', remainingPids: scan.pids }
      }
      if (
        this.ws !== socket
        || socket.readyState !== WebSocket.OPEN
        || (session && (this.sessionsByAssignment.get(handle.assignmentId) !== session || session.activeTurnId !== turnId || session.threadStatus === 'notLoaded'))
      ) {
        return { quiescent: false, unknown: true, conflict: true, reason: 'Codex 静默探测期间连接或轮次已变化' }
      }
      if (session) {
        session.turnActive = false
        session.threadStatus = 'idle'
      }
      return { quiescent: true, remainingPids: [] }
    } catch {
      const currentSession = this.sessionsByAssignment.get(handle.assignmentId)
      const disconnectedDuringProbe = this.ws !== socket || socket.readyState !== WebSocket.OPEN
      const activeMemConflict = Boolean(
        (session && (session.turnActive || session.threadStatus === 'active'))
        || (currentSession && (currentSession.turnActive || currentSession.threadStatus === 'active'))
        || disconnectedDuringProbe,
      )
      return this.failProbeWithProcessCheck(
        handle,
        disconnectedDuringProbe ? 'Codex 核对期间连接中断，无法确认静默' : '无法核对 Codex 轮次或子进程状态',
        activeMemConflict,
      )
    }
  }

  async confirmQuiescence(handle: WorkerHandle, options?: QuiescenceProbeOptions): Promise<QuiescenceState> {
    let latest = await this.probeQuiescenceOnce(handle, options)
    if (latest.quiescent || latest.unknown || !this.verifyingCheck?.(handle.assignmentId) || this.quiescenceTimeoutMs <= 0) {
      return latest
    }
    const deadline = Date.now() + this.quiescenceTimeoutMs
    while (!latest.quiescent && !latest.unknown && Date.now() < deadline) {
      await sleep(Math.min(this.quiescencePollMs, Math.max(10, deadline - Date.now())))
      latest = await this.probeQuiescenceOnce(handle, options)
    }
    return latest
  }

  async close(): Promise<void> {
    this.closed = true
    this.rejectOutstanding('Codex App Server 已关闭')
    const ws = this.ws
    this.ws = null
    this.initializedInfo = null
    if (ws) {
      await new Promise<void>(resolve => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve()
          return
        }
        ws.once('close', () => resolve())
        try { ws.close() } catch { resolve() }
        setTimeout(() => {
          try { ws.terminate() } catch {}
          resolve()
        }, 500)
      })
    }

    const child = this.managedProcess
    this.managedProcess = null
    if (child && child.exitCode === null) {
      await new Promise<void>(resolve => {
        child.once('exit', () => resolve())
        try { child.kill('SIGTERM') } catch { resolve() }
        setTimeout(() => {
          try { child.kill('SIGKILL') } catch {}
          resolve()
        }, 1500)
      })
      if (existsSync(this.codexSocketPath)) {
        try { unlinkSync(this.codexSocketPath) } catch {}
      }
    }
  }

  verifyRuntimeModelEvidence(handle: WorkerHandle) {
    const requestedModel = handle.requestedModel?.trim() || null
    const requestedEffort = handle.requestedReasoningEffort ?? null
    if (!requestedModel && !requestedEffort) {
      return {
        ok: true,
        mismatch: false,
        unconfirmed: false,
        confirmedModel: handle.confirmedModel ?? null,
        confirmedReasoningEffort: handle.confirmedReasoningEffort ?? null,
        reasoningConfirmed: handle.reasoningConfirmed,
        reasoningMismatch: handle.reasoningMismatch,
        evidenceSource: handle.modelEvidenceSource ?? null,
        evidenceAt: handle.modelEvidenceAt ?? null,
        runtimeVerified: false,
      }
    }
    const rolloutEv = readCodexRolloutModelEvidence({
      threadId: handle.hostSessionId,
      codexHomeDir: this.codexHome,
      ...(handle.startedAt ? { minTimestamp: handle.startedAt } : {}),
    })
    if (rolloutEv && rolloutEv.turnContextCount > 0) {
      const actualModel = rolloutEv.latestModel ?? rolloutEv.models[0] ?? handle.confirmedModel ?? null
      const actualEffort = rolloutEv.latestEffort ?? rolloutEv.efforts[0] ?? handle.confirmedReasoningEffort ?? null
      const modelMismatch = Boolean(requestedModel && rolloutEv.models.some(m => m !== requestedModel))
      const modelConfirmed = Boolean(requestedModel && !modelMismatch && rolloutEv.models.length > 0 && rolloutEv.models.every(m => m === requestedModel))
      const effortMismatch = Boolean(requestedEffort && rolloutEv.efforts.some(e => e !== requestedEffort))
      const effortConfirmed = !requestedEffort || (!effortMismatch && rolloutEv.efforts.length > 0 && rolloutEv.efforts.every(e => e === requestedEffort))
      if (modelMismatch) {
        return {
          ok: false,
          mismatch: true,
          unconfirmed: false,
          confirmedModel: actualModel,
          confirmedReasoningEffort: actualEffort,
          reasoningConfirmed: effortConfirmed,
          reasoningMismatch: effortMismatch,
          evidenceSource: 'codex_rollout' as const,
          evidenceAt: rolloutEv.latestAt ?? new Date().toISOString(),
          runtimeVerified: false,
          reason: `Codex 实际推理模型 ${actualModel} 与要求模型 ${requestedModel} 不一致`,
        }
      }
      if (effortMismatch) {
        return {
          ok: false,
          mismatch: false,
          unconfirmed: false,
          confirmedModel: actualModel,
          confirmedReasoningEffort: actualEffort,
          reasoningConfirmed: false,
          reasoningMismatch: true,
          evidenceSource: 'codex_rollout' as const,
          evidenceAt: rolloutEv.latestAt ?? new Date().toISOString(),
          runtimeVerified: false,
          reason: `Codex 实际推理档位 ${actualEffort} 与要求档位 ${requestedEffort} 不一致`,
        }
      }
      if ((requestedModel && !modelConfirmed) || (requestedEffort && !effortConfirmed)) {
        return {
          ok: false,
          mismatch: false,
          unconfirmed: true,
          confirmedModel: actualModel,
          confirmedReasoningEffort: actualEffort,
          reasoningConfirmed: effortConfirmed,
          reasoningMismatch: false,
          evidenceSource: 'codex_rollout' as const,
          evidenceAt: rolloutEv.latestAt ?? new Date().toISOString(),
          runtimeVerified: false,
          reason: `model_unconfirmed: Codex rollout 缺少完整模型或推理档位证明（要求 ${requestedModel ?? 'default'}/${requestedEffort ?? 'default'}）`,
        }
      }
      return {
        ok: true,
        mismatch: false,
        unconfirmed: false,
        confirmedModel: actualModel,
        confirmedReasoningEffort: actualEffort,
        reasoningConfirmed: effortConfirmed,
        reasoningMismatch: false,
        evidenceSource: 'codex_rollout' as const,
        evidenceAt: rolloutEv.latestAt ?? new Date().toISOString(),
        runtimeVerified: true,
      }
    }
    if ((!requestedModel || handle.modelConfirmed === true) && (!requestedEffort || handle.reasoningConfirmed === true)) {
      return {
        ok: true,
        mismatch: false,
        unconfirmed: false,
        confirmedModel: handle.confirmedModel ?? null,
        confirmedReasoningEffort: handle.confirmedReasoningEffort ?? null,
        reasoningConfirmed: handle.reasoningConfirmed,
        reasoningMismatch: handle.reasoningMismatch,
        evidenceSource: handle.modelEvidenceSource ?? null,
        evidenceAt: handle.modelEvidenceAt ?? null,
        runtimeVerified: false,
      }
    }
    return {
      ok: false,
      mismatch: handle.modelMismatch === true,
      unconfirmed: true,
      confirmedModel: handle.confirmedModel ?? null,
      confirmedReasoningEffort: handle.confirmedReasoningEffort ?? null,
      reasoningConfirmed: handle.reasoningConfirmed,
      reasoningMismatch: handle.reasoningMismatch,
      evidenceSource: handle.modelEvidenceSource ?? null,
      evidenceAt: handle.modelEvidenceAt ?? null,
      runtimeVerified: false,
      reason: `model_unconfirmed: 缺少 Codex 实际模型或推理档位证明（要求 ${requestedModel ?? 'default'}/${requestedEffort ?? 'default'}）`,
    }
  }

  checkInputInHistory(
    handle: WorkerHandle,
    input: WorkerInput,
  ): 'found' | 'missing' | 'unknown' {
    return hasCodexInputInHistory(handle.hostSessionId, { input, handle }, this.codexHome)
  }

  collectMissedResult(
    handle: WorkerHandle,
    _context: {
      readonly ticketId: string
      readonly accessMode: AccessMode
      readonly gitDeliveryMode: GitDeliveryMode
      readonly workspaceDir: string
    },
  ): MissedResultCandidate | null {
    if (!handle.hostTurnId) {
      return null
    }
    const session = this.sessionsByAssignment.get(handle.assignmentId)
    const memMsgs = session?.turnMessages.get(handle.hostTurnId)
    const memDone = session?.turnCompletedStatus.get(handle.hostTurnId)
    const memAnswer = memMsgs?.length
      ? classifyCodexMessages(memMsgs, null, memDone?.status === 'completed')
      : null
    const answer = (memAnswer && memAnswer.complete ? memAnswer : null)
      ?? readCodexAnswer(handle.hostSessionId, handle.hostTurnId, this.codexHome)
      ?? memAnswer
    if (!answer) return null
    const requirementsVersion = handle.requirementsVersion ?? 1
    if (!answer.complete) {
      return {
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        requirementsVersion,
        threadId: handle.hostSessionId,
        turnId: handle.hostTurnId,
        summary: answer.text,
        accepted: false,
        evidence: [{
          source: answer.source,
          phase: answer.phase,
          incomplete: true,
          threadId: handle.hostSessionId,
          turnId: handle.hostTurnId,
          recovered: true,
        }],
      }
    }
    return {
      assignmentId: handle.assignmentId,
      generation: handle.generation,
      requirementsVersion,
      threadId: handle.hostSessionId,
      turnId: handle.hostTurnId,
      summary: answer.text,
      accepted: true,
      evidence: [{
        source: answer.source,
        phase: answer.phase,
        threadId: handle.hostSessionId,
        turnId: handle.hostTurnId,
        recovered: true,
      }],
    }
  }
}
