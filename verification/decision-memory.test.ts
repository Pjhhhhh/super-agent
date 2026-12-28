import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { callDecisionMemory } from '../src/decision-memory.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import { withFeatures } from './test-features.ts'

const channel = { surface: 'codex-cli' as const, clientSessionId: 'one' }
const topic = '本地验收'
const record = { action: 'record', topic, opId: 'record-1', sourceRef: 'T-01', text: '先跑单测' }
const submit = (domain: Domain, workspace: string) => domain.submit({
  opId: 'submit', workspace, channel, message: '核对验收',
  tasks: [{ title: '验收', role: 'worker', mode: 'live_read', instructions: '核对验收' }],
})

test('跨月重启后召回修正版本，从首次失败与复验来源逐跳回查，撤回和过期均不回退到旧版', async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'decision-')))
  const dbPath = join(workspace, 'state.sqlite')
  const scope = { channel, workspace }
  let now = Date.parse('2026-12-01T01:02:03Z')
  const clock = () => new Date(now).toISOString()
  let domain = new Domain({ dbPath, clock })
  const call = (args: Record<string, unknown>) => callDecisionMemory(domain, scope, args, now).structuredContent
  const read = (args: Record<string, unknown>) => {
    const response = call({ action: 'recall', ...args })
    assert.ok('items' in response)
    return response.items
  }
  try {
    submit(domain, workspace)
    const adapter = new InMemoryExecutorAdapter()
    const finish = async (passed: boolean) => {
      domain.setLandingGate(async () => ({ passed }))
      await domain.dispatchTick({ memory: adapter })
      const t = domain.get('T-01')!
      adapter.markExited(t.assignmentId!)
      return domain.complete(t.id, { assignmentId: t.assignmentId!, generation: t.generation,
        requirementsVersion: 1, accepted: true, summary: passed ? '复验成功' : '首次失败' }, adapter)
    }
    const first = await finish(false)
    assert.equal(first.status, 'queued')
    const initial = { ...record, sourceRef: first.refs.report, expiresAt: '2027-03-01T00:00:00Z' }
    assert.deepEqual(call(initial), { topic, revision: 1, replayed: false })
    const last = await finish(true)
    assert.equal(last.status, 'completed')
    const amendment = { action: 'correct', expectedRevision: 1, opId: 'edit-1', topic,
      sourceRef: last.refs.report, text: '先跑隔离回归' }
    assert.deepEqual(call(amendment), { topic, revision: 2, replayed: false })
    assert.deepEqual(call(initial), { topic, revision: 1, replayed: true })
    assert.throws(() => call({ ...amendment, opId: 'edit-2' }), /版本冲突/)
    assert.throws(() => call({ ...amendment, text: '其他决定' }), /opId/)
    domain.close()
    now = Date.parse('2027-02-01T01:02:03Z')
    domain = new Domain({ dbPath, clock })
    assert.equal(domain.list().length, 0)
    assert.deepEqual(read({ query: '隔离' }).map(item => item.text), ['先跑隔离回归'])
    assert.deepEqual(read({ query: '单测' }), [])
    const history = read({ topic, action: 'history' })
    assert.deepEqual(history.map(entry => entry.source.ref), [last.refs.report, first.refs.report])
    assert.deepEqual(history.map(entry => entry.state), ['active', 'superseded'])
    assert.deepEqual(read({ topic, action: 'history', offset: 1, limit: 1 }), [history[1]])
    const page = (ref: string) => {
      assert.ok(domain.canReadReference(ref, workspace, channel), ref)
      return domain.read(ref)!.items as { kind: string, ref?: string, threadRefs?: string[] }[]
    }
    for (const { source } of history) {
      assert.ok(page(source.triggerRef!)[0]?.threadRefs?.includes(source.threadRef))
      assert.ok(page(source.threadRef).some(item => item.ref === source.ticketRef))
      assert.ok(page(source.ticketRef!).some(item => item.ref === source.assignmentRef))
      assert.ok(page(source.assignmentRef!).some(item => item.ref === source.ref))
      assert.equal(page(source.ref)[0]?.kind, 'report')
    }
    now = Date.parse('2027-03-01T00:00:00Z')
    assert.equal(read({ topic, action: 'history' })[0]?.state, 'expired')
    assert.deepEqual(read({ topic }), [])
    assert.throws(() => call({ ...amendment, expectedRevision: 2, opId: 'later' }), /有效期/)
    assert.throws(() => call({ ...amendment, opId: 'bad', expiresAt: '2027-02-30T00:00:00Z' }), /UTC/)
    call({ ...amendment, expectedRevision: 2, opId: 'later', expiresAt: '2027-04-01T00:00:00Z' })
    assert.equal(read({ topic }).length, 1)
    call({ action: 'revoke', expectedRevision: 3, opId: 'revoke', topic, sourceRef: last.refs.assignment })
    assert.deepEqual(read({}), [])
    assert.deepEqual(read({ topic, action: 'history' }).map(entry => entry.revision), [4, 3, 2, 1])
    assert.equal(read({ topic, action: 'history' })[0]?.state, 'revoked')
    assert.throws(() => call({ ...record, opId: 'new' }), /版本冲突/)
  } finally {
    domain.close()
    unlinkSync(dbPath)
    rmdirSync(workspace)
  }
})

test('长期决定使用服务端账号和实际目录，拒绝跨会话来源及伪造身份', () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'scope-')))
  const alias = join(workspace, 'alias')
  const domain = new Domain({ dbPath: ':memory:' })
  const scope = { channel, workspace, principalId: 'account-one' }
  const other = { ...channel, clientSessionId: 'two' }
  try {
    symlinkSync(workspace, alias)
    submit(domain, workspace)
    callDecisionMemory(domain, scope, record)
    const read = (overrides: Partial<typeof scope>) =>
      callDecisionMemory(domain, { ...scope, ...overrides }, { action: 'recall' }).structuredContent
    assert.deepEqual(read({ principalId: 'account-two' }), { items: [], nextOffset: null })
    assert.deepEqual(read({ principalId: undefined }), { items: [], nextOffset: null })
    assert.deepEqual(read({ workspace: alias, channel: other }), read({}))
    assert.throws(() => callDecisionMemory(domain, { ...scope, channel: other }, record), /来源/)
    assert.throws(() => callDecisionMemory(domain, scope, { ...record, principalId: 'two' }), /参数/)
    assert.throws(() => callDecisionMemory(domain, { channel, workspace: 'sa:no-workspace' }, record), /工作目录/)
  } finally {
    domain.close()
    unlinkSync(alias)
    rmdirSync(workspace)
  }
})

test('真实 HTTP MCP 只允许已绑定前台在原工作区写入与召回，换窗、换目录或多路复用均不泄漏', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-memory-')))
  const other = join(root, 'workspace')
  mkdirSync(other)
  const paths = { ...resolvePaths({ homeDir: root }), dbPath: ':memory:' }
  const server = new CoordinatorServer({ paths, settings: withFeatures(['decisionMemory']), adapters: {},
    port: 0, watchdogIntervalMs: null })
  try {
    await server.start()
    submit(server.domain, root)
    const post = (headers: Record<string, string>, method: string, params: object) => fetch(server.mcpUrl, {
      method: 'POST', headers: { Authorization: 'Bearer ' + server.authToken, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const open = async (headers: Record<string, string> = {}, bind = true) => {
      const init = await post(bind ? { 'x-super-agent-surface': channel.surface, 'x-super-agent-workspace': root,
        'x-super-agent-client-session': channel.clientSessionId, ...headers } : {}, 'initialize', {})
      const sid = init.headers.get('mcp-session-id')!
      assert.ok(sid)
      return async (args: object) => {
        const reply = await post({ 'Mcp-Session-Id': sid }, 'tools/call', { name: 'sa_memory', arguments: args })
        return reply.json() as Promise<{ error?: object, result?: { structuredContent: { revision?: number, items?: unknown[] } } }>
      }
    }
    const own = await open()
    assert.equal((await own(record)).result?.structuredContent.revision, 1)
    assert.match(JSON.stringify(await own({ action: 'recall' })), /先跑单测/)
    const others: Record<string, string>[] = [{ 'x-super-agent-client-session': 'two' },
      { 'x-super-agent-workspace': other }, { 'x-super-agent-surface': 'agy-app' }]
    for (const otherScope of others) {
      const caller = await open(otherScope)
      assert.deepEqual((await caller({ action: 'history', topic })).result?.structuredContent.items, [])
      assert.ok((await caller(record)).error)
      assert.ok((await caller({ action: 'recall', workspace: root })).error)
    }
    for (const caller of [await open({ 'x-super-agent-multiplexed': '1' }), await open({}, false)]) {
      assert.ok((await caller({ action: 'recall' })).error)
    }
    assert.equal(server.domain.list().length, 1)
  } finally {
    await server.stop()
    for (const file of [paths.authTokenPath, paths.adminTokenPath, paths.autoRoutePolicyPath, paths.workerSessionsPath]) {
      if (existsSync(file)) unlinkSync(file)
    }
    for (const dir of [paths.adminDir, paths.workerClaimsDir, paths.workerTokenDir, paths.leaseDir, paths.worktreeDir,
      paths.logDir, paths.emptyWorkspaceDir, paths.socketDir, other, root]) rmdirSync(dir)
  }
})
