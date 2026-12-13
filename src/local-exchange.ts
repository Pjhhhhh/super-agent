import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { key } from '../vendor/deepseek/core/index.ts'

type Ledger = 'main' | 'peer'

interface Grant {
  from: string
  to: string
  ticket: string
  report: string
  revoked: boolean
}

// The operator selects both private ledgers locally. A path alone cannot identify a replaced instance.
function instance(home: string | undefined) {
  if (!home || !isAbsolute(home)) throw new Error('本机交换必须显式指定双方的绝对实例目录')
  const dir = realpathSync(home)
  const path = join(dir, 'state.sqlite')
  const parent = lstatSync(dir, { bigint: true })
  const file = lstatSync(path, { bigint: true })
  const uid = process.getuid?.()
  if (uid === undefined || !parent.isDirectory() || !file.isFile() || file.nlink !== 1n ||
      [parent, file].some(entry => entry.uid !== BigInt(uid) || (entry.mode & 0o077n) !== 0n)) {
    throw new Error('只允许本系统用户的私有实例及独立账本')
  }
  return { path, id: key('instance', path, String(file.dev), String(file.ino), String(file.birthtimeNs), String(uid)) }
}

function latest(db: DatabaseSync, schema: Ledger, ticket: string) {
  const row = db.prepare(`
    SELECT t.latest_report_id AS report
    FROM ${schema}.sa_ticket_index t
    JOIN ${schema}.sa_aggregate r ON r.kind='report' AND r.id=t.latest_report_id
    WHERE t.id=? AND t.status='completed' AND r.value ->> '$.ticketId'=t.id
      AND r.value ->> '$.state'='completed' AND r.value ->> '$.accepted'=1
      AND r.value ->> '$.requirementsVersion'=t.requirements_version
  `).get(ticket)
  if (typeof row?.report !== 'string' || !/^[a-f0-9]{32}$/.test(row.report)) throw new Error('缺少当前已验收报告')
  return row.report
}

function grant(db: DatabaseSync, schema: Ledger, id: string): Grant | undefined {
  const row = db.prepare(`SELECT value FROM ${schema}.sa_aggregate WHERE kind='exchange_grant' AND id=?`).get(id)
  return row ? JSON.parse(String(row.value)) as Grant : undefined
}

function audit(db: DatabaseSync, schema: Ledger, grantId: string, action: string, peer: string) {
  const value = { grantId, action, peer, at: new Date().toISOString() }
  db.prepare(`INSERT INTO ${schema}.sa_aggregate VALUES ('exchange_audit', ?, ?)`).run(randomUUID(), JSON.stringify(value))
}

function exchange(db: DatabaseSync, local: string, peer: string, args: readonly string[]) {
  const [action, target, ref, opId] = args
  if (action === 'audit') {
    const rows = db.prepare("SELECT value FROM main.sa_aggregate WHERE kind='exchange_audit' ORDER BY rowid DESC LIMIT 100").all()
    return { events: rows.map(row => JSON.parse(String(row.value))) }
  }
  if (action === 'offer') {
    if (!/^T-\d+$/.test(ref) || !opId.trim() || opId.length > 160) throw new Error('需要工单编号和操作编号')
    const grantId = key('exchange', local, opId)
    const previous = grant(db, 'main', grantId)
    if (previous) {
      if (previous.to !== peer || previous.ticket !== ref) throw new Error('操作编号已用于其他目标')
      return { grantId, revoked: previous.revoked }
    }
    const value: Grant = { from: local, to: peer, ticket: ref, report: latest(db, 'main', ref), revoked: false }
    db.prepare("INSERT INTO main.sa_aggregate VALUES ('exchange_grant', ?, ?)").run(grantId, JSON.stringify(value))
    audit(db, 'main', grantId, 'offer', peer)
    return { grantId, revoked: false }
  }
  if (action === 'revoke') {
    const stored = grant(db, 'main', target)
    if (!stored || stored.from !== local) throw new Error('当前实例无此授权')
    if (!stored.revoked) {
      db.prepare("UPDATE main.sa_aggregate SET value=? WHERE kind='exchange_grant' AND id=?")
        .run(JSON.stringify({ ...stored, revoked: true }), target)
      audit(db, 'main', target, 'revoke', stored.to)
    }
    return { grantId: target, revoked: true }
  }

  const stored = grant(db, 'peer', ref)
  if (!stored || stored.from !== peer || stored.to !== local || stored.revoked !== false || !/^T-\d+$/.test(stored.ticket)) {
    throw new Error('缺少对当前实例有效的授权')
  }
  if (latest(db, 'peer', stored.ticket) !== stored.report) throw new Error('原报告已失效，需重新授权')
  // Check both durable acknowledgements. Retrying accept can repair an interrupted two-ledger write.
  const receipt = JSON.stringify({ from: peer, to: local, ticket: stored.ticket, report: stored.report })
  for (const schema of ['main', 'peer'] as const) {
    const accepted = db.prepare(`SELECT value FROM ${schema}.sa_aggregate WHERE kind='exchange_accept' AND id=?`).get(ref)
    if (accepted?.value === receipt) continue
    if (action !== 'accept' || accepted) throw new Error('双方尚未确认同一份报告')
    db.prepare(`INSERT INTO ${schema}.sa_aggregate VALUES ('exchange_accept', ?, ?)`).run(ref, receipt)
    audit(db, schema, ref, action, schema === 'main' ? peer : local)
  }
  if (action === 'accept') return { grantId: ref, accepted: true }
  audit(db, 'main', ref, 'read', peer)
  audit(db, 'peer', ref, 'read', local)
  return { grantId: ref, source: peer, ticketId: stored.ticket, reportRef: 'report:' + stored.report }
}

export function runLocalExchange(home: string | undefined, args: readonly string[]) {
  const [action, target] = args
  const lengths = new Map([['offer', 4], ['accept', 3], ['read', 3], ['revoke', 2], ['audit', 1]])
  if (args.length !== lengths.get(action)) throw new Error('请按 exchange 帮助指定操作、实例目录和编号')
  const local = instance(home)
  const peer = action === 'audit' || action === 'revoke' ? null : instance(target)
  if (peer?.id === local.id) throw new Error('交换需要两个独立实例')
  const db = new DatabaseSync(local.path, { readOnly: action === 'audit' })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000')
    if (peer) {
      db.prepare('ATTACH DATABASE ? AS peer').run(peer.path)
      db.prepare('SELECT id FROM peer.sa_ticket_index LIMIT 0').all()
    }
    db.exec(action === 'audit' ? 'BEGIN' : 'BEGIN IMMEDIATE')
    if (instance(home).id !== local.id || (peer && instance(target).id !== peer.id)) throw new Error('实例已变化')
    const result = exchange(db, local.id, peer?.id ?? '', args)
    db.exec('COMMIT')
    return result
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
  }
}
