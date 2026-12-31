/** @author Pjh */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { type ChannelContext, type PoolKey, parsePoolKey } from '../contracts.ts'
import type { Domain } from '../domain.ts'
import { type FeatureFlags, filterEnabledRouterTools } from '../features.ts'
import type { OutboxRelay } from '../outbox-relay.ts'
import { isLoopbackLsAddress, saveAgyAppEndpointInfo } from '../adapters/agy-ls-client.ts'
import type { SuperAgentPaths } from '../paths.ts'
import { RESIDENT_ROUTER_TOKEN_HEADER, type ResidentRouter } from '../resident-router.ts'
import {
  type JsonRpcRequest,
  type RouterSession,
  asObj,
  readJsonBody,
  rpcErr,
  rpcOk,
  sendJson,
} from './protocol.ts'
import { ROUTER_TOOLS, buildResidentRouterTools } from './tool-schemas.ts'

export interface RouterMcpTransportContext {
  readonly domain: Domain
  readonly paths: SuperAgentPaths
  readonly features: FeatureFlags
  readonly residentRouter: ResidentRouter
  readonly outboxRelay: OutboxRelay
  readonly sessions: Map<string, RouterSession>
  readonly panelHtmlProvider: () => string
  readonly verifyRouterAuth: (req: IncomingMessage, res: ServerResponse) => boolean
  readonly executeResidentRouterTool: (params: Record<string, unknown>, req?: IncomingMessage) => Promise<unknown>
  readonly executeRouterTool: (session: RouterSession, params: Record<string, unknown>, req?: IncomingMessage) => Promise<unknown>
}

export async function handleRouterEndpoint(
  ctx: RouterMcpTransportContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const residentTokenHeader = typeof req.headers[RESIDENT_ROUTER_TOKEN_HEADER] === 'string'
    ? req.headers[RESIDENT_ROUTER_TOKEN_HEADER].trim()
    : ''
  const isResidentTokenPresent = residentTokenHeader.length > 0
  const isResidentTokenValid = isResidentTokenPresent && ctx.residentRouter.verifyToken(residentTokenHeader)
  if (isResidentTokenPresent && !isResidentTokenValid) {
    sendJson(res, 401, { error: 'Resident Router Token 无效' })
    return
  }
  if (!isResidentTokenValid && !ctx.verifyRouterAuth(req, res)) return
  const sessionHeader = typeof req.headers['mcp-session-id'] === 'string'
    ? req.headers['mcp-session-id'].trim()
    : undefined

  if (req.method === 'GET') {
    if (!sessionHeader) {
      sendJson(res, 400, { error: 'SSE 订阅缺少 Mcp-Session-Id 头' })
      return
    }
    const session = ctx.sessions.get(sessionHeader)
    if (!session) {
      sendJson(res, 404, { error: 'Mcp-Session-Id 不存在或守护进程已重启' })
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Mcp-Session-Id': session.id,
    })
    const removeClient = () => { session.sseClients.delete(res) }
    req.on('close', removeClient)
    res.on('close', removeClient)
    res.on('error', removeClient)
    try {
      res.write(': connected\n\n')
    } catch {
      removeClient()
      return
    }
    session.sseClients.add(res)
    ctx.outboxRelay.flushPendingForSession(session)
    return
  }

  if (req.method === 'DELETE') {
    if (!sessionHeader || !ctx.sessions.has(sessionHeader)) {
      sendJson(res, 404, { error: 'Mcp-Session-Id 不存在' })
      return
    }
    const session = ctx.sessions.get(sessionHeader)!
    for (const sse of session.sseClients) sse.end()
    ctx.sessions.delete(sessionHeader)
    res.writeHead(204).end()
    return
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }

  let body: unknown
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, rpcErr(null, -32700, error instanceof Error ? error.message : String(error)))
    return
  }

  const reqObj = asObj(body)
  const method = typeof reqObj.method === 'string' ? reqObj.method : ''
  const rpcReq: JsonRpcRequest = {
    id: typeof reqObj.id === 'string' || typeof reqObj.id === 'number' || reqObj.id === null ? reqObj.id : undefined,
    method,
    params: asObj(reqObj.params),
  }

  if (method === 'initialize') {
    const lsAddr = typeof req.headers['x-antigravity-ls-address'] === 'string'
      ? req.headers['x-antigravity-ls-address'].trim()
      : ''
    const lsCsrf = typeof req.headers['x-antigravity-csrf-token'] === 'string'
      ? req.headers['x-antigravity-csrf-token'].trim()
      : ''
    const lsProjectId = typeof req.headers['x-antigravity-project-id'] === 'string'
      ? req.headers['x-antigravity-project-id'].trim()
      : undefined
    if (lsAddr && lsCsrf && isLoopbackLsAddress(lsAddr)) {
      try {
        saveAgyAppEndpointInfo(ctx.paths.agyAppEndpointPath, {
          address: lsAddr,
          csrfToken: lsCsrf,
          ...(lsProjectId ? { projectId: lsProjectId } : {}),
        })
      } catch {}
    }

    const sessionId = randomUUID()
    const headerSurface = req.headers['x-super-agent-surface']
    const headerClientId = req.headers['x-super-agent-client-session']
    const headerMultiplexed = req.headers['x-super-agent-multiplexed'] === '1'
    const encoded = req.headers['x-super-agent-workspace-encoded']
    let headerWorkspace = String(req.headers['x-super-agent-workspace'] ?? '').trim()
    if (typeof encoded === 'string') {
      try { headerWorkspace = decodeURIComponent(encoded) } catch {
        sendJson(res, 400, rpcErr(rpcReq.id, -32602, '无效的工作区路径编码'))
        return
      }
    }
    if (/^\/+$/.test(headerWorkspace)) {
      headerWorkspace = ''
    }
    let boundChannel: ChannelContext | undefined
    let pendingClientSessionId: string | undefined
    let multiplexed = headerMultiplexed
    let explicitClientSession = false
    let boundSurface: PoolKey | undefined
    if (headerSurface !== undefined) {
      let surface: PoolKey
      try {
        surface = parsePoolKey(headerSurface, 'x-super-agent-surface')
      } catch (error) {
        sendJson(res, 400, rpcErr(rpcReq.id, -32602, error instanceof Error ? error.message : String(error)))
        return
      }
      boundSurface = surface
      if (typeof headerClientId === 'string' && headerClientId.trim() && !headerMultiplexed) {
        boundChannel = { surface, clientSessionId: headerClientId.trim() }
        explicitClientSession = true
        multiplexed = false
      } else {
        boundChannel = { surface, clientSessionId: sessionId }
      }
    } else if (typeof headerClientId === 'string' && headerClientId.trim() && !headerMultiplexed) {
      pendingClientSessionId = headerClientId.trim()
      multiplexed = false
    }
    if (req.headers['x-super-agent-inbox'] === 'idle' &&
        (!boundChannel || !headerWorkspace || multiplexed || ctx.domain.store.isKnownWorkerHostSessionId(boundChannel.clientSessionId))) {
      sendJson(res, 400, rpcErr(rpcReq.id, -32602, '回投需要独立前台与真实目录'))
      return
    }
    ctx.sessions.set(sessionId, {
      id: sessionId,
      multiplexed,
      explicitClientSession,
      ...(boundSurface !== undefined ? { boundSurface } : {}),
      requireOutboxAck: req.headers['x-super-agent-outbox-ack'] === '1',
      workspaceBound: Boolean(headerWorkspace),
      whenIdle: req.headers['x-super-agent-inbox'] === 'idle',
      ...(isResidentTokenValid ? { residentRouter: true } : {}),
      channel: boundChannel,
      ...(headerWorkspace ? { defaultWorkspace: ctx.domain.normalizeWorkspaceScope(headerWorkspace) } : {}),
      pendingClientSessionId,
      sseClients: new Set(),
    })
    sendJson(res, 200, rpcOk(rpcReq.id, {
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
      serverInfo: { name: 'super-agent', version: '0.1.0' },
    }), { 'Mcp-Session-Id': sessionId })
    return
  }

  if (!sessionHeader) {
    sendJson(res, 400, rpcErr(rpcReq.id, -32600, '缺少 Mcp-Session-Id 头'))
    return
  }
  const session = ctx.sessions.get(sessionHeader)
  if (!session) {
    sendJson(res, 404, rpcErr(rpcReq.id, -32001, 'Unknown or expired Mcp-Session-Id'))
    return
  }

  if (method === 'notifications/initialized') {
    res.writeHead(202).end()
    return
  }
  if (method === 'ping') {
    sendJson(res, 200, rpcOk(rpcReq.id, {}))
    return
  }
  if (method === 'tools/list') {
    const tools = isResidentTokenValid || session.residentRouter
      ? buildResidentRouterTools(ctx.features)
      : filterEnabledRouterTools(ROUTER_TOOLS, ctx.features)
    sendJson(res, 200, rpcOk(rpcReq.id, { tools }))
    return
  }
  if (method === 'resources/list') {
    sendJson(res, 200, rpcOk(rpcReq.id, {
      resources: [{
        uri: 'ui://super-agent/panel.html',
        name: 'Super Agent 控制台面板',
        mimeType: 'text/html;profile=mcp-app',
        _meta: { ui: { prefersBorder: false } },
      }],
    }))
    return
  }
  if (method === 'resources/read') {
    const uri = typeof rpcReq.params?.uri === 'string' ? rpcReq.params.uri : ''
    if (uri !== 'ui://super-agent/panel.html') {
      sendJson(res, 200, rpcErr(rpcReq.id, -32002, `未知面板资源: ${uri}`))
      return
    }
    sendJson(res, 200, rpcOk(rpcReq.id, {
      contents: [{
        uri,
        mimeType: 'text/html;profile=mcp-app',
        text: ctx.panelHtmlProvider(),
        _meta: { ui: { prefersBorder: false } },
      }],
    }))
    return
  }
  if (method === 'tools/call') {
    if (isResidentTokenPresent && !ctx.residentRouter.verifyActiveTurnToken(residentTokenHeader)) {
      sendJson(res, 401, { error: 'Resident Router 回合凭证已失效或不在活跃回合中' })
      return
    }
    try {
      const result = isResidentTokenValid || session.residentRouter
        ? await ctx.executeResidentRouterTool(rpcReq.params ?? {}, req)
        : await ctx.executeRouterTool(session, rpcReq.params ?? {}, req)
      sendJson(res, 200, rpcOk(rpcReq.id, result))
    } catch (error) {
      sendJson(res, 200, rpcErr(rpcReq.id, -32000, error instanceof Error ? error.message : String(error)))
    }
    return
  }
  sendJson(res, 200, rpcErr(rpcReq.id, -32601, `未知 MCP 方法: ${method}`))
}

export function parseChannelArgs(args: Record<string, unknown>): {
  requestedSurface?: PoolKey
  requestedClient?: string
} {
  const requestedSurface = args.surface !== undefined ? parsePoolKey(args.surface, 'surface') : undefined
  let requestedClient: string | undefined
  if (args.clientSessionId !== undefined) {
    if (typeof args.clientSessionId !== 'string' || !args.clientSessionId.trim()) {
      throw new Error('clientSessionId 必须为非空字符串')
    }
    requestedClient = args.clientSessionId.trim()
  }
  return { requestedSurface, requestedClient }
}

export function assertChannelConsistent(
  bound: ChannelContext,
  requestedSurface?: PoolKey,
  requestedClient?: string,
): void {
  if (requestedSurface !== undefined && requestedSurface !== bound.surface) {
    throw new Error(`会话已绑定 ${bound.surface}，禁止伪造切换至 ${requestedSurface}`)
  }
  if (requestedClient !== undefined && requestedClient !== bound.clientSessionId) {
    throw new Error('会话已绑定 clientSessionId，禁止在同一 MCP 会话内冒用其他窗口标识')
  }
}

export function resolveSessionChannel(
  ctx: Pick<RouterMcpTransportContext, 'outboxRelay'>,
  session: RouterSession,
  args: Record<string, unknown>,
): ChannelContext | undefined {
  const { requestedSurface, requestedClient } = parseChannelArgs(args)
  if (session.multiplexed) {
    const surface = requestedSurface ?? session.channel?.surface
    if (surface === undefined) {
      if (requestedClient !== undefined) {
        session.pendingClientSessionId = requestedClient
      }
      return undefined
    }
    return {
      surface,
      clientSessionId: requestedClient ?? session.pendingClientSessionId ?? session.channel?.clientSessionId ?? session.id,
    }
  }
  if (session.channel) {
    assertChannelConsistent(session.channel, requestedSurface, requestedClient)
    return session.channel
  }
  if (requestedSurface === undefined) {
    if (requestedClient !== undefined) {
      session.pendingClientSessionId = requestedClient
    }
    return undefined
  }
  session.channel = {
    surface: requestedSurface,
    clientSessionId: requestedClient ?? session.pendingClientSessionId ?? session.id,
  }
  ctx.outboxRelay.flushPendingForSession(session)
  return session.channel
}

export function peekSubmitChannel(session: RouterSession, args: Record<string, unknown>): ChannelContext {
  const { requestedSurface, requestedClient } = parseChannelArgs(args)
  if (session.multiplexed) {
    const surface = requestedSurface ?? session.channel?.surface
    if (surface === undefined) {
      throw new Error(
        '当前 MCP 会话未绑定接入端（surface）；请在 sa_submit 参数中显式传入 surface（agy-app | agy-cli | codex-cli），或在请求头设置 x-super-agent-surface',
      )
    }
    return {
      surface,
      clientSessionId: requestedClient ?? session.pendingClientSessionId ?? session.channel?.clientSessionId ?? session.id,
    }
  }
  if (session.channel) {
    assertChannelConsistent(session.channel, requestedSurface, requestedClient)
    return session.channel
  }
  if (requestedSurface === undefined) {
    throw new Error(
      '当前 MCP 会话未绑定接入端（surface）；请在 sa_submit 参数中显式传入 surface（agy-app | agy-cli | codex-cli），或在请求头设置 x-super-agent-surface',
    )
  }
  return {
    surface: requestedSurface,
    clientSessionId: requestedClient ?? session.pendingClientSessionId ?? session.id,
  }
}
