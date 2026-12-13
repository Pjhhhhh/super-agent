/** @author Pjh 统一 Outbox 中继深模块：收口 SSE 推流、同批合并防抖、Heartbeat 顺风车去重与 macOS 桌面提示。 */
import { execFile } from 'node:child_process'
import type { ServerResponse } from 'node:http'
import type { ChannelContext, OutboxRecord, PoolKey } from './contracts.ts'
import type { Store } from './store.ts'

export interface RelaySessionLike {
  readonly channel?: ChannelContext
  readonly sseClients: Set<ServerResponse>
}

export interface HeartbeatOutboxItem {
  readonly id: string
  readonly kind: OutboxRecord['kind']
  readonly ticketId: string | null
  readonly text: string
}

function truncateText(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}

/**
 * 格式化批次/单条 Outbox 回投文本。
 * 当同一渠道短时收敛多条非紧急回执时，合并为紧凑批次摘要以减少主会话打扰。
 */
export function formatCoalescedOutboxText(
  messages: readonly OutboxRecord[],
  idByCoreId?: ReadonlyMap<string, string>,
): string {
  if (!messages.length) return ''
  const resolveTicketId = (rawId?: string): string | null => {
    if (!rawId) return null
    return idByCoreId?.get(rawId) ?? rawId
  }
  if (messages.length === 1) {
    const m = messages[0]!
    const tid = resolveTicketId(m.ticketId)
    return tid ? `[${tid}] ${m.text}` : m.text
  }
  const lines = messages.map(m => {
    const tid = resolveTicketId(m.ticketId)
    return `- ${tid ? `[${tid}] ` : ''}${truncateText(m.text, 180)}`
  })
  return `[批次汇总 ${messages.length} 条回执]\n${lines.join('\n')}`
}

export class OutboxRelay {
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly debounceIds = new Map<string, Set<string>>()

  constructor(private readonly options: {
    readonly store: Store
    readonly coalesceMs: number
    readonly listSessions: () => Iterable<RelaySessionLike>
    readonly notificationsEnabled: boolean
  }) {}

  findOnlineSessions(source: string, thread: string): RelaySessionLike[] {
    const result: RelaySessionLike[] = []
    for (const session of this.options.listSessions()) {
      if (!session.sseClients.size || !session.channel) continue
      if (`local:${session.channel.surface}` === source && session.channel.clientSessionId === thread) {
        result.push(session)
      }
    }
    return result
  }

  private emitSseMessages(sessions: readonly RelaySessionLike[], messages: readonly OutboxRecord[]): void {
    if (!sessions.length || !messages.length) return
    const text = formatCoalescedOutboxText(messages)
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: {
        level: 'info',
        data: {
          text,
          items: messages.map(m => ({ id: m.id, kind: m.kind, ticketId: m.ticketId ?? null, text: m.text })),
        },
      },
    })
    const frame = `event: message\ndata: ${payload}\n\n`
    for (const session of sessions) {
      for (const client of [...session.sseClients]) {
        if (client.writableEnded || client.destroyed) {
          session.sseClients.delete(client)
          continue
        }
        try {
          client.write(frame)
        } catch {
          session.sseClients.delete(client)
          try { client.destroy() } catch {}
        }
      }
    }
  }

  flushPendingForSession(session: RelaySessionLike): void {
    if (!session.channel || !session.sseClients.size) return
    const source = `local:${session.channel.surface}`
    const thread = session.channel.clientSessionId
    this.clearChannelDebounce(source, thread)
    const sent = this.options.store.flushOutbox({ source, thread })
    this.emitSseMessages([session], sent)
  }

  private clearChannelDebounce(source: string, thread: string): void {
    const channelKey = `${source}\0${thread}`
    const timer = this.debounceTimers.get(channelKey)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(channelKey)
    }
    this.debounceIds.delete(channelKey)
  }

  /**
   * 供 `/router/heartbeat` 在 `status="active"` 时顺风车消费待回投 Outbox，
   * 并清理同渠道未触发的 SSE 防抖定时器，避免同一回执重复提醒。
   */
  consumeForHeartbeat(
    surface: PoolKey,
    clientSessionId: string,
    idByCoreId: ReadonlyMap<string, string>,
  ): HeartbeatOutboxItem[] {
    const source = `local:${surface}`
    this.clearChannelDebounce(source, clientSessionId)
    const flushed = this.options.store.flushOutbox({
      source,
      thread: clientSessionId,
    })
    if (!flushed.length) return []
    if (flushed.length <= 6) {
      return flushed.map(item => ({
        id: item.id,
        kind: item.kind,
        ticketId: item.ticketId ? (idByCoreId.get(item.ticketId) ?? item.ticketId) : null,
        text: truncateText(item.text, 260),
      }))
    }
    // 超过 6 条时按批次合并为紧凑摘要，保证首轮不溢出
    const recent = flushed.slice(-6)
    return [{
      id: recent[recent.length - 1]!.id,
      kind: 'reply',
      ticketId: null,
      text: truncateText(formatCoalescedOutboxText(flushed, idByCoreId), 420),
    }]
  }

  drainOutbox(): void {
    const pending = this.options.store.listOutbox('pending')
    for (const item of pending) {
      const source = item.channel.source
      const thread = item.channel.thread
      const sessions = this.findOnlineSessions(source, thread)
      if (!sessions.length) continue

      if (item.immediate) {
        const flushed = this.options.store.flushOutbox({ source, thread, ids: [item.id] })
        this.emitSseMessages(sessions, flushed)
        continue
      }

      const channelKey = `${source}\0${thread}`
      const bucket = this.debounceIds.get(channelKey) ?? new Set<string>()
      bucket.add(item.id)
      this.debounceIds.set(channelKey, bucket)
      if (!this.debounceTimers.has(channelKey)) {
        const timer = setTimeout(() => {
          this.debounceTimers.delete(channelKey)
          const bufferedIds = [...(this.debounceIds.get(channelKey) ?? [])]
          this.debounceIds.delete(channelKey)
          const liveSessions = this.findOnlineSessions(source, thread)
          if (!liveSessions.length || !bufferedIds.length) return
          const flushed = this.options.store.flushOutbox({ source, thread, ids: bufferedIds })
          this.emitSseMessages(liveSessions, flushed)
        }, this.options.coalesceMs)
        this.debounceTimers.set(channelKey, timer)
      }
    }
  }

  notifyDesktop(title: string, subtitle: string, message: string): void {
    if (!this.options.notificationsEnabled) return
    if (process.platform !== 'darwin') return
    if (process.env.SA_DISABLE_NOTIFICATIONS === '1') return
    try {
      execFile(
        'osascript',
        [
          '-e',
          'on run argv\ndisplay notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)\nend run',
          title,
          subtitle,
          message,
        ],
        { timeout: 2000 },
        () => {},
      )
    } catch {}
  }

  stop(): void {
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    this.debounceIds.clear()
  }
}
