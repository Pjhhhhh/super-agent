import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS, type PoolKey } from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { ForegroundBusyError, listenInbox } from '../src/inbox.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import { withFeatures } from './test-features.ts'

const exec = promisify(execFile)
async function setup(t: TestContext, surface: PoolKey) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'front-')))
  const workspace = join(root, '工程 项目')
  mkdirSync(workspace)
  const adapter = new InMemoryExecutorAdapter()
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  const c = new CoordinatorServer({ paths, port: 0, settings: withFeatures(['crossSurfaceTakeover', 'agyCliSurface', 'codexSurface']),
    adapters: { memory: adapter }, coalesceMs: 10, watchdogIntervalMs: null })
  await c.start()
  t.after(() => c.stop())
  const { domain } = c
  const base = 'http://127.0.0.1:' + c.port
  const post = async (path: string, body: object, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer ' + c.authToken, ...headers,
    }, body: JSON.stringify(body) })
    const data = await res.json() as any
    if (!res.ok) throw new Error(data.error)
    return { data, sid: res.headers.get('mcp-session-id')! }
  }
  const heartbeat = async (clientSessionId: string, opts: object = {}) =>
    (await post('/router/heartbeat', { surface, clientSessionId, workspace,
      status: 'active', requireOutboxAck: true, ...opts })).data
  const cli = async (command: string, session: string, ...args: string[]) =>
    (await exec(resolve('bin/super-agent.mjs'), [command, ...args, '--surface', surface, '--session', session,
      '--workspace', workspace, '--home', paths.homeDir], { timeout: 5000 })).stdout
  const control = async (session: string, action: string, revision: number) => {
    const { sid } = await post('/mcp', { jsonrpc: '2.0', method: 'initialize', id: 1 }, {
      'x-super-agent-surface': surface, 'x-super-agent-client-session': session,
      'x-super-agent-workspace-encoded': encodeURIComponent(workspace),
    })
    return (await post('/mcp', { jsonrpc: '2.0', method: 'tools/call', id: 2, params: {
      name: 'sa_control', arguments: { id: 'T-01', action, foregroundRevision: revision },
    } }, { 'mcp-session-id': sid })).data
  }
  const submit = async (session = 'A') => {
    const [ticket] = domain.submit({ workspace, opId: 'task-' + session, message: 'read',
      channel: { surface, clientSessionId: session },
      tasks: [{ title: 'test', mode: 'live_read', role: 'worker', instructions: 'read' }] })
    await c.runDispatchTick()
    return domain.get(ticket!.id)!
  }
  const complete = async (id: string) => {
    const ticket = domain.get(id)!
    adapter.markExited(ticket.assignmentId!)
    await domain.complete(id, { assignmentId: ticket.assignmentId!, generation: ticket.generation,
      accepted: true, summary: 'result-' + id, requirementsVersion: 1 }, adapter)
    c.drainOutbox()
  }
  return { c, paths, workspace, adapter, domain, heartbeat, post, cli, control, submit, complete }
}

test('接管只转移前台，旧回执失效，同一窗口再次接管也不能使用旧控制版本', async t => {
  const { adapter, domain, submit, heartbeat, cli, control, complete } = await setup(t, 'codex-cli')
  const original = await submit()
  domain.store.enqueueOutbox({ id: 'pending', channel: {
    source: 'local:codex-cli', thread: 'A', address: { surface: 'codex-cli', clientSessionId: 'A', workspace: original.workspace },
  }, kind: 'reply', ticketId: original.coreId, text: 'in progress' }, false)
  const old = (await heartbeat('A')).deliveredOutbox.find((o: any) => o.id === 'pending')
  assert.ok(old)
  const moved = JSON.parse(await cli('takeover', 'B', original.id, '--revision', '0'))
  assert.equal(moved.foregroundRevision, 1)
  assert.equal(domain.get(original.id)?.assignmentId, original.assignmentId)
  assert.equal((await heartbeat('A', { ackOutbox: [old.ackId] })).acknowledged, 0)
  assert.equal((await heartbeat('A')).deliveredOutbox.length, 0)
  assert.match((await control('A', 'cancel', 1)).error.message, /不持有/)
  const incoming = (await heartbeat('B')).deliveredOutbox.find((o: any) => o.id === 'pending')
  assert.notEqual(incoming.ackId, old.ackId)
  await assert.rejects(cli('takeover', 'A', original.id, '--revision', '0'), /版本/)
  await cli('takeover', 'A', original.id, '--revision', '1')
  assert.equal((await heartbeat('B', { ackOutbox: [incoming.ackId] })).acknowledged, 0)
  assert.match((await control('A', 'pause', 0)).error.message, /版本/)
  await cli('takeover', 'B', original.id, '--revision', '2')
  await complete(original.id)
  const replies = (await heartbeat('B')).deliveredOutbox
  assert.ok(replies.some((o: any) => o.text === 'result-T-01'))
  assert.ok((await heartbeat('B', { ackOutbox: [replies[0].ackId] })).acknowledged >= 2)
  assert.equal((await heartbeat('A')).deliveredOutbox.length, 0)
  assert.equal(adapter.spawnCount, 1)
})

test('旧窗口不能答复原审批，新窗口只可答复当前请求', async t => {
  const { submit, cli, domain } = await setup(t, 'agy-app')
  const ticket = await submit()
  const request = domain.raiseAttention({ id: ticket.id, assignmentId: ticket.assignmentId!,
    generation: ticket.generation, kind: 'approval', prompt: 'review' })
  await cli('takeover', 'B', ticket.id, '--revision', '0')
  await assert.rejects(cli('approve', 'A', request.id, '--allow', '--revision', '1'), /不持有/)
  await assert.rejects(cli('approve', 'B', request.id, '--revision', '1'), /明确批准或拒绝/)
  await assert.rejects(cli('approve', 'B', request.id, '--allow', '--deny', '--revision', '1'), /不能同时/)
  assert.equal(domain.store.getAttention(request.id)?.status, 'pending')
  await cli('approve', 'B', request.id, '--deny', '--revision', '1')
  assert.notEqual(domain.store.getAttention(request.id)?.status, 'pending')
})

for (const surface of ['agy-app','agy-cli','codex-cli'] as const) {
  test(surface + ' 忙时合并、空闲后主动回投，重开可补收', async t => {
    const { cli, heartbeat, submit, complete, domain } = await setup(t, surface)
    await heartbeat('A')
    const ticket = await submit()
    await complete(ticket.id)
    let printed = false
    const pending = cli('inbox', 'A', '--once').then(text => { printed = true; return text })
    await delay(220)
    assert.equal(printed, false)
    await heartbeat('A', { status: 'idle' })
    assert.match(await pending, /^test: result-T-01/m)
    assert.equal(domain.store.listOutbox('pending').length, 0)
    const next = await submit('C')
    const live = cli('inbox', 'C', '--once')
    await delay(220)
    await complete(next.id)
    assert.match(await live, /^test: result-T-02/m)
  })
}

test('Codex Hook 只将独立明确的停单指令交给 Coordinator，原路由处于忙碌也能停单', async t => {
  const { cli, paths, workspace, submit, domain, heartbeat } = await setup(t, 'codex-cli')
  await cli('on', 'A')
  await submit()
  await heartbeat('A')
  const hook = async (prompt: string) => {
    const child = spawn(process.execPath, [resolve('bin/auto-route-hook.mjs'), '--host', 'codex',
      '--home', paths.homeDir, '--event', 'UserPromptSubmit'], { stdio: ['pipe', 'pipe', 'inherit'] })
    child.stdin.end(JSON.stringify({ session_id: 'A', cwd: workspace, prompt }))
    let out = ''
    for await (const chunk of child.stdout) out += chunk
    return JSON.parse(out).reason
  }
  await hook('如果取消 T-01 会怎样')
  assert.equal(domain.get('T-01')?.status, 'running')
  assert.match(await hook('取消 T-01'), /已提交控制/)
  assert.ok(['cancel_requested', 'cancelled'].includes(domain.get('T-01')!.status))
})

test('独立 CLI 经前台专用 socket 只向匹配的空闲 Codex 线程投递，确认原生完成后才记 sent', async t => {
  const { domain, cli, submit, complete, workspace } = await setup(t, 'codex-cli')
  const server = createServer()
  const socketDir = realpathSync(mkdtempSync(join('/tmp', 'sa-fg-')))
  const socketName = 'fg-' + randomUUID().slice(0, 8)
  const socket = join(socketDir, socketName)
  const ws = new WebSocketServer({ server })
  t.after(() => { ws.close(); server.close(); rmSync(socketDir, { recursive: true, force: true }) })
  const thread = { id: 'A', cwd: workspace, status: { type: 'active' }, turns: [] as any[] }
  let starts = 0
  ws.on('connection', client => client.on('message', data => {
    const req = JSON.parse(data.toString())
    if (req.id === undefined) return
    let result = {}
    if (req.method === 'thread/read') result = { thread }
    if (req.method === 'turn/start') {
      assert.equal(req.params.threadId, thread.id)
      assert.equal(req.params.sandboxPolicy.type, 'readOnly')
      assert.equal(req.params.sandboxPolicy.networkAccess, false)
      assert.match(req.params.input[0].text, /result-T-01/)
      assert.ok(domain.store.listOutbox('pending').length > 0)
      starts++
      const turn = { id: 'native', status: 'completed',
        items: [{ type: 'userMessage', content: req.params.input }, { type: 'agentMessage', text: 'ok' }] }
      thread.turns.push(turn)
      result = { turn }
    }
    client.send(JSON.stringify({ id: req.id, result }))
  }))
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve))
  const ticket = await submit()
  await complete(ticket.id)
  const display = (path = socket) => cli('inbox', 'A', '--once', '--codex-socket', path, '--allow-model-turn')
  await assert.rejects(display(`${socketDir}/./${socketName}`), /绝对实际路径/)
  await assert.rejects(display(), /尚未空闲/)
  assert.equal(starts, 0)
  assert.ok(domain.store.listOutbox('pending').length > 0)
  thread.status.type = 'idle'
  await display()
  assert.equal(starts, 1)
  assert.equal(domain.store.listOutbox('pending').length, 0)
})

test('R2-1: POST /events 小写 local:t-01 也须通过前台持有者与版本校验', async t => {
  const { c, cli, submit } = await setup(t, 'codex-cli')
  const ticket = await submit('A')
  await cli('takeover', 'B', ticket.id, '--revision', '0')
  const res = await fetch('http://127.0.0.1:' + c.port + '/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.authToken },
    body: JSON.stringify({
      source: 'local',
      thread: 'local:' + ticket.id.toLowerCase(),
      surface: 'codex-cli',
      clientSessionId: 'A',
      foregroundRevision: 1,
      workspace: ticket.workspace,
      text: 'stale-lower',
      human: true,
    }),
  })
  assert.equal(res.status, 400)
  const data = await res.json() as { error?: string }
  assert.match(data.error ?? '', /不持有|版本/)
})

test('R2-2: 符号链接工作区路径下 takeOverTicket 与 enqueueOutbox 仍正确迁移与路由回执', async t => {
  const { domain, submit, workspace } = await setup(t, 'codex-cli')
  const ticket = await submit('A')
  const alias = join(workspace, '..', 'ws-link-' + randomUUID().slice(0, 8))
  symlinkSync(workspace, alias)
  domain.store.enqueueOutbox({
    id: 'symlink-pending-1',
    channel: { source: 'local:codex-cli', thread: 'A', address: { surface: 'codex-cli', clientSessionId: 'A', workspace } },
    kind: 'reply',
    ticketId: ticket.coreId,
    text: 'before-takeover',
  }, false)
  const moved = domain.store.takeOverTicket(ticket.id, 'codex-cli', alias, 'B', 0)
  assert.equal(moved.revision, 1)
  assert.deepEqual(moved.moved, ['symlink-pending-1'])
  domain.store.enqueueOutbox({
    id: 'symlink-after-1',
    channel: { source: 'local:codex-cli', thread: 'A', address: { surface: 'codex-cli', clientSessionId: 'A', workspace: alias } },
    kind: 'reply',
    ticketId: ticket.coreId,
    text: 'after-takeover',
  }, false)
  const pendingB = domain.store.pendingOutbox({ source: 'local:codex-cli', thread: 'B', workspace })
  assert.deepEqual(pendingB.map(m => m.id).sort(), ['symlink-after-1', 'symlink-pending-1'])
})

test('R2-3/R2-4: 常驻 inbox 遇忙时退避重试直至投递成功，且拒绝指向 Worker codex.sock', async t => {
  const { c, paths, cli, submit, complete, workspace } = await setup(t, 'codex-cli')
  const ticket = await submit('A')
  await complete(ticket.id)
  const abort = new AbortController()
  let attempts = 0
  const delivered: string[] = []
  const loop = listenInbox({
    surface: 'codex-cli',
    clientSessionId: 'A',
    workspace,
    once: false,
    signal: abort.signal,
    connect: () => ({ port: c.port, authToken: c.authToken }),
    display: async items => {
      attempts++
      if (attempts === 1) throw new ForegroundBusyError()
      delivered.push(...items.map(i => i.id))
    },
  })
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && c.domain.store.listOutbox('pending').length > 0) {
    await delay(20)
  }
  abort.abort()
  await loop
  assert.ok(attempts >= 2)
  assert.ok(delivered.length >= 1)
  assert.equal(c.domain.store.listOutbox('pending').length, 0)
  const workerSockServer = createServer()
  await new Promise<void>((resolve, reject) => workerSockServer.once('error', reject).listen(paths.codexSockPath, resolve))
  t.after(() => workerSockServer.close())
  await assert.rejects(cli('inbox', 'A', '--once', '--codex-socket', paths.codexSockPath), /Worker/)
})
