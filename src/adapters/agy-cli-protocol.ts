/** @author Pjh */
import {
  aggregateTokenUsage,
  parseTokenUsage,
  type ModelEvidenceSource,
  type OrchestratorModelProof,
  type ReasoningEffort,
  type RoleModel,
  type TokenUsageSummary,
  type WorkerAsyncEvent,
  type WorkerHandle,
} from '../contracts.ts'
import { extractModelConfigFromUpdate } from '../model-evidence.ts'
import type { SuperAgentPaths } from '../paths.ts'
import {
  evaluateAgyWorkerPermission,
  parsePermissionOptions,
  selectPermissionOutcome,
} from '../workspace-guard.ts'
import {
  AGY_QUOTA_WARNING_PATTERN,
  asRecord,
  firstNonEmptyString,
  isRateLimitSignal,
  withStatus429,
  type AgyCliAttentionBridge,
  type ManagedAgyCliSession,
} from './agy-cli-helpers.ts'
import { applyAgySessionModel } from './agy-model-session.ts'
import { parseRetryAfterFromText } from './agy-report-draft.ts'

export interface AgyRuntimeModelCheck {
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
}

export interface AgyCliProtocolContext {
  readonly adapter: 'agy-cli'
  readonly paths: SuperAgentPaths
  readonly effectiveHome: string
  readonly handshakeTimeoutMs: number
  readonly promptTimeoutMs: number
  readonly getSession: (assignmentId: string) => ManagedAgyCliSession | undefined
  readonly getAttentionBridge: () => AgyCliAttentionBridge | undefined
  readonly getOnTokenUsage: () => ((assignmentId: string, generation: number, usage: TokenUsageSummary) => void) | undefined
  readonly publishAsync: (
    session: ManagedAgyCliSession,
    kind: WorkerAsyncEvent['kind'],
    message: string,
    extra?: { readonly retryAfterMs?: number | null; readonly model?: string | null; readonly stopReason?: string | null },
  ) => void
  readonly resolveAgyLogDirCandidates: (isolatedGeminiDir?: string | null) => string[]
  readonly syncTranscriptUsage: (assignmentId: string, generation: number, hostSessionId: string) => boolean
  readonly verifyRuntimeModelEvidence: (handle: WorkerHandle) => AgyRuntimeModelCheck
  readonly clearIdleTimer: (session: ManagedAgyCliSession) => void
  readonly armIdleTimer: (session: ManagedAgyCliSession) => void
}

export function writeAgyJsonRpc(session: ManagedAgyCliSession, payload: Record<string, unknown>): void {
  const stdin = session.child.stdin
  if (!stdin || stdin.destroyed || stdin.writableEnded) {
    throw new Error('agy acp 子进程标准输入已关闭')
  }
  stdin.write(`${JSON.stringify(payload)}\n`)
}

export function sendAgyRequest(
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
      writeAgyJsonRpc(session, { jsonrpc: '2.0', id, method, params })
    } catch (error) {
      if (timer) clearTimeout(timer)
      session.pendingRequests.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

export function sendAgyNotification(
  session: ManagedAgyCliSession,
  method: string,
  params: Record<string, unknown>,
): void {
  try {
    writeAgyJsonRpc(session, { jsonrpc: '2.0', method, params })
  } catch {}
}

export async function handleAgyPermissionRequest(
  ctx: AgyCliProtocolContext,
  session: ManagedAgyCliSession,
  rpcId: string | number | null,
  params: Record<string, unknown>,
): Promise<void> {
  const options = parsePermissionOptions(params.options)
  const attentionBridge = ctx.getAttentionBridge()
  const verdict = evaluateAgyWorkerPermission({
    params,
    workspaceDir: session.ctx.workspaceDir,
    accessMode: session.ctx.accessMode,
    gitDeliveryMode: session.ctx.gitDeliveryMode ?? 'local_only',
    allowSubagents: session.ctx.allowSubagents === true,
    workerTokenPath: session.ctx.workerTokenPath,
    paths: ctx.paths,
    effectiveHome: ctx.effectiveHome,
    hasAttentionBridge: Boolean(attentionBridge),
    sandboxedTurbo: Boolean(session.seatbeltProfile),
  })
  let allow = false
  if (verdict.decision === 'allow') {
    allow = true
    session.consecutivePermissionDenials = 0
  } else if (verdict.decision === 'ask_attention' && attentionBridge) {
    try {
      const decision = await attentionBridge({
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
  try { writeAgyJsonRpc(session, { jsonrpc: '2.0', id: rpcId, result }) } catch {}
  if (!allow && verdict.decision === 'deny' && session.consecutivePermissionDenials >= 3 && !session.closingIntentionally) {
    sendAgyNotification(session, 'session/cancel', { sessionId: session.sessionId })
    ctx.publishAsync(session, 'error', `连续 ${session.consecutivePermissionDenials} 次权限硬拒绝（${verdict.denialSummary}），已实时中止执行`, { stopReason: session.lastStopReason })
  }
}

export function attachAgyProtocolReader(ctx: AgyCliProtocolContext, session: ManagedAgyCliSession): void {
  let buffer = ''
  session.child.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let newlineIdx = buffer.indexOf('\n')
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx).trim()
      buffer = buffer.slice(newlineIdx + 1)
      if (line) handleAgyInboundLine(ctx, session, line)
      newlineIdx = buffer.indexOf('\n')
    }
  })
  session.child.stderr?.on('data', (chunk: Buffer) => {
    session.stderrTail = `${session.stderrTail}${chunk.toString('utf8')}`.slice(-2048)
  })
}

function reportAgyUsagePayload(ctx: AgyCliProtocolContext, session: ManagedAgyCliSession, payload: unknown): void {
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
  const onTokenUsage = ctx.getOnTokenUsage()
  if (isCumulative) {
    onTokenUsage?.(session.ctx.assignmentId, session.ctx.generation, parsed)
    return
  }
  session.activeTurnUsage = parsed
  const combined = aggregateTokenUsage([session.archivedTurnUsage, session.activeTurnUsage])
  if (combined) {
    onTokenUsage?.(session.ctx.assignmentId, session.ctx.generation, combined)
  }
}

function archiveAgyActiveTurnUsage(session: ManagedAgyCliSession): void {
  if (!session.activeTurnUsage) return
  session.archivedTurnUsage = aggregateTokenUsage([session.archivedTurnUsage, session.activeTurnUsage])
  session.activeTurnUsage = null
}

function handleAgyInboundLine(ctx: AgyCliProtocolContext, session: ManagedAgyCliSession, line: string): void {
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
      reportAgyUsagePayload(ctx, session, msg.params)
      const params = asRecord(msg.params)
      const update = asRecord(params.update)
      const observedCfg = extractModelConfigFromUpdate(update)
      if (observedCfg) {
        session.observedModelConfig = observedCfg
      }
      if (update.sessionUpdate === 'agent_message_chunk') {
        session.consecutivePermissionDenials = 0
        const content = asRecord(update.content)
        const text = typeof content.text === 'string' ? content.text : ''
        if (text) {
          session.chunkTail = `${session.chunkTail}${text}`.slice(-2048)
          if (AGY_QUOTA_WARNING_PATTERN.test(session.chunkTail)) {
            session.quotaWarning = session.chunkTail.trim()
            if (!session.quotaReported) {
              session.quotaReported = true
              ctx.publishAsync(session, 'rate_limit', session.quotaWarning, {
                retryAfterMs: parseRetryAfterFromText(session.chunkTail),
                model: session.confirmedModel ?? session.requestedModel,
              })
            }
          }
        }
      } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        session.consecutivePermissionDenials = 0
      } else if (update.sessionUpdate === 'error') {
        const errObj = asRecord(update.error ?? update)
        const errMsg = firstNonEmptyString(errObj.message, update.message, JSON.stringify(update))
        const is429 = isRateLimitSignal(errObj.code, errMsg)
        if (is429) {
          session.quotaWarning = errMsg
          if (!session.quotaReported) {
            session.quotaReported = true
            ctx.publishAsync(session, 'rate_limit', errMsg, {
              retryAfterMs: parseRetryAfterFromText(errMsg),
              model: session.confirmedModel ?? session.requestedModel,
            })
          }
        } else {
          ctx.publishAsync(session, 'error', errMsg, {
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
          ctx.publishAsync(session, 'rate_limit', errMsg, {
            retryAfterMs: parseRetryAfterFromText(errMsg),
            model: session.confirmedModel ?? session.requestedModel,
          })
        }
      } else {
        ctx.publishAsync(session, 'error', errMsg, {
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
      void handleAgyPermissionRequest(ctx, session, rpcId, params)
    } else {
      try {
        writeAgyJsonRpc(session, {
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

export async function tryApplyAgyRoleModel(
  ctx: AgyCliProtocolContext,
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
    logDirCandidates: ctx.resolveAgyLogDirCandidates(session.isolatedGeminiDir),
    pid: session.child.pid ?? null,
    rethrow429: true,
    port: {
      sendRpc: (method, params) => sendAgyRequest(session, method, params, ctx.handshakeTimeoutMs),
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

export function tryRecoverAgyPrematureIdle(
  ctx: AgyCliProtocolContext,
  handle: WorkerHandle,
): { readonly recovered: boolean; readonly reason: string } {
  const session = ctx.getSession(handle.assignmentId)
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
    startAgyAsyncPrompt(ctx, session, nudge)
    return { recovered: true, reason: 'sent_recovery_prompt' }
  }
  return {
    recovered: false,
    reason: `执行因${session.lastPermissionDenial}中止且未提交完工报告（可发送“恢复”重试或“取消”释放）`,
  }
}

export function startAgyAsyncPrompt(
  ctx: AgyCliProtocolContext,
  session: ManagedAgyCliSession,
  text: string,
): void {
  ctx.clearIdleTimer(session)
  session.promptInFlight = true
  session.chunkTail = ''
  session.quotaWarning = null
  session.quotaReported = false
  session.lastPermissionDenial = null
  session.consecutivePermissionDenials = 0
  session.activeTurnUsage = null
  const turnToken = ++session.turnSeq
  const timeoutMs = ctx.promptTimeoutMs > 0 ? ctx.promptTimeoutMs : undefined
  void sendAgyRequest(session, 'session/prompt', {
    sessionId: session.sessionId,
    prompt: [{ type: 'text', text }],
  }, timeoutMs).then(result => {
    if (session.turnSeq === turnToken) {
      reportAgyUsagePayload(ctx, session, result)
      archiveAgyActiveTurnUsage(session)
      ctx.syncTranscriptUsage(session.ctx.assignmentId, session.ctx.generation, session.sessionId)
      session.promptInFlight = false
      const resRec = asRecord(result)
      const rawStop = firstNonEmptyString(resRec.stopReason, resRec.stop_reason)
      const stopReason = rawStop || 'end_turn'
      session.lastStopReason = stopReason
      if (session.quotaWarning) {
        if (!session.quotaReported) {
          session.quotaReported = true
          ctx.publishAsync(session, 'rate_limit', session.quotaWarning, {
            retryAfterMs: parseRetryAfterFromText(session.quotaWarning),
            model: session.confirmedModel ?? session.requestedModel,
            stopReason,
          })
        }
        return
      }
      if (session.requestedModel) {
        const runtimeCheck = ctx.verifyRuntimeModelEvidence({
          adapter: ctx.adapter,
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
          ctx.publishAsync(session, 'error', runtimeCheck.reason ?? '实际推理模型校验未通过', {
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
        ctx.armIdleTimer(session)
        ctx.publishAsync(session, 'idle', 'AGY CLI 已中断旧执行轮并空闲，等待投递新要求', {
          model: session.confirmedModel ?? session.requestedModel,
          stopReason,
        })
        return
      }
      if (stopReason !== 'end_turn') {
        const msg = stopReason === 'cancelled'
          ? 'AGY CLI 执行已取消 (stopReason=cancelled)'
          : `AGY CLI 未正常结束 (stopReason=${stopReason})`
        ctx.publishAsync(session, 'error', msg, {
          model: session.confirmedModel ?? session.requestedModel,
          stopReason,
        })
        return
      }
      ctx.armIdleTimer(session)
      ctx.publishAsync(session, 'idle', 'AGY CLI 当前轮已空闲', {
        model: session.confirmedModel ?? session.requestedModel,
        stopReason,
      })
    }
  }).catch((error: unknown) => {
    if (session.turnSeq !== turnToken) return
    archiveAgyActiveTurnUsage(session)
    ctx.syncTranscriptUsage(session.ctx.assignmentId, session.ctx.generation, session.sessionId)
    session.promptInFlight = false
    if (session.steerCancelRequested && !session.exited && !session.closingIntentionally) {
      session.steerCancelRequested = false
      ctx.armIdleTimer(session)
      ctx.publishAsync(session, 'idle', 'AGY CLI 已中断旧执行轮并空闲，等待投递新要求', {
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
        ctx.publishAsync(session, 'rate_limit', msg, {
          retryAfterMs: parseRetryAfterFromText(combined),
          model: session.confirmedModel ?? session.requestedModel,
        })
      }
      return
    }
    const timedOut = msg.includes('超时')
    const exited = session.exited || msg.includes('提前退出') || msg.includes('标准输入已关闭')
    ctx.publishAsync(session, timedOut ? 'timeout' : exited ? 'exit' : 'error', msg, {
      model: session.confirmedModel ?? session.requestedModel,
    })
  })
}
