
import { unlinkSync, } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join, } from 'node:path'
import { AgyCliAdapter } from './adapters/agy-cli.ts'; import { resolveDefaultAgyBrainDir, resolveIsolatedAgyBrainDir } from './adapters/agy-host.ts'
import { CodexAppServerAdapter, type CodexApprovalBridgeRequest } from './adapters/codex-app-server.ts'
import { featureDisabledMessage, filterEnabledRouterTools, resolveFeatureFlags, type FeatureFlags } from './features.ts'
import { AssignmentSupervisor } from './assignment-supervisor.ts'
import {
  CoordinatorControlPlane,
} from './control-plane-ops.ts'
import {
  WindowSessionLedger,
} from './window-session-ledger.ts'
import { WorkspaceManager, } from './workspace-manager.ts'
import { ForgeChannel, } from './forge-channel.ts'
import {
  type AdapterKind,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type RateLimitEvidenceProvider,
  type TokenUsageSummary,
} from './contracts.ts'
import { Domain, type DispatchSummary, } from './domain.ts'
import {
  createConsistencyBackup,
  inspectExistingSqliteStartupSha,
} from './backup.ts'
import { EventStreamServer, STREAM_EVENT_TYPES, type StreamEventType } from './event-stream.ts'
import { OutboxRelay, type AgyAppPushTransport, type DesktopNotificationEvent, } from './outbox-relay.ts'
import { renderPanelHtml } from './panel.ts'
import { SourcePoller, type SourcePollFetcher, type SourcePollerReport } from './source-poller.ts'
import {
  computeDaemonBuildInfo,
  ensurePaths,
  loadOrCreateAdminToken,
  loadOrCreateAuthToken,
  resolvePaths,
  type DaemonBuildInfo,
  type SuperAgentPaths,
} from './paths.ts'
import { defaultSettingsPath, loadHostRoutingSettings } from './settings.ts'
import { probeAgyHostCompatibility, type HostCompatibilityReport } from './host-version.ts'
import { outboxWorkspace } from './store.ts'
import {
  ResidentRouter,
  type ResidentRouterHandler,
} from './resident-router.ts'
import {
  createWatchdogSemanticDiagnoseHook,
  detectSemanticSuspect,
  listRecentWatchdogDiagnoses,
  type SemanticModelInvoker,
} from './watchdog-semantic.ts'
import { getActiveWatchdogPolicy, } from './independent-watchdog.ts'
import { Watchdog, type WatchdogOptions, type WatchdogReport } from './watchdog.ts'

import {
  normalizeLocalOrigins,
  readBearerToken,
  sendJson,
  sha256Hex,
  timingSafeHexEqual,
  type RouterSession,
  type WaitRegistration,
} from './http/protocol.ts'
import { ROUTER_TOOLS } from './http/tool-schemas.ts'
import { executeRouterTool as executeRouterToolFlow } from './http/router-tools-control.ts'
import type { RouterToolsContext } from './http/router-tools-query.ts'
import { handleRouterPushClaim } from './http/push-claim.ts'
import { handleWorkerEndpoint } from './http/worker-mcp.ts'
import {
  acquireDaemonLock,
  applyAutoRoutePolicyPatch,
  collectStateBackupConfigFiles,
  createCoordinatorLandingGate,
  createStateBackup,
  notifyAttentionDesktop,
  notifyPendingAttentions,
  notifyTerminalDesktop,
  reconcileAutoRoutePolicyFromDisk,
  reconcileStartupWorktrees,
  syncWorkerSessionsMirror,
  writeDaemonInfo,
  type DaemonStateContext,
} from './http/daemon-state.ts'
import {
  handleRouterDeliveryAudit,
  handleSourcesPoll,
  handleWatchdogExplain,
  handleWatchdogOnce,
  type OpsRoutesContext,
} from './http/ops-routes.ts'
import {
  handleAdminReconcileCancel,
  handleBackupEndpoint,
  type AdminRoutesContext,
} from './http/admin-routes.ts'
import {
  assertChannelConsistent,
  handleRouterEndpoint,
  parseChannelArgs,
  peekSubmitChannel,
  resolveSessionChannel,
} from './http/router-mcp-transport.ts'
import {
  buildPanelStructuredContent,
  buildPools,
  recentOutbox,
} from './http/panel-data.ts'
import {
  evaluateWaiters,
  evaluateWaitTargets,
  resolveWaiter,
  wakeAllWaiters,
} from './http/wait-queue.ts'
import {
  checkForeground,
  handleForeground,
} from './http/foreground-routes.ts'
import {
  executeResidentRouterTool,
  handleEventsEndpoint,
  handlePolicyEndpoint,
  handleRouterHeartbeat,
  handleRouterTurn,
  handleThreadLifecycleEndpoint,
  invokeToolForResidentRouter,
  resolveAmbiguousCallerIdentity,
  resolveBoundForegroundHolder,
  resolveExplicitCallerIdentity,
  type RouterRoutesContext,
} from './http/router-routes.ts'

export type CoordinatorWatchdogOptions = Omit<
  WatchdogOptions,
  'domain' | 'adapters' | 'clock' | 'clockMs' | 'monotonicMs'
>

export interface CoordinatorServerOptions {
  readonly paths?: SuperAgentPaths
  readonly settings?: HostRoutingSettings
  readonly settingsPath?: string
  readonly port?: number
  readonly coalesceMs?: number
  readonly allowOrigins?: readonly string[]
  readonly adapters?: Partial<Record<AdapterKind, HostWorkerAdapter>>
  readonly panelHtmlProvider?: () => string
  readonly onTicketChanged?: (event: { type: string; data: unknown }) => void
  readonly clock?: () => string
  readonly clockMs?: () => number
  readonly monotonicMs?: () => number
  readonly watchdogIntervalMs?: number | null
  readonly watchdogOptions?: CoordinatorWatchdogOptions
  readonly rateLimitEvidence?: RateLimitEvidenceProvider
  readonly sourcePollFetcher?: SourcePollFetcher
  readonly notificationsEnabled?: boolean
  readonly desktopNotifier?: (event: DesktopNotificationEvent) => void
  readonly gitShaOverride?: string
  readonly forge?: Pick<ForgeChannel, 'deliver' | 'reconcileExistingDelivery'>
  readonly residentRouterHandler?: ResidentRouterHandler
  readonly residentRouterSoftTimeoutMs?: number
  readonly residentRouterHardTimeoutMs?: number
  readonly residentRouterAgyBin?: string
  readonly residentRouterCodexBin?: string
  readonly agyAppPushTransport?: AgyAppPushTransport
  readonly watchdogSemanticInvoker?: SemanticModelInvoker
}

export class CoordinatorServer {
  readonly paths: SuperAgentPaths
  readonly domain: Domain
  readonly watchdog: Watchdog
  readonly residentRouter: ResidentRouter
  readonly supervisor: AssignmentSupervisor
  readonly authToken: string
  readonly adminToken: string
  private readonly coalesceMs: number
  private readonly allowOrigins: ReadonlySet<string>
  private readonly panelHtmlProvider: () => string
  private readonly onTicketChanged?: (event: { type: string; data: unknown }) => void
  private readonly eventStream: EventStreamServer
  private readonly features: FeatureFlags
  private readonly ownedCodexAdapter?: CodexAppServerAdapter
  private readonly sessions = new Map<string, RouterSession>()
  private readonly outboxRelay: OutboxRelay
  private readonly controlPlane: CoordinatorControlPlane
  private readonly windowLedger: WindowSessionLedger
  private readonly waitQueue = new Set<WaitRegistration>()
  private readonly requestedPort?: number
  private readonly watchdogIntervalMs: number | null
  private watchdogTimer: ReturnType<typeof setInterval> | null = null
  private watchdogInFlight: Promise<WatchdogReport> | null = null
  private readonly sourcePoller: SourcePoller
  private sourcePollerTimer: ReturnType<typeof setInterval> | null = null
  private sourcePollerInFlight: Promise<SourcePollerReport> | null = null
  private readonly notifiedDesktopKeys = new Set<string>()
  private stopped = false
  private server: Server | null = null
  private boundPort = 0
  private ownsDaemonInfo = false
  private readonly buildInfo: DaemonBuildInfo
  private readonly hostCompatibility: HostCompatibilityReport
  private readonly workspaces: WorkspaceManager
  private readonly clockFn: () => string

  constructor(options: CoordinatorServerOptions = {}) {
    this.paths = options.paths ?? resolvePaths()
    ensurePaths(this.paths)
    this.clockFn = options.clock ?? (() => new Date().toISOString())
    this.hostCompatibility = probeAgyHostCompatibility()
    this.authToken = loadOrCreateAuthToken(this.paths.authTokenPath)
    this.adminToken = loadOrCreateAdminToken(this.paths.adminTokenPath, this.authToken)
    const settings = options.settings ?? loadHostRoutingSettings(options.settingsPath ?? defaultSettingsPath(this.paths.homeDir))
    this.features = resolveFeatureFlags(settings)
    const computedBuildInfo = computeDaemonBuildInfo(filterEnabledRouterTools(ROUTER_TOOLS, this.features).map(t => t.name), this.clockFn())
    this.buildInfo = options.gitShaOverride?.trim()
      ? { ...computedBuildInfo, gitSha: options.gitShaOverride.trim() }
      : computedBuildInfo
    let initialAdapters: Partial<Record<AdapterKind, HostWorkerAdapter>>
    if (options.adapters !== undefined) {
      initialAdapters = { ...options.adapters }
    } else {
      const recordUsage = (assignmentId: string, generation: number, usage: TokenUsageSummary) => {
        this.supervisor.recordWorkerUsage(assignmentId, generation, usage)
      }
      initialAdapters = {
        'agy-cli': new AgyCliAdapter({ paths: this.paths, onTokenUsage: recordUsage, useSeatbelt: this.features.seatbelt, seatbeltFeatureEnabled: this.features.seatbelt }),
      }
      if (this.features.codexSurface) {
        this.ownedCodexAdapter = new CodexAppServerAdapter({
          superAgentHome: this.paths.homeDir, codexSocketPath: this.paths.codexSockPath,
          authTokenPath: this.paths.authTokenPath, adminTokenPath: this.paths.adminTokenPath, onTokenUsage: recordUsage,
        })
        initialAdapters['codex-app-server'] = this.ownedCodexAdapter
      }
    }
    this.coalesceMs = options.coalesceMs ?? 2000
    this.allowOrigins = normalizeLocalOrigins(options.allowOrigins)
    this.panelHtmlProvider = options.panelHtmlProvider ?? renderPanelHtml
    this.onTicketChanged = options.onTicketChanged
    this.eventStream = new EventStreamServer({
      socketPath: this.paths.eventsSockPath,
      snapshotProvider: () => buildPanelStructuredContent({ domain: this.domain, windowLedger: this.windowLedger }, { all: true }),
      ...(options.clock ? { clock: options.clock } : {}),
    })
    this.requestedPort = options.port
    this.watchdogIntervalMs = options.watchdogIntervalMs === undefined ? 30_000 : options.watchdogIntervalMs

    const initialPort = options.port ?? settings.listenPort ?? 0
    const workspaces = new WorkspaceManager({paths:this.paths})
    this.workspaces = workspaces
    const forge = this.features.forgeDelivery
      ? (options.forge ?? new ForgeChannel({ settings, workspaceManager: workspaces }))
      : undefined
    const currentGitSha = this.buildInfo.gitSha ?? 'unknown'
    const preOpenSqlite = inspectExistingSqliteStartupSha(this.paths.dbPath)
    if (preOpenSqlite.nonEmpty && preOpenSqlite.recordedGitSha !== currentGitSha) {
      createConsistencyBackup({
        backupsDir: this.paths.backupsDir,
        reason: 'upgrade',
        gitSha: currentGitSha,
        dbPath: this.paths.dbPath,
        configFiles: collectStateBackupConfigFiles(this.paths),
        now: this.clockFn,
      })
    }
    this.domain = new Domain({
      dbPath: this.paths.dbPath,
      settings,
      workspaces,
      agyBrainDirs: [
        resolveIsolatedAgyBrainDir(this.paths.homeDir),
        resolveDefaultAgyBrainDir('agy-cli'),
        resolveDefaultAgyBrainDir('agy-app'),
      ],
      rateLimitEvidence: options.rateLimitEvidence,
      landingGate: createCoordinatorLandingGate({
        getDomain: () => this.domain,
        workspaces,
        settings,
        features: this.features,
        ...(forge ? { forge } : {}),
      }),
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.clockMs ? { clockMs: options.clockMs } : {}),
      workerMcpUrl: `http://127.0.0.1:${initialPort}/mcp/worker`,
      tokenDir: this.paths.workerTokenDir,
      onLaunchPrepared: ctx => this.supervisor?.issueWorkerToken(ctx),
      onWorkerHandleSaved: handle => syncWorkerSessionsMirror(this.daemonStateCtx(), handle),
      onGenerationEnded: (assignmentId, generation) => {
        this.domain.store.onAfterCommit(() => this.supervisor?.revokeWorkerToken(assignmentId, generation))
      },
    })
    if (this.paths.dbPath !== ':memory:') {
      reconcileStartupWorktrees(this.domain, this.workspaces, currentGitSha, this.clockFn)
    }
    this.domain.store.expireStaleOutbox((settings.outboxRetentionDays ?? 7) * 86_400_000)
    this.domain.store.archiveStaleRouterSessions((settings.routerSessionArchiveDays ?? 7) * 86_400_000)
    this.supervisor = new AssignmentSupervisor({
      domain: this.domain,
      paths: this.paths,
      adapters: initialAdapters,
      onDrainOutbox: () => this.drainOutbox(),
      onNotifyChange: (type, data) => this.notifyChange(type, data),
      onNotifyTerminalDesktop: view => notifyTerminalDesktop(this.daemonStateCtx(), view),
      onNotifyAttentionDesktop: (record, ticket) => notifyAttentionDesktop(this.daemonStateCtx(), record, ticket),
    })
    this.watchdog = new Watchdog({
      domain: this.domain,
      adapters: this.supervisor.getAdapters(),
      ...(this.features.independentWatchdog ? { policyResolver: () => getActiveWatchdogPolicy(this.paths) } : {}),
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.clockMs ? { clockMs: options.clockMs } : {}),
      ...(options.monotonicMs ? { monotonicMs: options.monotonicMs } : {}),
      ...(this.features.watchdogSemantic ? {
        semanticProbe: (row, handle, wallMs) => detectSemanticSuspect({
          store: this.domain.store, paths: this.paths,
          hardTimeoutMs: this.features.independentWatchdog ? getActiveWatchdogPolicy(this.paths).hardTimeoutMs : 30 * 60 * 1000,
          hasDiagnoseHook: settings.diagnoseStalls === true,
        }, row, handle, wallMs),
        ...(settings.diagnoseStalls ? {
          diagnose: createWatchdogSemanticDiagnoseHook({
            domain: this.domain, paths: this.paths,
            ...(options.watchdogSemanticInvoker ? { invoker: options.watchdogSemanticInvoker } : {}),
            ...(options.clock ? { clock: options.clock } : {}),
            ...(options.clockMs ? { clockMs: options.clockMs } : {}),
          }),
        } : {}),
      } : {}),
      ...options.watchdogOptions,
    })
    const notificationsEnabled = options.notificationsEnabled !== undefined
      ? options.notificationsEnabled
      : (options.desktopNotifier !== undefined ? true : this.requestedPort !== 0)
    this.outboxRelay = new OutboxRelay({
      store: this.domain.store,
      coalesceMs: this.coalesceMs,
      listSessions: () => this.sessions.values(),
      notificationsEnabled,
      agyAppEndpointPath: this.paths.agyAppEndpointPath,
      ...(options.agyAppPushTransport ? { agyAppPushTransport: options.agyAppPushTransport } : {}),
      ...(options.desktopNotifier ? { desktopNotifier: options.desktopNotifier } : {}),
    })
    this.sourcePoller = new SourcePoller({
      domain: this.domain,
      settings,
      ...(options.sourcePollFetcher ? { fetcher: options.sourcePollFetcher } : {}),
      ...(options.clock ? { clock: options.clock } : {}),
    })
    this.controlPlane = new CoordinatorControlPlane({
      domain: this.domain,
      supervisor: this.supervisor,
      outboxRelay: this.outboxRelay,
      drainOutbox: () => this.drainOutbox(),
      notifyChange: (type, data) => this.notifyChange(type, data),
      notifyPendingAttentions: ticketIds => notifyPendingAttentions(this.daemonStateCtx(), ticketIds),
    })
    const routerHost = settings.routerHost ?? 'agy-cli'
    const routerModel = settings.pools[routerHost].roles.router
    this.residentRouter = new ResidentRouter({
      paths: this.paths,
      domain: this.domain,
      routerHost,
      routerModel,
      routerModels: {
        'agy-cli': settings.pools['agy-cli'].roles.router,
        'codex-cli': settings.pools['codex-cli'].roles.router,
      },
      ...(options.residentRouterSoftTimeoutMs !== undefined ? { softTimeoutMs: options.residentRouterSoftTimeoutMs } : {}),
      ...(options.residentRouterHardTimeoutMs !== undefined ? { hardTimeoutMs: options.residentRouterHardTimeoutMs } : {}),
      ...(options.residentRouterHandler ? { handler: options.residentRouterHandler } : {}),
      ...(options.residentRouterAgyBin ? { agyBin: options.residentRouterAgyBin } : {}),
      ...(options.residentRouterCodexBin ? { codexBin: options.residentRouterCodexBin } : {}),
      getMcpUrl: () => (this.boundPort ? `http://127.0.0.1:${this.boundPort}/mcp` : ''),
      invokeTool: async (name, args, envelope) => await invokeToolForResidentRouter(this.routerRoutesCtx(), name, args, envelope),
      registerWindow: req => this.windowLedger.registerWindowForRouterTurn(req),
      onWindowTurnSettled: (surface, clientSessionId) => this.windowLedger.markWindowRouterSessionIdle(surface, clientSessionId),
      onAfterFastPath: async info => {
        if (info.kind === 'control') await this.supervisor.scheduleControls()
        else await this.supervisor.scheduleDispatch()
        this.notifyChange('ticket.controlled', { kind: info.kind, ...(info.ticketId ? { ticketId: info.ticketId } : {}) })
      },
      onExternalEventDecision: (eventRefs, decision) => {
        const at = this.clockFn()
        for (const ref of eventRefs) {
          this.domain.store.saveDoc('external_event_decision', ref, { ...decision, at })
        }
        this.notifyChange('event.evaluated', { eventRefs, ...decision, at })
      },
      onControlTicket: async req => {
        const { ticket } = await this.controlPlane.controlOrReconcile({
          opId: req.opId,
          id: req.id,
          action: req.action,
          ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
          expectedChannel: { surface: req.surface, clientSessionId: req.clientSessionId },
          expectedWorkspace: req.workspace,
          actor: { surface: req.surface, clientSessionId: req.clientSessionId },
          checkConfirmPrecondition: false,
        })
        return { status: ticket.status }
      },
      onTakeover: async req => {
        const batch = await this.controlPlane.takeover({
          opId: req.opId,
          scope: 'ticket',
          ticketIds: [req.ticketId],
          targetSurface: req.surface,
          targetSessionId: req.clientSessionId,
          workspace: req.workspace,
          expectedRevision: req.expectedRevision,
          notifyAttentions: false,
          notifyChange: false,
        })
        const first = batch.items[0]
        return {
          outcome: first?.outcome ?? 'blocked',
          foregroundRevision: first?.foregroundRevision,
          reason: first?.reason,
        }
      },
      onResolveAttention: async req => {
        const { ticket } = await this.controlPlane.resolveAttention({
          opId: req.opId,
          attentionId: req.attentionId,
          ...(req.allow !== undefined ? { allow: req.allow } : {}),
          ...(req.reply !== undefined ? { reply: req.reply } : {}),
          callerChannel: req.callerChannel,
          callerWorkspace: req.callerWorkspace,
          ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
        })
        return { id: ticket.id }
      },
      onAsyncReply: (envelope, triggerId, reply, ticketId) => {
        if (envelope.kind !== 'window') return
        this.domain.store.enqueueOutbox({
          id: `router-async:${triggerId}`,
          channel: {
            source: `local:${envelope.surface}`,
            thread: envelope.clientSessionId,
            address: {
              surface: envelope.surface,
              clientSessionId: envelope.clientSessionId,
              workspace: envelope.workspace,
            },
          },
          kind: 'reply',
          ...(ticketId ? { ticketId } : {}),
          text: reply,
        }, true)
        this.drainOutbox()
        this.notifyChange('router.updated', { triggerId })
      },
    })
    this.windowLedger = new WindowSessionLedger({
      domain: this.domain,
      paths: this.paths,
      outboxRelay: this.outboxRelay,
      residentRouter: this.residentRouter,
      clockFn: this.clockFn,
      isStopped: () => this.stopped,
      drainOutbox: () => this.drainOutbox(),
      notifyChange: (type, data) => this.notifyChange(type, data),
      recordAgyAppEndpoint: (surface, clientSessionId, lsEndpoint) => this.outboxRelay.recordAgyAppEndpoint(surface, clientSessionId, lsEndpoint),
      flushIdleSseSessions: (surface, clientSessionId, workspaces) => {
        const flushWorkspaces = new Set(workspaces)
        for (const session of this.sessions.values()) {
          if (session.whenIdle && session.channel?.surface === surface &&
              session.channel.clientSessionId === clientSessionId &&
              session.defaultWorkspace && flushWorkspaces.has(outboxWorkspace(session.defaultWorkspace))) {
            this.outboxRelay.flushPendingForSession(session)
          }
        }
      },
    })
  }

  get eventSubscriberCount(): number {
    let sse = 0
    for (const s of this.sessions.values()) sse += s.sseClients.size
    return this.eventStream.clientCount + sse
  }
  get port(): number { return this.boundPort }
  get mcpUrl(): string { return `http://127.0.0.1:${this.boundPort}/mcp` }
  get workerMcpUrl(): string { return `http://127.0.0.1:${this.boundPort}/mcp/worker` }
  get adapters() { return this.supervisor.getAdapters() }
  get nativeRequests() { return this.supervisor.nativeRequests }
  private requestCodexAttention(request: CodexApprovalBridgeRequest) { return this.supervisor.requestNativeAttention(request) }

  private daemonStateCtx(): DaemonStateContext {
    return {
      paths: this.paths,
      domain: this.domain,
      outboxRelay: this.outboxRelay,
      notifiedDesktopKeys: this.notifiedDesktopKeys,
      buildInfo: this.buildInfo,
      hostCompatibility: this.hostCompatibility,
      features: this.features,
      clockFn: this.clockFn,
      setOwnsDaemonInfo: owns => { this.ownsDaemonInfo = owns },
      notifyChange: (type, data) => this.notifyChange(type, data),
    }
  }

  private adminRoutesCtx(): AdminRoutesContext {
    return {
      domain: this.domain,
      paths: this.paths,
      supervisor: this.supervisor,
      isStopped: () => this.stopped,
      verifyAdminAuth: (r, w) => this.verifyAdminAuth(r, w),
      verifyRouterAuth: (r, w) => this.verifyRouterAuth(r, w),
      createStateBackup: reason => createStateBackup(this.daemonStateCtx(), reason),
      notifyChange: (type, data) => this.notifyChange(type, data),
    }
  }

  private opsRoutesCtx(): OpsRoutesContext {
    return {
      domain: this.domain,
      paths: this.paths,
      features: this.features,
      isStopped: () => this.stopped,
      getBoundPort: () => this.boundPort,
      verifyRouterAuth: (r, w) => this.verifyRouterAuth(r, w),
      runSourcePollOnce: () => this.runSourcePollOnce(),
      runWatchdogTick: () => this.runWatchdogTick(),
    }
  }

  registerAdapter(kind: AdapterKind, adapter: HostWorkerAdapter): void {
    this.supervisor.registerAdapter(kind, adapter)
  }

  async waitForPendingVerifications(): Promise<void> {
    await this.supervisor.waitForPendingVerifications()
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort
    acquireDaemonLock(this.daemonStateCtx())
    const targetPort = this.requestedPort ?? this.domain.getSettings().listenPort ?? 0
    const server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(targetPort, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('无法获取 Coordinator HTTP 监听端口')
      this.server = server
      this.boundPort = addr.port
      this.domain.setWorkerEndpoint(`http://127.0.0.1:${this.boundPort}/mcp/worker`)
      writeDaemonInfo(this.daemonStateCtx(), this.boundPort)
      reconcileAutoRoutePolicyFromDisk(this.daemonStateCtx())
      syncWorkerSessionsMirror(this.daemonStateCtx())
      await this.eventStream.start()
      this.stopped = false
      this.supervisor.markRunning()
      await this.domain.reconcileStartup(this.supervisor.getAdapters())
      this.residentRouter.reconcileStartup()
      this.windowLedger.reconcileStaleActiveRouterSessions({ startup: true })
      if (this.domain.store.listTicketIndices({status:'queued'}).length || this.domain.hasPendingReconcileWork()) this.supervisor.scheduleDispatch()
      for (const item of this.domain.store.listPendingAttentions()) {
        if (this.domain.store.getDoc('native_request',item.id)) this.domain.expireAttention(item.id)
      }
      this.supervisor.restoreActiveWorkerTokens()
      syncWorkerSessionsMirror(this.daemonStateCtx())
      if (this.watchdogIntervalMs !== null && this.watchdogIntervalMs > 0) {
        this.watchdogTimer = setInterval(() => {
          void this.runWatchdogTick().catch(() => {})
        }, this.watchdogIntervalMs)
        this.watchdogTimer.unref?.()
      }
      const sourcesCfg = this.domain.getSettings().sources
      if (this.features.sourcePolling && sourcesCfg?.enabled && sourcesCfg.targets.some(t => t.enabled !== false)) {
        const pollMs = Math.max(5_000, sourcesCfg.intervalMs ?? 60_000)
        this.sourcePollerTimer = setInterval(() => {
          void this.runSourcePollOnce().catch(() => {})
        }, pollMs)
        this.sourcePollerTimer.unref?.()
      }
      return this.boundPort
    } catch (error) {
      await this.eventStream.stop()
      if (this.server) {
        const active = this.server
        this.server = null
        const closed = new Promise<void>(resolve => active.close(() => resolve()))
        active.closeAllConnections?.()
        await closed
      } else {
        try { server.close() } catch {}
      }
      if (this.ownsDaemonInfo) {
        this.ownsDaemonInfo = false
        try { unlinkSync(this.paths.daemonInfoPath) } catch {}
      }
      throw error
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.supervisor.beginStop()
    wakeAllWaiters({ domain: this.domain, waitQueue: this.waitQueue }, 'daemon_stopping')
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = null
    }
    if (this.sourcePollerTimer) {
      clearInterval(this.sourcePollerTimer)
      this.sourcePollerTimer = null
    }
    await this.supervisor.drainAndCloseAdapters()
    if (this.watchdogInFlight) {
      try { await this.watchdogInFlight } catch {}
    }
    if (this.sourcePollerInFlight) {
      try { await this.sourcePollerInFlight } catch {}
    }
    await this.residentRouter.close()
    this.outboxRelay.stop()
    for (const session of this.sessions.values()) {
      for (const sse of session.sseClients) {
        try { sse.end() } catch {}
      }
      session.sseClients.clear()
    }
    this.sessions.clear()
    await this.eventStream.stop()
    if (this.server) {
      const s = this.server
      this.server = null
      const closed = new Promise<void>(resolve => s.close(() => resolve()))
      s.closeAllConnections?.()
      await closed
    }
    if (this.ownsDaemonInfo) {
      this.ownsDaemonInfo = false
      try { unlinkSync(this.paths.daemonInfoPath) } catch {}
    }
    await this.ownedCodexAdapter?.close()
    this.domain.close()
  }

  private notifyChange(type: string, data: unknown): void {
    evaluateWaiters({ domain: this.domain, waitQueue: this.waitQueue })
    if ((STREAM_EVENT_TYPES as readonly string[]).includes(type)) {
      if (this.eventStream.clientCount > 0) {
        const base = typeof data === 'object' && data !== null && !Array.isArray(data) ? data : { value: data }
        const allTickets = this.domain.listSummaries({ all: true })
        const resync = ['dispatch.tick', 'worker.report', 'ticket.controlled', 'ticket.submitted', 'watchdog.tick'].includes(type)
          ? {tickets: allTickets} : {}
        const routerData = this.windowLedger.buildRouterSessionsSnapshot(allTickets)
        const watchdogTokenUsage = routerData.watchdogTokenUsage
        const recentWatchdogDiagnoses = listRecentWatchdogDiagnoses(this.domain.store, 10)
        this.eventStream.publish(type as StreamEventType, {
          ...base,
          ...resync,
          policy: this.domain.getAutoRoutePolicy(),
          routerSessions: routerData.allRouterSessions,
          routerSelfTokenUsage: routerData.routerSelfTokenUsage,
          workerPoolTokenUsage: routerData.workerPoolTokenUsage,
          totalTokenUsage: routerData.totalTokenUsage,
          ...(watchdogTokenUsage ? { watchdogTokenUsage } : {}),
          ...(recentWatchdogDiagnoses.length > 0 ? { recentWatchdogDiagnoses } : {}),
          pools: buildPools({ domain: this.domain }, allTickets),
          outbox: recentOutbox({ domain: this.domain }, allTickets),
        })
      } else {
        this.eventStream.advanceSeq()
      }
    }
    this.onTicketChanged?.({ type, data })
  }

  async runDispatchTick(): Promise<DispatchSummary> {
    return this.supervisor.runDispatchTick()
  }

  async runWatchdogTick(): Promise<WatchdogReport> {
    if (this.watchdogInFlight) return this.watchdogInFlight
    const run = (async () => {
      if (this.domain.hasPendingReconcileWork()) void this.supervisor.scheduleDispatch()
      await this.supervisor.checkPendingResults()
      const report = await this.watchdog.inspectOnce()
      if (!this.stopped) {
          this.drainOutbox()
        if (report.autoRecovered?.length) {
          void this.supervisor.scheduleDispatch()
        }
        const applied = report.reconciled.some(entry => entry.applied)
        const hasAutoRecovered = Boolean(report.autoRecovered?.length)
        this.notifyChange('watchdog.tick', {
          checkedAt: report.checkedAt,
          inspectedCount: report.inspectedCount,
          reconciledCount: report.reconciled.length,
          ...(hasAutoRecovered ? { autoRecovered: report.autoRecovered } : {}),
          ...((applied || hasAutoRecovered) && this.eventStream.clientCount > 0 ? { tickets: this.domain.listSummaries({ all: true }) } : {}),
        })
        if (applied) {
          for (const entry of report.reconciled) {
            if (!entry.applied) continue
            const view = this.domain.get(entry.ticketId)
            if (view) notifyTerminalDesktop(this.daemonStateCtx(), view)
          }
          this.notifyChange('watchdog.reconciled', report)
        }
      }
      return report
    })()
    this.watchdogInFlight = run
    try {
      return await run
    } finally {
      if (this.watchdogInFlight === run) {
        this.watchdogInFlight = null
      }
    }
  }

  private checkHostAndOrigin(req: IncomingMessage, res: ServerResponse): boolean {
    const expectedHost = `127.0.0.1:${this.boundPort}`
    if (req.headers.host !== expectedHost) {
      sendJson(res, 403, { error: `拒绝非环回固定 Host 请求: ${String(req.headers.host ?? '')}` })
      return false
    }
    const origin = req.headers.origin
    if (typeof origin === 'string' && origin.trim().length > 0) {
      const trimmedOrigin = origin.trim()
      if (!this.allowOrigins.has(trimmedOrigin)) {
        sendJson(res, 403, { error: `拒绝跨源 Origin 请求: ${trimmedOrigin}` })
        return false
      }
    }
    return true
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.checkHostAndOrigin(req, res)) return
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'

    if (urlPath === '/mcp/worker') {
      await handleWorkerEndpoint({
        domain: this.domain,
        supervisor: this.supervisor,
        residentRouter: this.residentRouter,
        drainOutbox: () => this.drainOutbox(),
        notifyChange: (type, data) => this.notifyChange(type, data),
        notifyAttentionDesktop: (record, ticket) => notifyAttentionDesktop(this.daemonStateCtx(), record, ticket),
      }, req, res)
      return
    }
    if (urlPath === '/mcp') {
      await handleRouterEndpoint({
        domain: this.domain,
        paths: this.paths,
        features: this.features,
        residentRouter: this.residentRouter,
        outboxRelay: this.outboxRelay,
        sessions: this.sessions,
        panelHtmlProvider: this.panelHtmlProvider,
        verifyRouterAuth: (r, w) => this.verifyRouterAuth(r, w),
        executeResidentRouterTool: (params, r) => executeResidentRouterTool(this.routerRoutesCtx(), params, r),
        executeRouterTool: (session, params, r) => this.executeRouterTool(session, params, r),
      }, req, res)
      return
    }
    if (urlPath === '/admin/reconcile-cancel') {
      await handleAdminReconcileCancel(this.adminRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/backup') {
      await handleBackupEndpoint(this.adminRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/router/foreground') {
      if (!this.features.crossSurfaceTakeover) return sendJson(res, 403, { error: featureDisabledMessage('crossSurfaceTakeover') })
      return handleForeground({
        domain: this.domain,
        controlPlane: this.controlPlane,
        verifyRouterAuth: (r, w) => this.verifyRouterAuth(r, w),
      }, req, res)
    }
    if (urlPath === '/router/turn') {
      await handleRouterTurn(this.routerRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/router/heartbeat') {
      await handleRouterHeartbeat(this.routerRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/router/push-claim') {
      await handleRouterPushClaim({
        outboxRelay: this.outboxRelay,
        windowLedger: this.windowLedger,
        verifyRouterAuth: (r, w) => this.verifyRouterAuth(r, w),
        isStopped: () => this.stopped,
      }, req, res)
      return
    }
    if (urlPath === '/policy') {
      await handlePolicyEndpoint(this.routerRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/events') {
      await handleEventsEndpoint(this.routerRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/threads/lifecycle') {
      if (!this.features.sourcePolling) return sendJson(res, 403, { error: featureDisabledMessage('sourcePolling') })
      await handleThreadLifecycleEndpoint(this.routerRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/sources/poll') {
      await handleSourcesPoll(this.opsRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/watchdog/once') {
      await handleWatchdogOnce(this.opsRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/watchdog/explain' && req.method === 'GET') {
      await handleWatchdogExplain(this.opsRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/router/delivery-audit' && req.method === 'GET') {
      handleRouterDeliveryAudit(this.opsRoutesCtx(), req, res)
      return
    }
    if (urlPath === '/healthz' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, port: this.boundPort, pid: process.pid, buildInfo: this.buildInfo, hostCompatibility: this.hostCompatibility })
      return
    }
    sendJson(res, 404, { error: 'Not found' })
  }

  private verifyRouterAuth(req: IncomingMessage, res: ServerResponse): boolean {
    const token = readBearerToken(req)
    if (!token || !timingSafeHexEqual(sha256Hex(token), sha256Hex(this.authToken))) {
      sendJson(res, 401, { error: 'Router Bearer Token 无效或缺失' })
      return false
    }
    return true
  }

  private verifyAdminAuth(req: IncomingMessage, res: ServerResponse): boolean {
    const token = readBearerToken(req)
    if (
      !token
      || !timingSafeHexEqual(sha256Hex(token), sha256Hex(this.adminToken))
      || timingSafeHexEqual(sha256Hex(token), sha256Hex(this.authToken))
    ) {
      sendJson(res, 401, { error: 'Admin Bearer Token 无效或缺失' })
      return false
    }
    return true
  }

  async runSourcePollOnce(): Promise<SourcePollerReport> {
    if (this.sourcePollerInFlight) return this.sourcePollerInFlight
    this.sourcePollerInFlight = (async () => {
      const report = await this.sourcePoller.pollOnce()
      if (report.totalIngested > 0) {
        const dispatch = await this.runDispatchTick()
        this.notifyChange('sources.polled', { report, dispatch })
      }
      return report
    })().finally(() => {
      this.sourcePollerInFlight = null
    })
    return this.sourcePollerInFlight
  }

  private routerRoutesCtx(): RouterRoutesContext {
    return {
      domain: this.domain,
      features: this.features,
      residentRouter: this.residentRouter,
      supervisor: this.supervisor,
      windowLedger: this.windowLedger,
      isStopped: () => this.stopped,
      verifyRouterAuth: (req, res) => this.verifyRouterAuth(req, res),
      executeRouterTool: (session, params, req) => this.executeRouterTool(session, params, req),
      recordAgyAppEndpoint: (surface, clientSessionId, raw) => this.outboxRelay.recordAgyAppEndpoint(surface, clientSessionId, raw),
      checkForeground: (id, channel, expected) => checkForeground({ domain: this.domain }, id, channel, expected),
      drainOutbox: () => this.drainOutbox(),
      notifyPendingAttentions: ticketIds => notifyPendingAttentions(this.daemonStateCtx(), ticketIds),
      notifyChange: (type, data) => this.notifyChange(type, data),
      applyAutoRoutePolicyPatch: patch => applyAutoRoutePolicyPatch(this.daemonStateCtx(), patch),
      parseChannelArgs: args => parseChannelArgs(args),
      assertChannelConsistent: (bound, requestedSurface, requestedClient) => assertChannelConsistent(bound, requestedSurface, requestedClient),
    }
  }

  private routerToolsCtx(): RouterToolsContext {
    const routesCtx = this.routerRoutesCtx()
    return {
      domain: this.domain,
      paths: this.paths,
      features: this.features,
      supervisor: this.supervisor,
      outboxRelay: this.outboxRelay,
      controlPlane: this.controlPlane,
      waitQueue: this.waitQueue,
      isStopped: () => this.stopped,
      applyAutoRoutePolicyPatch: patch => applyAutoRoutePolicyPatch(this.daemonStateCtx(), patch),
      resolveSessionChannel: (session, args) => resolveSessionChannel({ outboxRelay: this.outboxRelay }, session, args),
      resolveBoundForegroundHolder: (session, channel) => resolveBoundForegroundHolder(session, channel),
      resolveExplicitCallerIdentity: (session, args, label) => resolveExplicitCallerIdentity(routesCtx, session, args, label),
      resolveAmbiguousCallerIdentity: (session, args) => resolveAmbiguousCallerIdentity(routesCtx, session, args),
      peekSubmitChannel: (session, args) => peekSubmitChannel(session, args),
      checkForeground: (id, channel, expected) => checkForeground({ domain: this.domain }, id, channel, expected),
      refreshTranscriptUsagesThrottled: () => this.windowLedger.refreshTranscriptUsagesThrottled(() => {
        void this.supervisor.scheduleControls().catch(() => {})
      }),
      buildPanelStructuredContent: (args, sessionChannel) => buildPanelStructuredContent({ domain: this.domain, windowLedger: this.windowLedger }, args, sessionChannel),
      evaluateWaitTargets: reg => evaluateWaitTargets({ domain: this.domain }, reg),
      resolveWaiter: (reg, wokenBy) => resolveWaiter({ domain: this.domain, waitQueue: this.waitQueue }, reg, wokenBy),
      notifyChange: (type, data) => this.notifyChange(type, data),
    }
  }

  private async executeRouterTool(session: RouterSession, params: Record<string, unknown>, req?: IncomingMessage) {
    return await executeRouterToolFlow(this.routerToolsCtx(), session, params, req)
  }

  drainOutbox(): void {
    if (!this.stopped) this.outboxRelay.drainOutbox()
  }
}
