/** @author Pjh */
import { execFile, execFileSync } from 'node:child_process'
import { uptime } from 'node:os'
import { promisify } from 'node:util'
import { key } from '../vendor/deepseek/core/index.ts'
import {
  resolveEffectiveExecutionPool,
  type AdapterKind,
  type HostWorkerAdapter,
  type PoolKey,
  type RoleModel,
  type TicketStatus,
  type TicketView,
  type WorkerHandle,
} from './contracts.ts'
import { isProcessGroupAlive } from './adapters/process-group.ts'
import type { Domain } from './domain.ts'
import { handleAutoStopSuspect, normalizeWatchdogErrorSignature } from './watchdog-anomaly.ts'
import { isFeatureEnabled } from './features.ts'
import type { TicketIndexRow, WorkerHandleRow } from './store.ts'

export const DEFAULT_HARD_TIMEOUT_MS = 30 * 60 * 1000
export const DEFAULT_WAKE_GRACE_MS = 120 * 1000
export const DEFAULT_SLEEP_JUMP_THRESHOLD_MS = 15 * 1000
export const DEFAULT_TICKET_COOLDOWN_MS = 15 * 60 * 1000
export const DEFAULT_MAX_CONCURRENT_DIAGNOSTICS = 1
export const DEFAULT_MAX_PER_FINGERPRINT = 2
export const DEFAULT_MAX_SAFE_RECOVERIES = 2

const WATCHDOG_STATE_KIND = 'watchdog_state'
const HEARTBEAT_DOC_ID = 'heartbeat'
const BREAKER_DOC_ID = 'breaker'
const RECOVERY_ALERTS_DOC_ID = 'recovery_alerts'

const ACTIVE_WATCHDOG_STATUSES = new Set<TicketStatus>([
  'launching',
  'running',
  'verifying',
  'pause_requested',
  'cancel_requested',
])
const ENDED_HANDLE_STATUSES = new Set<WorkerHandleRow['status']>([
  'stopped',
  'completed',
  'failed',
  'interrupted',
])

export type WakeDetectionReason = 'none' | 'kern_waketime' | 'clock_jump' | 'monotonic_reset'
export type WatchdogAnomalyKind =
  | 'hard_timeout'
  | 'orphan_quiescent'
  | 'orphan_process_dead'
  | 'orphan_handle_ended'
  | 'host_unreachable'
  | 'fatal_env_error'
  | 'read_loop_spin'
  | 'semantic_repeated_progress'
  | 'semantic_transcript_spin'
  | 'semantic_long_no_checkpoint'

export type CircuitBreakerBlockReason =
  | 'global_concurrency_limit'
  | 'ticket_cooldown'
  | 'fingerprint_limit'

export interface WatchdogHeartbeatState {
  readonly lastWallMs: number
  readonly lastMonotonicMs: number
  readonly lastOffsetMs: number
  readonly lastWakeTimeMs: number | null
  readonly graceUntilMs: number
  readonly updatedAt: string
}

export interface DiagnosticCircuitBreakerState {
  readonly lastDiagnosedAtMsByTicket: Readonly<Record<string, number>>
  readonly fingerprintCounts: Readonly<Record<string, number>>
}

interface WatchdogRecoveryAlertEntry {
  fingerprint: string
  assignmentId: string
  generation: number
  count: number
  autoRecoveries?: number
  exhausted: boolean
  alertedAt: string
}

export interface WatchdogDiagnosisContext {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly poolKey: PoolKey
  readonly role: 'watchdog'
  readonly accessMode: 'live_read'
  readonly roleModel: RoleModel
  readonly workspaceDir: string
  readonly reason: string
  readonly fingerprint: string
}

export interface WatchdogDiagnosisResult {
  readonly summary: string
  readonly recommendation?: string
  readonly evidence?: readonly unknown[]
  readonly autoStopRecommended?: boolean
}

export type WatchdogDiagnoseHook = (
  ctx: WatchdogDiagnosisContext,
) => Promise<WatchdogDiagnosisResult> | WatchdogDiagnosisResult

export type WatchdogDiagnosisOutcome =
  | {
      readonly status: 'executed'
      readonly ticketId: string
      readonly fingerprint: string
      readonly result: WatchdogDiagnosisResult
    }
  | {
      readonly status: 'blocked'
      readonly ticketId: string
      readonly fingerprint: string
      readonly blockReason: CircuitBreakerBlockReason
    }
  | {
      readonly status: 'failed'
      readonly ticketId: string
      readonly fingerprint: string
      readonly error: string
    }
  | {
      readonly status: 'skipped_disabled'
      readonly ticketId: string
      readonly fingerprint: string
    }
  | {
      readonly status: 'skipped_exempt'
      readonly ticketId: string
      readonly fingerprint: string
      readonly exemptReason: 'waiting' | 'rate_limited' | 'normal_wait'
    }

export interface WatchdogReconcileRequest {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly reason: string
}

export interface WatchdogReconcileResult {
  readonly applied: boolean
  readonly ticket: TicketView | undefined
}

export interface WatchdogDiagnosisRequest {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly poolKey: PoolKey
  readonly workspaceDir: string
  readonly reason: string
  readonly fingerprint: string
}

export interface WatchdogReconcileEntry {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly anomaly: WatchdogAnomalyKind
  readonly reason: string
  readonly fingerprint: string
  readonly applied: boolean
  readonly autoRecovered?: boolean
  readonly statusAfter: TicketStatus | null
}

export interface WatchdogReport {
  readonly checkedAt: string
  readonly wakeTimeMs: number | null
  readonly inWakeGrace: boolean
  readonly graceUntilMs: number
  readonly wakeReason: WakeDetectionReason
  readonly inspectedCount: number
  readonly exemptedWaiting: readonly string[]
  readonly exemptedRateLimited: readonly string[]
  readonly exemptedNormalWait?: readonly string[]
  readonly recovered?: readonly string[]
  readonly autoRecovered?: readonly string[]
  readonly reconciled: readonly WatchdogReconcileEntry[]
  readonly diagnoses: readonly WatchdogDiagnosisOutcome[]
}

export interface WatchdogOptions {
  readonly domain: Domain
  readonly adapters?: Partial<Record<AdapterKind, HostWorkerAdapter>>
  readonly clock?: () => string
  readonly clockMs?: () => number
  readonly monotonicMs?: () => number
  readonly wakeTimeProvider?: () => number | null | Promise<number | null>
  readonly isProcessGroupAlive?: (pgid: number) => boolean
  readonly hardTimeoutMs?: number
  readonly wakeGraceMs?: number
  readonly policyResolver?: () => { readonly hardTimeoutMs: number; readonly wakeGraceMs: number }
  readonly sleepJumpThresholdMs?: number
  readonly maxConcurrentDiagnostics?: number
  readonly ticketCooldownMs?: number
  readonly maxPerFingerprint?: number
  readonly maxSafeRecoveries?: number
  readonly diagnose?: WatchdogDiagnoseHook
  readonly semanticProbe?: (
    row: TicketIndexRow,
    handle: WorkerHandleRow,
    wallMs: number,
  ) => {
    readonly kind: WatchdogAnomalyKind
    readonly reason: string
    readonly autoStop?: boolean
    readonly evidence?: readonly string[]
  } | null
}

const execFileAsync = promisify(execFile)
const KERN_WAKETIME_PATTERN = /\{\s*sec\s*=\s*(-?\d+)\s*,\s*usec\s*=\s*(-?\d+)\s*\}/

export function parseKernWakeTime(raw: string): number | null {
  const match = KERN_WAKETIME_PATTERN.exec(raw)
  if (!match) return null
  const sec = Number(match[1])
  const usec = Number(match[2])
  if (!Number.isSafeInteger(sec) || !Number.isSafeInteger(usec)) return null
  if (sec < 0 || usec < 0 || usec >= 1_000_000) return null
  if (sec === 0 && usec === 0) return null
  return Math.floor(sec * 1000 + usec / 1000)
}

export function readMacOsWakeTimeMs(): number | null {
  if (process.platform !== 'darwin') return null
  try {
    const raw = execFileSync('sysctl', ['-n', 'kern.waketime'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return parseKernWakeTime(raw)
  } catch {
    return null
  }
}

export async function readMacOsWakeTimeMsAsync(): Promise<number | null> {
  if (process.platform !== 'darwin') return null
  try {
    const { stdout } = await execFileAsync('sysctl', ['-n', 'kern.waketime'], {
      encoding: 'utf8',
      timeout: 2000,
    })
    return parseKernWakeTime(stdout)
  } catch {
    return null
  }
}

export const isProcessGroupAliveDefault = isProcessGroupAlive

export function buildErrorFingerprint(anomaly: WatchdogAnomalyKind, detail: string): string {
  return `${anomaly}:${normalizeWatchdogErrorSignature(detail)}`
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : null
}

function latestActivityMs(row: TicketIndexRow, handle: WorkerHandleRow): number | null {
  const candidates = [
    parseIsoMs(row.checkpointAt),
    parseIsoMs(row.updatedAt),
    parseIsoMs(handle.startedAt),
  ].filter((value): value is number => value !== null)
  if (!candidates.length) return null
  return Math.max(...candidates)
}

function toWorkerHandle(row: WorkerHandleRow): WorkerHandle {
  return {
    adapter: row.adapter,
    assignmentId: row.assignmentId,
    generation: row.generation,
    hostSessionId: row.hostSessionId,
    hostTurnId: row.hostTurnId,
    pgid: row.pgid,
  }
}

function defaultBreakerState(): DiagnosticCircuitBreakerState {
  return {
    lastDiagnosedAtMsByTicket: {},
    fingerprintCounts: {},
  }
}

type TranscriptMtimeProvider = HostWorkerAdapter & {
  getTranscriptMtimeMs?(hostSessionId: string): number | null
}

export class Watchdog {
  private readonly domain: Domain
  private readonly adapters: Partial<Record<AdapterKind, HostWorkerAdapter>>
  private readonly now: () => string
  private readonly clockMs: () => number
  private readonly monotonicMs: () => number
  private readonly wakeTimeProvider: () => number | null | Promise<number | null>
  private readonly isProcessGroupAlive: (pgid: number) => boolean
  private readonly explicitHardTimeoutMs?: number
  private readonly explicitWakeGraceMs?: number
  private readonly policyResolver?: () => { readonly hardTimeoutMs: number; readonly wakeGraceMs: number }
  private readonly sleepJumpThresholdMs: number
  private readonly maxConcurrentDiagnostics: number
  private readonly ticketCooldownMs: number
  private readonly maxPerFingerprint: number
  private readonly maxSafeRecoveries: number
  private readonly diagnose?: WatchdogDiagnoseHook
  private readonly semanticProbe?: WatchdogOptions['semanticProbe']
  private activeDiagnostics = 0

  constructor(options: WatchdogOptions) {
    this.domain = options.domain
    this.adapters = options.adapters ?? {}
    this.now = options.clock ?? (() => new Date().toISOString())
    this.clockMs = options.clockMs ?? (() => Date.parse(this.now()))
    this.monotonicMs = options.monotonicMs ?? (() => Math.floor(uptime() * 1000))
    this.wakeTimeProvider = options.wakeTimeProvider ?? readMacOsWakeTimeMsAsync
    this.isProcessGroupAlive = options.isProcessGroupAlive ?? isProcessGroupAliveDefault
    this.explicitHardTimeoutMs = options.hardTimeoutMs
    this.explicitWakeGraceMs = options.wakeGraceMs
    this.policyResolver = options.policyResolver
    this.sleepJumpThresholdMs = options.sleepJumpThresholdMs ?? DEFAULT_SLEEP_JUMP_THRESHOLD_MS
    this.maxConcurrentDiagnostics = options.maxConcurrentDiagnostics ?? DEFAULT_MAX_CONCURRENT_DIAGNOSTICS
    this.ticketCooldownMs = options.ticketCooldownMs ?? DEFAULT_TICKET_COOLDOWN_MS
    this.maxPerFingerprint = options.maxPerFingerprint ?? DEFAULT_MAX_PER_FINGERPRINT
    this.maxSafeRecoveries = options.maxSafeRecoveries ?? DEFAULT_MAX_SAFE_RECOVERIES
    this.diagnose = options.diagnose
    this.semanticProbe = options.semanticProbe
  }

  private get hardTimeoutMs(): number {
    return this.explicitHardTimeoutMs ?? this.policyResolver?.().hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS
  }

  private get wakeGraceMs(): number {
    return this.explicitWakeGraceMs ?? this.policyResolver?.().wakeGraceMs ?? DEFAULT_WAKE_GRACE_MS
  }

  getHeartbeatState(): WatchdogHeartbeatState | undefined {
    return this.domain.store.getDoc<WatchdogHeartbeatState>(WATCHDOG_STATE_KIND, HEARTBEAT_DOC_ID)
  }

  getCircuitBreakerState(): DiagnosticCircuitBreakerState {
    return this.domain.store.getDoc<DiagnosticCircuitBreakerState>(WATCHDOG_STATE_KIND, BREAKER_DOC_ID)
      ?? defaultBreakerState()
  }

  getActiveDiagnosticCount(): number {
    const pending = this.domain.store.listTicketIndices().filter(row =>
      row.role === 'watchdog' && !['completed','cancelled','failed','paused'].includes(row.status))
    return Math.max(this.activeDiagnostics, pending.length)
  }

  private applyHeartbeat(
    wallMs: number,
    checkedAt: string,
    wakeTimeMs: number | null,
  ): {
    wakeTimeMs: number | null
    inWakeGrace: boolean
    graceUntilMs: number
    wakeReason: WakeDetectionReason
  } {
    const monoMs = this.monotonicMs()
    const currentOffsetMs = wallMs - monoMs

    return this.domain.store.atomic(() => {
      const prev = this.getHeartbeatState()
      let graceUntilMs = prev?.graceUntilMs ?? 0
      let wakeReason: WakeDetectionReason = 'none'
      let kernWakeCoversJump = false

      if (wakeTimeMs !== null && wakeTimeMs <= wallMs + 5_000) {
        const wakeGraceEnd = wakeTimeMs + this.wakeGraceMs
        if (prev && (prev.lastWakeTimeMs === null || wakeTimeMs > prev.lastWakeTimeMs) && wakeTimeMs >= prev.lastWallMs) {
          kernWakeCoversJump = true
        }
        if (wallMs < wakeGraceEnd) {
          graceUntilMs = Math.max(graceUntilMs, wakeGraceEnd)
          wakeReason = 'kern_waketime'
        }
      }

      if (prev !== undefined) {
        if (monoMs < prev.lastMonotonicMs) {
          graceUntilMs = Math.max(graceUntilMs, wallMs + this.wakeGraceMs)
          if (wakeReason === 'none') wakeReason = 'monotonic_reset'
        } else if (!kernWakeCoversJump) {
          const offsetJumpMs = currentOffsetMs - prev.lastOffsetMs
          if (offsetJumpMs >= this.sleepJumpThresholdMs) {
            graceUntilMs = Math.max(graceUntilMs, wallMs + this.wakeGraceMs)
            if (wakeReason === 'none') wakeReason = 'clock_jump'
          }
        }
      }

      const nextState: WatchdogHeartbeatState = {
        lastWallMs: wallMs,
        lastMonotonicMs: monoMs,
        lastOffsetMs: currentOffsetMs,
        lastWakeTimeMs: wakeTimeMs ?? prev?.lastWakeTimeMs ?? null,
        graceUntilMs,
        updatedAt: checkedAt,
      }
      this.domain.store.saveDoc(WATCHDOG_STATE_KIND, HEARTBEAT_DOC_ID, nextState)

      return {
        wakeTimeMs,
        inWakeGrace: wallMs < graceUntilMs,
        graceUntilMs,
        wakeReason,
      }
    })
  }

  requestReconcile(target: WatchdogReconcileRequest): WatchdogReconcileResult {
    return this.domain.store.atomic(() => {
      const before = this.domain.store.getTicketIndex(target.ticketId)
      if (
        !before
        || !ACTIVE_WATCHDOG_STATUSES.has(before.status)
        || this.domain.isRateLimited(before)
      ) {
        return { applied: false, ticket: this.domain.get(target.ticketId) }
      }
      const after = this.domain.needsReconcile(
        target.ticketId,
        target.reason,
        target.assignmentId,
        target.generation,
      )
      const applied = after.status === 'needs_reconcile'
        && after.assignmentId === target.assignmentId
        && after.generation === target.generation
      return { applied, ticket: after }
    })
  }

  private tryReserveDiagnosisSlot(
    ticketId: string,
    fingerprint: string,
    wallMs: number,
  ): CircuitBreakerBlockReason | null {
    if (this.getActiveDiagnosticCount() >= this.maxConcurrentDiagnostics) {
      return 'global_concurrency_limit'
    }
    return this.domain.store.atomic(() => {
      const state = this.getCircuitBreakerState()
      const lastAt = state.lastDiagnosedAtMsByTicket[ticketId]
      if (lastAt !== undefined && (wallMs - lastAt) < this.ticketCooldownMs) {
        return 'ticket_cooldown'
      }
      const fingerprintCount = state.fingerprintCounts[fingerprint] ?? 0
      if (fingerprintCount >= this.maxPerFingerprint) {
        return 'fingerprint_limit'
      }
      const nextState: DiagnosticCircuitBreakerState = {
        lastDiagnosedAtMsByTicket: {
          ...state.lastDiagnosedAtMsByTicket,
          [ticketId]: wallMs,
        },
        fingerprintCounts: {
          ...state.fingerprintCounts,
          [fingerprint]: fingerprintCount + 1,
        },
      }
      this.domain.store.saveDoc(WATCHDOG_STATE_KIND, BREAKER_DOC_ID, nextState)
      this.activeDiagnostics++
      return null
    })
  }

  async requestDiagnosis(request: WatchdogDiagnosisRequest): Promise<WatchdogDiagnosisOutcome> {
    const currentRow = this.domain.store.getTicketIndex(request.ticketId)
    if (currentRow?.status === 'waiting') {
      return {
        status: 'skipped_exempt',
        ticketId: request.ticketId,
        fingerprint: request.fingerprint,
        exemptReason: 'waiting',
      }
    }
    if (currentRow && this.domain.isRateLimited(currentRow)) {
      return {
        status: 'skipped_exempt',
        ticketId: request.ticketId,
        fingerprint: request.fingerprint,
        exemptReason: 'rate_limited',
      }
    }
    if (currentRow && this.isNormalWaitExempt(currentRow)) {
      return {
        status: 'skipped_exempt',
        ticketId: request.ticketId,
        fingerprint: request.fingerprint,
        exemptReason: 'normal_wait',
      }
    }
    if (!this.diagnose) {
      return {
        status: 'skipped_disabled',
        ticketId: request.ticketId,
        fingerprint: request.fingerprint,
      }
    }

    const wallMs = this.clockMs()
    const blockReason = this.tryReserveDiagnosisSlot(request.ticketId, request.fingerprint, wallMs)
    if (blockReason !== null) {
      return {
        status: 'blocked',
        ticketId: request.ticketId,
        fingerprint: request.fingerprint,
        blockReason,
      }
    }

    try {
      const effectivePool = resolveEffectiveExecutionPool(request.poolKey)
      const roleModel = this.domain.getSettings().pools[effectivePool].roles.watchdog
      const result = await this.diagnose({
        ticketId: request.ticketId,
        assignmentId: request.assignmentId,
        generation: request.generation,
        poolKey: effectivePool,
        role: 'watchdog',
        accessMode: 'live_read',
        roleModel,
        workspaceDir: request.workspaceDir,
        reason: request.reason,
        fingerprint: request.fingerprint,
      })
      return {
        status: 'executed',
        ticketId: request.ticketId,
        fingerprint: request.fingerprint,
        result,
      }
    } catch (error) {
      return {
        status: 'failed',
        ticketId: request.ticketId,
        fingerprint: request.fingerprint,
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      this.activeDiagnostics = Math.max(0, this.activeDiagnostics - 1)
    }
  }

  private isNormalWaitExempt(row: TicketIndexRow): boolean {
    if (this.domain.isMigrationFrozen(row.id)) return true
    if (row.status === 'verifying' && Boolean(this.domain.store.getDoc('parent_join', row.id))) {
      return true
    }
    return false
  }

  private getAlertMap(): Record<string, WatchdogRecoveryAlertEntry> {
    return this.domain.store.getDoc(WATCHDOG_STATE_KIND, RECOVERY_ALERTS_DOC_ID) ?? {}
  }

  private saveAlertMap(map: Record<string, WatchdogRecoveryAlertEntry>): void {
    this.domain.store.saveDoc(WATCHDOG_STATE_KIND, RECOVERY_ALERTS_DOC_ID, map)
  }

  private async detectAnomaly(
    row: TicketIndexRow,
    handle: WorkerHandleRow,
    wallMs: number,
  ): Promise<{ anomaly: WatchdogAnomalyKind; reason: string } | null> {
    if (row.status === 'running') {
      if (ENDED_HANDLE_STATUSES.has(handle.status)) {
        return {
          anomaly: 'orphan_handle_ended',
          reason: `Watchdog 检测到孤儿工单: 执行句柄已处于 ${handle.status} 状态`,
        }
      }
      const adapter = this.adapters[handle.adapter]
      if (adapter) {
        const workerHandle = toWorkerHandle(handle)
        const quiescence = adapter.probeQuiescenceOnce
          ? await adapter.probeQuiescenceOnce(workerHandle)
          : await adapter.confirmQuiescence(workerHandle)
        if (quiescence.unknown) {
          return {
            anomaly: 'host_unreachable',
            reason: quiescence.reason ?? 'Watchdog 检测到宿主失联或静默状态未知，保留占用等待核对',
          }
        }
        if (quiescence.quiescent) {
          return {
            anomaly: 'orphan_quiescent',
            reason: 'Watchdog 检测到孤儿工单: Worker 已静默退出但未汇报结果',
          }
        }
      } else if (handle.adapter !== 'memory' && handle.pgid !== null && handle.pgid > 0) {
        if (!this.isProcessGroupAlive(handle.pgid)) {
          return {
            anomaly: 'orphan_process_dead',
            reason: `Watchdog 检测到孤儿工单: 进程组 ${handle.pgid} 已不存在`,
          }
        }
      }
    }

    const adapterForMtime = this.adapters[handle.adapter] as TranscriptMtimeProvider | undefined
    const rawMtime = adapterForMtime && typeof adapterForMtime.getTranscriptMtimeMs === 'function'
      ? adapterForMtime.getTranscriptMtimeMs(handle.hostSessionId)
      : null
    const transcriptMtimeMs = typeof rawMtime === 'number' && Number.isFinite(rawMtime) ? rawMtime : null
    const lastActivity = Math.max(latestActivityMs(row, handle) ?? 0, transcriptMtimeMs ?? 0) || null
    if (lastActivity !== null && (wallMs - lastActivity) >= this.hardTimeoutMs) {
      return {
        anomaly: 'hard_timeout',
        reason: `Watchdog 硬超时: 超过 ${Math.round(this.hardTimeoutMs / 1000)}s 无进展`,
      }
    }
    return null
  }

  async inspectOnce(): Promise<WatchdogReport> {
    const checkedAt = this.now()
    const wallMs = this.clockMs()
    const rawWake = this.wakeTimeProvider()
    const heartbeat = rawWake instanceof Promise
      ? this.applyHeartbeat(wallMs, checkedAt, await rawWake)
      : this.applyHeartbeat(wallMs, checkedAt, rawWake)

    const exemptedWaiting: string[] = []
    const exemptedRateLimited: string[] = []
    const exemptedNormalWait: string[] = []
    const recovered: string[] = []
    const autoRecovered: string[] = []
    const reconciled: WatchdogReconcileEntry[] = []
    const pendingDiagnoses: WatchdogDiagnosisRequest[] = []
    let inspectedCount = 0

    const outboxRetentionMs = (this.domain.getSettings?.().outboxRetentionDays ?? 7) * 86_400_000
    const routerArchiveMs = (this.domain.getSettings?.().routerSessionArchiveDays ?? 7) * 86_400_000
    this.domain.store.expireStaleOutbox(outboxRetentionMs)
    this.domain.store.archiveStaleRouterSessions(routerArchiveMs)
    const rows = this.domain.store.listTicketIndices()
    const alertMap = this.getAlertMap()
    let alertsChanged = false
    for (const row of rows) {
      const prior = alertMap[row.id]
      if (!prior) continue
      if (row.status === 'completed') {
        this.domain.store.enqueueOutbox({
          id: key('watchdog-recovered', row.id, prior.alertedAt),
          channel: {
            source: 'local:' + row.surface,
            thread: row.clientSessionId,
            address: { surface: row.surface, clientSessionId: row.clientSessionId, workspace: row.workspaceDir },
          },
          kind: 'notice',
          ticketId: row.id,
          text: `[Watchdog 恢复更新] ${row.title ? `「${row.title}」` : row.id} 已恢复至 ${row.status}，原异常已解除。`,
        }, true)
        delete alertMap[row.id]
        alertsChanged = true
      } else if (row.status === 'cancelled' || row.status === 'failed') {
        delete alertMap[row.id]
        alertsChanged = true
      }
    }

    const candidates: Array<{ row: TicketIndexRow; handle: WorkerHandleRow }> = []
    for (const row of rows) {
      if (row.status === 'waiting') {
        exemptedWaiting.push(row.id)
        continue
      }
      if (
        this.domain.isRateLimited(row)
        && (row.status === 'queued' || ACTIVE_WATCHDOG_STATUSES.has(row.status))
      ) {
        exemptedRateLimited.push(row.id)
        continue
      }
      if (this.isNormalWaitExempt(row)) {
        exemptedNormalWait.push(row.id)
        continue
      }
      if (!ACTIVE_WATCHDOG_STATUSES.has(row.status)) {
        continue
      }

      inspectedCount++
      if (heartbeat.inWakeGrace) {
        continue
      }

      const handle = this.domain.store.getWorkerHandle(row.activeAssignmentId)
      if (!handle || handle.assignmentId !== row.activeAssignmentId || handle.generation !== row.activeGeneration) {
        continue
      }
      candidates.push({ row, handle })
    }

    const detections = new Array<{ anomaly: WatchdogAnomalyKind; reason: string } | null>(candidates.length).fill(null)
    if (candidates.length > 0) {
      const concurrency = Math.min(6, candidates.length)
      let nextIndex = 0
      const worker = async () => {
        while (true) {
          const idx = nextIndex++
          if (idx >= candidates.length) break
          const { row, handle } = candidates[idx]!
          detections[idx] = await this.detectAnomaly(row, handle, wallMs)
        }
      }
      await Promise.all(Array.from({ length: concurrency }, () => worker()))
    }

    if (!heartbeat.inWakeGrace) {
      for (let idx = 0; idx < candidates.length; idx++) {
        if (detections[idx] !== null) continue
        const { row } = candidates[idx]!
        const prior = alertMap[row.id]
        if (!prior) continue
        const healthyRunning = row.status === 'running'
          && row.activeGeneration > prior.generation
          && Boolean(row.checkpointAt)
          && Date.parse(row.checkpointAt!) > Date.parse(prior.alertedAt)
        if (healthyRunning) {
          this.domain.store.enqueueOutbox({
            id: key('watchdog-recovered', row.id, prior.alertedAt),
            channel: {
              source: 'local:' + row.surface,
              thread: row.clientSessionId,
              address: { surface: row.surface, clientSessionId: row.clientSessionId, workspace: row.workspaceDir },
            },
            kind: 'notice',
            ticketId: row.id,
            text: `[Watchdog 恢复更新] ${row.title ? `「${row.title}」` : row.id} 已恢复至 ${row.status}，原异常已解除。`,
          }, true)
          delete alertMap[row.id]
          alertsChanged = true
        }
      }
    }
    if (alertsChanged) this.saveAlertMap(alertMap)

    for (let idx = 0; idx < candidates.length; idx++) {
      const detected = detections[idx]
      if (!detected) {
        const { row, handle } = candidates[idx]!
        if (!heartbeat.inWakeGrace && (row.status === 'pause_requested' || row.status === 'cancel_requested')) {
          await this.domain.dispatchStops(this.adapters)
          continue
        }
        if (!heartbeat.inWakeGrace && row.status === 'running' && row.stopTarget === null) {
          const tripped = this.domain.checkAndTripHardBudget(row.id, handle.assignmentId, handle.generation)
          if (tripped && tripped.status === 'pause_requested') {
            await this.domain.dispatchStops(this.adapters)
            recovered.push(row.id)
            continue
          }
        }
        if (!heartbeat.inWakeGrace && this.semanticProbe && row.status === 'running' && row.role !== 'watchdog') {
          const suspect = this.semanticProbe(row, handle, wallMs)
          if (suspect) {
            const fp = buildErrorFingerprint(suspect.kind, suspect.reason)
            if (suspect.autoStop === true && isFeatureEnabled(this.domain.getSettings(), 'watchdogAutoStop')) {
              reconciled.push(await handleAutoStopSuspect({
                domain: this.domain, adapters: this.adapters, ticketId: row.id,
                assignmentId: handle.assignmentId, generation: handle.generation,
                kind: suspect.kind, reason: suspect.reason, fingerprint: fp, evidence: suspect.evidence,
              }))
              recovered.push(row.id)
            } else if (suspect.autoStop !== true && this.diagnose) {
              const pool = this.domain.store.getTicketIndex(row.id)?.poolKey ?? row.poolKey
              pendingDiagnoses.push({
                ticketId: row.id, assignmentId: handle.assignmentId, generation: handle.generation,
                poolKey: resolveEffectiveExecutionPool(pool), workspaceDir: handle.workspaceDir || row.workspaceDir,
                reason: suspect.reason, fingerprint: fp,
              })
            }
          }
        }
        continue
      }
      const { row, handle } = candidates[idx]!
      const adapter = this.adapters[handle.adapter]
      if ((detected.anomaly === 'orphan_quiescent' || detected.anomaly === 'orphan_handle_ended') && adapter?.collectMissedResult) {
        let missed: Awaited<ReturnType<NonNullable<typeof adapter.collectMissedResult>>> = null
        let missedCollectError: string | null = null
        try {
          missed = await adapter.collectMissedResult(toWorkerHandle(handle), {
            ticketId: row.id,
            accessMode: row.accessMode,
            gitDeliveryMode: row.gitDeliveryMode,
            workspaceDir: row.workspaceDir,
          })
        } catch (err) {
          missedCollectError = err instanceof Error ? err.message : String(err)
        }
        if (missedCollectError) {
          detected.reason = `${detected.reason}（漏报探测异常: ${missedCollectError}）`
        } else if (missed && missed.assignmentId === handle.assignmentId && missed.generation === handle.generation) {
          let afterMissed = null
          let missedVerifyError: string | null = null
          try {
            afterMissed = await this.domain.verifyMissedResult(row.id, {
              assignmentId: missed.assignmentId,
              generation: missed.generation,
              requirementsVersion: missed.requirementsVersion,
              threadId: missed.threadId,
              turnId: missed.turnId ?? null,
              summary: missed.summary,
              accepted: missed.accepted,
              evidence: missed.evidence,
            }, this.adapters)
          } catch (err) {
            missedVerifyError = err instanceof Error ? err.message : String(err)
          }
          if (afterMissed && afterMissed.status !== 'running') {
            if (afterMissed.status !== 'needs_reconcile') {
              recovered.push(row.id)
            }
            reconciled.push({
              ticketId: row.id,
              assignmentId: handle.assignmentId,
              generation: handle.generation,
              anomaly: detected.anomaly,
              reason: afterMissed.status === 'needs_reconcile'
                ? (afterMissed.waitReason ?? '漏报验收未通过，转入人工核对')
                : '漏报已通过统一验收门禁处理',
              fingerprint: buildErrorFingerprint(detected.anomaly, detected.reason),
              applied: afterMissed.status === 'needs_reconcile',
              statusAfter: afterMissed.status,
            })
            continue
          }
          if (missedVerifyError) {
            detected.reason = `${detected.reason}（漏报补收失败: ${missedVerifyError}）`
          }
        }
      }

      const fingerprint = buildErrorFingerprint(detected.anomaly, detected.reason)
      const alertsBefore = this.getAlertMap()
      const priorAlert = alertsBefore[row.id]
      const usedAutoRecoveries = priorAlert?.autoRecoveries ?? priorAlert?.count ?? 0
      const canTrySafeAutoRecover =
        (detected.anomaly === 'orphan_quiescent' || detected.anomaly === 'orphan_handle_ended')
        && row.status === 'running'
        && row.accessMode === 'live_read'
        && row.gitDeliveryMode === 'local_only'
        && row.role !== 'watchdog'
        && this.maxSafeRecoveries > 0
        && usedAutoRecoveries < this.maxSafeRecoveries

      if (canTrySafeAutoRecover) {
        const autoRes = await this.domain.safeAutoRecoverOrphan({
          ticketId: row.id,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          reason: detected.reason,
          adapters: this.adapters,
          beforeApplyInTx: () => {
            const liveAlerts = this.getAlertMap()
            const livePrev = liveAlerts[row.id]
            const liveUsed = livePrev?.autoRecoveries ?? livePrev?.count ?? 0
            return this.maxSafeRecoveries > 0 && liveUsed < this.maxSafeRecoveries
          },
          afterApplyInTx: latestRow => {
            const alerts = this.getAlertMap()
            const prev = alerts[row.id]
            const nextCount = (prev?.autoRecoveries ?? prev?.count ?? 0) + 1
            alerts[row.id] = {
              fingerprint,
              assignmentId: handle.assignmentId,
              generation: handle.generation,
              count: nextCount,
              autoRecoveries: nextCount,
              exhausted: false,
              alertedAt: checkedAt,
            }
            this.saveAlertMap(alerts)
            this.domain.store.enqueueOutbox({
              id: key('watchdog-autorecover', row.id, handle.assignmentId, String(handle.generation)),
              channel: {
                source: 'local:' + latestRow.surface,
                thread: latestRow.clientSessionId,
                address: { surface: latestRow.surface, clientSessionId: latestRow.clientSessionId, workspace: latestRow.workspaceDir },
              },
              kind: 'notice',
              ticketId: row.id,
              text: `[Watchdog 安全自动恢复 (${nextCount}/${this.maxSafeRecoveries})] ${latestRow.title ? `「${latestRow.title}」` : row.id} 异常 ${detected.anomaly}: ${detected.reason}，原执行已静默，已安全重新入队等待第 ${handle.generation + 1} 代执行`,
            }, true)
          },
        })
        if (autoRes.applied) {
          autoRecovered.push(row.id)
          recovered.push(row.id)
          reconciled.push({
            ticketId: row.id,
            assignmentId: handle.assignmentId,
            generation: handle.generation,
            anomaly: detected.anomaly,
            reason: detected.reason,
            fingerprint,
            applied: true,
            autoRecovered: true,
            statusAfter: autoRes.ticket?.status ?? 'queued',
          })
          continue
        }
      }

      const cas = this.domain.store.atomic(() => {
        const current = this.domain.store.getTicketIndex(row.id)
        const changed = current?.status !== row.status || current.updatedAt !== row.updatedAt
          || current.activeAssignmentId !== handle.assignmentId || current.activeGeneration !== handle.generation
        const res = changed ? { applied: false, ticket: this.domain.get(row.id) } : this.requestReconcile({
          ticketId: row.id,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          reason: detected.reason,
        })
        if (res.applied) {
          const alerts = this.getAlertMap()
          const prev = alerts[row.id]
          const prevAuto = prev?.autoRecoveries ?? prev?.count ?? 0
          const latestRow = this.domain.store.getTicketIndex(row.id) ?? row
          const hitLimit = this.maxSafeRecoveries > 0 && prevAuto >= this.maxSafeRecoveries
          if (hitLimit && !prev?.exhausted) {
            this.domain.store.enqueueOutbox({
              id: key('watchdog-limit', row.id, handle.assignmentId, String(handle.generation)),
              channel: {
                source: 'local:' + latestRow.surface,
                thread: latestRow.clientSessionId,
                address: { surface: latestRow.surface, clientSessionId: latestRow.clientSessionId, workspace: latestRow.workspaceDir },
              },
              kind: 'notice',
              ticketId: row.id,
              text: `[Watchdog 安全恢复已达上限 (${prevAuto}/${this.maxSafeRecoveries})] ${latestRow.title ? `「${latestRow.title}」` : row.id} 异常 ${detected.anomaly}: ${detected.reason}，请人工核查现场后通过 reconcile 或 sa_control 重试或取消`,
            }, true)
          }
          alerts[row.id] = {
            fingerprint,
            assignmentId: handle.assignmentId,
            generation: handle.generation,
            count: (prev?.count ?? 0) + 1,
            autoRecoveries: prevAuto,
            exhausted: Boolean(prev?.exhausted) || hitLimit,
            alertedAt: checkedAt,
          }
          this.saveAlertMap(alerts)
        }
        return res
      })
      reconciled.push({
        ticketId: row.id,
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        anomaly: detected.anomaly,
        reason: detected.reason,
        fingerprint,
        applied: cas.applied,
        statusAfter: cas.ticket?.status ?? null,
      })

      if (cas.applied && row.role !== 'watchdog' && detected.anomaly !== 'orphan_quiescent') {
        const currentPool = this.domain.store.getTicketIndex(row.id)?.poolKey ?? row.poolKey
        pendingDiagnoses.push({
          ticketId: row.id,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          poolKey: resolveEffectiveExecutionPool(currentPool),
          workspaceDir: handle.workspaceDir || row.workspaceDir,
          reason: detected.reason,
          fingerprint,
        })
      }
    }

    const diagnoses = pendingDiagnoses.length ? await Promise.all(pendingDiagnoses.map(req => this.requestDiagnosis(req))) : []
    for (let i = 0; i < diagnoses.length; i++) {
      const outcome = diagnoses[i], req = pendingDiagnoses[i]
      if (!outcome || !req || outcome.status !== 'executed' || outcome.result.autoStopRecommended !== true || !isFeatureEnabled(this.domain.getSettings(), 'watchdogAutoStop')) continue
      await handleAutoStopSuspect({ domain: this.domain, adapters: this.adapters, ticketId: req.ticketId, assignmentId: req.assignmentId, generation: req.generation, kind: 'semantic_transcript_spin', reason: outcome.result.summary, fingerprint: req.fingerprint })
      const after = this.domain.store.getTicketIndex(req.ticketId)
      if (after && (after.stopTarget === 'paused' || after.status === 'paused' || after.status === 'pause_requested')) recovered.push(req.ticketId)
      else if (after) this.domain.store.enqueueOutbox({ id: key('watchdog-semantic-fb', req.ticketId, req.assignmentId, String(req.generation), req.fingerprint), channel: { source: `local:${after.surface}`, thread: after.clientSessionId, address: { surface: after.surface, clientSessionId: after.clientSessionId, workspace: after.workspaceDir } }, kind: 'notice', ticketId: req.ticketId, text: `[Watchdog 偏离提醒] ${after.title ? `「${after.title}」` : req.ticketId}：${outcome.result.summary}（自动暂停未生效，请人工核查）` }, true)
    }

    return {
      checkedAt,
      wakeTimeMs: heartbeat.wakeTimeMs,
      inWakeGrace: heartbeat.inWakeGrace,
      graceUntilMs: heartbeat.graceUntilMs,
      wakeReason: heartbeat.wakeReason,
      inspectedCount,
      exemptedWaiting,
      exemptedRateLimited,
      ...(exemptedNormalWait.length ? { exemptedNormalWait } : {}),
      ...(recovered.length ? { recovered } : {}),
      ...(autoRecovered.length ? { autoRecovered } : {}),
      reconciled,
      diagnoses,
    }
  }
}
