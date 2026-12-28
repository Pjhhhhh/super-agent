/** @author Pjh */
import type { IncomingMessage } from 'node:http'
import type { AssignmentSupervisor } from '../assignment-supervisor.ts'
import type { BackupMetadata } from '../backup.ts'
import {
  parseAutoRouteDecisionMode,
  parseAutoRouteMode,
  parsePoolKey,
  type AutoRouteDecisionMode,
  type AutoRouteMode,
  type AutoRoutePolicy,
  type ChannelContext,
  type ExecutionPoolKey,
  type OutboxRecord,
  type PoolKey,
  type TicketSummaryView,
} from '../contracts.ts'
import type { CoordinatorControlPlane } from '../control-plane-ops.ts'
import { callDecisionMemory, decisionMemoryTool } from '../decision-memory.ts'
import type { Domain } from '../domain.ts'
import type { FeatureFlags } from '../features.ts'
import { IndependentWatchdog } from '../independent-watchdog.ts'
import type { OutboxRelay } from '../outbox-relay.ts'
import type { SuperAgentPaths } from '../paths.ts'
import {
  compactOutboxForRouter,
  compactTicketForRouter,
  DEFAULT_WAIT_TIMEOUT_MS,
  RECENT_OUTBOX_LIMIT,
  truncateText,
  type RouterSession,
  type WaitRegistration,
  type WaitWakeReason,
} from './protocol.ts'
import { MAX_WAIT_TIMEOUT_MS } from './tool-schemas.ts'

export interface PanelStructuredContent {
  readonly policy: AutoRoutePolicy
  readonly pools: readonly {
    readonly poolKey: ExecutionPoolKey
    readonly maxWorkers: number
    readonly activeSlots: number
    readonly queuedCount: number
    readonly rateLimited: boolean
    readonly [key: string]: unknown
  }[]
  readonly tickets: readonly TicketSummaryView[]
  readonly attentions: readonly Record<string, unknown>[]
  readonly outbox: readonly OutboxRecord[]
  readonly [key: string]: unknown
}

export interface RouterToolsContext {
  readonly domain: Domain
  readonly paths: SuperAgentPaths
  readonly features: FeatureFlags
  readonly supervisor: AssignmentSupervisor
  readonly outboxRelay: OutboxRelay
  readonly controlPlane: CoordinatorControlPlane
  readonly waitQueue: Set<WaitRegistration>
  readonly isStopped: () => boolean
  readonly applyAutoRoutePolicyPatch: (patch: {
    defaultMode?: AutoRouteDecisionMode
    surface?: PoolKey
    mode?: AutoRouteMode
    resetSurfaces?: boolean
  }) => { readonly policy: AutoRoutePolicy; readonly backup: BackupMetadata }
  readonly resolveSessionChannel: (session: RouterSession, args: Record<string, unknown>) => ChannelContext | undefined
  readonly resolveBoundForegroundHolder: (session: RouterSession, channel: ChannelContext | undefined) => ChannelContext | undefined
  readonly resolveExplicitCallerIdentity: (
    session: RouterSession,
    args: Record<string, unknown>,
    actionLabel: string,
  ) => { readonly channel: ChannelContext; readonly workspace?: string }
  readonly resolveAmbiguousCallerIdentity: (
    session: RouterSession,
    args: Record<string, unknown>,
  ) => { readonly channel: ChannelContext; readonly workspace?: string }
  readonly peekSubmitChannel: (session: RouterSession, args: Record<string, unknown>) => ChannelContext
  readonly checkForeground: (id: string, channel: ChannelContext | undefined, expected: unknown) => void
  readonly refreshTranscriptUsagesThrottled: () => void
  readonly buildPanelStructuredContent: (args: Record<string, unknown>, sessionChannel?: ChannelContext) => PanelStructuredContent
  readonly evaluateWaitTargets: (
    reg: Pick<WaitRegistration, 'ticketIds' | 'trackedTicketIds' | 'surface' | 'clientSessionId' | 'workspace'>,
  ) => {
    readonly wake: boolean
    readonly wokenBy: WaitWakeReason
    readonly settled: boolean
    readonly remainingActiveIds: readonly string[]
    readonly tickets: readonly TicketSummaryView[]
    readonly attentions: readonly Record<string, unknown>[]
    readonly outbox: readonly OutboxRecord[]
  }
  readonly resolveWaiter: (reg: WaitRegistration, wokenBy: WaitWakeReason) => void
  readonly notifyChange: (type: string, data: unknown) => void
}

export async function tryExecuteRouterQueryTool(
  ctx: RouterToolsContext,
  session: RouterSession,
  name: string,
  args: Record<string, unknown>,
  req?: IncomingMessage,
): Promise<{ readonly handled: true; readonly result: Record<string, unknown> } | { readonly handled: false }> {
    if (name === decisionMemoryTool.name) {
      if (session.multiplexed) {
        const ws = session.defaultWorkspace
        const activeInWs = ws
          ? ctx.domain.store.listRouterSessions().filter(s => s.status === 'active' && s.workspaceDir === ws)
          : []
        if (activeInWs.length === 1) {
          const only = activeInWs[0]!
          return { handled: true, result: callDecisionMemory(
            ctx.domain,
            { workspace: ws, channel: { surface: only.surface, clientSessionId: only.clientSessionId } },
            args,
          ) }
        }
        throw new Error('长期决定需要独立绑定的前台会话')
      }
      return { handled: true, result: callDecisionMemory(ctx.domain, { workspace: session.defaultWorkspace, channel: session.channel }, args) }
    }


    if (name === 'sa_policy') {
      const action = typeof args.action === 'string' ? args.action : 'get'
      if (action === 'set') {
        if (session.residentRouter) {
          throw new Error('常驻 Router 禁止修改 Auto-Route Policy，请使用 super-agent on/off 切换')
        }
        const patch = {
          ...(args.defaultMode !== undefined ? { defaultMode: parseAutoRouteDecisionMode(args.defaultMode) } : {}),
          ...(args.surface !== undefined ? { surface: parsePoolKey(args.surface, 'surface') } : {}),
          ...(args.mode !== undefined ? { mode: parseAutoRouteMode(args.mode) } : {}),
          ...(typeof args.resetSurfaces === 'boolean' ? { resetSurfaces: args.resetSurfaces } : {}),
        }
        const { policy: next, backup } = ctx.applyAutoRoutePolicyPatch(patch)
        return {
          handled: true,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ policy: next, backup }) }],
            structuredContent: { policy: next, backup },
          },
        }
      }
      const policy = ctx.domain.getAutoRoutePolicy()
      return {
        handled: true,
        result: {
        content: [{ type: 'text', text: JSON.stringify({ policy }) }],
        structuredContent: { policy },
        },
      }
    }


    if (name === 'sa_wait') {
      const channel = ctx.resolveSessionChannel(session, args)
      const ticketIds = Array.isArray(args.ticketIds)
        ? args.ticketIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map(id => id.trim())
        : null
      const rawTimeout = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
        ? Math.trunc(args.timeoutMs)
        : DEFAULT_WAIT_TIMEOUT_MS
      const timeoutMs = Math.max(100, Math.min(MAX_WAIT_TIMEOUT_MS, rawTimeout))
      const surface = args.surface !== undefined ? parsePoolKey(args.surface, 'surface') : channel?.surface
      const clientSessionId = typeof args.clientSessionId === 'string' && args.clientSessionId.trim()
        ? args.clientSessionId.trim()
        : channel?.clientSessionId

      const workspace = session.workspaceBound ? session.defaultWorkspace : undefined
      const initial = ctx.evaluateWaitTargets({ ticketIds, surface, clientSessionId, workspace })
      if (initial.wake) {
        const payload = {
          wokenBy: initial.wokenBy,
          settled: initial.settled,
          remainingActiveIds: initial.remainingActiveIds,
          attentions: initial.attentions,
          tickets: initial.tickets.map(compactTicketForRouter),
          outbox: compactOutboxForRouter(initial.outbox, 6),
        }
        return {
          handled: true,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        }
      }

      if (ctx.isStopped()) {
        const payload = {
          wokenBy: 'daemon_stopping' as const,
          settled: false,
          remainingActiveIds: initial.remainingActiveIds,
          attentions: initial.attentions,
          tickets: initial.tickets.map(compactTicketForRouter),
          outbox: compactOutboxForRouter(initial.outbox, 6),
        }
        return {
          handled: true,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        }
      }

      return {
        handled: true,
        result: await new Promise<Record<string, unknown>>(resolve => {
          const reg: WaitRegistration = {
            workspace,
            ticketIds,
            trackedTicketIds: ticketIds?.length ? null : new Set(initial.tickets.map(t => t.id)),
            surface,
            clientSessionId,
            resolve,
            settled: false,
            timer: setTimeout(() => {
              ctx.resolveWaiter(reg, 'timeout')
            }, timeoutMs),
          }
          ctx.waitQueue.add(reg)
          const onClose = () => {
            ctx.resolveWaiter(reg, 'cancelled')
          }
          reg.cleanup = () => {
            req?.off('close', onClose)
          }
          req?.once('close', onClose)
        }),
      }
    }


    if (name === 'sa_status') {
      ctx.refreshTranscriptUsagesThrottled()
      const channel = ctx.resolveSessionChannel(session, args)
      const scoped = session.workspaceBound && session.defaultWorkspace
        ? {...args, workspace:session.defaultWorkspace, all:false} : args
      const structured = ctx.buildPanelStructuredContent(scoped, channel)
      const requestedId = typeof args.id === 'string' && /^T-\d+$/i.test(args.id.trim())
        ? args.id.trim().toUpperCase() : undefined
      const subtaskTree = requestedId && structured.tickets.some(t => t.id === requestedId)
        ? (() => {
            const tree = ctx.domain.getSubtaskTree(requestedId)
            return tree.children.length > 0 || tree.parent.parentTicketId
              ? {
                  parentId: tree.parent.parentTicketId ?? null,
                  childIds: tree.children.map(c => c.id),
                  activeCount: tree.activeCount,
                  failed: tree.failed,
                  reports: tree.reports,
                  tokenUsage: tree.tokenUsage,
                }
              : undefined
          })()
        : undefined
      if (session.residentRouter) {
        const slimTicket = (t: ReturnType<typeof compactTicketForRouter>) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          mode: t.mode,
          poolKey: t.poolKey,
          generation: t.generation,
          workspace: t.workspace,
          holdsSlot: t.holdsSlot,
          waitReason: t.waitReason ?? null,
          requestedModel: t.requestedModel ?? null,
          confirmedModel: t.confirmedModel ?? null,
          updatedAt: t.updatedAt,
          ...(typeof t.summary === 'string' && t.summary ? { summary: truncateText(t.summary, 200) } : {}),
        })
        const activeTickets = structured.tickets
          .filter(t => !['completed', 'failed', 'cancelled'].includes(t.status))
          .map(compactTicketForRouter)
        const recentTerminal = structured.tickets
          .filter(t => ['completed', 'failed', 'cancelled'].includes(t.status))
          .slice(-5)
          .map(compactTicketForRouter)
        const routerPayload = {
          policy: structured.policy,
          pools: structured.pools.map(p => ({
            poolKey: p.poolKey,
            maxWorkers: p.maxWorkers,
            activeSlots: p.activeSlots,
            queuedCount: p.queuedCount,
            rateLimited: p.rateLimited,
          })),
          activeCount: activeTickets.length,
          terminalShown: recentTerminal.length,
          tickets: [...activeTickets.map(slimTicket), ...recentTerminal.map(slimTicket)],
          attentions: structured.attentions,
          outbox: compactOutboxForRouter(structured.outbox, 5),
          ...(subtaskTree ? { subtaskTree } : {}),
        }
        return {
          handled: true,
          result: {
            content: [{ type: 'text', text: JSON.stringify(routerPayload) }],
            structuredContent: routerPayload,
          },
        }
      }
      const compactTextPayload = {
        ...structured,
        ...(subtaskTree ? { subtaskTree } : {}),
        tickets: structured.tickets.map(compactTicketForRouter),
        outbox: compactOutboxForRouter(structured.outbox, RECENT_OUTBOX_LIMIT),
      }
      return {
        handled: true,
        result: {
        content: [{ type: 'text', text: JSON.stringify(compactTextPayload) }],
        structuredContent: subtaskTree ? { ...structured, subtaskTree } : structured,
        },
      }
    }


    if (name === 'sa_read') {
      const refStr = String(args.ref ?? '').trim()
      const page = ctx.domain.read(refStr, {
        offset: typeof args.offset === 'number' ? args.offset : 0,
        limit: typeof args.limit === 'number' ? args.limit : 20,
        scope: {
          workspace: session.defaultWorkspace,
          workspaceBound: session.workspaceBound,
          channel: session.channel,
          pendingClientSessionId: Boolean(session.pendingClientSessionId),
          forbidWindowOutbox: Boolean(session.residentRouter && !session.channel),
        },
      })
      if (!page) throw new Error(`找不到引用 ${refStr}`)
      return {
        handled: true,
        result: {
        content: [{ type: 'text', text: JSON.stringify(page) }],
        structuredContent: page,
        },
      }
    }


    if (name === 'sa_diagnose') {
      const channel = ctx.resolveSessionChannel(session, args)
      const id = String(args.id ?? '').trim().toUpperCase()
      if (!/^T-\d+$/.test(id)) throw new Error('sa_diagnose 需要有效的工单编号')
      if (session.workspaceBound && session.defaultWorkspace && !ctx.domain.canReadReference(id, session.defaultWorkspace, channel)) {
        throw new Error('目标不属于当前工作区')
      }
      const explanation = await new IndependentWatchdog(ctx.paths).explainTicket(id)
      return {
        handled: true,
        result: {
        content: [{ type: 'text', text: JSON.stringify(explanation) }],
        structuredContent: explanation,
        },
      }
    }


    if (name === 'sa_open_panel') {
      ctx.refreshTranscriptUsagesThrottled()
      const channel = ctx.resolveSessionChannel(session, args)
      const scoped = session.workspaceBound && session.defaultWorkspace
        ? {...args, workspace:session.defaultWorkspace, all:false} : args
      const structured = ctx.buildPanelStructuredContent(scoped, channel)
      const focusAttentionId = typeof args.focusAttentionId === 'string' && args.focusAttentionId.trim()
        ? args.focusAttentionId.trim()
        : undefined
      const out = focusAttentionId ? { ...structured, focusAttentionId } : structured
      return {
        handled: true,
        result: {
        content: [{ type: 'text', text: `Super Agent 当前工单数: ${structured.tickets.length}` }],
        structuredContent: out,
        },
      }
    }


  return { handled: false }
}
