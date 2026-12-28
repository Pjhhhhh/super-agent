/** @author Pjh */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AssignmentSupervisor } from '../assignment-supervisor.ts'
import { type BackupMetadata, listBackups } from '../backup.ts'
import { type ChannelContext, parsePoolKey } from '../contracts.ts'
import { type Domain, ReconcileError } from '../domain.ts'
import type { SuperAgentPaths } from '../paths.ts'
import {
  AdminBackupAbortError,
  asObj,
  compactTicketForRouter,
  parseOptionalNonNegativeInt,
  readJsonBody,
  sendJson,
} from './protocol.ts'

export interface AdminRoutesContext {
  readonly domain: Domain
  readonly paths: SuperAgentPaths
  readonly supervisor: AssignmentSupervisor
  readonly isStopped: () => boolean
  readonly verifyAdminAuth: (req: IncomingMessage, res: ServerResponse) => boolean
  readonly verifyRouterAuth: (req: IncomingMessage, res: ServerResponse) => boolean
  readonly createStateBackup: (reason: string) => BackupMetadata
  readonly notifyChange: (type: string, data: unknown) => void
}

export async function handleAdminReconcileCancel(
  ctx: AdminRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.headers.origin !== undefined) {
    sendJson(res, 403, { error: '管理员核销端点禁止携带 Origin 头的浏览器或面板跨源请求' })
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: '管理员核销端点仅接受 POST' })
    return
  }
  if (!ctx.verifyAdminAuth(req, res)) return
  if (ctx.isStopped()) {
    sendJson(res, 503, { error: 'Coordinator 正在停机' })
    return
  }
  let body: Record<string, unknown>
  try {
    body = asObj(await readJsonBody(req))
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  try {
    if (body.confirmNoActiveExecution !== true) {
      throw new Error('人工核销通道必须显式传入 confirmNoActiveExecution: true')
    }
    const rawId = typeof body.id === 'string' ? body.id.trim() : ''
    const ticketId = /^T-\d+$/i.test(rawId) ? rawId.toUpperCase() : rawId
    if (!ticketId) throw new Error('缺少有效的工单编号')
    const opId = typeof body.opId === 'string' && body.opId.trim() ? body.opId.trim() : randomUUID()
    if (body.assignmentId !== undefined && typeof body.assignmentId !== 'string') {
      throw new Error('assignmentId 必须为字符串')
    }
    const expectedAssignmentId = typeof body.assignmentId === 'string' ? body.assignmentId.trim() : undefined
    if (body.assignmentId !== undefined && !expectedAssignmentId) {
      throw new Error('assignmentId 不能为空字符串')
    }
    let expectedGeneration: number | undefined
    if (body.generation !== undefined) {
      if (typeof body.generation !== 'number' || !Number.isSafeInteger(body.generation) || body.generation < 1) {
        throw new Error('generation 必须为正整数')
      }
      expectedGeneration = body.generation
    }
    if (body.ackDirtyLease !== undefined && typeof body.ackDirtyLease !== 'boolean') {
      throw new Error('ackDirtyLease 必须为布尔值')
    }
    const ackDirtyLease = body.ackDirtyLease === true
    if (body.reason !== undefined && typeof body.reason !== 'string') {
      throw new Error('reason 必须为字符串')
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : undefined
    if (body.reason !== undefined && !reason) {
      throw new Error('reason 不能为空字符串')
    }
    let expectedChannel: ChannelContext | undefined
    const hasSurface = body.surface !== undefined
    const hasClient = body.clientSessionId !== undefined
    if (hasSurface !== hasClient) {
      throw new Error('surface 与 clientSessionId 必须同时提供或同时省略')
    }
    if (hasSurface && hasClient) {
      const surface = parsePoolKey(body.surface, 'surface')
      const clientSessionId = typeof body.clientSessionId === 'string' ? body.clientSessionId.trim() : ''
      if (!clientSessionId) throw new Error('clientSessionId 不能为空')
      if (ctx.domain.store.isKnownWorkerHostSessionId(clientSessionId)) {
        throw new Error('禁止使用后台 Worker 会话身份')
      }
      expectedChannel = { surface, clientSessionId }
    }
    const expectedRevision = parseOptionalNonNegativeInt(body.foregroundRevision)
    if (body.workspace !== undefined && (typeof body.workspace !== 'string' || !body.workspace.trim())) {
      throw new Error('工作目录 不能为空')
    }
    const expectedWorkspace = typeof body.workspace === 'string' ? body.workspace.trim() : undefined

    const existing = ctx.domain.get(ticketId)
    const expectedScope = existing ? `reconcile:${existing.id}:cancel` : null
    const priorOp = expectedScope ? ctx.domain.store.getDoc<{ scope: string }>('op', opId) : undefined
    const isReplay = Boolean(priorOp && expectedScope && priorOp.scope === expectedScope)
    if (!existing) throw new Error('工单不存在')
    if (existing.status !== 'needs_reconcile' && !isReplay) {
      throw new ReconcileError('precondition_failed', null, `工单 ${existing.id} 当前状态为 ${existing.status}，仅 needs_reconcile 状态允许使用 confirmNoActiveExecution`)
    }

    let backup: BackupMetadata | null = null
    const controlled = await ctx.domain.reconcile({
      opId,
      id: ticketId,
      action: 'cancel',
      adapters: ctx.supervisor.getAdapters(),
      confirmNoActiveExecution: true,
      adminAuthorized: true,
      ...(expectedAssignmentId !== undefined ? { expectedAssignmentId } : {}),
      ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
      ackDirtyLease,
      ...(expectedChannel ? { expectedChannel, actor: expectedChannel } : {}),
      ...(expectedWorkspace !== undefined ? { expectedWorkspace } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(reason !== undefined ? { reason } : {}),
      beforeCommit: () => {
        try {
          backup = ctx.createStateBackup('admin-reconcile-cancel')
        } catch (error) {
          throw new AdminBackupAbortError(
            `核销前自动备份失败，已中止核销: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      },
    })
    const dispatch = await ctx.supervisor.scheduleControls()
    const ticket = ctx.domain.get(controlled.id) ?? controlled
    ctx.notifyChange('ticket.controlled', { ticket, dispatch })
    const audit = ctx.domain.getReconcileAudit(ticket.id).at(-1) ?? null
    sendJson(res, 200, { ticket: compactTicketForRouter(ticket), dispatch, audit, ...(backup ? { backup } : {}) })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    const statusCode = error instanceof AdminBackupAbortError
      ? 500
      : (error instanceof ReconcileError ? 409 : 400)
    sendJson(res, statusCode, { error: msg })
  }
}

export async function handleBackupEndpoint(
  ctx: AdminRoutesContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.headers.origin !== undefined) {
    sendJson(res, 403, { error: '备份端点禁止携带 Origin 头的浏览器或面板跨源请求' })
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: '备份端点仅接受 POST' })
    return
  }
  if (!ctx.verifyRouterAuth(req, res)) return
  if (ctx.isStopped()) {
    sendJson(res, 503, { error: 'Coordinator 正在停机' })
    return
  }
  let body: Record<string, unknown>
  try {
    body = asObj(await readJsonBody(req))
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  if (body.list !== undefined && typeof body.list !== 'boolean') {
    sendJson(res, 400, { error: 'list 必须为布尔值' })
    return
  }
  if (body.reason !== undefined && (typeof body.reason !== 'string' || !body.reason.trim())) {
    sendJson(res, 400, { error: 'reason 必须为非空字符串' })
    return
  }
  if (body.list === true && body.reason !== undefined) {
    sendJson(res, 400, { error: 'list 与 reason 不能同时指定' })
    return
  }
  try {
    if (body.list === true) {
      sendJson(res, 200, { ok: true, backups: listBackups(ctx.paths.backupsDir) })
      return
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : 'manual'
    const backup = ctx.createStateBackup(reason)
    sendJson(res, 200, backup)
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
}
