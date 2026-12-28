/** @author Pjh */
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createConsistencyBackup,
  type BackupConfigFileInput,
  type BackupMetadata,
} from '../backup.ts'
import {
  POOL_KEYS,
  type AutoRouteDecisionMode,
  type AutoRouteMode,
  type AutoRoutePolicy,
  type HostRoutingSettings,
  type PoolKey,
  type TicketSummaryView,
  type TicketView,
  type WorkerHandle,
} from '../contracts.ts'
import type { Domain } from '../domain.ts'
import { featureDisabledMessage, type FeatureFlags } from '../features.ts'
import type { DeliverResult, ForgeChannel } from '../forge-channel.ts'
import { clearMissingWorktreeDocs, runForgeDeliveryWithReconcile } from '../forge-delivery-runner.ts'
import type { HostCompatibilityReport } from '../host-version.ts'
import type { OutboxRelay } from '../outbox-relay.ts'
import {
  loadAutoRoutePolicyFile,
  saveAutoRoutePolicyFile,
  saveWorkerSessionsFile,
  type DaemonBuildInfo,
  type SuperAgentPaths,
} from '../paths.ts'
import { sanitizeCompactSummary } from '../privacy-guard.ts'
import { createWorkspaceLandingGate, type WorkspaceManager } from '../workspace-manager.ts'
import { pruneExpiredCompletedWorktrees } from '../worktree-lifecycle.ts'
import { asObj, isPidAlive, sha256Hex, truncateText } from './protocol.ts'

export interface DaemonStateContext {
  readonly paths: SuperAgentPaths
  readonly domain: Domain
  readonly outboxRelay: OutboxRelay
  readonly notifiedDesktopKeys: Set<string>
  readonly buildInfo: DaemonBuildInfo
  readonly hostCompatibility: HostCompatibilityReport
  readonly features: FeatureFlags
  readonly clockFn: () => string
  readonly setOwnsDaemonInfo: (owns: boolean) => void
  readonly notifyChange: (type: string, data: unknown) => void
}

export function createCoordinatorLandingGate(deps: {
  readonly getDomain: () => Domain
  readonly workspaces: WorkspaceManager
  readonly settings: HostRoutingSettings
  readonly features: FeatureFlags
  readonly forge?: Pick<ForgeChannel, 'deliver' | 'reconcileExistingDelivery'>
}): NonNullable<ConstructorParameters<typeof Domain>[0]['landingGate']> {
  const { getDomain, workspaces, settings, features, forge } = deps
  return async ctx => {
    const domain = getDomain()
    if (ctx.accessMode === 'live_read') return { passed: true, satisfied: ['只读任务无需工作区交付'] }
    const remote = ctx.gitDeliveryMode !== 'local_only' && !ctx.skipRemoteDelivery
    if (remote && !features.forgeDelivery) return { passed: false, summary: featureDisabledMessage('forgeDelivery'), evidence: [] }
    const isIsolatedWrite = ctx.accessMode === 'write' && Boolean(domain.store.getDoc('worktree', ctx.ticketId))
    const requireClean = ctx.requireCleanWorktree ?? (remote || isIsolatedWrite)
    const verify = createWorkspaceLandingGate({
      workspaceManager: workspaces,
      requireCleanWorktree: requireClean,
      verification: settings.verification,
      originalWorkspaceDir: domain.store.getTicketIndex(ctx.ticketId)?.workspaceDir,
    })
    if (!remote || !forge) return await verify(ctx)
    const deliveryKey = ctx.assignmentId + ':' + ctx.generation
    const existingResult = domain.store.getDoc<DeliverResult>('forge_result', deliveryKey)
    const existingRequested = domain.store.getDoc<{ readonly commit?: string; readonly ticketId?: string; readonly verificationEvidence?: readonly unknown[] }>('forge_requested', deliveryKey)
    if (existingResult?.pushed && existingResult.prCreated && existingResult.prNumber
      && (ctx.gitDeliveryMode !== 'auto_merge_authorized' || existingResult.merged)) {
      return {
        passed: true,
        verifiedCommit: existingResult.verifiedCommit ?? existingRequested?.commit,
        summary: existingResult.summary,
        evidence: [...(existingRequested?.verificationEvidence ?? []), existingResult],
      }
    }
    const current = () => {
      const row = domain.store.getTicketIndex(ctx.ticketId)
      if (!row || row.status !== 'verifying' || row.activeAssignmentId !== ctx.assignmentId || row.stopTarget
        || row.activeGeneration !== ctx.generation || row.requirementsVersion !== ctx.requirementsVersion
        || domain.isEventRetracted(row.eventId)
        || !domain.dependenciesCurrent(ctx.ticketId)) throw new Error('验收已过期或原事件已撤回，跳过远端交付')
      return row
    }
    return await runForgeDeliveryWithReconcile({
      ctx,
      deliveryKey,
      remote,
      store: domain.store,
      forge,
      inspectRepoCommonDir: dir => workspaces.inspectWorkspace(dir).repoCommonDir,
      current,
      verify,
    })
  }
}

export function reconcileStartupWorktrees(
  domain: Domain,
  workspaces: WorkspaceManager,
  currentGitSha: string,
  clockFn: () => string,
): void {
  domain.store.saveDoc('runtime_meta', 'startup_git_sha', {
    gitSha: currentGitSha,
    updatedAt: clockFn(),
  })
  const activeIds = new Set(
    domain.store.listTicketIndices()
      .filter(row => !['completed', 'cancelled', 'failed'].includes(row.status))
      .map(row => row.id.toUpperCase()),
  )
  try { workspaces.pruneDanglingWorktrees(activeIds) } catch {}
  try {
    pruneExpiredCompletedWorktrees({
      store: domain.store,
      manager: workspaces,
      retentionMs: domain.getArchiveRetentionDays() * 86_400_000,
      nowMs: Date.now(),
      nowIso: clockFn(),
    })
  } catch {}
  clearMissingWorktreeDocs(
    domain.store,
    () => domain.store.listTicketIndices().filter(row => ['completed', 'cancelled', 'failed'].includes(row.status)),
  )
}

export function notifyOnce(
  ctx: DaemonStateContext,
  dedupeKey: string,
  title: string,
  subtitle: string,
  message: string,
): void {
  if (ctx.notifiedDesktopKeys.has(dedupeKey)) return
  ctx.notifiedDesktopKeys.add(dedupeKey)
  if (ctx.notifiedDesktopKeys.size > 2000) {
    const oldest = ctx.notifiedDesktopKeys.values().next().value
    if (oldest !== undefined) ctx.notifiedDesktopKeys.delete(oldest)
  }
  ctx.outboxRelay.notifyDesktop(title, subtitle, message)
}

export function notifyTerminalDesktop(ctx: DaemonStateContext, view: TicketView): void {
  const isAutoPaused = view.status === 'paused'
    && Boolean(view.waitReason && /^(?:\[Watchdog|\[预算熔断)/.test(view.waitReason))
  if (!isAutoPaused && view.status !== 'completed' && view.status !== 'failed' && view.status !== 'needs_reconcile') return
  if (view.status === 'completed') {
    if (view.role === 'watchdog' || view.role === 'router') return
    if (view.parentTicketId && view.role === 'reviewer') return
  }
  const dedupeKey = `terminal:${view.id}:${view.status}:${view.assignmentId ?? ''}:${view.generation}:${view.refs.report ?? ''}`
  const headline = isAutoPaused
    ? 'Super Agent 工作已自动暂停'
    : view.status === 'completed'
      ? (view.deliveryStage === 'committed_unmerged'
        ? 'Super Agent 工作已提交待合入'
        : view.deliveryStage === 'delivery_unconfirmed'
          ? 'Super Agent 工作交付待核实'
          : 'Super Agent 工作已完成')
      : view.status === 'failed'
        ? 'Super Agent 工作失败需关注'
        : 'Super Agent 工作需人工核对'
  const subtitle = truncateText(view.title || view.id, 60)
  const fallback = isAutoPaused ? '已自动暂停并保留现场' : view.status === 'completed' ? '已完成验收' : view.status === 'failed' ? '执行失败' : '需要人工核对'
  const body = sanitizeCompactSummary(isAutoPaused ? (view.waitReason ?? fallback) : (view.summary ?? view.waitReason ?? fallback), 120) || fallback
  notifyOnce(ctx, dedupeKey, headline, subtitle, body)
}

export function notifyAttentionDesktop(
  ctx: DaemonStateContext,
  record: { readonly id: string; readonly ticketId: string; readonly kind: string; readonly prompt: string },
  ticket?: TicketSummaryView,
): void {
  const dedupeKey = `attention:${record.id}`
  const kindLabel = record.kind === 'approval' ? '待审批' : '待答复'
  const subtitle = `${truncateText(ticket?.title || record.ticketId, 52)} · ${kindLabel}`
  const body = sanitizeCompactSummary(record.prompt, 120) || '需要你的确认'
  notifyOnce(ctx, dedupeKey, 'Super Agent 需要你决定', subtitle, body)
}

export function notifyPendingAttentions(ctx: DaemonStateContext, ticketIds?: Iterable<string>): void {
  const filter = ticketIds ? new Set(ticketIds) : undefined
  for (const att of ctx.domain.store.listPendingAttentions()) {
    if (filter && !filter.has(att.ticketId)) continue
    notifyAttentionDesktop(ctx, att, ctx.domain.get(att.ticketId))
  }
}

export function collectStateBackupConfigFiles(paths: SuperAgentPaths): BackupConfigFileInput[] {
  const files: BackupConfigFileInput[] = []
  if (existsSync(paths.autoRoutePolicyPath)) {
    files.push({ name: 'auto-route-policy.json', sourcePath: paths.autoRoutePolicyPath })
  }
  return files
}

export function createStateBackup(ctx: DaemonStateContext, reason: string): BackupMetadata {
  return createConsistencyBackup({
    backupsDir: ctx.paths.backupsDir,
    reason,
    gitSha: ctx.buildInfo.gitSha ?? 'unknown',
    db: ctx.domain.db,
    configFiles: collectStateBackupConfigFiles(ctx.paths),
    now: ctx.clockFn,
  })
}

export function applyAutoRoutePolicyPatch(
  ctx: DaemonStateContext,
  patch: {
    defaultMode?: AutoRouteDecisionMode
    surface?: PoolKey
    mode?: AutoRouteMode
    resetSurfaces?: boolean
  },
): { readonly policy: AutoRoutePolicy; readonly backup: BackupMetadata } {
  const backup = createStateBackup(ctx, 'policy-change')
  const next = ctx.domain.setAutoRoutePolicy(patch)
  syncAutoRoutePolicyMirror(ctx)
  ctx.notifyChange('policy.updated', { policy: next })
  return { policy: next, backup }
}

export function acquireDaemonLock(ctx: DaemonStateContext): void {
  const placeholder = JSON.stringify({
    pid: process.pid,
    port: 0,
    startedAt: new Date().toISOString(),
    socketDir: ctx.paths.socketDir,
  }, null, 2)

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(ctx.paths.daemonInfoPath, placeholder, { flag: 'wx', mode: 0o600 })
      chmodSync(ctx.paths.daemonInfoPath, 0o600)
      ctx.setOwnsDaemonInfo(true)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      let existingPid = 0
      let existingPort = 0
      try {
        const parsed = asObj(JSON.parse(readFileSync(ctx.paths.daemonInfoPath, 'utf8')))
        existingPid = typeof parsed.pid === 'number' ? parsed.pid : Number(parsed.pid ?? 0)
        existingPort = typeof parsed.port === 'number' ? parsed.port : Number(parsed.port ?? 0)
      } catch {
        existingPid = 0
      }
      if (isPidAlive(existingPid)) {
        throw new Error(`Coordinator 守护进程已在运行 (pid=${existingPid}, port=${existingPort})，拒绝重复启动`)
      }
      try { unlinkSync(ctx.paths.daemonInfoPath) } catch {}
    }
  }
  throw new Error(`无法获取 Coordinator 单例锁: ${ctx.paths.daemonInfoPath}`)
}

export function writeDaemonInfo(ctx: DaemonStateContext, port: number): void {
  const tmpPath = `${ctx.paths.daemonInfoPath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, JSON.stringify({
    pid: process.pid,
    port,
    startedAt: ctx.buildInfo.startedAt,
    socketDir: ctx.paths.socketDir,
    buildInfo: ctx.buildInfo,
    hostCompatibility: ctx.hostCompatibility,
    features: ctx.features,
  }, null, 2), { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, ctx.paths.daemonInfoPath)
}

export function syncAutoRoutePolicyMirror(ctx: DaemonStateContext): AutoRoutePolicy {
  const policy = ctx.domain.getAutoRoutePolicy()
  try {
    saveAutoRoutePolicyFile(ctx.paths.autoRoutePolicyPath, policy)
  } catch {}
  return policy
}

export function reconcileAutoRoutePolicyFromDisk(ctx: DaemonStateContext): AutoRoutePolicy {
  const dbPolicy = ctx.domain.getAutoRoutePolicy()
  const diskPolicy = loadAutoRoutePolicyFile(ctx.paths.autoRoutePolicyPath)
  if (
    existsSync(ctx.paths.autoRoutePolicyPath)
    && (diskPolicy.version > dbPolicy.version || diskPolicy.updatedAt > dbPolicy.updatedAt)
  ) {
    createStateBackup(ctx, 'policy-change')
    let current = ctx.domain.setAutoRoutePolicy({
      defaultMode: diskPolicy.defaultMode,
      resetSurfaces: true,
    })
    for (const s of POOL_KEYS) {
      if (diskPolicy.surfaces[s] !== 'inherit') {
        current = ctx.domain.setAutoRoutePolicy({ surface: s, mode: diskPolicy.surfaces[s] })
      }
    }
    saveAutoRoutePolicyFile(ctx.paths.autoRoutePolicyPath, current)
    return current
  }
  saveAutoRoutePolicyFile(ctx.paths.autoRoutePolicyPath, dbPolicy)
  return dbPolicy
}

export function syncWorkerSessionsMirror(ctx: DaemonStateContext, newHandle?: WorkerHandle): void {
  try {
    const ids = ctx.domain.store.listAllWorkerHostSessionIds(5000)
    saveWorkerSessionsFile(ctx.paths.workerSessionsPath, ids)
    if (newHandle?.hostSessionId) {
      const claimPath = join(ctx.paths.workerClaimsDir, `${sha256Hex(newHandle.hostSessionId)}.json`)
      if (existsSync(claimPath)) {
        try { unlinkSync(claimPath) } catch {}
      }
    }
  } catch {}
}
