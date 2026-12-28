import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LOCAL_SOURCE_KINDS } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { ingestLocalSource } from '../src/local-source.ts'
import { resolvePaths } from '../src/paths.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-input-')))
  const workspace = join(root, 'repo')
  mkdirSync(workspace)
  const account = 'team'
  const instance = 'test.invalid'
  const local = LOCAL_SOURCE_KINDS.map(kind => ({
    kind, instance, account, workspace, allowedAuthors: ['user'], precheck: kind === 'ci',
  }))
  const settingsPath = join(root, 'settings.json')
  writeFileSync(settingsPath, JSON.stringify({ features: { sourcePolling: true }, sources: { enabled: true, local } }))
  const settings = loadHostRoutingSettings(settingsPath)
  const input = { source: 'issue', actorId: 'user', instance, account, workspace, eventId: '1', thread: '42', text: 'review' }
  return { root, workspace, settings, settingsPath, input, local }
}

test('离线来源在进入 Eval 前核对来源、目录和作者，CI 仅在授权范围内做只读评估', async () => {
  const { root, input, workspace, settings, settingsPath, local } = fixture()
  const domain = new Domain({ dbPath: ':memory:', settings })
  const a = new InMemoryExecutorAdapter()
  try {
    assert.equal(ingestLocalSource(domain, { source: 'local', thread: 'topic:old' }), undefined)
    for (const patch of [{ account: 'other' }, { instance: 'elsewhere' }, { workspace: root },
      { workspace: '.' }, { actorId: 'other' }, { isBot: true }, { human: false }, { eventId: '' }]) {
      assert.throws(() => ingestLocalSource(domain, { ...input, ...patch }))
    }
    await domain.dispatchTick({ memory: a })
    assert.equal(a.spawnCount, 0)
    assert.deepEqual(domain.store.threads.list(), [])
    assert.equal(domain.store.listOutbox().length, 0)
    const one = ingestLocalSource(domain, { ...input, source: 'ci', human: false, isBot: true })!
    const two = ingestLocalSource(domain, { ...input, source: 'ci', eventId: '2', text: 'second failure' })!
    assert.equal(one.threadKey, two.threadKey)
    assert.notEqual(one.eventRef, two.eventRef)
    await domain.dispatchTick({ memory: a })
    assert.equal(a.spawnCount, 1)
    const router = domain.get('T-01')!
    assert.equal(router.role, 'router')
    assert.equal(router.mode, 'live_read')
    assert.equal(router.gitDeliveryMode, 'local_only')
    assert.match(router.instructions, /second failure/)
    const alias = join(root, 'alias')
    symlinkSync(workspace, alias)
    assert.equal(ingestLocalSource(domain, { ...input, workspace: alias, source: 'ci' })!.route, 'duplicate')
    writeFileSync(settingsPath, JSON.stringify({ sources: { enabled: false, local } }))
    domain.updateSettings(loadHostRoutingSettings(settingsPath))
    assert.throws(() => ingestLocalSource(domain, input))
    writeFileSync(settingsPath, JSON.stringify({ sources: { enabled: true, local: [{ ...local[0], allowedAuthors: [] }] } }))
    assert.throws(() => loadHostRoutingSettings(settingsPath), /sources.local/)
  } finally { domain.close() }
})

test('离线事件按实例、账号和工作区隔离，重启后仍去重，订阅、退订和回滚按实际工单生效', async () => {
  const { settings, input, root, workspace, local } = fixture()
  const another = join(root, 'other')
  mkdirSync(another)
  const variants = [{ instance: 'other.invalid' }, { account: 'other' }, { workspace: another }]
  const options = { dbPath: join(root, 'test.sqlite'), settings: { ...settings,
    sources: { ...settings.sources!, local: [...local, ...variants.map(v => ({ ...local[0]!, ...v }))] } } }
  let d = new Domain(options)
  try {
    const initial = ingestLocalSource(d, input)!
    for (const patch of variants) {
      const sibling = ingestLocalSource(d, { ...input, ...patch })!
      assert.notEqual(sibling.threadKey, initial.threadKey)
      assert.notEqual(sibling.eventRef, initial.eventRef)
    }
    assert.throws(() => ingestLocalSource(d, { source: 'local', thread: initial.thread, text: 'wrong' }))
    d.close()
    d = new Domain(options)
    const again = ingestLocalSource(d, input)!
    assert.equal(again.eventRef, initial.eventRef)
    assert.equal(again.route, 'duplicate')
    assert.throws(() => ingestLocalSource(d, { ...input, text: 'changed' }), /冲突/)
    const readonly = { role: 'worker', mode: 'live_read', title: 'check', instructions: 'check' } as const
    const [a, b, writer] = d.submit({ opId: 'tickets', workspace, message: 'verify',
      tasks: [readonly, readonly, { ...readonly, mode: 'write' }] })
    for (const { id } of [a!, b!]) d.subscribeThread({ opId: 'add-' + id, thread: initial.thread, ticketId: id })
    const follow = { ...input, eventId: '2', text: 'extra' }
    assert.deepEqual(ingestLocalSource(d, follow)!.fanoutTicketIds, [a!.id, b!.id])
    assert.deepEqual(ingestLocalSource(d, follow)!.fanoutTicketIds, [])
    d.unsubscribeThread({ opId: 'withdraw', thread: initial.thread, ticketId: b!.id })
    assert.deepEqual(ingestLocalSource(d, { ...follow, eventId: '3' })!.fanoutTicketIds, [a!.id])
    assert.equal(d.pendingInputs(a!.id).filter(item => item.text.includes('extra')).length, 2)
    assert.equal(d.pendingInputs(b!.id).filter(item => item.text.includes('extra')).length, 1)
    d.subscribeThread({ opId: 'write', ticketId: writer!.id, thread: initial.thread })
    const restricted = { ...input, eventId: '4', text: 'forbidden' }
    assert.throws(() => ingestLocalSource(d, restricted), /只读/)
    for (const t of [a!, writer!]) assert.equal(d.pendingInputs(t.id).some(item => item.text.includes('forbidden')), false)
    d.unsubscribeThread({ opId: 'remove', thread: initial.thread, ticketId: writer!.id })
    assert.deepEqual(ingestLocalSource(d, restricted)!.fanoutTicketIds, [a!.id])
  } finally { d.close() }
})

test('日程按带时区的区间检测冲突，相邻不冲突，撤销后拒绝迟到更新，草稿只在本地返回', () => {
  const { settings, input } = fixture()
  const d = new Domain({ dbPath: ':memory:', settings })
  try {
    const meeting = { ...input, source: 'calendar', startsAt: '2027-01-01T09:00:00+08:00', endsAt: '2027-01-01T10:00:00+08:00' }
    for (const startsAt of ['2027-01-01T01:00:00', '2026-02-30T01:00:00Z', '2027-01-01T02:00:00Z']) {
      assert.throws(() => ingestLocalSource(d, { ...meeting, startsAt }))
    }
    const first = ingestLocalSource(d, meeting)!
    assert.deepEqual(first.conflicts, [])
    const other = { ...meeting, eventId: '2', thread: 'another', startsAt: '2027-01-01T01:55:00Z', endsAt: '2027-01-01T02:15:00Z' }
    const overlap = ingestLocalSource(d, other)!
    assert.deepEqual(overlap.conflicts, [first.eventRef])
    assert.equal(overlap.draft?.delivery, 'local_only')
    assert.match(overlap.draft!.body, /改期/)
    assert.deepEqual(ingestLocalSource(d, other)!.draft, overlap.draft)
    const adjacent = { ...other, thread: 'later', eventId: '3', startsAt: other.endsAt, endsAt: '2027-01-01T02:25:00Z' }
    assert.deepEqual(ingestLocalSource(d, adjacent)!.conflicts, [])
    ingestLocalSource(d, { ...input, source: 'calendar', eventId: '4', sequence: 2, cancelled: true })
    assert.throws(() => ingestLocalSource(d, { ...meeting, eventId: '5', sequence: 1 }), /版本/)
    assert.equal(ingestLocalSource(d, meeting)!.draft, undefined)
    assert.deepEqual(ingestLocalSource(d, other)!.conflicts, [])
    assert.deepEqual(ingestLocalSource(d, { ...meeting, eventId: '6', thread: 'free', endsAt: other.startsAt })!.conflicts, [])
    assert.equal(d.store.listOutbox().length, 0)
  } finally { d.close() }
})

test('群聊和邮件的本地草稿须引用同一事件的只读结果，生成时不触发再次派单或外发', async () => {
  const { input, settings, workspace } = fixture()
  const d = new Domain({ dbPath: ':memory:', settings })
  const a = new InMemoryExecutorAdapter()
  try {
    for (const source of ['chat', 'email']) {
      const raw = { ...input, source }
      const receipt = ingestLocalSource(d, raw)!
      const [ticket] = d.submit({
        opId: 'draft-' + source, workspace, eventRef: receipt.eventRef, message: 'review',
        tasks: [{ title: '评估事项', instructions: '核实', role: 'reviewer', mode: 'live_read' }],
      })
      const request = { ...raw, draftFor: ticket!.id }
      assert.throws(() => ingestLocalSource(d, request), /关联/)
      await d.dispatchTick({ memory: a })
      const t = d.get(ticket!.id)!
      a.markExited(t.assignmentId!)
      await d.complete(t.id, { assignmentId: t.assignmentId!, generation: t.generation, requirementsVersion: 1,
        accepted: true, summary: '已核实' + '正文'.repeat(90) }, a)
      const count = d.store.listOutbox().length
      const result = ingestLocalSource(d, request)!
      assert.equal(result.route, 'duplicate')
      assert.equal(result.draft?.reportRef, d.get(t.id)!.refs.report)
      assert.equal(result.draft?.delivery, 'local_only')
      assert.match(result.draft!.body, /已核实/)
      if (source === 'chat') assert.ok(result.draft!.body.length <= 100)
      else {
        assert.match(result.draft!.body, /评估事项/)
        assert.ok(result.draft!.body.includes(receipt.eventRef))
        assert.throws(() => ingestLocalSource(d, { ...request, draftFor: 'T-01' }), /关联/)
      }
      assert.equal(d.store.listOutbox().length, count)
    }
    assert.equal(a.spawnCount, 2)
  } finally { d.close() }
})

test('环回 /events 验证来源配置，拒绝错账号和伪造 Thread，跨来源多订阅各投一次', async () => {
  const { root, input, settings, workspace } = fixture()
  const c = new CoordinatorServer({ paths: resolvePaths({ homeDir: join(root, 'state') }),
    settings, adapters: { memory: new InMemoryExecutorAdapter() }, port: 0, watchdogIntervalMs: null })
  const post = (data: unknown) => fetch('http://127.0.0.1:' + c.port + '/events', {
    method: 'POST', headers: { Authorization: 'Bearer ' + c.authToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
  await c.start()
  try {
    assert.equal((await post({ ...input, account: 'wrong' })).status, 400)
    assert.equal((await post({ ...input, source: 'emaill', thread: 'topic:legacy' })).status, 400)
    const threads: string[] = []
    for (const source of ['email', 'chat']) {
      const first = await post({ ...input, source })
      assert.equal(first.status, 200)
      const { thread } = await first.json() as { thread: string }
      assert.match(thread, /^offline:/)
      threads.push(thread)
      assert.equal((await post({ source: 'local', thread, workspace, text: 'forged' })).status, 400)
    }
    assert.notEqual(threads[0], threads[1])
    const [ticket] = c.domain.submit({ opId: 'ticket', workspace, threads, message: 'review',
      tasks: [{ title: 'read', instructions: 'read', role: 'worker', mode: 'live_read' }] })
    for (const source of ['email', 'chat']) {
      const second = { ...input, source, eventId: '2' }
      assert.deepEqual((await (await post(second)).json() as { fanoutTicketIds: string[] }).fanoutTicketIds, [ticket!.id])
      assert.equal((await (await post(second)).json() as { route: string }).route, 'duplicate')
      assert.equal((await post({ ...second, text: 'new' })).status, 400)
    }
    assert.equal(c.domain.listSummaries({ all: true }).length, 1)
  } finally { await c.stop() }
})

test('真实 CLI 文件导入与标准输入重放同一邮件，确认已完成的工单只生成草稿', async () => {
  const { root, input, settings, workspace } = fixture()
  const a = new InMemoryExecutorAdapter()
  const c = new CoordinatorServer({ paths: resolvePaths({ homeDir: join(root, 'state') }),
    settings, adapters: { memory: a }, port: 0, watchdogIntervalMs: null })
  const run = (path: string, payload?: unknown) => new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, ['bin/super-agent.mjs', 'event', '--input', path,
      '--home', c.paths.homeDir], { timeout: 10000, encoding: 'utf8' },
      (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin!.end(JSON.stringify(payload))
  })
  await c.start()
  try {
    const path = join(root, 'email.json')
    const mail = { ...input, source: 'email' }
    writeFileSync(path, JSON.stringify(mail))
    const receipt = JSON.parse(await run(path))
    assert.equal(receipt.route, 'slow_path_router')
    const [ticket] = c.domain.submit({ opId: 'verify', workspace, eventRef: receipt.eventRef, message: 'read',
      tasks: [{ title: '核对订单', instructions: '确认金额', role: 'reviewer', mode: 'live_read' }] })
    await c.runDispatchTick()
    const t = c.domain.get(ticket!.id)!
    a.markExited(t.assignmentId!)
    await c.domain.complete(t.id, { assignmentId: t.assignmentId!, generation: t.generation, requirementsVersion: 1,
      accepted: true, summary: '金额一致' }, a)
    const replay = JSON.parse(await run('-', { ...mail, draftFor: t.id }))
    assert.equal(replay.eventRef, receipt.eventRef)
    assert.equal(replay.route, 'duplicate')
    assert.equal(replay.draft.delivery, 'local_only')
    assert.match(replay.draft.body, /金额一致/)
    assert.equal(replay.draft.reportRef, c.domain.get(t.id)!.refs.report)
    assert.equal(a.spawnCount, 1)
  } finally { await c.stop() }
})
