/** @author Pjh */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import {
  isNoWorkspace,
  parseAccessMode,
  parseAgentRole,
  parseExecutionPoolKey,
  parseGitDeliveryMode,
  type ControlAction,
} from '../contracts.ts'
import { parseTakeoverScope, parseTakeoverTicketIds } from '../control-plane-ops.ts'
import { featureDisabledMessage, getRouterToolFeature } from '../features.ts'
import { inspectNestedIndependentGitRepo, resolveExplicitNestedGitRepoFromTexts } from '../nested-workspace.ts'
import {
  asObj,
  assertNoRemovedReviewModeFields,
  compactTicketForRouter,
  parseOptionalEffort,
  parseOptionalModel,
  parseOptionalNonNegativeInt,
  parseTaskInputs,
  slimDispatchForResidentRouter,
  slimTicketForResidentRouter,
  type RouterSession,
} from './protocol.ts'
import { tryExecuteRouterQueryTool, type RouterToolsContext } from './router-tools-query.ts'

export async function executeRouterTool(
  ctx: RouterToolsContext,
  session: RouterSession,
  params: Record<string, unknown>,
  req?: IncomingMessage,
) {
    const name = typeof params.name === 'string' ? params.name : ''
    const disabledToolFeature = getRouterToolFeature(name)
    if (disabledToolFeature && !ctx.features[disabledToolFeature]) throw new Error(featureDisabledMessage(disabledToolFeature))
    const args = asObj(params.arguments)

    if ((name === 'sa_status' || name === 'sa_open_panel') && args.workspace !== undefined &&
        args.workspace !== null && (typeof args.workspace !== 'string' || !args.workspace.trim())) {
      throw new Error('工作目录 不能为空')
    }
    if (['sa_control', 'sa_follow', 'sa_subscribe', 'sa_resolve_attention', 'sa_spawn_subtask'].includes(name)) {
      const resolveAtt = name === 'sa_resolve_attention'
        ? ctx.domain.store.getAttention(String(args.attentionId ?? ''))
        : undefined
      if (resolveAtt?.assignmentId.startsWith('ambiguous-event:')) {
        ctx.resolveAmbiguousCallerIdentity(session, args)
      } else if (name === 'sa_control' && args.confirmNoActiveExecution === true) {
        const caller = ctx.resolveExplicitCallerIdentity(session, args, '人工核销')
        const rawId = String(args.id ?? '').trim()
        const id = rawId && /^T-\d+$/i.test(rawId) ? rawId.toUpperCase() : rawId
        if (!id) throw new Error('sa_control 需要提供有效的工单编号')
        if (session.workspaceBound && session.defaultWorkspace && !ctx.domain.canReadReference(id, session.defaultWorkspace, caller.channel)) {
          throw new Error('目标不属于当前工作区')
        }
        ctx.checkForeground(id, caller.channel, args.foregroundRevision)
      } else {
        const channel = ctx.resolveSessionChannel(session, args)
        const holder = ctx.resolveBoundForegroundHolder(session, channel)
        const rawId = name === 'sa_resolve_attention'
          ? resolveAtt?.ticketId
          : String((name === 'sa_subscribe' ? args.ticketId : name === 'sa_spawn_subtask' ? args.parentTicketId : args.id) ?? '').trim()
        const id = rawId && /^T-\d+$/i.test(rawId) ? rawId.toUpperCase() : rawId
        if (session.workspaceBound && session.defaultWorkspace && (!id || !ctx.domain.canReadReference(id, session.defaultWorkspace, channel))) {
          throw new Error('目标不属于当前工作区')
        }
        if (id) ctx.checkForeground(id, holder, args.foregroundRevision)
        else if (channel && name === 'sa_subscribe') throw new Error('前台退订必须指定工单')
      }
    }


  const queryOutcome = await tryExecuteRouterQueryTool(ctx, session, name, args, req)
  if (queryOutcome.handled) return queryOutcome.result

    if (name === 'sa_submit') {
      if (args.workspace !== undefined && args.workspace !== null && typeof args.workspace !== 'string') {
        throw new Error('workspace 必须为字符串')
      }
      if (args.repoCommonDir !== undefined && args.repoCommonDir !== null && typeof args.repoCommonDir !== 'string') {
        throw new Error('repoCommonDir 必须为字符串')
      }
      const candidateChannel = ctx.peekSubmitChannel(session, args)
      const explicitRaw = typeof args.workspace === 'string' ? args.workspace.trim() : undefined
      let resolvedWorkspace: string | null | undefined = explicitRaw === undefined || explicitRaw === '.' || explicitRaw === './'
        ? undefined
        : explicitRaw
      if (explicitRaw === undefined || explicitRaw === '.' || explicitRaw === './') {
        const routerRow = ctx.domain.store.getRouterSession(candidateChannel.surface, candidateChannel.clientSessionId)
        if (routerRow?.workspaceDir && !isNoWorkspace(routerRow.workspaceDir)) {
          resolvedWorkspace = routerRow.workspaceDir
        } else if (session.defaultWorkspace && !isNoWorkspace(session.defaultWorkspace)) {
          resolvedWorkspace = session.defaultWorkspace
        }
      }
      const tasks = parseTaskInputs(args.tasks)
      let originWorkspace: string | undefined
      if (session.workspaceBound && session.defaultWorkspace) {
        if (resolvedWorkspace && !isNoWorkspace(session.defaultWorkspace) && !isNoWorkspace(resolvedWorkspace) && !isAbsolute(resolvedWorkspace)) {
          resolvedWorkspace = resolvePath(session.defaultWorkspace, resolvedWorkspace)
        }
        const normalizedTarget = ctx.domain.normalizeWorkspaceScope(resolvedWorkspace ?? 'sa:no-workspace')
        if (normalizedTarget !== session.defaultWorkspace) {
          const nested = inspectNestedIndependentGitRepo(session.defaultWorkspace, normalizedTarget)
          if (!nested.allowed) {
            throw new Error('目标工作区与当前会话绑定目录不一致')
          }
          resolvedWorkspace = nested.canonicalTarget
          originWorkspace = session.defaultWorkspace
        } else {
          const submitTexts = tasks.length > 0
            ? tasks.map(t => t.instructions)
            : [typeof args.message === 'string' ? args.message : '']
          const inferred = resolveExplicitNestedGitRepoFromTexts(session.defaultWorkspace, submitTexts)
          if (inferred.allowed && inferred.canonicalTarget) {
            resolvedWorkspace = inferred.canonicalTarget
            originWorkspace = session.defaultWorkspace
          }
        }
      }
      const threads = Array.isArray(args.threads)
        ? args.threads.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        : undefined
      const eventRefArg = typeof args.eventRef === 'string' && args.eventRef.trim() ? args.eventRef.trim() : undefined
      const submitted = ctx.domain.submit({
        opId: typeof args.opId === 'string' && args.opId ? args.opId : randomUUID(),
        workspace: resolvedWorkspace,
        ...(originWorkspace ? { originWorkspace } : {}),
        ...(args.repoCommonDir !== undefined && args.repoCommonDir !== null
          ? { repoCommonDir: args.repoCommonDir as string }
          : {}),
        ...(eventRefArg ? { eventRef: eventRefArg } : {}),
        ...(threads && threads.length ? { threads } : {}),
        message: String(args.message ?? ''),
        tasks,
        channel: candidateChannel,
      })
      if (!session.multiplexed) {
        session.channel ??= candidateChannel
        session.defaultWorkspace ??= submitted[0]!.workspace
        ctx.outboxRelay.flushPendingForSession(session)
      }
      const dispatch = await ctx.supervisor.scheduleDispatch()
      const tickets = submitted.map(t => ctx.domain.get(t.id) ?? t)
      ctx.notifyChange('ticket.submitted', { tickets, dispatch })
      const compactTickets = tickets.map(compactTicketForRouter)
      const effectiveWorkspace = compactTickets[0]?.workspace ?? resolvedWorkspace ?? 'sa:no-workspace'
      const goalSummary = compactTickets.map(t => `「${t.title}」`).join('、')
      const notice = compactTickets.length > 1
        ? `已在后台安排 ${compactTickets.length} 项工作：${goalSummary}，你可以继续交流。`
        : `已在后台安排工作：${goalSummary}，你可以继续交流。`
      const textPayload = session.residentRouter
        ? { workspace: effectiveWorkspace, notice, tickets: compactTickets.map(slimTicketForResidentRouter), dispatch: slimDispatchForResidentRouter(dispatch) }
        : { workspace: effectiveWorkspace, notice, tickets: compactTickets, dispatch }
      return {
        content: [{ type: 'text', text: JSON.stringify(textPayload) }],
        structuredContent: { workspace: effectiveWorkspace, notice, tickets: compactTickets, dispatch },
      }
    }


    if (name === 'sa_follow') {
      const channel = ctx.resolveSessionChannel(session, args)
      const mode = args.mode !== undefined ? parseAccessMode(args.mode) : undefined
      const opId = typeof args.opId === 'string' && args.opId ? args.opId : randomUUID()
      const id = String(args.id ?? '')
      const text = String(args.text ?? '')
      if (args.reauthorize === true) {
        if (mode === undefined) throw new Error('reauthorize 需要明确指定目标 mode')
        const escalated = ctx.domain.escalateFollow({ opId, id, text, mode, channel })
        const dispatch = await ctx.supervisor.scheduleDispatch()
        const ticket = ctx.domain.get(escalated.ticket.id) ?? escalated.ticket
        ctx.notifyChange('ticket.submitted', { tickets: [ticket], escalatedFromTicketId: escalated.escalatedFromTicketId, dispatch })
        const compactTicket = compactTicketForRouter(ticket)
        const textPayload = session.residentRouter
          ? { ticket: slimTicketForResidentRouter(compactTicket), escalatedFromTicketId: escalated.escalatedFromTicketId, dispatch: slimDispatchForResidentRouter(dispatch) }
          : { ticket: compactTicket, escalatedFromTicketId: escalated.escalatedFromTicketId, dispatch }
        return {
          content: [{ type: 'text', text: JSON.stringify(textPayload) }],
          structuredContent: { ticket: compactTicket, escalatedFromTicketId: escalated.escalatedFromTicketId, dispatch },
        }
      }
      const followed = ctx.domain.follow({
        opId,
        id,
        text,
        ...(mode !== undefined ? { mode } : {}),
        ...(typeof args.interrupt === 'boolean' ? { interrupt: args.interrupt } : {}),
      })
      const dispatch = await ctx.supervisor.scheduleDispatch()
      const ticket = ctx.domain.get(followed.id) ?? followed
      ctx.notifyChange('ticket.followed', { ticket, dispatch })
      const compactTicket = compactTicketForRouter(ticket)
      const textPayload = session.residentRouter
        ? { ticket: slimTicketForResidentRouter(compactTicket), dispatch: slimDispatchForResidentRouter(dispatch) }
        : { ticket: compactTicket, dispatch }
      return {
        content: [{ type: 'text', text: JSON.stringify(textPayload) }],
        structuredContent: { ticket: compactTicket, dispatch },
      }
    }


    if (name === 'sa_subscribe') {
      ctx.resolveSessionChannel(session, args)
      const action = String(args.action ?? 'subscribe').trim()
      const opId = typeof args.opId === 'string' && args.opId ? args.opId : randomUUID()
      const thread = String(args.thread ?? '')
      if (action === 'unsubscribe') {
        const result = ctx.domain.unsubscribeThread({
          opId,
          thread,
          ...(typeof args.ticketId === 'string' && args.ticketId.trim() ? { ticketId: args.ticketId.trim() } : {}),
          ...(typeof args.reason === 'string' && args.reason.trim() ? { reason: args.reason.trim() } : {}),
        })
        ctx.notifyChange('ticket.followed', result)
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
        }
      }
      if (action !== 'subscribe') {
        throw new Error(`无效的 sa_subscribe action: ${action}`)
      }
      const ticketId = String(args.ticketId ?? '').trim()
      if (!ticketId) throw new Error('subscribe 操作必须传入 ticketId')
      const result = ctx.domain.subscribeThread({
        opId,
        ticketId,
        thread,
        contextOnly: args.contextOnly === true,
        trackLifecycle: args.trackLifecycle !== false,
      })
      ctx.notifyChange('ticket.followed', result)
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      }
    }


    if (name === 'sa_takeover') {
      const ch = ctx.resolveSessionChannel(session, args)
      if (!ch) throw new Error('接管需要指定 surface 与 clientSessionId')
      const opId = typeof args.opId === 'string' && args.opId.trim() ? args.opId.trim() : randomUUID()
      const scope = parseTakeoverScope(args.scope)
      const ticketIds = parseTakeoverTicketIds(args.ticketIds, args.id)
      if (args.allowAllWorkspaces !== undefined && typeof args.allowAllWorkspaces !== 'boolean') {
        throw new Error('allowAllWorkspaces 必须为布尔值')
      }
      if (args.workspace !== undefined && args.workspace !== null && (typeof args.workspace !== 'string' || !args.workspace.trim())) {
        throw new Error('工作目录 不能为空')
      }
      const explicitWorkspace = typeof args.workspace === 'string' && args.workspace.trim()
        ? args.workspace.trim()
        : undefined
      let workspace: string | undefined
      if (session.workspaceBound && session.defaultWorkspace) {
        if (args.allowAllWorkspaces === true) {
          throw new Error('当前工作区绑定会话禁止跨全工作区接管')
        }
        if (explicitWorkspace && ctx.domain.normalizeWorkspaceScope(explicitWorkspace) !== session.defaultWorkspace) {
          throw new Error('目标工作区与当前会话绑定目录不一致')
        }
        workspace = session.defaultWorkspace
      } else {
        workspace = explicitWorkspace ?? (args.allowAllWorkspaces === true || scope === 'ticket' ? undefined : session.defaultWorkspace)
      }
      const expectedRevision = parseOptionalNonNegativeInt(args.foregroundRevision)
      const newModel = parseOptionalModel(args.newModel)
      const newReasoningEffort = parseOptionalEffort(args.newReasoningEffort)
      const batch = await ctx.controlPlane.takeover({
        opId,
        targetSurface: ch.surface,
        targetSessionId: ch.clientSessionId,
        ...(workspace ? { workspace } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(ticketIds !== undefined ? { ticketIds } : {}),
        ...(args.sourcePool !== undefined ? { sourcePool: parseExecutionPoolKey(args.sourcePool, 'sourcePool') } : {}),
        ...(args.allowAllWorkspaces === true ? { allowAllWorkspaces: true } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(newModel !== undefined ? { newModel } : {}),
        ...(newReasoningEffort !== undefined ? { newReasoningEffort } : {}),
        ...(typeof args.lockNewModel === 'boolean' ? { lockNewModel: args.lockNewModel } : {}),
      })
      return {
        content: [{ type: 'text', text: JSON.stringify(batch) }],
        structuredContent: batch,
      }
    }


    if (name === 'sa_spawn_subtask') {
      const childModel = parseOptionalModel(args.model, 'model')
      const childEffort = parseOptionalEffort(args.reasoningEffort)
      assertNoRemovedReviewModeFields(args)
      if (args.isolateWorktree !== undefined && typeof args.isolateWorktree !== 'boolean') {
        throw new Error('isolateWorktree 必须为布尔值')
      }
      const child = ctx.domain.spawnChildTicket({
        opId: typeof args.opId === 'string' && args.opId.trim() ? args.opId.trim() : randomUUID(),
        parentTicketId: String(args.parentTicketId ?? '').trim().toUpperCase(),
        title: String(args.title ?? ''),
        instructions: String(args.instructions ?? ''),
        ...(args.mode !== undefined ? { mode: parseAccessMode(args.mode) } : {}),
        ...(args.role !== undefined ? { role: parseAgentRole(args.role) } : {}),
        ...(typeof args.workspace === 'string' && args.workspace.trim() ? { workspace: args.workspace.trim() } : {}),
        ...(args.gitDeliveryMode !== undefined ? { gitDeliveryMode: parseGitDeliveryMode(args.gitDeliveryMode) } : {}),
        ...(args.isolateWorktree !== undefined ? { isolateWorktree: args.isolateWorktree } : {}),
        ...(typeof args.priority === 'number' ? { priority: args.priority } : {}),
        ...(typeof args.budgetTokens === 'number' ? { budgetTokens: args.budgetTokens } : {}),
        ...(args.complexity === 'simple' || args.complexity === 'standard' || args.complexity === 'complex'
          ? { complexity: args.complexity } : {}),
        ...(childModel !== undefined ? { model: childModel } : {}),
        ...(childEffort !== undefined ? { reasoningEffort: childEffort } : {}),
        ...(typeof args.modelLocked === 'boolean' ? { modelLocked: args.modelLocked } : {}),
        ...(args.targetPool !== undefined ? { targetPool: parseExecutionPoolKey(args.targetPool, 'targetPool') } : {}),
      })
      void ctx.supervisor.scheduleDispatch()
      ctx.notifyChange('ticket.submitted', { tickets: [child] })
      const payload = compactTicketForRouter(child)
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload,
      }
    }


    if (name === 'sa_control') {
      if (args.assignmentId !== undefined || args.ackDirtyLease !== undefined || args.generation !== undefined) {
        throw new Error('人工核销参数（assignmentId / ackDirtyLease / generation）仅允许通过独立管理员通道使用')
      }
      if (args.confirmNoActiveExecution !== undefined && typeof args.confirmNoActiveExecution !== 'boolean') {
        throw new Error('confirmNoActiveExecution 必须为布尔值')
      }
      if (args.reason !== undefined && typeof args.reason !== 'string') {
        throw new Error('reason 必须为字符串')
      }
      const confirmNoActiveExecution = args.confirmNoActiveExecution === true
      const rawReason = typeof args.reason === 'string' ? args.reason : undefined
      const reason = rawReason !== undefined ? rawReason.trim() : undefined
      if (rawReason !== undefined && !reason) {
        throw new Error('reason 不能为空字符串')
      }
      if (reason !== undefined && !confirmNoActiveExecution) {
        throw new Error('reason 仅可配合 confirmNoActiveExecution: true 使用')
      }
      const actorChannel = confirmNoActiveExecution
        ? ctx.resolveExplicitCallerIdentity(session, args, '人工核销').channel
        : ctx.resolveSessionChannel(session, args)
      const actionRaw = String(args.action ?? '')
      if (actionRaw !== 'pause' && actionRaw !== 'cancel' && actionRaw !== 'resume') {
        throw new Error(`无效的控制动作: ${actionRaw}`)
      }
      const action: ControlAction = actionRaw
      if (confirmNoActiveExecution && action === 'pause') {
        throw new Error('pause 不支持 confirmNoActiveExecution，人工核销仅适用于 cancel（以及无句柄 needs_reconcile 的 resume）')
      }
      const opId = typeof args.opId === 'string' && args.opId ? args.opId : randomUUID()
      const rawTicketId = String(args.id ?? '').trim()
      const ticketId = /^T-\d+$/i.test(rawTicketId) ? rawTicketId.toUpperCase() : rawTicketId
      const existing = ctx.domain.get(ticketId)
      const expectedReconcileScope = existing && (action === 'cancel' || action === 'resume')
        ? `reconcile:${existing.id}:${action === 'resume' ? 'retry' : 'cancel'}`
        : null
      const priorReconcileOp = expectedReconcileScope
        ? ctx.domain.store.getDoc<{ scope: string }>('op', opId)
        : undefined
      const isReconcileReplay = Boolean(priorReconcileOp && expectedReconcileScope && priorReconcileOp.scope === expectedReconcileScope)
      if (confirmNoActiveExecution) {
        if (!existing) throw new Error('工单不存在')
        if (existing.status !== 'needs_reconcile' && !isReconcileReplay) {
          throw new Error(`工单 ${existing.id} 当前状态为 ${existing.status}，仅 needs_reconcile 状态允许使用 confirmNoActiveExecution`)
        }
      }
      const expectedRevision = parseOptionalNonNegativeInt(args.foregroundRevision)
      const boundHolder = !confirmNoActiveExecution && action === 'cancel'
        ? ctx.resolveBoundForegroundHolder(session, actorChannel)
        : actorChannel
      const { ticket, dispatch } = await ctx.controlPlane.controlOrReconcile({
        opId,
        id: ticketId,
        action,
        confirmNoActiveExecution,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(boundHolder ? { expectedChannel: boundHolder } : {}),
        ...(session.workspaceBound && session.defaultWorkspace ? { expectedWorkspace: session.defaultWorkspace } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(actorChannel ? { actor: actorChannel } : {}),
      })
      const compactTicket = compactTicketForRouter(ticket)
      const textPayload = session.residentRouter
        ? { ticket: slimTicketForResidentRouter(compactTicket), dispatch: slimDispatchForResidentRouter(dispatch) }
        : { ticket: compactTicket, dispatch }
      return {
        content: [{ type: 'text', text: JSON.stringify(textPayload) }],
        structuredContent: { ticket: compactTicket, dispatch },
      }
    }


    if (name === 'sa_resolve_attention') {
      const attentionId = String(args.attentionId ?? '')
      const resolveAtt = ctx.domain.store.getAttention(attentionId)
      const isAmbiguous = resolveAtt?.assignmentId.startsWith('ambiguous-event:') ?? false
      const ambigCaller = isAmbiguous ? ctx.resolveAmbiguousCallerIdentity(session, args) : undefined
      const ch = isAmbiguous ? ambigCaller!.channel : ctx.resolveSessionChannel(session, args)
      const holder = isAmbiguous ? ambigCaller!.channel : ctx.resolveBoundForegroundHolder(session, ch)
      if (args.defer !== undefined && typeof args.defer !== 'boolean') {
        throw new Error('defer 必须为布尔值')
      }
      const expectedRevision = parseOptionalNonNegativeInt(args.foregroundRevision)
      const targetTicketId = typeof args.targetTicketId === 'string' && args.targetTicketId.trim()
        ? args.targetTicketId.trim().toUpperCase()
        : undefined
      const { ticket, dispatch } = await ctx.controlPlane.resolveAttention({
        opId: typeof args.opId === 'string' && args.opId ? args.opId : randomUUID(),
        attentionId,
        ...(typeof args.allow === 'boolean' ? { allow: args.allow } : {}),
        ...(typeof args.defer === 'boolean' ? { defer: args.defer } : {}),
        ...(args.scope === 'once' ? { scope: 'once' as const } : {}),
        ...(typeof args.reply === 'string' ? { reply: args.reply } : {}),
        ...(targetTicketId !== undefined ? { targetTicketId } : {}),
        ...(holder ? { callerChannel: holder } : {}),
        ...(ambigCaller?.workspace !== undefined
          ? { callerWorkspace: ambigCaller.workspace }
          : (session.workspaceBound && session.defaultWorkspace ? { callerWorkspace: session.defaultWorkspace } : {})),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      })
      const compactTicket = compactTicketForRouter(ticket)
      const textPayload = session.residentRouter
        ? { ticket: slimTicketForResidentRouter(compactTicket), dispatch: slimDispatchForResidentRouter(dispatch) }
        : { ticket: compactTicket, dispatch }
      return {
        content: [{ type: 'text', text: JSON.stringify(textPayload) }],
        structuredContent: { ticket: compactTicket, dispatch },
      }
    }


    throw new Error(`未知 Router 工具: ${name}`)
}
