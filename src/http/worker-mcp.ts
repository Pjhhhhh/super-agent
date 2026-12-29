/** @author Pjh */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AssignmentSupervisor } from '../assignment-supervisor.ts'
import {
  parseTokenUsage,
  POOL_KEYS,
  type TicketSummaryView,
} from '../contracts.ts'
import type { Domain, ReportInput } from '../domain.ts'
import type { ResidentRouter } from '../resident-router.ts'
import {
  asObj,
  compactTicketForRouter,
  readBearerToken,
  readJsonBody,
  rpcErr,
  rpcOk,
  sendJson,
} from './protocol.ts'
import { WORKER_TOOLS } from './tool-schemas.ts'

export interface WorkerMcpContext {
  readonly domain: Domain
  readonly supervisor: AssignmentSupervisor
  readonly residentRouter: ResidentRouter
  readonly drainOutbox: () => void
  readonly notifyChange: (type: string, data: unknown) => void
  readonly notifyAttentionDesktop: (
    record: { readonly id: string; readonly ticketId: string; readonly kind: string; readonly prompt: string },
    ticket?: TicketSummaryView,
  ) => void
}

export async function handleWorkerEndpoint(
  ctx: WorkerMcpContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Worker 回调端点仅接受 POST' })
    return
  }
  const tokenRecord = ctx.supervisor.resolveActiveWorkerToken(readBearerToken(req))
  if (!tokenRecord) {
    sendJson(res, 401, { error: 'Worker Token 无效、已过期或对应工单代次已终止' })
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
  const id = typeof reqObj.id === 'string' || typeof reqObj.id === 'number' || reqObj.id === null ? reqObj.id : undefined
  const params = asObj(reqObj.params)

  if (method === 'initialize') {
    sendJson(res, 200, rpcOk(id, {
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'super-agent-worker', version: '0.1.0' },
    }))
    return
  }
  if (method === 'notifications/initialized') {
    res.writeHead(202).end()
    return
  }
  if (method === 'tools/list') {
    sendJson(res, 200, rpcOk(id, { tools: WORKER_TOOLS }))
    return
  }
  if (method !== 'tools/call') {
    sendJson(res, 200, rpcErr(id, -32601, `Worker 端点禁止调用该方法: ${method}`))
    return
  }

  const toolName = typeof params.name === 'string' ? params.name : ''
  const args = asObj(params.arguments)

  if (
    (typeof args.ticketId === 'string' && args.ticketId !== tokenRecord.ticketId)
    || (typeof args.assignmentId === 'string' && args.assignmentId !== tokenRecord.assignmentId)
    || (typeof args.generation === 'number' && args.generation !== tokenRecord.generation)
  ) {
    sendJson(res, 200, rpcErr(id, -32003, 'Worker Token 仅允许回报自身绑定的 (ticketId, assignmentId, generation)'))
    return
  }

  try {
    if (toolName === 'sa_worker_progress') {
      const parsedUsage = parseTokenUsage(args.tokenUsage, 'worker-report')
      if (parsedUsage) {
        ctx.supervisor.recordWorkerUsage(tokenRecord.assignmentId, tokenRecord.generation, parsedUsage)
      }
      const view = ctx.domain.progress(tokenRecord.ticketId, {
        assignmentId: tokenRecord.assignmentId,
        generation: tokenRecord.generation,
        ...(typeof args.checkpoint === 'string' ? { checkpoint: args.checkpoint } : {}),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
      })
      ctx.notifyChange('worker.progress', view)
      const compactView = compactTicketForRouter(view)
      sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(compactView) }], structuredContent: compactView }))
      return
    }

    if (toolName === 'sa_worker_attention') {
      const kind = args.kind === 'approval' ? 'approval' : 'question'
      const options = Array.isArray(args.options)
        ? args.options.filter((opt): opt is string => typeof opt === 'string')
        : undefined
      const pending = ctx.domain.store.getPendingAttentionForTicket(tokenRecord.ticketId)
      if (pending && ctx.supervisor.hasPendingNativeRequest(pending.id)) throw new Error('原生审批尚未结束')
      const record = ctx.domain.raiseAttention({
        id: tokenRecord.ticketId,
        assignmentId: tokenRecord.assignmentId,
        generation: tokenRecord.generation,
        kind,
        prompt: String(args.prompt ?? ''),
        ...(options !== undefined ? { options } : {}),
        ...(typeof args.dirtyWorktree === 'boolean' ? { dirtyWorktree: args.dirtyWorktree } : {}),
      })
      ctx.drainOutbox()
      const attentionTicket = ctx.domain.get(record.ticketId)
      ctx.notifyChange('worker.attention', { ...record, ticket: attentionTicket })
      ctx.notifyAttentionDesktop(record, attentionTicket)
      sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(record) }], structuredContent: record }))
      return
    }

    if (toolName === 'sa_worker_report') {
      if (typeof args.accepted !== 'boolean') throw new Error('sa_worker_report 需要 accepted 布尔值，请补充后重试')
      const parsedUsage = parseTokenUsage(args.tokenUsage, 'worker-report')
      if (parsedUsage) {
        ctx.supervisor.recordWorkerUsage(tokenRecord.assignmentId, tokenRecord.generation, parsedUsage)
      }
      const ticket = ctx.domain.get(tokenRecord.ticketId)
      if ((ticket?.requirementsVersion !== 1 || args.requirementsVersion !== undefined)
          && !Number.isSafeInteger(args.requirementsVersion)) {
        throw new Error('请明确回报已处理的 requirementsVersion，不得推定最新版')
      }
      const reportInput: ReportInput = {
        assignmentId: tokenRecord.assignmentId,
        generation: tokenRecord.generation,
        requirementsVersion: typeof args.requirementsVersion === 'number' ? args.requirementsVersion : 1,
        ...(typeof args.threadId === 'string' ? { threadId: args.threadId } : {}),
        ...(typeof args.turnId === 'string' ? { turnId: args.turnId } : {}),
        summary: String(args.summary ?? ''),
        accepted: args.accepted === true,
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
      }
      const { view, asyncVerifying } = await ctx.supervisor.submitWorkerReport(tokenRecord, reportInput)
      if (asyncVerifying) {
        const payload = { id: tokenRecord.ticketId, status: 'verifying' }
        sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }))
        return
      }
      const compactView = compactTicketForRouter(view)
      const hasUndelivered = ctx.domain.pendingInputs(tokenRecord.ticketId).length > 0
      const isStaleReport = view.status === 'running' && (reportInput.requirementsVersion < view.requirementsVersion || hasUndelivered)
      const textPayload = isStaleReport
        ? {
            ...compactView,
            staleReport: true,
            nextAction: `已收到更新的要求版本（v${view.requirementsVersion}）待投递，当前回报已忽略；请立即结束当前轮输出且不要重试调用 sa_worker_report，系统将在本轮空闲后立即投递新要求。`,
          }
        : compactView
      sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(textPayload) }], structuredContent: compactView }))
      return
    }

    if (toolName === 'sa_worker_handback') {
      const resPayload = ctx.domain.handbackTrigger({
        ticketId: tokenRecord.ticketId,
        assignmentId: tokenRecord.assignmentId,
        generation: tokenRecord.generation,
        triggerRef: String(args.triggerRef ?? ''),
        reason: String(args.reason ?? ''),
      })
      if (resPayload.queuedForEval) {
        await ctx.supervisor.scheduleDispatch()
        const policy = ctx.domain.getAutoRoutePolicy()
        const autoRouteEnabled = policy.defaultMode === 'auto-route' || POOL_KEYS.some(s => policy.surfaces[s] === 'auto-route')
        if (resPayload.eventRef && resPayload.eventSource === 'event' && !resPayload.precheck && (ctx.residentRouter.hasCustomHandler() || autoRouteEnabled)) {
          void ctx.residentRouter.evaluateExternalEvent({
            sourceScope: `${resPayload.source}:${resPayload.threadKey}`,
            workspace: resPayload.workspace,
            eventRefs: [resPayload.eventRef],
            text: resPayload.text,
          }).catch(() => {})
        }
        ctx.drainOutbox()
      }
      ctx.notifyChange('worker.handback', { ticketId: tokenRecord.ticketId, ...resPayload })
      sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(resPayload) }], structuredContent: resPayload }))
      return
    }

    sendJson(res, 200, rpcErr(id, -32601, `Worker 回调面不暴露工具: ${toolName}`))
  } catch (error) {
    sendJson(res, 200, rpcErr(id, -32000, error instanceof Error ? error.message : String(error)))
  }
}
