/** @author Pjh */
import { randomUUID } from 'node:crypto'
import type { ChannelContext, ControlAction } from '../contracts.ts'
import { isFeatureEnabled } from '../features.ts'
import { IndependentWatchdog } from '../independent-watchdog.ts'
import { resolveFastControlTarget, stripMachineAttentionPrefix } from '../receipt-format.ts'
import {
  hasQuestionOrQuoteFraming,
  isQuestionLikeOrAmbiguousForAttention,
  parseExplicitOptionMatch,
  stripTerminalCommandPunctuation,
} from './helpers.ts'
import type {
  FastPathMatch,
  ResidentRouterContextSnapshot,
  ResidentRouterOptions,
  TurnEnvelope,
} from './types.ts'

export type RouterFastPathContext = Pick<
  ResidentRouterOptions,
  'domain' | 'paths' | 'onTakeover' | 'onControlTicket' | 'onResolveAttention' | 'onAfterFastPath'
>

export function checkHolderAndRevision(
  domain: RouterFastPathContext['domain'],
  ticketId: string,
  channel: ChannelContext,
  expectedRevision: unknown,
): void {
  const row = domain.store.getTicketIndex(ticketId)
  if (!row) throw new Error(`工单 ${ticketId} 不存在`)
  const revision = domain.store.foregroundRevision(row.id)
  if (channel.surface !== row.surface || channel.clientSessionId !== row.clientSessionId) {
    throw new Error('当前前台不持有该工单，请显式接管')
  }
  if ((revision > 0 || expectedRevision !== undefined) && expectedRevision !== revision) {
    throw new Error('前台版本已变化，请核对当前持有者')
  }
}

const STATUS_QUERY_NEGATIVE_RE = /(?:[,，;；、\n]|["'“”‘’「」『』《》`]|\/|\\|\.[a-z0-9]{1,6}\b|T-\d+|ATT-|顺便|同时|并且|然后|如果|要是|另外|还有|加上|修改|删除|暂停|恢复|取消|停止|重试|提交|写|改|日志|报错|原因|为什么|卡住|详情|报告|状态机|转换|解释|说明|怎么实现)/i
const STATUS_QUERY_POSITIVE_RE = /^(?:(?:当前|现在|目前|帮我|请问|看下|看看|查一下|查看|查询)?(?:这?(?:[一二两三四五六七八九十\d]+|[几])?(?:个|项|条)?(?:后台)?(?:任务|工单)?)?(?:进度怎么样|进展怎么样|进度如何|进展如何|进度|进展|状态怎么样|状态如何|任务状态|工单状态|后台任务|有哪些(?:后台)?任务|有什么(?:后台)?任务|在跑什么|在执行什么|都在做什么)(?:了|吗|呢|呀|吧)?)$/

const STATUS_LABEL_ZH: Readonly<Record<string, string>> = {
  queued: '排队中',
  launching: '正在启动',
  running: '执行中',
  waiting: '等待确认',
  pause_requested: '暂停中',
  paused: '已暂停',
  needs_reconcile: '待人工核对',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

function sanitizeNoTicketId(raw: string): string {
  return raw.replace(/\bT-\d+\b/gi, '').replace(/\s+/g, ' ').trim()
}

export function isPureStatusQuery(trimmed: string): boolean {
  if (!trimmed || trimmed.length > 30) return false
  if (STATUS_QUERY_NEGATIVE_RE.test(trimmed)) return false
  const cleaned = trimmed.replace(/[？?。!！\s]+$/g, '').trim()
  if (!cleaned) return false
  return STATUS_QUERY_POSITIVE_RE.test(cleaned)
}

export function formatFastStatusReply(snapshot: ResidentRouterContextSnapshot): string {
  const lines: string[] = []
  if (snapshot.activeTickets.length > 0) {
    lines.push(`当前活跃任务（${snapshot.activeTickets.length} 项）：`)
    for (const ticket of snapshot.activeTickets) {
      const label = STATUS_LABEL_ZH[ticket.status] ?? ticket.status
      const title = sanitizeNoTicketId(ticket.title) || '未命名任务'
      const reason = ticket.waitReason ? `（${sanitizeNoTicketId(ticket.waitReason).slice(0, 60)}）` : ''
      lines.push(`- ${title}：${label}${reason}`)
    }
  }
  const blocking = snapshot.pendingAttentions.filter(a => a.deferred !== true)
  if (blocking.length > 0) {
    lines.push(`待你答复或审批（${blocking.length} 项）：`)
    for (const att of blocking) {
      const title = sanitizeNoTicketId(att.title) || '未命名任务'
      const prompt = sanitizeNoTicketId(stripMachineAttentionPrefix(att.prompt)).slice(0, 80)
      lines.push(`- ${title}：${prompt || '等待确认'}`)
    }
  }
  if (snapshot.recentTerminalTickets.length > 0) {
    lines.push(`近期已结束（${snapshot.recentTerminalTickets.length} 项）：`)
    for (const ticket of snapshot.recentTerminalTickets) {
      const label = STATUS_LABEL_ZH[ticket.status] ?? ticket.status
      const title = sanitizeNoTicketId(ticket.title) || '未命名任务'
      lines.push(`- ${title}：${label}`)
    }
  }
  if (lines.length === 0) {
    return '当前窗口没有进行中、待决或近期已结束的后台任务。'
  }
  return lines.join('\n')
}

export async function tryRouterFastPath(
  ctx: RouterFastPathContext,
  envelope: Extract<TurnEnvelope, { kind: 'window' }>,
  text: string,
  snapshot: ResidentRouterContextSnapshot,
): Promise<FastPathMatch | null> {
  const trimmed = text.trim()
  if (process.env.SA_DISABLE_FAST_PATH === '1') {
    return null
  }
  const channel: ChannelContext = { surface: envelope.surface, clientSessionId: envelope.clientSessionId }
  const domain = ctx.domain

  const explainMatch = isFeatureEnabled(domain.getSettings(), 'independentWatchdog') ? /^(为什么卡住|查看原因)\s*(T-\d+)$/i.exec(trimmed) : null
  if (explainMatch) {
    const id = explainMatch[2]!.toUpperCase()
    if (!domain.canReadReference(id, envelope.workspace, channel)) {
      return { kind: 'explain', ticketId: id, reply: `目标 ${id} 不属于当前工作区或窗口。` }
    }
    const info = await new IndependentWatchdog(ctx.paths).explainTicket(id)
    const reply = info.found
      ? `${id} 状态 ${info.status}，信号 ${info.signal}，原因：${info.reason}，建议：${info.recommendation}（证据 ${(info.evidenceRefs ?? []).join(', ')}）。`
      : `未能读取 ${id} 的诊断结果。`
    return { kind: 'explain', ticketId: id, reply }
  }

  const takeoverMatch = isFeatureEnabled(domain.getSettings(), 'crossSurfaceTakeover') ? /^\/sa\s+takeover\s+(T-\d+)\s+(\d+)$/i.exec(trimmed) : null
  if (takeoverMatch) {
    const id = takeoverMatch[1]!.toUpperCase()
    const expectedRevision = Number(takeoverMatch[2]!)
    const row = domain.store.getTicketIndex(id)
    if (!row || !domain.canReadReference(id, envelope.workspace, channel)) {
      return { kind: 'command', ticketId: id, reply: `无法接管 ${id}：工单不存在或不属于当前工作区。` }
    }
    try {
      const res = ctx.onTakeover
        ? await ctx.onTakeover({
            opId: randomUUID(),
            ticketId: id,
            surface: envelope.surface,
            clientSessionId: envelope.clientSessionId,
            workspace: envelope.workspace,
            expectedRevision,
          })
        : { outcome: 'taken_over', foregroundRevision: (await domain.takeOverExecution({
            opId: randomUUID(),
            scope: 'ticket',
            ticketIds: [id],
            targetSurface: envelope.surface,
            targetSessionId: envelope.clientSessionId,
            workspace: envelope.workspace,
            expectedRevision,
          }, {})).items[0]?.foregroundRevision }
      if (res.outcome === 'taken_over') {
        await ctx.onAfterFastPath?.({ kind: 'command', ticketId: id })
        return {
          kind: 'command',
          ticketId: id,
          reply: `${id} 已接管，前台版本 ${res.foregroundRevision ?? expectedRevision + 1}。`,
        }
      }
      return {
        kind: 'command',
        ticketId: id,
        reply: `${id} 接管未完成：${res.reason ?? '请核对当前持有者与版本'}。`,
      }
    } catch (error) {
      return {
        kind: 'command',
        ticketId: id,
        reply: `${id} 接管失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  const controlMatch = !hasQuestionOrQuoteFraming(trimmed)
    ? /^(暂停|取消|停止|恢复)\s*(T-\d+)(?:\s+v(\d+))?$/i.exec(stripTerminalCommandPunctuation(trimmed))
    : null
  if (controlMatch) {
    const verb = controlMatch[1]!
    const id = controlMatch[2]!.toUpperCase()
    const explicitRev = controlMatch[3] !== undefined ? Number(controlMatch[3]) : undefined
    const action: ControlAction = verb === '暂停' ? 'pause' : (verb === '恢复' ? 'resume' : 'cancel')
    if (!domain.canReadReference(id, envelope.workspace, channel)) {
      return { kind: 'control', ticketId: id, reply: `无法操作 ${id}：目标不属于当前工作区。` }
    }
    try {
      const row = domain.store.getTicketIndex(id)
      const currentRev = row ? domain.store.foregroundRevision(row.id) : 0
      const expectedRev = explicitRev !== undefined ? explicitRev : (currentRev > 0 ? undefined : 0)
      checkHolderAndRevision(domain, id, channel, expectedRev)
      const opId = randomUUID()
      let latestStatus: string
      if (ctx.onControlTicket) {
        const controlled = await ctx.onControlTicket({
          opId,
          id,
          action,
          surface: envelope.surface,
          clientSessionId: envelope.clientSessionId,
          workspace: envelope.workspace,
          ...(expectedRev !== undefined ? { expectedRevision: expectedRev } : {}),
        })
        latestStatus = domain.get(id)?.status ?? controlled.status
      } else {
        const result = domain.control({ opId, id, action })
        await ctx.onAfterFastPath?.({ kind: 'control', ticketId: id })
        latestStatus = domain.get(id)?.status ?? result.status
      }
      const ticketLabel = domain.get(id)?.title ? `「${domain.get(id)!.title}」` : id
      return {
        kind: 'control',
        ticketId: id,
        reply: `${ticketLabel} 已提交控制，当前状态 ${latestStatus}。`,
      }
    } catch (error) {
      return {
        kind: 'control',
        ticketId: id,
        reply: `${id} 控制失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  const followMatch = /^\/(?:sa-follow|t)\s+(T-\d+)\s+([\s\S]+)$/i.exec(trimmed)
  if (followMatch) {
    const id = followMatch[1]!.toUpperCase()
    const versioned = /^v(\d+)\s+([\s\S]+)$/.exec(followMatch[2]!)
    const followText = (versioned?.[2] ?? followMatch[2]!).trim()
    if (!followText) return null
    if (!domain.canReadReference(id, envelope.workspace, channel)) {
      return { kind: 'thread_direct', ticketId: id, reply: `无法追加 ${id}：目标不属于当前工作区。` }
    }
    try {
      checkHolderAndRevision(domain, id, channel, versioned ? Number(versioned[1]) : undefined)
      const ingested = domain.ingestEvent({
        opId: randomUUID(),
        source: 'local',
        thread: `local:${id}`,
        workspace: domain.store.getTicketIndex(id)?.workspaceDir ?? envelope.workspace,
        text: followText,
        human: true,
      })
      if (ingested.route === 'fast_path_direct') {
        await ctx.onAfterFastPath?.({ kind: 'thread_direct', ticketId: id })
        return {
          kind: 'thread_direct',
          ticketId: id,
          reply: `已通过 Fast Path 直通将补充指令送达${domain.get(id)?.title ? `「${domain.get(id)?.title}」` : id}。`,
        }
      }
      return null
    } catch (error) {
      return {
        kind: 'thread_direct',
        ticketId: id,
        reply: `${id} 追加失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  const explicitAttMatch = /^(?:答复|回复)\s+(ATT-[A-Za-z0-9-]+)\s+([\s\S]+)$/i.exec(trimmed)
  if (explicitAttMatch) {
    const attId = explicitAttMatch[1]!
    const replyText = explicitAttMatch[2]!.trim()
    const att = domain.store.getAttention(attId)
    if (!att || att.status !== 'pending') {
      return { kind: 'attention_reply', attentionId: attId, reply: `待决事项 ${attId} 不存在或已处理。` }
    }
    if (!domain.canReadReference(att.ticketId, envelope.workspace, channel)) {
      return { kind: 'attention_reply', attentionId: attId, reply: `无权答复 ${attId}：目标不属于当前窗口或工作区。` }
    }
    const parsed = parseExplicitOptionMatch(replyText, att.kind, att.options)
    try {
      const resolveReq = {
        opId: randomUUID(),
        attentionId: att.id,
        ...(parsed?.allow !== undefined ? { allow: parsed.allow } : {}),
        reply: parsed?.reply ?? replyText,
        callerChannel: channel,
        callerWorkspace: envelope.workspace,
      }
      const resolved = ctx.onResolveAttention
        ? await ctx.onResolveAttention(resolveReq)
        : domain.resolveAttention(resolveReq)
      if (!ctx.onResolveAttention) {
        await ctx.onAfterFastPath?.({ kind: 'attention_reply', ticketId: resolved.id })
      }
      return {
        kind: 'attention_reply',
        ticketId: resolved.id,
        attentionId: att.id,
        reply: `已答复并推进${domain.get(resolved.id)?.title ? `「${domain.get(resolved.id)?.title}」` : resolved.id}。`,
      }
    } catch (error) {
      return {
        kind: 'attention_reply',
        attentionId: att.id,
        reply: `答复 ${att.id} 失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  const fastControl = !hasQuestionOrQuoteFraming(trimmed)
    ? resolveFastControlTarget(trimmed, [...snapshot.activeTickets, ...snapshot.recentTerminalTickets.filter(t => t.status === 'failed')])
    : null
  if (fastControl) {
    const { action, target } = fastControl
    if (domain.canReadReference(target.id, envelope.workspace, channel)) {
      try {
        const expectedRev = target.foregroundRevision
        checkHolderAndRevision(domain, target.id, channel, expectedRev)
        const opId = randomUUID()
        let latestStatus: string
        if (ctx.onControlTicket) {
          const controlled = await ctx.onControlTicket({
            opId,
            id: target.id,
            action,
            surface: envelope.surface,
            clientSessionId: envelope.clientSessionId,
            workspace: envelope.workspace,
            ...(expectedRev !== undefined ? { expectedRevision: expectedRev } : {}),
          })
          latestStatus = domain.get(target.id)?.status ?? controlled.status
        } else {
          const result = domain.control({ opId, id: target.id, action })
          await ctx.onAfterFastPath?.({ kind: 'control', ticketId: target.id })
          latestStatus = domain.get(target.id)?.status ?? result.status
        }
        const targetLabel = target.title ? `「${target.title}」` : target.id
        return {
          kind: 'control',
          ticketId: target.id,
          reply: `${targetLabel} 已提交控制，当前状态 ${latestStatus}。`,
        }
      } catch (error) {
        const targetLabel = target.title ? `「${target.title}」` : target.id
        return {
          kind: 'control',
          ticketId: target.id,
          reply: `${targetLabel} 控制失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }
  }

  const blockingAttentions = snapshot.pendingAttentions.filter(a => a.deferred !== true)
  if (blockingAttentions.length === 1 && !isQuestionLikeOrAmbiguousForAttention(trimmed)) {
    const only = blockingAttentions[0]!
    const matched = parseExplicitOptionMatch(trimmed, only.kind, only.options)
    if (matched) {
      try {
        const resolveReq = {
          opId: randomUUID(),
          attentionId: only.id,
          ...(matched.allow !== undefined ? { allow: matched.allow } : {}),
          reply: matched.reply,
          callerChannel: channel,
          callerWorkspace: envelope.workspace,
          expectedRevision: only.foregroundRevision,
        }
        const resolved = ctx.onResolveAttention
          ? await ctx.onResolveAttention(resolveReq)
          : domain.resolveAttention(resolveReq)
        if (!ctx.onResolveAttention) {
          await ctx.onAfterFastPath?.({ kind: 'attention_reply', ticketId: resolved.id })
        }
        return {
          kind: 'attention_reply',
          ticketId: resolved.id,
          attentionId: only.id,
          reply: `已直接答复「${only.title}」的待决事项并继续推进。`,
        }
      } catch (error) {
        return {
          kind: 'attention_reply',
          attentionId: only.id,
          reply: `答复待决事项失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }
  }

  if (isPureStatusQuery(trimmed)) {
    return {
      kind: 'status',
      reply: formatFastStatusReply(snapshot),
    }
  }

  return null
}
