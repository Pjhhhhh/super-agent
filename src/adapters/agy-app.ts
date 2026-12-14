/** @author Pjh 对口 agy app 的本机 ConversationService 适配器，支持环回三层端点发现与无目录会话。 */
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  isNoWorkspace,
  type DeliveryAck,
  type ExecutorCapabilities,
  type HostWorkerAdapter,
  type LaunchContext,
  type QuiescenceState,
  type RoleModel,
  type TokenUsageSummary,
  type WorkerHandle,
  type WorkerInput,
} from '../contracts.ts'
import {
  loadAgyAppEndpointInfo,
  normalizeLoopbackLsBaseUrl,
  type SuperAgentPaths,
} from '../paths.ts'
import { readAgyTranscriptUsage } from './agy-transcript.ts'

export interface AgyAppEndpoint {
  readonly address: string
  readonly csrfToken: string
  readonly projects?: Readonly<Record<string, string>>
}

export interface AgyAppAdapterOptions {
  readonly paths?: SuperAgentPaths
  readonly endpoint?: AgyAppEndpoint
  readonly resolveEndpoint?: () => AgyAppEndpoint | null
  readonly fetchImpl?: typeof fetch
  readonly quiescencePollMs?: number
  readonly quiescenceTimeoutMs?: number
  readonly onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  readonly transcriptBrainDir?: string
  readonly autoArchive?: boolean
  /**
   * 仅当调用方已用真实 ConversationService 证明同会话可追加时设置。
   * 未设置时 deliverInput 明确拒绝，不把 CreateConversation 或归档标签当成投递。
   */
  readonly followMethod?: AgyAppFollowMethod
}

/** 已核实可向同一 conversation 追加用户文本的 Connect 方法。 */
export type AgyAppFollowMethod = 'SendUserMessage'

const PROVEN_FOLLOW_METHODS = new Set<AgyAppFollowMethod>(['SendUserMessage'])

interface ConnectCallResult {
  readonly status: number
  readonly notFound: boolean
  readonly body: Record<string, unknown>
}

type ConversationMethod = 'CreateConversation' | 'GetConversation' | 'UpdateConversation' | AgyAppFollowMethod

interface StopRequest {
  readonly conversationId: string
  readonly sent: boolean
}

const MISSING_ENDPOINT_ERROR =
  '无法连接 Antigravity 桌面端 ConversationService：未找到有效的 ANTIGRAVITY_LS_ADDRESS 与 ANTIGRAVITY_CSRF_TOKEN（请在 Antigravity 桌面端终端执行一次 super-agent status 同步端点凭证）'
const BACKGROUND_TASK_TAIL_BYTES = 128 * 1024
const BACKGROUND_TASK_START_PATTERN = /Tool is running as a background task with task id:\s*([a-zA-Z0-9][a-zA-Z0-9_-]{3,63})/g

function pickNonEmptyString(...candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }
  return undefined
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function isFollowAccepted(body: Record<string, unknown>, conversationId: string): boolean {
  if (body.code !== undefined || body.error !== undefined) return false
  const conversation = asRecord(body.conversation)
  const message = asRecord(body.message)
  const returnedId = pickNonEmptyString(
    body.conversationId,
    conversation.id,
    message.conversationId,
    body.id,
  )
  if (returnedId && returnedId !== conversationId) return false
  const messageId = pickNonEmptyString(body.messageId, message.id, body.userMessageId)
  const accepted = body.accepted === true || body.ok === true
  return accepted || messageId !== undefined || returnedId === conversationId
}

function makeRateLimitError(message: string): Error & { status: number } {
  const error = new Error(message) as Error & { status: number }
  error.status = 429
  return error
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function buildAgyAppWorkerPrompt(ctx: LaunchContext): string {
  const workspaceSection = isNoWorkspace(ctx.workspaceDir)
    ? '无目录只读会话（sa:no-workspace，accessMode=live_read），严禁创建或修改本地文件。'
    : [
        `workspaceDir: ${ctx.workspaceDir}`,
        `repoCommonDir: ${ctx.repoCommonDir}`,
        `accessMode: ${ctx.accessMode}`,
      ].join('\n')

  return [
    `[Super Agent Worker Assignment]`,
    `ticketId: ${ctx.ticketId}`,
    `assignmentId: ${ctx.assignmentId}`,
    `generation: ${ctx.generation}`,
    `requirementsVersion: ${ctx.requirementsVersion ?? 1}`,
    `role: ${ctx.role}`,
    '',
    '[执行纪律]',
    '- 你是受 Coordinator 调度的后台 Worker，严禁调用 /mcp 的 Router 控制工具（如 sa_submit、sa_follow、sa_control）以防递归拆单。',
    `- 请通过 Worker 回调端点 ${ctx.workerMcpUrl}（短期凭证文件 ${ctx.workerTokenPath}，禁止泄露到日志或命令参数）上报进展与完工结论。`,
    `- 推荐直接使用内置 CLI 一键上报（自动读取凭证文件，不泄露令牌）：`,
    `  - 进展检查点：super-agent worker-progress --token-file "${ctx.workerTokenPath}" --url "${ctx.workerMcpUrl}" --checkpoint "<进展摘要>"`,
    `  - 挂起提问/审批：super-agent worker-attention --token-file "${ctx.workerTokenPath}" --url "${ctx.workerMcpUrl}" --kind question --prompt "<问题>"`,
    `  - 完工/失败交单（退出前必须执行，否则会被 Watchdog 判为孤儿）：super-agent worker-report --token-file "${ctx.workerTokenPath}" --url "${ctx.workerMcpUrl}" --requirements-version ${ctx.requirementsVersion ?? 1} --accepted --summary "<交付结论>"`,
    '',
    '[工作区边界]',
    workspaceSection,
    '',
    '[工单指令]',
    ctx.instructions,
  ].join('\n')
}

export class AgyAppAdapter implements HostWorkerAdapter {
  readonly adapter = 'agy-app' as const
  readonly capabilities: ExecutorCapabilities
  private readonly fetchImpl: typeof fetch
  private readonly quiescencePollMs: number
  private readonly quiescenceTimeoutMs: number
  private onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  private readonly transcriptBrainDir: string
  private readonly autoArchive: boolean
  private readonly followMethod?: AgyAppFollowMethod
  private readonly stopRequests = new Map<string, StopRequest>()

  constructor(private readonly options: AgyAppAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.quiescencePollMs = options.quiescencePollMs ?? 200
    this.quiescenceTimeoutMs = options.quiescenceTimeoutMs ?? 15_000
    this.onTokenUsage = options.onTokenUsage
    this.transcriptBrainDir = options.transcriptBrainDir?.trim() || join(homedir(), '.gemini', 'antigravity', 'brain')
    this.autoArchive = options.autoArchive ?? true
    this.followMethod = options.followMethod && PROVEN_FOLLOW_METHODS.has(options.followMethod)
      ? options.followMethod
      : undefined
    this.capabilities = {
      canSteerInFlight: false,
      canDeliverWhenIdle: Boolean(this.followMethod),
      canStopHard: false,
      canResume: false,
      canCollectMissedResult: false,
      supportsAttentionBridge: false,
      isolation: 'app_policy',
    }
  }

  /** 停止请求已写入宿主，不等于 Quiescence。 */
  stopRequestSent(assignmentId: string): boolean {
    return this.stopRequests.get(assignmentId)?.sent === true
  }

  hasExplicitTokenUsageCallback(): boolean {
    return this.onTokenUsage !== undefined
  }

  setTokenUsageCallback(cb: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void): void {
    this.onTokenUsage = cb
  }

  private transcriptPathFor(hostSessionId: string): string | null {
    const trimmed = hostSessionId.trim()
    if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0') || trimmed.includes('..')) {
      return null
    }
    return join(this.transcriptBrainDir, trimmed, '.system_generated', 'logs', 'transcript.jsonl')
  }

  hasPendingBackgroundTask(hostSessionId: string): string | null {
    const transcriptPath = this.transcriptPathFor(hostSessionId)
    if (!transcriptPath) return null
    try {
      const stat = statSync(transcriptPath)
      if (!stat.isFile() || stat.size <= 0) return null
      const start = Math.max(0, stat.size - BACKGROUND_TASK_TAIL_BYTES)
      const length = stat.size - start
      const buffer = Buffer.allocUnsafe(length)
      const fd = openSync(transcriptPath, 'r')
      let bytesRead = 0
      try {
        while (bytesRead < length) {
          const chunk = readSync(fd, buffer, bytesRead, length - bytesRead, start + bytesRead)
          if (chunk <= 0) break
          bytesRead += chunk
        }
      } finally {
        closeSync(fd)
      }
      const tail = buffer.subarray(0, bytesRead).toString('utf8')
      const lines = tail.split('\n')
      const firstCompleteLineIndex = start > 0 ? 1 : 0
      const pending = new Set<string>()
      for (let i = firstCompleteLineIndex; i < lines.length; i++) {
        const line = lines[i]!.trim()
        if (!line) continue
        let row: Record<string, unknown>
        try {
          row = asRecord(JSON.parse(line))
        } catch {
          continue
        }
        const rowType = typeof row.type === 'string' ? row.type.toUpperCase() : ''
        const rowSource = typeof row.source === 'string' ? row.source.toUpperCase() : ''
        if (rowType === 'PLANNER_RESPONSE' || rowSource === 'MODEL') continue
        const content = typeof row.content === 'string' ? row.content : ''
        if (!content) continue
        const re = new RegExp(BACKGROUND_TASK_START_PATTERN.source, 'g')
        let match: RegExpExecArray | null
        while ((match = re.exec(content)) !== null) {
          pending.add(match[1]!)
        }
        for (const taskId of [...pending]) {
          if (
            content.includes(`Task id "${taskId}" finished with result:`)
            || content.includes(`Task id \\"${taskId}\\" finished with result:`)
          ) {
            pending.delete(taskId)
          }
        }
      }
      for (const taskId of pending) {
        return taskId
      }
      return null
    } catch {
      return null
    }
  }

  getTranscriptMtimeMs(hostSessionId: string): number | null {
    const transcriptPath = this.transcriptPathFor(hostSessionId)
    if (!transcriptPath) return null
    try {
      const stat = statSync(transcriptPath)
      return stat.isFile() && Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null
    } catch {
      return null
    }
  }

  private syncTranscriptUsage(handle: Pick<WorkerHandle, 'assignmentId' | 'generation' | 'hostSessionId'>): void {
    const usage = readAgyTranscriptUsage({
      brainDir: this.transcriptBrainDir,
      conversationId: handle.hostSessionId,
      source: 'agy-app',
    })
    if (usage) {
      this.onTokenUsage?.(handle.assignmentId, handle.generation, usage)
    }
  }

  private resolveEndpoint(): { baseUrl: string; endpoint: AgyAppEndpoint } {
    const injected = this.options.resolveEndpoint?.() ?? this.options.endpoint ?? null
    const cached = !injected && this.options.paths
      ? loadAgyAppEndpointInfo(this.options.paths.agyAppEndpointPath)
      : null
    const envAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? ''
    const envCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim() ?? ''
    const fromEnv: AgyAppEndpoint | null = !injected && !cached && envAddress && envCsrf
      ? { address: envAddress, csrfToken: envCsrf }
      : null

    const endpoint = injected ?? cached ?? fromEnv
    if (!endpoint || !endpoint.address.trim() || !endpoint.csrfToken.trim()) {
      throw new Error(MISSING_ENDPOINT_ERROR)
    }
    const baseUrl = normalizeLoopbackLsBaseUrl(endpoint.address)
    return { baseUrl, endpoint }
  }

  private async callConversationService(
    method: ConversationMethod,
    payload: Record<string, unknown>,
  ): Promise<ConnectCallResult> {
    const { baseUrl, endpoint } = this.resolveEndpoint()
    const url = `${baseUrl}/product.v1.ConversationService/${method}`
    const response = await this.fetchImpl(url, {
      method: 'POST',
      ...(method === 'GetConversation' ? {signal: AbortSignal.timeout(5_000)} : {}),
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': endpoint.csrfToken.trim(),
      },
      body: JSON.stringify(payload),
    })

    const rawText = await response.text()
    let parsed: Record<string, unknown> = {}
    if (rawText.trim()) {
      try {
        parsed = asRecord(JSON.parse(rawText))
      } catch {
        parsed = {}
      }
    }

    const connectCode = typeof parsed.code === 'string' ? parsed.code.toLowerCase() : ''
    if (response.status === 429 || connectCode === 'resource_exhausted') {
      const detail = typeof parsed.message === 'string' && parsed.message ? parsed.message : `HTTP ${response.status}`
      throw makeRateLimitError(`Antigravity ConversationService 限流 (${method}): ${detail}`)
    }

    if (response.status === 404 || connectCode === 'not_found') {
      return { status: response.status, notFound: true, body: parsed }
    }

    if (!response.ok) {
      const detail = typeof parsed.message === 'string' && parsed.message
        ? parsed.message
        : (rawText.trim() || `HTTP ${response.status}`)
      throw new Error(`Antigravity ConversationService ${method} 失败: ${detail}`)
    }

    return { status: response.status, notFound: false, body: parsed }
  }

  private resolveProjectId(ctx: LaunchContext, endpoint: AgyAppEndpoint): string | undefined {
    if (isNoWorkspace(ctx.workspaceDir) || !endpoint.projects) return undefined
    const direct = endpoint.projects[ctx.workspaceDir]?.trim()
    if (direct) return direct
    if (ctx.workspaceDir === ctx.repoCommonDir) {
      const common = endpoint.projects[ctx.repoCommonDir]?.trim()
      if (common) return common
    }
    return undefined
  }

  async startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle> {
    const { endpoint } = this.resolveEndpoint()
    const noWorkspace = isNoWorkspace(ctx.workspaceDir)
    const projectId = this.resolveProjectId(ctx, endpoint)
    const model = typeof roleModel.model === 'string' && roleModel.model.trim()
      ? roleModel.model.trim()
      : undefined

    const requestBody: Record<string, unknown> = {
      title: `[Super Agent] ${ctx.ticketId} (g${ctx.generation})`,
      tags: noWorkspace ? ['super-agent', 'no-workspace'] : ['super-agent'],
      prompt: [{ text: buildAgyAppWorkerPrompt(ctx) }],
      ...(!noWorkspace && projectId !== undefined ? { projectId } : {}),
      ...(model !== undefined ? { model } : {}),
    }

    const result = await this.callConversationService('CreateConversation', requestBody)
    const conversation = asRecord(result.body.conversation)
    const conversationId = pickNonEmptyString(conversation.id, result.body.id) ?? ''

    if (!conversationId) {
      throw new Error('Antigravity CreateConversation 未返回有效的 conversation.id')
    }

    if (this.autoArchive) {
      await this.callConversationService('UpdateConversation', {
        conversationId,
        annotations: { archived: true },
      }).catch(() => {})
    }

    const confirmedModel = pickNonEmptyString(conversation.model, result.body.model) ?? null
    return {
      adapter: this.adapter,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
      hostSessionId: conversationId,
      hostTurnId: null,
      pgid: null,
      requestedModel: model ?? null,
      confirmedModel,
      modelConfirmed: Boolean(model && confirmedModel === model),
    }
  }

  async deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
    const attemptId = batch[0]?.attemptId ?? 'noop'
    if (!handle.hostSessionId.trim() || handle.generation < 1) {
      return { attemptId, accepted: false, unavailable: true, reason: '桌面会话标识与当前 Assignment 不匹配' }
    }
    if (!this.followMethod) {
      return {
        attemptId,
        accepted: false,
        unavailable: true,
        reason: 'AGY App 未声明或未证实可靠的原会话追加 RPC',
      }
    }
    const text = batch.map(item => {
      const version = item.requirementsVersion === undefined ? '' : ` requirementsVersion=${item.requirementsVersion}`
      return `[${item.kind}${version} ${item.ref}] ${item.text}`
    }).join('\n\n')
    if (!text.trim()) {
      return { attemptId, accepted: false, unavailable: true, reason: '追加输入为空' }
    }
    const result = await this.callConversationService(this.followMethod, {
      conversationId: handle.hostSessionId,
      text,
      prompt: [{ text }],
    })
    if (result.notFound || !isFollowAccepted(result.body, handle.hostSessionId)) {
      return {
        attemptId,
        accepted: false,
        unavailable: true,
        reason: 'ConversationService 未确认同一对话已接收追加输入',
      }
    }
    const message = asRecord(result.body.message)
    const hostTurnId = pickNonEmptyString(result.body.messageId, message.id, result.body.userMessageId)
    return { attemptId, accepted: true, ...(hostTurnId ? { hostTurnId } : {}) }
  }

  async requestStop(handle: WorkerHandle, _reason: string): Promise<void> {
    this.syncTranscriptUsage(handle)
    const conversationId = handle.hostSessionId.trim()
    if (!conversationId) {
      throw new Error('缺少桌面对话编号，无法发出停止请求')
    }
    await this.callConversationService('UpdateConversation', {
      conversationId,
      annotations: {
        tags: ['super-agent', 'stop-requested'],
        ...(this.autoArchive ? { archived: true } : {}),
      },
    })
    this.stopRequests.set(handle.assignmentId, { conversationId, sent: true })
  }

  async probeQuiescenceOnce(handle: WorkerHandle): Promise<QuiescenceState> {
    let result: ConnectCallResult
    try {
      result = await this.callConversationService('GetConversation', {
        conversationId: handle.hostSessionId,
      })
    } catch {
      return {quiescent:false, unknown:true, reason:'无法查询 Antigravity 桌面对话状态'}
    }
    this.syncTranscriptUsage(handle)
    if (result.notFound) {
      return { quiescent: false, unknown:true, reason: 'Antigravity 桌面对话查询返回 404，无法确认是否已停止' }
    }
    const directState = asRecord(result.body.state)
    const nestedConversation = asRecord(result.body.conversation)
    const conversationId = pickNonEmptyString(nestedConversation.id, result.body.id)
    if (conversationId && conversationId !== handle.hostSessionId) {
      return {quiescent:false, unknown:true, reason:'Antigravity 桌面对话编号不匹配'}
    }
    const nestedState = asRecord(nestedConversation.state)
    const runState = pickNonEmptyString(directState.runState, nestedState.runState)

    if (!runState || runState === 'RUN_STATE_UNSPECIFIED') {
      return {quiescent:false, unknown:true, reason:'缺少 Antigravity 桌面对话的运行状态'}
    }
    if (runState === 'RUN_STATE_IDLE') {
      const pendingTaskId = this.hasPendingBackgroundTask(handle.hostSessionId)
      if (pendingTaskId !== null) {
        return {
          quiescent: false,
          reason: `Antigravity 桌面对话正在等待后台任务完成 (${pendingTaskId})`,
        }
      }
      return { quiescent: true }
    }
    return {
      quiescent: false,
      reason: `Antigravity 桌面对话仍在运行 (${runState ?? 'UNKNOWN'})`,
    }
  }

  async confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState> {
    let latest = await this.probeQuiescenceOnce(handle)
    if (latest.quiescent || latest.unknown || this.quiescenceTimeoutMs <= 0) {
      return latest
    }
    const deadline = Date.now() + this.quiescenceTimeoutMs
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await sleep(Math.min(this.quiescencePollMs, remaining))
      latest = await this.probeQuiescenceOnce(handle)
      if (latest.quiescent || latest.unknown) return latest
    }
    return latest
  }
}
