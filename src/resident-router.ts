import { randomBytes, randomUUID, } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, } from 'node:fs'
import { join, } from 'node:path'
import {
  AgyRouterHostDriver,
  asRecord,
  buildSanitizedRouterEnv,
  RESIDENT_ROUTER_TOKEN_HEADER,
  sleep,
  type RouterHostDriver,
  type RouterHostTurnContext,
  type RouterHostTurnOutput,
} from './adapters/agy-router-driver.ts'
import { CodexRouterHostDriver } from './adapters/codex-router-driver.ts'
import { isRouterPermissionAllowed } from './workspace-guard.ts'
import { resolveFastControlTarget } from './receipt-format.ts'

export {
  AgyRouterHostDriver,
  buildSanitizedRouterEnv,
  CodexRouterHostDriver,
  isRouterPermissionAllowed,
  RESIDENT_ROUTER_TOKEN_HEADER,
  type RouterHostDriver,
  type RouterHostTurnContext,
  type RouterHostTurnOutput,
}
import {
  aggregateTokenUsage,
  isNoWorkspace,
  NO_WORKSPACE_SCOPE,
  parseTokenUsage,
  resolveDefaultExecutionPool,
  type ChannelContext,
  type ControlAction,
  type ExecutionPoolKey,
  type PoolKey,
  type RoleModel,
  type TokenUsageSummary,
} from './contracts.ts'
import { IndependentWatchdog } from './independent-watchdog.ts'
import { buildRouterContinuityLines, recordRouterTurnDigest } from './router-context-cache.ts'
import { createDisabledRouterHostDriver, isFeatureEnabled } from './features.ts'
import {
  applyTurnEnvelopeToToolArgs,
  buildLocalChannelRef,
  buildResidentRouterPrompt,
  extractOpMetadata,
  extractUsageCandidate,
  hasQuestionOrQuoteFraming,
  isMutatingToolCall,
  isQuestionLikeOrAmbiguousForAttention,
  parseExplicitOptionMatch,
  parsePositiveIntEnv,
  parseSoftTimeoutEnv,
  resolveDefaultRouterModel,
  sha256Hex,
  stripTerminalCommandPunctuation,
  timingSafeHexEqual,
  turnEnvelopeKey,
} from './router/helpers.ts'
import type {
  AppliedRouterOp,
  FastPathMatch,
  LiveRouterHostSlot,
  PersistedResidentRouterState,
  PersistedRouterTriggerDoc,
  QueuedTurnItem,
  ResidentRouterContextSnapshot,
  ResidentRouterHandler,
  ResidentRouterHandlerInput,
  ResidentRouterHandlerResult,
  ResidentRouterModelStatus,
  ResidentRouterOptions,
  ResidentRouterTurnRequest,
  ResidentRouterTurnResponse,
  RouterReconcileSummary,
  RouterTurnBinding,
  TurnEnvelope,
} from './router/types.ts'

export {
  applyTurnEnvelopeToToolArgs,
  buildResidentRouterPrompt,
  turnEnvelopeKey,
}

export type {
  AppliedRouterOp,
  PersistedRouterTriggerDoc,
  ResidentRouterContextSnapshot,
  ResidentRouterHandler,
  ResidentRouterHandlerInput,
  ResidentRouterHandlerResult,
  ResidentRouterModelStatus,
  ResidentRouterOptions,
  ResidentRouterTurnRequest,
  ResidentRouterTurnResponse,
  RouterReconcileSummary,
  RouterTurnBinding,
  TurnEnvelope,
}

export const DEFAULT_SOFT_TIMEOUT_MS = 13_500
const DEFAULT_HARD_TIMEOUT_MS = 60_000
const DEFAULT_STOP_GRACE_MS = 1_500
const DEFAULT_MAX_SESSION_TURNS = 35
const DEFAULT_MAX_SESSION_CACHED_TOKENS = 1_000_000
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
    this.softTimeoutMs = options.softTimeoutMs ?? parseSoftTimeoutEnv() ?? DEFAULT_SOFT_TIMEOUT_MS
    this.hardTimeoutMs = options.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
    this.maxSessionTurns = options.maxSessionTurns ?? parsePositiveIntEnv('SA_ROUTER_MAX_SESSION_TURNS') ?? DEFAULT_MAX_SESSION_TURNS
    this.maxSessionCachedTokens = options.maxSessionCachedTokens ?? parsePositiveIntEnv('SA_ROUTER_MAX_SESSION_CACHED_TOKENS') ?? DEFAULT_MAX_SESSION_CACHED_TOKENS
    this.routerEmptyCwd = join(options.paths.homeDir, 'router-empty-cwd')
    this.hostSlots = {
      'agy-cli': this.createHostSlot('agy-cli', agyModel),
      'codex-cli': this.createHostSlot('codex-cli', codexModel),
    }
    this.routerModel = this.hostSlots[this.routerHost].model
    this.lastActiveHost = this.routerHost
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
    const customDriver = this.options.hostDrivers?.[host]
    const driver: RouterHostDriver = customDriver ?? (
      host === 'codex-cli'
        ? (isFeatureEnabled(this.options.domain.getSettings(), 'codexSurface')
            ? new CodexRouterHostDriver({ paths: this.options.paths, codexBin: this.options.codexBin, stopGraceMs: this.stopGraceMs, isClosed: () => this.closed })
            : createDisabledRouterHostDriver('codex-cli', 'codexSurface'))
        : new AgyRouterHostDriver({ paths: this.options.paths, agyBin: this.options.agyBin, stopGraceMs: this.stopGraceMs, isClosed: () => this.closed })
    )
    return {
      host,
      model,
      driver,
      activeSessionToken: null,
      activeSessionTokenHash: null,
      currentSessionTokenUsage: null,
      latestAgyTurnUsage: null,
      sessionTurnCount: 0,
      sessionCachedTokens: 0,
      rotationCount: 0,
      hostSessionId: null,
      modelStatus: null,
      lastClientSessionId: null,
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

  hasActiveWindowTurn(surface: PoolKey, clientSessionId: string): boolean {
    return (this.activeWindowTurnCounts.get(`${surface}\0${clientSessionId}`) ?? 0) > 0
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

  private recordUsageFromPayload(slot: LiveRouterHostSlot, payload: unknown, source: 'agy-cli' | 'codex-app-server', inFlight: boolean): void {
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
    if (inFlight) {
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

    const explainMatch = isFeatureEnabled(domain.getSettings(), 'independentWatchdog') ? /^(为什么卡住|查看原因)\s*(T-\d+)$/i.exec(trimmed) : null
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

    const takeoverMatch = isFeatureEnabled(domain.getSettings(), 'crossSurfaceTakeover') ? /^\/sa\s+takeover\s+(T-\d+)\s+(\d+)$/i.exec(trimmed) : null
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
        const ticketLabel = domain.get(id)?.title ? `「${domain.get(id)!.title}」` : id
        return {
          kind: 'control',
          ticketId: id,
          reply: `${ticketLabel} 已提交控制，当前状态 ${latestStatus}。`,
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
            reply: `已通过 Fast Path 直通将补充指令送达${domain.get(id)?.title ? `「${domain.get(id)?.title}」` : id}。`,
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
          reply: `已答复并推进${domain.get(resolved.id)?.title ? `「${domain.get(resolved.id)?.title}」` : resolved.id}。`,
        }
      } catch (error) {
        return {
          kind: 'attention_reply',
          attentionId: att.id,
          reply: `答复 ${att.id} 失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }

    const fastControl = !hasQuestionOrQuoteFraming(trimmed)
      ? resolveFastControlTarget(trimmed, [...snapshot.activeTickets, ...snapshot.recentTerminalTickets.filter(t => t.status === 'failed')])
      : null
    if (fastControl) {
      const { action, target } = fastControl
      if (domain.canReadReference(target.id, envelope.workspace, channel)) {
        try {
          const expectedRev = target.foregroundRevision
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
          const targetLabel = target.title ? `「${target.title}」` : target.id
          return {
            kind: 'control',
            ticketId: target.id,
            reply: `${targetLabel} 已提交控制，当前状态 ${latestStatus}。`,
          }
        } catch (error) {
          const targetLabel = target.title ? `「${target.title}」` : target.id
          return {
            kind: 'control',
            ticketId: target.id,
            reply: `${targetLabel} 控制失败：${error instanceof Error ? error.message : String(error)}`,
          }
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
            reply: `已直接答复「${only.title}」的待决事项并继续推进。`,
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
      if (normalized.tokenUsage) this.recordTokenUsage(normalized.tokenUsage)
      else this.persistState()
      recordRouterTurnDigest({ store: this.options.domain.store, envelope, items: batch.map(i => ({ triggerId: i.triggerId, text: i.text })), reply: normalized.reply, appliedOps: this.activeBatchAppliedOps, at: new Date().toISOString() })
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

  private shouldRotateSession(slot: LiveRouterHostSlot): boolean {
    return slot.sessionTurnCount >= this.maxSessionTurns
      || slot.sessionCachedTokens >= this.maxSessionCachedTokens
  }

  private async executeWithHostSession(input: ResidentRouterHandlerInput, slot: LiveRouterHostSlot): Promise<ResidentRouterHandlerResult> {
    if (slot.driver.isLive() && this.shouldRotateSession(slot)) {
      await this.terminateLiveProcess(slot)
      slot.rotationCount += 1
      this.persistState()
    }
    const previousClientSessionId = slot.lastClientSessionId
    const includeTurnDigest = !slot.driver.isLive() || slot.sessionTurnCount === 0
    const continuityLines = buildRouterContinuityLines({
      domain: this.options.domain,
      envelope: input.envelope,
      includeTurnDigest,
    })
    const prompt = buildResidentRouterPrompt({
      envelope: input.envelope,
      items: input.items,
      snapshot: input.snapshot,
      routerHost: slot.host,
      previousClientSessionId,
      continuityLines,
    })
    if (input.envelope.kind === 'window') {
      slot.lastClientSessionId = input.envelope.clientSessionId
    }
    slot.latestAgyTurnUsage = null
    try {
      const result: RouterHostTurnOutput = await slot.driver.executeTurn({
        mcpUrl: input.mcpUrl,
        prompt,
        model: slot.model,
        hardTimeoutMs: this.hardTimeoutMs,
        emptyCwd: this.ensureEmptyCwd(),
        rotateSessionToken: () => this.rotateSessionToken(slot),
        onSessionSpawned: (sessionId, modelStatus) => {
          slot.hostSessionId = sessionId
          slot.modelStatus = modelStatus
          this.persistState()
        },
        onModelStatusChange: modelStatus => {
          slot.modelStatus = modelStatus
          this.persistState()
        },
        onUsagePayload: (payload, source, inFlight) => {
          this.recordUsageFromPayload(slot, payload, source, inFlight)
        },
        onUnexpectedExit: () => {
          this.archiveCurrentSessionUsage(slot)
          this.invalidateSessionToken(slot)
          slot.hostSessionId = null
          slot.sessionTurnCount = 0
          slot.sessionCachedTokens = 0
          this.persistState()
        },
      })
      slot.hostSessionId = result.hostSessionId
      slot.modelStatus = result.modelStatus
      slot.sessionTurnCount += 1
      if (slot.host === 'codex-cli') {
        slot.sessionCachedTokens = slot.currentSessionTokenUsage?.cachedInputTokens ?? slot.sessionCachedTokens
      } else {
        const readLatestAgyUsage = (): TokenUsageSummary | null => slot.latestAgyTurnUsage
        const cachedDelta = readLatestAgyUsage()?.cachedInputTokens ?? 0
        slot.sessionCachedTokens = Math.max(slot.sessionCachedTokens, slot.currentSessionTokenUsage?.cachedInputTokens ?? 0) + cachedDelta
      }
      this.persistState()
      return { reply: result.reply || '已完成处理。' }
    } catch (error) {
      await this.terminateLiveProcess(slot)
      throw error
    } finally {
      if (slot.latestAgyTurnUsage) {
        const usage = slot.latestAgyTurnUsage
        slot.latestAgyTurnUsage = null
        this.recordTokenUsage(usage)
      }
    }
  }

  private async terminateLiveProcess(slot: LiveRouterHostSlot): Promise<void> {
    this.archiveCurrentSessionUsage(slot)
    this.invalidateSessionToken(slot)
    slot.hostSessionId = null
    slot.sessionTurnCount = 0
    slot.sessionCachedTokens = 0
    await slot.driver.terminate()
    this.persistState()
  }

  async close(): Promise<void> {
    this.closed = true
    const drainDeadline = Date.now() + 3_000
    while (this.running && Date.now() < drainDeadline) {
      await sleep(30)
    }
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
