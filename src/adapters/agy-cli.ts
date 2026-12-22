/** @author Pjh */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, resolve as resolvePath, sep } from 'node:path'
import {
  aggregateTokenUsage,
  formatWorkerInputEnvelope,
  isNoWorkspace,
  parseTokenUsage,
  type AccessMode,
  type AttentionKind,
  type DeliveryAck,
  type ExecutorCapabilities,
  type GitDeliveryMode,
  type HostWorkerAdapter,
  type LaunchContext,
  type MissedResultCandidate,
  type ModelEvidenceSource,
  type QuiescenceState,
  type ReasoningEffort,
  type RoleModel,
  type TokenUsageSummary,
  type WorkerAsyncEvent,
  type WorkerHandle,
  type WorkerInput,
} from '../contracts.ts'
import { evaluateHostInputHistory } from '../input-evidence.ts'
import {
  agyModelsMatch,
  assertModelAndEffortConsistent,
  composeAgyObservedModel,
  extractEffortFromModelName,
  extractModelConfigFromOptions,
  extractModelConfigFromUpdate,
  parseEffortValue,
  readAgyServerLogModelEvidence,
  resolveAgyModelEntry,
  type AgyObservedModelConfig,
} from '../model-evidence.ts'
import { ensureIsolatedAgyGeminiDir, type SuperAgentPaths } from '../paths.ts'
import { readAgySessionTreeUsage, readAgyTranscriptModelEvidence } from './agy-transcript.ts'
import { findAssignmentProcessIdsAsync } from './codex-app-server.ts'

export const DEFAULT_AGY_CLI_ARGS = [
  'acp',
  '--stdio',
  '--gemini-dir',
  '.gemini',
  '--app-data-dir',
  'antigravity-cli',
] as const

export interface AgyCliAsyncError {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly isRateLimit429: boolean
  readonly message: string
  readonly kind?: WorkerAsyncEvent['kind']
}

export interface AgyCliAttentionBridgeRequest {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly kind: AttentionKind
  readonly prompt: string
  readonly options?: readonly string[]
}

export interface AgyCliAttentionBridgeDecision {
  readonly allow: boolean
  readonly reply?: string
}

export type AgyCliAttentionBridge = (
  request: AgyCliAttentionBridgeRequest,
) => Promise<AgyCliAttentionBridgeDecision>

export interface AgyCliAdapterOptions {
  readonly paths: SuperAgentPaths
  readonly agyBin?: string
  readonly baseArgs?: readonly string[]
  readonly homeEnvDir?: string
  readonly transcriptBrainDir?: string
  readonly handshakeTimeoutMs?: number
  readonly cancelGraceMs?: number
  readonly stopGraceMs?: number
  readonly idleKeepAliveMs?: number
  readonly isTicketVerifying?: (assignmentId: string) => boolean
  readonly attentionBridge?: AgyCliAttentionBridge
  readonly onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  readonly onAsyncError?: (info: AgyCliAsyncError) => void
  readonly onAsyncEvent?: (event: WorkerAsyncEvent) => void
  /** session/prompt 未设超时时使用。0 表示不限时。 */
  readonly promptTimeoutMs?: number
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer?: ReturnType<typeof setTimeout>
}

interface ManagedAgyCliSession {
  readonly child: ChildProcess
  readonly pgid: number | null
  readonly ctx: LaunchContext
  sessionId: string
  turnSeq: number
  promptInFlight: boolean
  exited: boolean
  readonly exitPromise: Promise<void>
  readonly pendingRequests: Map<number, PendingRpc>
  nextRpcId: number
  stderrTail: string
  chunkTail: string
  protocolUsageReported: boolean
  quotaWarning: string | null
  quotaReported: boolean
  requestedModel: string | null
  resolvedModelId: string | null
  confirmedModel: string | null
  hostModelName: string | null
  modelApplied: boolean
  modelConfirmed: boolean
  modelMismatch: boolean
  modelUnconfirmed: boolean
  modelEvidenceSource: ModelEvidenceSource | null
  modelEvidenceAt: string | null
  acpVersion: string | null
  modelEvidenceLogPath: string | null
  observedModelConfig: AgyObservedModelConfig | null
  archivedTurnUsage: TokenUsageSummary | null
  activeTurnUsage: TokenUsageSummary | null
  reasoningApplied: boolean
  expectedModelName: string | null
  modelsObj: Record<string, unknown>
  lastStopReason: string | null
  lastExitCode: number | null
  lastSignal: NodeJS.Signals | null
  lastPermissionDenial: string | null
  recoveryNudgesUsed: number
  closingIntentionally: boolean
  idleTimer?: ReturnType<typeof setTimeout>
}

const AGY_QUOTA_WARNING_PATTERN = /(?:⚠\s*.*(?:quota reached|rate[- ]?limit|resource_exhausted|too many requests|429)|(?:individual|third-party)\s+quota\s+reached\.)/i

export function parseRetryAfterFromText(text: string): number | null {
  if (!text) return null
  const resetsMatch = /resets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text)
  if (resetsMatch) {
    let totalMs = 0
    const partRe = /(\d+)\s*([dhms])/gi
    let m: RegExpExecArray | null
    while ((m = partRe.exec(resetsMatch[1]!)) !== null) {
      const value = Number(m[1])
      const unit = m[2]!.toLowerCase()
      if (unit === 'd') totalMs += value * 86_400_000
      else if (unit === 'h') totalMs += value * 3_600_000
      else if (unit === 'm') totalMs += value * 60_000
      else if (unit === 's') totalMs += value * 1_000
    }
    if (totalMs > 0) return totalMs
  }
  const secMatch = /(?:retry[- ]?after|try\s+again\s+in)\s+(\d+)\s*(?:s|sec|seconds?)?/i.exec(text)
  if (secMatch) {
    const sec = Number(secMatch[1])
    if (Number.isFinite(sec) && sec > 0) return sec * 1_000
  }
  const minMatch = /(?:retry[- ]?after|try\s+again\s+in)\s+(\d+)\s*(?:m|min|minutes?)/i.exec(text)
  if (minMatch) {
    const min = Number(minMatch[1])
    if (Number.isFinite(min) && min > 0) return min * 60_000
  }
  return null
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isColdBootModelCatalogError(msg: string): boolean {
  return /(?:Unknown model ID|plan model not specified|model catalog unavailable|loadCodeAssist|failed to get model config)/i.test(msg)
}

function stripInheritedHostEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIGRAVITY_')) {
      delete env[key]
    } else if (key.startsWith('CODEX_') && key !== 'CODEX_HOME' && key !== 'CODEX_API_KEY') {
      delete env[key]
    }
  }
  delete env.SA_WRAPPER_CLIENT_SESSION_ID
  delete env.SA_SURFACE
}

const NON_EXEC_WRITE_TOOL_PATTERN = /(?:^|[^a-z0-9_])(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|create_file)(?:[^a-z0-9_]|$)/i

function extractToolCallLocationPaths(toolCall: Record<string, unknown>): string[] {
  if (!Array.isArray(toolCall.locations)) return []
  return toolCall.locations
    .map(loc => asRecord(loc).path)
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(v => v.trim())
}

function extractMergedToolInput(params: Record<string, unknown>, toolCall: Record<string, unknown>): Record<string, unknown> {
  return {
    ...asRecord(params.args),
    ...asRecord(params.rawInput),
    ...asRecord(toolCall.args),
    ...asRecord(toolCall.rawInput),
  }
}

function collectObjectPathFields(obj: Record<string, unknown>, out: Set<string>): void {
  for (const key of ['Path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath', 'path', 'file', 'targetPath']) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      out.add(val.trim())
    }
  }
}

function extractAllWriteTargetPaths(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
  mergedInput: Record<string, unknown>,
): string[] {
  const out = new Set<string>()
  collectObjectPathFields(mergedInput, out)
  collectObjectPathFields(toolCall, out)
  collectObjectPathFields(params, out)
  for (const locPath of extractToolCallLocationPaths(toolCall)) {
    out.add(locPath)
  }
  for (const arr of [toolCall.content, params.content]) {
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      collectObjectPathFields(asRecord(item), out)
    }
  }
  for (const arr of [mergedInput.Edits, mergedInput.files, mergedInput.ReplacementChunks]) {
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      collectObjectPathFields(asRecord(item), out)
    }
  }
  return [...out]
}

function cloneWithoutWriteBodyFields(params: Record<string, unknown>): Record<string, unknown> {
  const bodyKeys = ['Content', 'CodeContent', 'content', 'ReplacementContent', 'TargetContent', 'old_string', 'new_string', 'Target', 'Replacement', 'oldText', 'newText']
  const stripChunkList = (items: readonly unknown[]): unknown[] => items.map(chunk => {
    if (typeof chunk !== 'object' || chunk === null || Array.isArray(chunk)) return chunk
    const copy: Record<string, unknown> = { ...asRecord(chunk) }
    for (const k of bodyKeys) {
      if (typeof copy[k] === 'string') {
        delete copy[k]
      } else if (k === 'content' && typeof copy[k] === 'object' && copy[k] !== null && !Array.isArray(copy[k])) {
        const nested: Record<string, unknown> = { ...asRecord(copy[k]) }
        for (const nk of ['text', 'oldText', 'newText', 'Content', 'content']) {
          if (typeof nested[nk] === 'string') delete nested[nk]
        }
        copy[k] = nested
      }
    }
    return copy
  })
  const stripBody = (obj: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...obj }
    for (const key of bodyKeys) {
      if (typeof out[key] === 'string') {
        delete out[key]
      } else if (key === 'content' && Array.isArray(out[key])) {
        out[key] = stripChunkList(out[key])
      }
    }
    if (Array.isArray(out.ReplacementChunks)) {
      out.ReplacementChunks = stripChunkList(out.ReplacementChunks)
    }
    if (Array.isArray(out.Edits)) {
      out.Edits = stripChunkList(out.Edits)
    }
    if (Array.isArray(out.files)) {
      out.files = stripChunkList(out.files)
    }
    return out
  }
  const cloned: Record<string, unknown> = stripBody(params)
  if (typeof params.toolCall === 'object' && params.toolCall !== null && !Array.isArray(params.toolCall)) {
    const tc = asRecord(params.toolCall)
    const tcClone = stripBody(tc)
    if (typeof tc.rawInput === 'object' && tc.rawInput !== null && !Array.isArray(tc.rawInput)) {
      tcClone.rawInput = stripBody(asRecord(tc.rawInput))
    }
    if (typeof tc.args === 'object' && tc.args !== null && !Array.isArray(tc.args)) {
      tcClone.args = stripBody(asRecord(tc.args))
    }
    cloned.toolCall = tcClone
  }
  if (typeof params.rawInput === 'object' && params.rawInput !== null && !Array.isArray(params.rawInput)) {
    cloned.rawInput = stripBody(asRecord(params.rawInput))
  }
  if (typeof params.args === 'object' && params.args !== null && !Array.isArray(params.args)) {
    cloned.args = stripBody(asRecord(params.args))
  }
  return cloned
}

function isRateLimitSignal(code: unknown, message: string): boolean {
  if (code === 429) return true
  const upper = message.toUpperCase()
  return upper.includes('429') || upper.includes('RATE_LIMIT') || upper.includes('RESOURCE_EXHAUSTED')
}

function withStatus429(message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number }
  err.status = 429
  return err
}

function validateRelativeDirFlags(args: readonly string[]): void {
  const flags = ['--gemini-dir', '--app-data-dir']
  for (let i = 0; i < args.length; i++) {
    const current = args[i]!
    for (const flag of flags) {
      let value: string | undefined
      if (current === flag) {
        value = args[i + 1]
      } else if (current.startsWith(`${flag}=`)) {
        value = current.slice(flag.length + 1)
      }
      if (value !== undefined) {
        const trimmed = value.trim()
        if (!trimmed || isAbsolute(trimmed) || trimmed.startsWith('~')) {
          throw new Error(`agy acp 参数 ${flag} 必须为非绝对相对目录名: ${value}`)
        }
      }
    }
  }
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

function listPgidPids(pgid: number): number[] {
  try {
    const output = execFileSync('pgrep', ['-g', String(pgid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const pids = output
      .split(/\s+/)
      .map(token => Number(token.trim()))
      .filter(pid => Number.isSafeInteger(pid) && pid > 0)
    return pids.length > 0 ? pids : [pgid]
  } catch {
    return [pgid]
  }
}

const UNSAFE_SESSION_ID_PATTERN = /[\s"'`$&|;<>\\\u0000-\u001f\u007f]/

export function buildAgyCliResumeCommand(hostSessionId: string): string {
  if (typeof hostSessionId !== 'string' || !hostSessionId || UNSAFE_SESSION_ID_PATTERN.test(hostSessionId)) {
    throw new Error('无效的 hostSessionId：必须非空且不得包含空白、控制字符或 Shell 元字符')
  }
  return `agy --conversation ${hostSessionId}`
}

function expandPathVariants(targetPath: string): string[] {
  const variants = new Set<string>([targetPath])
  try {
    variants.add(realpathSync(targetPath))
  } catch {
    try {
      variants.add(join(realpathSync(dirname(targetPath)), basename(targetPath)))
    } catch {}
  }
  return [...variants]
}

export function buildAgyCliWorkerPrompt(ctx: LaunchContext): string {
  const noWs = isNoWorkspace(ctx.workspaceDir)
  const workspaceSection = noWs
    ? '无目录只读会话（sa:no-workspace，accessMode=live_read），严禁创建、修改或删除任何本地文件，严禁执行写命令。'
    : [
        `workspaceDir: ${ctx.workspaceDir}`,
        `repoCommonDir: ${ctx.repoCommonDir}`,
        `accessMode: ${ctx.accessMode}`,
      ].join('\n')

  const modeRules = ctx.accessMode === 'live_read'
    ? [
        noWs
          ? '- 当前为无目录只读模式（sa:no-workspace，accessMode=live_read），禁止调用 run_command 或任何 Shell 命令，完成后调用 sa_worker_report 提交结果。'
          : '- 当前为只读模式（accessMode=live_read），可使用 read_file 或通过 run_command 执行工作区内只读检查命令（ls、pwd、find、cat、head、tail、wc、grep、rg、git status/diff/log/show/rev-parse）；run_command 禁止使用管道 |、重定向 >/<、分号 ;、命令替换 $() 或通配符 *（多步仅用 && 串联，查文件优先用内置工具或 rg --files / find <目录> -type f）；严禁任何写入、删除、改权限或网络命令，完成后调用 sa_worker_report 提交完整结果。',
      ]
    : [
        '- 当前为写模式（accessMode=write），已按工作区范围自动授权 write_file/edit_file、工作区内只读目录检查、node --test / npm test / npm run typecheck、工作区内 node <相对脚本.js> / ./<相对脚本.js> 冒烟执行与本地 git status/diff/log/add/commit -m；run_command 禁止使用管道 |、重定向 >/<、分号 ;、命令替换 $() 或通配符 *（多步仅用 && 串联，查文件优先用内置工具或 rg --files / find <目录> -type f）；建议编写单元测试并通过 node --test 验证模块与 CLI 输出行为，结束后调用 sa_worker_report。',
      ]

  return [
    '[Super Agent Worker Assignment]',
    `ticketId: ${ctx.ticketId}`,
    `assignmentId: ${ctx.assignmentId}`,
    `generation: ${ctx.generation}`,
    `requirementsVersion: ${ctx.requirementsVersion ?? 1}`,
    `role: ${ctx.role}`,
    '',
    '[执行纪律]',
    '- 结束前调用 sa_worker_report，提供 summary、accepted 布尔值、evidence 与实际已处理的 requirementsVersion。追加输入只在处理完毕后上报对应版本。交付由 Coordinator 负责。',
    ctx.allowSubagents === true
      ? '- 本工单已按用户要求显式授权子代理（allowSubagents=true）：可按需调用 invoke_subagent / define_subagent / manage_subagents 协作，但必须等待所有子代理结束并清理后再调用 sa_worker_report；严禁越权触碰敏感路径。'
      : '- 禁止调用 invoke_subagent、define_subagent、run_workflow 或 swarm 委派子代理（会导致当前执行轮在子代理返回前提前结束）；所有目录检查、文件读写、测试与 sa_worker_report 必须在当前会话内直接完成。',
    ...modeRules,
    '- 你是受 Coordinator 调度的后台 Worker，严禁调用 /mcp 的 Router 控制工具（如 sa_submit、sa_follow、sa_control）以防递归拆单。',
    `- 请通过已挂载的 super-agent-worker MCP 工具（sa_worker_progress、sa_worker_attention、sa_worker_report）向 ${ctx.workerMcpUrl} 上报进展与完工结论。`,
    '',
    '[工作区边界]',
    workspaceSection,
    '',
    '[工单指令]',
    ctx.instructions,
  ].join('\n')
}

interface PermissionOption {
  readonly optionId: string
  readonly kind: string
}

function parsePermissionOptions(rawOptions: unknown): PermissionOption[] {
  if (!Array.isArray(rawOptions)) return []
  const result: PermissionOption[] = []
  for (const item of rawOptions) {
    const obj = asRecord(item)
    const optionId = typeof obj.optionId === 'string' && obj.optionId.trim() ? obj.optionId.trim() : ''
    if (!optionId) continue
    const kind = typeof obj.kind === 'string' ? obj.kind.toLowerCase() : ''
    result.push({ optionId, kind })
  }
  return result
}

function selectPermissionOutcome(
  options: readonly PermissionOption[],
  allow: boolean,
): Record<string, unknown> {
  if (allow) {
    const chosen = options.find(opt => opt.kind === 'allow_once')
      ?? options.find(opt => opt.kind.includes('allow'))
    if (chosen) {
      return { outcome: { outcome: 'selected', optionId: chosen.optionId } }
    }
    return { outcome: { outcome: 'cancelled' } }
  }
  const rejected = options.find(opt => opt.kind.includes('reject') || opt.kind.includes('deny'))
  if (rejected) {
    return { outcome: { outcome: 'selected', optionId: rejected.optionId } }
  }
  return { outcome: { outcome: 'cancelled' } }
}

const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch'])
const WRITE_OR_EXEC_PATTERN = /(write|edit|delete|remove|create|patch|apply|exec|shell|bash|command|terminal|run_|mkdir|touch|chmod|chown|mv|rm)/i
const WORKER_TOOL_PATTERN = /(super-agent-worker|sa_worker_progress|sa_worker_attention|sa_worker_report)/i
const SUBAGENT_DELEGATION_TOOL_PATTERN = /(?:^|[^a-z0-9_])(invoke_subagent|define_subagent|manage_subagents|run_workflow|swarm)(?:[^a-z0-9_]|$)/i
const READ_ONLY_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'branch'])
const FORBIDDEN_FIND_FLAGS = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete',
  '-fprint', '-fprint0', '-fprintf', '-fls', '-files0-from',
])
const ALLOWED_FIND_SIMPLE_FLAGS = new Set([
  '-not', '!', '-a', '-and', '-o', '-or', '-print', '-print0', '-prune', '-empty',
])
const ALLOWED_SEARCH_LONG_FLAGS = new Set([
  '--line-number', '--ignore-case', '--fixed-strings', '--files-with-matches',
  '--count', '--only-matching', '--hidden', '--no-ignore', '--files',
])

function firstNonEmptyString(...candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }
  return ''
}

function splitAndTokens(commandLine: string): string[][] | null {
  if (/[\n\r\0`$|;<>]/.test(commandLine)) return null
  const segments: string[][] = []
  let current: string[] = []
  let token = ''
  let inToken = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && i + 1 < commandLine.length) {
        token += commandLine[++i]!
      } else {
        token += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }
    if (ch === '\\') return null
    if (ch === '&') {
      if (commandLine[i + 1] !== '&') return null
      if (inToken) {
        current.push(token)
        token = ''
        inToken = false
      }
      if (current.length === 0) return null
      segments.push(current)
      current = []
      i++
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        current.push(token)
        token = ''
        inToken = false
      }
      continue
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') return null
    token += ch
    inToken = true
  }
  if (quote) return null
  if (inToken) current.push(token)
  if (current.length === 0) return null
  segments.push(current)
  return segments
}

const ALLOWED_NODE_TEST_EXT = /\.(?:js|mjs|cjs|ts|mts)$/i
const ALLOWED_GIT_DELIVERY_MODES = new Set<GitDeliveryMode>(['local_only', 'push_pr', 'auto_merge_authorized'])
const SAFE_GIT_REV_PATTERN = /^[A-Za-z0-9._^~/-]+$/
const SAFE_TEST_NAME_PATTERN = /^[A-Za-z0-9_.,:+\-*()[\]\s\u4e00-\u9fa5]+$/

function isTokenSafeInsideWorkspace(rawArg: string, workspaceDir: string): boolean {
  if (!rawArg || rawArg.includes('..') || rawArg.startsWith('~') || rawArg.includes('\0')) return false
  if (rawArg === '.' || rawArg === './') return true
  const resolvedWs = resolvePath(workspaceDir)
  let realWs = resolvedWs
  try { realWs = realpathSync(resolvedWs) } catch {}
  const target = isAbsolute(rawArg) ? resolvePath(rawArg) : resolvePath(resolvedWs, rawArg)
  let realTarget = target
  const missing: string[] = []
  let cursor = target
  while (true) {
    try {
      const resolvedCursor = realpathSync(cursor)
      realTarget = missing.length > 0 ? join(resolvedCursor, ...missing.reverse()) : resolvedCursor
      break
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) break
      missing.push(basename(cursor))
      cursor = parent
    }
  }
  return realTarget === realWs || realTarget.startsWith(realWs + sep)
}

function isRelativeSafeWorkspacePath(rawArg: string, workspaceDir: string): boolean {
  if (!rawArg || rawArg.startsWith('/') || rawArg.startsWith('~') || rawArg.includes('..') || rawArg.includes('\0')) {
    return false
  }
  return isTokenSafeInsideWorkspace(rawArg, workspaceDir)
}

function isSafeGitRev(rawRev: string): boolean {
  if (!rawRev || rawRev.startsWith('-') || rawRev.startsWith('/') || rawRev.includes('..')) return false
  return SAFE_GIT_REV_PATTERN.test(rawRev)
}

function isAllowedTestNamePattern(pattern: string): boolean {
  if (!pattern || /(?:data:|file:)/i.test(pattern)) return false
  return SAFE_TEST_NAME_PATTERN.test(pattern)
}

function isAllowedNodeTestArg(rawArg: string, workspaceDir: string): boolean {
  if (!isTokenSafeInsideWorkspace(rawArg, workspaceDir) || isDotGitRelativePath(rawArg, workspaceDir)) return false
  if (ALLOWED_NODE_TEST_EXT.test(rawArg)) return true
  const resolvedTarget = isAbsolute(rawArg) ? resolvePath(rawArg) : resolvePath(workspaceDir, rawArg)
  try {
    return statSync(resolvedTarget).isDirectory()
  } catch {
    return false
  }
}

function isSafeLocalScriptArg(rawArg: string, workspaceDir: string): boolean {
  if (!rawArg || rawArg.includes('\0') || /[*?[{]/.test(rawArg) || rawArg.includes('..') || rawArg.startsWith('~') || rawArg.startsWith('/')) {
    return false
  }
  if (/^--[A-Za-z0-9][A-Za-z0-9_-]*(?:=[A-Za-z0-9._,:-]+)?$/.test(rawArg) || /^-[A-Za-z0-9]+$/.test(rawArg)) {
    return true
  }
  return !isDotGitRelativePath(rawArg, workspaceDir) && isRelativeSafeWorkspacePath(rawArg, workspaceDir)
}

function normalizeForPlatformPathCompare(p: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p
}

function isInsideDotGitDir(realTarget: string, realWs: string): boolean {
  const gitDir = normalizeForPlatformPathCompare(join(realWs, '.git'))
  const target = normalizeForPlatformPathCompare(realTarget)
  return target === gitDir || target.startsWith(gitDir + sep)
}

function resolveRealPathWithAncestors(rawPath: string, workspaceDir: string): string {
  const resolvedWs = resolvePath(workspaceDir)
  const target = isAbsolute(rawPath) ? resolvePath(rawPath) : resolvePath(resolvedWs, rawPath)
  let realTarget = target
  const missing: string[] = []
  let cursor = target
  while (true) {
    try {
      const resolvedCursor = realpathSync(cursor)
      realTarget = missing.length > 0 ? join(resolvedCursor, ...missing.reverse()) : resolvedCursor
      break
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) break
      missing.push(basename(cursor))
      cursor = parent
    }
  }
  return realTarget
}

function isDotGitRelativePath(rawArg: string, workspaceDir?: string): boolean {
  const normalized = posix.normalize(rawArg.replace(/\\/g, '/'))
  if (normalized.split('/').some(seg => seg.toLowerCase() === '.git')) return true
  if (workspaceDir && !isNoWorkspace(workspaceDir)) {
    const resolvedWs = resolvePath(workspaceDir)
    let realWs = resolvedWs
    try { realWs = realpathSync(resolvedWs) } catch {}
    const realTarget = resolveRealPathWithAncestors(rawArg, workspaceDir)
    if (isInsideDotGitDir(realTarget, realWs)) return true
  }
  return false
}

function isAllowedGitSegment(args: readonly string[], workspaceDir: string): boolean {
  const sub = args[0] ?? ''
  const rest = args.slice(1)
  if (sub === 'status') {
    let sawDoubleDash = false
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (
          /^-[sb]+$/.test(arg)
          || arg === '--short'
          || arg === '--branch'
          || arg === '--porcelain'
          || arg === '--untracked-files=all'
          || arg === '--untracked-files=normal'
          || arg === '--untracked-files=no'
        ) {
          continue
        }
        return false
      }
      if (!isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
    }
    return true
  }
  if (sub === 'diff') {
    let sawDoubleDash = false
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (
          arg === '--stat'
          || arg === '--name-only'
          || arg === '--name-status'
          || arg === '--cached'
          || arg === '--staged'
          || arg === '--numstat'
          || arg === '--check'
          || /^-U\d+$/.test(arg)
        ) {
          continue
        }
        return false
      }
      if (!sawDoubleDash && !arg.includes('/') && !arg.includes(':') && isSafeGitRev(arg)) {
        continue
      }
      if (!isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
    }
    return true
  }
  if (sub === 'branch') {
    for (const arg of rest) {
      if (
        arg === '--show-current'
        || arg === '-a'
        || arg === '--all'
        || arg === '-l'
        || arg === '--list'
        || arg === '-v'
        || arg === '-vv'
      ) {
        continue
      }
      return false
    }
    return true
  }
  if (sub === 'log') {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (
        arg === '--oneline'
        || arg === '--stat'
        || arg === '--name-only'
        || arg === '--name-status'
        || arg === '--decorate'
        || arg === '--no-merges'
        || /^-[1-9]\d*$/.test(arg)
      ) {
        continue
      }
      if (arg === '-n') {
        const next = rest[i + 1] ?? ''
        if (!/^[1-9]\d*$/.test(next)) return false
        i++
        continue
      }
      return false
    }
    return true
  }
  if (sub === 'show') {
    let targetCount = 0
    for (const arg of rest) {
      if (arg === '--stat' || arg === '--name-only' || arg === '--name-status') continue
      if (arg.startsWith('-')) return false
      targetCount += 1
      if (targetCount > 1) return false
      const colonIdx = arg.indexOf(':')
      if (colonIdx >= 0) {
        const revPart = arg.slice(0, colonIdx)
        const pathPart = arg.slice(colonIdx + 1)
        if (!isSafeGitRev(revPart) || !isRelativeSafeWorkspacePath(pathPart, workspaceDir)) return false
      } else if (!isSafeGitRev(arg)) {
        return false
      }
    }
    return true
  }
  if (sub === 'rev-parse') {
    if (rest.length === 0) return false
    for (const arg of rest) {
      if (
        arg === '--short'
        || arg === '--verify'
        || arg === '--abbrev-ref'
        || arg === '--show-toplevel'
        || arg === 'HEAD'
      ) {
        continue
      }
      return false
    }
    return true
  }
  if (sub === 'add') {
    if (rest.length === 0) return false
    let sawDoubleDash = false
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (arg === '-u' || arg === '-A' || arg === '--all') continue
        return false
      }
      if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
    }
    return true
  }
  if (sub === 'commit') {
    if (rest.length === 0) return false
    let msgCount = 0
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (arg === '-a') continue
      if (arg === '-m' || arg === '-am') {
        const next = rest[i + 1] ?? ''
        if (!next.length) return false
        msgCount += 1
        i++
        continue
      }
      return false
    }
    return msgCount >= 1
  }
  return false
}

function isSafeReadOnlyPathArg(rawArg: string, workspaceDir: string): boolean {
  if (
    !rawArg
    || rawArg.includes('\0')
    || rawArg.includes('..')
    || rawArg.startsWith('~')
    || rawArg.startsWith('-')
    || /[*?[{]/.test(rawArg)
  ) {
    return false
  }
  return isTokenSafeInsideWorkspace(rawArg, workspaceDir)
}

function isAllowedReadOnlySegment(tokens: readonly string[], workspaceDir: string): boolean {
  const cmd = tokens[0] ?? ''
  const rest = tokens.slice(1)
  if ((cmd === 'node' || cmd === 'npm') && rest.length === 1 && (rest[0] === '-v' || rest[0] === '--version')) {
    return true
  }
  if (cmd === 'python3' && rest.length === 1 && (rest[0] === '-V' || rest[0] === '--version')) {
    return true
  }
  if (cmd === 'pwd') {
    return rest.length === 0 || (rest.length === 1 && (rest[0] === '-L' || rest[0] === '-P'))
  }
  if (cmd === 'ls') {
    let sawDoubleDash = false
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (/^-[1alhFRrtSdCGp@]+$/.test(arg) || arg === '--color=never' || arg === '--color=auto') {
          continue
        }
        return false
      }
      if (!isSafeReadOnlyPathArg(arg, workspaceDir)) return false
    }
    return true
  }
  if (cmd === 'find') {
    let idx = 0
    while (idx < rest.length) {
      const arg = rest[idx]!
      if (arg.startsWith('-') || arg === '!') break
      if (/[*?[]/.test(arg) || !isTokenSafeInsideWorkspace(arg, workspaceDir)) return false
      idx++
    }
    while (idx < rest.length) {
      const arg = rest[idx]!
      const lower = arg.toLowerCase()
      if (FORBIDDEN_FIND_FLAGS.has(lower)) return false
      if (lower === '-maxdepth' || lower === '-mindepth') {
        const next = rest[idx + 1] ?? ''
        if (!/^\d+$/.test(next)) return false
        idx += 2
        continue
      }
      if (lower === '-type') {
        const next = rest[idx + 1] ?? ''
        if (!/^[fdl]$/.test(next)) return false
        idx += 2
        continue
      }
      if (lower === '-name' || lower === '-iname' || lower === '-path' || lower === '-ipath') {
        const next = rest[idx + 1] ?? ''
        if (!next || next.includes('\0')) return false
        idx += 2
        continue
      }
      if (ALLOWED_FIND_SIMPLE_FLAGS.has(lower)) {
        idx++
        continue
      }
      return false
    }
    return true
  }
  if (cmd === 'cat' || cmd === 'head' || cmd === 'tail' || cmd === 'wc') {
    let sawDoubleDash = false
    let pathCount = 0
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (cmd === 'cat') {
          if (/^-[nbsetv]+$/.test(arg)) continue
          return false
        }
        if (cmd === 'wc') {
          if (/^-[lwcLm]+$/.test(arg)) continue
          return false
        }
        if (arg === '-n' || arg === '-c') {
          const next = rest[i + 1] ?? ''
          if (!/^\d+$/.test(next)) return false
          i++
          continue
        }
        if (/^-[1-9]\d*$/.test(arg) || arg === '-q' || arg === '-v') continue
        return false
      }
      if (!isSafeReadOnlyPathArg(arg, workspaceDir)) return false
      pathCount++
    }
    return pathCount >= 1
  }
  if (cmd === 'grep' || cmd === 'rg') {
    let sawDoubleDash = false
    let hasExplicitPattern = false
    let hasFilesFlag = false
    const positionals: string[] = []
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (
          arg === '-f'
          || arg === '--file'
          || arg.startsWith('--file=')
          || arg === '--pre'
          || arg.startsWith('--pre=')
          || arg === '--pre-glob'
          || arg.startsWith('--pre-glob=')
        ) {
          return false
        }
        if (arg === '-e') {
          const next = rest[i + 1] ?? ''
          if (!next || next.includes('\0')) return false
          hasExplicitPattern = true
          i++
          continue
        }
        if (arg === '-g' || arg === '--glob') {
          const next = rest[i + 1] ?? ''
          if (!next || next.includes('\0') || next.includes('..') || next.startsWith('/') || next.startsWith('~')) return false
          i++
          continue
        }
        if (arg.startsWith('--glob=')) {
          const value = arg.slice('--glob='.length)
          if (!value || value.includes('\0') || value.includes('..') || value.startsWith('/') || value.startsWith('~')) return false
          continue
        }
        if (arg === '-A' || arg === '-B' || arg === '-C' || arg === '-m') {
          const next = rest[i + 1] ?? ''
          if (!/^\d+$/.test(next)) return false
          i++
          continue
        }
        if (arg.startsWith('--max-count=')) {
          if (!/^\d+$/.test(arg.slice('--max-count='.length))) return false
          continue
        }
        if (arg === '-t') {
          const next = rest[i + 1] ?? ''
          if (!/^[a-z0-9]+$/i.test(next)) return false
          i++
          continue
        }
        if (arg.startsWith('--type=')) {
          if (!/^[a-z0-9]+$/i.test(arg.slice('--type='.length))) return false
          continue
        }
        if (arg === '--files') {
          hasFilesFlag = true
          continue
        }
        if (/^-[inIrHnEFPvcoqlwU]+$/.test(arg) || ALLOWED_SEARCH_LONG_FLAGS.has(arg)) {
          continue
        }
        return false
      }
      positionals.push(arg)
    }
    const pathArgs = hasExplicitPattern || (cmd === 'rg' && hasFilesFlag) ? positionals : positionals.slice(1)
    if (!hasExplicitPattern && !(cmd === 'rg' && hasFilesFlag) && positionals.length < 1) return false
    if (!(cmd === 'rg' && hasFilesFlag) && pathArgs.length < 1) return false
    return pathArgs.every(p => isSafeReadOnlyPathArg(p, workspaceDir))
  }
  if (cmd === 'git') {
    const sub = rest[0] ?? ''
    if (!READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false
    return isAllowedGitSegment(rest, workspaceDir)
  }
  return false
}

export function isScopedReadOnlyWorkspaceCommandAllowed(
  commandLine: string,
  workspaceDir: string,
): boolean {
  if (!workspaceDir || isNoWorkspace(workspaceDir)) return false
  if (/[\n\r\0]/.test(commandLine)) return false
  const trimmed = commandLine.trim()
  if (!trimmed) return false
  const segments = splitAndTokens(trimmed)
  if (!segments || segments.length === 0) return false
  return segments.every(tokens => isAllowedReadOnlySegment(tokens, workspaceDir))
}

export function isScopedLocalWorktreeCommandAllowed(
  commandLine: string,
  workspaceDir: string,
  accessMode: AccessMode,
  gitDeliveryMode?: GitDeliveryMode,
): boolean {
  if (accessMode !== 'write' || !workspaceDir || isNoWorkspace(workspaceDir)) return false
  if (gitDeliveryMode !== undefined && !ALLOWED_GIT_DELIVERY_MODES.has(gitDeliveryMode)) return false
  if (/[\n\r\0]/.test(commandLine)) return false
  const trimmed = commandLine.trim()
  if (!trimmed) return false
  const segments = splitAndTokens(trimmed)
  if (!segments || segments.length === 0) return false
  for (const tokens of segments) {
    if (isAllowedReadOnlySegment(tokens, workspaceDir)) continue
    const cmd = tokens[0] ?? ''
    const rest = tokens.slice(1)
    if (cmd === 'npm') {
      const isExactTest = rest.length === 1 && rest[0] === 'test'
      const isExactRun = rest.length === 2 && rest[0] === 'run' && (rest[1] === 'test' || rest[1] === 'typecheck')
      if (!isExactTest && !isExactRun) return false
      continue
    }
    if (cmd === 'node') {
      if (rest.length < 1) return false
      if (rest[0] === '--test') {
        for (let i = 1; i < rest.length; i++) {
          const arg = rest[i]!
          if (arg === '--test-only') continue
          if (arg.startsWith('--test-concurrency=')) {
            if (!/^[1-9]\d*$/.test(arg.slice('--test-concurrency='.length))) return false
            continue
          }
          if (arg.startsWith('--test-name-pattern=')) {
            if (!isAllowedTestNamePattern(arg.slice('--test-name-pattern='.length))) return false
            continue
          }
          if (arg === '--test-name-pattern') {
            const pattern = rest[i + 1] ?? ''
            if (!isAllowedTestNamePattern(pattern)) return false
            i++
            continue
          }
          if (arg.startsWith('-')) return false
          if (!isAllowedNodeTestArg(arg, workspaceDir)) return false
        }
        continue
      }
      const script = rest[0]!
      if (
        script.startsWith('-')
        || !/\.(?:js|mjs|cjs)$/i.test(script)
        || /[*?[{]/.test(script)
        || isDotGitRelativePath(script, workspaceDir)
        || !isRelativeSafeWorkspacePath(script, workspaceDir)
        || !rest.slice(1).every(a => isSafeLocalScriptArg(a, workspaceDir))
      ) {
        return false
      }
      continue
    }
    if (cmd === 'python3') {
      if (rest.length >= 2 && rest[0] === '-m' && rest[1] === 'unittest') {
        for (let i = 2; i < rest.length; i++) {
          const arg = rest[i]!
          if (arg === '-v' || arg === 'discover') continue
          if (arg === '-s') {
            const dirArg = rest[i + 1] ?? ''
            if (isDotGitRelativePath(dirArg, workspaceDir) || !isRelativeSafeWorkspacePath(dirArg, workspaceDir)) return false
            i++
            continue
          }
          if (arg === '-p') {
            const pat = rest[i + 1] ?? ''
            if (!pat || pat.includes('/') || pat.includes('\\') || pat.includes('..') || !pat.endsWith('.py')) return false
            i++
            continue
          }
          if (arg.startsWith('-')) return false
          if (!/\.py$/i.test(arg) || isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
        }
        continue
      }
      const pyScript = rest[0] ?? ''
      if (
        rest.length < 1
        || pyScript.startsWith('-')
        || !/\.py$/i.test(pyScript)
        || /[*?[{]/.test(pyScript)
        || isDotGitRelativePath(pyScript, workspaceDir)
        || !isRelativeSafeWorkspacePath(pyScript, workspaceDir)
        || !rest.slice(1).every(a => isSafeLocalScriptArg(a, workspaceDir))
      ) {
        return false
      }
      continue
    }
    if (
      cmd.startsWith('./')
      && /\.(?:js|mjs|cjs|py)$/i.test(cmd)
      && !/[*?[{]/.test(cmd)
      && !isDotGitRelativePath(cmd, workspaceDir)
      && isRelativeSafeWorkspacePath(cmd, workspaceDir)
      && rest.every(a => isSafeLocalScriptArg(a, workspaceDir))
    ) {
      continue
    }
    if (cmd === 'mkdir') {
      let pathCount = 0
      for (const arg of rest) {
        if (arg === '-p' || arg === '-v' || arg === '-pv' || arg === '-vp') continue
        if (arg.startsWith('-')) return false
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
        pathCount += 1
      }
      if (pathCount < 1) return false
      continue
    }
    if (cmd === 'chmod') {
      if (rest.length < 2) return false
      const mode = rest[0]!
      if (!new Set(['+x', 'u+x', 'a+x', '755', '0755']).has(mode)) return false
      for (let i = 1; i < rest.length; i++) {
        const arg = rest[i]!
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
      }
      continue
    }
    if (cmd === 'rmdir') {
      let pathCount = 0
      for (const arg of rest) {
        if (arg === '-p' || arg === '-pv') continue
        if (arg.startsWith('-')) return false
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
        pathCount += 1
      }
      if (pathCount < 1) return false
      continue
    }
    if (cmd === 'mv') {
      const paths: string[] = []
      let sawDoubleDash = false
      for (const arg of rest) {
        if (!sawDoubleDash && arg === '--') {
          sawDoubleDash = true
          continue
        }
        if (!sawDoubleDash && arg.startsWith('-')) return false
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
        paths.push(arg)
      }
      if (paths.length !== 2) return false
      continue
    }
    if (cmd === 'git') {
      if (!isAllowedGitSegment(rest, workspaceDir)) return false
      continue
    }
    return false
  }
  return true
}

export function isReadOnlyPermissionAllowed(params: Record<string, unknown>): boolean {
  const toolCall = asRecord(params.toolCall)
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase().trim() : ''
  const title = typeof toolCall.title === 'string' ? toolCall.title : ''
  const name = firstNonEmptyString(toolCall.name, params.toolName)
  const combinedLabel = `${name} ${title}`.trim()

  if (SUBAGENT_DELEGATION_TOOL_PATTERN.test(combinedLabel)) {
    return false
  }
  if (WORKER_TOOL_PATTERN.test(combinedLabel)) {
    return true
  }
  if (READ_ONLY_KINDS.has(kind) && !WRITE_OR_EXEC_PATTERN.test(combinedLabel)) {
    return true
  }
  return false
}

export class AgyCliAdapter implements HostWorkerAdapter {
  readonly adapter = 'agy-cli' as const
  readonly capabilities: ExecutorCapabilities = {
    canSteerInFlight: false,
    canDeliverWhenIdle: true,
    canStopHard: true,
    canResume: true,
    canCollectMissedResult: true,
    supportsAttentionBridge: true,
    isolation: 'process_group',
    canEnforceReadOnly: true,
  }
  private readonly sessions = new Map<string, ManagedAgyCliSession>()
  private readonly agyBin: string
  private readonly baseArgs: readonly string[]
  private readonly usesDefaultBaseArgs: boolean
  private readonly explicitTranscriptBrainDir: boolean
  private readonly handshakeTimeoutMs: number
  private readonly cancelGraceMs: number
  private readonly stopGraceMs: number
  private readonly idleKeepAliveMs: number
  private readonly effectiveHome: string
  private readonly transcriptBrainDir: string
  private verifyingCheck?: (assignmentId: string) => boolean
  private attentionBridge?: AgyCliAttentionBridge
  private onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  private onAsyncError?: (info: AgyCliAsyncError) => void
  private onAsyncEvent?: (event: WorkerAsyncEvent) => void
  private readonly promptTimeoutMs: number
  private closed = false

  constructor(private readonly options: AgyCliAdapterOptions) {
    this.agyBin = options.agyBin ?? 'agy'
    this.usesDefaultBaseArgs = !options.baseArgs
    this.baseArgs = options.baseArgs ? [...options.baseArgs] : [...DEFAULT_AGY_CLI_ARGS]
    validateRelativeDirFlags(this.baseArgs)
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000
    this.cancelGraceMs = options.cancelGraceMs ?? 300
    this.stopGraceMs = options.stopGraceMs ?? 4_000
    this.idleKeepAliveMs = options.idleKeepAliveMs ?? 90_000
    this.effectiveHome = options.homeEnvDir ?? (process.env.HOME?.trim() || homedir())
    this.explicitTranscriptBrainDir = Boolean(options.transcriptBrainDir?.trim())
    this.transcriptBrainDir = options.transcriptBrainDir?.trim() || join(this.effectiveHome, '.gemini', 'antigravity-cli', 'brain')
    this.verifyingCheck = options.isTicketVerifying
    this.attentionBridge = options.attentionBridge
    this.onTokenUsage = options.onTokenUsage
    this.onAsyncError = options.onAsyncError
    this.onAsyncEvent = options.onAsyncEvent
    this.promptTimeoutMs = options.promptTimeoutMs ?? 0
  }

  hasExplicitAttentionBridge(): boolean {
    return this.attentionBridge !== undefined
  }

  setAttentionBridge(bridge: AgyCliAttentionBridge): void {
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

  hasExplicitAsyncErrorCallback(): boolean {
    return this.onAsyncError !== undefined
  }

  setAsyncErrorCallback(cb: (info: AgyCliAsyncError) => void): void {
    this.onAsyncError = cb
  }

  setAsyncEventCallback(cb: (event: WorkerAsyncEvent) => void): void {
    this.onAsyncEvent = cb
  }

  private publishAsync(
    session: ManagedAgyCliSession,
    kind: WorkerAsyncEvent['kind'],
    message: string,
    extra?: { readonly retryAfterMs?: number | null; readonly model?: string | null; readonly stopReason?: string | null },
  ): void {
    if (this.verifyingCheck?.(session.ctx.assignmentId) === true) return
    const event: WorkerAsyncEvent = {
      ticketId: session.ctx.ticketId,
      assignmentId: session.ctx.assignmentId,
      generation: session.ctx.generation,
      kind,
      message,
      ...(extra?.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
      ...(extra?.model !== undefined ? { model: extra.model } : {}),
      ...(extra?.stopReason !== undefined ? { stopReason: extra.stopReason } : {}),
    }
    if (this.onAsyncEvent) {
      this.onAsyncEvent(event)
      return
    }
    this.onAsyncError?.({
      ticketId: event.ticketId,
      assignmentId: event.assignmentId,
      generation: event.generation,
      isRateLimit429: kind === 'rate_limit',
      kind,
      message,
    })
  }

  private writeJsonRpc(session: ManagedAgyCliSession, payload: Record<string, unknown>): void {
    const stdin = session.child.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      throw new Error('agy acp 子进程标准输入已关闭')
    }
    stdin.write(`${JSON.stringify(payload)}\n`)
  }

  private sendRequest(
    session: ManagedAgyCliSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    const id = ++session.nextRpcId
    return new Promise((resolve, reject) => {
      const timer = timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => {
            session.pendingRequests.delete(id)
            reject(new Error(`agy acp 请求 ${method} 超时 (${timeoutMs}ms)`))
          }, timeoutMs)
        : undefined
      session.pendingRequests.set(id, { resolve, reject, timer })
      try {
        this.writeJsonRpc(session, { jsonrpc: '2.0', id, method, params })
      } catch (error) {
        if (timer) clearTimeout(timer)
        session.pendingRequests.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private sendNotification(session: ManagedAgyCliSession, method: string, params: Record<string, unknown>): void {
    try {
      this.writeJsonRpc(session, { jsonrpc: '2.0', method, params })
    } catch {}
  }

  private expandRuntimeHome(raw: string): string {
    return raw
      .replace(/\$\{SUPER_AGENT_HOME\}/g, this.options.paths.homeDir)
      .replace(/\$SUPER_AGENT_HOME\b/g, this.options.paths.homeDir)
      .replace(/\$\{HOME\}/g, this.effectiveHome)
      .replace(/\$HOME\b/g, this.effectiveHome)
      .replace(/(^|["'\s=:])~(?=\/|$|["'\s:])/g, `$1${this.effectiveHome}`)
  }

  private resolveRealTargetPath(rawPath: string, workspaceDir: string): string {
    const expanded = this.expandRuntimeHome(rawPath.trim())
    const baseDir = !isNoWorkspace(workspaceDir) ? workspaceDir : this.effectiveHome
    const resolvedTarget = resolvePath(baseDir, expanded)
    const missingParts: string[] = []
    let cursor = resolvedTarget
    while (true) {
      try {
        const realCursor = realpathSync(cursor)
        return missingParts.length > 0 ? join(realCursor, ...missingParts.reverse()) : realCursor
      } catch {
        const parent = dirname(cursor)
        if (parent === cursor) return resolvedTarget
        missingParts.push(basename(cursor))
        cursor = parent
      }
    }
  }

  private stripSafeWorkspaceReferences(input: string, workspaceDir: string): string {
    if (!workspaceDir || isNoWorkspace(workspaceDir)) return input
    const variants = expandPathVariants(workspaceDir).sort((a, b) => b.length - a.length)
    let out = input
    for (const wsVariant of variants) {
      if (!wsVariant) continue
      let result = ''
      let cursor = 0
      while (cursor < out.length) {
        const idx = out.indexOf(wsVariant, cursor)
        if (idx === -1) {
          result += out.slice(cursor)
          break
        }
        const beforeChar = idx > 0 ? out[idx - 1]! : ''
        const afterStart = idx + wsVariant.length
        const boundaryOk = !beforeChar || /["'\s=,;:([{\\]/.test(beforeChar)
        if (!boundaryOk) {
          result += out.slice(cursor, afterStart)
          cursor = afterStart
          continue
        }
        const restSlice = out.slice(afterStart)
        const tailMatch = /^['"]?(?:[/\\][^\s"'`,;)}\]]*)?/.exec(restSlice)
        const rawTail = tailMatch ? tailMatch[0]! : ''
        const hasTraversal = /%2e/i.test(rawTail) || /(?:^|[/\\'"])\.\.(?:$|[/\\'"])/.test(rawTail)
        const cleanedTail = rawTail.replace(/['"]/g, '')
        const candidatePath = `${wsVariant}${cleanedTail}`
        const isSafeTail = !hasTraversal
          && (cleanedTail === '' || cleanedTail.startsWith('/') || cleanedTail.startsWith('\\'))
          && this.isPathInsideWorkspace(candidatePath, workspaceDir)
        if (isSafeTail) {
          result += out.slice(cursor, idx)
          result += '<SA_WS>'
          const tailKeep = rawTail.startsWith("'") || rawTail.startsWith('"') ? rawTail[0]! : ''
          result += tailKeep
          cursor = afterStart + rawTail.length
        } else {
          result += out.slice(cursor, afterStart)
          cursor = afterStart
        }
      }
      out = result
    }
    return out
  }

  private touchesSensitiveStatePath(
    serializedParams: string,
    ownWorkerTokenPath: string,
    workspaceDir?: string,
    params?: Record<string, unknown>,
  ): boolean {
    let sanitized = this.expandRuntimeHome(serializedParams)
    for (const ownVariant of expandPathVariants(ownWorkerTokenPath)) {
      sanitized = sanitized.split(ownVariant).join('')
    }
    const protectedPaths = [
      this.options.paths.authTokenPath,
      this.options.paths.adminDir,
      this.options.paths.adminTokenPath,
      this.options.paths.backupsDir,
      this.options.paths.dbPath,
      this.options.paths.daemonInfoPath,
      this.options.paths.autoRoutePolicyPath,
      this.options.paths.workerSessionsPath,
      this.options.paths.agyAppEndpointPath,
      this.options.paths.workerClaimsDir,
      this.options.paths.workerTokenDir,
    ]
    const protectedRealVariants = protectedPaths.flatMap(p => expandPathVariants(p))
    const homeRealVariants = expandPathVariants(this.options.paths.homeDir)
    for (const variant of protectedRealVariants) {
      if (sanitized.includes(variant)) return true
    }
    if (params && workspaceDir) {
      const toolCall = asRecord(params.toolCall)
      const mergedInput = extractMergedToolInput(params, toolCall)
      const candidates = [
        ...extractAllWriteTargetPaths(params, toolCall, mergedInput),
        mergedInput.DirectoryPath, mergedInput.SearchPath, mergedInput.Directory, mergedInput.File,
        mergedInput.cwd, mergedInput.Cwd,
      ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      for (const candidate of candidates) {
        const realTarget = this.resolveRealTargetPath(candidate, workspaceDir)
        if (protectedRealVariants.some(v => realTarget === v || realTarget.startsWith(v + sep))) {
          return true
        }
        if (homeRealVariants.some(hv => realTarget === hv || hv.startsWith(realTarget + sep))) {
          return true
        }
      }
    }
    let sanitizedForWsStrip = sanitized
    if (params && workspaceDir && !isNoWorkspace(workspaceDir)) {
      const toolCall = asRecord(params.toolCall)
      const mergedInput = extractMergedToolInput(params, toolCall)
      const toolName = firstNonEmptyString(toolCall.name, params.toolName)
      const toolTitle = firstNonEmptyString(toolCall.title)
      const toolKind = firstNonEmptyString(toolCall.kind).toLowerCase()
      const isExecTool = /(exec|shell|bash|command|terminal)/i.test(`${toolKind} ${toolName} ${toolTitle}`)
      const isPatchTool = /(?:^|[^a-z0-9_])apply_patch(?:[^a-z0-9_]|$)/i.test(`${toolName} ${toolTitle}`)
      const isWriteTool = !isPatchTool && (
        toolKind === 'edit'
        || toolKind === 'write'
        || NON_EXEC_WRITE_TOOL_PATTERN.test(toolName)
        || NON_EXEC_WRITE_TOOL_PATTERN.test(toolTitle)
      )
      const hasCommandLine = typeof mergedInput.CommandLine === 'string' || typeof mergedInput.command === 'string' || typeof mergedInput.cmd === 'string'
      const writeCandidates = extractAllWriteTargetPaths(params, toolCall, mergedInput)
      if (
        !isExecTool
        && !hasCommandLine
        && isWriteTool
        && writeCandidates.length > 0
        && writeCandidates.every(p => this.isPathInsideWorkspace(p, workspaceDir))
      ) {
        sanitizedForWsStrip = this.expandRuntimeHome(JSON.stringify(cloneWithoutWriteBodyFields(params)))
        for (const ownVariant of expandPathVariants(ownWorkerTokenPath)) {
          sanitizedForWsStrip = sanitizedForWsStrip.split(ownVariant).join('')
        }
      }
    }
    const withoutWorkspace = workspaceDir && !isNoWorkspace(workspaceDir)
      ? this.stripSafeWorkspaceReferences(sanitizedForWsStrip, workspaceDir)
      : sanitizedForWsStrip
    for (const hv of homeRealVariants) {
      if (withoutWorkspace.includes(hv)) return true
    }
    if (/(?:^|[\\/\s"'])(?:auth\.token|admin\.token|state\.sqlite(?:-wal|-shm)?|direct-turns|worker-tokens|worker-claims|daemon\.json)(?:$|[\\/\s"'])/i.test(sanitizedForWsStrip)) {
      return true
    }
    return false
  }

  private isPathInsideWorkspace(rawPath: string, workspaceDir: string): boolean {
    if (!rawPath || isNoWorkspace(workspaceDir)) return false
    const resolvedWs = resolvePath(workspaceDir)
    let realWs = resolvedWs
    try { realWs = realpathSync(resolvedWs) } catch {}
    const normWs = normalizeForPlatformPathCompare(realWs)
    const normTarget = normalizeForPlatformPathCompare(this.resolveRealTargetPath(rawPath, workspaceDir))
    return normTarget === normWs || normTarget.startsWith(normWs + sep)
  }

  private isWritablePathInsideWorkspace(rawPath: string, workspaceDir: string): boolean {
    if (!this.isPathInsideWorkspace(rawPath, workspaceDir)) return false
    const resolvedWs = resolvePath(workspaceDir)
    let realWs = resolvedWs
    try { realWs = realpathSync(resolvedWs) } catch {}
    const realTarget = this.resolveRealTargetPath(rawPath, workspaceDir)
    return !isInsideDotGitDir(realTarget, realWs)
  }

  private async handlePermissionRequest(
    session: ManagedAgyCliSession,
    rpcId: string | number | null,
    params: Record<string, unknown>,
  ): Promise<void> {
    const serialized = JSON.stringify(params)
    const touchesSensitive = this.touchesSensitiveStatePath(
      serialized,
      session.ctx.workerTokenPath,
      session.ctx.workspaceDir,
      params,
    )
    const readOnlyMode = isNoWorkspace(session.ctx.workspaceDir) || session.ctx.accessMode === 'live_read'
    const options = parsePermissionOptions(params.options)
    let allow = false

    const toolCall = asRecord(params.toolCall)
    const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase().trim() : ''
    const title = typeof toolCall.title === 'string' ? toolCall.title : ''
    const name = firstNonEmptyString(toolCall.name, params.toolName)
    const combinedLabel = `${name} ${title}`.trim()
    const mergedInput = extractMergedToolInput(params, toolCall)
    const isExecCommand = /(exec|shell|bash|command|terminal)/i.test(`${kind} ${combinedLabel}`)
    const cmdLine = firstNonEmptyString(mergedInput.CommandLine, mergedInput.command, mergedInput.cmd)
    const isSubagentTool = SUBAGENT_DELEGATION_TOOL_PATTERN.test(combinedLabel)
    const subagentAllowed = isSubagentTool
      && session.ctx.allowSubagents === true
      && !touchesSensitive
      && /(?:^|[^a-z0-9_])(invoke_subagent|define_subagent|manage_subagents)(?:[^a-z0-9_]|$)/i.test(combinedLabel)
    const writePathCandidates = extractAllWriteTargetPaths(params, toolCall, mergedInput)
    const rawPath = writePathCandidates[0] ?? ''
    const touchesDotGitWrite = !isExecCommand && writePathCandidates.some(
      p => this.isPathInsideWorkspace(p, session.ctx.workspaceDir) && !this.isWritablePathInsideWorkspace(p, session.ctx.workspaceDir),
    )
    const hasUnsupportedShellSyntax = isExecCommand && Boolean(cmdLine) && (
      /(?:[|;><`\r\n]|[$]\()/.test(cmdLine) || /(?:^|[^&])&(?:[^&]|$)/.test(cmdLine)
    )

    if (!touchesSensitive && (!isSubagentTool || subagentAllowed)) {
      if (subagentAllowed) {
        allow = true
      } else if (isReadOnlyPermissionAllowed(params)) {
        allow = true
      } else if (
        isExecCommand
        && cmdLine
        && !isNoWorkspace(session.ctx.workspaceDir)
        && isScopedReadOnlyWorkspaceCommandAllowed(cmdLine, session.ctx.workspaceDir)
      ) {
        allow = true
      } else if (!readOnlyMode) {
        const isPatchTool = /(?:^|[^a-z0-9_])apply_patch(?:[^a-z0-9_]|$)/i.test(combinedLabel)
        const isKnownWriteTool = NON_EXEC_WRITE_TOOL_PATTERN.test(combinedLabel)
        if (
          isExecCommand
          && cmdLine
          && isScopedLocalWorktreeCommandAllowed(
            cmdLine,
            session.ctx.workspaceDir,
            session.ctx.accessMode,
            session.ctx.gitDeliveryMode ?? 'local_only',
          )
        ) {
          allow = true
        } else if (
          !isExecCommand
          && !cmdLine
          && !isPatchTool
          && (kind === 'edit' || kind === 'write' || isKnownWriteTool)
          && writePathCandidates.length > 0
          && writePathCandidates.every(p => this.isWritablePathInsideWorkspace(p, session.ctx.workspaceDir))
        ) {
          allow = true
        } else if (!touchesDotGitWrite && !hasUnsupportedShellSyntax && this.attentionBridge) {
          try {
            const decision = await this.attentionBridge({
              ticketId: session.ctx.ticketId,
              assignmentId: session.ctx.assignmentId,
              generation: session.ctx.generation,
              kind: 'approval',
              prompt: `AGY CLI 请求操作权限 (${combinedLabel || kind || 'unknown'})${rawPath ? `: ${rawPath}` : ''}`,
              options: options.map(o => o.optionId),
            })
            allow = decision.allow === true
          } catch {
            allow = false
          }
        }
      }
    }

    if (!allow) {
      const targetHint = rawPath ? ` ${rawPath}` : (cmdLine ? ` ${cmdLine.slice(0, 80)}` : '')
      const reason = touchesSensitive
        ? '触碰受保护路径或工作区边界外目标'
        : touchesDotGitWrite
          ? '禁止直接写入 .git 目录'
          : hasUnsupportedShellSyntax
            ? 'run_command 不支持管道(|)、重定向(> <)、分号(;)或子命令替换，请改用内置工具或 && 串联的简单命令'
            : isSubagentTool
              ? '禁止委派子代理'
              : readOnlyMode
                ? '只读模式禁止写入或执行命令'
                : '未在工作树授权白名单内或用户拒绝审批'
      session.lastPermissionDenial = `权限拒绝(${combinedLabel || kind || 'unknown'}${targetHint}): ${reason}`
    }

    const result = selectPermissionOutcome(options, allow)
    try {
      this.writeJsonRpc(session, { jsonrpc: '2.0', id: rpcId, result })
    } catch {}
  }

  private attachProtocolReader(session: ManagedAgyCliSession): void {
    let buffer = ''
    session.child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim()
        buffer = buffer.slice(newlineIdx + 1)
        if (line) this.handleInboundLine(session, line)
        newlineIdx = buffer.indexOf('\n')
      }
    })
    session.child.stderr?.on('data', (chunk: Buffer) => {
      session.stderrTail = `${session.stderrTail}${chunk.toString('utf8')}`.slice(-2048)
    })
  }

  private reportUsagePayload(session: ManagedAgyCliSession, payload: unknown): void {
    const obj = asRecord(payload)
    const meta = asRecord(obj._meta)
    const update = asRecord(obj.update)
    const agyTurnUsage = asRecord(asRecord(update._meta).antigravity).turnUsage
    const candidate = obj.tokenUsage ?? obj.usage ?? meta.usage ?? agyTurnUsage ?? update.usage ?? obj
    const parsed = parseTokenUsage(candidate, 'agy-cli')
    if (!parsed || parsed.totalTokens <= 0) return
    session.protocolUsageReported = true
    const candidateRec = asRecord(candidate)
    const isCumulative = typeof candidateRec.total === 'object' && candidateRec.total !== null && !Array.isArray(candidateRec.total)
    if (isCumulative) {
      this.onTokenUsage?.(session.ctx.assignmentId, session.ctx.generation, parsed)
      return
    }
    session.activeTurnUsage = parsed
    const combined = aggregateTokenUsage([session.archivedTurnUsage, session.activeTurnUsage])
    if (combined) {
      this.onTokenUsage?.(session.ctx.assignmentId, session.ctx.generation, combined)
    }
  }

  private archiveActiveTurnUsage(session: ManagedAgyCliSession): void {
    if (!session.activeTurnUsage) return
    session.archivedTurnUsage = aggregateTokenUsage([session.archivedTurnUsage, session.activeTurnUsage])
    session.activeTurnUsage = null
  }

  private resolveSpawnArgs(): string[] {
    if (!this.usesDefaultBaseArgs) return [...this.baseArgs]
    const isolatedGeminiDir = ensureIsolatedAgyGeminiDir(this.options.paths.homeDir)
    return ['acp', '--stdio', '--gemini-dir', isolatedGeminiDir, '--app-data-dir', 'antigravity-cli']
  }

  private resolveBrainDirCandidates(): string[] {
    if (this.explicitTranscriptBrainDir) return [this.transcriptBrainDir]
    const isolatedBrain = join(this.options.paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
    return isolatedBrain === this.transcriptBrainDir
      ? [this.transcriptBrainDir]
      : [isolatedBrain, this.transcriptBrainDir]
  }

  private syncTranscriptUsage(assignmentId: string, generation: number, hostSessionId: string): boolean {
    if (!hostSessionId) return false
    for (const brainDir of this.resolveBrainDirCandidates()) {
      const usage = readAgySessionTreeUsage({
        brainDir,
        conversationId: hostSessionId,
        source: 'agy-cli',
      })
      if (usage) {
        this.onTokenUsage?.(assignmentId, generation, usage)
        return true
      }
    }
    return false
  }

  private readRuntimeModelEvidence(hostSessionId: string, minTimestamp?: string | null) {
    if (!hostSessionId) return null
    for (const brainDir of this.resolveBrainDirCandidates()) {
      const ev = readAgyTranscriptModelEvidence({
        brainDir,
        conversationId: hostSessionId,
        ...(minTimestamp ? { minTimestamp } : {}),
      })
      if (ev) return ev
    }
    return null
  }

  verifyRuntimeModelEvidence(handle: WorkerHandle): {
    readonly ok: boolean
    readonly mismatch: boolean
    readonly unconfirmed: boolean
    readonly confirmedModel: string | null
    readonly confirmedReasoningEffort?: ReasoningEffort | null
    readonly reasoningConfirmed?: boolean
    readonly reasoningMismatch?: boolean
    readonly evidenceSource: ModelEvidenceSource | null
    readonly evidenceAt: string | null
    readonly runtimeVerified?: boolean
    readonly reason?: string
  } {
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
    const session = this.sessions.get(handle.assignmentId)
    const resolvedId = session?.resolvedModelId ?? handle.resolvedModelId ?? requestedModel ?? ''
    const modelsObj = session?.modelsObj ?? {}
    const expectedName = session?.expectedModelName
      ?? (requestedModel && handle.hostModelName && agyModelsMatch(handle.hostModelName, requestedModel, null, modelsObj)
        ? handle.hostModelName
        : null)
    const trEv = this.readRuntimeModelEvidence(handle.hostSessionId, handle.startedAt ?? null)
    if (trEv && trEv.plannerStepCount > 0) {
      if (requestedModel && trEv.models.length === 0) {
        return {
          ok: false,
          mismatch: false,
          unconfirmed: true,
          confirmedModel: null,
          confirmedReasoningEffort: null,
          reasoningConfirmed: requestedEffort ? false : undefined,
          reasoningMismatch: false,
          evidenceSource: null,
          evidenceAt: trEv.latestAt ?? new Date().toISOString(),
          runtimeVerified: false,
          reason: `model_unconfirmed: 无法证明实际模型（transcript 存在 ${trEv.plannerStepCount} 步推理但缺少 model 字段）`,
        }
      }
      if (requestedModel) {
        const badModel = trEv.models.find(m => !agyModelsMatch(m, resolvedId, expectedName, modelsObj) && !agyModelsMatch(m, requestedModel, expectedName, modelsObj))
        if (badModel) {
          return {
            ok: false,
            mismatch: true,
            unconfirmed: false,
            confirmedModel: badModel,
            confirmedReasoningEffort: extractEffortFromModelName(badModel),
            reasoningConfirmed: requestedEffort ? false : undefined,
            reasoningMismatch: false,
            evidenceSource: 'agy_transcript',
            evidenceAt: trEv.latestAt ?? new Date().toISOString(),
            runtimeVerified: false,
            reason: `实际推理模型 ${badModel} 与要求模型 ${requestedModel} 不一致`,
          }
        }
      }
      const actualModel = trEv.latestModel ?? trEv.models[0] ?? handle.confirmedModel ?? null
      const extractedEfforts = trEv.models
        .map(m => extractEffortFromModelName(m))
        .filter((e): e is ReasoningEffort => e !== null)
      const actualEffort = extractEffortFromModelName(actualModel) ?? extractedEfforts[0] ?? null
      if (requestedEffort) {
        const badEffort = extractedEfforts.find(e => e !== requestedEffort)
        if (badEffort) {
          return {
            ok: false,
            mismatch: false,
            unconfirmed: false,
            confirmedModel: actualModel,
            confirmedReasoningEffort: badEffort,
            reasoningConfirmed: false,
            reasoningMismatch: true,
            evidenceSource: 'agy_transcript',
            evidenceAt: trEv.latestAt ?? new Date().toISOString(),
            runtimeVerified: false,
            reason: `AGY 实际推理档位 ${badEffort} 与要求档位 ${requestedEffort} 不一致`,
          }
        }
        if (extractedEfforts.length === 0) {
          return {
            ok: false,
            mismatch: false,
            unconfirmed: true,
            confirmedModel: actualModel,
            confirmedReasoningEffort: null,
            reasoningConfirmed: false,
            reasoningMismatch: false,
            evidenceSource: 'agy_transcript',
            evidenceAt: trEv.latestAt ?? new Date().toISOString(),
            runtimeVerified: false,
            reason: `reasoning_unconfirmed: 缺少 AGY 实际推理档位证明（要求 ${requestedEffort}）`,
          }
        }
        return {
          ok: true,
          mismatch: false,
          unconfirmed: false,
          confirmedModel: actualModel,
          confirmedReasoningEffort: actualEffort,
          reasoningConfirmed: true,
          reasoningMismatch: false,
          evidenceSource: 'agy_transcript',
          evidenceAt: trEv.latestAt ?? new Date().toISOString(),
          runtimeVerified: true,
        }
      }
      return {
        ok: true,
        mismatch: false,
        unconfirmed: false,
        confirmedModel: actualModel,
        ...(actualEffort ? { confirmedReasoningEffort: actualEffort, reasoningConfirmed: true, reasoningMismatch: false } : {}),
        evidenceSource: 'agy_transcript',
        evidenceAt: trEv.latestAt ?? new Date().toISOString(),
        runtimeVerified: true,
      }
    }
    return {
      ok: false,
      mismatch: handle.modelMismatch === true,
      unconfirmed: handle.modelMismatch !== true,
      confirmedModel: handle.confirmedModel ?? null,
      confirmedReasoningEffort: handle.confirmedReasoningEffort ?? null,
      reasoningConfirmed: handle.reasoningConfirmed,
      reasoningMismatch: handle.reasoningMismatch,
      evidenceSource: handle.modelEvidenceSource ?? null,
      evidenceAt: handle.modelEvidenceAt ?? null,
      runtimeVerified: false,
      reason: `model_unconfirmed: 缺少本次执行的实际推理记录（要求 ${requestedModel ?? 'default'}/${requestedEffort ?? 'default'}，仅有配置确认 ${handle.modelEvidenceSource ?? 'none'}）`,
    }
  }

  private handleInboundLine(session: ManagedAgyCliSession, line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    const msg = asRecord(parsed)
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0
    const hasId = msg.id !== undefined

    if (hasMethod && !hasId) {
      if (msg.method === 'session/update') {
        this.reportUsagePayload(session, msg.params)
        const params = asRecord(msg.params)
        const update = asRecord(params.update)
        const observedCfg = extractModelConfigFromUpdate(update)
        if (observedCfg) {
          session.observedModelConfig = observedCfg
        }
        if (update.sessionUpdate === 'agent_message_chunk') {
          const content = asRecord(update.content)
          const text = typeof content.text === 'string' ? content.text : ''
          if (text) {
            session.chunkTail = `${session.chunkTail}${text}`.slice(-2048)
            if (AGY_QUOTA_WARNING_PATTERN.test(session.chunkTail)) {
              session.quotaWarning = session.chunkTail.trim()
              if (!session.quotaReported) {
                session.quotaReported = true
                this.publishAsync(session, 'rate_limit', session.quotaWarning, {
                  retryAfterMs: parseRetryAfterFromText(session.chunkTail),
                  model: session.confirmedModel ?? session.requestedModel,
                })
              }
            }
          }
        } else if (update.sessionUpdate === 'error') {
          const errObj = asRecord(update.error ?? update)
          const errMsg = firstNonEmptyString(errObj.message, update.message, JSON.stringify(update))
          const is429 = isRateLimitSignal(errObj.code, errMsg)
          if (is429) {
            session.quotaWarning = errMsg
            if (!session.quotaReported) {
              session.quotaReported = true
              this.publishAsync(session, 'rate_limit', errMsg, {
                retryAfterMs: parseRetryAfterFromText(errMsg),
                model: session.confirmedModel ?? session.requestedModel,
              })
            }
          } else {
            this.publishAsync(session, 'error', errMsg, {
              model: session.confirmedModel ?? session.requestedModel,
            })
          }
        }
      } else if (msg.method === 'session/error' || msg.method === 'error') {
        const params = asRecord(msg.params)
        const errObj = asRecord(params.error ?? params)
        const errMsg = firstNonEmptyString(errObj.message, params.message, JSON.stringify(params))
        const is429 = isRateLimitSignal(errObj.code, errMsg)
        if (is429) {
          session.quotaWarning = errMsg
          if (!session.quotaReported) {
            session.quotaReported = true
            this.publishAsync(session, 'rate_limit', errMsg, {
              retryAfterMs: parseRetryAfterFromText(errMsg),
              model: session.confirmedModel ?? session.requestedModel,
            })
          }
        } else {
          this.publishAsync(session, 'error', errMsg, {
            model: session.confirmedModel ?? session.requestedModel,
          })
        }
      }
      return
    }

    if (hasMethod && hasId) {
      const rpcId = (typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null) ? msg.id : null
      const params = asRecord(msg.params)
      if (msg.method === 'session/request_permission') {
        void this.handlePermissionRequest(session, rpcId, params)
      } else {
        try {
          this.writeJsonRpc(session, {
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32601, message: `Unsupported client method: ${String(msg.method)}` },
          })
        } catch {}
      }
      return
    }

    if (!hasMethod && typeof msg.id === 'number') {
      const pending = session.pendingRequests.get(msg.id)
      if (!pending) return
      session.pendingRequests.delete(msg.id)
      if (pending.timer) clearTimeout(pending.timer)
      if (msg.error !== undefined) {
        const errObj = asRecord(msg.error)
        const errMsg = typeof errObj.message === 'string' ? errObj.message : JSON.stringify(msg.error)
        const err = isRateLimitSignal(errObj.code, errMsg)
          ? withStatus429(errMsg)
          : new Error(errMsg)
        pending.reject(err)
      } else {
        pending.resolve(msg.result)
      }
    }
  }

  private resolveAgyLogDirCandidates(): string[] {
    const isolatedLog = join(this.options.paths.homeDir, 'agy-gemini', 'antigravity-cli', 'log')
    const defaultLog = join(this.effectiveHome, '.gemini', 'antigravity-cli', 'log')
    return isolatedLog === defaultLog ? [isolatedLog] : [isolatedLog, defaultLog]
  }

  private async tryApplyRoleModel(
    session: ManagedAgyCliSession,
    sessionId: string,
    roleModel: RoleModel,
    newSessionMeta?: { readonly currentModelId?: string | null; readonly modelsObj?: Record<string, unknown> },
  ): Promise<{
    readonly requestedModel: string | null
    readonly resolvedModelId: string | null
    readonly confirmedModel: string | null
    readonly hostModelName: string | null
    readonly modelApplied: boolean
    readonly modelConfirmed: boolean
    readonly modelMismatch: boolean
    readonly modelUnconfirmed: boolean
    readonly modelEvidenceSource: ModelEvidenceSource | null
    readonly modelEvidenceAt: string | null
    readonly acpVersion: string | null
    readonly modelEvidenceLogPath: string | null
    readonly requestedReasoningEffort: ReasoningEffort | null
    readonly confirmedReasoningEffort: ReasoningEffort | null
    readonly reasoningConfirmed: boolean
    readonly reasoningMismatch: boolean
    readonly reasoningApplied: boolean
    readonly reasoningEvidenceSource: ModelEvidenceSource | null
    readonly warning?: string
  }> {
    const requestedModelId = typeof roleModel.model === 'string' && roleModel.model.trim()
      ? roleModel.model.trim()
      : null
    const modelsObj = newSessionMeta?.modelsObj ?? {}
    session.modelsObj = modelsObj
    const resolvedEntry = requestedModelId
      ? resolveAgyModelEntry(requestedModelId, modelsObj)
      : { modelId: null, name: null }
    const modelId = resolvedEntry.modelId
    const expectedName = resolvedEntry.name
    session.expectedModelName = expectedName
    let resolvedModelId: string | null = modelId
    let confirmedModel: string | null = null
    let hostModelName: string | null = expectedName
    let modelApplied = !modelId
    let modelConfirmed = false
    let modelMismatch = false
    let modelUnconfirmed = false
    let modelEvidenceSource: ModelEvidenceSource | null = null
    let modelEvidenceAt: string | null = null
    let acpVersion: string | null = null
    let modelEvidenceLogPath: string | null = null
    const requestedReasoningEffort: ReasoningEffort | null = roleModel.reasoningEffort ?? null
    let confirmedReasoningEffort: ReasoningEffort | null = null
    let reasoningConfirmed = !requestedReasoningEffort
    let reasoningMismatch = false
    let reasoningApplied = !roleModel.reasoningEffort
    let reasoningEvidenceSource: ModelEvidenceSource | null = null
    const warnings: string[] = []

    const evaluateCandidateModel = (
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
      } else {
        modelApplied = false
        modelConfirmed = false
        modelMismatch = true
        modelUnconfirmed = false
        warnings.push(`${source} 返回模型 ${confirmedModel} 与请求 ${requestedModelId} 不一致`)
      }
    }

    const applyModelResponse = (raw: unknown, methodSource: 'acp_set_model_result' | 'acp_config_options'): void => {
      const res = asRecord(raw)
      const direct = firstNonEmptyString(res.modelId, res.model)
      if (direct) {
        evaluateCandidateModel(direct, methodSource)
        return
      }
      const cfg = extractModelConfigFromOptions(res.configOptions, methodSource)
      if (cfg?.modelId && modelId) {
        const composed = composeAgyObservedModel(cfg, modelId, expectedName)
        evaluateCandidateModel(composed.candidateId, cfg.source, cfg.at, composed.candidateName)
        return
      }
      modelApplied = true
      modelConfirmed = false
      modelMismatch = false
    }

    if (modelId) {
      session.observedModelConfig = null
      const readObserved = (): AgyObservedModelConfig | null => session.observedModelConfig
      try {
        const raw = await this.sendRequest(session, 'session/set_model', { sessionId, modelId }, this.handshakeTimeoutMs)
        applyModelResponse(raw, 'acp_set_model_result')
      } catch (error) {
        if ((error as { status?: number }).status === 429) throw error
        try {
          const raw = await this.sendRequest(
            session,
            'session/set_config_option',
            { sessionId, configId: 'model', value: modelId },
            this.handshakeTimeoutMs,
          )
          applyModelResponse(raw, 'acp_config_options')
        } catch (fallbackError) {
          if ((fallbackError as { status?: number }).status === 429) throw fallbackError
          if (newSessionMeta?.currentModelId && !agyModelsMatch(newSessionMeta.currentModelId, modelId, expectedName, modelsObj)) {
            confirmedModel = newSessionMeta.currentModelId
            modelMismatch = true
          }
          warnings.push(`模型设置被拒绝: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`)
        }
      }

      const obs1 = readObserved()
      if (!modelConfirmed && !modelMismatch && obs1?.modelId) {
        const composed = composeAgyObservedModel(obs1, modelId, expectedName)
        evaluateCandidateModel(composed.candidateId, obs1.source, obs1.at, composed.candidateName)
      }

      if (!modelConfirmed && !modelMismatch && modelApplied) {
        try {
          const cfgRaw = await this.sendRequest(
            session,
            'session/set_config_option',
            { sessionId, configId: 'model', value: modelId },
            this.handshakeTimeoutMs,
          )
          applyModelResponse(cfgRaw, 'acp_config_options')
        } catch {}
      }

      const obs2 = readObserved()
      if (!modelConfirmed && !modelMismatch && obs2?.modelId) {
        const composed = composeAgyObservedModel(obs2, modelId, expectedName)
        evaluateCandidateModel(composed.candidateId, obs2.source, obs2.at, composed.candidateName)
      }

      if (!modelConfirmed && !modelMismatch && modelApplied) {
        for (const logDir of this.resolveAgyLogDirCandidates()) {
          const logEv = readAgyServerLogModelEvidence({ logDir, sessionId, pid: session.child.pid ?? null })
          if (!logEv) continue
          acpVersion = logEv.acpVersion
          modelEvidenceLogPath = logEv.logPath
          hostModelName = logEv.hostModelName
          if (logEv.resolvedModelId) resolvedModelId = logEv.resolvedModelId
          evaluateCandidateModel(logEv.hostModelName, 'agy_acp_server_log', logEv.at, logEv.hostModelName)
          break
        }
      }

      if (!modelConfirmed && !modelMismatch) {
        modelUnconfirmed = true
        warnings.push(`model_unconfirmed: 无法证明实际模型（请求 ${requestedModelId}）`)
      }
    }

    if (roleModel.reasoningEffort && !modelMismatch) {
      const mapped = roleModel.reasoningEffort === 'max' ? 'xhigh' : roleModel.reasoningEffort
      try {
        const raw = await this.sendRequest(
          session,
          'session/set_config_option',
          { sessionId, configId: 'thought_level', value: mapped },
          this.handshakeTimeoutMs,
        )
        const res = asRecord(raw)
        const directEffort = firstNonEmptyString(res.value, res.thoughtLevel, res.effort)
        const cfgEffort = extractModelConfigFromOptions(res.configOptions, 'acp_config_options')?.thoughtLevel
          ?? session.observedModelConfig?.thoughtLevel
          ?? null
        const resolvedEffort = parseEffortValue(directEffort) ?? cfgEffort ?? extractEffortFromModelName(confirmedModel ?? resolvedModelId)
        if (resolvedEffort) {
          confirmedReasoningEffort = resolvedEffort
          reasoningEvidenceSource = directEffort ? 'acp_config_options' : (session.observedModelConfig?.source ?? 'acp_config_options')
          if (resolvedEffort === mapped || resolvedEffort === roleModel.reasoningEffort) {
            reasoningConfirmed = true
            reasoningMismatch = false
            reasoningApplied = true
          } else {
            reasoningConfirmed = false
            reasoningMismatch = true
            reasoningApplied = false
            warnings.push(`推理档位返回 ${resolvedEffort} 与请求 ${mapped} 不一致`)
          }
        } else {
          confirmedReasoningEffort = null
          reasoningConfirmed = false
          reasoningMismatch = false
          reasoningApplied = true
        }
      } catch (error) {
        if ((error as { status?: number }).status === 429) throw error
        reasoningApplied = false
        reasoningConfirmed = false
        warnings.push(`推理档位 ${mapped} 设置失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    session.requestedModel = requestedModelId
    session.resolvedModelId = resolvedModelId
    session.confirmedModel = confirmedModel
    session.hostModelName = hostModelName
    session.modelApplied = modelApplied
    session.modelConfirmed = modelConfirmed
    session.modelMismatch = modelMismatch
    session.modelUnconfirmed = modelUnconfirmed
    session.modelEvidenceSource = modelEvidenceSource
    session.modelEvidenceAt = modelEvidenceAt
    session.acpVersion = acpVersion
    session.modelEvidenceLogPath = modelEvidenceLogPath
    session.reasoningApplied = reasoningApplied
    return {
      requestedModel: requestedModelId,
      resolvedModelId,
      confirmedModel,
      hostModelName,
      modelApplied,
      modelConfirmed,
      modelMismatch,
      modelUnconfirmed,
      modelEvidenceSource,
      modelEvidenceAt,
      acpVersion,
      modelEvidenceLogPath,
      requestedReasoningEffort,
      confirmedReasoningEffort,
      reasoningConfirmed,
      reasoningMismatch,
      reasoningApplied,
      reasoningEvidenceSource,
      ...(warnings.length ? { warning: warnings.join('; ') } : {}),
    }
  }

  private clearIdleTimer(session: ManagedAgyCliSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = undefined
    }
  }

  private armIdleTimer(session: ManagedAgyCliSession): void {
    this.clearIdleTimer(session)
    if (session.exited) return
    if (this.idleKeepAliveMs <= 0) {
      session.closingIntentionally = true
      try { session.child.stdin?.end() } catch {}
      return
    }
    session.idleTimer = setTimeout(() => {
      session.idleTimer = undefined
      if (!session.exited && !session.promptInFlight) {
        session.closingIntentionally = true
        try { session.child.stdin?.end() } catch {}
      }
    }, this.idleKeepAliveMs)
    session.idleTimer.unref?.()
  }

  close(): void {
    this.closed = true
    this.onAsyncError = undefined
    this.onAsyncEvent = undefined
    for (const session of this.sessions.values()) {
      session.closingIntentionally = true
      this.clearIdleTimer(session)
      session.turnSeq++
      session.promptInFlight = false
      if (!session.exited) {
        try { session.child.stdin?.end() } catch {}
        if (session.pgid && session.pgid > 0) {
          try { process.kill(-session.pgid, 'SIGTERM') } catch {}
        }
      }
    }
    this.sessions.clear()
  }

  tryRecoverPrematureIdle(handle: WorkerHandle): { readonly recovered: boolean; readonly reason: string } {
    const session = this.sessions.get(handle.assignmentId)
    if (!session || session.ctx.generation !== handle.generation || session.sessionId !== handle.hostSessionId) {
      return {
        recovered: false,
        reason: 'Worker 会话已断开或归属变化且未提交完工报告（可发送“恢复”重试或“取消”释放）',
      }
    }
    if (session.exited) {
      const denialPrefix = session.lastPermissionDenial ? `因${session.lastPermissionDenial}导致` : ''
      return {
        recovered: false,
        reason: `Worker 进程${denialPrefix}提前退出 (code=${String(session.lastExitCode)}, signal=${String(session.lastSignal)})且未提交完工报告（可发送“恢复”重试或“取消”释放）`,
      }
    }
    if (session.promptInFlight) {
      return { recovered: true, reason: 'prompt_still_in_flight' }
    }
    if (!session.lastPermissionDenial && (!session.lastStopReason || session.lastStopReason === 'end_turn')) {
      return { recovered: true, reason: 'clean_idle_keepalive' }
    }
    if (session.lastStopReason && session.lastStopReason !== 'end_turn') {
      return {
        recovered: false,
        reason: `宿主取消或中止执行轮 (stopReason=${session.lastStopReason})（可发送“恢复”重试或“取消”释放）`,
      }
    }
    if (session.recoveryNudgesUsed < 1) {
      session.recoveryNudgesUsed += 1
      const denialHint = `上一轮执行遭遇${session.lastPermissionDenial}。`
      const nudge = [
        '[Super Agent Recovery]',
        denialHint,
        '请在当前工作区授权范围内调整方案完成任务并调用 sa_worker_report 提交完整结果；若确需人工介入请调用 sa_worker_attention，或调用 sa_worker_report(accepted=false, summary=具体原因) 如实收尾。',
      ].join('\n')
      this.startAsyncPrompt(session, nudge)
      return { recovered: true, reason: 'sent_recovery_prompt' }
    }
    return {
      recovered: false,
      reason: `执行因${session.lastPermissionDenial}中止且未提交完工报告（可发送“恢复”重试或“取消”释放）`,
    }
  }

  private startAsyncPrompt(session: ManagedAgyCliSession, text: string): void {
    this.clearIdleTimer(session)
    session.promptInFlight = true
    session.chunkTail = ''
    session.quotaWarning = null
    session.quotaReported = false
    session.lastPermissionDenial = null
    session.activeTurnUsage = null
    const turnToken = ++session.turnSeq
    const timeoutMs = this.promptTimeoutMs > 0 ? this.promptTimeoutMs : undefined
    void this.sendRequest(session, 'session/prompt', {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text }],
    }, timeoutMs).then(result => {
      if (session.turnSeq === turnToken) {
        this.reportUsagePayload(session, result)
        this.archiveActiveTurnUsage(session)
        this.syncTranscriptUsage(session.ctx.assignmentId, session.ctx.generation, session.sessionId)
        session.promptInFlight = false
        const resRec = asRecord(result)
        const rawStop = firstNonEmptyString(resRec.stopReason, resRec.stop_reason)
        const stopReason = rawStop || 'end_turn'
        session.lastStopReason = stopReason
        if (session.quotaWarning) {
          if (!session.quotaReported) {
            session.quotaReported = true
            this.publishAsync(session, 'rate_limit', session.quotaWarning, {
              retryAfterMs: parseRetryAfterFromText(session.quotaWarning),
              model: session.confirmedModel ?? session.requestedModel,
              stopReason,
            })
          }
          return
        }
        if (session.requestedModel) {
          const runtimeCheck = this.verifyRuntimeModelEvidence({
            adapter: this.adapter,
            assignmentId: session.ctx.assignmentId,
            generation: session.ctx.generation,
            hostSessionId: session.sessionId,
            requestedModel: session.requestedModel,
            resolvedModelId: session.resolvedModelId,
            confirmedModel: session.confirmedModel,
            hostModelName: session.hostModelName,
            modelConfirmed: session.modelConfirmed,
            modelMismatch: session.modelMismatch,
            modelEvidenceSource: session.modelEvidenceSource,
            modelEvidenceAt: session.modelEvidenceAt,
          })
          if (runtimeCheck.mismatch || (runtimeCheck.evidenceSource === 'agy_transcript' && !runtimeCheck.ok)) {
            session.modelMismatch = runtimeCheck.mismatch
            session.modelUnconfirmed = runtimeCheck.unconfirmed
            session.confirmedModel = runtimeCheck.confirmedModel
            session.modelEvidenceSource = runtimeCheck.evidenceSource
            session.modelEvidenceAt = runtimeCheck.evidenceAt
            this.publishAsync(session, 'error', runtimeCheck.reason ?? '实际推理模型校验未通过', {
              model: runtimeCheck.confirmedModel ?? session.requestedModel,
              stopReason,
            })
            return
          }
          if (runtimeCheck.evidenceSource === 'agy_transcript') {
            session.modelConfirmed = true
            session.modelMismatch = false
            session.modelUnconfirmed = false
            session.confirmedModel = runtimeCheck.confirmedModel
            session.modelEvidenceSource = 'agy_transcript'
            session.modelEvidenceAt = runtimeCheck.evidenceAt
          }
        }
        if (stopReason !== 'end_turn') {
          const msg = stopReason === 'cancelled'
            ? 'AGY CLI 执行已取消 (stopReason=cancelled)'
            : `AGY CLI 未正常结束 (stopReason=${stopReason})`
          this.publishAsync(session, 'error', msg, {
            model: session.confirmedModel ?? session.requestedModel,
            stopReason,
          })
          return
        }
        this.armIdleTimer(session)
        this.publishAsync(session, 'idle', 'AGY CLI 当前轮已空闲', {
          model: session.confirmedModel ?? session.requestedModel,
          stopReason,
        })
      }
    }).catch((error: unknown) => {
      if (session.turnSeq !== turnToken) return
      this.archiveActiveTurnUsage(session)
      this.syncTranscriptUsage(session.ctx.assignmentId, session.ctx.generation, session.sessionId)
      session.promptInFlight = false
      const msg = error instanceof Error ? error.message : String(error)
      const status = typeof error === 'object' && error !== null && 'status' in error
        ? (error as { status?: unknown }).status
        : undefined
      const code = typeof error === 'object' && error !== null && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined
      const combined = `${msg} ${session.stderrTail}`.trim()
      const is429 = status === 429
        || isRateLimitSignal(code, msg)
        || isRateLimitSignal(undefined, session.stderrTail)
      if (is429) {
        if (!session.quotaReported) {
          session.quotaReported = true
          this.publishAsync(session, 'rate_limit', msg, {
            retryAfterMs: parseRetryAfterFromText(combined),
            model: session.confirmedModel ?? session.requestedModel,
          })
        }
        return
      }
      const timedOut = msg.includes('超时')
      const exited = session.exited || msg.includes('提前退出') || msg.includes('标准输入已关闭')
      this.publishAsync(session, timedOut ? 'timeout' : exited ? 'exit' : 'error', msg, {
        model: session.confirmedModel ?? session.requestedModel,
      })
    })
  }

  async startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle> {
    assertModelAndEffortConsistent(roleModel.model, roleModel.reasoningEffort)
    const noWorkspace = isNoWorkspace(ctx.workspaceDir)
    let effectiveCwd: string
    if (noWorkspace) {
      mkdirSync(this.options.paths.emptyWorkspaceDir, { recursive: true, mode: 0o700 })
      chmodSync(this.options.paths.emptyWorkspaceDir, 0o555)
      effectiveCwd = this.options.paths.emptyWorkspaceDir
    } else {
      effectiveCwd = ctx.workspaceDir
    }

    const env: NodeJS.ProcessEnv = { ...process.env }
    stripInheritedHostEnv(env)
    env.HOME = this.options.homeEnvDir ?? (process.env.HOME?.trim() || homedir())
    env.SA_TICKET_ID = ctx.ticketId
    env.SA_ASSIGNMENT_ID = ctx.assignmentId
    env.SA_GENERATION = String(ctx.generation)
    env.SA_WORKER_HOST = '1'

    const maxAttempts = 3
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.closed) throw new Error('AgyCliAdapter 已关闭')
      const child = spawn(this.agyBin, this.resolveSpawnArgs(), {
        cwd: effectiveCwd,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      })

      let resolveExit!: () => void
      const exitPromise = new Promise<void>(resolve => { resolveExit = resolve })
      const session: ManagedAgyCliSession = {
        child,
        pgid: child.pid ?? null,
        ctx,
        sessionId: '',
        turnSeq: 0,
        promptInFlight: false,
        exited: false,
        exitPromise,
        pendingRequests: new Map(),
        nextRpcId: 0,
        stderrTail: '',
        chunkTail: '',
        protocolUsageReported: false,
        quotaWarning: null,
        quotaReported: false,
        requestedModel: typeof roleModel.model === 'string' && roleModel.model.trim() ? roleModel.model.trim() : null,
        resolvedModelId: null,
        confirmedModel: null,
        hostModelName: null,
        modelApplied: false,
        modelConfirmed: false,
        modelMismatch: false,
        modelUnconfirmed: false,
        modelEvidenceSource: null,
        modelEvidenceAt: null,
        acpVersion: null,
        modelEvidenceLogPath: null,
        observedModelConfig: null,
        archivedTurnUsage: null,
        activeTurnUsage: null,
        reasoningApplied: !roleModel.reasoningEffort,
        expectedModelName: null,
        modelsObj: {},
        lastStopReason: null,
        lastExitCode: null,
        lastSignal: null,
        lastPermissionDenial: null,
        recoveryNudgesUsed: 0,
        closingIntentionally: false,
      }

      const rejectPendingOnExit = (reason: string) => {
        for (const [reqId, pending] of session.pendingRequests.entries()) {
          session.pendingRequests.delete(reqId)
          if (pending.timer) clearTimeout(pending.timer)
          const err = isRateLimitSignal(undefined, `${reason} ${session.stderrTail}`)
            ? withStatus429(reason)
            : new Error(reason)
          pending.reject(err)
        }
      }

      child.once('error', error => {
        const wasInFlight = session.promptInFlight
        session.exited = true
        session.promptInFlight = false
        const msg = `agy acp 进程启动失败: ${error.message}`
        rejectPendingOnExit(msg)
        if (!wasInFlight && !session.closingIntentionally && !this.closed && session.sessionId) {
          this.publishAsync(session, 'exit', msg, { stopReason: session.lastStopReason })
        }
        resolveExit()
      })
      child.once('exit', (code, signal) => {
        this.clearIdleTimer(session)
        const wasInFlight = session.promptInFlight
        session.exited = true
        session.promptInFlight = false
        session.lastExitCode = code
        session.lastSignal = signal
        if (!this.closed && session.sessionId) {
          this.syncTranscriptUsage(session.ctx.assignmentId, session.ctx.generation, session.sessionId)
        }
        const denialDetail = session.lastPermissionDenial ? `; ${session.lastPermissionDenial}` : ''
        const msg = `agy acp 子进程提前退出 (code=${String(code)}, signal=${String(signal)}${denialDetail})${session.stderrTail ? ': ' + session.stderrTail : ''}`
        rejectPendingOnExit(msg)
        if (!wasInFlight && !session.closingIntentionally && !this.closed && session.sessionId) {
          this.publishAsync(session, 'exit', msg, { stopReason: session.lastStopReason })
        }
        resolveExit()
      })

      this.attachProtocolReader(session)

      try {
        await this.sendRequest(
          session,
          'initialize',
          { protocolVersion: 1, clientCapabilities: {} },
          this.handshakeTimeoutMs,
        )
        const workerToken = readFileSync(ctx.workerTokenPath, 'utf8').trim()
        if (!workerToken) {
          throw new Error(`Worker 令牌文件为空: ${ctx.workerTokenPath}`)
        }
        const createdRaw = await this.sendRequest(
          session,
          'session/new',
          {
            cwd: effectiveCwd,
            mcpServers: [{
              type: 'http',
              name: 'super-agent-worker',
              url: ctx.workerMcpUrl,
              headers: [{ name: 'Authorization', value: `Bearer ${workerToken}` }],
            }],
          },
          this.handshakeTimeoutMs,
        )
        const created = asRecord(createdRaw)
        const sessionId = typeof created.sessionId === 'string' && created.sessionId.trim()
          ? created.sessionId.trim()
          : ''
        if (!sessionId) {
          throw new Error('agy acp session/new 未返回有效的 sessionId')
        }
        session.sessionId = sessionId
        const modelsObj = asRecord(created.models)
        const currentModelId = firstNonEmptyString(modelsObj.currentModelId, created.currentModelId) || null
        const modelApply = await this.tryApplyRoleModel(session, sessionId, roleModel, { currentModelId, modelsObj })
        if (this.closed) throw new Error('AgyCliAdapter 已关闭')
        const shouldRetryColdBoot = attempt < maxAttempts && !this.closed && (
          (Boolean(roleModel.model?.trim()) && !modelApply.modelConfirmed && isColdBootModelCatalogError(modelApply.warning ?? ''))
          || (created.models !== undefined && !modelApply.modelConfirmed && (!Array.isArray(modelsObj.availableModels) || modelsObj.availableModels.length === 0) && !currentModelId && isColdBootModelCatalogError(session.stderrTail))
        )
        if (shouldRetryColdBoot) {
          session.closingIntentionally = true
          session.sessionId = ''
          try { child.stdin?.end() } catch {}
          if (session.pgid && session.pgid > 0) {
            try { process.kill(-session.pgid, 'SIGKILL') } catch {}
          }
          await sleep(500)
          if (this.closed) throw new Error('AgyCliAdapter 已关闭')
          continue
        }
        if (modelApply.modelMismatch || (modelApply.requestedModel && !modelApply.modelConfirmed)) {
          throw new Error(
            modelApply.warning
              || (modelApply.modelMismatch
                ? `AGY CLI 模型不匹配: 请求 ${modelApply.requestedModel}，实际 ${modelApply.confirmedModel}`
                : `model_unconfirmed: 无法证明实际模型（请求 ${modelApply.requestedModel}）`),
          )
        }
        this.sessions.set(ctx.assignmentId, session)
        this.startAsyncPrompt(session, buildAgyCliWorkerPrompt(ctx))

        return {
          adapter: this.adapter,
          assignmentId: ctx.assignmentId,
          generation: ctx.generation,
          hostSessionId: sessionId,
          hostTurnId: `turn-${ctx.generation}-1`,
          pgid: session.pgid,
          requestedModel: modelApply.requestedModel,
          resolvedModelId: modelApply.resolvedModelId,
          confirmedModel: modelApply.confirmedModel,
          hostModelName: modelApply.hostModelName,
          modelConfirmed: modelApply.modelConfirmed,
          modelMismatch: modelApply.modelMismatch,
          modelUnconfirmed: modelApply.modelUnconfirmed,
          modelEvidenceSource: modelApply.modelEvidenceSource,
          modelEvidenceAt: modelApply.modelEvidenceAt,
          acpVersion: modelApply.acpVersion,
          modelEvidenceLogPath: modelApply.modelEvidenceLogPath,
          requestedReasoningEffort: modelApply.requestedReasoningEffort,
          confirmedReasoningEffort: modelApply.confirmedReasoningEffort,
          reasoningConfirmed: modelApply.reasoningConfirmed,
          reasoningMismatch: modelApply.reasoningMismatch,
          reasoningEvidenceSource: modelApply.reasoningEvidenceSource,
          ...(modelApply.warning ? { modelWarning: modelApply.warning } : {}),
        }
      } catch (error) {
        this.sessions.delete(ctx.assignmentId)
        try { child.stdin?.end() } catch {}
        if (session.pgid && session.pgid > 0) {
          try { process.kill(-session.pgid, 'SIGKILL') } catch {}
        }
        throw error
      }
    }
    throw new Error('agy acp 冷启动握手失败')
  }

  async deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
    const attemptId = batch[0]?.attemptId ?? 'noop'
    const session = this.sessions.get(handle.assignmentId)
    if (!session || session.exited) {
      return { attemptId, accepted: false, reason: 'AGY CLI 会话已退出或未连接' }
    }
    if (session.promptInFlight) {
      return {
        attemptId,
        accepted: false,
        unavailable: false,
        reason: 'AGY CLI 当前有运行中的 prompt，不支持运行中追加',
      }
    }
    const stdin = session.child.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return { attemptId, accepted: false, reason: 'AGY CLI 会话标准输入已关闭' }
    }
    const mergedText = batch.map(item => formatWorkerInputEnvelope(item, handle)).join('\n\n')
    const nextTurnNum = session.turnSeq + 1
    this.startAsyncPrompt(session, mergedText)
    return {
      attemptId,
      accepted: true,
      hostTurnId: `turn-${handle.generation}-${nextTurnNum}`,
    }
  }

  async requestStop(handle: WorkerHandle, _reason: string): Promise<void> {
    const session = this.sessions.get(handle.assignmentId)
    if (session) {
      session.closingIntentionally = true
      this.clearIdleTimer(session)
    }
    if (session && !session.exited) {
      this.sendNotification(session, 'session/cancel', { sessionId: handle.hostSessionId })
      const cancelDeadline = Date.now() + this.cancelGraceMs
      while (Date.now() < cancelDeadline && !session.exited && session.promptInFlight) {
        await sleep(25)
      }
      try { session.child.stdin?.end() } catch {}
    }

    const pgid = handle.pgid
    if (pgid && pgid > 1 && Number.isSafeInteger(pgid)) {
      const sameOwner = !session || (session.pgid === pgid && session.ctx.generation === handle.generation && session.sessionId === handle.hostSessionId)
      if (sameOwner) {
        try { process.kill(-pgid, 'SIGTERM') } catch {}
        const deadline = Date.now() + this.stopGraceMs
        while (Date.now() < deadline && isPgidAlive(pgid)) {
          await sleep(25)
        }
        if (isPgidAlive(pgid)) {
          try { process.kill(-pgid, 'SIGKILL') } catch {}
          const killDeadline = Date.now() + 300
          while (Date.now() < killDeadline && isPgidAlive(pgid)) {
            await sleep(20)
          }
        }
      }
    }
    try {
      const tagged = await findAssignmentProcessIdsAsync(handle.assignmentId)
      if (tagged.length > 0) {
        for (const pid of tagged) {
          try { process.kill(pid, 'SIGTERM') } catch {}
        }
        const tagDeadline = Date.now() + this.stopGraceMs
        let remaining = tagged
        while (Date.now() < tagDeadline) {
          remaining = await findAssignmentProcessIdsAsync(handle.assignmentId)
          if (remaining.length === 0) break
          await sleep(30)
        }
        if (remaining.length > 0) {
          for (const pid of remaining) {
            try { process.kill(pid, 'SIGKILL') } catch {}
          }
          const killTagDeadline = Date.now() + 300
          while (Date.now() < killTagDeadline) {
            if ((await findAssignmentProcessIdsAsync(handle.assignmentId)).length === 0) break
            await sleep(20)
          }
        }
      }
    } catch {}
    this.syncTranscriptUsage(handle.assignmentId, handle.generation, handle.hostSessionId)
  }

  private async inspectGroup(handle: WorkerHandle, waitForUsage: boolean): Promise<QuiescenceState> {
    const pgid = handle.pgid
    const session = this.sessions.get(handle.assignmentId)
    if (session && (session.pgid !== pgid
        || session.ctx.generation !== handle.generation || session.sessionId !== handle.hostSessionId)) {
      if (session.pgid && session.pgid > 1 && Number.isSafeInteger(session.pgid) && isPgidAlive(session.pgid)) {
        return { quiescent: false, reason: '进程组仍存在未退出的子进程', remainingPids: listPgidPids(session.pgid) }
      }
      if (pgid && pgid > 1 && Number.isSafeInteger(pgid) && isPgidAlive(pgid)) {
        return { quiescent: false, reason: '进程组仍存在未退出的子进程', remainingPids: listPgidPids(pgid) }
      }
      return { quiescent: false, unknown: true, conflict: true, reason: 'AGY 执行进程组或会话归属不符' }
    }
    if (!pgid || pgid <= 1 || !Number.isSafeInteger(pgid)) {
      return { quiescent: false, unknown: true, reason: '缺少有效的 AGY 执行进程组' }
    }
    if (isPgidAlive(pgid)) {
      return { quiescent: false, reason: '进程组仍存在未退出的子进程', remainingPids: listPgidPids(pgid) }
    }
    try {
      const taggedRemaining = await findAssignmentProcessIdsAsync(handle.assignmentId)
      if (taggedRemaining.length > 0) {
        return { quiescent: false, reason: '仍存在带 SA_ASSIGNMENT_ID 标签的未退出子进程', remainingPids: taggedRemaining }
      }
    } catch {}
    if (!this.syncTranscriptUsage(handle.assignmentId, handle.generation, handle.hostSessionId) && waitForUsage) {
      await sleep(150)
      this.syncTranscriptUsage(handle.assignmentId, handle.generation, handle.hostSessionId)
    }
    if (this.sessions.get(handle.assignmentId) === session) this.sessions.delete(handle.assignmentId)
    return {quiescent:true}
  }

  async probeQuiescenceOnce(handle: WorkerHandle): Promise<QuiescenceState> {
    return this.inspectGroup(handle, false)
  }

  async confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState> {
    const session = this.sessions.get(handle.assignmentId)
    if (session && this.verifyingCheck?.(handle.assignmentId) === true) {
      session.closingIntentionally = true
      if (!session.exited) {
        this.clearIdleTimer(session)
        try { session.child.stdin?.end() } catch {}
        if (session.child.pid && session.child.pid > 0) {
          try { process.kill(session.child.pid, 'SIGTERM') } catch {}
        }
      }
      const waitMs = session.exited ? Math.min(this.stopGraceMs, 1_000) : this.stopGraceMs
      const deadline = Date.now() + waitMs
      while (Date.now() < deadline) {
        const pgidDone = !handle.pgid || handle.pgid <= 1 || !isPgidAlive(handle.pgid)
        if (session.exited && pgidDone) break
        await sleep(25)
      }
    }

    return this.inspectGroup(handle, true)
  }

  private resolveTranscriptPath(hostSessionId: string): string | null {
    const sid = hostSessionId.trim()
    if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..') || sid.includes('\0')) {
      return null
    }
    for (const brainDir of this.resolveBrainDirCandidates()) {
      const transcriptPath = join(brainDir, sid, '.system_generated', 'logs', 'transcript.jsonl')
      if (existsSync(transcriptPath)) return transcriptPath
    }
    return null
  }

  checkInputInHistory(
    handle: WorkerHandle,
    input: WorkerInput,
  ): 'found' | 'missing' | 'unknown' {
    const transcriptPath = this.resolveTranscriptPath(handle.hostSessionId)
    if (!transcriptPath) return 'unknown'
    const extractTextBlocks = (value: unknown): string[] => {
      if (typeof value === 'string') return value ? [value] : []
      if (Array.isArray(value)) {
        const blocks: string[] = []
        for (const item of value) {
          if (typeof item === 'string' && item.length > 0) blocks.push(item)
          else if (typeof item === 'object' && item !== null) {
            const rec = item as Record<string, unknown>
            if (typeof rec.text === 'string' && rec.text.length > 0) blocks.push(rec.text)
          }
        }
        return blocks
      }
      if (typeof value === 'object' && value !== null) {
        const rec = value as Record<string, unknown>
        if (typeof rec.text === 'string' && rec.text.length > 0) return [rec.text]
      }
      return []
    }
    const extractTrustedAgyUserInput = (parsed: unknown): { readonly blocks: readonly string[]; readonly truncated: boolean } | null => {
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
      const obj = parsed as Record<string, unknown>
      const rawType = typeof obj.type === 'string' ? obj.type.toUpperCase() : ''
      const isTruncated = obj.truncated === true
        || (Array.isArray(obj.truncated_fields) && obj.truncated_fields.some(f => String(f).toLowerCase() === 'content'))
      if (rawType) {
        if (rawType !== 'USER_INPUT') return null
        if (isTruncated) return { blocks: [], truncated: true }
        return { blocks: extractTextBlocks(obj.content), truncated: false }
      }
      if (obj.role === 'user') {
        if (isTruncated) return { blocks: [], truncated: true }
        const textBlocks = extractTextBlocks(obj.text)
        return { blocks: textBlocks.length > 0 ? textBlocks : extractTextBlocks(obj.content), truncated: false }
      }
      return null
    }
    let fd: number | undefined
    let raw = ''
    let mtimeMs = 0
    let truncated = false
    try {
      fd = openSync(transcriptPath, 'r')
      const stat = fstatSync(fd)
      const size = stat.size
      mtimeMs = stat.mtimeMs
      const start = Math.max(0, size - 1024 * 1024)
      truncated = start > 0
      const len = size - start
      const bytes = Buffer.alloc(len)
      raw = bytes.toString('utf8', 0, readSync(fd, bytes, 0, len, start))
    } catch {
      return 'unknown'
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch {}
      }
    }
    const lines = raw.split('\n')
    if (truncated) lines.shift()
    let corruptedLines = 0
    let sawTruncatedUserInput = false
    const blocks: string[] = []
    for (const line of lines) {
      if (!line.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        corruptedLines++
        continue
      }
      const entry = extractTrustedAgyUserInput(parsed)
      if (!entry) continue
      if (entry.truncated) {
        sawTruncatedUserInput = true
        continue
      }
      for (const block of entry.blocks) {
        if (block) blocks.push(block)
      }
    }
    return evaluateHostInputHistory(
      {
        blocks,
        frameDelimiters: ['\n\n'],
        truncated: truncated || sawTruncatedUserInput,
        corruptedLines,
        historyMtimeMs: mtimeMs,
      },
      input,
      handle,
    )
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
    const active = this.sessions.get(handle.assignmentId)
    if (active && !active.exited && active.promptInFlight) {
      return null
    }
    const transcriptPath = this.resolveTranscriptPath(handle.hostSessionId)
    if (!transcriptPath) return null
    let raw = ''
    try {
      raw = readFileSync(transcriptPath, 'utf8')
    } catch {
      return null
    }
    const lines = raw.split('\n')
    let lastReply = ''
    let sawTrailingStepFailure = false
    let pendingSubagentReply = false
    let transcriptStopReason: string | null = null
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let row: Record<string, unknown>
      try {
        row = asRecord(JSON.parse(trimmed))
      } catch {
        continue
      }
      const rawStop = firstNonEmptyString(row.stopReason, row.stop_reason, asRecord(row.result).stopReason)
      if (rawStop) transcriptStopReason = rawStop
      const rowType = typeof row.type === 'string' ? row.type.toUpperCase() : ''
      const rowSource = typeof row.source === 'string' ? row.source.toUpperCase() : ''
      const rowStatus = typeof row.status === 'string' ? row.status.toUpperCase() : ''
      const isFailedStep = rowStatus === 'ERROR' || rowStatus === 'CANCELED' || rowStatus === 'CANCELLED'
      if (rowType === 'SYSTEM_MESSAGE') {
        pendingSubagentReply = false
        continue
      }
      if (rowType === 'GENERIC') {
        if (isFailedStep) sawTrailingStepFailure = true
        const genericText = firstNonEmptyString(row.content, row.text)
        if (genericText.includes('Created the following subagent:')) {
          pendingSubagentReply = true
        }
        continue
      }
      if (rowType !== 'PLANNER_RESPONSE' && (rowType || rowSource !== 'MODEL')) continue
      if (isFailedStep) {
        sawTrailingStepFailure = true
        continue
      }
      const text = firstNonEmptyString(row.content, row.text, asRecord(row.message).content)
      if (text) {
        lastReply = text
        sawTrailingStepFailure = false
      }
    }
    if (!lastReply) return null
    const stopReason = active?.lastStopReason ?? transcriptStopReason
    const exitCode = active?.exited ? active.lastExitCode : null
    const incompleteByStop = Boolean(stopReason && stopReason !== 'end_turn')
    const incompleteByExit = Boolean(exitCode !== null && exitCode !== 0 && stopReason !== 'end_turn')
    const requirementsVersion = handle.requirementsVersion ?? 1
    if (incompleteByStop || incompleteByExit || sawTrailingStepFailure || pendingSubagentReply) {
      return {
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        requirementsVersion,
        threadId: handle.hostSessionId,
        turnId: handle.hostTurnId ?? null,
        summary: lastReply,
        accepted: false,
        evidence: [{
          source: 'agy.transcript.planner_response',
          threadId: handle.hostSessionId,
          incomplete: true,
          ...(stopReason ? { stopReason } : {}),
          ...(exitCode !== null ? { exitCode } : {}),
          recovered: true,
        }],
      }
    }
    return {
      assignmentId: handle.assignmentId,
      generation: handle.generation,
      requirementsVersion,
      threadId: handle.hostSessionId,
      turnId: handle.hostTurnId ?? null,
      summary: lastReply,
      accepted: true,
      evidence: [{ source: 'agy.transcript.planner_response', threadId: handle.hostSessionId, recovered: true }],
    }
  }

  async resumeSession(handle: WorkerHandle): Promise<{ readonly resumed: boolean; readonly reason?: string }> {
    const existing = this.sessions.get(handle.assignmentId)
    if (existing && !existing.exited && existing.sessionId === handle.hostSessionId) {
      return { resumed: true }
    }
    const sid = handle.hostSessionId.trim()
    if (!sid) {
      return { resumed: false, reason: '缺少 hostSessionId，无法恢复 AGY CLI 会话' }
    }
    const env: NodeJS.ProcessEnv = { ...process.env }
    stripInheritedHostEnv(env)
    env.HOME = this.effectiveHome
    const child = spawn(this.agyBin, this.resolveSpawnArgs(), {
      cwd: process.cwd(),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    })
    let resolveExit!: () => void
    const exitPromise = new Promise<void>(resolve => { resolveExit = resolve })
    const session: ManagedAgyCliSession = {
      child,
      pgid: child.pid ?? null,
      ctx: {
        ticketId: '',
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        launchAttemptId: '',
        role: 'worker',
        accessMode: 'live_read',
        repoCommonDir: process.cwd(),
        workspaceDir: process.cwd(),
        instructions: '',
        workerMcpUrl: '',
        workerTokenPath: '',
      },
      sessionId: sid,
      turnSeq: 0,
      promptInFlight: false,
      exited: false,
      exitPromise,
      pendingRequests: new Map(),
      nextRpcId: 0,
      stderrTail: '',
      chunkTail: '',
      protocolUsageReported: false,
      quotaWarning: null,
      quotaReported: false,
      requestedModel: handle.requestedModel ?? null,
      resolvedModelId: handle.resolvedModelId ?? null,
      confirmedModel: handle.confirmedModel ?? null,
      hostModelName: handle.hostModelName ?? null,
      modelApplied: handle.modelConfirmed ?? false,
      modelConfirmed: handle.modelConfirmed ?? false,
      modelMismatch: handle.modelMismatch ?? false,
      modelUnconfirmed: handle.modelUnconfirmed ?? false,
      modelEvidenceSource: handle.modelEvidenceSource ?? null,
      modelEvidenceAt: handle.modelEvidenceAt ?? null,
      acpVersion: handle.acpVersion ?? null,
      modelEvidenceLogPath: handle.modelEvidenceLogPath ?? null,
      observedModelConfig: null,
      archivedTurnUsage: null,
      activeTurnUsage: null,
      reasoningApplied: true,
      expectedModelName: handle.hostModelName ?? null,
      modelsObj: {},
      lastStopReason: null,
      lastExitCode: null,
      lastSignal: null,
      lastPermissionDenial: null,
      recoveryNudgesUsed: 0,
      closingIntentionally: false,
    }
    const cleanup = () => {
      try { child.stdin?.end() } catch {}
      if (session.pgid && session.pgid > 0) {
        try { process.kill(-session.pgid, 'SIGKILL') } catch {}
      }
    }
    child.once('error', () => { session.exited = true; resolveExit() })
    child.once('exit', () => { session.exited = true; resolveExit() })
    this.attachProtocolReader(session)
    try {
      await this.sendRequest(session, 'initialize', { protocolVersion: 1, clientCapabilities: {} }, this.handshakeTimeoutMs)
      try {
        await this.sendRequest(session, 'session/resume', { sessionId: sid }, this.handshakeTimeoutMs)
      } catch {
        await this.sendRequest(session, 'session/load', { sessionId: sid }, this.handshakeTimeoutMs)
      }
      this.sessions.set(handle.assignmentId, session)
      return { resumed: true }
    } catch (error) {
      cleanup()
      return { resumed: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }
}
