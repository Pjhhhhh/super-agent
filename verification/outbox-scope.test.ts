import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmdirSync, unlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerResponse } from 'node:http'
import test from 'node:test'
import { OutboxRelay, type RelaySessionLike } from '../src/outbox-relay.ts'
import { Store } from '../src/store.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { resolvePaths } from '../src/paths.ts'

const channel = { surface: 'agy-app', clientSessionId: 'same-window' } as const

function isolated(fn: (relay: OutboxRelay, store: Store, sessions: RelaySessionLike[]) => void) {
  const store = new Store(':memory:')
  const sessions: RelaySessionLike[] = []
  const relay = new OutboxRelay({ store, listSessions: () => sessions, coalesceMs: 10, notificationsEnabled: false })
  try { fn(relay, store, sessions) } finally { relay.stop(); store.db.close() }
}

function enqueue(store: Store, id: string, workspace: string) {
  store.enqueueOutbox({
    id, channel: { source: 'local:agy-app', thread: channel.clientSessionId, address: { ...channel, workspace } },
    kind: 'notice', text: 'notice ' + id,
  }, true)
}

function session(workspace: string, write: (data: string, done: (error?: Error) => void) => boolean) {
  const client = Object.assign(new EventEmitter(), { write, destroy() {} }) as unknown as ServerResponse
  return { channel, defaultWorkspace: workspace, sseClients: new Set([client]) }
}

test('C/09 SSE 写出失败后原编号仍可经心跳取回', () => isolated((relay, store) => {
  enqueue(store, 'lost', '/A')
  let attempts = 0
  relay.flushPendingForSession(session('/A', () => { attempts++; throw new Error('disconnect') }))
  assert.equal(attempts, 1)
  assert.equal(store.outbox.status('lost'), 'pending')
  const rows = relay.consumeForHeartbeat(channel.surface, channel.clientSessionId, new Map(), '/A', 'explicit')
  assert.deepEqual(rows.map(item => item.id), ['lost'])
}))

test('C/10 同名会话心跳不领取其他工作区和无目录通知', () => isolated((relay, store) => {
  enqueue(store, 'a', '/A')
  enqueue(store, 'b', '/B')
  enqueue(store, 'unbound', 'sa:no-workspace')
  const rows = relay.consumeForHeartbeat(channel.surface, channel.clientSessionId, new Map(), '/B', 'explicit')
  assert.deepEqual(rows.map(item => item.id), ['b'])
  assert.equal(store.outbox.status('a'), 'pending')
  assert.equal(store.outbox.status('unbound'), 'pending')
}))

test('C/09 显式 SSE 断线重投保留逻辑编号，过期和跨工作区确认无效', () => isolated((relay, store) => {
  enqueue(store, 'one', '/A')
  let done!: (error?: Error) => void
  const frames: { ackId: string, items: {id:string}[] }[] = []
  const subscriber = () => ({
    ...session('/A', (data, callback) => {
      const frame = JSON.parse(data.split('data: ')[1]!)
      frames.push(frame.params.data)
      done = callback
      return true
    }),
    requireOutboxAck: true,
  })
  const first = subscriber()
  relay.flushPendingForSession(first)
  done()
  assert.equal(store.outbox.status('one'), 'pending')
  assert.ok(frames[0]!.ackId)
  const client = [...first.sseClients][0]!
  client.emit('close')
  relay.flushPendingForSession(subscriber())
  done()
  assert.deepEqual(frames.map(x => x.items[0]?.id), ['one', 'one'])
  const stale = frames[0]!.ackId
  const current = frames[1]!.ackId
  assert.notEqual(current, stale)
  assert.equal(relay.acknowledge(channel.surface, channel.clientSessionId, '/A', [stale]), 0)
  assert.equal(relay.acknowledge(channel.surface, channel.clientSessionId, '/B', [current]), 0)
  assert.equal(relay.acknowledge(channel.surface, 'other', '/A', [current]), 0)
  assert.equal(relay.acknowledge('codex-cli', channel.clientSessionId, '/A', [current]), 0)
  assert.equal(store.outbox.status('one'), 'pending')
  assert.equal(relay.acknowledge(channel.surface, channel.clientSessionId, '/A', [current, current]), 1)
  assert.equal(store.outbox.status('one'), 'sent')
}))

test('C/10 同名 SSE 只投匹配目录，传输结束前心跳不能重复领取', () => isolated((relay, store, sessions) => {
  const observed: string[] = []
  let finish!: (error?: Error) => void
  sessions.push(session('/A', () => { observed.push('wrong'); return true }))
  sessions.push(session('/B', (data, done) => { observed.push(data); finish = done; return true }))
  enqueue(store, 'onlyB', '/B')
  relay.drainOutbox()
  assert.equal(observed.length, 1)
  assert.match(observed[0]!, /onlyB/)
  assert.equal(store.outbox.status('onlyB'), 'pending')
  assert.equal(relay.consumeForHeartbeat(channel.surface, channel.clientSessionId, new Map(), '/B').length, 0)
  finish()
  assert.equal(store.outbox.status('onlyB'), 'sent')
}))

test('C/09 心跳按投递批次确认，回投期间被撤回的消息不再标为已发', () => isolated((relay, store) => {
  const ids = Array.from({ length: 10 }, (_, i) => 'event-' + i)
  for (const id of ids) enqueue(store, id, '/A')
  const take = () => relay.consumeForHeartbeat(channel.surface, channel.clientSessionId, new Map(), '/A', 'explicit')
  const [batch] = take()
  assert.deepEqual(batch?.ids, ids)
  assert.equal(store.listOutbox('pending').length, 10)
  store.outbox.withdraw(ids[0]!)
  enqueue(store, 'new', '/A')
  assert.equal(relay.acknowledge(channel.surface, channel.clientSessionId, '/A', [batch!.ackId]), 9)
  assert.equal(store.outbox.status(ids[0]!), 'dropped')
  assert.deepEqual(take().map(x => x.id), ['new'])
}))


test('C/09 HTTP 客户端显式确认 SSE 前必须留存回执，跨目录确认不生效', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ob-')))
  const paths = { ...resolvePaths({ homeDir: root }), dbPath: ':memory:' }
  const server = new CoordinatorServer({
    paths, settings: DEFAULT_HOST_ROUTING_SETTINGS, port: 0,
    adapters: {}, watchdogIntervalMs: null,
  })
  try {
    const port = await server.start()
    const auth = { Authorization: 'Bearer ' + server.authToken }
    const post = (path: string, body: object, headers: Record<string, string> = {}) => fetch(
      'http://127.0.0.1:' + port + path,
      { method: 'POST', body: JSON.stringify(body), headers: { ...auth, 'Content-Type': 'application/json', ...headers } },
    )
    const init = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, {
      'x-super-agent-outbox-ack': '1', 'x-super-agent-workspace': root,
      'x-super-agent-surface': channel.surface, 'x-super-agent-client-session': channel.clientSessionId,
    })
    assert.equal(init.status, 200)
    const sid = init.headers.get('mcp-session-id')!
    const store = server.domain.store
    enqueue(store, 'in-scope', root)
    enqueue(store, 'other', join(root, 'repo'))
    const res = await fetch(server.mcpUrl, { headers: { ...auth, 'Mcp-Session-Id': sid }, signal: AbortSignal.timeout(2500) })
    assert.equal(res.status, 200)
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    try {
      let frame = ''
      while (!frame.includes('data: ') || !frame.endsWith('\n\n')) {
        const { done, value } = await reader.read()
        assert.equal(done, false)
        frame += value
      }
      const data = JSON.parse(frame.split('data: ')[1]!).params.data
      assert.deepEqual(data.items.map((item: {id:string}) => item.id), ['in-scope'])
      assert.ok(data.ackId)
      assert.equal(store.listOutbox('pending').length, 2)
      const ack = async (workspace: string) => {
        const response = await post('/router/heartbeat', { ...channel, workspace, ackOutbox: [data.ackId] })
        return (await response.json() as { acknowledged: number }).acknowledged
      }
      assert.equal(await ack(join(root, 'repo')), 0)
      assert.equal(await ack(root), 1)
      assert.equal(await ack(root), 0)
      assert.equal(store.outbox.status('other'), 'pending')
    } finally {
      await reader.cancel()
    }
  } finally {
    await server.stop()
    for (const file of [paths.authTokenPath, paths.adminTokenPath, paths.autoRoutePolicyPath, paths.workerSessionsPath]) {
      if (existsSync(file)) unlinkSync(file)
    }
    for (const dir of [paths.adminDir, paths.workerClaimsDir, paths.workerTokenDir, paths.leaseDir, paths.worktreeDir, paths.logDir,
      paths.emptyWorkspaceDir, paths.socketDir, root]) rmdirSync(dir)
  }
})

test('P1-5 多 SSE 流优先投递最新重连流，非显式确认向存活流广播并确认一次', () => isolated((relay, store, sessions) => {
  enqueue(store, 'latest', '/A')
  const oldCalls: string[] = []
  const newCalls: string[] = []
  const oldClient = Object.assign(new EventEmitter(), {
    write(data: string, done: (err?: Error) => void) { oldCalls.push(data); done(); return true },
    destroy() {},
  }) as unknown as ServerResponse
  const newClient = Object.assign(new EventEmitter(), {
    write(data: string, done: (err?: Error) => void) { newCalls.push(data); done(); return true },
    destroy() {},
  }) as unknown as ServerResponse
  sessions.push({ channel, defaultWorkspace: '/A', requireOutboxAck: true, sseClients: new Set([oldClient, newClient]) })
  relay.drainOutbox()
  assert.equal(oldCalls.length, 0)
  assert.equal(newCalls.length, 1)
  assert.equal(store.outbox.status('latest'), 'pending')

  enqueue(store, 'broadcast', '/B')
  const bOld: string[] = []
  const bNew: string[] = []
  const sB = {
    channel,
    defaultWorkspace: '/B',
    sseClients: new Set([
      Object.assign(new EventEmitter(), {
        write(data: string, done: (err?: Error) => void) { bOld.push(data); done(); return true },
        destroy() {},
      }) as unknown as ServerResponse,
      Object.assign(new EventEmitter(), {
        write(data: string, done: (err?: Error) => void) { bNew.push(data); done(); return true },
        destroy() {},
      }) as unknown as ServerResponse,
    ]),
  }
  relay.flushPendingForSession(sB)
  assert.equal(bOld.length, 1)
  assert.equal(bNew.length, 1)
  assert.equal(store.outbox.status('broadcast'), 'sent')
}))
