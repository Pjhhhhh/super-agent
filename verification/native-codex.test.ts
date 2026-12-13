/** Opt-in macOS protocol test. Only the installed Codex binary and a loopback fixture are used. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { codexInboxDisplay, listenInbox } from '../src/inbox.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { resolvePaths } from '../src/paths.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { setTimeout as delay } from 'node:timers/promises'

type Message = {
  id?: number
  method?: string
  error?: { message: string }
  result?: object
  params?: { threadId?: string; turn?: Turn }
}
type Turn = { id: string; status: string; items: { type: string; text?: string }[] }

const binary = process.env.SA_NATIVE_CODEX_BIN

test('本机 Codex 原生协议：空闲起轮、忙时追加与中断、同线程读取结果', {
  timeout: 35_000, skip: !binary || process.platform !== 'darwin',
}, async t => {
  const bin = realpathSync(binary!)
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-native-')))
  const codexHome = join(root, '.codex')
  const cwd = join(root, 'project')
  const scratch = join(root, 'tmp')
  mkdirSync(scratch)
  mkdirSync(codexHome)
  mkdirSync(cwd)
  mkdirSync(join(cwd, '.git'))
  const rejected: string[] = []
  const requests: string[] = []
  const waiting = Promise.withResolvers<void>()
  const steeredRequest = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.method !== 'POST' || req.headers.authorization) {
      rejected.push(req.method + ' ' + req.url?.split('?')[0])
      res.writeHead(400).end()
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    requests.push(body)
    const id = 'msg_' + requests.length
    const send = (type: string, values: object) => res.write('event: ' + type + '\ndata: ' +
      JSON.stringify({ type, ...values }) + '\n\n')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const response = { id: 'resp_' + id, model: 'gpt-5.2' }
    send('response.created', { response })
    if (requests.length === 2) {
      waiting.resolve()
      return
    }
    if (requests.length === 3) {
      steeredRequest.resolve()
      return
    }
    const text = 'fixture-result-' + requests.length
    const item = { type: 'message', id, role: 'assistant', phase: 'final_answer' }
    send('response.output_item.added', { output_index: 0, item: { ...item, content: [] } })
    send('response.output_text.delta', { item_id: id, output_index: 0, content_index: 0, delta: text })
    send('response.output_item.done', {
      output_index: 0, item: { ...item, content: [{ type: 'output_text', text }] },
    })
    send('response.completed', { response: { ...response, status: 'completed' } })
    res.end()
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  const config = [
    'model = "gpt-5.2"', 'model_provider = "fixture"', 'cli_auth_credentials_store = "file"',
    'check_for_update_on_startup = false', '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
    '[model_providers.fixture]', 'name = "Local fixture"', 'wire_api = "responses"',
    'base_url = "http://127.0.0.1:' + port + '/v1"', 'request_max_retries = 0', 'stream_max_retries = 0',
  ].join('\n')
  writeFileSync(join(codexHome, 'config.toml'), config, { flag: 'wx', mode: 0o600 })
  const profile = [
    '(version 1)', '(allow default)', '(deny process-fork)', '(deny network*)',
    '(allow network-outbound (remote ip "localhost:' + port + '"))',
    '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc"))',
    '(deny file-read-data (subpath "/Users"))',
    '(allow file-read-data (literal ' + JSON.stringify(bin) + ') (subpath ' + JSON.stringify(root) + '))',
    '(deny file-write*)',
    '(allow file-write* (subpath ' + JSON.stringify(root) + ') (literal "/dev/null"))',
  ].join('\n')
  async function launch() {
    const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, bin, 'app-server', '--listen', 'stdio://'], {
      cwd, env: { HOME: root, CODEX_HOME: codexHome, TMPDIR: scratch, TMP: scratch, TEMP: scratch,
        PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
        ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost', OTEL_SDK_DISABLED: 'true', GIT_CEILING_DIRECTORIES: root },
      stdio: 'pipe',
    })
    const closed = once(child, 'close')
    let stderr = ''
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-3600) })
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode) return
      child.stdin.end()
      await Promise.race([closed, delay(1500, undefined, { ref: false })])
      if (child.exitCode === null && !child.signalCode) child.kill()
      await closed
    }
    t.after(stop)
    const events: Message[] = []
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => events.push(JSON.parse(line)))
    async function receive(label: string, match: (event: Message) => boolean) {
      const end = Date.now() + 6000
      while (Date.now() < end) {
        const found = events.find(match)
        if (found) return found
        const failure = events.find(e => e.method === 'error')
        if (failure) throw new Error('本机协议报告失败，已接收 ' + requests.length + ' 次本地请求')
        if (child.exitCode !== null || child.signalCode) break
        await delay(15)
      }
      throw new Error(label + ' 未收到预期消息，模型请求次数 ' + requests.length + ' ' + stderr + JSON.stringify({ rejected, events: events.map(e => e.method).filter(Boolean) }))
    }
    let next = 0
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n')
    async function request<T>(method: string, params: object): Promise<T> {
      const id = ++next
      send({ method, params, id })
      const event = await receive(method, m => m.id === id)
      if (event.error) throw new Error(method + ' ' + event.error.message)
      return event.result as T
    }
    const init = await request<{ codexHome: string; userAgent: string }>('initialize', {
      clientInfo: { name: 'sa-isolated', title: 'Isolated Test', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    })
    assert.equal(init.codexHome, codexHome)
    send({ method: 'initialized' })
    return { stop, receive, request }
  }
  const firstServer = await launch()
  const { receive, request } = firstServer
  const created = await request<{ thread: { id: string }; modelProvider: string }>('thread/start', {
    cwd, sandbox: 'read-only', approvalPolicy: 'never', modelProvider: 'fixture',
  })
  assert.equal(created.modelProvider, 'fixture')
  const threadId = created.thread.id
  assert.ok(threadId)
  const input = (text: string) => [{ type: 'text', text, text_elements: [] }]
  const start = async (text: string) => (await request<{ turn: Turn }>('turn/start', {
    threadId, cwd, input: input(text), sandboxPolicy: { type: 'readOnly', networkAccess: false },
  })).turn.id
  const terminal = async (turnId: string) => (await receive('turn/completed', event =>
    event.method === 'turn/completed' && event.params?.threadId === threadId && event.params.turn?.id === turnId
  )).params!.turn!
  const first = await start('T-01 accepted')
  assert.equal((await terminal(first)).status, 'completed')
  const busy = await start('long running')
  await Promise.race([waiting.promise, delay(4000, undefined, { ref: false })])
  assert.equal(requests.length, 2)
  const steered = await request<{ turnId: string }>('turn/steer', {
    threadId, expectedTurnId: busy, input: input('T-02 received'),
  })
  assert.equal(steered.turnId, busy)
  await Promise.race([steeredRequest.promise, delay(4000, undefined, { ref: false })])
  assert.ok(requests[2]?.includes('T-02 received'))
  await request('turn/interrupt', { threadId, turnId: busy })
  assert.equal((await terminal(busy)).status, 'interrupted')
  const nextTurn = await start('T-01 completed')
  assert.equal((await terminal(nextTurn)).status, 'completed')
  const { thread } = await request<{ thread: { id: string; turns: Turn[] } }>('thread/read', {
    threadId, includeTurns: true,
  })
  assert.equal(thread.id, threadId)
  assert.deepEqual(thread.turns.map(turn => turn.id), [first, busy, nextTurn])
  assert.deepEqual(thread.turns.map(turn => turn.status), ['completed', 'interrupted', 'completed'])
  assert.ok(thread.turns[2]!.items.some(i => i.type === 'agentMessage' && i.text === 'fixture-result-4'))
  assert.ok(requests[3]?.includes('T-01 completed'))
  assert.equal(requests.length, 4)

  await firstServer.stop()
  const resumedServer = await launch()
  const resumed = await resumedServer.request<{ thread: { id: string; turns: Turn[] } }>('thread/resume', {
    threadId, cwd, sandbox: 'read-only', approvalPolicy: 'never', modelProvider: 'fixture',
  })
  assert.equal(resumed.thread.id, threadId)
  assert.ok(resumed.thread.turns.some(turn => turn.id === nextTurn))
  const adapter = new InMemoryExecutorAdapter()
  const coordinator = new CoordinatorServer({ paths: resolvePaths({ homeDir: join(root, 'state') }),
    settings: DEFAULT_HOST_ROUTING_SETTINGS, adapters: { memory: adapter }, port: 0, watchdogIntervalMs: null })
  await coordinator.start()
  t.after(() => coordinator.stop())
  const { domain } = coordinator
  domain.submit({ opId: 'native', channel: { surface: 'codex-cli', clientSessionId: threadId },
    workspace: cwd, message: 'review', tasks: [{ title: 'review', mode: 'live_read', role: 'worker', instructions: 'read' }] })
  await coordinator.runDispatchTick()
  const assigned = domain.get('T-01')!
  adapter.markExited(assigned.assignmentId!)
  await domain.complete('T-01', { assignmentId: assigned.assignmentId!, generation: assigned.generation,
    requirementsVersion: 1, accepted: true, summary: 'completed after restart' }, adapter)
  let wakeId = ''
  const deliver = codexInboxDisplay({
    request: resumedServer.request,
    async waitForCompletion(thread, turnId) {
      wakeId = turnId
      const reported = await resumedServer.receive('turn/completed', event =>
        event.method === 'turn/completed' && event.params?.threadId === thread && event.params.turn?.id === turnId)
      assert.equal(reported.params?.turn?.status, 'completed')
    },
  }, threadId, cwd)
  const receipt = domain.store.listOutbox('pending').find(o => o.text === 'completed after restart')!
  assert.ok(receipt)
  const watch = () => listenInbox({ surface: 'codex-cli', clientSessionId: threadId, workspace: cwd,
    signal: AbortSignal.timeout(7000), once: true, connect: () => ({ port: coordinator.port, authToken: coordinator.authToken }),
    display: deliver })
  await watch()
  assert.equal(domain.store.outbox.status(receipt.id), 'sent')
  await deliver([{ id: receipt.id, text: receipt.text, ticketId: 'T-01', kind: 'reply' }])
  const recovered = await resumedServer.request<{ thread: { id: string; turns: Turn[] } }>('thread/read', {
    threadId, includeTurns: true,
  })
  assert.equal(recovered.thread.id, threadId)
  assert.equal(recovered.thread.turns.at(-1)?.id, wakeId)
  assert.ok(recovered.thread.turns.at(-1)?.items.some(i => i.type === 'agentMessage' && i.text === 'fixture-result-5'))
  assert.ok(requests[4]?.includes('completed after restart'))
  assert.equal(requests.length, 5)
  assert.deepEqual(rejected, [])
})
