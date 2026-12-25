/** @author Pjh */
import { spawn, type ChildProcess } from 'node:child_process'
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
  type OrchestratorModelProof,
  type QuiescenceProbeOptions,
  type QuiescenceState,
  type ReasoningEffort,
  type ResolvedOrchestratorSnapshot,
  type RoleModel,
  type TokenUsageSummary,
  type WorkerAsyncEvent,
  type WorkerHandle,
  type WorkerInput,
} from '../contracts.ts'
import { evaluateHostInputHistory } from '../input-evidence.ts'
import {
  assertModelAndEffortConsistent,
  extractModelConfigFromOptions,
  extractModelConfigFromUpdate,
  isAgyOrchestratorModel,
  type AgyObservedModelConfig,
} from '../model-evidence.ts'
import {
  applyAgySessionModel,
  evaluateAgyRuntimeEvidence,
} from '../model-proof.ts'
import {
  ensureIsolatedAgyGeminiDir,
  ensureIsolatedAgyWorkerGeminiDir, resolveWorkerBrainTarget,
  type SuperAgentPaths,
} from '../paths.ts'
import {
  evaluateAgyWorkerPermission,
  isReadOnlyPermissionAllowed,
  isScopedLocalWorktreeCommandAllowed,
  isScopedReadOnlyWorkspaceCommandAllowed,
  parsePermissionOptions,
  selectPermissionOutcome,
} from '../workspace-guard.ts'
import { readAgySessionTreeUsage, readAgyTranscriptModelEvidence } from './agy-transcript.ts'
import {
  findAssignmentProcessIdsAsync,
  isProcessGroupAlive,
  listProcessGroupPids,
} from './process-group.ts'
import {
  SANDBOX_EXEC_PATH,
  buildSeatbeltProfile,
  spawnWithSeatbelt,
  type SeatbeltProfile,
} from './seatbelt.ts'

export {
  isReadOnlyPermissionAllowed,
  isScopedLocalWorktreeCommandAllowed,
  isScopedReadOnlyWorkspaceCommandAllowed,
}

export const DEFAULT_AGY_CLI_ARGS = [
  'acp',
  '--stdio',
  '--dangerously-skip-permissions',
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
  readonly attentionBridge?: AgyCliAttentionBridge
  readonly onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  readonly onAsyncError?: (info: AgyCliAsyncError) => void
  readonly onAsyncEvent?: (event: WorkerAsyncEvent) => void
  readonly useSeatbelt?: boolean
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
  steerCancelRequested: boolean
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
  isolatedGeminiDir: string | null
  seatbeltProfile: SeatbeltProfile | null
  orchestratorConfig: ResolvedOrchestratorSnapshot | null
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
  consecutivePermissionDenials: number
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

const UNSAFE_SESSION_ID_PATTERN = /[\s"'`$&|;<>\\\u0000-\u001f\u007f]/

export interface ExtractedReportDraft {
  readonly accepted: boolean
  readonly summary: string
  readonly evidence?: readonly unknown[]
  readonly requirementsVersion?: number
  readonly deniedReason?: string | null
}

function unwrapTranscriptString(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed.trim()
    } catch {}
  }
  return trimmed
}

function unwrapTranscriptObject(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
        if (typeof parsed === 'string') {
          const nested = JSON.parse(parsed)
          if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
            return nested as Record<string, unknown>
          }
        }
      } catch {}
    }
  }
  return {}
}

export function extractLatestReportDraftFromTranscript(
  brainDirs: readonly string[],
  hostSessionId: string,
): ExtractedReportDraft | null {
  const sid = hostSessionId.trim()
  if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..') || sid.includes('\0')) {
    return null
  }
  for (const brainDir of brainDirs) {
    const logsDir = join(brainDir, sid, '.system_generated', 'logs')
    for (const fileName of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const transcriptPath = join(logsDir, fileName)
      if (!existsSync(transcriptPath)) continue
      let raw: string
      try {
        raw = readFileSync(transcriptPath, 'utf8')
      } catch {
        continue
      }
      let lastDraft: ExtractedReportDraft | null = null
      let lastDenied: string | null = null
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed || !trimmed.includes('sa_worker_report')) continue
        let row: Record<string, unknown>
        try {
          row = asRecord(JSON.parse(trimmed))
        } catch {
          continue
        }
        const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : []
        for (const tc of toolCalls) {
          const call = asRecord(tc)
          const name = unwrapTranscriptString(firstNonEmptyString(call.name, call.tool_name))
          const args = unwrapTranscriptObject(call.args ?? call.arguments ?? call.input)
          const innerTool = unwrapTranscriptString(firstNonEmptyString(args.ToolName, args.toolName, args.tool_name))
          const isReportCall = name.includes('sa_worker_report') || innerTool === 'sa_worker_report'
          if (!isReportCall) continue
          const payload = innerTool === 'sa_worker_report'
            ? unwrapTranscriptObject(args.Arguments ?? args.arguments)
            : args
          const summary = typeof payload.summary === 'string' ? payload.summary.trim() : ''
          if (!summary) continue
          const accepted = payload.accepted !== false
          const evidence = Array.isArray(payload.evidence) ? payload.evidence : undefined
          const reqVer = typeof payload.requirementsVersion === 'number' && Number.isSafeInteger(payload.requirementsVersion) && payload.requirementsVersion > 0
            ? payload.requirementsVersion
            : undefined
          lastDraft = {
            accepted,
            summary,
            ...(evidence ? { evidence } : {}),
            ...(reqVer !== undefined ? { requirementsVersion: reqVer } : {}),
          }
        }
        const content = typeof row.content === 'string' ? row.content : ''
        const statusUpper = typeof row.status === 'string' ? row.status.toUpperCase() : ''
        const hasErrorFlag = statusUpper === 'ERROR' || statusUpper === 'FAILED' || Boolean(row.error)
        if (content && content.includes('sa_worker_report') && (hasErrorFlag || /denied|rejected|禁止/i.test(content))) {
          lastDenied = content.slice(0, 400)
        }
      }
      if (lastDraft) {
        return lastDenied ? { ...lastDraft, deniedReason: lastDenied } : lastDraft
      }
    }
  }
  return null
}

export function buildAgyCliResumeCommand(hostSessionId: string): string {
  if (typeof hostSessionId !== 'string' || !hostSessionId || UNSAFE_SESSION_ID_PATTERN.test(hostSessionId)) {
    throw new Error('无效的 hostSessionId：必须非空且不得包含空白、控制字符或 Shell 元字符')
  }
  return `agy --conversation ${hostSessionId}`
}

export function buildAgyCliWorkerPrompt(ctx: LaunchContext, options?: { readonly useSeatbelt?: boolean }): string {
  const noWs = isNoWorkspace(ctx.workspaceDir)
  const seatbeltActive = options?.useSeatbelt === true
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
          ? '- 当前为无目录只读模式（sa:no-workspace，accessMode=live_read），禁止修改任何本地文件，完成后调用 sa_worker_report 提交结果。'
          : seatbeltActive
            ? '- 当前为只读模式（accessMode=live_read），工作区写入与凭据访问已由 OS 内核沙箱强制隔离；当前在授权范围内以 Turbo 全自动权限自由运行只读检查命令，仅在需求歧义或需人工决策时调用 sa_worker_attention，完成后调用 sa_worker_report 提交完整结果。'
            : '- 当前为只读模式（accessMode=live_read），受工作区隔离与凭据护栏约束；当前在授权范围内以 Turbo 全自动权限自由运行只读检查命令，仅在需求歧义或需人工决策时调用 sa_worker_attention，完成后调用 sa_worker_report 提交完整结果。',
      ]
    : [
        seatbeltActive
          ? '- 当前为写模式（accessMode=write），工作区写入（含 .git/hooks 保护）与凭据隔离已由 OS 内核沙箱强制执行；当前在授权目录与私有 TMPDIR 内以 Turbo 全自动权限执行（无需规避管道、重定向或常用开发命令）。若处于 Git 工作树，调用 sa_worker_report 前必须精确 git add 修改文件并完成本地 git commit（严禁 git add -A 与 git push；合入主分支或创建 PR 由 Coordinator 负责），summary 建议采用「1 句结论 + - 要点列表」。'
          : '- 当前为写模式（accessMode=write），受独立 worktree 工作区隔离与凭据护栏约束；当前在授权目录内以 Turbo 全自动权限执行（优先使用内置读写/搜索工具与 && 串联的简单命令；若触发权限询问，含管道/重定向/子命令替换的命令会被兜底策略拒绝）。若处于 Git 工作树，调用 sa_worker_report 前必须精确 git add 修改文件并完成本地 git commit（严禁 git add -A 与 git push；合入主分支或创建 PR 由 Coordinator 负责），summary 建议采用「1 句结论 + - 要点列表」。',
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
    '- 长任务或多文件审计在阶段完成或每 2–3 分钟调用 sa_worker_progress 上报检查点。',
    ctx.allowSubagents === true
      ? '- 本工单已按用户要求显式授权子代理（allowSubagents=true）：可按需调用 invoke_subagent / define_subagent / manage_subagents 协作，但必须等待所有子代理结束并清理后再调用 sa_worker_report；严禁越权触碰敏感路径。'
      : '- 禁止调用 invoke_subagent、define_subagent、run_workflow 或 swarm 委派子代理（会导致当前执行轮在子代理返回前提前结束）；所有目录检查、文件读写、测试与 sa_worker_report 必须在当前会话内直接完成。',
    ...modeRules,
    '- 你是受 Coordinator 调度的后台 Worker，严禁调用 /mcp 的 Router 控制工具（如 sa_submit、sa_follow、sa_control）以防递归拆单。',
    `- 请通过已挂载的 super-agent-worker MCP 工具向 ${ctx.workerMcpUrl} 上报（无需先读 schema）：sa_worker_progress({ checkpoint, evidence? })、sa_worker_attention({ kind: "question"|"approval", prompt, options? })、sa_worker_report({ summary, accepted: boolean, requirementsVersion, evidence? })。`,
    '',
    '[工作区边界]',
    workspaceSection,
    '',
    '[工单指令]',
    ctx.instructions,
  ].join('\n')
}

function firstNonEmptyString(...candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }
  return ''
}

export class AgyCliAdapter implements HostWorkerAdapter {
  readonly adapter = 'agy-cli' as const
  readonly capabilities: ExecutorCapabilities
  private readonly sessions = new Map<string, ManagedAgyCliSession>()
  private readonly agyBin: string
  private readonly baseArgs: readonly string[]
  private readonly usesDefaultBaseArgs: boolean
  private readonly useSeatbelt: boolean
  private readonly seatbeltActive: boolean
  private readonly explicitTranscriptBrainDir: boolean
  private readonly handshakeTimeoutMs: number
  private readonly cancelGraceMs: number
  private readonly stopGraceMs: number
  private readonly idleKeepAliveMs: number
  private readonly effectiveHome: string
  private readonly transcriptBrainDir: string
  private attentionBridge?: AgyCliAttentionBridge
  private onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  private onAsyncError?: (info: AgyCliAsyncError) => void
  private onAsyncEvent?: (event: WorkerAsyncEvent) => void
  private readonly promptTimeoutMs: number
  private closed = false

  constructor(private readonly options: AgyCliAdapterOptions) {
    this.agyBin = options.agyBin ?? 'agy'
    this.usesDefaultBaseArgs = !options.baseArgs
    this.useSeatbelt = options.useSeatbelt ?? false
    this.seatbeltActive = this.usesDefaultBaseArgs && this.useSeatbelt && process.platform === 'darwin' && existsSync(SANDBOX_EXEC_PATH)
    this.capabilities = { canSteerInFlight: false, canDeliverWhenIdle: true, canStopHard: true, canResume: true, canCollectMissedResult: true, supportsAttentionBridge: true, isolation: this.seatbeltActive ? 'seatbelt' : 'process_group', canEnforceReadOnly: true }
    this.baseArgs = options.baseArgs ? [...options.baseArgs] : [...DEFAULT_AGY_CLI_ARGS]
    validateRelativeDirFlags(this.baseArgs)
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000
    this.cancelGraceMs = options.cancelGraceMs ?? 300
    this.stopGraceMs = options.stopGraceMs ?? 4_000
    this.idleKeepAliveMs = options.idleKeepAliveMs ?? 90_000
    this.effectiveHome = options.homeEnvDir ?? (process.env.HOME?.trim() || homedir())
    this.explicitTranscriptBrainDir = Boolean(options.transcriptBrainDir?.trim())
    this.transcriptBrainDir = options.transcriptBrainDir?.trim() || join(this.effectiveHome, '.gemini', 'antigravity-cli', 'brain')
    this.attentionBridge = options.attentionBridge
    this.onTokenUsage = options.onTokenUsage
    this.onAsyncError = options.onAsyncError
    this.onAsyncEvent = options.onAsyncEvent
    this.promptTimeoutMs = options.promptTimeoutMs ?? 0
  }

  getSeatbeltProfile(assignmentId: string): SeatbeltProfile | undefined {
    return this.sessions.get(assignmentId)?.seatbeltProfile ?? undefined
  }

  hasExplicitAttentionBridge(): boolean {
    return this.attentionBridge !== undefined
  }

  setAttentionBridge(bridge: AgyCliAttentionBridge): void {
    this.attentionBridge = bridge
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

  private async handlePermissionRequest(
    session: ManagedAgyCliSession,
    rpcId: string | number | null,
    params: Record<string, unknown>,
  ): Promise<void> {
    const options = parsePermissionOptions(params.options)
    const verdict = evaluateAgyWorkerPermission({
      params,
      workspaceDir: session.ctx.workspaceDir,
      accessMode: session.ctx.accessMode,
      gitDeliveryMode: session.ctx.gitDeliveryMode ?? 'local_only',
      allowSubagents: session.ctx.allowSubagents === true,
      workerTokenPath: session.ctx.workerTokenPath,
      paths: this.options.paths,
      effectiveHome: this.effectiveHome,
      hasAttentionBridge: Boolean(this.attentionBridge),
      sandboxedTurbo: Boolean(session.seatbeltProfile),
    })
    let allow = false
    if (verdict.decision === 'allow') {
      allow = true
      session.consecutivePermissionDenials = 0
    } else if (verdict.decision === 'ask_attention' && this.attentionBridge) {
      try {
        const decision = await this.attentionBridge({
          ticketId: session.ctx.ticketId,
          assignmentId: session.ctx.assignmentId,
          generation: session.ctx.generation,
          kind: 'approval',
          prompt: verdict.prompt,
          options: [...verdict.optionIds],
        })
        allow = decision.allow === true
      } catch {
        allow = false
      }
      if (allow) session.consecutivePermissionDenials = 0
      else session.lastPermissionDenial = verdict.denialSummary
    } else if (verdict.decision === 'deny') {
      session.lastPermissionDenial = verdict.denialSummary
      session.consecutivePermissionDenials += 1
    }
    const result = selectPermissionOutcome(options, allow)
    try { this.writeJsonRpc(session, { jsonrpc: '2.0', id: rpcId, result }) } catch {}
    if (!allow && verdict.decision === 'deny' && session.consecutivePermissionDenials >= 3 && !session.closingIntentionally) {
      this.sendNotification(session, 'session/cancel', { sessionId: session.sessionId })
      this.publishAsync(session, 'error', `连续 ${session.consecutivePermissionDenials} 次权限硬拒绝（${verdict.denialSummary}），已实时中止执行`, { stopReason: session.lastStopReason })
    }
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

  private resolveSpawnArgs(overrideGeminiDir?: string | null): string[] {
    if (!this.usesDefaultBaseArgs) return [...this.baseArgs]
    const isolatedGeminiDir = overrideGeminiDir || ensureIsolatedAgyGeminiDir(this.options.paths.homeDir)
    return ['acp', '--stdio', '--dangerously-skip-permissions', '--gemini-dir', isolatedGeminiDir, '--app-data-dir', 'antigravity-cli']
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
    readonly orchestratorProof?: OrchestratorModelProof | null
    readonly reason?: string
  } {
    const requestedModel = handle.requestedModel?.trim() || null
    const requestedEffort = handle.requestedReasoningEffort ?? null
    const session = this.sessions.get(handle.assignmentId)
    const trEv = (requestedModel || requestedEffort)
      ? this.readRuntimeModelEvidence(handle.hostSessionId, handle.startedAt ?? null)
      : null
    const verdict = evaluateAgyRuntimeEvidence({
      transcript: trEv,
      requestedModel,
      resolvedModelId: session?.resolvedModelId ?? handle.resolvedModelId ?? null,
      expectedModelName: session?.expectedModelName ?? null,
      hostModelName: handle.hostModelName ?? null,
      modelsObj: session?.modelsObj ?? {},
      requestedReasoningEffort: requestedEffort,
      priorConfirmedModel: handle.confirmedModel ?? null,
      priorConfirmedEffort: handle.confirmedReasoningEffort ?? null,
      priorModelMismatch: handle.modelMismatch === true,
      priorReasoningConfirmed: handle.reasoningConfirmed,
      priorReasoningMismatch: handle.reasoningMismatch,
      priorEvidenceSource: handle.modelEvidenceSource ?? null,
      priorEvidenceAt: handle.modelEvidenceAt ?? null,
      requireRuntimeEffortProof: true,
      orchestratorConfig: handle.orchestratorConfig ?? session?.orchestratorConfig ?? null,
    })
    return verdict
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

  private resolveAgyLogDirCandidates(isolatedGeminiDir?: string | null): string[] {
    const workerLog = isolatedGeminiDir ? join(isolatedGeminiDir, 'antigravity-cli', 'log') : null
    const isolatedLog = join(this.options.paths.homeDir, 'agy-gemini', 'antigravity-cli', 'log')
    const defaultLog = join(this.effectiveHome, '.gemini', 'antigravity-cli', 'log')
    const list = [workerLog, isolatedLog, defaultLog].filter((v): v is string => Boolean(v))
    return [...new Set(list)]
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
    const modelsObj = newSessionMeta?.modelsObj ?? {}
    session.modelsObj = modelsObj
    const applied = await applyAgySessionModel({
      sessionId,
      roleModel,
      currentModelId: newSessionMeta?.currentModelId ?? null,
      modelsObj,
      logDirCandidates: this.resolveAgyLogDirCandidates(session.isolatedGeminiDir),
      pid: session.child.pid ?? null,
      rethrow429: true,
      port: {
        sendRpc: (method, params) => this.sendRequest(session, method, params, this.handshakeTimeoutMs),
        getObservedConfig: () => session.observedModelConfig,
        resetObservedConfig: () => { session.observedModelConfig = null },
      },
    })
    session.expectedModelName = applied.expectedModelName
    session.requestedModel = applied.requestedModel
    session.resolvedModelId = applied.resolvedModelId
    session.confirmedModel = applied.confirmedModel
    session.hostModelName = applied.hostModelName
    session.modelApplied = applied.modelApplied
    session.modelConfirmed = applied.modelConfirmed
    session.modelMismatch = applied.modelMismatch
    session.modelUnconfirmed = applied.modelUnconfirmed
    session.modelEvidenceSource = applied.modelEvidenceSource
    session.modelEvidenceAt = applied.modelEvidenceAt
    session.acpVersion = applied.acpVersion
    session.modelEvidenceLogPath = applied.modelEvidenceLogPath
    session.reasoningApplied = applied.reasoningApplied
    return {
      requestedModel: applied.requestedModel,
      resolvedModelId: applied.resolvedModelId,
      confirmedModel: applied.confirmedModel,
      hostModelName: applied.hostModelName,
      modelApplied: applied.modelApplied,
      modelConfirmed: applied.modelConfirmed,
      modelMismatch: applied.modelMismatch,
      modelUnconfirmed: applied.modelUnconfirmed,
      modelEvidenceSource: applied.modelEvidenceSource,
      modelEvidenceAt: applied.modelEvidenceAt,
      acpVersion: applied.acpVersion,
      modelEvidenceLogPath: applied.modelEvidenceLogPath,
      requestedReasoningEffort: applied.requestedReasoningEffort,
      confirmedReasoningEffort: applied.confirmedReasoningEffort,
      reasoningConfirmed: applied.reasoningConfirmed,
      reasoningMismatch: applied.reasoningMismatch,
      reasoningApplied: applied.reasoningApplied,
      reasoningEvidenceSource: applied.reasoningEvidenceSource,
      ...(applied.warning ? { warning: applied.warning } : {}),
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
    session.consecutivePermissionDenials = 0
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
            orchestratorConfig: session.orchestratorConfig,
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
        if (session.steerCancelRequested && !session.exited && !session.closingIntentionally) {
          session.steerCancelRequested = false
          this.armIdleTimer(session)
          this.publishAsync(session, 'idle', 'AGY CLI 已中断旧执行轮并空闲，等待投递新要求', {
            model: session.confirmedModel ?? session.requestedModel,
            stopReason,
          })
          return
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
      if (session.steerCancelRequested && !session.exited && !session.closingIntentionally) {
        session.steerCancelRequested = false
        this.armIdleTimer(session)
        this.publishAsync(session, 'idle', 'AGY CLI 已中断旧执行轮并空闲，等待投递新要求', {
          model: session.confirmedModel ?? session.requestedModel,
        })
        return
      }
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

    const safeId = ctx.assignmentId.replace(/[^A-Za-z0-9._-]/g, '_')
    const assignmentTmpDir = join(this.options.paths.homeDir, 'tmp', `${safeId}-g${ctx.generation}`)
    mkdirSync(assignmentTmpDir, { recursive: true, mode: 0o700 })
    env.TMPDIR = assignmentTmpDir
    env.TMP = assignmentTmpDir
    env.TEMP = assignmentTmpDir

    const maxAttempts = 3
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.closed) throw new Error('AgyCliAdapter 已关闭')
      const { child, workerGeminiDir, seatbeltProfile } = this.spawnManagedChild({
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        accessMode: ctx.accessMode,
        workspaceDir: effectiveCwd,
        repoCommonDir: noWorkspace ? undefined : ctx.repoCommonDir,
        workerTokenPath: ctx.workerTokenPath,
        model: roleModel.model,
        resolvedOrchestrator: roleModel.resolvedOrchestrator ?? null,
        env,
        noWorkspace,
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
        steerCancelRequested: false,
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
        isolatedGeminiDir: workerGeminiDir,
        seatbeltProfile,
        orchestratorConfig: roleModel.resolvedOrchestrator ?? null,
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
        consecutivePermissionDenials: 0,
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
        this.startAsyncPrompt(session, buildAgyCliWorkerPrompt(ctx, { useSeatbelt: this.seatbeltActive }))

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
          ...(session.orchestratorConfig ? { orchestratorConfig: session.orchestratorConfig } : {}),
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
      const hasFollow = batch.some(item => item.kind === 'follow')
      if (hasFollow && !session.steerCancelRequested && !session.closingIntentionally) {
        session.steerCancelRequested = true
        this.sendNotification(session, 'session/cancel', { sessionId: handle.hostSessionId })
        return {
          attemptId,
          accepted: false,
          unavailable: false,
          reason: 'AGY CLI 已请求中断旧执行轮，待静默后立即投递新要求',
        }
      }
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
        while (Date.now() < deadline && isProcessGroupAlive(pgid)) {
          await sleep(25)
        }
        if (isProcessGroupAlive(pgid)) {
          try { process.kill(-pgid, 'SIGKILL') } catch {}
          const killDeadline = Date.now() + 300
          while (Date.now() < killDeadline && isProcessGroupAlive(pgid)) {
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
      if (session.pgid && session.pgid > 1 && Number.isSafeInteger(session.pgid) && isProcessGroupAlive(session.pgid)) {
        return { quiescent: false, reason: '进程组仍存在未退出的子进程', remainingPids: listProcessGroupPids(session.pgid) }
      }
      if (pgid && pgid > 1 && Number.isSafeInteger(pgid) && isProcessGroupAlive(pgid)) {
        return { quiescent: false, reason: '进程组仍存在未退出的子进程', remainingPids: listProcessGroupPids(pgid) }
      }
      return { quiescent: false, unknown: true, conflict: true, reason: 'AGY 执行进程组或会话归属不符' }
    }
    if (!pgid || pgid <= 1 || !Number.isSafeInteger(pgid)) {
      return { quiescent: false, unknown: true, reason: '缺少有效的 AGY 执行进程组' }
    }
    if (isProcessGroupAlive(pgid)) {
      return { quiescent: false, reason: '进程组仍存在未退出的子进程', remainingPids: listProcessGroupPids(pgid) }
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

  async confirmQuiescence(handle: WorkerHandle, options?: QuiescenceProbeOptions): Promise<QuiescenceState> {
    const session = this.sessions.get(handle.assignmentId)
    if (session && options?.forVerification === true) {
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
        const pgidDone = !handle.pgid || handle.pgid <= 1 || !isProcessGroupAlive(handle.pgid)
        if (session.exited && pgidDone) break
        await sleep(25)
      }
    }

    return this.inspectGroup(handle, true)
  }

  private resolveTranscriptPath(hostSessionId: string, preferFull = false): string | null {
    const sid = hostSessionId.trim()
    if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..') || sid.includes('\0')) {
      return null
    }
    const candidates = preferFull ? ['transcript_full.jsonl', 'transcript.jsonl'] : ['transcript.jsonl']
    for (const brainDir of this.resolveBrainDirCandidates()) {
      for (const fileName of candidates) {
        const transcriptPath = join(brainDir, sid, '.system_generated', 'logs', fileName)
        if (existsSync(transcriptPath)) return transcriptPath
      }
    }
    return null
  }

  checkInputInHistory(
    handle: WorkerHandle,
    input: WorkerInput,
  ): 'found' | 'missing' | 'unknown' {
    const transcriptPath = this.resolveTranscriptPath(handle.hostSessionId, false)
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
    const scanTranscriptFile = (targetPath: string): {
      readonly blocks: string[]
      readonly truncated: boolean
      readonly sawTruncatedUserInput: boolean
      readonly corruptedLines: number
      readonly mtimeMs: number
    } | null => {
      let fd: number | undefined
      let raw = ''
      let mtimeMs = 0
      let truncated = false
      try {
        fd = openSync(targetPath, 'r')
        const stat = fstatSync(fd)
        const size = stat.size
        mtimeMs = stat.mtimeMs
        const start = Math.max(0, size - 1024 * 1024)
        truncated = start > 0
        const len = size - start
        const bytes = Buffer.alloc(len)
        raw = bytes.toString('utf8', 0, readSync(fd, bytes, 0, len, start))
      } catch {
        return null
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
      return { blocks, truncated, sawTruncatedUserInput, corruptedLines, mtimeMs }
    }
    let scan = scanTranscriptFile(transcriptPath)
    if (!scan) return 'unknown'
    if (scan.sawTruncatedUserInput) {
      const fullPath = this.resolveTranscriptPath(handle.hostSessionId, true)
      if (fullPath && fullPath !== transcriptPath) {
        const fullScan = scanTranscriptFile(fullPath)
        if (fullScan) scan = fullScan
      }
    }
    return evaluateHostInputHistory(
      {
        blocks: scan.blocks,
        frameDelimiters: ['\n\n'],
        truncated: scan.truncated || scan.sawTruncatedUserInput,
        corruptedLines: scan.corruptedLines,
        historyMtimeMs: scan.mtimeMs,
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
    const transcriptPath = this.resolveTranscriptPath(handle.hostSessionId, true)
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

  private spawnManagedChild(p: {
    readonly assignmentId: string
    readonly generation: number
    readonly accessMode: AccessMode
    readonly workspaceDir: string
    readonly repoCommonDir?: string
    readonly workerTokenPath: string
    readonly model?: string | null
    readonly resolvedOrchestrator: ResolvedOrchestratorSnapshot | null
    readonly env: NodeJS.ProcessEnv
    readonly noWorkspace: boolean
  }): { child: ChildProcess; workerGeminiDir: string | null; seatbeltProfile: SeatbeltProfile | null } {
    const safeId = p.assignmentId.replace(/[^A-Za-z0-9._-]/g, '_')
    const assignmentTmpDir = join(this.options.paths.homeDir, 'tmp', `${safeId}-g${p.generation}`)
    mkdirSync(assignmentTmpDir, { recursive: true, mode: 0o700 })
    p.env.TMPDIR = assignmentTmpDir
    p.env.TMP = assignmentTmpDir
    p.env.TEMP = assignmentTmpDir
    const workerGeminiDir = this.usesDefaultBaseArgs && isAgyOrchestratorModel(p.model)
      ? ensureIsolatedAgyWorkerGeminiDir(this.options.paths.homeDir, p.assignmentId, p.generation, p.resolvedOrchestrator)
      : null
    const spawnArgs = this.resolveSpawnArgs(workerGeminiDir)
    const effectiveGeminiDir = workerGeminiDir || (this.usesDefaultBaseArgs ? ensureIsolatedAgyGeminiDir(this.options.paths.homeDir) : null)
    if (this.usesDefaultBaseArgs && this.useSeatbelt && process.platform === 'darwin' && existsSync(SANDBOX_EXEC_PATH)) {
      p.env.ARCHIFY_CHROME_NO_SANDBOX = '1'
      const extraWritableDirs = effectiveGeminiDir
        ? [effectiveGeminiDir, resolveWorkerBrainTarget(effectiveGeminiDir, this.options.paths.homeDir), assignmentTmpDir]
        : [assignmentTmpDir]
      const seatbeltProfile = buildSeatbeltProfile({
        accessMode: p.accessMode,
        workspaceDir: p.workspaceDir,
        repoCommonDir: p.noWorkspace ? undefined : p.repoCommonDir,
        superAgentHome: this.options.paths.homeDir,
        workerTokenPath: p.workerTokenPath,
        extraWritableDirs,
      })
      return {
        child: spawnWithSeatbelt({ profile: seatbeltProfile, command: this.agyBin, args: spawnArgs, cwd: p.workspaceDir, env: p.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true }),
        workerGeminiDir,
        seatbeltProfile,
      }
    }
    return { child: spawn(this.agyBin, spawnArgs, { cwd: p.workspaceDir, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: p.env }), workerGeminiDir, seatbeltProfile: null }
  }

  async resumeSession(
    handle: WorkerHandle,
    context?: Partial<Pick<LaunchContext, 'ticketId' | 'workspaceDir' | 'repoCommonDir' | 'accessMode' | 'workerMcpUrl' | 'workerTokenPath' | 'role' | 'launchAttemptId'>>,
    roleModel?: RoleModel,
  ): Promise<{ readonly resumed: boolean; readonly reason?: string }> {
    const existing = this.sessions.get(handle.assignmentId)
    if (existing && !existing.exited && existing.sessionId === handle.hostSessionId) return { resumed: true }
    const sid = handle.hostSessionId.trim()
    if (!sid) return { resumed: false, reason: '缺少 hostSessionId，无法恢复 AGY CLI 会话' }
    const workspaceDir = context?.workspaceDir?.trim() || process.cwd()
    const repoCommonDir = context?.repoCommonDir?.trim() || workspaceDir
    const accessMode = context?.accessMode ?? 'live_read'
    const noWs = isNoWorkspace(workspaceDir)
    const effCwd = noWs ? this.options.paths.emptyWorkspaceDir : workspaceDir
    const effOrch = roleModel?.resolvedOrchestrator ?? handle.orchestratorConfig ?? null
    const env: NodeJS.ProcessEnv = { ...process.env }
    stripInheritedHostEnv(env)
    env.HOME = this.effectiveHome
    if (context?.ticketId) env.SA_TICKET_ID = context.ticketId
    env.SA_ASSIGNMENT_ID = handle.assignmentId
    env.SA_GENERATION = String(handle.generation)
    env.SA_WORKER_HOST = '1'
    const { child, workerGeminiDir, seatbeltProfile } = this.spawnManagedChild({
      assignmentId: handle.assignmentId,
      generation: handle.generation,
      accessMode,
      workspaceDir: effCwd,
      repoCommonDir: noWs ? undefined : repoCommonDir,
      workerTokenPath: context?.workerTokenPath ?? '',
      model: roleModel?.model ?? handle.requestedModel ?? null,
      resolvedOrchestrator: effOrch,
      env,
      noWorkspace: noWs,
    })
    let resolveExit!: () => void
    const exitPromise = new Promise<void>(resolve => { resolveExit = resolve })
    const session: ManagedAgyCliSession = {
      child, pgid: child.pid ?? null,
      ctx: {
        ticketId: context?.ticketId ?? '', assignmentId: handle.assignmentId, generation: handle.generation,
        launchAttemptId: context?.launchAttemptId ?? '', role: context?.role ?? 'worker', accessMode,
        repoCommonDir, workspaceDir, instructions: '', workerMcpUrl: context?.workerMcpUrl ?? '', workerTokenPath: context?.workerTokenPath ?? '',
      },
      sessionId: sid, turnSeq: 0, promptInFlight: false, steerCancelRequested: false, exited: false, exitPromise,
      pendingRequests: new Map(), nextRpcId: 0, stderrTail: '', chunkTail: '', protocolUsageReported: false,
      quotaWarning: null, quotaReported: false, requestedModel: handle.requestedModel ?? null,
      resolvedModelId: handle.resolvedModelId ?? null, confirmedModel: handle.confirmedModel ?? null,
      hostModelName: handle.hostModelName ?? null, modelApplied: handle.modelConfirmed ?? false,
      modelConfirmed: handle.modelConfirmed ?? false, modelMismatch: handle.modelMismatch ?? false,
      modelUnconfirmed: handle.modelUnconfirmed ?? false, modelEvidenceSource: handle.modelEvidenceSource ?? null,
      modelEvidenceAt: handle.modelEvidenceAt ?? null, acpVersion: handle.acpVersion ?? null,
      modelEvidenceLogPath: handle.modelEvidenceLogPath ?? null, isolatedGeminiDir: workerGeminiDir,
      seatbeltProfile, orchestratorConfig: effOrch, observedModelConfig: null, archivedTurnUsage: null,
      activeTurnUsage: null, reasoningApplied: true, expectedModelName: handle.hostModelName ?? null,
      modelsObj: {}, lastStopReason: null, lastExitCode: null, lastSignal: null,
      lastPermissionDenial: null, consecutivePermissionDenials: 0, recoveryNudgesUsed: 0, closingIntentionally: false,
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
