/** @author Pjh 对口 agy cli 的 ACP stdio 独立进程组适配器，负责数据目录隔离、只读权限拦截与 PGID 静默核验。 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import {
  isNoWorkspace,
  parseTokenUsage,
  type DeliveryAck,
  type HostWorkerAdapter,
  type LaunchContext,
  type QuiescenceState,
  type RoleModel,
  type TokenUsageSummary,
  type WorkerHandle,
  type WorkerInput,
} from '../contracts.ts'
import type { SuperAgentPaths } from '../paths.ts'
import { readAgyTranscriptUsage } from './agy-transcript.ts'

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
}

export interface AgyCliAdapterOptions {
  readonly paths: SuperAgentPaths
  readonly agyBin?: string
  readonly baseArgs?: readonly string[]
  readonly homeEnvDir?: string
  readonly transcriptBrainDir?: string
  readonly handshakeTimeoutMs?: number
  readonly stopGraceMs?: number
  readonly idleKeepAliveMs?: number
  readonly isTicketVerifying?: (assignmentId: string) => boolean
  readonly onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  readonly onAsyncError?: (info: AgyCliAsyncError) => void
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
  protocolUsageReported: boolean
  quotaWarning: string | null
  idleTimer?: ReturnType<typeof setTimeout>
}

const AGY_QUOTA_WARNING_PATTERN = /(?:⚠\s*.*(?:quota reached|rate[- ]?limit|resource_exhausted|too many requests|429)|(?:individual|third-party)\s+quota\s+reached\.)/i

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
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
  const workspaceSection = isNoWorkspace(ctx.workspaceDir)
    ? '无目录只读会话（sa:no-workspace，accessMode=live_read），严禁创建、修改或删除任何本地文件，严禁执行写命令。'
    : [
        `workspaceDir: ${ctx.workspaceDir}`,
        `repoCommonDir: ${ctx.repoCommonDir}`,
        `accessMode: ${ctx.accessMode}`,
      ].join('\n')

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

function firstNonEmptyString(...candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }
  return ''
}

function isReadOnlyPermissionAllowed(params: Record<string, unknown>): boolean {
  const toolCall = asRecord(params.toolCall)
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase().trim() : ''
  const title = typeof toolCall.title === 'string' ? toolCall.title : ''
  const name = firstNonEmptyString(toolCall.name, params.toolName)
  const combinedLabel = `${name} ${title}`.trim()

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
  private readonly sessions = new Map<string, ManagedAgyCliSession>()
  private readonly agyBin: string
  private readonly baseArgs: readonly string[]
  private readonly handshakeTimeoutMs: number
  private readonly stopGraceMs: number
  private readonly idleKeepAliveMs: number
  private readonly transcriptBrainDir: string
  private verifyingCheck?: (assignmentId: string) => boolean
  private onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  private onAsyncError?: (info: AgyCliAsyncError) => void

  constructor(private readonly options: AgyCliAdapterOptions) {
    this.agyBin = options.agyBin ?? 'agy'
    this.baseArgs = options.baseArgs ? [...options.baseArgs] : [...DEFAULT_AGY_CLI_ARGS]
    validateRelativeDirFlags(this.baseArgs)
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000
    this.stopGraceMs = options.stopGraceMs ?? 4_000
    this.idleKeepAliveMs = options.idleKeepAliveMs ?? 90_000
    const effectiveHome = options.homeEnvDir ?? (process.env.HOME?.trim() || homedir())
    this.transcriptBrainDir = options.transcriptBrainDir?.trim() || join(effectiveHome, '.gemini', 'antigravity-cli', 'brain')
    this.verifyingCheck = options.isTicketVerifying
    this.onTokenUsage = options.onTokenUsage
    this.onAsyncError = options.onAsyncError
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

  private touchesSensitiveStatePath(serializedParams: string, ownWorkerTokenPath: string): boolean {
    let sanitized = serializedParams
    for (const ownVariant of expandPathVariants(ownWorkerTokenPath)) {
      sanitized = sanitized.split(ownVariant).join('')
    }
    const protectedPaths = [
      this.options.paths.authTokenPath,
      this.options.paths.dbPath,
      this.options.paths.daemonInfoPath,
      this.options.paths.autoRoutePolicyPath,
      this.options.paths.workerSessionsPath,
      this.options.paths.agyAppEndpointPath,
      this.options.paths.workerClaimsDir,
      this.options.paths.workerTokenDir,
    ]
    for (const protectedPath of protectedPaths) {
      for (const variant of expandPathVariants(protectedPath)) {
        if (sanitized.includes(variant)) return true
      }
    }
    return false
  }

  private handlePermissionRequest(
    session: ManagedAgyCliSession,
    rpcId: string | number | null,
    params: Record<string, unknown>,
  ): void {
    const serialized = JSON.stringify(params)
    const touchesSensitive = this.touchesSensitiveStatePath(serialized, session.ctx.workerTokenPath)
    const readOnlyMode = isNoWorkspace(session.ctx.workspaceDir) || session.ctx.accessMode === 'live_read'
    const allow = !touchesSensitive && (readOnlyMode ? isReadOnlyPermissionAllowed(params) : true)
    const options = parsePermissionOptions(params.options)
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
    const candidate = obj.tokenUsage ?? obj.usage ?? meta.usage ?? obj
    const parsed = parseTokenUsage(candidate, 'agy-cli')
    if (parsed) {
      session.protocolUsageReported = true
      this.onTokenUsage?.(session.ctx.assignmentId, session.ctx.generation, parsed)
    }
  }

  private syncTranscriptUsage(assignmentId: string, generation: number, hostSessionId: string): boolean {
    const session = this.sessions.get(assignmentId)
    if (session?.protocolUsageReported) return true
    if (!hostSessionId) return false
    const usage = readAgyTranscriptUsage({
      brainDir: this.transcriptBrainDir,
      conversationId: hostSessionId,
      source: 'agy-cli',
    })
    if (usage) {
      this.onTokenUsage?.(assignmentId, generation, usage)
      return true
    }
    return false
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
        if (update.sessionUpdate === 'agent_message_chunk') {
          const content = asRecord(update.content)
          const text = typeof content.text === 'string' ? content.text : ''
          if (text && AGY_QUOTA_WARNING_PATTERN.test(text)) {
            session.quotaWarning = text.trim()
          }
        }
      }
      return
    }

    if (hasMethod && hasId) {
      const rpcId = (typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null) ? msg.id : null
      const params = asRecord(msg.params)
      if (msg.method === 'session/request_permission') {
        this.handlePermissionRequest(session, rpcId, params)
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

  private async tryApplyRoleModel(
    session: ManagedAgyCliSession,
    sessionId: string,
    roleModel: RoleModel,
  ): Promise<void> {
    const modelId = typeof roleModel.model === 'string' && roleModel.model.trim()
      ? roleModel.model.trim()
      : null
    if (modelId) {
      try {
        await this.sendRequest(session, 'session/set_model', { sessionId, modelId }, this.handshakeTimeoutMs)
      } catch (error) {
        if ((error as { status?: number }).status === 429) throw error
        try {
          await this.sendRequest(
            session,
            'session/set_config_option',
            { sessionId, configId: 'model', value: modelId },
            this.handshakeTimeoutMs,
          )
        } catch (fallbackError) {
          if ((fallbackError as { status?: number }).status === 429) throw fallbackError
        }
      }
    }
    if (roleModel.reasoningEffort) {
      const mapped = roleModel.reasoningEffort === 'max' ? 'xhigh' : roleModel.reasoningEffort
      try {
        await this.sendRequest(
          session,
          'session/set_config_option',
          { sessionId, configId: 'thought_level', value: mapped },
          this.handshakeTimeoutMs,
        )
      } catch (error) {
        if ((error as { status?: number }).status === 429) throw error
      }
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
      try { session.child.stdin?.end() } catch {}
      return
    }
    session.idleTimer = setTimeout(() => {
      session.idleTimer = undefined
      if (!session.exited && !session.promptInFlight) {
        try { session.child.stdin?.end() } catch {}
      }
    }, this.idleKeepAliveMs)
    session.idleTimer.unref?.()
  }

  close(): void {
    for (const session of this.sessions.values()) {
      this.clearIdleTimer(session)
      if (!session.exited) {
        try { session.child.stdin?.end() } catch {}
        if (session.pgid && session.pgid > 0) {
          try { process.kill(-session.pgid, 'SIGTERM') } catch {}
        }
      }
    }
    this.sessions.clear()
  }

  private startAsyncPrompt(session: ManagedAgyCliSession, text: string): void {
    this.clearIdleTimer(session)
    session.promptInFlight = true
    session.quotaWarning = null
    const turnToken = ++session.turnSeq
    void this.sendRequest(session, 'session/prompt', {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text }],
    }).then(result => {
      if (session.turnSeq === turnToken) {
        this.reportUsagePayload(session, result)
        this.syncTranscriptUsage(session.ctx.assignmentId, session.ctx.generation, session.sessionId)
        session.promptInFlight = false
        if (session.quotaWarning && this.verifyingCheck?.(session.ctx.assignmentId) !== true) {
          this.onAsyncError?.({
            ticketId: session.ctx.ticketId,
            assignmentId: session.ctx.assignmentId,
            generation: session.ctx.generation,
            isRateLimit429: true,
            message: session.quotaWarning,
          })
          return
        }
        this.armIdleTimer(session)
      }
    }).catch((error: unknown) => {
      if (session.turnSeq === turnToken) {
        this.syncTranscriptUsage(session.ctx.assignmentId, session.ctx.generation, session.sessionId)
        session.promptInFlight = false
        const msg = error instanceof Error ? error.message : String(error)
        const errObj = error as { status?: unknown; code?: unknown } | undefined
        const is429 = errObj?.status === 429
          || isRateLimitSignal(errObj?.code, msg)
          || isRateLimitSignal(undefined, session.stderrTail)
        if (is429 && this.verifyingCheck?.(session.ctx.assignmentId) !== true) {
          this.onAsyncError?.({
            ticketId: session.ctx.ticketId,
            assignmentId: session.ctx.assignmentId,
            generation: session.ctx.generation,
            isRateLimit429: true,
            message: msg,
          })
        }
      }
    })
  }

  async startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle> {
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
    delete env.ANTIGRAVITY_LS_ADDRESS
    delete env.ANTIGRAVITY_CSRF_TOKEN
    delete env.ANTIGRAVITY_CONVERSATION_ID
    delete env.ANTIGRAVITY_PROJECT_ID
    env.HOME = this.options.homeEnvDir ?? (process.env.HOME?.trim() || homedir())
    env.SA_TICKET_ID = ctx.ticketId
    env.SA_ASSIGNMENT_ID = ctx.assignmentId
    env.SA_GENERATION = String(ctx.generation)
    env.SA_WORKER_HOST = '1'

    const child = spawn(this.agyBin, [...this.baseArgs], {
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
      protocolUsageReported: false,
      quotaWarning: null,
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
      session.exited = true
      session.promptInFlight = false
      rejectPendingOnExit(`agy acp 进程启动失败: ${error.message}`)
      resolveExit()
    })
    child.once('exit', (code, signal) => {
      this.clearIdleTimer(session)
      session.exited = true
      session.promptInFlight = false
      if (session.sessionId) {
        this.syncTranscriptUsage(session.ctx.assignmentId, session.ctx.generation, session.sessionId)
      }
      rejectPendingOnExit(`agy acp 子进程提前退出 (code=${String(code)}, signal=${String(signal)})`)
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
      await this.tryApplyRoleModel(session, sessionId, roleModel)
      this.sessions.set(ctx.assignmentId, session)
      this.startAsyncPrompt(session, buildAgyCliWorkerPrompt(ctx))

      return {
        adapter: this.adapter,
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        hostSessionId: sessionId,
        hostTurnId: `turn-${ctx.generation}-1`,
        pgid: session.pgid,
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

  async deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
    const attemptId = batch[0]?.attemptId ?? 'noop'
    const session = this.sessions.get(handle.assignmentId)
    if (!session || session.exited || session.promptInFlight) {
      return { attemptId, accepted: false }
    }
    const stdin = session.child.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return { attemptId, accepted: false }
    }
    const mergedText = batch.map(item => {
      const version = item.requirementsVersion === undefined ? '' : ' requirementsVersion=' + item.requirementsVersion
      return `[${item.kind}${version} ${item.ref}] ${item.text}`
    }).join('\n\n')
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
    if (session) this.clearIdleTimer(session)
    if (session && !session.exited) {
      this.sendNotification(session, 'session/cancel', { sessionId: handle.hostSessionId })
      try { session.child.stdin?.end() } catch {}
    }

    const pgid = handle.pgid
    if (pgid && pgid > 1 && Number.isSafeInteger(pgid)) {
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
    this.syncTranscriptUsage(handle.assignmentId, handle.generation, handle.hostSessionId)
  }

  private async inspectGroup(handle: WorkerHandle, waitForUsage: boolean): Promise<QuiescenceState> {
    const pgid = handle.pgid
    const session = this.sessions.get(handle.assignmentId)
    if (!pgid || pgid <= 1 || !Number.isSafeInteger(pgid) || (session && (session.pgid !== pgid
        || session.ctx.generation !== handle.generation || session.sessionId !== handle.hostSessionId))) {
      return {quiescent:false, unknown:true, reason:'缺少有效的 AGY 执行进程组或会话归属不符'}
    }
    if (isPgidAlive(pgid)) {
      return {quiescent:false, reason:'进程组仍存在未退出的子进程', remainingPids:listPgidPids(pgid)}
    }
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
}
