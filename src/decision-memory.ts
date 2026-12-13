import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { key } from '../vendor/deepseek/core/index.ts'
import type { ChannelContext } from './contracts.ts'
import type { Domain } from './domain.ts'

export const decisionMemoryTool = {
  name: 'sa_memory',
  description: '仅在用户要求时记录、更正或撤回长期决定。写入需 topic、opId、sourceRef，记录和更正需 text，更正和撤回需 expectedRevision。recall 只查有效版本，history 按 topic 查修订。仅供上下文参考，不能作为执行授权。',
  inputSchema: {
    type: 'object', required: ['action'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['record', 'correct', 'revoke', 'recall', 'history'] },
      topic: { type: 'string', maxLength: 120 },
      opId: { type: 'string', maxLength: 160 },
      sourceRef: { type: 'string', description: '当前会话有权访问的 ticket、assignment 或 report 引用' },
      text: { type: 'string', maxLength: 1000 },
      expectedRevision: { type: 'integer', minimum: 1 },
      expiresAt: { type: 'string', description: 'UTC 时间，如 2027-12-01T00:00:00Z。更正时省略则继承原有效期' },
      query: { type: 'string', description: 'recall 按主题或正文匹配字面子串' },
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 20 },
    },
  },
} as const

interface MemoryScope {
  workspace?: string
  channel?: ChannelContext
  // Only a server-verified identity may allow a second session to recall the same decisions.
  principalId?: string
}

interface Revision {
  topic: string
  revision: number
  action: 'record' | 'correct' | 'revoke'
  text: string | null
  at: string
  expiresAt: string | null
  source: ReturnType<typeof resolveSource>
}

function field(value: unknown, name: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new Error(name + ' 需要非空文本，最长 ' + max + ' 个字符')
  }
  return value.trim()
}

function resolveSource(domain: Domain, workspace: string, channel: ChannelContext, ref: string) {
  const denied = '找不到当前会话可用的来源引用'
  if (!domain.canReadReference(ref, workspace, channel)) throw new Error(denied)
  const { store } = domain
  const report = ref.startsWith('report:')
    ? store.getDoc<{ assignmentId: string, requirementsVersion: number }>('report', ref.slice('report:'.length))
    : undefined
  const handle = store.getWorkerHandle(report?.assignmentId ?? (ref.startsWith('assignment:') ? ref.slice('assignment:'.length) : null))
  const ticketId = handle?.ticketId ?? (/^ticket:T-\d+$/.test(ref) ? ref.slice('ticket:'.length) : undefined)
  const row = ticketId && store.getTicketIndex(ticketId)
  if (!row || row.clientSessionId !== channel.clientSessionId) throw new Error(denied)
  const version = report?.requirementsVersion ?? handle?.requirementsVersion ?? row.requirementsVersion
  const trigger = store.getDoc<{version: number, triggerId: string}[]>('req', row.id)?.find(r => r.version === version)
  return {
    ref, ticketRef: 'ticket:' + row.id, threadRef: 'thread:' + row.threadKey,
    triggerRef: trigger ? 'trigger:' + trigger.triggerId : null,
    assignmentRef: handle ? 'assignment:' + handle.assignmentId : null,
    requirementsVersion: version,
  }
}

function expiry(value: unknown) {
  const raw = field(value, 'expiresAt', 24)
  const canonical = raw.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z')
  if (!Number.isFinite(Date.parse(canonical)) || new Date(canonical).toISOString() !== canonical) {
    throw new Error('expiresAt 必须是有效的 UTC 时间')
  }
  return canonical
}

function readRevisions(
  domain: Domain, head: string, history: string | null, now: string, topic: string | null, args: Record<string, unknown>,
  visible: (item: Revision) => boolean,
) {
  const offset = args.offset === undefined ? 0 : args.offset
  const limit = args.limit === undefined ? 5 : args.limit
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new Error('offset 须为非负整数，limit 须为 1 到 20')
  }
  const query = args.query === undefined ? '' : field(args.query, 'query', 120)
  if (history && query) throw new Error('history 需要按主题查询')
  const rows = history
    ? domain.db.prepare('SELECT value FROM sa_aggregate WHERE kind=? ORDER BY rowid DESC LIMIT ? OFFSET ?')
        .all(history, limit + 1, offset)
    : domain.db.prepare(`
        SELECT value FROM sa_aggregate WHERE kind=? AND (? IS NULL OR id=?)
          AND value ->> '$.action' <> 'revoke'
          AND (value ->> '$.expiresAt' IS NULL OR value ->> '$.expiresAt' > ?)
          AND (instr(lower(id), lower(?)) OR instr(lower(value ->> '$.text'), lower(?)))
        ORDER BY value ->> '$.at' DESC, id LIMIT ? OFFSET ?
      `).all(head, topic, topic, now, query, query, limit + 1, offset)

  const current = history && topic ? domain.store.getDoc<Revision>(head, topic) : undefined
  const items = rows.slice(0, limit).map(row => JSON.parse(String(row.value)) as Revision).filter(visible).map(entry => {
    const state = entry.action === 'revoke' ? 'revoked' :
      history && current?.revision !== entry.revision ? 'superseded' :
      entry.expiresAt && entry.expiresAt <= now ? 'expired' : 'active'
    return { ...entry, state }
  })
  return { items, nextOffset: rows.length > limit ? offset + limit : null }
}

export function callDecisionMemory(
  domain: Domain, scope: MemoryScope, args: Record<string, unknown>, nowMs = Date.now(),
) {
  const { channel, principalId } = scope
  if (!channel?.clientSessionId.trim() || !scope.workspace || !isAbsolute(scope.workspace) ||
      !statSync(scope.workspace, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('长期决定需要绑定会话和实际工作目录')
  }
  const workspace = realpathSync(scope.workspace)
  const owner = principalId === undefined
    ? ['session', channel.clientSessionId] : ['principal', field(principalId, 'principalId', 512)]
  const scopeKey = key('memory', JSON.stringify([workspace, channel.surface, ...owner]))
  const head = 'memory:' + scopeKey
  const now = new Date(nowMs).toISOString()
  const { action } = args
  for (const name of Object.keys(args)) {
    if (!Object.hasOwn(decisionMemoryTool.inputSchema.properties, name)) throw new Error('不支持的长期决定参数')
  }
  const topic = action === 'recall' && args.topic === undefined ? null : field(args.topic, 'topic', 120).normalize('NFC')
  const history = 'memory_revision:' + key(scopeKey, topic ?? '')
  const visible = (entry: Revision) => domain.canReadReference(entry.source.ref, workspace, channel)
  const { store } = domain
  const structuredContent = store.atomic(() => {
    if (action === 'history' || action === 'recall') {
      return readRevisions(domain, head, action === 'history' ? history : null, now, topic, args, visible)
    }
    if (!topic || (action !== 'record' && action !== 'correct' && action !== 'revoke')) {
      throw new Error('无效的长期决定动作')
    }
    if (args.expectedRevision !== undefined && (typeof args.expectedRevision !== 'number' ||
        !Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 1)) {
      throw new Error('expectedRevision 必须是正整数')
    }
    const opId = field(args.opId, 'opId', 160)
    const rawRef = field(args.sourceRef, 'sourceRef', 220)
    const sourceRef = /^T-\d+$/i.test(rawRef) ? 'ticket:' + rawRef.toUpperCase() : rawRef
    const source = resolveSource(domain, workspace, channel, sourceRef)
    if (action === 'revoke' && (args.text !== undefined || args.expiresAt !== undefined)) {
      throw new Error('撤回不应携带正文或有效期')
    }
    const text = action === 'revoke' ? null : field(args.text, 'text', 1000)
    const until = args.expiresAt === undefined ? undefined : expiry(args.expiresAt)
    const intent = key('memory-op', JSON.stringify([action, topic, sourceRef, text, until, args.expectedRevision]))
    const operations = 'memory_op:' + scopeKey
    const previous = store.getDoc<{intent: string, revision: number}>(operations, opId)
    if (previous) {
      if (previous.intent !== intent) throw new Error('opId 已用于其他长期决定')
      return { topic, revision: previous.revision, replayed: true }
    }
    const current = store.getDoc<Revision>(head, topic)
    if ((current && !visible(current)) || args.expectedRevision !== current?.revision ||
        (action === 'record') !== (!current || current.action === 'revoke')) {
      throw new Error('决定版本冲突，请先读取最新修订')
    }
    const expiresAt = action === 'revoke' ? null : until ?? current?.expiresAt ?? null
    if (expiresAt && expiresAt <= now) throw new Error('有效期已过，请明确新的有效期')
    const revision = (current?.revision ?? 0) + 1
    const entry: Revision = { action, topic, revision, source, text, at: now, expiresAt }
    store.saveDoc(history, String(revision), entry)
    store.saveDoc(head, topic, entry)
    store.saveDoc(operations, opId, {intent, revision})
    return { topic, revision, replayed: false }
  })
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent }
}
