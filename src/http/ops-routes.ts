/** @author Pjh */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { parsePoolKey } from '../contracts.ts'
import { getDeliveryAudit } from '../delivery-audit.ts'
import type { Domain } from '../domain.ts'
import { featureDisabledMessage, type FeatureFlags } from '../features.ts'
import { IndependentWatchdog } from '../independent-watchdog.ts'
import type { SuperAgentPaths } from '../paths.ts'
import type { SourcePollerReport } from '../source-poller.ts'
import type { WatchdogReport } from '../watchdog.ts'
import { sendJson } from './protocol.ts'

export interface OpsRoutesContext {
  readonly domain: Domain
  readonly paths: SuperAgentPaths
  readonly features: FeatureFlags
  readonly isStopped: () => boolean
  readonly getBoundPort: () => number
  readonly verifyRouterAuth: (req: IncomingMessage, res: ServerResponse) => boolean
  readonly runSourcePollOnce: () => Promise<SourcePollerReport>
  readonly runWatchdogTick: () => Promise<WatchdogReport>
}

export async function handleSourcesPoll(
  ctx: OpsRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!ctx.features.sourcePolling) return sendJson(res, 403, { error: featureDisabledMessage('sourcePolling') })
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Sources poll 端点仅接受 POST' })
    return
  }
  if (!ctx.verifyRouterAuth(req, res)) return
  if (ctx.isStopped()) {
    sendJson(res, 503, { error: 'Coordinator 正在停机' })
    return
  }
  try {
    const report = await ctx.runSourcePollOnce()
    sendJson(res, 200, report)
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
}

export async function handleWatchdogOnce(
  ctx: OpsRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Watchdog 端点仅接受 POST' })
    return
  }
  if (!ctx.verifyRouterAuth(req, res)) return
  if (ctx.isStopped()) {
    sendJson(res, 503, { error: 'Coordinator 正在停机' })
    return
  }
  try {
    const report = await ctx.runWatchdogTick()
    sendJson(res, 200, { mode: 'daemon', port: ctx.getBoundPort(), ...report })
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
}

export async function handleWatchdogExplain(
  ctx: OpsRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!ctx.verifyRouterAuth(req, res)) return
  if (!ctx.features.independentWatchdog) return sendJson(res, 403, { error: featureDisabledMessage('independentWatchdog') })
  const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
  const ticketId = reqUrl.searchParams.get('ticket')?.trim() ?? ''
  if (!ticketId) {
    sendJson(res, 400, { error: '缺少 ticket 参数' })
    return
  }
  const workspace = reqUrl.searchParams.get('workspace')?.trim()
  if (workspace) {
    const rawSurface = reqUrl.searchParams.get('surface')?.trim()
    const rawSession = reqUrl.searchParams.get('clientSessionId')?.trim()
    const channel = rawSurface && rawSession
      ? { surface: parsePoolKey(rawSurface, 'surface'), clientSessionId: rawSession }
      : undefined
    if (!ctx.domain.canReadReference(ticketId.toUpperCase(), workspace, channel)) {
      sendJson(res, 403, { error: '目标不属于当前工作区' })
      return
    }
  }
  const explanation = await new IndependentWatchdog(ctx.paths).explainTicket(ticketId)
  sendJson(res, 200, explanation)
}

export function handleRouterDeliveryAudit(
  ctx: OpsRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  if (!ctx.verifyRouterAuth(req, res)) return
  const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
  const outboxId = reqUrl.searchParams.get('outboxId')?.trim() ?? ''
  if (!outboxId) {
    sendJson(res, 400, { error: '缺少 outboxId 参数' })
    return
  }
  const workspace = reqUrl.searchParams.get('workspace')?.trim()
  if (workspace) {
    const rawSurface = reqUrl.searchParams.get('surface')?.trim()
    const rawSession = reqUrl.searchParams.get('clientSessionId')?.trim()
    const channel = rawSurface && rawSession
      ? { surface: parsePoolKey(rawSurface, 'surface'), clientSessionId: rawSession }
      : undefined
    if (!ctx.domain.canReadReference(`delivery:${outboxId}`, workspace, channel)) {
      sendJson(res, 403, { error: '目标不属于当前工作区' })
      return
    }
  }
  const audit = getDeliveryAudit(ctx.domain.store, outboxId)
  if (!audit) {
    sendJson(res, 404, { error: '未找到投递审计记录' })
    return
  }
  sendJson(res, 200, audit)
}
