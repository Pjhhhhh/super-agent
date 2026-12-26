/** @author Pjh */
import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import type { ExecutionPoolKey, ModelEvidenceSource, RoleModel } from '../contracts.ts'
import {
  extractModelConfigFromUpdate,
  parseEffortValue,
  type AgyObservedModelConfig,
} from '../model-evidence.ts'
import { applyAgySessionModel, evaluateAgyRuntimeEvidence } from '../model-proof.ts'
import { ensureIsolatedAgyGeminiDir, type SuperAgentPaths } from '../paths.ts'
import { isRouterPermissionAllowed, RESIDENT_ROUTER_MCP_NAME } from '../workspace-guard.ts'
import { readAgyTranscriptModelEvidence, snapshotAgyTranscriptBoundary } from './agy-transcript.ts'
import { terminateProcessGroup } from './process-group.ts'

export const RESIDENT_ROUTER_TOKEN_HEADER = 'x-super-agent-resident-router-token'
const COLD_BOOT_MODEL_CATALOG_PATTERN = /(?:Unknown model ID|plan model not specified|model catalog unavailable|loadCodeAssist|failed to get model config)/i

export interface RouterHostModelStatus {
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

export interface RouterHostTurnContext {
  readonly mcpUrl: string
  readonly prompt: string
  readonly model: RoleModel
  readonly hardTimeoutMs: number
  readonly emptyCwd: string
  readonly rotateSessionToken: () => string
  readonly onSessionSpawned?: (sessionId: string, modelStatus: RouterHostModelStatus | null) => void
  readonly onModelStatusChange?: (status: RouterHostModelStatus | null) => void
  readonly onUsagePayload?: (payload: unknown, source: 'agy-cli' | 'codex-app-server', inFlight: boolean) => void
  readonly onUnexpectedExit?: () => void
}

export interface RouterHostTurnOutput {
  readonly reply: string
  readonly hostSessionId: string
  readonly modelStatus: RouterHostModelStatus | null
}

export interface RouterHostDriver {
  readonly host: ExecutionPoolKey
  isLive(): boolean
  getHostSessionId(): string | null
  getModelStatus(): RouterHostModelStatus | null
  executeTurn(ctx: RouterHostTurnContext): Promise<RouterHostTurnOutput>
  terminate(reason?: string): Promise<void>
}

export interface PendingRouterRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function firstNonEmptyString(...candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return ''
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function isColdBootModelCatalogError(msg: string): boolean {
  return COLD_BOOT_MODEL_CATALOG_PATTERN.test(msg)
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

export function selectAgyPermissionOutcome(rawOptions: unknown, allow: boolean): Record<string, unknown> {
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

export function formatTomlKeySegment(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : JSON.stringify(value)
}

export function rejectAllRouterPending(pending: Map<number, PendingRouterRpc>, reason: string): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer)
    entry.reject(new Error(reason))
  }
  pending.clear()
}

export interface AgyRouterHostDriverOptions {
  readonly paths: SuperAgentPaths
  readonly agyBin?: string
  readonly stopGraceMs: number
  readonly isClosed: () => boolean
}

export class AgyRouterHostDriver implements RouterHostDriver {
  readonly host = 'agy-cli' as const
  private readonly paths: SuperAgentPaths
  private readonly agyBin: string
  private readonly stopGraceMs: number
  private readonly isClosed: () => boolean
  private child: ChildProcess | null = null
  private pgid: number | null = null
  private stderrTail = ''
  private nextRpcId = 1
  private readonly pending = new Map<number, PendingRouterRpc>()
  private buffer = ''
  private replyText = ''
  private turnError: string | null = null
  private turnInFlight = false
  private hostSessionId: string | null = null
  private modelStatus: RouterHostModelStatus | null = null
  private modelsObj: Record<string, unknown> = {}
  private expectedModelName: string | null = null
  private observedModelConfig: AgyObservedModelConfig | null = null
  private configEvidenceSource: ModelEvidenceSource | null = null
  private activeCtx: RouterHostTurnContext | null = null

  constructor(options: AgyRouterHostDriverOptions) {
    this.paths = options.paths
    this.agyBin = options.agyBin?.trim() || 'agy'
    this.stopGraceMs = options.stopGraceMs
    this.isClosed = options.isClosed
  }

  isLive(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed && this.hostSessionId)
  }

  getHostSessionId(): string | null {
    return this.hostSessionId
  }

  getModelStatus(): RouterHostModelStatus | null {
    return this.modelStatus
  }

  private sendJsonRpc(payload: Record<string, unknown>): void {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      throw new Error('常驻 Router 标准输入已关闭')
    }
    stdin.write(`${JSON.stringify(payload)}\n`)
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> {
    const stdin = this.child?.stdin
    if (!this.child || !stdin || stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(new Error('常驻 Router 宿主进程未运行或输入流已关闭'))
    }
    const id = this.nextRpcId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`常驻 Router RPC 超时: ${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.sendJsonRpc({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0
    const hasId = msg.id !== undefined
    if (!hasMethod && typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error !== undefined) {
        const errMsg = firstNonEmptyString(asRecord(msg.error).message, JSON.stringify(msg.error))
        entry.reject(new Error(errMsg || 'RPC error'))
      } else {
        entry.resolve(msg.result)
      }
      return
    }
    if (hasMethod && !hasId) {
      const params = asRecord(msg.params)
      if (msg.method === 'session/update') {
        this.activeCtx?.onUsagePayload?.(params, 'agy-cli', this.turnInFlight)
        const update = asRecord(params.update)
        const observedCfg = extractModelConfigFromUpdate(update)
        if (observedCfg) this.observedModelConfig = observedCfg
        if (update.sessionUpdate === 'agent_message_chunk') {
          const text = asRecord(update.content).text
          if (typeof text === 'string') this.replyText += text
        } else if (update.sessionUpdate === 'error') {
          const errObj = asRecord(update.error ?? update)
          this.turnError = firstNonEmptyString(
            errObj.message,
            typeof update.error === 'string' ? update.error : '',
            update.message,
            JSON.stringify(update),
          )
        }
      } else if (msg.method === 'session/error' || msg.method === 'error') {
        const errObj = asRecord(params.error ?? params)
        this.turnError = firstNonEmptyString(
          errObj.message,
          typeof params.error === 'string' ? params.error : '',
          params.message,
          JSON.stringify(params),
        )
      }
      return
    }
    if (hasMethod && hasId) {
      const rpcId = typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null ? msg.id : null
      const params = asRecord(msg.params)
      if (msg.method === 'session/request_permission') {
        const allow = isRouterPermissionAllowed(params, this.paths.homeDir)
        try {
          this.sendJsonRpc({ jsonrpc: '2.0', id: rpcId, result: selectAgyPermissionOutcome(params.options, allow) })
        } catch {}
        return
      }
      try {
        this.sendJsonRpc({
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32601, message: `常驻 Router 不支持客户端方法: ${String(msg.method)}` },
        })
      } catch {}
    }
  }

  private handleStdoutChunk(chunk: string): void {
    this.buffer += chunk
    let nl = this.buffer.indexOf('\n')
    while (nl !== -1) {
      const raw = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      nl = this.buffer.indexOf('\n')
      if (!raw) continue
      try {
        this.handleMessage(JSON.parse(raw) as Record<string, unknown>)
      } catch {}
    }
  }

  private async applyModel(
    roleModel: RoleModel,
    sessionId: string,
    currentModelId: string | null,
    modelsObj: Record<string, unknown>,
  ): Promise<RouterHostModelStatus & { readonly explicitModelMismatch: boolean }> {
    const applied = await applyAgySessionModel({
      sessionId,
      roleModel,
      currentModelId,
      modelsObj,
      logDirCandidates: [join(this.paths.homeDir, 'agy-gemini', 'antigravity-cli', 'log')],
      pid: this.child?.pid ?? null,
      rethrow429: false,
      port: {
        sendRpc: (method, params) => this.sendRpc(method, params),
        getObservedConfig: () => this.observedModelConfig,
        resetObservedConfig: () => { this.observedModelConfig = null },
      },
    })
    this.expectedModelName = applied.expectedModelName
    return {
      requestedModel: applied.requestedModel,
      resolvedModelId: applied.resolvedModelId,
      confirmedModel: applied.confirmedModel,
      hostModelName: applied.hostModelName,
      modelApplied: applied.modelApplied,
      modelConfirmed: applied.modelConfirmed,
      modelMismatch: applied.modelMismatch,
      modelUnconfirmed: applied.modelUnconfirmed,
      explicitModelMismatch: applied.explicitModelMismatch,
      modelEvidenceSource: applied.modelEvidenceSource,
      modelEvidenceAt: applied.modelEvidenceAt,
      acpVersion: applied.acpVersion,
      modelEvidenceLogPath: applied.modelEvidenceLogPath,
      requestedReasoningEffort: applied.requestedReasoningEffort,
      confirmedReasoningEffort: applied.confirmedReasoningEffort,
      reasoningConfirmed: applied.reasoningConfirmed,
      reasoningMismatch: applied.reasoningMismatch,
      reasoningEvidenceSource: applied.reasoningEvidenceSource,
      warning: applied.warning,
    }
  }

  private attachLifecycle(child: ChildProcess, ctx: RouterHostTurnContext): void {
    this.child = child
    this.pgid = child.pid ?? null
    this.stderrTail = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => {
      this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-4096)
    })
    child.stdin?.on('error', () => {})
    const onGone = (reason: string) => {
      if (this.child === child) {
        this.child = null
        this.pgid = null
        this.hostSessionId = null
        this.modelsObj = {}
        ctx.onUnexpectedExit?.()
      }
      rejectAllRouterPending(this.pending, reason)
    }
    child.once('error', error => onGone(`AGY 常驻 Router 启动失败: ${error.message}`))
    child.once('exit', (code, signal) => onGone(
      `AGY 常驻 Router 已退出 (code=${String(code)}, signal=${String(signal)})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ''}`,
    ))
  }

  private async ensureSession(ctx: RouterHostTurnContext): Promise<string> {
    if (this.isClosed()) throw new Error('ResidentRouter 已关闭')
    if (this.isLive() && this.hostSessionId) {
      if (Boolean(ctx.model.model?.trim()) && !this.modelStatus?.modelConfirmed) {
        const applied = await this.applyModel(ctx.model, this.hostSessionId, this.modelStatus?.confirmedModel ?? null, this.modelsObj)
        const { explicitModelMismatch, ...status } = applied
        this.modelStatus = status
        ctx.onModelStatusChange?.(status)
        if (this.isClosed()) throw new Error('ResidentRouter 已关闭')
        if (explicitModelMismatch) {
          await this.terminate('model_mismatch')
          throw new Error(status.warning || `AGY Router 模型不匹配: ${status.confirmedModel}`)
        }
        if (!status.modelConfirmed) {
          await this.terminate('model_unconfirmed')
          throw new Error(status.warning || `model_unconfirmed: 无法证明实际模型（请求 ${status.requestedModel}）`)
        }
      }
      return this.hostSessionId
    }
    const maxAttempts = 3
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.isClosed()) throw new Error('ResidentRouter 已关闭')
      if (this.child) await this.terminate('respawn')
      if (this.isClosed()) throw new Error('ResidentRouter 已关闭')
      const isolatedGeminiDir = ensureIsolatedAgyGeminiDir(this.paths.homeDir)
      const child = spawn(this.agyBin, ['acp', '--stdio', '--gemini-dir', isolatedGeminiDir, '--app-data-dir', 'antigravity-cli'], {
        cwd: ctx.emptyCwd,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildSanitizedRouterEnv(),
      })
      this.buffer = ''
      const sessionToken = ctx.rotateSessionToken()
      this.attachLifecycle(child, ctx)
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', chunk => this.handleStdoutChunk(String(chunk)))
      try {
        await this.sendRpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } })
        const created = asRecord(await this.sendRpc('session/new', {
          cwd: ctx.emptyCwd,
          mcpServers: [{ name: RESIDENT_ROUTER_MCP_NAME, type: 'http', url: ctx.mcpUrl, headers: [{ name: RESIDENT_ROUTER_TOKEN_HEADER, value: sessionToken }] }],
        }))
        const sessionId = firstNonEmptyString(created.sessionId)
        if (!sessionId) throw new Error('常驻 Router session/new 未返回 sessionId')
        this.hostSessionId = sessionId
        this.modelsObj = asRecord(created.models)
        const currentModelId = firstNonEmptyString(this.modelsObj.currentModelId, created.currentModelId) || null
        const applied = await this.applyModel(ctx.model, sessionId, currentModelId, this.modelsObj)
        const { explicitModelMismatch, ...status } = applied
        this.configEvidenceSource = status.modelEvidenceSource ?? null
        this.modelStatus = status
        ctx.onSessionSpawned?.(sessionId, status)
        if (attempt < maxAttempts && !this.isClosed() && Boolean(ctx.model.model?.trim()) && !status.modelApplied && !status.modelConfirmed && isColdBootModelCatalogError(status.warning ?? '')) {
          await this.terminate('cold_boot_retry')
          await sleep(500)
          continue
        }
        if (explicitModelMismatch) throw new Error(status.warning || `AGY Router 模型不匹配: ${status.confirmedModel}`)
        if (Boolean(ctx.model.model?.trim()) && !status.modelConfirmed) throw new Error(status.warning || `model_unconfirmed: 无法证明实际模型（请求 ${status.requestedModel}）`)
        return sessionId
      } catch (error) {
        await this.terminate('session_init_error')
        throw error
      }
    }
    throw new Error('AGY 常驻 Router 冷启动失败')
  }

  async executeTurn(ctx: RouterHostTurnContext): Promise<RouterHostTurnOutput> {
    this.activeCtx = ctx
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (this.isClosed()) throw new Error('ResidentRouter 已关闭')
        const sessionId = await this.ensureSession(ctx)
        this.replyText = ''
        this.turnError = null
        this.turnInFlight = true
        try {
          const turnStartedAt = new Date().toISOString()
          const brainDir = join(this.paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
          const agyBoundary = snapshotAgyTranscriptBoundary({ brainDir, conversationId: sessionId })
          const promptResult = await this.sendRpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: ctx.prompt }] }, ctx.hardTimeoutMs)
          ctx.onUsagePayload?.(promptResult, 'agy-cli', this.turnInFlight)
          if (this.turnError) throw new Error(this.turnError)
          const resRec = asRecord(promptResult)
          const stopReason = firstNonEmptyString(resRec.stopReason, resRec.stop_reason)
          if (stopReason && stopReason !== 'end_turn') throw new Error(`AGY 常驻 Router 回合未正常结束 (stopReason=${stopReason})`)
          const reqModel = ctx.model.model?.trim() || null
          if (reqModel) {
            const trEv = readAgyTranscriptModelEvidence({ brainDir, conversationId: sessionId, minTimestamp: turnStartedAt, boundary: agyBoundary })
            const reqEffort = ctx.model.reasoningEffort ?? null
            const verdict = evaluateAgyRuntimeEvidence({
              transcript: trEv, requestedModel: reqModel, resolvedModelId: this.modelStatus?.resolvedModelId ?? reqModel,
              expectedModelName: this.expectedModelName ?? null, hostModelName: this.modelStatus?.hostModelName ?? null,
              modelsObj: this.modelsObj, requestedReasoningEffort: reqEffort,
              priorConfirmedModel: this.modelStatus?.confirmedModel ?? null, priorConfirmedEffort: parseEffortValue(this.modelStatus?.confirmedReasoningEffort),
              priorModelMismatch: this.modelStatus?.modelMismatch === true, priorReasoningConfirmed: this.modelStatus?.reasoningConfirmed,
              priorReasoningMismatch: this.modelStatus?.reasoningMismatch, priorEvidenceSource: this.modelStatus?.modelEvidenceSource ?? null,
              priorEvidenceAt: this.modelStatus?.modelEvidenceAt ?? null, requireRuntimeEffortProof: false,
            })
            if (verdict.hasRuntimeRecords) {
              this.modelStatus = {
                ...(this.modelStatus ?? { requestedModel: reqModel, confirmedModel: verdict.confirmedModel, modelConfirmed: verdict.runtimeVerified, modelMismatch: verdict.mismatch, requestedReasoningEffort: reqEffort, confirmedReasoningEffort: verdict.confirmedReasoningEffort ?? null, reasoningConfirmed: verdict.reasoningConfirmed ?? !reqEffort, reasoningMismatch: verdict.reasoningMismatch ?? false, warning: null }),
                confirmedModel: verdict.confirmedModel, modelConfirmed: verdict.runtimeVerified, modelMismatch: verdict.mismatch, modelUnconfirmed: verdict.unconfirmed,
                runtimeModelConfirmed: verdict.runtimeVerified, runtimeConfirmedModel: verdict.mismatch ? verdict.confirmedModel : (verdict.runtimeVerified ? verdict.confirmedModel : null),
                ...(verdict.evidenceSource ? { modelEvidenceSource: verdict.evidenceSource } : {}), ...(verdict.evidenceAt ? { modelEvidenceAt: verdict.evidenceAt } : {}),
                ...(verdict.confirmedReasoningEffort !== undefined ? { confirmedReasoningEffort: verdict.confirmedReasoningEffort } : {}),
                ...(verdict.reasoningConfirmed !== undefined ? { reasoningConfirmed: verdict.reasoningConfirmed } : {}),
                ...(verdict.reasoningMismatch !== undefined ? { reasoningMismatch: verdict.reasoningMismatch } : {}),
                ...(verdict.evidenceSource === 'agy_transcript' && verdict.confirmedReasoningEffort ? { reasoningEvidenceSource: 'agy_transcript' as const } : {}),
                warning: verdict.ok ? null : (verdict.reason ?? 'model_unconfirmed'),
              }
              ctx.onModelStatusChange?.(this.modelStatus)
              if (!verdict.ok) throw new Error(this.modelStatus.warning ?? 'AGY Router 实际推理模型不匹配')
            } else {
              const fallbackCfgSource = this.configEvidenceSource ?? (this.modelStatus?.modelEvidenceSource === 'agy_transcript' ? 'acp_config_options' : (this.modelStatus?.modelEvidenceSource ?? null))
              this.modelStatus = {
                ...(this.modelStatus ?? { requestedModel: reqModel, confirmedModel: null, modelConfirmed: false, modelMismatch: false, requestedReasoningEffort: reqEffort, confirmedReasoningEffort: null, reasoningConfirmed: !reqEffort, reasoningMismatch: false, warning: null }),
                modelUnconfirmed: true, runtimeModelConfirmed: false, runtimeConfirmedModel: null, modelEvidenceSource: fallbackCfgSource, modelEvidenceAt: null,
                warning: 'model_unconfirmed: 当前回合缺少实际推理记录，未沿用上轮运行时证明',
              }
              ctx.onModelStatusChange?.(this.modelStatus)
            }
          }
          return { reply: this.replyText.trim() || '已完成处理。', hostSessionId: sessionId, modelStatus: this.modelStatus }
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error)
          if (attempt === 0 && !this.isClosed() && !this.replyText && isColdBootModelCatalogError(errMsg)) {
            await this.terminate('cold_boot_prompt_retry')
            await sleep(500)
            continue
          }
          await this.terminate('turn_error')
          throw error
        } finally {
          this.turnInFlight = false
        }
      }
      throw new Error('AGY 常驻 Router 回合失败')
    } finally {
      this.activeCtx = null
    }
  }

  async terminate(_reason?: string): Promise<void> {
    const child = this.child
    const pgid = this.pgid
    this.child = null
    this.pgid = null
    this.hostSessionId = null
    this.modelsObj = {}
    this.configEvidenceSource = null
    this.buffer = ''
    this.replyText = ''
    this.turnError = null
    rejectAllRouterPending(this.pending, '常驻 Router 会话已终止')
    if (child && !child.killed) {
      try { child.stdin?.end() } catch {}
    }
    if (pgid && pgid > 0) {
      await terminateProcessGroup(pgid, { stopGraceMs: this.stopGraceMs })
    }
  }
}
