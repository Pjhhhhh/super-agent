import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { runLocalExchange } from '../src/local-exchange.ts'
import { resolvePaths } from '../src/paths.ts'

const cli = (home: string, ...args: string[]) => JSON.parse(execFileSync(process.execPath,
  [resolve('bin/super-agent.mjs'), 'exchange', '--home', home, ...args],
  { encoding: 'utf8', stdio: 'pipe', timeout: 5000 }))

async function publish(domain: Domain, adapter: InMemoryExecutorAdapter, workspace: string) {
  domain.submit({
    opId: 'private-operation', workspace, message: 'private-request',
    channel: { surface: 'codex-cli', clientSessionId: 'private-session' },
    tasks: [{ title: 'private-title', instructions: 'private-instructions', role: 'worker', mode: 'live_read' }],
  })
  await domain.dispatchTick({ memory: adapter })
  const row = domain.get('T-01')!
  adapter.markExited(row.assignmentId!)
  return domain.complete(row.id, {
    assignmentId: row.assignmentId!, generation: row.generation, requirementsVersion: 1,
    accepted: true, summary: 'private-answer', evidence: ['private-evidence'],
  }, adapter)
}

test('两个运行中的 Coordinator 通过本机 CLI 双方确认后只交换验收报告引用，双方可审计且撤回即时生效', async () => {
  const make = () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'exchange-')))
    const paths = resolvePaths({ homeDir: home })
    const adapter = new InMemoryExecutorAdapter()
    const server = new CoordinatorServer({ paths, settings: DEFAULT_HOST_ROUTING_SETTINGS, port: 0,
      watchdogIntervalMs: null, adapters: { memory: adapter } })
    return { home, paths, adapter, server }
  }
  const a = make()
  const b = make()
  try {
    await a.server.start()
    await b.server.start()
    const done = await publish(a.server.domain, a.adapter, a.home)
    assert.equal(done.status, 'completed')
    const existing = (domain: Domain) => domain.db.prepare(
      "SELECT kind, id, value FROM sa_aggregate WHERE kind NOT GLOB 'exchange_*' ORDER BY kind,id",
    ).all()
    const before = [existing(a.server.domain), existing(b.server.domain)]
    const offer = () => cli(a.home, 'offer', b.home, done.id, 'offer-1')
    const issued = offer()
    assert.deepEqual(offer(), issued)
    const id = issued.grantId
    assert.throws(() => runLocalExchange(b.home, ['read', a.home, id]), /尚未确认/)
    assert.throws(() => runLocalExchange(b.home, ['revoke', id]), /无此授权/)
    assert.equal(cli(b.home, 'accept', a.home, id).accepted, true)
    assert.deepEqual(runLocalExchange(b.home, ['accept', a.home, id]), { grantId: id, accepted: true })
    const received = cli(b.home, 'read', a.home, id)
    assert.deepEqual(Object.keys(received).sort(), ['grantId', 'reportRef', 'source', 'ticketId'])
    assert.equal(received.reportRef, done.refs.report)
    assert.equal(received.ticketId, done.id)
    assert.equal(b.server.domain.read(received.reportRef), undefined)
    assert.deepEqual(b.server.domain.list(), [])
    assert.equal(b.adapter.spawnCount, 0)
    assert.equal(cli(a.home, 'revoke', id).revoked, true)
    assert.equal(offer().revoked, true)
    for (const action of ['read', 'accept']) {
      assert.throws(() => runLocalExchange(b.home, [action, a.home, id]), /有效的授权/)
    }
    const auditA = cli(a.home, 'audit')
    const auditB = cli(b.home, 'audit')
    assert.deepEqual(auditA.events.map((e: {action: string}) => e.action), ['revoke', 'read', 'accept', 'offer'])
    assert.deepEqual(auditB.events.map((e: {action: string}) => e.action), ['read', 'accept'])
    assert.doesNotMatch(JSON.stringify([received, auditA, auditB]), /private-/)
    assert.equal(a.adapter.spawnCount, 1)
    assert.deepEqual([existing(a.server.domain), existing(b.server.domain)], before)
  } finally {
    for (const { server, paths, home } of [a, b]) {
      await server.stop()
      for (const file of [paths.authTokenPath, paths.autoRoutePolicyPath, paths.workerSessionsPath, paths.dbPath]) {
        if (existsSync(file)) unlinkSync(file)
      }
      for (const dir of [paths.workerClaimsDir, paths.workerTokenDir, paths.leaseDir, paths.worktreeDir,
        paths.logDir, paths.emptyWorkspaceDir, paths.socketDir, home]) rmdirSync(dir)
    }
  }
})

test('本机交换拒绝同名和替换后的实例、非私有账本、同号改投及上游重开后的旧授权', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'exchange-id-')))
  const homes = ['source', 'left', 'right'].map(side => {
    const dir = join(root, side)
    mkdirSync(dir)
    const home = join(dir, 'same')
    mkdirSync(home, { mode: 0o700 })
    return home
  })
  const [source, left, right] = homes
  const open = (home: string) => new Domain({ dbPath: join(home, 'state.sqlite') })
  const domain = open(source)
  const dbPath = join(left, 'state.sqlite')
  const backup = join(left, 'previous.sqlite')
  try {
    open(left).close()
    open(right).close()
    await publish(domain, new InMemoryExecutorAdapter(), source)
    const offer = (peer: string, op = 'one') => runLocalExchange(source, ['offer', peer, 'T-01', op])
    const result = offer(left)
    assert.ok('grantId' in result)
    const id = result.grantId!
    assert.throws(() => offer(right), /操作编号/)
    assert.throws(() => offer(source), /独立实例/)
    assert.throws(() => runLocalExchange(undefined, ['audit']), /绝对实例目录/)
    assert.throws(() => runLocalExchange(right, ['accept', source, id]), /有效的授权/)
    chmodSync(dbPath, 0o644)
    assert.throws(() => runLocalExchange(left, ['accept', source, id]), /私有实例/)
    chmodSync(dbPath, 0o600)
    // A crash can leave one WAL committed before the other.
    const partial = open(left)
    try {
      const saved = domain.store.getDoc<{ from: string, to: string, ticket: string, report: string }>('exchange_grant', id)!
      const { from, to, ticket, report } = saved
      partial.store.saveDoc('exchange_accept', id, { from, to, ticket, report })
    } finally { partial.close() }
    assert.throws(() => runLocalExchange(left, ['read', source, id]), /尚未确认/)
    runLocalExchange(left, ['accept', source, id])
    assert.equal('reportRef' in runLocalExchange(left, ['read', source, id]), true)
    renameSync(dbPath, backup)
    open(left).close()
    assert.throws(() => runLocalExchange(left, ['accept', source, id]), /有效的授权/)
    const next = offer(left, 'new-instance')
    assert.ok('grantId' in next)
    runLocalExchange(left, ['accept', source, next.grantId!])
    domain.follow({ id: 'T-01', opId: 'follow', text: '补充新要求' })
    assert.throws(() => runLocalExchange(left, ['read', source, next.grantId!]), /验收报告/)
    assert.throws(() => offer(right, 'new'), /验收报告/)
  } finally {
    domain.close()
    if (existsSync(backup)) unlinkSync(backup)
    for (const home of homes) {
      unlinkSync(join(home, 'state.sqlite'))
      rmdirSync(home)
      rmdirSync(dirname(home))
    }
    rmdirSync(root)
  }
})
