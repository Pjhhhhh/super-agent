/** @author Pjh */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { parsePoolKey, type PoolKey } from '../contracts.ts'
import type { OutboxRelay } from '../outbox-relay.ts'
import { outboxWorkspace } from '../store.ts'
import type { WindowSessionLedger } from '../window-session-ledger.ts'
import { asObj, readJsonBody, sendJson } from './protocol.ts'

export interface PushClaimContext {
  readonly outboxRelay: OutboxRelay
  readonly windowLedger: WindowSessionLedger
  readonly verifyRouterAuth: (req: IncomingMessage, res: ServerResponse) => boolean
  readonly isStopped: () => boolean
}

export async function handleRouterPushClaim(
  ctx: PushClaimContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Push claim 端点仅接受 POST' })
    return
  }
  if (!ctx.verifyRouterAuth(req, res)) return
  if (ctx.isStopped()) {
    sendJson(res, 503, { error: 'Coordinator 正在停机' })
    return
  }
  let obj: Record<string, unknown>
  try {
    obj = asObj(await readJsonBody(req))
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  const rawNonce = typeof obj.nonce === 'string' ? obj.nonce.trim().toLowerCase() : ''
  if (rawNonce && !/^[a-f0-9-]{8,64}$/.test(rawNonce)) {
    sendJson(res, 400, { error: '回执凭证格式无效' })
    return
  }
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
  const rawWorkspace = typeof obj.workspace === 'string' && obj.workspace.trim() ? obj.workspace.trim() : ''
  const normalizedWs = rawWorkspace ? outboxWorkspace(ctx.windowLedger.normalizeRouterWorkspace(rawWorkspace)) : ''
  const result = ctx.outboxRelay.consumePushClaim({
    nonce: rawNonce,
    surface,
    clientSessionId,
    normalizedWorkspace: normalizedWs,
  })
  if (result.status === 'not_found') {
    sendJson(res, 404, { error: result.error })
    return
  }
  if (result.status === 'forbidden') {
    sendJson(res, 403, { error: result.error })
    return
  }
  sendJson(res, 200, result.claim)
}
