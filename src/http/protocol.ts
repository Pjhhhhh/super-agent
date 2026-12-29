/** @author Pjh */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  parseAccessMode,
  parseAgentRole,
  parseExecutionPoolKey,
  parseGitDeliveryMode,
  parseOptionalReasoningEffort,
  type AccessMode,
  type ChannelContext,
  type OutboxRecord,
  type PoolKey,
  type ReasoningEffort,
  type TaskInput,
  type TicketSummaryView,
} from '../contracts.ts'

export interface JsonRpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface RouterSession {
  readonly id: string
  readonly multiplexed: boolean
  readonly explicitClientSession: boolean
  readonly boundSurface?: PoolKey
  readonly requireOutboxAck?: boolean
  readonly workspaceBound: boolean
  readonly whenIdle?: boolean
  readonly residentRouter?: boolean
  channel?: ChannelContext
  defaultWorkspace?: string
  pendingClientSessionId?: string
  readonly sseClients: Set<ServerResponse>
}

export type WaitWakeReason = 'settled' | 'attention' | 'blocked' | 'timeout' | 'empty' | 'cancelled' | 'daemon_stopping'

export interface WaitRegistration {
  readonly workspace?: string | undefined
  readonly ticketIds: readonly string[] | null
  readonly trackedTicketIds?: ReadonlySet<string> | null
  readonly surface?: PoolKey
  readonly clientSessionId?: string
  readonly resolve: (result: Record<string, unknown>) => void
  readonly timer: ReturnType<typeof setTimeout>
  cleanup?: () => void
  settled: boolean
}

export const RECENT_OUTBOX_LIMIT = 20
export const DEFAULT_WAIT_TIMEOUT_MS = 45_000

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'utf8')
  const b = Buffer.from(bHex, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function asObj(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

export function readBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1]!.trim() : null
}

export function normalizeLocalOrigins(origins?: readonly string[]): ReadonlySet<string> {
  const allowed = new Set<string>()
  if (!origins) return allowed
  for (const raw of origins) {
    const trimmed = raw.trim()
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error(`allowOrigins 包含非法 Origin: ${raw}`)
    }
    const host = parsed.hostname.toLowerCase()
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !isLoopback) {
      throw new Error(`allowOrigins 仅允许本机环回 Origin: ${raw}`)
    }
    allowed.add(parsed.origin)
  }
  return allowed
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) {
        fail(new Error('请求体超过 4 MiB 上限'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('JSON 请求体解析失败'))
      }
    })
    req.on('error', err => fail(err instanceof Error ? err : new Error(String(err))))
  })
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

export function rpcOk(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result }
}

export function rpcErr(id: string | number | null | undefined, code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

export function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value
}

export function parseOptionalEffort(value: unknown): ReasoningEffort | undefined {
  return parseOptionalReasoningEffort(value)
}

export function parseOptionalModel(value: unknown, field = 'newModel'): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string' && value.trim()) return value.trim()
  throw new Error(`${field} 必须为非空字符串`)
}

export function parseOptionalNonNegativeInt(value: unknown, field = 'foregroundRevision'): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  throw new Error(`${field} 必须为非负整数`)
}

export function compactTicketForRouter(ticket: TicketSummaryView) {
  return {
    id: ticket.id,
    coreId: ticket.coreId,
    surface: ticket.surface,
    ...(ticket.originSurface !== undefined ? { originSurface: ticket.originSurface } : {}),
    poolKey: ticket.poolKey,
    clientSessionId: ticket.clientSessionId,
    foregroundRevision: ticket.foregroundRevision ?? 0,
    workspace: ticket.workspace,
    repoCommonDir: ticket.repoCommonDir,
    isolateWorktree: ticket.isolateWorktree,
    title: ticket.title,
    role: ticket.role,
    mode: ticket.mode,
    gitDeliveryMode: ticket.gitDeliveryMode,
    status: ticket.status,
    requirementsVersion: ticket.requirementsVersion,
    assignmentId: ticket.assignmentId,
    generation: ticket.generation,
    threadId: ticket.threadId,
    holdsSlot: ticket.holdsSlot,
    dependencies: ticket.dependencies,
    waitReason: ticket.waitReason,
    ...(ticket.rateLimit ? { rateLimit: ticket.rateLimit } : {}),
    ...(ticket.queueReason !== undefined ? { queueReason: ticket.queueReason } : {}),
    ...(ticket.specifiedModel !== undefined ? { specifiedModel: ticket.specifiedModel } : {}),
    ...(ticket.specifiedReasoningEffort !== undefined ? { specifiedReasoningEffort: ticket.specifiedReasoningEffort } : {}),
    ...(ticket.modelLocked !== undefined ? { modelLocked: ticket.modelLocked } : {}),
    ...(ticket.requestedModel !== undefined ? { requestedModel: ticket.requestedModel } : {}),
    ...(ticket.selectedModel !== undefined ? { selectedModel: ticket.selectedModel } : {}),
    ...(ticket.resolvedModelId !== undefined ? { resolvedModelId: ticket.resolvedModelId } : {}),
    ...(ticket.hostModelName !== undefined ? { hostModelName: ticket.hostModelName } : {}),
    ...(ticket.confirmedModel !== undefined ? { confirmedModel: ticket.confirmedModel } : {}),
    ...(ticket.modelConfirmed !== undefined ? { modelConfirmed: ticket.modelConfirmed } : {}),
    ...(ticket.modelMismatch !== undefined ? { modelMismatch: ticket.modelMismatch } : {}),
    ...(ticket.modelUnconfirmed !== undefined ? { modelUnconfirmed: ticket.modelUnconfirmed } : {}),
    ...(ticket.modelEvidenceSource !== undefined ? { modelEvidenceSource: ticket.modelEvidenceSource } : {}),
    ...(ticket.modelEvidenceAt !== undefined ? { modelEvidenceAt: ticket.modelEvidenceAt } : {}),
    ...(ticket.acpVersion !== undefined ? { acpVersion: ticket.acpVersion } : {}),
    ...(ticket.modelEvidenceLogPath !== undefined ? { modelEvidenceLogPath: ticket.modelEvidenceLogPath } : {}),
    ...(ticket.runtimeModelConfirmed !== undefined ? { runtimeModelConfirmed: ticket.runtimeModelConfirmed } : {}),
    ...(ticket.runtimeConfirmedModel !== undefined ? { runtimeConfirmedModel: ticket.runtimeConfirmedModel } : {}),
    ...(ticket.requestedReasoningEffort !== undefined ? { requestedReasoningEffort: ticket.requestedReasoningEffort } : {}),
    ...(ticket.confirmedReasoningEffort !== undefined ? { confirmedReasoningEffort: ticket.confirmedReasoningEffort } : {}),
    ...(ticket.reasoningConfirmed !== undefined ? { reasoningConfirmed: ticket.reasoningConfirmed } : {}),
    ...(ticket.reasoningMismatch !== undefined ? { reasoningMismatch: ticket.reasoningMismatch } : {}),
    ...(ticket.reasoningEvidenceSource !== undefined ? { reasoningEvidenceSource: ticket.reasoningEvidenceSource } : {}),
    ...(ticket.orchestratorConfig !== undefined ? { orchestratorConfig: ticket.orchestratorConfig } : {}),
    ...(ticket.orchestratorProof !== undefined ? { orchestratorProof: ticket.orchestratorProof } : {}),
    ...(ticket.modelWarning !== undefined ? { modelWarning: ticket.modelWarning } : {}),
    ...(ticket.retryAt !== undefined ? { retryAt: ticket.retryAt } : {}),
    ...(ticket.retryAtKnown !== undefined ? { retryAtKnown: ticket.retryAtKnown } : {}),
    ...(ticket.account !== undefined ? { account: ticket.account } : {}),
    ...(ticket.priority !== undefined ? { priority: ticket.priority } : {}),
    ...(ticket.parentTicketId !== undefined ? { parentTicketId: ticket.parentTicketId } : {}),
    ...(ticket.childTicketIds !== undefined ? { childTicketIds: ticket.childTicketIds } : {}),
    deliveryStage: ticket.deliveryStage,
    ...(ticket.childBlockers?.length ? { childBlockers: ticket.childBlockers } : {}),
    ...(ticket.verification ? { verification: ticket.verification } : {}),
    ...(ticket.stopState && ticket.stopState !== 'none' ? { stopState: ticket.stopState } : {}),
    ...(ticket.retainedServices?.length ? { retainedServices: ticket.retainedServices } : {}),
    ...(ticket.inputDeliveries?.length ? { inputDeliveries: ticket.inputDeliveries } : {}),
    ...(ticket.explicitPool ? { explicitPool: ticket.explicitPool } : {}),
    ...(ticket.migrationFrozen ? { migrationFrozen: true } : {}),
    summary: ticket.summary ? truncateText(ticket.summary, 300) : null,
    tokenUsage: ticket.tokenUsage,
    updatedAt: ticket.updatedAt,
    ref: ticket.ref,
    refs: ticket.refs,
  }
}

export function slimTicketForResidentRouter(t: ReturnType<typeof compactTicketForRouter>) {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    mode: t.mode,
    poolKey: t.poolKey,
    generation: t.generation,
    workspace: t.workspace,
    holdsSlot: t.holdsSlot,
    waitReason: t.waitReason ?? null,
    deliveryStage: t.deliveryStage,
    requestedModel: t.requestedModel ?? null,
    confirmedModel: t.confirmedModel ?? null,
    updatedAt: t.updatedAt,
    ...(typeof t.summary === 'string' && t.summary ? { summary: truncateText(t.summary, 180) } : {}),
  }
}

export function slimDispatchForResidentRouter(dispatch: unknown) {
  const rec = asObj(dispatch)
  const launched = Array.isArray(rec.launched) ? rec.launched.length : 0
  const queued = Array.isArray(rec.queued) ? rec.queued.length : 0
  const stopped = Array.isArray(rec.stopped) ? rec.stopped.length : 0
  const errors = Array.isArray(rec.errors) ? rec.errors.length : 0
  return {
    startedCount: typeof rec.startedCount === 'number' ? rec.startedCount : launched,
    queuedCount: typeof rec.queuedCount === 'number' ? rec.queuedCount : queued,
    ...(stopped > 0 ? { stoppedCount: stopped } : {}),
    ...(errors > 0 ? { errorCount: errors } : {}),
  }
}

export function compactOutboxForRouter(items: readonly OutboxRecord[], limit = 6) {
  return items.slice(-limit).map(item => ({
    id: item.id,
    kind: item.kind,
    ticketId: item.ticketId ?? null,
    status: item.status,
    immediate: item.immediate,
    text: truncateText(item.text, 260),
  }))
}

export function assertNoRemovedReviewModeFields(obj: Record<string, unknown>): void {
  for (const field of ['autoReview', 'reviewerCount', 'maxReworkRounds', 'reviewRequired', 'reviewTargetTicketId'] as const) {
    if (Object.prototype.hasOwnProperty.call(obj, field) && obj[field] !== undefined) {
      throw new Error(`参数 ${field} 已移除：Super Agent 不再提供内置复核或双审状态机`)
    }
  }
}

export function parseTaskInputs(rawTasks: unknown): TaskInput[] {
  if (!Array.isArray(rawTasks)) throw new Error('tasks 必须为数组')
  return rawTasks.map(item => {
    const obj = asObj(item)
    const deps = Array.isArray(obj.dependencies)
      ? obj.dependencies.filter((d): d is string => typeof d === 'string')
      : undefined
    const targetPool = obj.targetPool !== undefined ? parseExecutionPoolKey(obj.targetPool, 'targetPool') : undefined
    if (obj.isolateWorktree !== undefined && typeof obj.isolateWorktree !== 'boolean') {
      throw new Error('isolateWorktree 必须为布尔值')
    }
    const mode: AccessMode | 'read' = obj.mode === 'read' ? 'read' : parseAccessMode(obj.mode ?? 'live_read')
    const role = obj.role === 'analysis' ? 'analysis' : parseAgentRole(obj.role ?? 'worker')
    const gitDeliveryMode = obj.gitDeliveryMode !== undefined ? parseGitDeliveryMode(obj.gitDeliveryMode) : undefined
    const threads = Array.isArray(obj.threads)
      ? obj.threads.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : undefined
    const model = parseOptionalModel(obj.model, 'model')
    const provider = typeof obj.provider === 'string' && obj.provider.trim() ? obj.provider.trim() : undefined
    const reasoningEffort = parseOptionalEffort(obj.reasoningEffort)
    const account = typeof obj.account === 'string' && obj.account.trim() ? obj.account.trim() : undefined
    assertNoRemovedReviewModeFields(obj)
    if (obj.allowSubagents !== undefined && typeof obj.allowSubagents !== 'boolean') {
      throw new Error('allowSubagents 必须为布尔值')
    }
    return {
      ...(typeof obj.key === 'string' ? { key: obj.key } : {}),
      title: typeof obj.title === 'string' ? obj.title : '',
      instructions: String(obj.instructions ?? ''),
      mode,
      role,
      ...(deps !== undefined ? { dependencies: deps } : {}),
      ...(targetPool !== undefined ? { targetPool } : {}),
      ...(obj.isolateWorktree !== undefined ? { isolateWorktree: obj.isolateWorktree } : {}),
      ...(gitDeliveryMode !== undefined ? { gitDeliveryMode } : {}),
      ...(threads !== undefined ? { threads } : {}),
      ...(typeof obj.priority === 'number' && Number.isFinite(obj.priority) ? { priority: obj.priority } : {}),
      ...(typeof obj.budgetTokens === 'number' && Number.isFinite(obj.budgetTokens) ? { budgetTokens: obj.budgetTokens } : {}),
      ...(obj.complexity === 'simple' || obj.complexity === 'standard' || obj.complexity === 'complex'
        ? { complexity: obj.complexity } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(typeof obj.modelLocked === 'boolean' ? { modelLocked: obj.modelLocked } : {}),
      ...(account !== undefined ? { account } : {}),
      ...(obj.allowSubagents === true ? { allowSubagents: true } : {}),
    }
  })
}

export class AdminBackupAbortError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AdminBackupAbortError'
  }
}
