/** @author Pjh 本机多实例 A2A 任务委派闭环（双向授权、权限封顶、进度/Attention/验收/取消/撤权与独立审计）。 */
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertNoSecrets } from './privacy-guard.ts'

export type DelegationStatus = 'offered' | 'accepted' | 'running' | 'waiting' | 'completed' | 'cancelled' | 'revoked'

export interface DelegationRecord {
  readonly id: string
  readonly opId: string
  readonly fromHome: string
  readonly toHome: string
  readonly scope: string
  readonly maxMode: 'live_read' | 'isolated_local_trial'
  readonly budgetTokens: number | null
  readonly expiresAt: string
  readonly status: DelegationStatus
  readonly progress: string | null
  readonly attention: { readonly id: string; readonly prompt: string; readonly answer?: string | null } | null
  readonly resultSummary: string | null
  readonly reportRef: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

interface AuditEntry {
  readonly at: string
  readonly action: string
  readonly delegationId: string
  readonly peer: string
}

function verifyPrivateHome(rawHome: string): { home: string; dbPath: string; identity: string } {
  if (!isAbsolute(rawHome)) throw new Error('实例目录必须为绝对路径')
  const home = realpathSync(rawHome)
  const hStat = lstatSync(home)
  const uid = process.getuid?.()
  if (!hStat.isDirectory() || (uid !== undefined && hStat.uid !== uid)) {
    throw new Error('实例目录无效或属主不符')
  }
  const dbPath = join(home, 'state.sqlite')
  const dbStat = lstatSync(dbPath)
  if (!dbStat.isFile() || dbStat.isSymbolicLink() || (uid !== undefined && dbStat.uid !== uid) || (dbStat.mode & 0o077) !== 0) {
    throw new Error('实例账本必须为当前用户私有的 0600 文件')
  }
  const identity = createHash('sha256').update(`${home}:${dbStat.dev}:${dbStat.ino}`).digest('hex').slice(0, 16)
  return { home, dbPath, identity }
}

function withPeer(fromHomeRaw: string, toHomeRaw: string, fn: (main: DatabaseSync, fromId: string, toId: string, fromHome: string, toHome: string) => unknown) {
  const from = verifyPrivateHome(fromHomeRaw)
  const to = verifyPrivateHome(toHomeRaw)
  if (from.identity === to.identity) throw new Error('不能向同一实例发起 A2A 委派')
  const db = new DatabaseSync(from.dbPath, { timeout: 5000 })
  try {
    db.prepare('ATTACH DATABASE ? AS peer').run(to.dbPath)
    db.exec('BEGIN IMMEDIATE')
    const out = fn(db, from.identity, to.identity, from.home, to.home)
    db.exec('COMMIT')
    return out
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw error
  } finally {
    try { db.exec('DETACH DATABASE peer') } catch {}
    db.close()
  }
}

function writeDoc(db: DatabaseSync, schema: 'main' | 'peer', kind: string, id: string, value: unknown) {
  db.prepare(`INSERT INTO ${schema}.sa_aggregate(kind, id, value) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET value=excluded.value`)
    .run(kind, id, JSON.stringify(value))
}

function readDoc<T>(db: DatabaseSync, schema: 'main' | 'peer', kind: string, id: string): T | undefined {
  const row = db.prepare(`SELECT value FROM ${schema}.sa_aggregate WHERE kind=? AND id=?`).get(kind, id)
  return row ? JSON.parse(String(row.value)) as T : undefined
}

function appendAudit(db: DatabaseSync, schema: 'main' | 'peer', entry: AuditEntry) {
  writeDoc(db, schema, 'a2a_audit', `${entry.at}:${randomUUID().slice(0, 8)}`, entry)
}

export function delegateA2A(input: {
  readonly fromHome: string
  readonly toHome: string
  readonly opId: string
  readonly scope: string
  readonly maxMode?: 'live_read' | 'isolated_local_trial'
  readonly budgetTokens?: number | null
  readonly expiresAt: string
}, nowIso = new Date().toISOString()): DelegationRecord {
  assertNoSecrets(input.scope, 'A2A 委派范围')
  if (!input.opId.trim() || !input.scope.trim()) throw new Error('委派需要 opId 和 scope')
  if (!Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= Date.parse(nowIso)) {
    throw new Error('委派有效期无效或已过')
  }
  const maxMode = input.maxMode ?? 'live_read'
  return withPeer(input.fromHome, input.toHome, (db, fromId, toId, fromHome, toHome) => {
    const existingId = readDoc<string>(db, 'main', 'a2a_op', input.opId)
    if (existingId) {
      const existing = readDoc<DelegationRecord>(db, 'main', 'a2a_task', existingId)
      if (existing) {
        if (
          existing.scope !== input.scope
          || existing.maxMode !== maxMode
          || existing.toHome !== toHome
          || existing.budgetTokens !== (input.budgetTokens ?? null)
          || existing.expiresAt !== input.expiresAt
        ) {
          throw new Error('A2A opId 已用于不同委派意图')
        }
        return existing
      }
    }
    const id = `a2a-${randomUUID().slice(0, 12)}`
    const record: DelegationRecord = {
      id, opId: input.opId, fromHome, toHome, scope: input.scope, maxMode,
      budgetTokens: input.budgetTokens ?? null, expiresAt: input.expiresAt,
      status: 'offered', progress: null, attention: null, resultSummary: null, reportRef: null,
      createdAt: nowIso, updatedAt: nowIso,
    }
    writeDoc(db, 'main', 'a2a_task', id, record)
    writeDoc(db, 'main', 'a2a_op', input.opId, id)
    writeDoc(db, 'peer', 'a2a_task', id, record)
    appendAudit(db, 'main', { at: nowIso, action: 'delegate', delegationId: id, peer: toId })
    appendAudit(db, 'peer', { at: nowIso, action: 'receive_offer', delegationId: id, peer: fromId })
    return record
  }) as DelegationRecord
}

function transitionA2A(
  actorHome: string,
  peerHome: string,
  id: string,
  action: string,
  expectedActor: 'from' | 'to',
  updater: (current: DelegationRecord, nowIso: string) => DelegationRecord,
  nowIso = new Date().toISOString(),
): DelegationRecord {
  return withPeer(actorHome, peerHome, (db, actorId, peerId, resolvedActorHome, resolvedPeerHome) => {
    const current = readDoc<DelegationRecord>(db, 'main', 'a2a_task', id)
    if (!current) throw new Error(`找不到 A2A 委派 ${id}`)
    const actorOk = expectedActor === 'from'
      ? resolvedActorHome === current.fromHome && resolvedPeerHome === current.toHome
      : resolvedActorHome === current.toHome && resolvedPeerHome === current.fromHome
    if (!actorOk) {
      throw new Error(`A2A 角色方向不匹配：${action} 仅允许 ${expectedActor === 'from' ? '发起方' : '接收方'}执行`)
    }
    const next = updater(current, nowIso)
    writeDoc(db, 'main', 'a2a_task', id, next)
    writeDoc(db, 'peer', 'a2a_task', id, next)
    appendAudit(db, 'main', { at: nowIso, action, delegationId: id, peer: peerId })
    appendAudit(db, 'peer', { at: nowIso, action: `peer_${action}`, delegationId: id, peer: actorId })
    return next
  }) as DelegationRecord
}

function assertNotExpired(cur: DelegationRecord, at: string) {
  if (Date.parse(cur.expiresAt) <= Date.parse(at)) throw new Error('委派已过期')
}

export function acceptA2A(toHome: string, fromHome: string, id: string, nowIso = new Date().toISOString()) {
  return transitionA2A(toHome, fromHome, id, 'accept', 'to', (cur, at) => {
    if (cur.status !== 'offered') throw new Error(`当前状态 ${cur.status} 不能接受委派`)
    assertNotExpired(cur, at)
    return { ...cur, status: 'accepted', updatedAt: at }
  }, nowIso)
}

export function reportA2AProgress(toHome: string, fromHome: string, id: string, progress: string, nowIso = new Date().toISOString()) {
  assertNoSecrets(progress, 'A2A 进度')
  return transitionA2A(toHome, fromHome, id, 'progress', 'to', (cur, at) => {
    if (!['accepted', 'running', 'waiting'].includes(cur.status)) throw new Error(`当前状态 ${cur.status} 不能上报进度`)
    assertNotExpired(cur, at)
    return { ...cur, status: 'running', progress, updatedAt: at }
  }, nowIso)
}

export function raiseA2AAttention(toHome: string, fromHome: string, id: string, prompt: string, nowIso = new Date().toISOString()) {
  assertNoSecrets(prompt, 'A2A Attention')
  return transitionA2A(toHome, fromHome, id, 'attention', 'to', (cur, at) => {
    if (!['accepted', 'running'].includes(cur.status)) throw new Error(`当前状态 ${cur.status} 不能发起 Attention`)
    assertNotExpired(cur, at)
    return { ...cur, status: 'waiting', attention: { id: `att-${randomUUID().slice(0, 8)}`, prompt, answer: null }, updatedAt: at }
  }, nowIso)
}

export function answerA2AAttention(fromHome: string, toHome: string, id: string, answer: string, nowIso = new Date().toISOString()) {
  assertNoSecrets(answer, 'A2A Attention 答复')
  return transitionA2A(fromHome, toHome, id, 'answer_attention', 'from', (cur, at) => {
    if (cur.status !== 'waiting' || !cur.attention) throw new Error('当前无待答复 Attention')
    assertNotExpired(cur, at)
    return { ...cur, status: 'running', attention: { ...cur.attention, answer }, updatedAt: at }
  }, nowIso)
}

export function completeA2A(toHome: string, fromHome: string, id: string, summary: string, reportRef: string, nowIso = new Date().toISOString()) {
  assertNoSecrets(summary, 'A2A 结果')
  return transitionA2A(toHome, fromHome, id, 'complete', 'to', (cur, at) => {
    if (!['accepted', 'running'].includes(cur.status)) throw new Error(`当前状态 ${cur.status} 不能完成`)
    assertNotExpired(cur, at)
    return { ...cur, status: 'completed', resultSummary: summary, reportRef, updatedAt: at }
  }, nowIso)
}

export function cancelA2A(fromHome: string, toHome: string, id: string, nowIso = new Date().toISOString()) {
  return transitionA2A(fromHome, toHome, id, 'cancel', 'from', (cur, at) => {
    if (cur.status === 'completed' || cur.status === 'revoked' || cur.status === 'cancelled') return cur
    return { ...cur, status: 'cancelled', updatedAt: at }
  }, nowIso)
}

export function revokeA2A(fromHome: string, toHome: string, id: string, nowIso = new Date().toISOString()) {
  return transitionA2A(fromHome, toHome, id, 'revoke', 'from', (cur, at) => {
    if (cur.status === 'completed' || cur.status === 'revoked' || cur.status === 'cancelled') return cur
    return { ...cur, status: 'revoked', updatedAt: at }
  }, nowIso)
}

export function readA2AAudit(homeRaw: string): AuditEntry[] {
  const { dbPath } = verifyPrivateHome(homeRaw)
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 })
  try {
    const rows = db.prepare("SELECT value FROM sa_aggregate WHERE kind='a2a_audit' ORDER BY id").all()
    return rows.map(r => JSON.parse(String(r.value)) as AuditEntry)
  } finally {
    db.close()
  }
}
