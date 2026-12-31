/** @author Pjh */
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import vm from 'node:vm'
import { EventStreamServer, type StreamFrame } from '../src/event-stream.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { ensurePaths, resolvePaths } from '../src/paths.ts'
import { withFeatures, writeFeaturesSettings } from './test-features.ts'
import {
  buildTakeoverCommand,
  formatStatusBoard,
  formatTokenUsage,
  formatWorkspaceLabel,
  launchRexObserver,
  runWatchObserver,
  type BoardSnapshot,
} from '../src/rex-observer.ts'
import { aggregateTokenUsage, parseTokenUsage } from '../src/contracts.ts'

const execFile = promisify(execFileCb)
const NO_WORKSPACE = 'sa:no-workspace'
const PANEL_URI = 'ui://super-agent/panel.html'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'super-agent-t07-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolveFn => setTimeout(resolveFn, ms))
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等待超时: ${label}`)
    await sleep(15)
  }
}

interface McpClient {
  readonly sessionId: string
  request(method: string, params?: Record<string, unknown>): Promise<{ result?: any; error?: { message: string } }>
  call(name: string, args?: Record<string, unknown>): Promise<any>
}

async function openMcpClient(
  coordinator: CoordinatorServer,
  headers: Record<string, string> = {},
): Promise<McpClient> {
  const url = `http://127.0.0.1:${coordinator.port}/mcp`
  const base = { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` }
  const init = await fetch(url, {
    method: 'POST',
    headers: { ...base, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(init.status, 200)
  const sessionId = init.headers.get('mcp-session-id')!
  let seq = 1
  const request: McpClient['request'] = async (method, params = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...base, 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
    })
    return await res.json() as { result?: any; error?: { message: string } }
  }
  return {
    sessionId,
    request,
    call: async (name, args = {}) => {
      const payload = await request('tools/call', { name, arguments: args })
      if (payload.error) throw new Error(payload.error.message)
      return payload.result.structuredContent
    },
  }
}

async function callWorker(coordinator: CoordinatorServer, token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`http://127.0.0.1:${coordinator.port}/mcp/worker`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(res.status, 200)
  const payload = await res.json() as { result?: { structuredContent: any }; error?: { message: string } }
  assert.equal(payload.error, undefined, payload.error?.message ?? '')
  return payload.result!.structuredContent
}

function workerTokenOf(adapter: InMemoryExecutorAdapter, assignmentId: string): string {
  return readFileSync(adapter.inspectSession(assignmentId)!.ctx.workerTokenPath, 'utf8').trim()
}

interface EventsReader {
  readonly socket: Socket
  readonly frames: StreamFrame[]
  waitFor(predicate: (frame: StreamFrame) => boolean, label: string): Promise<StreamFrame>
}

async function openEventsReader(socketPath: string): Promise<EventsReader> {
  const socket = connect(socketPath)
  await new Promise<void>((resolveFn, reject) => {
    socket.once('connect', resolveFn)
    socket.once('error', reject)
  })
  socket.on('error', () => {})
  const frames: StreamFrame[] = []
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      frames.push(JSON.parse(buffer.slice(0, newline)) as StreamFrame)
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
    }
  })
  return {
    socket,
    frames,
    waitFor: async (predicate, label) => {
      let found: StreamFrame | undefined
      await waitUntil(() => (found = frames.find(predicate)) !== undefined, label)
      return found!
    },
  }
}

async function startCoordinator(dir: string, extra: { coalesceMs?: number } = {}) {
  const homeDir = join(dir, 'home')
  const paths = resolvePaths({ homeDir })
  const adapter = new InMemoryExecutorAdapter()
  const coordinator = new CoordinatorServer({ paths, port: 0, settings: withFeatures(['agyCliSurface', 'codexSurface', 'crossSurfaceTakeover', 'rexObserver']), adapters: { memory: adapter }, coalesceMs: 60, ...extra })
  await coordinator.start()
  return { coordinator, adapter, paths, homeDir }
}

async function submitTicket(
  client: McpClient,
  args: { workspace?: string; surface: string; clientSessionId: string; title: string; mode?: string; dependencies?: string[] },
) {
  const result = await client.call('sa_submit', {
    opId: `op-${args.title}`,
    ...(args.workspace !== undefined ? { workspace: args.workspace } : {}),
    message: args.title,
    surface: args.surface,
    clientSessionId: args.clientSessionId,
    tasks: [{
      title: args.title,
      instructions: args.title,
      mode: args.mode ?? 'live_read',
      role: 'worker',
      ...(args.dependencies ? { dependencies: args.dependencies } : {}),
    }],
  })
  return result.tickets[0] as { id: string; assignmentId: string; workspace: string; threadId: string | null }
}

test('1. events.sock：0o600 短路径、连接即 snapshot、单调 seq 增量帧、断连/半关闭不崩溃、陈旧 socket 复用与停机清理', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({ paths, port: 0, adapters: { memory: adapter }, coalesceMs: 60 })
    writeFileSync(paths.eventsSockPath, 'stale', { mode: 0o600 })
    await coordinator.start()

    try {
      assert.ok(Buffer.byteLength(paths.eventsSockPath, 'utf8') < 80)
      assert.equal(statSync(paths.eventsSockPath).mode & 0o777, 0o600)

      const reader = await openEventsReader(paths.eventsSockPath)
      const snapshot = await reader.waitFor(frame => frame.type === 'snapshot', 'snapshot')
      assert.equal(snapshot.seq, 0)
      assert.deepEqual(Object.keys((snapshot as { data: object }).data).sort(), [
        'archiveRetentionDays',
        'archivedCount',
        'attentions',
        'features',
        'filter',
        'leases',
        'outbox',
        'policy',
        'pools',
        'routerSelfTokenUsage',
        'routerSessions',
        'routerTokenUsageByWorkspace',
        'tickets',
        'totalTokenUsage',
        'workerPoolTokenUsage',
        'workspaceRouterTokenUsage',
        'workspaces',
      ])

      const half = await openEventsReader(paths.eventsSockPath)
      await half.waitFor(frame => frame.type === 'snapshot', 'half snapshot')
      half.socket.end()
      const abrupt = await openEventsReader(paths.eventsSockPath)
      await abrupt.waitFor(frame => frame.type === 'snapshot', 'abrupt snapshot')
      abrupt.socket.destroy()

      const client = await openMcpClient(coordinator)
      const ticket = await submitTicket(client, {
        surface: 'agy-app', clientSessionId: 'tab-seq', title: '无目录事件流', workspace: NO_WORKSPACE,
      })
      await client.call('sa_control', { id: ticket.id, action: 'pause', surface: 'agy-app', clientSessionId: 'tab-seq' })

      await reader.waitFor(frame => frame.type === 'ticket.controlled', 'ticket.controlled')
      await waitUntil(() => half.socket.destroyed, '半关闭连接被服务端优雅回收')
      const deltaSeqs = reader.frames.filter(frame => frame.type !== 'snapshot').map(frame => frame.seq)
      assert.ok(deltaSeqs.length >= 2)
      deltaSeqs.forEach((seq, index) => {
        if (index > 0) assert.ok(seq > deltaSeqs[index - 1]!, `seq 必须严格递增: ${deltaSeqs.join(',')}`)
      })
      assert.equal(deltaSeqs[0], 1)
      assert.ok(reader.frames.some(frame => frame.type === 'ticket.submitted'))

      const late = await openEventsReader(paths.eventsSockPath)
      const lateSnapshot = await late.waitFor(frame => frame.type === 'snapshot', 'late snapshot')
      assert.equal(lateSnapshot.seq, deltaSeqs[deltaSeqs.length - 1])
      assert.equal((lateSnapshot as { data: { tickets: unknown[] } }).data.tickets.length, 1)

      assert.equal((await client.call('sa_status', { all: true })).tickets.length, 1, '断连后 Coordinator 仍可服务')
      reader.socket.destroy()
      half.socket.destroy()
      late.socket.destroy()
    } finally {
      await coordinator.stop()
    }
    assert.equal(existsSync(paths.eventsSockPath), false, '停机必须移除 events.sock')
  })
})

test('2. EventStreamServer：占用中拒绝重复绑定，慢连接被清理且不拖累其他订阅者', async () => {
  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: dir })
    ensurePaths(paths)
    const socketPath = paths.eventsSockPath
    const stream = new EventStreamServer({ socketPath, snapshotProvider: () => ({ ok: true }), maxBufferedBytes: 600 * 1024 })
    await stream.start()
    try {
      const duplicate = new EventStreamServer({ socketPath, snapshotProvider: () => ({}) })
      await assert.rejects(() => duplicate.start(), /已被其他进程占用/)

      const fast = await openEventsReader(socketPath)
      await fast.waitFor(frame => frame.type === 'snapshot', 'fast snapshot')
      const slow = connect(socketPath)
      slow.on('error', () => {})
      await new Promise<void>(resolveFn => slow.once('connect', resolveFn))
      slow.pause()
      await waitUntil(() => stream.clientCount === 2, '两个订阅者')

      const padding = 'x'.repeat(256 * 1024)
      for (let i = 0; i < 40; i++) {
        stream.publish('watchdog.tick', { i, padding })
        await sleep(10)
      }
      await waitUntil(() => stream.clientCount === 1, '慢连接被清理')
      await fast.waitFor(frame => frame.seq === 40, '快速订阅者收齐 40 帧')
      assert.equal(fast.frames.filter(frame => frame.type === 'watchdog.tick').length, 40)
      fast.socket.destroy()
      slow.destroy()
    } finally {
      await stream.stop()
    }
    assert.equal(existsSync(socketPath), false)
    assert.equal(stream.publish('watchdog.tick', {}), null)
  })
})

test('3. 面板资源：text/html;profile=mcp-app、default-src none 且零外链，sa_open_panel 暴露 aux_pane/global 入口元数据', async () => {
  await withTempDir(async dir => {
    const { coordinator } = await startCoordinator(dir)
    try {
      const client = await openMcpClient(coordinator, { 'x-super-agent-surface': 'agy-app', 'x-super-agent-client-session': 'tab-meta' })
      const listed = await client.request('resources/list')
      assert.deepEqual(listed.result.resources.map((r: { uri: string; mimeType: string }) => [r.uri, r.mimeType]), [
        [PANEL_URI, 'text/html;profile=mcp-app'],
      ])
      const read = await client.request('resources/read', { uri: PANEL_URI })
      const content = read.result.contents[0] as { mimeType: string; text: string }
      assert.equal(content.mimeType, 'text/html;profile=mcp-app')
      assert.equal(content.text, renderPanelHtml())
      assert.ok(Buffer.byteLength(content.text, 'utf8') < 10 * 1024 * 1024)

      const html = content.text
      assert.ok(html.includes(`default-src 'none'`))
      for (const forbidden of [
        /<script[^>]*\ssrc=/i, /<link\b/i, /@import/i, /url\(/i, /<iframe/i, /<img\b/i, /<form\b/i, /<base\b/i,
        /\bfetch\(/, /XMLHttpRequest/, /WebSocket/, /EventSource/, /https?:\/\//i, /\beval\(/, /\binnerHTML\b/,
      ]) {
        assert.doesNotMatch(html, forbidden, `面板不得包含 ${forbidden}`)
      }
      assert.ok(html.includes('ui/initialize') && html.includes('ui/notifications/initialized'))

      const tools = (await client.request('tools/list')).result.tools as { name: string; _meta?: any }[]
      const openPanel = tools.find(tool => tool.name === 'sa_open_panel')!
      assert.deepEqual(openPanel._meta, {
        ui: { resourceUri: PANEL_URI, visibility: ['model', 'app'] },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Super Agent' },
            { type: 'global', title: 'Super Agent' },
          ],
        },
      })
      for (const name of ['sa_status', 'sa_read', 'sa_control', 'sa_resolve_attention']) {
        assert.deepEqual(tools.find(tool => tool.name === name)!._meta.ui.visibility, ['model', 'app'])
      }
      const opened = await client.call('sa_open_panel', {})
      assert.deepEqual(opened.tickets, [])
      assert.deepEqual(opened.workspaces, [])
    } finally {
      await coordinator.stop()
    }
  })
})

test('4. 默认装配（无注入适配器）可启停且 events.sock 随生命周期创建/移除', async () => {
  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    const coordinator = new CoordinatorServer({ paths, port: 0 })
    await coordinator.start()
    try {
      assert.ok(existsSync(paths.eventsSockPath))
      const client = await openMcpClient(coordinator)
      assert.deepEqual((await client.call('sa_status', { all: true })).pools.map((p: { poolKey: string }) => p.poolKey), ['agy-cli', 'codex-cli'])
    } finally {
      await coordinator.stop()
    }
    assert.equal(existsSync(paths.eventsSockPath), false)
  })
})

class FakeElement {
  readonly attrs: Record<string, string> = {}
  readonly listeners = new Map<string, ((event: unknown) => void)[]>()
  children: (FakeElement | string)[] = []
  value = ''
  checked = false
  disabled = false
  className = ''

  constructor(readonly tagName: string) {}

  setAttribute(name: string, value: unknown): void { this.attrs[name] = String(value) }
  append(...nodes: (FakeElement | string)[]): void { this.children.push(...nodes) }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  fire(type: string): void { for (const listener of this.listeners.get(type) ?? []) listener({ target: this }) }
  get textContent(): string {
    return this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join('')
  }
  set textContent(value: string) { this.children = value === '' ? [] : [value] }
  find(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const hits: FakeElement[] = predicate(this) ? [this] : []
    for (const child of this.children) if (typeof child !== 'string') hits.push(...child.find(predicate))
    return hits
  }
  byAttr(name: string, value: string): FakeElement[] { return this.find(el => el.attrs[name] === value) }
  options(): string[] { return this.find(el => el.tagName === 'option').map(el => el.textContent) }
}

interface RpcMessage { jsonrpc: string; id?: number; method?: string; params?: any }

async function mountPanel(coordinator: CoordinatorServer, client: McpClient) {
  const root = new FakeElement('main')
  const rootStyle: Record<string, string> = {}
  const outbound: RpcMessage[] = []
  const toolCalls: { name: string; arguments: Record<string, unknown> }[] = []
  const messageListeners: ((event: { data: unknown }) => void)[] = []
  let inflight = 0

  const deliver = (data: unknown) => { for (const listener of messageListeners) listener({ data }) }
  const respond = async (message: RpcMessage) => {
    inflight++
    try {
      if (message.method === 'ui/initialize') {
        deliver({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: message.params.protocolVersion,
            hostCapabilities: { serverTools: {} },
            hostContext: { theme: 'dark', styles: { variables: { '--color-background-primary': '#101010', 'not-a-var': 'x' } } },
          },
        })
      } else if (message.method === 'tools/call') {
        toolCalls.push(JSON.parse(JSON.stringify({ name: message.params.name, arguments: message.params.arguments })))
        const payload = await client.request('tools/call', message.params)
        deliver({ jsonrpc: '2.0', id: message.id, ...(payload.error ? { error: payload.error } : { result: payload.result }) })
      } else if (message.method === 'com.google.antigravity/toggle-aux-pane') {
        deliver({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })
      }
    } finally {
      inflight--
    }
  }

  let pollFn: (() => void) | null = null
  const docObj: {
    activeElement: { tagName: string } | null
    getElementById: () => FakeElement
    createElement: (tag: string) => FakeElement
    documentElement: { scrollHeight: number; style: { setProperty: (key: string, value: string) => void } }
  } = {
    activeElement: null,
    getElementById: () => root,
    createElement: (tag: string) => new FakeElement(tag),
    documentElement: { scrollHeight: 640, style: { setProperty: (key: string, value: string) => { rootStyle[key] = value } } },
  }
  const sandbox = {
    document: docObj,
    window: {
      parent: { postMessage: (message: RpcMessage) => { outbound.push(message); void respond(message) } },
      addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
        if (type === 'message') messageListeners.push(listener)
      },
    },
    setInterval: (fn: () => void) => { pollFn = fn; return 0 },
  }
  const script = /<script>([\s\S]*)<\/script>/.exec(renderPanelHtml())![1]!
  vm.runInNewContext(script, sandbox)

  const settle = async () => {
    for (let stable = 0; stable < 3;) {
      await sleep(10)
      stable = inflight === 0 ? stable + 1 : 0
    }
  }
  await settle()
  return {
    root,
    rootStyle,
    outbound,
    toolCalls,
    deliver,
    settle,
    coordinator,
    triggerPoll: () => { pollFn?.() },
    setActiveElement: (el: { tagName: string } | null) => { docObj.activeElement = el },
  }
}

test('5. 面板 SEP-1865 握手、(surface, workspace) 过滤、--all、无目录会话徽标、接管命令、控制/展开/Attention 审批与 Outbox 回执', async () => {
  await withTempDir(async dir => {
    const { coordinator, adapter } = await startCoordinator(dir)
    const repo = join(dir, 'repo-board')
    try {
      const sseClient = await openMcpClient(coordinator, { 'x-super-agent-surface': 'agy-app', 'x-super-agent-client-session': 'tab-panel' })
      const sse = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        headers: { Authorization: `Bearer ${coordinator.authToken}`, 'Mcp-Session-Id': sseClient.sessionId },
      })
      assert.equal(sse.status, 200)
      const sseReader = sse.body!.getReader()
      const sseChunks: string[] = []
      void (async () => {
        const decoder = new TextDecoder()
        for (;;) {
          const { value, done } = await sseReader.read().catch(() => ({ value: undefined, done: true }))
          if (done) return
          sseChunks.push(decoder.decode(value))
        }
      })()

      const noWs = await submitTicket(sseClient, { surface: 'agy-app', clientSessionId: 'tab-panel', title: '无目录调研', workspace: NO_WORKSPACE })
      const withWs = await submitTicket(sseClient, { surface: 'agy-app', clientSessionId: 'tab-panel', title: '有目录写入', workspace: repo, mode: 'write' })
      await coordinator.runDispatchTick()
      const cliTicket = await submitTicket(await openMcpClient(coordinator), { surface: 'agy-cli', clientSessionId: 'cli-1', title: 'CLI 无目录单', workspace: NO_WORKSPACE })
      assert.equal(noWs.workspace, NO_WORKSPACE)

      const hostClient = await openMcpClient(coordinator)
      const panel = await mountPanel(coordinator, hostClient)

      assert.equal(panel.outbound[0]!.method, 'ui/initialize')
      assert.equal(panel.outbound[0]!.params.appInfo.name, 'super-agent-panel')
      assert.equal(typeof panel.outbound[0]!.params.protocolVersion, 'string')
      assert.equal(panel.outbound[1]!.method, 'ui/notifications/initialized')
      assert.equal(panel.outbound[1]!.id, undefined, 'initialized 为通知，不带 id')
      assert.equal(panel.rootStyle['--color-background-primary'], '#101010')
      assert.equal(panel.rootStyle['not-a-var'], undefined, '仅应用 -- 前缀的宿主样式变量')
      assert.deepEqual(panel.toolCalls[0], { name: 'sa_status', arguments: {} })

      const rowOf = (id: string) => panel.root.byAttr('data-ticket-id', id)[0]!
      assert.equal(panel.root.byAttr('data-ticket-id', noWs.id).length, 1)
      const noWsBadge = rowOf(noWs.id).byAttr('data-role', 'workspace')[0]!
      assert.equal(noWsBadge.textContent, '无目录会话')
      assert.match(noWsBadge.className, /nows/)
      assert.equal(rowOf(noWs.id).byAttr('data-action', 'open-directory').length, 0, '无目录会话不得提供打开目录')
      assert.equal(rowOf(cliTicket.id).byAttr('data-role', 'workspace')[0]!.textContent, '无目录会话')
      assert.equal(rowOf(withWs.id).byAttr('data-role', 'workspace')[0]!.textContent, 'repo-board')
      assert.equal(rowOf(withWs.id).byAttr('data-action', 'open-directory').length, 1)
      assert.ok(!panel.root.textContent.includes(NO_WORKSPACE), '面板文本不得泄漏哨兵 sa:no-workspace')

      const takeover = rowOf(noWs.id).byAttr('data-role', 'takeover')[0]!
      assert.equal(takeover.textContent, `super-agent takeover ${noWs.threadId}`)
      assert.equal(rowOf(cliTicket.id).byAttr('data-role', 'takeover')[0]!.textContent, `super-agent takeover ${cliTicket.threadId}`)

      const surfaceSelect = panel.root.byAttr('data-role', 'surface-filter')[0]!
      const workspaceSelect = () => panel.root.byAttr('data-role', 'workspace-filter')[0]!
      assert.ok(workspaceSelect().options().includes('无目录会话'))
      assert.ok(workspaceSelect().options().includes(repo))
      assert.ok(!workspaceSelect().options().includes(NO_WORKSPACE))

      workspaceSelect().value = NO_WORKSPACE
      workspaceSelect().fire('change')
      await panel.settle()
      assert.deepEqual(panel.toolCalls.at(-1), { name: 'sa_status', arguments: { workspace: NO_WORKSPACE } })
      assert.equal(panel.root.byAttr('data-ticket-id', withWs.id).length, 0)
      assert.equal(panel.root.byAttr('data-ticket-id', noWs.id).length, 1)
      assert.equal(panel.root.byAttr('data-ticket-id', cliTicket.id).length, 1)

      surfaceSelect.value = 'agy-cli'
      surfaceSelect.fire('change')
      await panel.settle()
      assert.deepEqual(panel.toolCalls.at(-1), { name: 'sa_status', arguments: { surface: 'agy-cli', workspace: NO_WORKSPACE } })
      assert.deepEqual(panel.root.find(el => 'data-ticket-id' in el.attrs).map(el => el.attrs['data-ticket-id']), [cliTicket.id])

      const allToggle = panel.root.byAttr('data-role', 'all-toggle')[0]!
      allToggle.checked = true
      allToggle.fire('change')
      await panel.settle()
      assert.deepEqual(panel.toolCalls.at(-1), { name: 'sa_status', arguments: { all: true } })
      assert.equal(panel.root.find(el => 'data-ticket-id' in el.attrs).length, 3)

      rowOf(withWs.id).byAttr('data-action', 'pause')[0]!.fire('click')
      await panel.settle()
      assert.equal(panel.toolCalls.at(-2)!.name, 'sa_control')
      assert.equal(panel.toolCalls.at(-2)!.arguments.action, 'pause')
      assert.ok(['pause_requested', 'paused'].includes(coordinator.domain.get(withWs.id)!.status))

      rowOf(noWs.id).byAttr('data-action', 'expand')[0]!.fire('click')
      await panel.settle()
      assert.equal(panel.toolCalls.at(-1)!.name, 'sa_read')
      assert.equal(panel.toolCalls.at(-1)!.arguments.ref, coordinator.domain.get(noWs.id)!.ref)
      assert.ok(rowOf(noWs.id).byAttr('data-role', 'detail').length > 0)

      const workerToken = workerTokenOf(adapter, noWs.assignmentId)
      const approval = await callWorker(coordinator, workerToken, 'sa_worker_attention', {
        kind: 'approval', prompt: '允许读取外部文档？', options: ['allow', 'deny'],
      })
      await waitUntil(() => sseChunks.join('').includes('允许读取外部文档？'), 'SSE 实时回执')
      await waitUntil(() => coordinator.domain.store.listOutbox().some(item => item.status === 'sent' && item.text.includes('允许读取外部文档？')), 'Outbox 标记 sent')

      panel.root.byAttr('data-action', 'refresh')[0]!.fire('click')
      await panel.settle()
      const attentionBox = panel.root.byAttr('data-attention-id', approval.id)[0]!
      assert.ok(attentionBox.textContent.includes('允许读取外部文档？'))
      const receipt = panel.root.find(el => 'data-outbox-status' in el.attrs && el.textContent.includes('允许读取外部文档？'))[0]!
      assert.equal(receipt.attrs['data-outbox-status'], 'sent')

      attentionBox.byAttr('data-action', 'allow')[0]!.fire('click')
      await panel.settle()
      assert.equal(coordinator.domain.store.getAttention(approval.id)?.status, 'resolved')
      assert.equal(panel.root.byAttr('data-attention-id', approval.id).length, 0, '审批后看板移除该 Attention')

      await coordinator.runDispatchTick()
      const g2Ticket = coordinator.domain.get(noWs.id)!
      const secondToken = workerTokenOf(adapter, g2Ticket.assignmentId!)
      const question = await callWorker(coordinator, secondToken, 'sa_worker_attention', { kind: 'question', prompt: '输出语言？' })
      panel.root.byAttr('data-action', 'refresh')[0]!.fire('click')
      await panel.settle()
      const questionBox = panel.root.byAttr('data-attention-id', question.id)[0]!
      questionBox.byAttr('data-role', 'attention-reply')[0]!.value = '使用简体中文'
      questionBox.byAttr('data-action', 'reply')[0]!.fire('click')
      await panel.settle()
      const resolvedQuestion = coordinator.domain.store.getAttention(question.id)!
      assert.equal(resolvedQuestion.status, 'resolved')
      assert.ok(JSON.stringify(resolvedQuestion.response).includes('使用简体中文'))

      panel.deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { tickets: [], pools: [], attentions: [], outbox: [], workspaces: [] } } })
      assert.equal(panel.root.find(el => 'data-ticket-id' in el.attrs).length, 0, '宿主 tool-result 通知应直接驱动渲染')
      await sseReader.cancel().catch(() => {})
    } finally {
      await coordinator.stop()
    }
  })
})

test('6. 终端观察器渲染：无目录会话标签与筛选、接管命令，watch 持续流只读订阅增量', async () => {
  assert.equal(formatWorkspaceLabel(NO_WORKSPACE), '无目录会话')
  assert.equal(formatWorkspaceLabel('/work/projects/alpha'), 'alpha')
  assert.equal(buildTakeoverCommand('codex-cli', 'thr-1'), 'codex resume thr-1')
  assert.equal(buildTakeoverCommand('agy-app', 'conv-1'), 'agy --conversation conv-1')
  assert.equal(buildTakeoverCommand('agy-cli', 'bad id; rm'), null)
  assert.equal(buildTakeoverCommand('agy-cli', null), null)

  const snapshot: BoardSnapshot = {
    pools: [{ poolKey: 'agy-app', maxWorkers: 8, activeSlots: 1, queuedCount: 0, rateLimited: false }],
    tickets: [
      { id: 'T-01', poolKey: 'agy-app', surface: 'agy-app', workspace: NO_WORKSPACE, title: '调研', status: 'running', threadId: 'conv-9' },
      { id: 'T-02', poolKey: 'codex-cli', surface: 'codex-cli', workspace: '/work/alpha', title: '实现', status: 'waiting', threadId: 'thr-9' },
    ],
    attentions: [{ id: 'A-1', ticketId: 'T-02', kind: 'approval', prompt: '批准？' }],
    outbox: [],
  }
  const board = formatStatusBoard(snapshot, { seq: 7 })
  assert.ok(board.includes('无目录会话') && board.includes('alpha'))
  assert.ok(!board.includes(NO_WORKSPACE))
  assert.ok(board.includes('接管: agy --conversation conv-9') && board.includes('接管: codex resume thr-9'))
  assert.ok(board.includes('A-1'))

  const onlyNoWs = formatStatusBoard(snapshot, { filter: { workspace: NO_WORKSPACE } })
  assert.ok(onlyNoWs.includes('T-01') && !onlyNoWs.includes('T-02') && !onlyNoWs.includes('A-1'))

  await withTempDir(async dir => {
    const { coordinator, paths } = await startCoordinator(dir)
    const controller = new AbortController()
    let output = ''
    try {
      const watching = runWatchObserver({
        socketPath: paths.eventsSockPath,
        out: { write: chunk => { output += chunk } },
        signal: controller.signal,
        retryMs: 20,
      })
      await waitUntil(() => output.includes('Super Agent 看板'), '初始快照渲染')
      const client = await openMcpClient(coordinator)
      await submitTicket(client, { surface: 'agy-cli', clientSessionId: 'cli-w', title: '观察器增量', workspace: NO_WORKSPACE })
      await waitUntil(() => output.includes('ticket.submitted') && output.includes('观察器增量'), '增量帧渲染')
      assert.ok(output.includes('无目录会话') && !output.includes(NO_WORKSPACE))
      controller.abort()
      await watching
    } finally {
      await coordinator.stop()
    }
  })

  await withTempDir(async dir => {
    const missing = join(dir, 'nope.sock')
    await assert.rejects(() => runWatchObserver({ socketPath: missing, once: true, out: { write: () => {} } }))
  })
})

test('7. CLI 真实入口：watch --once、status 对齐无目录/接管字段、rex --dry-run 与 rex 垫片（不触碰真实 Rex）', async () => {
  await withTempDir(async dir => {
    const { coordinator, homeDir } = await startCoordinator(dir)
    const cliBin = resolve(process.cwd(), 'bin/super-agent.mjs')
    try {
      const client = await openMcpClient(coordinator)
      const noWs = await submitTicket(client, { surface: 'agy-app', clientSessionId: 'cli-tab', title: 'CLI 无目录', workspace: NO_WORKSPACE })
      await submitTicket(client, { surface: 'agy-app', clientSessionId: 'cli-tab', title: 'CLI 有目录', workspace: join(dir, 'repo-cli'), mode: 'write' })

      const { stdout: once } = await execFile(cliBin, ['watch', '--once', '--home', homeDir], { encoding: 'utf8' })
      assert.ok(once.includes('Super Agent 看板'))
      assert.ok(once.includes(noWs.id) && once.includes('无目录会话') && once.includes('repo-cli'))
      assert.ok(!once.includes(NO_WORKSPACE))
      assert.ok(once.includes(`接管: super-agent takeover ${noWs.threadId}`))

      const { stdout: onlyNoWs } = await execFile(cliBin, ['watch', '--once', '--no-workspace', '--home', homeDir], { encoding: 'utf8' })
      assert.ok(onlyNoWs.includes('无目录会话') && !onlyNoWs.includes('repo-cli'))

      const { stdout: statusOut } = await execFile(cliBin, ['status', '--no-workspace', '--home', homeDir], { encoding: 'utf8' })
      const status = JSON.parse(statusOut) as { tickets: { workspaceLabel: string; takeoverCommand: string | null; workspace: string }[] }
      assert.equal(status.tickets.length, 1)
      assert.equal(status.tickets[0]!.workspace, NO_WORKSPACE)
      assert.equal(status.tickets[0]!.workspaceLabel, '无目录会话')
      assert.equal(status.tickets[0]!.takeoverCommand, `super-agent takeover ${noWs.threadId}`)

      await assert.rejects(() => execFile(cliBin, ['watch', '--once', '--no-workspace', '--workspace', dir, '--home', homeDir]))

      const { stdout: usageOut } = await execFile(cliBin, ['--help'], { encoding: 'utf8' })
      assert.ok(usageOut.includes('watch') && usageOut.includes('rex') && !usageOut.includes('待落地'))
      writeFeaturesSettings(homeDir, ['rexObserver'])

      const { stdout: newDry } = await execFile(cliBin, ['rex', '--dry-run', '--home', homeDir], {
        encoding: 'utf8',
        env: { ...process.env, REX_BLOCK: '' },
      })
      const newPlan = JSON.parse(newDry) as { dryRun: boolean; mode: string; command: string[] }
      assert.equal(newPlan.dryRun, true)
      assert.equal(newPlan.mode, 'new')
      assert.deepEqual(newPlan.command.slice(0, 4), ['rex', 'new', 'super-agent', '--'])
      assert.deepEqual(newPlan.command.slice(-3), ['watch', '--home', homeDir])

      const { stdout: splitDry } = await execFile(cliBin, ['rex', '--dry-run', '--home', homeDir], {
        encoding: 'utf8',
        env: { ...process.env, REX_BLOCK: 'blk-42' },
      })
      const splitPlan = JSON.parse(splitDry) as { mode: string; command: string[] }
      assert.equal(splitPlan.mode, 'split')
      assert.deepEqual(splitPlan.command.slice(0, 6), ['rex', 'split', '-b', 'blk-42', '--split=right', '--focus=false'])

      const argsFile = join(dir, 'rex-args.txt')
      const shim = join(dir, 'rex-shim.sh')
      writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\n`)
      chmodSync(shim, 0o755)
      const { stdout: shimOut } = await execFile(cliBin, ['rex', '--home', homeDir], {
        encoding: 'utf8',
        env: { ...process.env, REX_BLOCK: 'blk-7', SUPER_AGENT_REX_BIN: shim },
      })
      assert.equal((JSON.parse(shimOut) as { dryRun: boolean }).dryRun, false)
      const shimArgs = readFileSync(argsFile, 'utf8').trim().split('\n')
      assert.deepEqual(shimArgs.slice(0, 6), ['split', '-b', 'blk-7', '--split=right', '--focus=false', '--'])
      assert.ok(shimArgs.includes('watch') && shimArgs.includes(homeDir))

      const direct = await launchRexObserver({ dryRun: true, env: {}, observerCommand: ['obs', 'watch'] })
      assert.deepEqual(direct.command, ['rex', 'new', 'super-agent', '--', 'obs', 'watch'])
    } finally {
      await coordinator.stop()
    }
  })
})

test('8. Token 用量解析/跨代次累加、CLI/面板/events.sock 展示与未上报诚实回退', async () => {
  assert.equal(formatTokenUsage(null), '未上报')
  assert.equal(parseTokenUsage({ status: 'ok' }, 'agy-cli'), null)
  const u1 = parseTokenUsage({ input_tokens: 100, cached_input_tokens: 20, output_tokens: 50, total_tokens: 150, cost_usd: 0.0015 }, 'worker-report')!
  const u2 = parseTokenUsage({ inputTokens: 200, cachedInputTokens: 30, outputTokens: 100, totalTokens: 300, costUsd: 0.0035 }, 'codex-app-server')!
  const sum = aggregateTokenUsage([u1, u2])!
  assert.equal(sum.totalTokens, 450)
  assert.equal(sum.inputTokens, 300)
  assert.equal(sum.cachedInputTokens, 50)
  assert.equal(sum.outputTokens, 150)
  assert.equal(sum.costUsd, 0.005)
  assert.match(formatTokenUsage(sum), /450 tok \(in 300 \/ cached 50 \/ out 150\) · \$0\.0050/)

  const board = formatStatusBoard({
    pools: [{ poolKey: 'agy-app', maxWorkers: 8, activeSlots: 0, queuedCount: 0, rateLimited: false }],
    tickets: [{ id: 'T-01', poolKey: 'agy-app', surface: 'agy-app', workspace: NO_WORKSPACE, title: '未上报示例', status: 'running' }],
    attentions: [],
    outbox: [],
  })
  assert.ok(board.includes('Token 汇总: 未上报'))
  assert.ok(board.includes('Token: 未上报'))

  await withTempDir(async dir => {
    const { coordinator, homeDir } = await startCoordinator(dir)
    const cliBin = resolve(process.cwd(), 'bin/super-agent.mjs')
    try {
      const reader = await openEventsReader(coordinator.paths.eventsSockPath)
      await reader.waitFor(frame => frame.type === 'snapshot', 'snapshot')
      const client = await openMcpClient(coordinator)
      const t1 = await submitTicket(client, { surface: 'agy-app', clientSessionId: 'tok-tab', title: 'Panel Token', workspace: NO_WORKSPACE })
      const t1View = coordinator.domain.get(t1.id)!
      const tok = readFileSync(coordinator.domain.workerTokenPathFor(t1View.id, t1View.assignmentId!, t1View.generation), 'utf8').trim()

      await callWorker(coordinator, tok, 'sa_worker_progress', {
        checkpoint: '50%',
        tokenUsage: { inputTokens: 120, cachedInputTokens: 40, outputTokens: 80, totalTokens: 200, costUsd: 0.002 },
      })
      const usageFrame = await reader.waitFor(frame => frame.type === 'worker.usage', 'worker.usage delta')
      assert.equal(usageFrame.type, 'worker.usage')

      const panel = await mountPanel(coordinator, client)
      assert.ok(panel.root.byAttr('data-role', 'kpi-summary').length === 1, '必须渲染三栏 KPI 总览')
      assert.ok(panel.root.byAttr('data-role', 'pool-bar').length === 2, '必须渲染双执行池并发容量条')
      const poolText = panel.root.byAttr('data-pool', 'agy-cli')[0]!.textContent
      assert.ok(poolText.includes('200 tok'))
      assert.ok(panel.root.byAttr('data-role', 'token-usage')[0]!.textContent.includes('200 tok'))

      panel.deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { tickets: [], pools: [], attentions: [], outbox: [], workspaces: [] } } })
      assert.equal(panel.root.byAttr('data-role', 'empty-tickets').length, 1, '空工单时必须渲染引导空态卡片')
      assert.ok(!panel.root.textContent.includes(NO_WORKSPACE), '空态引导不得泄漏哨兵 sa:no-workspace')

      const { stdout: statusOut } = await execFile(cliBin, ['status', '--all', '--home', homeDir], { encoding: 'utf8' })
      const parsedStatus = JSON.parse(statusOut) as { totalTokenUsage?: { totalTokens: number } | null; tickets: { tokenUsageText?: string }[] }
      assert.equal(parsedStatus.totalTokenUsage?.totalTokens, 200)
      assert.match(parsedStatus.tickets[0]!.tokenUsageText ?? '', /200 tok/)

      const { stdout: watchOut } = await execFile(cliBin, ['watch', '--once', '--home', homeDir], { encoding: 'utf8' })
      assert.ok(watchOut.includes('200 tok (in 120 / cached 40 / out 80) · $0.0020'))

      assert.ok(panel.root.byAttr('data-role', 'policy-bar').length === 1, '必须渲染 Policy 自动路由顶栏')
      panel.root.byAttr('data-action', 'enable-auto-route')[0]!.fire('click')
      await panel.settle()
      assert.equal(coordinator.domain.getAutoRoutePolicy().defaultMode, 'auto-route', '面板空态按钮应一键开启默认自动路由')
      assert.ok(panel.root.byAttr('data-role', 'policy-default-badge')[0]!.textContent.includes('自动路由: 已启用'))
      panel.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            policy: coordinator.domain.getAutoRoutePolicy(),
            tickets: [],
            pools: [],
            attentions: [],
            outbox: [],
            workspaces: [],
          },
        },
      })
      assert.ok(panel.root.textContent.includes('自动路由已启用，等待下一轮新发话'))

      const surfaceSel = panel.root.byAttr('data-surface', 'codex-cli')[0]!
      surfaceSel.value = 'passthrough'
      surfaceSel.fire('change')
      await panel.settle()
      assert.equal(coordinator.domain.getAutoRoutePolicy().surfaces['codex-cli'], 'passthrough')

      reader.socket.destroy()
    } finally {
      await coordinator.stop()
    }
  })
})

test('9. Swarm 风格面板：4 Tab 切换、KPI 手风琴折叠、并发池跳转过滤、相同快照防重绘与轮询焦点保护', async () => {
  await withTempDir(async dir => {
    const { coordinator, adapter } = await startCoordinator(dir)
    try {
      const appClient = await openMcpClient(coordinator, { 'x-super-agent-surface': 'agy-app', 'x-super-agent-client-session': 'swarm-tab-1' })
      const cliClient = await openMcpClient(coordinator, { 'x-super-agent-surface': 'agy-cli', 'x-super-agent-client-session': 'swarm-cli-1' })
      const appTicket = await submitTicket(appClient, { surface: 'agy-app', clientSessionId: 'swarm-tab-1', title: 'App 调研工单', workspace: NO_WORKSPACE })
      const cliTicket = await submitTicket(cliClient, { surface: 'agy-cli', clientSessionId: 'swarm-cli-1', title: 'CLI 执行工单', workspace: NO_WORKSPACE })
      const workerToken = workerTokenOf(adapter, appTicket.assignmentId)
      await callWorker(coordinator, workerToken, 'sa_worker_attention', { kind: 'approval', prompt: '允许执行验收脚本？', options: ['allow', 'deny'] })

      const hostClient = await openMcpClient(coordinator)
      const panel = await mountPanel(coordinator, hostClient)
      const tabKeys = ['overview', 'tickets', 'sessions', 'outbox'] as const

      const assertActiveTab = (expected: typeof tabKeys[number]) => {
        for (const key of tabKeys) {
          const tabBtn = panel.root.byAttr('data-tab', key)[0]!
          const tabPanel = panel.root.byAttr('data-tab-panel', key)[0]!
          assert.equal(tabBtn.attrs['data-active'], key === expected ? 'true' : 'false', `tab ${key} data-active`)
          assert.equal(tabPanel.attrs['data-tab-hidden'], key === expected ? 'false' : 'true', `panel ${key} data-tab-hidden`)
        }
      }

      assertActiveTab('overview')
      assert.equal(panel.root.byAttr('data-role', 'policy-bar').length, 1)
      assert.equal(panel.root.byAttr('data-role', 'kpi-summary').length, 1)
      assert.equal(panel.root.byAttr('data-role', 'pools').length, 1)
      assert.equal(panel.root.byAttr('data-role', 'filters').length, 1)
      assert.equal(panel.root.byAttr('data-ticket-id', appTicket.id).length, 1)
      assert.equal(panel.root.byAttr('data-ticket-id', cliTicket.id).length, 1)

      const topbarBeforeTab = panel.root.byAttr('data-role', 'topbar')[0]!
      const tabBarBeforeTab = panel.root.byAttr('data-role', 'tab-bar')[0]!
      for (const nextTab of ['tickets', 'sessions', 'outbox', 'overview'] as const) {
        panel.root.byAttr('data-tab', nextTab)[0]!.fire('click')
        assertActiveTab(nextTab)
      }
      assert.equal(panel.root.byAttr('data-role', 'topbar')[0], topbarBeforeTab, '切 Tab 不得重建顶栏 DOM')
      assert.equal(panel.root.byAttr('data-role', 'tab-bar')[0], tabBarBeforeTab, '切 Tab 不得重建 Tab 栏 DOM')

      const kpiToggle = panel.root.byAttr('data-action', 'toggle-kpi')[0]!
      const kpiSummary = panel.root.byAttr('data-role', 'kpi-summary')[0]!
      assert.equal(kpiSummary.attrs['data-collapsed'], 'true')
      kpiToggle.fire('click')
      assert.equal(kpiSummary.attrs['data-collapsed'], 'false', '首次点击展开 KPI 摘要')
      assert.equal(kpiToggle.attrs['data-collapsed'], 'false')
      kpiToggle.fire('click')
      assert.equal(kpiSummary.attrs['data-collapsed'], 'true', '再次点击收起 KPI 摘要')
      assert.equal(panel.root.byAttr('data-role', 'topbar')[0], topbarBeforeTab, '折叠 KPI 不得重建整棵 DOM')

      panel.root.byAttr('data-action', 'jump-attentions')[0]!.fire('click')
      assertActiveTab('tickets')
      panel.root.byAttr('data-tab', 'overview')[0]!.fire('click')
      assertActiveTab('overview')

      panel.root.byAttr('data-pool', 'agy-cli')[0]!.fire('click')
      await panel.settle()
      assertActiveTab('tickets')
      assert.deepEqual(panel.toolCalls.at(-1), { name: 'sa_status', arguments: { surface: 'agy-cli' } })
      assert.equal(panel.root.byAttr('data-role', 'surface-filter')[0]!.value, 'agy-cli')
      assert.deepEqual(panel.root.find(el => 'data-ticket-id' in el.attrs).map(el => el.attrs['data-ticket-id']), [cliTicket.id])

      const sameSnapshot = {
        policy: coordinator.domain.getAutoRoutePolicy(),
        tickets: [{ id: 'T-SNAP', poolKey: 'agy-app', surface: 'agy-app', workspace: NO_WORKSPACE, title: '稳态工单', status: 'running' }],
        pools: [
          { poolKey: 'agy-app', maxWorkers: 8, activeSlots: 1, queuedCount: 0, rateLimited: false },
          { poolKey: 'agy-cli', maxWorkers: 8, activeSlots: 0, queuedCount: 0, rateLimited: false },
          { poolKey: 'codex-cli', maxWorkers: 8, activeSlots: 0, queuedCount: 0, rateLimited: false },
        ],
        attentions: [],
        outbox: [],
        routerSessions: [],
        workspaces: [NO_WORKSPACE],
      }
      panel.deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: sameSnapshot } })
      const topbarSnap = panel.root.byAttr('data-role', 'topbar')[0]!
      const tabBarSnap = panel.root.byAttr('data-role', 'tab-bar')[0]!
      const timeSnap = panel.root.byAttr('data-role', 'updated-at')[0]!

      panel.deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: JSON.parse(JSON.stringify(sameSnapshot)) } })
      assert.equal(panel.root.byAttr('data-role', 'topbar')[0], topbarSnap, '相同快照重复投递应复用顶栏实例')
      assert.equal(panel.root.byAttr('data-role', 'tab-bar')[0], tabBarSnap, '相同快照重复投递应复用 Tab 栏实例')
      assert.equal(panel.root.byAttr('data-role', 'updated-at')[0], timeSnap, '相同快照应仅原地更新时间节点')

      panel.setActiveElement({ tagName: 'INPUT' })
      panel.triggerPoll()
      await panel.settle()
      assert.equal(panel.root.byAttr('data-role', 'topbar')[0], topbarSnap, '输入框聚焦时后台轮询不得重建 DOM')
      assert.equal(panel.root.byAttr('data-ticket-id', 'T-SNAP').length, 1, '焦点保护期间保留当前视图')

      panel.setActiveElement(null)
      panel.triggerPoll()
      await panel.settle()
      assert.equal(panel.root.byAttr('data-ticket-id', cliTicket.id).length, 1, '失焦后下一次后台轮询应正常刷新最新快照')
    } finally {
      await coordinator.stop()
    }
  })
})

test('10. 面板拓扑展示五段 Trigger → Outbox 链路且工单卡渲染 Trigger 来源引用', async () => {
  await withTempDir(async dir => {
    const { coordinator } = await startCoordinator(dir)
    try {
      const client = await openMcpClient(coordinator, { 'x-super-agent-surface': 'agy-app', 'x-super-agent-client-session': 'tab-trigger' })
      const ticket = await submitTicket(client, {
        surface: 'agy-app',
        clientSessionId: 'tab-trigger',
        title: '验证 Trigger 展示',
        workspace: NO_WORKSPACE,
      })
      const fullTicket = coordinator.domain.get(ticket.id)!
      assert.ok(fullTicket.refs.event.startsWith('event:'))

      const hostClient = await openMcpClient(coordinator)
      const panel = await mountPanel(coordinator, hostClient)

      const topology = panel.root.byAttr('data-role', 'topology')[0]!
      assert.ok(topology.textContent.includes('LIVE PIPELINE · TRIGGER → OUTBOX'))
      const triggerNode = topology.byAttr('data-node', 'trigger')[0]!
      assert.ok(triggerNode.textContent.includes('Trigger'))
      assert.ok(triggerNode.textContent.includes('source:local · 1 条触发'))

      const ticketCard = panel.root.byAttr('data-ticket-id', ticket.id)[0]!
      const triggerRefEl = ticketCard.byAttr('data-role', 'trigger-ref')[0]!
      const expectedShort = 'event:' + fullTicket.refs.event.slice('event:'.length, 'event:'.length + 8)
      assert.equal(triggerRefEl.textContent, `Trigger: ${expectedShort}`)
    } finally {
      await coordinator.stop()
    }
  })
})

test('11. 面板渲染包含 needs_reconcile 提醒与标题优先展示', () => {
  const html = renderPanelHtml()
  assert.ok(html.includes('renderNeedsReconcileBanner'))
  assert.ok(html.includes('needs-reconcile-banner'))
  assert.ok(html.includes('需人工核对原因: '))
})

test('12. 面板排序置顶活跃单、隐藏终态 Watchdog 提醒、回执倒序去前缀、动态 Pools 与仅显示在用 Router 会话', async () => {
  await withTempDir(async dir => {
    const { coordinator } = await startCoordinator(dir)
    try {
      const hostClient = await openMcpClient(coordinator)
      const panel = await mountPanel(coordinator, hostClient)
      const snapshot = {
        policy: coordinator.domain.getAutoRoutePolicy(),
        pools: [
          { poolKey: 'agy-cli', maxWorkers: 10, activeSlots: 1, queuedCount: 0, rateLimited: false, tokenUsage: { totalTokens: 5000, inputTokens: 4500, cachedInputTokens: 3600, outputTokens: 500 } },
          { poolKey: 'codex-cli', maxWorkers: 10, activeSlots: 0, queuedCount: 0, rateLimited: false, tokenUsage: null },
        ],
        tickets: [
          { id: 'T-01', poolKey: 'agy-cli', surface: 'agy-app', workspace: NO_WORKSPACE, title: '旧已完成任务', status: 'completed', updatedAt: '2026-12-21T00:00:00.000Z', summary: '旧结果摘要' },
          { id: 'T-02', poolKey: 'agy-cli', surface: 'agy-app', workspace: NO_WORKSPACE, title: '新已失败任务', status: 'failed', updatedAt: '2026-12-22T01:00:00.000Z', summary: '失败摘要', waitReason: '工单 T-02 模型不匹配' },
          { id: 'T-03', poolKey: 'agy-cli', surface: 'agy-app', workspace: NO_WORKSPACE, title: '当前运行任务', status: 'running', updatedAt: '2026-12-22T02:00:00.000Z', summary: '正在执行测试' },
        ],
        attentions: [],
        outbox: [
          { id: 'ob-1', ticketId: 'T-01', kind: 'reply', status: 'sent', text: '最早的回执' },
          { id: 'ob-2', ticketId: 'T-03', kind: 'notice', status: 'pending', text: '[T-03 | kind=approval | gen=1 | ws=/repo] 最新审批请求' },
        ],
        recentWatchdogDiagnoses: [
          { id: 'd-done', ticketId: 'T-02', verdict: 'looping', userMessage: '终态不应显示', advisorySent: true },
        ],
        watchdogTokenUsage: { totalTokens: 1200, inputTokens: 1000, cachedInputTokens: 0, outputTokens: 200 },
        routerSessions: [
          { clientSessionId: 'active-s1', surface: 'agy-app', workspace: NO_WORKSPACE, status: 'active', title: '当前主会话\n补充', ticketIds: ['T-03'], selfTokenUsage: { totalTokens: 300, inputTokens: 200, cachedInputTokens: 0, outputTokens: 100 } },
          { clientSessionId: 'polluted-1', surface: 'agy-cli', workspace: '/tmp/sa-isolated/state', status: 'active', title: '你是 Super Agent 全局常驻轻量只读 Router。\n内部提示', ticketIds: [], selfTokenUsage: null },
          { clientSessionId: 'polluted-cwd', surface: 'agy-cli', workspace: '/tmp/sa-isolated/state/router-empty-cwd', status: 'active', title: '内部目录', ticketIds: [], selfTokenUsage: null },
          { clientSessionId: 'idle-1', surface: 'agy-cli', workspace: NO_WORKSPACE, status: 'idle', title: null, ticketIds: [], selfTokenUsage: null },
          { clientSessionId: 'idle-2', surface: 'agy-cli', workspace: NO_WORKSPACE, status: 'idle', title: null, ticketIds: [], selfTokenUsage: null },
          { clientSessionId: 'idle-3', surface: 'agy-cli', workspace: NO_WORKSPACE, status: 'idle', title: null, ticketIds: [], selfTokenUsage: null },
          { clientSessionId: 'idle-4', surface: 'agy-cli', workspace: NO_WORKSPACE, status: 'idle', title: null, ticketIds: [], selfTokenUsage: null },
          { clientSessionId: 'idle-5', surface: 'agy-cli', workspace: NO_WORKSPACE, status: 'idle', title: null, ticketIds: [], selfTokenUsage: null },
        ],
        workspaces: [NO_WORKSPACE],
      }
      panel.deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: snapshot } })

      const ticketIdsInOrder = panel.root.find(el => 'data-ticket-id' in el.attrs).map(el => el.attrs['data-ticket-id'])
      assert.deepEqual(ticketIdsInOrder, ['T-03', 'T-02', 'T-01'], '活跃单应置顶，终态单按更新时间倒序')
      assert.equal(panel.root.byAttr('data-role', 'watchdog-advisories').length, 0, '终态工单的 Watchdog 提醒应隐藏')
      assert.equal(panel.root.byAttr('data-ticket-id', 'T-03')[0]!.byAttr('data-role', 'status')[0]!.textContent, '运行中')
      assert.equal(panel.root.byAttr('data-ticket-id', 'T-03')[0]!.byAttr('data-role', 'ticket-summary')[0]!.textContent, '正在执行测试')
      assert.ok(panel.root.byAttr('data-role', 'kpi-summary')[0]!.textContent.includes('Watchdog 1.2k tok'))
      assert.ok(panel.root.byAttr('data-node', 'pools')[0]!.textContent.includes('2 Pools'))

      const receipts = panel.root.find(el => 'data-outbox-status' in el.attrs)
      assert.equal(receipts.length, 2)
      assert.ok(receipts[0]!.textContent.includes('当前运行任务') && receipts[0]!.textContent.includes('最新审批请求'))
      assert.ok(!receipts[0]!.textContent.includes('[T-03 | kind=approval'))
      assert.ok(receipts[0]!.textContent.includes('待回投'))
      assert.ok(receipts[1]!.textContent.includes('旧已完成任务'))

      const sessionCards = panel.root.find(el => 'data-router-session' in el.attrs)
      assert.equal(sessionCards.length, 1, '面板仅应展示正在使用的真实 Router 会话')
      assert.equal(sessionCards[0]!.attrs['data-router-session'], 'active-s1')
      assert.equal(panel.root.byAttr('data-tab', 'sessions')[0]!.textContent, 'Router1')
      assert.ok(panel.root.byAttr('data-node', 'router')[0]!.textContent.includes('1 在用'))
      assert.equal(panel.root.byAttr('data-action', 'toggle-idle-sessions').length, 0, '不得渲染历史空闲折叠按钮')
    } finally {
      await coordinator.stop()
    }
  })
})

test('13. 面板 failed 不计入运行态且隐藏取消按钮、范围失配横幅可一键显示全部与重置筛选', async () => {
  await withTempDir(async dir => {
    const { coordinator } = await startCoordinator(dir)
    try {
      const hostClient = await openMcpClient(coordinator)
      const panel = await mountPanel(coordinator, hostClient)
      const snapshot = {
        filter: { surface: 'agy-app', workspace: '/some/scoped/dir' },
        policy: coordinator.domain.getAutoRoutePolicy(),
        pools: [
          { poolKey: 'agy-cli', maxWorkers: 10, activeSlots: 2, queuedCount: 0, rateLimited: false, tokenUsage: null },
          { poolKey: 'codex-cli', maxWorkers: 10, activeSlots: 0, queuedCount: 0, rateLimited: false, tokenUsage: null },
        ],
        tickets: [
          { id: 'T-10', poolKey: 'agy-cli', surface: 'agy-app', workspace: NO_WORKSPACE, title: '已失败单', status: 'failed', updatedAt: '2026-12-22T01:00:00.000Z' },
          { id: 'T-11', poolKey: 'agy-cli', surface: 'agy-app', workspace: NO_WORKSPACE, title: '待核对单', status: 'needs_reconcile', updatedAt: '2026-12-22T02:00:00.000Z', waitReason: '等待人工核对' },
        ],
        attentions: [],
        outbox: [],
        routerSessions: [],
        workspaces: [NO_WORKSPACE],
      }
      panel.deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: snapshot } })

      const kpiText = panel.root.byAttr('data-role', 'kpi-summary')[0]!.textContent
      assert.ok(kpiText.includes('1 / 2'), 'failed 不应计入 activeCount')
      const failedCard = panel.root.byAttr('data-ticket-id', 'T-10')[0]!
      assert.equal(failedCard.byAttr('data-action', 'cancel').length, 0, 'failed 工单不应渲染取消按钮')
      assert.equal(failedCard.byAttr('data-action', 'resume').length, 1, 'failed 工单应保留恢复按钮')

      const ticketsTab = panel.root.byAttr('data-tab', 'tickets')[0]!
      assert.equal(ticketsTab.find(el => el.className === 'pulse-dot').length, 1, '有活跃单时工单页签应显示运行脉动点')
      assert.equal(ticketsTab.find(el => el.className === 'tab-alert-dot').length, 1, '有 needs_reconcile 时工单页签应显示提醒点')

      const banners = panel.root.byAttr('data-role', 'scope-banner')
      assert.equal(banners.length, 2, '总览与工单页签均应展示范围失配横幅')
      assert.ok(banners[0]!.textContent.includes('当前筛选范围外有 2 个运行中任务'))

      banners[0]!.byAttr('data-action', 'show-all-scope')[0]!.fire('click')
      await panel.settle()
      assert.deepEqual(panel.toolCalls.at(-1), { name: 'sa_status', arguments: { all: true } })
      assert.equal(panel.root.byAttr('data-tab', 'tickets')[0]!.attrs['data-active'], 'true')

      const resetBtn = panel.root.byAttr('data-action', 'reset-filters')[0]!
      resetBtn.fire('click')
      await panel.settle()
      assert.deepEqual(panel.toolCalls.at(-1), { name: 'sa_status', arguments: {} })
    } finally {
      await coordinator.stop()
    }
  })
})

test('14. 跨工作区运行中任务计数按 holdsSlot 排除 queued，且 Orchestrator 分层证明如实展示别名', async () => {
  await withTempDir(async dir => {
    const { coordinator } = await startCoordinator(dir)
    try {
      const currentSettings = coordinator.domain.getSettings()
      coordinator.domain.updateSettings({
        ...currentSettings,
        pools: {
          ...currentSettings.pools,
          'agy-app': { ...currentSettings.pools['agy-app'], maxWorkers: 1 },
          'agy-cli': { ...currentSettings.pools['agy-cli'], maxWorkers: 1 },
        },
      })
      const wsA = join(dir, 'ws-a')
      const wsB = join(dir, 'ws-b')
      mkdirSync(wsA, { recursive: true })
      mkdirSync(wsB, { recursive: true })
      const clientA = await openMcpClient(coordinator, { 'x-super-agent-surface': 'agy-app', 'x-super-agent-client-session': 'tab-ws-a' })
      const clientB = await openMcpClient(coordinator, { 'x-super-agent-surface': 'agy-app', 'x-super-agent-client-session': 'tab-ws-b' })
      const runningA = await submitTicket(clientA, { surface: 'agy-app', clientSessionId: 'tab-ws-a', title: 'A仓运行任务', workspace: wsA })
      const queuedB = await submitTicket(clientB, {
        surface: 'agy-app',
        clientSessionId: 'tab-ws-b',
        title: 'B仓排队任务',
        workspace: wsB,
      })
      assert.equal(coordinator.domain.get(runningA.id)?.status, 'running')
      assert.equal(coordinator.domain.get(runningA.id)?.holdsSlot, true)
      assert.equal(coordinator.domain.get(queuedB.id)?.status, 'queued')
      assert.equal(coordinator.domain.get(queuedB.id)?.holdsSlot, false)

      const hostClient = await openMcpClient(coordinator)
      const panel = await mountPanel(coordinator, hostClient)
      const wsFilter = panel.root.byAttr('data-role', 'workspace-filter')[0]!
      wsFilter.value = wsB
      wsFilter.fire('change')
      await panel.settle()

      const banners = panel.root.byAttr('data-role', 'scope-banner')
      assert.ok(banners.length >= 1, '筛选到仅含 queued 的工作区 B 时应提示范围外运行中任务')
      assert.ok(banners[0]!.textContent.includes('当前筛选范围外有 1 个运行中任务'))

      banners[0]!.byAttr('data-action', 'show-all-scope')[0]!.fire('click')
      await panel.settle()
      assert.equal(panel.root.byAttr('data-ticket-id', runningA.id).length, 1)
      assert.equal(panel.root.byAttr('data-ticket-id', queuedB.id).length, 1)
      assert.equal(panel.root.byAttr('data-role', 'scope-banner').length, 0)

      panel.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            policy: coordinator.domain.getAutoRoutePolicy(),
            pools: [{ poolKey: 'agy-cli', maxWorkers: 8, activeSlots: 1, queuedCount: 0, rateLimited: false, tokenUsage: null }],
            tickets: [{
              id: 'T-ORCH',
              poolKey: 'agy-cli',
              surface: 'agy-app',
              workspace: wsA,
              title: 'Orchestrator 任务',
              status: 'running',
              holdsSlot: true,
              requestedModel: 'gemini-pro-orchestrator-neon',
              orchestratorConfig: {
                source: 'agy-app',
                planner: 'gemini-4-neon-high',
                executor: 'gemini-helium-high',
                plannerSource: 'agy-app-default',
                executorSource: 'agy-app-default',
              },
              orchestratorProof: {
                source: 'agy-app',
                planner: { requested: 'gemini-4-neon-high', actual: 'gemini-pro-orchestrator-neon', status: 'confirmed' },
                executor: { requested: 'gemini-helium-high', hostRecorded: 'gemini-flash-worker-agy', actual: null, effort: null, status: 'alias_only' },
              },
              updatedAt: '2026-12-22T03:00:00.000Z',
            }],
            attentions: [],
            outbox: [],
            routerSessions: [],
            workspaces: [wsA],
          },
        },
      })
      const evText = panel.root.byAttr('data-role', 'model-evidence')[0]!.textContent
      assert.ok(evText.includes('配置来源: AGY App'))
      assert.ok(evText.includes('Planner: 要求=gemini-4-neon-high · 实际=gemini-pro-orchestrator-neon · 状态=已确认'))
      assert.ok(evText.includes('宿主记录=gemini-flash-worker-agy · 实际模型=未确认 · 实际档位=未确认'))

      const cliBin = resolve(process.cwd(), 'bin/super-agent.mjs')
      const takeoverHome = join(dir, 'home-takeover')
      writeFeaturesSettings(takeoverHome, ['crossSurfaceTakeover'])
      const { stdout: takeoverDry } = await execFile(cliBin, ['takeover', 'sess-dry-123', '--dry-run', '--home', takeoverHome], { encoding: 'utf8' })
      const parsedTakeover = JSON.parse(takeoverDry) as { ok?: boolean; poolKey?: string; sessionId?: string; command?: string }
      assert.equal(parsedTakeover.ok, true)
      assert.equal(parsedTakeover.poolKey, 'agy-cli')
      assert.equal(parsedTakeover.sessionId, 'sess-dry-123')
      assert.equal(parsedTakeover.command, 'agy --conversation sess-dry-123')
    } finally {
      await coordinator.stop()
    }
  })
})

test('15. 页签栏隐藏垂直滚动条且 Outbox 拓扑节点仅对 pending 置为活跃', async () => {
  const html = renderPanelHtml()
  const tabBarCss = html.match(/\.tab-bar\s*\{[^}]*\}/)?.[0] ?? ''
  const tabBtnCss = html.match(/\.tab-btn\s*\{[^}]*\}/)?.[0] ?? ''
  const takeoverBoxCss = html.match(/\.takeover-box\s*\{[^}]*\}/)?.[0] ?? ''
  assert.ok(tabBarCss.includes('overflow-y: hidden;'))
  assert.ok(tabBarCss.includes('scrollbar-width: none;'))
  assert.ok(html.includes('.tab-bar::-webkit-scrollbar'))
  assert.ok(!tabBtnCss.includes('margin-bottom: -1px'))
  assert.ok(takeoverBoxCss.includes('overflow-y: hidden;'))

  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    ensurePaths(paths)
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['crossSurfaceTakeover', 'rexObserver']),
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      adapters: { 'agy-cli': new InMemoryExecutorAdapter() },
    })
    await coordinator.start()
    try {
      const hostClient = await openMcpClient(coordinator)
      const panel = await mountPanel(coordinator, hostClient)
      const basePayload = {
        policy: coordinator.domain.getAutoRoutePolicy(),
        pools: [{ poolKey: 'agy-cli', maxWorkers: 8, activeSlots: 0, queuedCount: 0, rateLimited: false, tokenUsage: null }],
        tickets: [],
        attentions: [],
        routerSessions: [],
        workspaces: [],
      }
      panel.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            ...basePayload,
            outbox: [
              { id: 'o-sent', status: 'sent', kind: 'reply', text: '已完成' },
              { id: 'o-dropped', status: 'dropped', kind: 'notice', text: '已丢弃' },
            ],
          },
        },
      })
      const outboxIdle = panel.root.byAttr('data-node', 'outbox')[0]!
      assert.equal(outboxIdle.attrs['data-active'], 'false')

      panel.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            ...basePayload,
            outbox: [
              { id: 'o-sent', status: 'sent', kind: 'reply', text: '已完成' },
              { id: 'o-dropped', status: 'dropped', kind: 'notice', text: '已丢弃' },
              { id: 'o-pending', status: 'pending', kind: 'notice', text: '待回投' },
            ],
          },
        },
      })
      const outboxPending = panel.root.byAttr('data-node', 'outbox')[0]!
      assert.equal(outboxPending.attrs['data-active'], 'true')
    } finally {
      await coordinator.stop()
    }
  })
})

test('16. 面板总览按 deliveryStage 区分已证实完成与待合入/核实并在 Worker 页签显示告警点', async () => {
  await withTempDir(async dir => {
    const { coordinator } = await startCoordinator(dir)
    try {
      const client = await openMcpClient(coordinator)
      const panel = await mountPanel(coordinator, client)
      const base = {
        pools: [],
        attentions: [],
        outbox: [],
        routerSessions: [],
        workspaces: [],
      }
      panel.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            ...base,
            tickets: [
              { id: 'T-901', title: '已合入', mode: 'write', role: 'worker', status: 'completed', deliveryStage: 'delivered', holdsSlot: false, surface: 'agy-cli', poolKey: 'agy-cli', workspace: NO_WORKSPACE, updatedAt: new Date().toISOString() },
              { id: 'T-902', title: '待合入', mode: 'write', role: 'worker', status: 'completed', deliveryStage: 'committed_unmerged', holdsSlot: false, surface: 'agy-cli', poolKey: 'agy-cli', workspace: NO_WORKSPACE, updatedAt: new Date().toISOString() },
            ],
          },
        },
      })
      const checkEl = panel.root.find(n => n.className.includes('kpi-check'))[0]!
      const toggleText = panel.root.byAttr('data-action', 'toggle-kpi')[0]!.textContent
      const workerTab = panel.root.byAttr('data-tab', 'tickets')[0]!
      assert.notEqual(checkEl.attrs['data-state'], 'ok', '存在未合入工单时总览不得显示全完成 ok 勾标')
      assert.ok(toggleText.includes('1 / 2') && toggleText.includes('待合入/核实 1'), `实际 KPI 文案: ${toggleText}`)
      assert.ok(workerTab.find(n => n.className.includes('tab-alert-dot')).length === 1, 'Worker 页签应显示告警点')

      panel.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            ...base,
            tickets: [
              { id: 'T-901', title: '已合入1', mode: 'write', role: 'worker', status: 'completed', deliveryStage: 'delivered', holdsSlot: false, surface: 'agy-cli', poolKey: 'agy-cli', workspace: NO_WORKSPACE, updatedAt: new Date().toISOString() },
              { id: 'T-902', title: '已合入2', mode: 'write', role: 'worker', status: 'completed', deliveryStage: 'delivered', holdsSlot: false, surface: 'agy-cli', poolKey: 'agy-cli', workspace: NO_WORKSPACE, updatedAt: new Date().toISOString() },
            ],
          },
        },
      })
      const checkOk = panel.root.find(n => n.className.includes('kpi-check'))[0]!
      assert.equal(checkOk.attrs['data-state'], 'ok', '全部 delivered 时总览应显示 ok 勾标')
    } finally {
      await coordinator.stop()
    }
  })
})
