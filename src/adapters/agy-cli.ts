/** @author Pjh */
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, } from 'node:fs'
import { homedir } from 'node:os'
import { join, } from 'node:path'
import {
  formatWorkerInputEnvelope,
  isNoWorkspace,
  type AccessMode,
  type DeliveryAck,
  type ExecutorCapabilities,
  type GitDeliveryMode,
  type HostWorkerAdapter,
  type LaunchContext,
  type MissedResultCandidate,
  type ModelEvidenceSource,
  type NativeAttentionBridgeDecision,
  type NativeAttentionBridgeRequest,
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
import { assertModelAndEffortConsistent } from '../model-evidence.ts'
import { evaluateAgyRuntimeEvidence } from '../model-proof.ts'
import { resolveRuntimeFeatureFlags } from '../features.ts'
import { ensureIsolatedAgyGeminiDir, ensureIsolatedAgyWorkerGeminiDir, resolveDefaultAgyBrainDir, resolveIsolatedAgyLogDir, resolveWorkerBrainTarget } from './agy-host.ts'
import { isAgyOrchestratorModel } from './agy-model-session.ts'
import {
  isReadOnlyPermissionAllowed,
  isScopedLocalWorktreeCommandAllowed,
  isScopedReadOnlyWorkspaceCommandAllowed,
} from '../workspace-guard.ts'
import { extractLatestReportDraftFromTranscript, parseRetryAfterFromText, type ExtractedReportDraft } from './agy-report-draft.ts'
import {
  checkAgyInputInHistory,
  collectAgyMissedResult,
  resolveAgyBrainDirCandidates,
  resolveAgyTranscriptPath,
} from './agy-result.ts'
import { readAgySessionTreeUsage, readAgyTranscriptModelEvidence } from './agy-transcript.ts'
export { extractLatestReportDraftFromTranscript, parseRetryAfterFromText, type ExtractedReportDraft }
import {
  findAssignmentProcessIdsAsync,
  isProcessGroupAlive,
  listProcessGroupPids,
  terminateAssignmentProcessTree,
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

import {
  asRecord,
  buildAgyCliResumeCommand,
  buildAgyCliWorkerPrompt,
  DEFAULT_AGY_CLI_ARGS,
  firstNonEmptyString,
  isColdBootModelCatalogError,
  isRateLimitSignal,
  resolveAgyWorkerSpawnArgs,
  sleep,
  SLIM_WORKER_AGENT_UNSUPPORTED_PATTERN,
  stripInheritedHostEnv,
  validateRelativeDirFlags,
  withStatus429,
  type AgyCliAdapterOptions,
  type AgyCliAsyncError,
  type AgyCliAttentionBridge,
  type AgyCliAttentionBridgeDecision,
  type AgyCliAttentionBridgeRequest,
  type ManagedAgyCliSession,
} from './agy-cli-helpers.ts'
import {
  attachAgyProtocolReader,
  handleAgyPermissionRequest,
  sendAgyNotification,
  sendAgyRequest,
  startAgyAsyncPrompt,
  tryApplyAgyRoleModel,
  tryRecoverAgyPrematureIdle,
  type AgyCliProtocolContext,
} from './agy-cli-protocol.ts'

export {
  buildAgyCliResumeCommand,
  buildAgyCliWorkerPrompt,
  DEFAULT_AGY_CLI_ARGS,
  type AgyCliAdapterOptions,
  type AgyCliAsyncError,
  type AgyCliAttentionBridge,
  type AgyCliAttentionBridgeDecision,
  type AgyCliAttentionBridgeRequest,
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
  private disableSlimWorkerAgentFlags = false
  private closed = false

  constructor(private readonly options: AgyCliAdapterOptions) {
    this.agyBin = options.agyBin ?? 'agy'
    this.usesDefaultBaseArgs = !options.baseArgs
    this.useSeatbelt = Boolean(options.useSeatbelt && (options.seatbeltFeatureEnabled ?? resolveRuntimeFeatureFlags({ homeDir: options.paths.homeDir }).seatbelt))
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
    this.transcriptBrainDir = options.transcriptBrainDir?.trim() || resolveDefaultAgyBrainDir('agy-cli', this.effectiveHome)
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

  setNativeAttentionBridge(
    bridge: (request: NativeAttentionBridgeRequest) => Promise<NativeAttentionBridgeDecision>,
  ): void {
    this.attentionBridge = async request => {
      const session = this.sessions.get(request.assignmentId)
      const decision = await bridge({
        method: 'item/commandExecution/requestApproval',
        requestId: `agy-${request.assignmentId}-${request.generation}-${Date.now()}`,
        ticketId: request.ticketId,
        assignmentId: request.assignmentId,
        generation: request.generation,
        ...(session?.sessionId ? { threadId: session.sessionId } : {}),
        itemId: '',
        rawParams: {},
        kind: request.kind,
        prompt: request.prompt,
        options: request.options ?? [],
      })
      return { allow: decision.allow, ...(decision.reply !== undefined ? { reply: decision.reply } : {}) }
    }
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

  private protocolCtx(): AgyCliProtocolContext {
    return {
      adapter: this.adapter,
      paths: this.options.paths,
      effectiveHome: this.effectiveHome,
      handshakeTimeoutMs: this.handshakeTimeoutMs,
      promptTimeoutMs: this.promptTimeoutMs,
      getSession: assignmentId => this.sessions.get(assignmentId),
      getAttentionBridge: () => this.attentionBridge,
      getOnTokenUsage: () => this.onTokenUsage,
      publishAsync: (session, kind, message, extra) => this.publishAsync(session, kind, message, extra),
      resolveAgyLogDirCandidates: isolatedGeminiDir => this.resolveAgyLogDirCandidates(isolatedGeminiDir),
      syncTranscriptUsage: (assignmentId, generation, hostSessionId) => this.syncTranscriptUsage(assignmentId, generation, hostSessionId),
      verifyRuntimeModelEvidence: handle => this.verifyRuntimeModelEvidence(handle),
      clearIdleTimer: session => this.clearIdleTimer(session),
      armIdleTimer: session => this.armIdleTimer(session),
    }
  }

  private handlePermissionRequest(
    session: ManagedAgyCliSession,
    rpcId: string | number | null,
    params: Record<string, unknown>,
  ): Promise<void> {
    return handleAgyPermissionRequest(this.protocolCtx(), session, rpcId, params)
  }

  private resolveBrainDirCandidates(assignmentId?: string | null, generation?: number | null): string[] {
    if (this.explicitTranscriptBrainDir) {
      return resolveAgyBrainDirCandidates({ extraBrainDirs: [this.transcriptBrainDir] })
    }
    return resolveAgyBrainDirCandidates({
      homeDir: this.options.paths.homeDir,
      assignmentId,
      generation,
      extraBrainDirs: [this.transcriptBrainDir],
    })
  }

  private syncTranscriptUsage(assignmentId: string, generation: number, hostSessionId: string): boolean {
    if (!hostSessionId) return false
    for (const brainDir of this.resolveBrainDirCandidates(assignmentId, generation)) {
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

  private readRuntimeModelEvidence(hostSessionId: string, minTimestamp?: string | null, assignmentId?: string | null, generation?: number | null) {
    if (!hostSessionId) return null
    for (const brainDir of this.resolveBrainDirCandidates(assignmentId, generation)) {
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
      ? this.readRuntimeModelEvidence(handle.hostSessionId, handle.startedAt ?? null, handle.assignmentId, handle.generation)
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

  private resolveAgyLogDirCandidates(isolatedGeminiDir?: string | null): string[] {
    const workerLog = isolatedGeminiDir ? join(isolatedGeminiDir, 'antigravity-cli', 'log') : null
    const isolatedLog = resolveIsolatedAgyLogDir(this.options.paths.homeDir)
    const defaultLog = join(this.effectiveHome, '.gemini', 'antigravity-cli', 'log')
    const list = [workerLog, isolatedLog, defaultLog].filter((v): v is string => Boolean(v))
    return [...new Set(list)]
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
    return tryRecoverAgyPrematureIdle(this.protocolCtx(), handle)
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
      const { child, workerGeminiDir, seatbeltProfile, usedSlimWorkerAgent } = this.spawnManagedChild({
        assignmentId: ctx.assignmentId, generation: ctx.generation, accessMode: ctx.accessMode,
        workspaceDir: effectiveCwd, repoCommonDir: noWorkspace ? undefined : ctx.repoCommonDir,
        workerTokenPath: ctx.workerTokenPath, model: roleModel.model,
        resolvedOrchestrator: roleModel.resolvedOrchestrator ?? null,
        allowSubagents: ctx.allowSubagents === true, env, noWorkspace,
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

      attachAgyProtocolReader(this.protocolCtx(), session)

      try {
        await sendAgyRequest(
          session,
          'initialize',
          { protocolVersion: 1, clientCapabilities: {} },
          this.handshakeTimeoutMs,
        )
        const workerToken = readFileSync(ctx.workerTokenPath, 'utf8').trim()
        if (!workerToken) {
          throw new Error(`Worker 令牌文件为空: ${ctx.workerTokenPath}`)
        }
        const createdRaw = await sendAgyRequest(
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
        const modelApply = await tryApplyAgyRoleModel(this.protocolCtx(), session, sessionId, roleModel, { currentModelId, modelsObj })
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
        startAgyAsyncPrompt(this.protocolCtx(), session, buildAgyCliWorkerPrompt(ctx, { useSeatbelt: this.seatbeltActive }))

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
        if (session.pgid && session.pgid > 0) try { process.kill(-session.pgid, 'SIGKILL') } catch {}
        const combinedErr = `${error instanceof Error ? error.message : String(error)} ${session.stderrTail}`
        if (usedSlimWorkerAgent && !this.disableSlimWorkerAgentFlags && attempt < maxAttempts && !this.closed && SLIM_WORKER_AGENT_UNSUPPORTED_PATTERN.test(combinedErr)) {
          this.disableSlimWorkerAgentFlags = true
          continue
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
      const shouldInterrupt = batch.some(item => item.kind === 'follow' && item.interrupt !== false)
      if (shouldInterrupt && !session.steerCancelRequested && !session.closingIntentionally) {
        session.steerCancelRequested = true
        sendAgyNotification(session, 'session/cancel', { sessionId: handle.hostSessionId })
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
        reason: batch.some(item => item.kind === 'follow')
          ? 'AGY CLI 当前轮执行中，已排队待当前轮空闲后无损投递追加要求'
          : 'AGY CLI 当前有运行中的 prompt，不支持运行中追加',
      }
    }
    const stdin = session.child.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return { attemptId, accepted: false, reason: 'AGY CLI 会话标准输入已关闭' }
    }
    const mergedText = batch.map(item => formatWorkerInputEnvelope(item, handle)).join('\n\n')
    const nextTurnNum = session.turnSeq + 1
    startAgyAsyncPrompt(this.protocolCtx(), session, mergedText)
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
      sendAgyNotification(session, 'session/cancel', { sessionId: handle.hostSessionId })
      const cancelDeadline = Date.now() + this.cancelGraceMs
      while (Date.now() < cancelDeadline && !session.exited && session.promptInFlight) {
        await sleep(25)
      }
      try { session.child.stdin?.end() } catch {}
    }

    const pgid = handle.pgid
    const sameOwner = !session || (session.pgid === pgid && session.ctx.generation === handle.generation && session.sessionId === handle.hostSessionId)
    await terminateAssignmentProcessTree({
      assignmentId: handle.assignmentId,
      ownedPgid: pgid,
      samePgidOwner: sameOwner,
      stopGraceMs: this.stopGraceMs,
      killWaitMs: 300,
    }).catch(() => {})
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

  private resolveTranscriptPath(
    hostSessionId: string,
    preferFull = false,
    assignmentId?: string | null,
    generation?: number | null,
  ): string | null {
    return resolveAgyTranscriptPath({
      brainDirs: this.resolveBrainDirCandidates(assignmentId, generation),
      hostSessionId,
      preferFull,
    })
  }

  checkInputInHistory(
    handle: WorkerHandle,
    input: WorkerInput,
  ): 'found' | 'missing' | 'unknown' {
    return checkAgyInputInHistory({
      brainDirs: this.resolveBrainDirCandidates(handle.assignmentId, handle.generation),
      handle,
      input,
    })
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
    return collectAgyMissedResult({
      brainDirs: this.resolveBrainDirCandidates(handle.assignmentId, handle.generation),
      handle,
      lastStopReason: active?.lastStopReason ?? null,
      exited: active?.exited === true,
      lastExitCode: active?.lastExitCode ?? null,
      promptInFlight: Boolean(active && !active.exited && active.promptInFlight),
    })
  }

  private spawnManagedChild(p: {
    readonly assignmentId: string; readonly generation: number; readonly accessMode: AccessMode
    readonly workspaceDir: string; readonly repoCommonDir?: string; readonly workerTokenPath: string
    readonly model?: string | null; readonly resolvedOrchestrator: ResolvedOrchestratorSnapshot | null
    readonly allowSubagents?: boolean; readonly env: NodeJS.ProcessEnv; readonly noWorkspace: boolean
  }): { child: ChildProcess; workerGeminiDir: string | null; seatbeltProfile: SeatbeltProfile | null; usedSlimWorkerAgent: boolean } {
    const safeId = p.assignmentId.replace(/[^A-Za-z0-9._-]/g, '_')
    const assignmentTmpDir = join(this.options.paths.homeDir, 'tmp', `${safeId}-g${p.generation}`)
    mkdirSync(assignmentTmpDir, { recursive: true, mode: 0o700 })
    p.env.TMPDIR = assignmentTmpDir; p.env.TMP = assignmentTmpDir; p.env.TEMP = assignmentTmpDir
    const isOrchestrator = isAgyOrchestratorModel(p.model)
    const workerGeminiDir = this.usesDefaultBaseArgs && isOrchestrator
      ? ensureIsolatedAgyWorkerGeminiDir(this.options.paths.homeDir, p.assignmentId, p.generation, p.resolvedOrchestrator)
      : null
    const effectiveGeminiDir = workerGeminiDir || (this.usesDefaultBaseArgs ? ensureIsolatedAgyGeminiDir(this.options.paths.homeDir) : null)
    const { args: spawnArgs, usedSlimWorkerAgent } = resolveAgyWorkerSpawnArgs({
      usesDefaultBaseArgs: this.usesDefaultBaseArgs, baseArgs: this.baseArgs,
      isolatedGeminiDir: effectiveGeminiDir ?? '', accessMode: p.accessMode,
      allowSubagents: p.allowSubagents, isOrchestratorModel: isOrchestrator,
      disableSlimWorkerAgentFlags: this.disableSlimWorkerAgentFlags,
    })
    if (this.usesDefaultBaseArgs && this.useSeatbelt && process.platform === 'darwin' && existsSync(SANDBOX_EXEC_PATH)) {
      p.env.ARCHIFY_CHROME_NO_SANDBOX = '1'
      const extraWritableDirs = effectiveGeminiDir
        ? [effectiveGeminiDir, resolveWorkerBrainTarget(effectiveGeminiDir, this.options.paths.homeDir), assignmentTmpDir]
        : [assignmentTmpDir]
      const seatbeltProfile = buildSeatbeltProfile({
        accessMode: p.accessMode, workspaceDir: p.workspaceDir,
        repoCommonDir: p.noWorkspace ? undefined : p.repoCommonDir,
        superAgentHome: this.options.paths.homeDir, workerTokenPath: p.workerTokenPath, extraWritableDirs,
      })
      return {
        child: spawnWithSeatbelt({ profile: seatbeltProfile, command: this.agyBin, args: spawnArgs, cwd: p.workspaceDir, env: p.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true }),
        workerGeminiDir, seatbeltProfile, usedSlimWorkerAgent,
      }
    }
    return { child: spawn(this.agyBin, spawnArgs, { cwd: p.workspaceDir, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: p.env }), workerGeminiDir, seatbeltProfile: null, usedSlimWorkerAgent }
  }

  async resumeSession(
    handle: WorkerHandle,
    context?: Partial<Pick<LaunchContext, 'ticketId' | 'workspaceDir' | 'repoCommonDir' | 'accessMode' | 'workerMcpUrl' | 'workerTokenPath' | 'role' | 'launchAttemptId' | 'allowSubagents'>>,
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
      assignmentId: handle.assignmentId, generation: handle.generation, accessMode,
      workspaceDir: effCwd, repoCommonDir: noWs ? undefined : repoCommonDir,
      workerTokenPath: context?.workerTokenPath ?? '', model: roleModel?.model ?? handle.requestedModel ?? null,
      resolvedOrchestrator: effOrch, allowSubagents: context?.allowSubagents === true, env, noWorkspace: noWs,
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
    attachAgyProtocolReader(this.protocolCtx(), session)
    try {
      await sendAgyRequest(session, 'initialize', { protocolVersion: 1, clientCapabilities: {} }, this.handshakeTimeoutMs)
      try {
        await sendAgyRequest(session, 'session/resume', { sessionId: sid }, this.handshakeTimeoutMs)
      } catch {
        await sendAgyRequest(session, 'session/load', { sessionId: sid }, this.handshakeTimeoutMs)
      }
      this.sessions.set(handle.assignmentId, session)
      return { resumed: true }
    } catch (error) {
      cleanup()
      return { resumed: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }
}
