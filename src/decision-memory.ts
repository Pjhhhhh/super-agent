import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { key } from '../vendor/deepseek/core/index.ts'
import type { ChannelContext } from './contracts.ts'
import type { Domain } from './domain.ts'
import { assertNoSecrets } from './privacy-guard.ts'

export const decisionMemoryTool = {
  name: 'sa_memory',
  description: '仅在用户要求时记录、更正、撤回或遗忘长期决定。自动提取须用 propose 写入候选，用户 confirm 后才进入默认召回。仅供上下文参考，不能作为执行授权。',
  annotations: { destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object', required: ['action'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['record', 'correct', 'revoke', 'propose', 'confirm', 'forget', 'recall', 'history'] },
      scope: { type: 'string', enum: ['session', 'project'], description: '作用域：session 为当前会话私有；project 为同工作区跨入口共享' },
      topic: { type: 'string', maxLength: 120 },
      opId: { type: 'string', maxLength: 160 },
      sourceRef: { type: 'string', description: '当前会话有权访问的 ticket、assignment 或 report 引用' },
      text: { type: 'string', maxLength: 1000 },
      category: { type: 'string', enum: ['fact', 'decision', 'preference', 'correction', 'lesson'] },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      includeCandidates: { type: 'boolean' },
      expectedRevision: { type: 'integer', minimum: 1 },
      expiresAt: { type: 'string', description: 'UTC 时间，如 2027-12-01T00:00:00Z。更正时省略则继承原有效期' },
      query: { type: 'string', description: 'recall 按主题或正文匹配字面子串' },
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 20 },
    },
  },
} as const

type MemoryCategory = 'fact' | 'decision' | 'preference' | 'correction' | 'lesson'
const MEMORY_CATEGORIES = new Set<MemoryCategory>(['fact', 'decision', 'preference', 'correction', 'lesson'])

interface MemoryScope {
  workspace?: string
  channel?: ChannelContext
  principalId?: string
}

interface ConflictDiff {
  readonly previousRevision: number
  readonly previousSurface: ChannelContext['surface'] | null
  readonly previousText: string | null
  readonly currentRevision: number
  readonly currentSurface: ChannelContext['surface'] | null
  readonly currentText: string | null
}

interface Revision {
  topic: string
  revision: number
  action: 'record' | 'correct' | 'revoke' | 'propose' | 'confirm' | 'forget'
  scope?: 'session' | 'project'
  authorSurface?: ChannelContext['surface']
  authorSessionId?: string
  category?: MemoryCategory
  confidence?: number
  status?: 'candidate' | 'confirmed' | 'forgotten'
  text: string | null
  at: string
  expiresAt: string | null
  source: ReturnType<typeof resolveSource>
  conflictDiff?: ConflictDiff
}

function field(value: unknown, name: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new Error(name + ' 需要非空文本，最长 ' + max + ' 个字符')
  }
  return value.trim()
}

function resolveSource(
  domain: Domain,
  workspace: string,
  channel: ChannelContext,
  ref: string,
  memoryScope: 'session' | 'project' = 'session',
): {
  readonly ref: string
  readonly ticketRef: string | null
  readonly threadRef: string
  readonly triggerRef: string | null
  readonly assignmentRef: string | null
  readonly requirementsVersion: number
} {
  const denied = '找不到当前会话可用的来源引用'
  if (memoryScope === 'session' && !domain.canReadReference(ref, workspace, channel)) throw new Error(denied)
  if (memoryScope === 'project' && !domain.canReadReference(ref, workspace)) throw new Error(denied)
  const { store } = domain
  if (ref.startsWith('router-turn:')) {
    const triggerId = ref.slice('router-turn:'.length)
    const trigDoc = store.getDoc<{
      triggerId?: string
      ticketId?: string
      envelope?: { kind?: string; surface?: string; clientSessionId?: string; workspace?: string }
    }>('router_trigger', triggerId)
    if (!trigDoc?.envelope || trigDoc.envelope.kind !== 'window') throw new Error(denied)
    if (memoryScope === 'session' && trigDoc.envelope.clientSessionId !== channel.clientSessionId) throw new Error(denied)
    return {
      ref,
      ticketRef: trigDoc.ticketId ? 'ticket:' + trigDoc.ticketId : null,
      threadRef: 'thread:local:' + (trigDoc.envelope.clientSessionId ?? channel.clientSessionId),
      triggerRef: store.triggers.get(triggerId) ? 'trigger:' + triggerId : null,
      assignmentRef: null,
      requirementsVersion: 0,
    }
  }
  const report = ref.startsWith('report:')
    ? store.getDoc<{ assignmentId: string, requirementsVersion: number }>('report', ref.slice('report:'.length))
    : undefined
  const handle = store.getWorkerHandle(report?.assignmentId ?? (ref.startsWith('assignment:') ? ref.slice('assignment:'.length) : null))
  const ticketId = handle?.ticketId ?? (/^ticket:T-\d+$/.test(ref) ? ref.slice('ticket:'.length) : undefined)
  const row = ticketId && store.getTicketIndex(ticketId)
  if (!row || row.workspaceDir !== workspace) throw new Error(denied)
  if (memoryScope === 'session' && row.clientSessionId !== channel.clientSessionId) throw new Error(denied)
  const version = report?.requirementsVersion ?? handle?.requirementsVersion ?? row.requirementsVersion
  const trigger = store.getDoc<{version: number, triggerId: string}[]>('req', row.id)?.find(r => r.version === version)
  return {
    ref,
    ticketRef: 'ticket:' + row.id,
    threadRef: 'thread:' + row.threadKey,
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
  domain: Domain, scopeKey: string, head: string, history: string | null, now: string, topic: string | null, args: Record<string, unknown>,
  visible: (item: Revision) => boolean,
  memoryScope: 'session' | 'project',
) {
  const offset = args.offset === undefined ? 0 : args.offset
  const limit = args.limit === undefined ? 5 : args.limit
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new Error('offset 须为非负整数，limit 须为 1 到 20')
  }
  const query = args.query === undefined ? '' : field(args.query, 'query', 120)
  const includeCandidates = args.includeCandidates === true
  const category = args.category === undefined ? null : field(args.category, 'category', 32) as MemoryCategory
  if (category !== null && !MEMORY_CATEGORIES.has(category)) throw new Error('无效的记忆分类')
  if (history && query) throw new Error('history 需要按主题查询')
  const rows = history
    ? domain.db.prepare('SELECT value FROM sa_aggregate WHERE kind=? ORDER BY rowid DESC LIMIT ? OFFSET ?')
        .all(history, limit + 1, offset)
    : domain.db.prepare(`
        SELECT value FROM sa_aggregate WHERE kind=? AND (? IS NULL OR id=?)
          AND value ->> '$.action' NOT IN ('revoke', 'forget')
          AND (? = 1 OR COALESCE(value ->> '$.status', 'confirmed') = 'confirmed')
          AND (? IS NULL OR COALESCE(value ->> '$.category', 'decision') = ?)
          AND (value ->> '$.expiresAt' IS NULL OR value ->> '$.expiresAt' > ?)
          AND (instr(lower(id), lower(?)) OR instr(lower(value ->> '$.text'), lower(?)))
        ORDER BY value ->> '$.at' DESC, id LIMIT ? OFFSET ?
      `).all(head, topic, topic, includeCandidates ? 1 : 0, category, category, now, query, query, limit + 1, offset)

  const current = history && topic ? domain.store.getDoc<Revision>(head, topic) : undefined
  const items = rows.slice(0, limit).map(row => JSON.parse(String(row.value)) as Revision).filter(visible).map(entry => {
    const state = entry.action === 'forget' ? 'forgotten' :
      entry.action === 'revoke' ? 'revoked' :
      history && current?.revision !== entry.revision ? 'superseded' :
      entry.expiresAt && entry.expiresAt <= now ? 'expired' :
      entry.status === 'candidate' ? 'candidate' : 'active'
    let conflictDiff: ConflictDiff | undefined
    if (!history && memoryScope === 'project' && state === 'active' && entry.revision > 1) {
      const topicHistory = 'memory_revision:' + key(scopeKey, entry.topic)
      const histRows = domain.db.prepare('SELECT value FROM sa_aggregate WHERE kind=? ORDER BY CAST(id AS INTEGER) DESC')
        .all(topicHistory)
      for (const hRow of histRows) {
        const prev = JSON.parse(String(hRow.value)) as Revision
        if (prev.revision >= entry.revision) continue
        if (prev.action === 'forget' || prev.action === 'revoke') break
        if (!visible(prev)) continue
        if (prev.status === 'candidate') continue
        if (prev.expiresAt && prev.expiresAt <= now) continue
        if (prev.text && prev.text !== entry.text && (
          prev.authorSurface !== entry.authorSurface || prev.authorSessionId !== entry.authorSessionId
        )) {
          conflictDiff = {
            previousRevision: prev.revision,
            previousSurface: prev.authorSurface ?? null,
            previousText: prev.text,
            currentRevision: entry.revision,
            currentSurface: entry.authorSurface ?? null,
            currentText: entry.text,
          }
          break
        }
      }
    }
    return { ...entry, ...(conflictDiff ? { conflictDiff } : {}), state }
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
  const rawScope = args.scope === undefined ? 'session' : args.scope
  if (rawScope !== 'session' && rawScope !== 'project') {
    throw new Error(`无效的长期决定作用域：${String(rawScope)}`)
  }
  const memoryScope: 'session' | 'project' = rawScope
  const owner = principalId === undefined
    ? ['session', channel.clientSessionId] : ['principal', field(principalId, 'principalId', 512)]
  let scopeKey: string
  if (memoryScope === 'project') {
    const projectSeed = principalId === undefined ? workspace : JSON.stringify([workspace, field(principalId, 'principalId', 512)])
    scopeKey = key('memory_project', projectSeed)
  } else {
    scopeKey = key('memory', JSON.stringify([workspace, channel.surface, ...owner]))
  }
  const head = 'memory:' + scopeKey
  const now = new Date(nowMs).toISOString()
  const { action } = args
  for (const name of Object.keys(args)) {
    if (!Object.hasOwn(decisionMemoryTool.inputSchema.properties, name)) throw new Error('不支持的长期决定参数')
  }
  const topic = action === 'recall' && args.topic === undefined ? null : field(args.topic, 'topic', 120).normalize('NFC')
  const history = 'memory_revision:' + key(scopeKey, topic ?? '')
  const visible = (entry: Revision) => memoryScope === 'project'
    ? domain.canReadReference(entry.source.ref, workspace)
    : domain.canReadReference(entry.source.ref, workspace, channel)
  const { store } = domain
  const structuredContent = store.atomic(() => {
    if (action === 'history' || action === 'recall') {
      return readRevisions(domain, scopeKey, head, action === 'history' ? history : null, now, topic, args, visible, memoryScope)
    }
    const allowedWrite = ['record', 'correct', 'revoke', 'propose', 'confirm', 'forget'] as const
    if (!topic || !allowedWrite.includes(action as typeof allowedWrite[number])) {
      throw new Error('无效的长期决定动作')
    }
    if (args.expectedRevision !== undefined && (typeof args.expectedRevision !== 'number' ||
        !Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 1)) {
      throw new Error('expectedRevision 必须是正整数')
    }
    const category = args.category === undefined ? undefined : field(args.category, 'category', 32) as MemoryCategory
    if (category !== undefined && !MEMORY_CATEGORIES.has(category)) throw new Error('无效的记忆分类')
    const confidence = args.confidence === undefined ? undefined : args.confidence
    if (confidence !== undefined && (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
      throw new Error('confidence 须为 0 到 1 的数字')
    }
    const opId = field(args.opId, 'opId', 160)
    const rawRef = field(args.sourceRef, 'sourceRef', 220)
    const sourceRef = /^T-\d+$/i.test(rawRef) ? 'ticket:' + rawRef.toUpperCase() : rawRef
    const source = resolveSource(domain, workspace, channel, sourceRef, memoryScope)
    if ((action === 'revoke' || action === 'forget') && (args.text !== undefined || args.expiresAt !== undefined)) {
      throw new Error('撤回或遗忘不应携带正文或有效期')
    }
    const text = (action === 'revoke' || action === 'forget')
      ? null
      : (action === 'confirm' && args.text === undefined)
        ? undefined
        : field(args.text, 'text', 1000)
    const until = args.expiresAt === undefined ? undefined : expiry(args.expiresAt)
    const intent = key('memory-op', JSON.stringify([memoryScope, action, topic, sourceRef, text, until, category, confidence, args.expectedRevision]))
    const operations = 'memory_op:' + scopeKey
    const previous = store.getDoc<{intent: string, revision: number}>(operations, opId)
    if (previous) {
      if (previous.intent !== intent) throw new Error('opId 已用于其他长期决定')
      return { topic, revision: previous.revision, replayed: true }
    }
    const current = store.getDoc<Revision>(head, topic)
    if (current && !visible(current)) throw new Error('决定版本冲突，请先读取最新修订')
    const isCreate = action === 'record' || action === 'propose'
    if (args.expectedRevision !== current?.revision ||
        (isCreate !== (!current || current.action === 'revoke' || current.action === 'forget'))) {
      throw new Error('决定版本冲突，请先读取最新修订')
    }
    if (action === 'confirm' && current?.status !== 'candidate') {
      throw new Error('只有候选记忆可以 confirm 晋升')
    }
    const resolvedText = (action === 'revoke' || action === 'forget')
      ? null
      : text ?? current?.text ?? null
    if (topic) assertNoSecrets(topic, '长期决定主题')
    if (resolvedText) assertNoSecrets(resolvedText, '长期决定内容')
    const expiresAt = (action === 'revoke' || action === 'forget') ? null : until ?? current?.expiresAt ?? null
    if (expiresAt && expiresAt <= now) throw new Error('有效期已过，请明确新的有效期')
    const revision = (current?.revision ?? 0) + 1
    const status: Revision['status'] = action === 'propose' ? 'candidate' : action === 'forget' ? 'forgotten' : 'confirmed'
    const entry: Revision = {
      action: action as Revision['action'],
      topic,
      revision,
      scope: memoryScope,
      authorSurface: channel.surface,
      authorSessionId: channel.clientSessionId,
      source,
      text: resolvedText,
      at: now,
      expiresAt,
      status,
      ...(category !== undefined || current?.category !== undefined ? { category: category ?? current?.category ?? 'decision' } : {}),
      ...(confidence !== undefined || current?.confidence !== undefined ? { confidence: confidence ?? current?.confidence } : {}),
    }
    store.saveDoc(history, String(revision), entry)
    store.saveDoc(head, topic, entry)
    store.saveDoc(operations, opId, {intent, revision})
    return { topic, revision, replayed: false }
  })
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent }
}
