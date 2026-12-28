/** @author Pjh */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  parseExecutionPoolKey,
  parsePoolKey,
  type ChannelContext,
} from '../contracts.ts'
import {
  parseTakeoverScope,
  parseTakeoverTicketIds,
  type CoordinatorControlPlane,
} from '../control-plane-ops.ts'
import type { Domain } from '../domain.ts'
import {
  asObj,
  parseOptionalEffort,
  parseOptionalModel,
  parseOptionalNonNegativeInt,
  readJsonBody,
  sendJson,
} from './protocol.ts'

export interface ForegroundRoutesContext {
  readonly domain: Domain
  readonly controlPlane: CoordinatorControlPlane
  readonly verifyRouterAuth: (req: IncomingMessage, res: ServerResponse) => boolean
}

export async function handleForeground(
  ctx: ForegroundRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!ctx.verifyRouterAuth(req, res)) return
  if (req.method !== 'POST') return sendJson(res, 405, { error: '前台操作需要 POST' })
  try {
    const body = asObj(await readJsonBody(req))
    if (
      body.confirmNoActiveExecution === true
      || body.assignmentId !== undefined
      || body.ackDirtyLease !== undefined
      || body.generation !== undefined
    ) {
      throw new Error('人工核销请通过独立管理员 CLI 执行')
    }
    const surface = parsePoolKey(body.surface, 'surface')
    const clientSessionId = typeof body.clientSessionId === 'string' ? body.clientSessionId.trim() : ''
    if (!clientSessionId || ctx.domain.store.isKnownWorkerHostSessionId(clientSessionId)) {
      throw new Error('缺少有效前台会话或目录')
    }
    if (body.workspace !== undefined && body.workspace !== null && (typeof body.workspace !== 'string' || !body.workspace.trim())) {
      throw new Error('接管工作区不能为空')
    }
    if (body.callerWorkspace !== undefined && body.callerWorkspace !== null && (typeof body.callerWorkspace !== 'string' || !body.callerWorkspace.trim())) {
      throw new Error('调用方工作区不能为空')
    }
    const explicitWorkspace = typeof body.workspace === 'string' && body.workspace.trim()
      ? ctx.domain.normalizeWorkspaceScope(body.workspace)
      : undefined
    const callerWorkspace = typeof body.callerWorkspace === 'string' && body.callerWorkspace.trim()
      ? ctx.domain.normalizeWorkspaceScope(body.callerWorkspace)
      : undefined

    if (body.action === 'takeover') {
      const scope = parseTakeoverScope(body.scope)
      const ticketIds = parseTakeoverTicketIds(body.ticketIds, body.id)
      if (body.allowAllWorkspaces !== undefined && typeof body.allowAllWorkspaces !== 'boolean') {
        throw new Error('allowAllWorkspaces 必须为布尔值')
      }
      const singleTicket = ticketIds?.length === 1 ? ctx.domain.store.getTicketIndex(ticketIds[0]!) : undefined
      const newModel = parseOptionalModel(body.newModel)
      const newReasoningEffort = parseOptionalEffort(body.newReasoningEffort)
      const lockNewModel = typeof body.lockNewModel === 'boolean' ? body.lockNewModel : undefined
      const expectedRevision = parseOptionalNonNegativeInt(body.foregroundRevision)
      const isCrossTakeover = body.crossSystem === true
        || scope !== undefined
        || body.sourcePool !== undefined
        || newModel !== undefined
        || newReasoningEffort !== undefined
        || lockNewModel !== undefined
        || body.allowAllWorkspaces === true
        || (ticketIds !== undefined && ticketIds.length !== 1)
        || (singleTicket !== undefined && surface !== singleTicket.surface)
      if (isCrossTakeover) {
        if (body.allowAllWorkspaces !== true && scope !== 'ticket' && !explicitWorkspace && !callerWorkspace) {
          throw new Error('缺少有效前台会话或目录')
        }
        const filterWorkspace = explicitWorkspace ?? (body.allowAllWorkspaces === true || scope === 'ticket' ? undefined : callerWorkspace)
        if (singleTicket && filterWorkspace && singleTicket.workspaceDir !== filterWorkspace) {
          throw new Error('前台与工单范围不匹配')
        }
        const opId = typeof body.opId === 'string' && body.opId.trim() ? body.opId.trim() : randomUUID()
        const batch = await ctx.controlPlane.takeover({
          opId,
          targetSurface: surface,
          targetSessionId: clientSessionId,
          ...(filterWorkspace ? { workspace: filterWorkspace } : {}),
          ...(scope !== undefined ? { scope } : {}),
          ...(ticketIds !== undefined ? { ticketIds } : {}),
          ...(body.sourcePool !== undefined ? { sourcePool: parseExecutionPoolKey(body.sourcePool, 'sourcePool') } : {}),
          ...(body.allowAllWorkspaces === true ? { allowAllWorkspaces: true } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(newModel !== undefined ? { newModel } : {}),
          ...(newReasoningEffort !== undefined ? { newReasoningEffort } : {}),
          ...(lockNewModel !== undefined ? { lockNewModel } : {}),
        })
        return sendJson(res, 200, batch)
      }
      const workspace = explicitWorkspace ?? callerWorkspace
      if (!workspace) throw new Error('缺少有效前台会话或目录')
      const id = ticketIds?.[0] ?? ''
      if (!/^T-\d+$/.test(id)) throw new Error('缺少有效工单编号')
      const ticket = ctx.domain.store.getTicketIndex(id)
      if (!ticket || ticket.workspaceDir !== workspace || surface !== ticket.surface) {
        throw new Error('前台与工单范围不匹配')
      }
      const expected = body.foregroundRevision
      if (typeof expected !== 'number' || !Number.isSafeInteger(expected)) throw new Error('请指定前台版本')
      return sendJson(res, 200, ctx.controlPlane.takeoverSingleTicket({
        id, surface, workspace, clientSessionId, expectedRevision: expected,
      }))
    }

    const workspace = explicitWorkspace ?? callerWorkspace
    if (!workspace) throw new Error('缺少有效前台会话或目录')
    const id = String(body.id ?? '').toUpperCase()
    if (!/^T-\d+$/.test(id)) throw new Error('缺少有效前台、工单或目录')
    const ticket = ctx.domain.store.getTicketIndex(id)
    if (!ticket || ticket.workspaceDir !== workspace || surface !== ticket.surface) {
      throw new Error('前台与工单范围不匹配')
    }
    checkForeground(ctx, id, { surface, clientSessionId }, body.foregroundRevision)
    if (body.action !== 'pause' && body.action !== 'cancel' && body.action !== 'resume') throw new Error('无效前台操作')
    const opId = typeof body.opId === 'string' && body.opId.trim() ? body.opId : randomUUID()
    const { ticket: controlled } = await ctx.controlPlane.controlOrReconcile({
      opId,
      id,
      action: body.action,
      expectedChannel: { surface, clientSessionId },
      expectedWorkspace: workspace,
      actor: { surface, clientSessionId },
      checkConfirmPrecondition: false,
    })
    sendJson(res, 200, { id, opId, status: controlled.status })
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
  }
}

export function checkForeground(
  ctx: Pick<ForegroundRoutesContext, 'domain'>,
  id: string,
  channel: ChannelContext | undefined,
  expected: unknown,
): void {
  const row = ctx.domain.store.getTicketIndex(id)
  if (!row) throw new Error('工单不存在')
  const revision = ctx.domain.store.foregroundRevision(row.id)
  if (channel && (channel.surface !== row.surface || channel.clientSessionId !== row.clientSessionId)) {
    throw new Error('当前前台不持有该工单，请显式接管')
  }
  if ((revision > 0 || expected !== undefined) && (!channel || expected !== revision)) throw new Error('前台版本已变化，请核对当前持有者')
}
