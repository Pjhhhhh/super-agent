/** @author Pjh */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AssignmentSupervisor } from '../assignment-supervisor.ts'
import type { BackupMetadata } from '../backup.ts'
import {
  NO_WORKSPACE_SCOPE,
  POOL_KEYS,
  parseAutoRouteDecisionMode,
  parseAutoRouteMode,
  parsePoolKey,
  type AutoRouteDecisionMode,
  type AutoRouteMode,
  type AutoRoutePolicy,
  type ChannelContext,
  type PoolKey,
} from '../contracts.ts'
import type { Domain } from '../domain.ts'
import { featureDisabledMessage, type FeatureFlags } from '../features.ts'
import { ingestLocalSource } from '../local-source.ts'
import {
  RESIDENT_ROUTER_TOKEN_HEADER,
  applyTurnEnvelopeToToolArgs,
  type ResidentRouter,
  type TurnEnvelope,
} from '../resident-router.ts'
import type { WindowSessionLedger } from '../window-session-ledger.ts'
import { asObj, readJsonBody, sendJson, type RouterSession } from './protocol.ts'

export interface RouterRoutesContext {
  readonly domain: Domain
  readonly features: FeatureFlags
  readonly residentRouter: ResidentRouter
  readonly supervisor: AssignmentSupervisor
  readonly windowLedger: WindowSessionLedger
  readonly isStopped: () => boolean
  readonly verifyRouterAuth: (req: IncomingMessage, res: ServerResponse) => boolean
  readonly executeRouterTool: (
    session: RouterSession,
    params: Record<string, unknown>,
    req?: IncomingMessage,
  ) => Promise<unknown>
  readonly recordAgyAppEndpoint: (surface: PoolKey, clientSessionId: string, raw: unknown) => void
  readonly checkForeground: (id: string, channel: ChannelContext | undefined, expected: unknown) => void
  readonly drainOutbox: () => void
  readonly notifyPendingAttentions: (ticketIds?: Iterable<string>) => void
  readonly notifyChange: (type: string, data: unknown) => void
  readonly applyAutoRoutePolicyPatch: (patch: {
    defaultMode?: AutoRouteDecisionMode
    surface?: PoolKey
    mode?: AutoRouteMode
    resetSurfaces?: boolean
  }) => { readonly policy: AutoRoutePolicy; readonly backup: BackupMetadata }
  readonly parseChannelArgs: (args: Record<string, unknown>) => {
    requestedSurface?: PoolKey
    requestedClient?: string
  }
  readonly assertChannelConsistent: (
    bound: ChannelContext,
    requestedSurface?: PoolKey,
    requestedClient?: string,
  ) => void
}

export function buildResidentRouterSession(envelope: TurnEnvelope): RouterSession {
  if (envelope.kind === 'external_source') {
    return {
      id: 'resident-router-external',
      multiplexed: false,
      explicitClientSession: false,
      workspaceBound: true,
      residentRouter: true,
      defaultWorkspace: envelope.workspace,
      sseClients: new Set(),
    }
  }
  return {
    id: `resident-router:${envelope.surface}:${envelope.clientSessionId}`,
    multiplexed: false,
    explicitClientSession: true,
    boundSurface: envelope.surface,
    workspaceBound: true,
    residentRouter: true,
    channel: { surface: envelope.surface, clientSessionId: envelope.clientSessionId },
    defaultWorkspace: envelope.workspace,
    sseClients: new Set(),
  }
}

export async function executeResidentRouterTool(
  ctx: RouterRoutesContext,
  params: Record<string, unknown>,
  req?: IncomingMessage,
) {
  const tokenHeader = typeof req?.headers[RESIDENT_ROUTER_TOKEN_HEADER] === 'string'
    ? req.headers[RESIDENT_ROUTER_TOKEN_HEADER].trim()
    : ''
  if (tokenHeader && !ctx.residentRouter.verifyActiveTurnToken(tokenHeader)) {
    throw new Error('Resident Router 回合凭证已失效或不在活跃回合中')
  }
  const boundTurn = ctx.residentRouter.getActiveTurnBinding()
  if (!boundTurn) {
    throw new Error('当前没有活跃的 Resident Router 单轮信封')
  }
  const name = typeof params.name === 'string' ? params.name : ''
  const rawArgs = asObj(params.arguments)
  const enforcedArgs = applyTurnEnvelopeToToolArgs(boundTurn.envelope, name, rawArgs, boundTurn.text, boundTurn.triggerIds.at(-1))
  const session = buildResidentRouterSession(boundTurn.envelope)
  const res = await ctx.executeRouterTool(session, { ...params, name, arguments: enforcedArgs }, req)
  ctx.residentRouter.recordAppliedToolOp(name, enforcedArgs, res, boundTurn)
  return res
}

export async function invokeToolForResidentRouter(
  ctx: RouterRoutesContext,
  name: string,
  args: Record<string, unknown>,
  envelope: TurnEnvelope,
) {
  const enforcedArgs = applyTurnEnvelopeToToolArgs(envelope, name, args, ctx.residentRouter.getActiveTurnText(), ctx.residentRouter.getActiveTurnBinding()?.triggerIds.at(-1))
  const session = buildResidentRouterSession(envelope)
  return await ctx.executeRouterTool(session, { name, arguments: enforcedArgs })
}

export async function handleRouterTurn(
  ctx: RouterRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Router turn 端点仅接受 POST' })
    return
  }
  if (!ctx.verifyRouterAuth(req, res)) return
  if (ctx.isStopped()) {
    sendJson(res, 503, { error: 'Coordinator 正在停机' })
    return
  }
  let body: unknown
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  const obj = asObj(body)
  let surface: PoolKey
  try {
    surface = parsePoolKey(obj.surface, 'surface')
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  const clientSessionId = typeof obj.clientSessionId === 'string' ? obj.clientSessionId.trim() : ''
  if (!clientSessionId) {
    sendJson(res, 400, { error: 'clientSessionId 不能为空' })
    return
  }
  const text = typeof obj.text === 'string' ? obj.text : ''
  const workspace = typeof obj.workspace === 'string' && obj.workspace.trim()
    ? obj.workspace.trim()
    : NO_WORKSPACE_SCOPE
  const workspaces = Array.isArray(obj.workspaces)
    ? obj.workspaces.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
    : undefined
  const softTimeoutMs = typeof obj.softTimeoutMs === 'number' && Number.isFinite(obj.softTimeoutMs) && obj.softTimeoutMs >= 20
    ? Math.min(25_000, Math.trunc(obj.softTimeoutMs))
    : undefined
  ctx.recordAgyAppEndpoint(surface, clientSessionId, obj.lsEndpoint)
  const result = await ctx.residentRouter.handleTurn({
    surface,
    clientSessionId,
    workspace,
    ...(workspaces ? { workspaces } : {}),
    text,
    ...(typeof obj.transcriptPath === 'string' && obj.transcriptPath.trim() ? { transcriptPath: obj.transcriptPath.trim() } : {}),
    ...(typeof obj.triggerId === 'string' && obj.triggerId.trim() ? { triggerId: obj.triggerId.trim() } : {}),
    ...(obj.requireOutboxAck === true ? { requireOutboxAck: true } : {}),
    ...(softTimeoutMs !== undefined ? { softTimeoutMs } : {}),
  })
  sendJson(res, 200, result)
}

export async function handleRouterHeartbeat(
  ctx: RouterRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Heartbeat 端点仅接受 POST' })
    return
  }
  if (!ctx.verifyRouterAuth(req, res)) return
  let body: unknown
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  const obj = asObj(body)
  let surface: PoolKey
  try {
    surface = parsePoolKey(obj.surface, 'surface')
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  const clientSessionId = typeof obj.clientSessionId === 'string' ? obj.clientSessionId.trim() : ''
  if (!clientSessionId) {
    sendJson(res, 400, { error: 'clientSessionId 不能为空' })
    return
  }
  const result = ctx.windowLedger.handleHeartbeatRequest(surface, clientSessionId, obj, res)
  sendJson(res, result.statusCode, result.body)
}

export async function handleEventsEndpoint(
  ctx: RouterRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!ctx.verifyRouterAuth(req, res)) return
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Events 端点仅接受 POST' })
    return
  }
  let body: unknown
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  const obj = asObj(body)
  try {
    const direct = typeof obj.thread === 'string' && /^local:T-\d+$/i.test(obj.thread.trim())
    if (!direct && !ctx.features.sourcePolling) return sendJson(res, 403, { error: featureDisabledMessage('sourcePolling') })
    if (direct) {
      const ticketId = String(obj.thread).trim().slice(6).toUpperCase()
      const ticket = ctx.domain.store.getTicketIndex(ticketId)
      if (ticket) {
        const channel = { surface: parsePoolKey(obj.surface, 'surface'), clientSessionId: String(obj.clientSessionId ?? '') }
        ctx.checkForeground(ticket.id, channel, obj.foregroundRevision)
      }
    }
    const result = ingestLocalSource(ctx.domain, obj) ?? ctx.domain.ingestEvent({
      opId: typeof obj.opId === 'string' && obj.opId.trim() ? obj.opId.trim() : randomUUID(),
      source: String(obj.source ?? ''),
      thread: String(obj.thread ?? ''),
      ...(typeof obj.workspace === 'string' ? { workspace: obj.workspace } : {}),
      text: String(obj.text ?? ''),
      ...(typeof obj.human === 'boolean' ? { human: obj.human } : {}),
      ...(typeof obj.actorId === 'string' ? { actorId: obj.actorId } : {}),
      ...(typeof obj.precheck === 'boolean' ? { precheck: obj.precheck } : {}),
      ...(typeof obj.offlineRouter === 'boolean' ? { offlineRouter: obj.offlineRouter } : {}),
      ...(obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
        ? { metadata: obj.metadata as Record<string, unknown> }
        : {}),
    })
    if (obj.threadLifecycle && typeof obj.threadLifecycle === 'object' && !Array.isArray(obj.threadLifecycle)) {
      const lc = obj.threadLifecycle as Record<string, unknown>
      if (lc.outcome === 'merged' || lc.outcome === 'closed') {
        ctx.domain.threadClosed({
          opId: typeof lc.opId === 'string' && lc.opId.trim() ? lc.opId.trim() : `${result.eventRef}:lifecycle`,
          thread: result.threadKey,
          outcome: lc.outcome,
          at: typeof lc.at === 'string' && lc.at.trim() ? lc.at.trim() : new Date().toISOString(),
        })
      }
    }
    if (result.route === 'fast_path_direct' || ctx.domain.hasPendingReconcileWork()) {
      await ctx.supervisor.scheduleDispatch()
    } else if (result.route === 'slow_path_router') {
      const policy = ctx.domain.getAutoRoutePolicy()
      const autoRouteEnabled = policy.defaultMode === 'auto-route'
        || POOL_KEYS.some(s => policy.surfaces[s] === 'auto-route')
      if (ctx.residentRouter.hasCustomHandler() || autoRouteEnabled) {
        void ctx.residentRouter.evaluateExternalEvent({
          sourceScope: `${String(obj.source ?? 'external')}:${result.threadKey}`,
          workspace: typeof obj.workspace === 'string' && obj.workspace.trim() ? obj.workspace.trim() : NO_WORKSPACE_SCOPE,
          eventRefs: [result.eventRef],
          text: String(obj.text ?? ''),
        }).catch(() => {})
      }
      ctx.drainOutbox()
    }
    ctx.notifyPendingAttentions(result.fanoutTicketIds.length ? result.fanoutTicketIds : undefined)
    const { eventRef, route, threadKey, fanoutTicketIds } = result
    ctx.notifyChange('event.ingested', { eventRef, route, threadKey, fanoutTicketIds })
    sendJson(res, 200, result)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
  }
}

export async function handleThreadLifecycleEndpoint(
  ctx: RouterRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!ctx.verifyRouterAuth(req, res)) return
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Thread lifecycle 端点仅接受 POST' })
    return
  }
  let body: unknown
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  const obj = asObj(body)
  const action = typeof obj.action === 'string' ? obj.action.trim() : ''
  const thread = typeof obj.thread === 'string' ? obj.thread.trim() : ''
  const opId = typeof obj.opId === 'string' && obj.opId.trim() ? obj.opId.trim() : randomUUID()
  const at = typeof obj.at === 'string' && obj.at.trim() ? obj.at.trim() : new Date().toISOString()
  if (!thread) {
    sendJson(res, 400, { error: '缺少 thread 参数' })
    return
  }
  try {
    if (action === 'closed' || action === 'merged') {
      ctx.domain.threadClosed({ opId, thread, outcome: action, at })
      ctx.drainOutbox()
      await ctx.supervisor.scheduleDispatch()
      ctx.notifyChange('thread.lifecycle', { thread, action, at })
      sendJson(res, 200, { ok: true, thread, action, at })
      return
    }
    if (action === 'reopened') {
      ctx.notifyChange('thread.lifecycle', { thread, action, at })
      sendJson(res, 200, { ok: true, thread, action, at })
      return
    }
    sendJson(res, 400, { error: `不支持的生命周期动作: ${action}` })
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
  }
}

export async function handlePolicyEndpoint(
  ctx: RouterRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!ctx.verifyRouterAuth(req, res)) return
  if (req.method === 'GET') {
    sendJson(res, 200, { policy: ctx.domain.getAutoRoutePolicy() })
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Policy 端点仅接受 GET/POST' })
    return
  }
  let body: unknown
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  const obj = asObj(body)
  let patch: {
    defaultMode?: AutoRouteDecisionMode
    surface?: PoolKey
    mode?: AutoRouteMode
    resetSurfaces?: boolean
  }
  try {
    patch = {
      ...(obj.defaultMode !== undefined ? { defaultMode: parseAutoRouteDecisionMode(obj.defaultMode) } : {}),
      ...(obj.surface !== undefined ? { surface: parsePoolKey(obj.surface, 'surface') } : {}),
      ...(obj.mode !== undefined ? { mode: parseAutoRouteMode(obj.mode) } : {}),
      ...(typeof obj.resetSurfaces === 'boolean' ? { resetSurfaces: obj.resetSurfaces } : {}),
    }
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  try {
    const { policy: next, backup } = ctx.applyAutoRoutePolicyPatch(patch)
    sendJson(res, 200, { policy: next, backup })
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
}

export function resolveBoundForegroundHolder(
  session: RouterSession,
  channel: ChannelContext | undefined,
): ChannelContext | undefined {
  const isSurfaceOnlyFilter = channel?.clientSessionId === session.id && !session.defaultWorkspace
  return isSurfaceOnlyFilter ? undefined : channel
}

export function resolveExplicitCallerIdentity(
  ctx: Pick<RouterRoutesContext, 'domain' | 'parseChannelArgs' | 'assertChannelConsistent'>,
  session: RouterSession,
  args: Record<string, unknown>,
  purpose: string,
): { readonly channel: ChannelContext; readonly workspace?: string } {
  const { requestedSurface, requestedClient } = ctx.parseChannelArgs(args)
  const workspace = session.workspaceBound && session.defaultWorkspace ? session.defaultWorkspace : undefined
  if (session.multiplexed) {
    if (session.boundSurface !== undefined && requestedSurface !== undefined && requestedSurface !== session.boundSurface) {
      throw new Error(`会话已绑定 ${session.boundSurface}，禁止伪造切换至 ${requestedSurface}`)
    }
    const surface = requestedSurface ?? session.boundSurface
    if (!surface) {
      throw new Error(`多路复用会话${purpose}时必须显式提供 surface 与 clientSessionId`)
    }
    if (!requestedClient) {
      throw new Error(`多路复用会话${purpose}时必须显式提供 clientSessionId，禁止使用合成会话 ID`)
    }
    if (ctx.domain.store.isKnownWorkerHostSessionId(requestedClient)) {
      throw new Error(`${purpose}禁止使用后台 Worker 会话身份`)
    }
    return {
      channel: { surface, clientSessionId: requestedClient },
      ...(workspace !== undefined ? { workspace } : {}),
    }
  }
  if (!session.explicitClientSession || !session.channel) {
    throw new Error(`${purpose}必须使用已明确绑定 surface 与 clientSessionId 的前台会话，拒绝未绑定或仅 surface 会话`)
  }
  ctx.assertChannelConsistent(session.channel, requestedSurface, requestedClient)
  if (ctx.domain.store.isKnownWorkerHostSessionId(session.channel.clientSessionId)) {
    throw new Error(`${purpose}禁止使用后台 Worker 会话身份`)
  }
  return {
    channel: session.channel,
    ...(workspace !== undefined ? { workspace } : {}),
  }
}

export function resolveAmbiguousCallerIdentity(
  ctx: Pick<RouterRoutesContext, 'domain' | 'parseChannelArgs' | 'assertChannelConsistent'>,
  session: RouterSession,
  args: Record<string, unknown>,
): { readonly channel: ChannelContext; readonly workspace?: string } {
  return resolveExplicitCallerIdentity(ctx, session, args, '处理多义事件')
}
