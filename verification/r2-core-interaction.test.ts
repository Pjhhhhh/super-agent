import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import vm from 'node:vm'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  NO_WORKSPACE_SCOPE,
  type DeliveryAck,
  type ExecutorCapabilities,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type LaunchContext,
  type PoolKey,
  type QuiescenceState,
  type WorkerHandle,
  type WorkerInput,
} from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { codexInboxDisplay } from '../src/inbox.ts'
import type { DesktopNotificationEvent } from '../src/outbox-relay.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { resolvePaths } from '../src/paths.ts'

const execFileAsync = promisify(execFile)
const CLI_BIN = resolve('bin/super-agent.mjs')
const HOOK_BIN = resolve('bin/auto-route-hook.mjs')
const BRIDGE_BIN = resolve('bin/router-mcp-bridge.mjs')

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'sa-r2-'))
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeSettings(maxWorkers = 10): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers },
    },
  }
}

class R2MockAdapter implements HostWorkerAdapter {
  readonly launched: Array<{ ctx: LaunchContext; handle: WorkerHandle; startedAtMs: number }> = []
  readonly delivered: Array<{ handle: WorkerHandle; batch: readonly WorkerInput[] }> = []
  readonly stopped: string[] = []
  readonly sessions = new Map<string, { quiescent: boolean }>()
  readonly capabilities: ExecutorCapabilities = {
    canSteerInFlight: true,
    canDeliverWhenIdle: true,
    canStopHard: true,
    canResume: true,
    canCollectMissedResult: false,
    supportsAttentionBridge: false,
    isolation: 'none',
  }

  constructor(readonly adapter: 'agy-cli' | 'codex-app-server') {}

  async startAssignment(ctx: LaunchContext): Promise<WorkerHandle> {
    const handle: WorkerHandle = {
      adapter: this.adapter,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
      hostSessionId: `${this.adapter}-${ctx.ticketId}-g${ctx.generation}`,
      hostTurnId: `turn-${ctx.generation}`,
    }
    this.sessions.set(ctx.assignmentId, { quiescent: false })
    this.launched.push({ ctx, handle, startedAtMs: Date.now() })
    return handle
  }

  async deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
    this.delivered.push({ handle, batch: batch.map(i => ({ ...i })) })
    return { attemptId: batch[0]!.attemptId, accepted: true, hostTurnId: `turn-d-${this.delivered.length}` }
  }

  async requestStop(handle: WorkerHandle): Promise<void> {
    this.stopped.push(handle.assignmentId)
    const state = this.sessions.get(handle.assignmentId)
    if (state) state.quiescent = true
  }

  async confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState> {
    return { quiescent: this.sessions.get(handle.assignmentId)?.quiescent ?? true }
  }

  markExited(assignmentId: string): void {
    const state = this.sessions.get(assignmentId)
    if (state) state.quiescent = true
  }
}

async function mcpInit(port: number, token: string, headers: Record<string, string>) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(res.status, 200)
  const sid = res.headers.get('mcp-session-id')
  assert.ok(sid)
  return sid
}

async function mcpCall<T = Record<string, unknown>>(
  port: number,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: T; rawText: string; textJson: T | null }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1e6),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const json = await res.json() as {
    result?: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: T }
    error?: { message?: string }
  }
  if (json.error) {
    return { isError: true, data: {} as T, rawText: json.error.message ?? '', textJson: null }
  }
  const rawText = json.result?.content?.[0]?.text ?? ''
  let textJson: T | null = null
  try { textJson = JSON.parse(rawText) as T } catch {}
  return {
    isError: Boolean(json.result?.isError),
    data: (json.result?.structuredContent ?? textJson ?? {}) as T,
    rawText,
    textJson,
  }
}

async function workerCall(
  port: number,
  workerToken: string,
  name: 'sa_worker_progress' | 'sa_worker_attention' | 'sa_worker_report',
  args: Record<string, unknown>,
) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${workerToken}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1e6),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  return await res.json() as { result?: { structuredContent?: Record<string, unknown> }; error?: { message?: string } }
}

function runHookSubprocess(args: string[], payload: unknown, envExtra: Record<string, string> = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise, reject) => {
    const cleanEnv: Record<string, string | undefined> = { ...process.env, ...envExtra }
    delete cleanEnv.ANTIGRAVITY_LS_ADDRESS
    delete cleanEnv.ANTIGRAVITY_CSRF_TOKEN
    delete cleanEnv.ANTIGRAVITY_CONVERSATION_ID
    delete cleanEnv.ANTIGRAVITY_PROJECT_ID
    delete cleanEnv.SA_WORKER_HOST
    delete cleanEnv.SA_ASSIGNMENT_ID
    delete cleanEnv.SA_TICKET_ID
    const child = spawn(process.execPath, [HOOK_BIN, ...args], {
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolvePromise({ code: code ?? -1, stdout, stderr }))
    child.stdin.end(JSON.stringify(payload))
  })
}

class BridgeRpcClient {
  private readonly child
  private readonly pending = new Map<number, (msg: any) => void>()
  private buf = ''
  private nextId = 1

  constructor(cwd: string, homeDir: string, surface: PoolKey, clientSessionId?: string) {
    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      SUPER_AGENT_HOME: homeDir,
    }
    delete env.ANTIGRAVITY_CONVERSATION_ID
    delete env.CODEX_THREAD_ID
    if (clientSessionId) {
      if (surface === 'codex-cli') env.CODEX_THREAD_ID = clientSessionId
      else env.ANTIGRAVITY_CONVERSATION_ID = clientSessionId
    }
    this.child = spawn(process.execPath, [BRIDGE_BIN, '--surface', surface, '--home', homeDir], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', chunk => {
      this.buf += chunk
      let nl: number
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim()
        this.buf = this.buf.slice(nl + 1)
        if (!line) continue
        try {
          const msg = JSON.parse(line)
          if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const fn = this.pending.get(msg.id)!
            this.pending.delete(msg.id)
            fn(msg)
          }
        } catch {}
      }
    })
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Bridge RPC 超时: ${method}`))
      }, 5000)
      this.pending.set(id, msg => {
        clearTimeout(timer)
        resolvePromise(msg)
      })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  async close(): Promise<void> {
    this.child.stdin.end()
    await new Promise<void>(resolvePromise => {
      const t = setTimeout(() => {
        this.child.kill()
        resolvePromise()
      }, 1500)
      this.child.once('close', () => {
        clearTimeout(t)
        resolvePromise()
      })
    })
  }
}

class R2FakeElement {
  readonly attrs: Record<string, string> = {}
  readonly listeners = new Map<string, ((event: unknown) => void)[]>()
  children: (R2FakeElement | string)[] = []
  value = ''
  checked = false
  disabled = false
  className = ''
  constructor(readonly tagName: string) {}
  setAttribute(name: string, value: unknown): void { this.attrs[name] = String(value) }
  append(...nodes: (R2FakeElement | string)[]): void { this.children.push(...nodes) }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  get textContent(): string {
    return this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join('')
  }
  set textContent(v: string) { this.children = v === '' ? [] : [v] }
  find(pred: (el: R2FakeElement) => boolean): R2FakeElement[] {
    const out: R2FakeElement[] = pred(this) ? [this] : []
    for (const c of this.children) if (typeof c !== 'string') out.push(...c.find(pred))
    return out
  }
  byAttr(name: string, val: string): R2FakeElement[] { return this.find(el => el.attrs[name] === val) }
}

async function mountR2Panel(port: number, token: string, sid: string) {
  const html = renderPanelHtml()
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html)
  assert.ok(scriptMatch)
  const root = new R2FakeElement('main')
  const msgListeners: Array<(ev: { data: unknown }) => void> = []
  let inflight = 0
  const deliver = (data: unknown) => { for (const fn of msgListeners) fn({ data }) }
  const respond = async (msg: { id?: number; method?: string; params?: any }) => {
    inflight += 1
    try {
      if (msg.method === 'ui/initialize') {
        deliver({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion,
            hostCapabilities: { serverTools: {} },
            hostContext: { theme: 'dark', styles: { variables: {} } },
          },
        })
      } else if (msg.method === 'tools/call') {
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Mcp-Session-Id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? 1, method: 'tools/call', params: msg.params }),
        })
        const payload = await res.json() as { result?: unknown; error?: unknown }
        deliver({ jsonrpc: '2.0', id: msg.id, ...(payload.error ? { error: payload.error } : { result: payload.result }) })
      }
    } finally {
      inflight -= 1
    }
  }
  const sandbox = {
    document: {
      activeElement: null as { tagName: string } | null,
      getElementById: () => root,
      createElement: (tag: string) => new R2FakeElement(tag),
      documentElement: { scrollHeight: 640, style: { setProperty: () => {} } },
    },
    window: {
      parent: { postMessage: (msg: { id?: number; method?: string; params?: any }) => { void respond(msg) } },
      addEventListener: (type: string, fn: (ev: { data: unknown }) => void) => {
        if (type === 'message') msgListeners.push(fn)
      },
    },
    setInterval: () => 0,
  }
  vm.runInNewContext(scriptMatch[1]!, sandbox)
  for (let stable = 0; stable < 3;) {
    await new Promise(r => setTimeout(r, 10))
    stable = inflight === 0 ? stable + 1 : 0
  }
  return { root }
}

async function enableAutoRoutePolicy(port: number, token: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/policy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ defaultMode: 'auto-route', resetSurfaces: true }),
  })
  assert.equal(res.status, 200)
}

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' })
  writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
}

test('R2-1 (T28): 完整表达链路按工作目标沟通、安全标题归一化、保留内部精确数据与紧凑载荷', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const ws = join(dir, 'repo-r2-t28')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const agy = new R2MockAdapter('agy-cli')
    const notifications: DesktopNotificationEvent[] = []
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy },
      desktopNotifier: ev => notifications.push(ev),
    })
    const port = await coord.start()
    try {
      await enableAutoRoutePolicy(port, coord.authToken)
      const sid = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-t28',
        'x-super-agent-workspace': realWs,
      })

      const secretBody = '请帮我排查登录 401 报错并补充单测。不要在标题泄露 sk-live-secret1234567890abcd 与 password=mySuperPassword99，同时保留正文里的 T-99 引用。'
      const longInstructions = `${secretBody}\n${'背景详情补充说明。'.repeat(280)}`
      const submitRes = await mcpCall<{
        workspace: string
        notice: string
        tickets: Array<{ id: string; title: string; workspace: string; foregroundRevision: number }>
      }>(port, coord.authToken, sid, 'sa_submit', {
        opId: 'r2-t28-sub-1',
        message: '提交三项测试工作',
        tasks: [
          { title: '修复「登录/OAuth」401 & 边界', instructions: longInstructions, mode: 'live_read' },
          { title: '', instructions: secretBody, mode: 'live_read' },
          {
            title: '请帮我把超长标题含 sk-live-secret1234567890abcd 与多段说明压缩成安全摘要。后面这段超长补充不应整段塞进标题' + '补充内容'.repeat(30),
            instructions: '检查接口返回结构',
            mode: 'live_read',
          },
        ],
      })
      assert.equal(submitRes.isError, false, submitRes.rawText)
      assert.equal(notifications.length, 0, '普通 sa_submit 派单不得触发桌面弹窗')
      assert.ok(submitRes.rawText.length < 4096, `sa_submit 载荷须保持紧凑 (<4096B)，实际=${submitRes.rawText.length}`)
      assert.equal(submitRes.rawText.includes('背景详情补充说明'), false, 'sa_submit 不得回传完整 instructions')

      const [t1, t2, t3] = submitRes.data.tickets
      assert.equal(t1!.title, '修复「登录/OAuth」401 & 边界', '显式合法标题必须原样保留')
      assert.ok(t2!.title.includes('排查登录 401 报错并补充单测') && t2!.title.length <= 48, `缺标题应安全概括: ${t2!.title}`)
      assert.equal(t2!.title.includes('sk-live-secret1234567890abcd'), false, '缺标题概括绝不能泄露密钥')
      assert.equal(t2!.title.includes('mySuperPassword99'), false, '缺标题概括绝不能泄露口令')
      assert.ok(t3!.title.length <= 80 && !t3!.title.includes('sk-live-secret1234567890abcd'), `长标题须安全限长并脱敏: ${t3!.title}`)

      assert.equal(submitRes.data.notice.includes(t1!.title), true, 'sa_submit.notice 应按工作目标确认')
      assert.equal(submitRes.data.notice.includes(t1!.id), false, 'sa_submit.notice 日常不强制播报 T-xx')
      assert.equal(submitRes.data.notice.includes(realWs), false, 'sa_submit.notice 日常不强制播报物理目录')
      assert.equal(submitRes.textJson!.tickets[0]!.id, t1!.id, '内部 MCP JSON 必须保留精确 ID')
      assert.equal(submitRes.textJson!.tickets[0]!.workspace, realWs, '内部 MCP JSON 必须保留精确 workspace')
      assert.equal(submitRes.textJson!.tickets[0]!.foregroundRevision, 0, '内部 MCP JSON 必须保留 foregroundRevision')

      const ctrlAndSecretSub = await mcpCall<{ tickets: Array<{ id: string; title: string }> }>(
        port, coord.authToken, sid, 'sa_submit', {
          opId: 'r2-t28-sub-edge',
          message: '边界清洗验证',
          tasks: [
            {
              title: '\u0007\u0000\u001b',
              instructions: '核对配置含 {"password": "jsonSecret99"} 与 token=tokSecret77 及 https://alice:urlPass88@example.com/api',
              mode: 'live_read',
            },
            {
              title: '🚀'.repeat(85),
              instructions: '验证 Emoji 截断不破坏代理对',
              mode: 'live_read',
            },
          ],
        },
      )
      assert.equal(ctrlAndSecretSub.isError, false, ctrlAndSecretSub.rawText)
      const [tCtrl, tEmoji] = ctrlAndSecretSub.data.tickets
      assert.ok(tCtrl!.title.length > 0 && tCtrl!.title.includes('核对配置'), `纯控制字符标题须安全回退正文: ${tCtrl!.title}`)
      assert.equal(tCtrl!.title.includes('jsonSecret99'), false, 'JSON 引号 password 必须脱敏')
      assert.equal(tCtrl!.title.includes('tokSecret77'), false, 'token= 值必须脱敏')
      assert.equal(tCtrl!.title.includes('urlPass88'), false, 'URL 内嵌凭据必须脱敏')
      assert.equal(Array.from(tEmoji!.title).length, 80, '超长 Emoji 标题应按码点截断至 80')
      assert.equal(tEmoji!.title.isWellFormed(), true, 'Emoji 截断不得产生孤立 UTF-16 代理项')

      const readT1 = await mcpCall<{ items: Array<{ text?: string }> }>(port, coord.authToken, sid, 'sa_read', { ref: `ticket:${t1!.id}` })
      assert.equal(readT1.isError, false)
      assert.ok(JSON.stringify(readT1.data).includes('T-99'), '不得全局替换用户正文中的 T-99 引用')

      const statusById = await mcpCall<{ tickets: Array<{ id: string; title: string; workspace: string; foregroundRevision: number }> }>(
        port, coord.authToken, sid, 'sa_status', { id: t1!.id },
      )
      assert.equal(statusById.isError, false)
      const matchedT1 = statusById.textJson!.tickets.find(t => t.id === t1!.id)
      assert.ok(matchedT1, 'sa_status 精确 ID 查询必须返回对应工单')
      assert.equal(matchedT1.title, t1!.title)
      assert.equal(matchedT1.workspace, realWs)
      assert.equal(matchedT1.foregroundRevision, 0)

      const cliStatusOut = await execFileAsync(
        process.execPath,
        [CLI_BIN, 'status', '--workspace', realWs, '--home', homeDir],
        { cwd: realWs, env: { ...process.env, HOME: join(dir, 'cli-home-t28') }, encoding: 'utf8' },
      )
      const cliStatusParsed = JSON.parse(cliStatusOut.stdout) as { tickets: Array<{ id: string; title: string; workspace: string }> }
      const cliT1 = cliStatusParsed.tickets.find(t => t.id === t1!.id)
      assert.ok(cliT1, '旧 CLI status 命令必须继续兼容并返回精确 ID')
      assert.equal(cliT1.title, t1!.title)
      assert.equal(cliT1.workspace, realWs)

      const envNoHome = { SUPER_AGENT_HOME: homeDir }
      const postAgy = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PostToolUse', '--home', homeDir],
        {
          conversationId: 'win-t28',
          toolCall: { name: 'sa_submit', args: { workspace: realWs } },
          toolResponse: { isError: false },
          workspacePaths: [realWs],
        },
        envNoHome,
      )
      const agyPostJson = JSON.parse(postAgy.stdout) as Record<string, unknown>
      assert.deepEqual(agyPostJson, {}, 'AGY PostToolUse 必须输出合法空对象，禁止输出不支持的 injectSteps 或覆盖结果')
      assert.equal('injectSteps' in agyPostJson, false)
      assert.equal('overwriteResult' in agyPostJson, false)

      const postCodex = await runHookSubprocess(
        ['--host', 'codex', '--event', 'PostToolUse', '--home', homeDir],
        {
          session_id: 'codex-t28',
          tool_name: 'mcp__super-agent__sa_submit',
          tool_input: { workspace: realWs },
          tool_response: { isError: false },
          cwd: realWs,
        },
        envNoHome,
      )
      assert.deepEqual(JSON.parse(postCodex.stdout), {})

      const sentTurns: string[] = []
      const deliverCodex = codexInboxDisplay({
        async request(method, params) {
          if (method === 'thread/read') {
            return {
              thread: {
                id: 'thr-r2',
                cwd: realWs,
                status: { type: 'idle' },
                turns: sentTurns.length
                  ? [{
                      id: 'turn-done',
                      status: 'completed',
                      items: [
                        { type: 'userMessage', content: [{ type: 'text', text: sentTurns[0]! }] },
                        { type: 'agentMessage', text: '已按工作目标汇报完成' },
                      ],
                    }]
                  : [],
              },
            } as any
          }
          const text = (params as { input: Array<{ text: string }> }).input[0]!.text
          sentTurns.push(text)
          return { turn: { id: 'turn-done' } } as any
        },
        async waitForCompletion() {},
      }, 'thr-r2', realWs, { allowModelTurn: true })
      const proof = await deliverCodex([{
        id: 'ob-1',
        ticketId: t1!.id,
        title: t1!.title,
        kind: 'reply',
        text: '已修复 401 并通过 12 项单测',
      }])
      assert.equal(proof.kind, 'native_turn_verified')
      assert.ok(sentTurns[0]!.includes('按工作目标标题'), 'codexInboxDisplay 汇报指令应要求按工作目标标题汇报')
      assert.ok(sentTurns[0]!.includes(`"ticket":"${t1!.id}"`) && sentTurns[0]!.includes(t1!.title), 'codexInboxDisplay 机器数据须保留精确 ID 与标题')

      const panel = await mountR2Panel(port, coord.authToken, sid)
      const card = panel.root.byAttr('data-ticket-id', t1!.id)[0]!
      assert.ok(card)
      const firstStrong = card.find(el => el.tagName === 'strong')[0]!
      assert.equal(firstStrong.textContent, t1!.title, '面板工单卡片主标题应优先展示工作目标标题')
      assert.equal(card.byAttr('data-role', 'ticket-id')[0]!.textContent, t1!.id, '面板次级标签保留精确 ID')
    } finally {
      await coord.stop()
    }
  })
})

test('R2-2 (T30): 单窗并发两项工作、普通交流不干扰、定向追问/暂停/恢复、同名安全隔离、近期终态追问与接管后版本贯通', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const ws = join(dir, 'repo-r2-t30')
    initGitRepo(ws)
    const realWs = realpathSync(ws)
    const agy = new R2MockAdapter('agy-cli')
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy },
      residentRouterHandler: async input => ({
        reply: `ok:${JSON.stringify({
          active: input.snapshot.activeTickets.map(t => t.title),
          recent: input.snapshot.recentTerminalTickets.map(t => t.title),
        })}`,
      }),
    })
    const port = await coord.start()
    try {
      await enableAutoRoutePolicy(port, coord.authToken)
      const sid = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-main',
        'x-super-agent-workspace': realWs,
      })

      const subA = await mcpCall<{ tickets: Array<{ id: string; title: string; foregroundRevision: number }> }>(
        port, coord.authToken, sid, 'sa_submit', {
          opId: 'r2-30-a',
          message: '查登录问题',
          tasks: [{ title: '排查登录 401 根因', instructions: '分析认证中间件日志与单测', mode: 'live_read' }],
        },
      )
      const subB = await mcpCall<{ tickets: Array<{ id: string; title: string; foregroundRevision: number }> }>(
        port, coord.authToken, sid, 'sa_submit', {
          opId: 'r2-30-b',
          message: '修改前端表单并补单测',
          tasks: [{ title: '调整前端表单并补充测试', instructions: '修改表单校验逻辑并补单测', mode: 'write', isolateWorktree: true }],
        },
      )
      assert.equal(subA.isError, false)
      assert.equal(subB.isError, false)
      const idA = subA.data.tickets[0]!.id
      const idB = subB.data.tickets[0]!.id
      await coord.runDispatchTick()
      assert.equal(coord.domain.get(idA)!.status, 'running')
      assert.equal(coord.domain.get(idB)!.status, 'running')
      assert.equal(agy.launched.length, 2, '两项工作必须实际并发启动')

      const chatHook = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'win-main',
          invocationNum: 0,
          lastUserInput: '顺便解释一下 OAuth PKCE 原理',
          workspacePaths: [realWs],
        },
      )
      assert.equal(chatHook.code, 0)
      const chatParsed = JSON.parse(chatHook.stdout) as { terminationBehavior?: string; errorMessage?: unknown; injectSteps?: Array<{ errorMessage?: { userMessage?: string } }> }
      assert.equal(chatParsed.terminationBehavior, 'terminate')
      assert.equal(chatParsed.errorMessage, undefined)
      const chatDirective = chatParsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''
      assert.ok(chatDirective.includes('排查登录 401 根因') && chatDirective.includes('调整前端表单并补充测试'))
      assert.equal(coord.domain.listSummaries({ all: true }).length, 2, '普通交流不得新建额外工单')

      const followB = await mcpCall<{ ticket: { id: string; foregroundRevision: number } }>(
        port, coord.authToken, sid, 'sa_follow', {
          opId: 'r2-30-follow-b',
          id: idB,
          foregroundRevision: 0,
          text: '补充空值提交边界用例',
        },
      )
      assert.equal(followB.isError, false, followB.rawText)
      assert.equal(followB.textJson!.ticket.foregroundRevision, 0)
      await coord.runDispatchTick()
      assert.equal(agy.delivered.filter(d => d.handle.hostSessionId.includes(idB)).length, 1, '仅目标工作 B 收到追问输入')
      assert.equal(agy.delivered.filter(d => d.handle.hostSessionId.includes(idA)).length, 0, '无关工作 A 零干扰')

      const pauseB = await mcpCall<{ ticket: { id: string; status: string; foregroundRevision: number } }>(
        port, coord.authToken, sid, 'sa_control', {
          opId: 'r2-30-pause-b',
          id: idB,
          action: 'pause',
          foregroundRevision: 0,
        },
      )
      assert.equal(pauseB.isError, false, pauseB.rawText)
      assert.equal(pauseB.textJson!.ticket.foregroundRevision, 0)
      await coord.runDispatchTick()
      assert.equal(coord.domain.get(idB)!.status, 'paused')
      assert.equal(coord.domain.get(idA)!.status, 'running', '暂停 B 不得影响 A')

      const resumeB = await mcpCall<{ ticket: { id: string; status: string; foregroundRevision: number } }>(
        port, coord.authToken, sid, 'sa_control', {
          opId: 'r2-30-resume-b',
          id: idB,
          action: 'resume',
          foregroundRevision: 0,
        },
      )
      assert.equal(resumeB.isError, false, resumeB.rawText)
      await coord.runDispatchTick()
      assert.equal(coord.domain.get(idB)!.status, 'running')
      assert.equal(coord.domain.get(idA)!.status, 'running')

      const statusBoth = await mcpCall<{ tickets: Array<{ id: string; title: string; status: string }> }>(
        port, coord.authToken, sid, 'sa_status', {},
      )
      assert.equal(statusBoth.isError, false)
      assert.equal(statusBoth.data.tickets.length, 2, 'sa_status 须准确汇总当前两项并发工作')
      assert.ok(statusBoth.rawText.includes('排查登录 401 根因') && statusBoth.rawText.includes('调整前端表单并补充测试'))

      const dupSub = await mcpCall<{ tickets: Array<{ id: string; title: string }> }>(
        port, coord.authToken, sid, 'sa_submit', {
          opId: 'r2-30-dup',
          message: '两项同名工作',
          tasks: [
            { title: '核对回归日志', instructions: '核对服务 A 日志', mode: 'live_read' },
            { title: '核对回归日志', instructions: '核对服务 B 日志', mode: 'live_read' },
          ],
        },
      )
      const [dup1, dup2] = dupSub.data.tickets
      await coord.runDispatchTick()
      const fuzzyPause = await mcpCall(port, coord.authToken, sid, 'sa_control', {
        opId: 'r2-30-fuzzy',
        id: '核对回归日志',
        action: 'pause',
      })
      assert.equal(fuzzyPause.isError, true, '后端绝不允许按标题模糊控制')
      const missingPause = await mcpCall(port, coord.authToken, sid, 'sa_control', {
        opId: 'r2-30-missing',
        id: 'T-99999',
        action: 'pause',
      })
      assert.equal(missingPause.isError, true, '缺失目标编号必须拒绝执行')
      assert.equal(coord.domain.get(dup1!.id)!.status, 'running')
      assert.equal(coord.domain.get(dup2!.id)!.status, 'running')

      const sidV2 = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-v2',
        'x-super-agent-workspace': realWs,
      })
      const tkRes = await mcpCall(port, coord.authToken, sidV2, 'sa_takeover', {
        opId: 'r2-30-tk-dup1',
        scope: 'ticket',
        ticketIds: [dup1!.id],
        foregroundRevision: 0,
      })
      assert.equal(tkRes.isError, false, tkRes.rawText)

      const staleFromOld = await mcpCall(port, coord.authToken, sid, 'sa_control', {
        opId: 'r2-30-stale-old',
        id: dup1!.id,
        action: 'pause',
        foregroundRevision: 0,
      })
      assert.equal(staleFromOld.isError, true, '接管后旧窗口过期版本必须被拒绝且不得回落至同名另一工单')
      assert.equal(coord.domain.get(dup2!.id)!.status, 'running', '同名另一工单状态不得受影响')

      const statusV2 = await mcpCall<{ tickets: Array<{ id: string; foregroundRevision: number }> }>(
        port, coord.authToken, sidV2, 'sa_status', {},
      )
      assert.equal(statusV2.isError, false)
      const parsedFromContentText = JSON.parse(statusV2.rawText) as {
        tickets: Array<{ id: string; foregroundRevision: number }>
      }
      const dup1FromText = parsedFromContentText.tickets.find(t => t.id === dup1!.id)!
      assert.equal(dup1FromText.foregroundRevision, 1, 'sa_status content[0].text 必须保留真实非零 foregroundRevision')

      const staleFromV2 = await mcpCall(port, coord.authToken, sidV2, 'sa_control', {
        opId: 'r2-30-stale-v2',
        id: dup1!.id,
        action: 'pause',
        foregroundRevision: 0,
      })
      assert.equal(staleFromV2.isError, true, '新窗口使用过期版本 0 必须被拒绝')

      const validFromV2 = await mcpCall<{ ticket: { id: string; foregroundRevision: number } }>(
        port, coord.authToken, sidV2, 'sa_control', {
          opId: 'r2-30-valid-v2',
          id: dup1!.id,
          action: 'pause',
          foregroundRevision: dup1FromText.foregroundRevision,
        },
      )
      assert.equal(validFromV2.isError, false, `凭 sa_status 文本中版本控制应成功: ${validFromV2.rawText}`)
      assert.equal(validFromV2.textJson!.ticket.foregroundRevision, 1)

      const waitRes = await mcpCall<{ tickets: Array<{ id: string; foregroundRevision: number }> }>(
        port, coord.authToken, sidV2, 'sa_wait', { ticketIds: [dup1!.id], timeoutMs: 200 },
      )
      assert.equal(waitRes.isError, false)
      assert.equal(waitRes.textJson!.tickets[0]!.foregroundRevision, 1, 'sa_wait content[0].text 必须保留 foregroundRevision')

      const subFail = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sid, 'sa_submit', {
        opId: 'r2-30-fail',
        message: '验证失败项',
        tasks: [{ title: '校验外部接口超时', instructions: '验证失败路径', mode: 'live_read' }],
      })
      const subCancel = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sid, 'sa_submit', {
        opId: 'r2-30-cancel',
        message: '验证取消项',
        tasks: [{ title: '旧版脚本清理', instructions: '清理旧脚本', mode: 'live_read' }],
      })
      const subDone2 = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sid, 'sa_submit', {
        opId: 'r2-30-done2',
        message: '验证第四项终态触发截断',
        tasks: [{ title: '梳理缓存命中率报告', instructions: '统计命中率', mode: 'live_read' }],
      })
      await coord.runDispatchTick()
      const idFail = subFail.data.tickets[0]!.id
      const idCancel = subCancel.data.tickets[0]!.id
      const idDone2 = subDone2.data.tickets[0]!.id

      const finishTicket = async (tid: string, summary: string, accepted: boolean) => {
        const view = coord.domain.get(tid)!
        agy.markExited(view.assignmentId!)
        const tok = readFileSync(coord.domain.workerTokenPathFor(tid, view.assignmentId!, view.generation), 'utf8').trim()
        await workerCall(port, tok, 'sa_worker_report', {
          summary,
          accepted,
          requirementsVersion: view.requirementsVersion,
        })
      }
      await finishTicket(idA, '已定位 401 源于令牌时钟偏移，测试通过', true)
      await finishTicket(idFail, '外部接口鉴权失败 token sk-live-secret1234567890abcd', false)
      await mcpCall(port, coord.authToken, sid, 'sa_control', { opId: 'r2-30-do-cancel', id: idCancel, action: 'cancel' })
      await coord.runDispatchTick()
      await finishTicket(idDone2, '缓存命中率 94.2%，无阻塞项', true)

      const firstDrainHook = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        { conversationId: 'win-main', invocationNum: 0, lastUserInput: '收一下回执', workspacePaths: [realWs] },
      )
      assert.equal(firstDrainHook.code, 0)
      assert.equal(
        coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-main', workspace: realWs }).length,
        0,
        '回执已被首次 active 心跳消费',
      )

      const countBeforeFollowup = coord.domain.listSummaries({ all: true }).length
      const launchesBeforeFollowup = agy.launched.length
      const afterAckHbRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({ surface: 'agy-cli', clientSessionId: 'win-main', workspace: realWs, status: 'active' }),
      })
      const afterAckHb = await afterAckHbRes.json() as {
        deliveredOutbox: unknown[]
        recentTerminalTickets: Array<{
          id: string
          title: string
          status: string
          workspace: string
          foregroundRevision: number
          summary: string | null
          updatedAt: string
        }>
        recentTerminalTicketsTruncated: boolean
      }
      assert.equal(afterAckHb.deliveredOutbox.length, 0, '已消费 Outbox 不再重复回投')
      assert.equal(afterAckHb.recentTerminalTickets.length, 3, 'recentTerminalTickets 有界为最近 3 条')
      assert.equal(afterAckHb.recentTerminalTicketsTruncated, true, '超过 3 条终态须标明截断')
      const cancelledRecent = afterAckHb.recentTerminalTickets.find(t => t.id === idCancel)
      assert.ok(cancelledRecent && cancelledRecent.status === 'cancelled', 'recentTerminalTickets 须覆盖 cancelled 终态')
      assert.ok(typeof cancelledRecent.summary === 'string' && cancelledRecent.summary.length > 0, 'cancelled 终态须回退保留可读摘要而非 null')
      assert.equal(
        afterAckHb.recentTerminalTickets.every(t =>
          t.workspace === realWs
          && typeof t.foregroundRevision === 'number'
          && typeof t.updatedAt === 'string'
          && !String(t.summary ?? '').includes('sk-live-secret1234567890abcd'),
        ),
        true,
        'recentTerminalTickets 须带版本、目录、时间且摘要脱敏',
      )
      for (let i = 1; i < afterAckHb.recentTerminalTickets.length; i += 1) {
        assert.ok(
          afterAckHb.recentTerminalTickets[i - 1]!.updatedAt >= afterAckHb.recentTerminalTickets[i]!.updatedAt,
          'recentTerminalTickets 须按 updatedAt 倒序',
        )
      }
      const followupHook = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        { conversationId: 'win-main', invocationNum: 0, lastUserInput: '刚完成的那项工作结果是什么？', workspacePaths: [realWs] },
      )
      const followupParsed = JSON.parse(followupHook.stdout) as { terminationBehavior?: string; errorMessage?: unknown; injectSteps?: Array<{ errorMessage?: { userMessage?: string } }> }
      assert.equal(followupParsed.terminationBehavior, 'terminate')
      assert.equal(followupParsed.errorMessage, undefined)
      const followupDir = followupParsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''
      assert.ok(followupDir.includes('梳理缓存命中率报告'))
      assert.equal(coord.domain.listSummaries({ all: true }).length, countBeforeFollowup, '只读追问绝不重新建单')
      assert.equal(agy.launched.length, launchesBeforeFollowup, '只读追问绝不恢复执行')
    } finally {
      await coord.stop()
    }
  })
})

test('R2-3 (T31): 桌面通知替身验证派单零弹窗、重试与内部诊断静默、Attention/终态按标题通知与去重及开关生效', async () => {
  await withTempDir(async dir => {
    const savedDisableNotifications = process.env.SA_DISABLE_NOTIFICATIONS
    delete process.env.SA_DISABLE_NOTIFICATIONS
    const homeDir = join(dir, 'home')
    const ws = join(dir, 'repo-r2-t31')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const agy = new R2MockAdapter('agy-cli')
    const notifications: DesktopNotificationEvent[] = []
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy },
      desktopNotifier: ev => notifications.push(ev),
    })
    const port = await coord.start()
    try {
      const sid = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-t31',
        'x-super-agent-workspace': realWs,
      })

      const sub = await mcpCall<{ tickets: Array<{ id: string; title: string }> }>(port, coord.authToken, sid, 'sa_submit', {
        opId: 'r2-31-sub',
        message: '验证通知策略',
        tasks: [{ title: '校验支付回调幂等', instructions: '检查支付回调幂等处理', mode: 'live_read' }],
      })
      assert.equal(sub.isError, false)
      assert.equal(notifications.length, 0, '普通 sa_submit 绝不能弹出桌面通知')

      const tid = sub.data.tickets[0]!.id
      await coord.runDispatchTick()
      assert.equal(notifications.length, 0, '普通 Worker 启动不得弹出桌面通知')

      const view1 = coord.domain.get(tid)!
      const tok1 = readFileSync(coord.domain.workerTokenPathFor(tid, view1.assignmentId!, view1.generation), 'utf8').trim()

      const att1 = await workerCall(port, tok1, 'sa_worker_attention', {
        kind: 'approval',
        prompt: '允许写入回调测试夹具？',
        options: ['allow', 'deny'],
      })
      const att1Id = String(att1.result?.structuredContent?.id ?? '')
      assert.ok(att1Id)
      assert.equal(notifications.length, 1, '首个 Attention 应触发 1 次桌面通知')
      assert.ok(notifications[0]!.subtitle.includes('校验支付回调幂等'), `通知副标题须优先展示工作标题: ${notifications[0]!.subtitle}`)
      assert.equal(notifications[0]!.subtitle.includes(tid), false, 'Attention 通知副标题不以内部编号为主')

      await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'r2-31-ans1',
        attentionId: att1Id,
        allow: true,
      })
      await coord.runDispatchTick()
      const view2 = coord.domain.get(tid)!
      const tok2 = readFileSync(coord.domain.workerTokenPathFor(tid, view2.assignmentId!, view2.generation), 'utf8').trim()

      const att2 = await workerCall(port, tok2, 'sa_worker_attention', {
        kind: 'question',
        prompt: '是否同时覆盖退款幂等场景？',
      })
      const att2Id = String(att2.result?.structuredContent?.id ?? '')
      assert.ok(att2Id && att2Id !== att1Id)
      assert.equal(notifications.length, 2, '第二个不同审批/提问绝不得与首个合并，须独立通知')
      await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'r2-31-ans2',
        attentionId: att2Id,
        reply: '覆盖退款幂等',
      })
      await coord.runDispatchTick()

      const subWatchdog = coord.domain.submit({
        opId: 'r2-31-wd',
        workspace: realWs,
        channel: { surface: 'agy-cli', clientSessionId: 'win-t31' },
        message: '内部只读诊断',
        tasks: [{ title: '内部诊断工单', instructions: '只读核查', mode: 'live_read', role: 'watchdog' }],
      })
      await coord.runDispatchTick()
      const wdView = coord.domain.get(subWatchdog[0]!.id)!
      agy.markExited(wdView.assignmentId!)
      const wdTok = readFileSync(coord.domain.workerTokenPathFor(wdView.id, wdView.assignmentId!, wdView.generation), 'utf8').trim()
      await workerCall(port, wdTok, 'sa_worker_report', {
        summary: '内部诊断已完成，无异常',
        accepted: true,
        requirementsVersion: wdView.requirementsVersion,
      })
      assert.equal(notifications.length, 2, '内部 watchdog 正常完成不得打扰用户弹窗')

      let gateAttempt = 0
      coord.domain.setLandingGate(async ctx => {
        if (ctx.ticketId === tid) {
          gateAttempt += 1
          if (gateAttempt === 1) {
            return { passed: false, summary: '首次门禁未过，自动重试一次', missing: ['补充断言'] }
          }
          return { passed: true, summary: '重试后门禁通过' }
        }
        if (ctx.summary.includes('FORCE_RECONCILE')) {
          return { passed: false, needsReconcile: true, summary: '远端交付状态待核对', missing: ['核对远端分支'] }
        }
        return { passed: true }
      })

      const viewBeforeRetry = coord.domain.get(tid)!
      const genBeforeRetry = viewBeforeRetry.generation
      agy.markExited(viewBeforeRetry.assignmentId!)
      const tokRetry = readFileSync(coord.domain.workerTokenPathFor(tid, viewBeforeRetry.assignmentId!, viewBeforeRetry.generation), 'utf8').trim()
      await workerCall(port, tokRetry, 'sa_worker_report', {
        summary: '首次提交（预期触发门禁自动重试）',
        accepted: true,
        requirementsVersion: viewBeforeRetry.requirementsVersion,
      })
      assert.ok(['queued', 'running'].includes(coord.domain.get(tid)!.status), '门禁首次未过应进入可自愈自动重试链路')
      assert.equal(notifications.length, 2, '可自行解决的自动重试不得弹出桌面通知')
      await coord.runDispatchTick()
      assert.equal(coord.domain.get(tid)!.status, 'running')
      assert.ok(coord.domain.get(tid)!.generation > genBeforeRetry, '自动重试必须启动新一代执行')
      assert.equal(notifications.length, 2, '自动重试重新启动不得弹出桌面通知')

      const viewFinal = coord.domain.get(tid)!
      agy.markExited(viewFinal.assignmentId!)
      const tokFinal = readFileSync(coord.domain.workerTokenPathFor(tid, viewFinal.assignmentId!, viewFinal.generation), 'utf8').trim()
      await workerCall(port, tokFinal, 'sa_worker_report', {
        summary: '支付与退款回调幂等验证通过（8/8 单测通过）',
        accepted: true,
        requirementsVersion: viewFinal.requirementsVersion,
      })
      assert.equal(notifications.length, 3, '主工作 completed 应触发 1 次通知')
      assert.ok(notifications[2]!.subtitle.includes('校验支付回调幂等'))
      assert.equal(notifications[2]!.subtitle.includes(tid), false)

      await workerCall(port, tokFinal, 'sa_worker_report', {
        summary: '支付与退款回调幂等验证通过（8/8 单测通过）',
        accepted: true,
        requirementsVersion: viewFinal.requirementsVersion,
      })
      assert.equal(notifications.length, 3, '重复相同完结回报绝不能产生重复桌面通知')

      const subFailed = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sid, 'sa_submit', {
        opId: 'r2-31-fail',
        message: '验证失败通知',
        tasks: [{ title: '同步账单对账核查', instructions: '验证失败通知标题', mode: 'live_read' }],
      })
      const subRec = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sid, 'sa_submit', {
        opId: 'r2-31-rec',
        message: '验证待核对通知',
        tasks: [{ title: '发布镜像归档核查', instructions: '验证待核对通知标题', mode: 'live_read' }],
      })
      await coord.runDispatchTick()
      const fView = coord.domain.get(subFailed.data.tickets[0]!.id)!
      agy.markExited(fView.assignmentId!)
      const fTok = readFileSync(coord.domain.workerTokenPathFor(fView.id, fView.assignmentId!, fView.generation), 'utf8').trim()
      await workerCall(port, fTok, 'sa_worker_report', {
        summary: '外部账单服务 503，无法继续',
        accepted: false,
        requirementsVersion: fView.requirementsVersion,
      })
      assert.equal(notifications.length, 4, 'failed 终态应触发 1 次桌面通知')
      assert.ok(notifications[3]!.subtitle.includes('同步账单对账核查') && !notifications[3]!.subtitle.includes(fView.id))

      const rView = coord.domain.get(subRec.data.tickets[0]!.id)!
      agy.markExited(rView.assignmentId!)
      const rTok = readFileSync(coord.domain.workerTokenPathFor(rView.id, rView.assignmentId!, rView.generation), 'utf8').trim()
      await workerCall(port, rTok, 'sa_worker_report', {
        summary: 'FORCE_RECONCILE 归档提交后远端状态未明',
        accepted: true,
        requirementsVersion: rView.requirementsVersion,
      })
      assert.equal(coord.domain.get(rView.id)!.status, 'needs_reconcile')
      assert.equal(notifications.length, 5, 'needs_reconcile 应触发 1 次桌面通知')
      assert.ok(notifications[4]!.subtitle.includes('发布镜像归档核查') && !notifications[4]!.subtitle.includes(rView.id))

      const subReviewLock = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sid, 'sa_submit', {
        opId: 'r2-31-rev-lock',
        message: '验证复核改派冲突通知',
        tasks: [{ title: '审校安全策略清单', instructions: '独立复核安全策略', mode: 'live_read', role: 'reviewer', targetPool: 'agy-cli' }],
      })
      await coord.runDispatchTick()
      const revId = subReviewLock.data.tickets[0]!.id
      const sidCodex = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'codex-cli',
        'x-super-agent-client-session': 'win-codex-tk',
        'x-super-agent-workspace': realWs,
      })
      const conflictTk = await mcpCall<{ summary: { blocked: number } }>(port, coord.authToken, sidCodex, 'sa_takeover', {
        opId: 'r2-31-conflict-tk',
        scope: 'ticket',
        ticketIds: [revId],
        foregroundRevision: 0,
      })
      assert.equal(conflictTk.isError, false)
      assert.equal(conflictTk.data.summary.blocked, 1)
      assert.equal(notifications.length, 6, '跨体系接管复核冲突产生的 Attention 须触发桌面通知')
      assert.ok(notifications[5]!.subtitle.includes('审校安全策略清单') && notifications[5]!.subtitle.includes('待确认改派'))

      const pendingOutbox = coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-t31', workspace: realWs })
      assert.ok(pendingOutbox.some(o => o.text.includes('8/8 单测通过')), '低打扰策略绝不能删除或提前 ACK 真实 Outbox 证据')
      const audit = coord.domain.store.getDoc<{ foregroundVisibleAt: string | null; userReadAt: string | null }>(
        'delivery_audit',
        pendingOutbox[0]!.id,
      )!
      assert.equal(audit.foregroundVisibleAt, null, '通知不得伪造前台已展示')
      assert.equal(audit.userReadAt, null, '通知不得伪造用户已读')

      const prevEnv = process.env.SA_DISABLE_NOTIFICATIONS
      process.env.SA_DISABLE_NOTIFICATIONS = '1'
      try {
        const subMuted = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sid, 'sa_submit', {
          opId: 'r2-31-muted',
          message: '静音测试',
          tasks: [{ title: '静音测试工作', instructions: '验证静音开关', mode: 'live_read' }],
        })
        await coord.runDispatchTick()
        const mv = coord.domain.get(subMuted.data.tickets[0]!.id)!
        agy.markExited(mv.assignmentId!)
        const mTok = readFileSync(coord.domain.workerTokenPathFor(mv.id, mv.assignmentId!, mv.generation), 'utf8').trim()
        await workerCall(port, mTok, 'sa_worker_report', { summary: 'done', accepted: true, requirementsVersion: mv.requirementsVersion })
        assert.equal(notifications.length, 6, 'SA_DISABLE_NOTIFICATIONS=1 开关必须生效')
      } finally {
        if (prevEnv === undefined) delete process.env.SA_DISABLE_NOTIFICATIONS
        else process.env.SA_DISABLE_NOTIFICATIONS = prevEnv
      }

      const disabledNotifications: DesktopNotificationEvent[] = []
      const coordDisabled = new CoordinatorServer({
        paths: resolvePaths({ homeDir: join(dir, 'home-disabled') }),
        settings: makeSettings(4),
        port: 0,
        coalesceMs: 20,
        watchdogIntervalMs: null,
        notificationsEnabled: false,
        adapters: { 'agy-cli': agy },
        desktopNotifier: ev => disabledNotifications.push(ev),
      })
      const portDisabled = await coordDisabled.start()
      try {
        const sidDis = await mcpInit(portDisabled, coordDisabled.authToken, {
          'x-super-agent-surface': 'agy-cli',
          'x-super-agent-client-session': 'win-disabled',
          'x-super-agent-workspace': realWs,
        })
        const subDis = await mcpCall<{ tickets: Array<{ id: string }> }>(portDisabled, coordDisabled.authToken, sidDis, 'sa_submit', {
          opId: 'r2-31-dis',
          message: '关闭开关',
          tasks: [{ title: '关闭通知开关验证', instructions: '不应通知', mode: 'live_read' }],
        })
        await coordDisabled.runDispatchTick()
        const dv = coordDisabled.domain.get(subDis.data.tickets[0]!.id)!
        agy.markExited(dv.assignmentId!)
        const dTok = readFileSync(coordDisabled.domain.workerTokenPathFor(dv.id, dv.assignmentId!, dv.generation), 'utf8').trim()
        await workerCall(portDisabled, dTok, 'sa_worker_report', { summary: 'done', accepted: true, requirementsVersion: dv.requirementsVersion })
        assert.equal(disabledNotifications.length, 0, 'notificationsEnabled=false 开关必须生效')
      } finally {
        await coordDisabled.stop()
      }
    } finally {
      if (savedDisableNotifications === undefined) delete process.env.SA_DISABLE_NOTIFICATIONS
      else process.env.SA_DISABLE_NOTIFICATIONS = savedDisableNotifications
      await coord.stop()
    }
  })
})

test('R2-4 (T13 + T30 + R1.5): 桥接目录绑定拒绝跨目录、同窗获权多目录 A/B 完整收件与未授权 C 零泄露、断连补收与接管隔离', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const parentDir = join(dir, 'projects')
    const wsA = join(parentDir, 'proj-a')
    const wsB = join(parentDir, 'proj-b')
    const wsC = join(parentDir, 'proj-c')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })
    mkdirSync(wsC, { recursive: true })
    const realParent = realpathSync(parentDir)
    const realA = realpathSync(wsA)
    const realB = realpathSync(wsB)
    const realC = realpathSync(wsC)

    const agy = new R2MockAdapter('agy-cli')
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy },
      residentRouterHandler: async input => ({
        reply: `ok:${JSON.stringify({
          active: input.snapshot.activeTickets.map(t => t.title),
          recent: input.snapshot.recentTerminalTickets.map(t => t.title),
        })}`,
      }),
    })
    const port = await coord.start()
    try {
      await enableAutoRoutePolicy(port, coord.authToken)

      const bridgeA = new BridgeRpcClient(realA, homeDir, 'agy-cli', 'win-bridge-a')
      try {
        await bridgeA.request('initialize', {})
        const okInA = await bridgeA.request('tools/call', {
          name: 'sa_submit',
          arguments: {
            opId: 'r2-br-a-ok',
            workspace: realA,
            message: 'A 目录正常派单',
            tasks: [{ title: '桥接目录 A 检查', instructions: '只读核查 A', mode: 'live_read' }],
          },
        })
        assert.equal(Boolean(okInA.error) || Boolean(okInA.result?.isError), false, '绑定目录 A 的桥接在 A 内派单应成功')

        const deniedInB = await bridgeA.request('tools/call', {
          name: 'sa_submit',
          arguments: {
            opId: 'r2-br-b-deny',
            workspace: realB,
            message: '跨目录派单 B 必须拒绝',
            tasks: [{ title: '越权派单 B', instructions: '不应建单', mode: 'live_read' }],
          },
        })
        assert.ok(deniedInB.error?.message?.includes('绑定目录不一致'), `绑定目录 A 的桥接跨目录派 B 必须明确拒绝: ${JSON.stringify(deniedInB)}`)
      } finally {
        await bridgeA.close()
      }

      const bridgeParent = new BridgeRpcClient(realParent, homeDir, 'agy-cli', 'win-bridge-parent')
      try {
        await bridgeParent.request('initialize', {})
        const deniedSubtree = await bridgeParent.request('tools/call', {
          name: 'sa_submit',
          arguments: {
            opId: 'r2-br-sub-deny',
            workspace: realA,
            message: '父目录绑定不得授权子目录',
            tasks: [{ title: '父目录越权子目录', instructions: '不应建单', mode: 'live_read' }],
          },
        })
        assert.ok(deniedSubtree.error?.message?.includes('绑定目录不一致'), '绑定父目录不得扩大授权至子目录')
      } finally {
        await bridgeParent.close()
      }

      const cliEnv = { ...process.env, HOME: join(dir, 'cli-home') }
      mkdirSync(cliEnv.HOME, { recursive: true })
      const cliSubmit = async (session: string, workspace: string, title: string, message: string) => {
        const { stdout } = await execFileAsync(
          process.execPath,
          [CLI_BIN, 'submit', '--home', homeDir, '--surface', 'agy-cli', '--session', session, '--workspace', workspace, '--mode', 'live_read', '--title', title, '--message', message],
          { cwd: workspace, env: cliEnv, encoding: 'utf8' },
        )
        const parsed = JSON.parse(stdout) as { tickets: Array<{ id: string }> }
        return parsed.tickets[0]!.id
      }

      const tA = await cliSubmit('win-multi', realA, '核查项目 A 接口性能', '排查 A 性能')
      const tB = await cliSubmit('win-multi', realB, '核查项目 B 鉴权规则', '排查 B 鉴权')
      const tBOther = await cliSubmit('win-other', realB, '他窗项目 B 机密工作', '绝不能泄露给 win-multi')
      const tC = await cliSubmit('win-other', realC, '未授权目录 C 机密工作', '绝不能泄露目录 C')
      const sidNoWs = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-multi',
        'x-super-agent-workspace': NO_WORKSPACE_SCOPE,
      })
      const tNoWsRes = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sidNoWs, 'sa_submit', {
        opId: 'r2-nows-iso',
        workspace: NO_WORKSPACE_SCOPE,
        message: '无目录隔离工作',
        tasks: [{ title: '无目录纯推理工作', instructions: '保持隔离', mode: 'live_read' }],
      })
      assert.equal(tNoWsRes.isError, false)
      const tNoWs = tNoWsRes.data.tickets[0]!.id
      await coord.runDispatchTick()

      const parentHbRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({ surface: 'agy-cli', clientSessionId: 'win-multi', workspace: realParent, status: 'active' }),
      })
      const parentHb = await parentHbRes.json() as { activeTickets: unknown[]; deliveredOutbox: unknown[] }
      assert.equal(parentHb.activeTickets.length, 0, '父目录心跳不得匹配子目录活跃工单')
      assert.equal(parentHb.deliveredOutbox.length, 0, '父目录心跳不得领取子目录回执')

      const rootHbRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({ surface: 'agy-cli', clientSessionId: 'win-multi', workspace: '/', status: 'active' }),
      })
      const rootHb = await rootHbRes.json() as { activeTickets: unknown[]; deliveredOutbox: unknown[] }
      assert.equal(rootHb.activeTickets.length, 0, '根目录 / 不授权整棵文件系统')
      assert.equal(rootHb.deliveredOutbox.length, 0)

      const mixedPhysHbRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-multi',
          workspace: realA,
          workspaces: [realA, NO_WORKSPACE_SCOPE],
          status: 'active',
        }),
      })
      const mixedPhysHb = await mixedPhysHbRes.json() as { activeTickets: Array<{ id: string }> }
      assert.equal(mixedPhysHb.activeTickets.some(t => t.id === tNoWs), false, '物理心跳混传 sa:no-workspace 不得拉出无目录工单')

      const mixedNoWsHbRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-multi',
          workspace: NO_WORKSPACE_SCOPE,
          workspaces: [NO_WORKSPACE_SCOPE, realA, realB],
          status: 'active',
        }),
      })
      const mixedNoWsHb = await mixedNoWsHbRes.json() as { activeTickets: Array<{ id: string }> }
      assert.equal(mixedNoWsHb.activeTickets.some(t => t.id === tA || t.id === tB), false, '无目录心跳混传物理目录不得拉出物理工单')

      const multiHookActive = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'win-multi',
          invocationNum: 0,
          lastUserInput: '现在两项工作分别进展怎么样？',
          workspacePaths: [realA, realB, realC],
        },
      )
      const multiParsed = JSON.parse(multiHookActive.stdout) as { terminationBehavior?: string; errorMessage?: unknown; injectSteps?: Array<{ errorMessage?: { userMessage?: string } }> }
      assert.equal(multiParsed.terminationBehavior, 'terminate')
      assert.equal(multiParsed.errorMessage, undefined)
      const multiDirText = multiParsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''
      assert.ok(multiDirText.includes('核查项目 A 接口性能') && multiDirText.includes('核查项目 B 鉴权规则'), '同窗获权 A、B 两项目标均须进入上下文')
      assert.equal(multiDirText.includes('他窗项目 B 机密工作'), false, '持有 B 一张工单不得暴露同目录他窗工作')
      assert.equal(multiDirText.includes('未授权目录 C 机密工作'), false, '未授权目录 C 标题不得泄露')
      assert.equal(multiDirText.includes(tC), false, '未授权目录 C 编号不得泄露')
      assert.equal(multiDirText.includes('无目录纯推理工作'), false, 'sa:no-workspace 必须与物理目录保持隔离')
      assert.equal(multiDirText.includes(tNoWs), false)

      const awaitProc = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-multi', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '8'],
        { cwd: realA, env: cliEnv, encoding: 'utf8' },
      )
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 2; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      assert.ok(coord.eventSubscriberCount >= 2, 'await-outbox 必须同时监听多目录而非仅首单目录')

      const vB = coord.domain.get(tB)!
      const tokB = readFileSync(coord.domain.workerTokenPathFor(tB, vB.assignmentId!, vB.generation), 'utf8').trim()
      const attBRes = await workerCall(port, tokB, 'sa_worker_attention', {
        kind: 'question',
        prompt: '项目 B 鉴权是否兼容旧版 Cookie？',
      })
      const attBId = String(attBRes.result?.structuredContent?.id ?? '')
      assert.ok(attBId)

      const { stdout: wakeupOut } = await awaitProc
      assert.ok(wakeupOut.includes(tB) && wakeupOut.includes('项目 B 鉴权是否兼容旧版 Cookie？'), `await-outbox 必须及时收到目录 B 的 Attention 唤醒: ${wakeupOut}`)

      const sidWinMultiB = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-multi',
        'x-super-agent-workspace': realB,
      })
      await mcpCall(port, coord.authToken, sidWinMultiB, 'sa_resolve_attention', {
        opId: 'r2-multi-ans-b',
        attentionId: attBId,
        reply: '兼容旧版 Cookie',
      })
      await coord.runDispatchTick()

      const completeOne = async (tid: string, summary: string) => {
        const v = coord.domain.get(tid)!
        agy.markExited(v.assignmentId!)
        const tok = readFileSync(coord.domain.workerTokenPathFor(tid, v.assignmentId!, v.generation), 'utf8').trim()
        await workerCall(port, tok, 'sa_worker_report', { summary, accepted: true, requirementsVersion: v.requirementsVersion })
      }
      await runHookSubprocess(
        ['--host', 'agy', '--event', 'Stop', '--home', homeDir],
        { conversationId: 'win-multi', workspacePaths: [realA, realB] },
      )
      const awaitBothDone = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-multi', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '8'],
        { cwd: realA, env: cliEnv, encoding: 'utf8' },
      )
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 2; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      await completeOne(tA, '项目 A 性能核查完成：P99 42ms')
      await new Promise(r => setTimeout(r, 120))
      assert.equal(
        coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-multi', workspace: realA }).length,
        1,
        '多目录并发等待时，首单 A 完结不得被 await-outbox 提前静默 ACK 吞掉回执',
      )
      await completeOne(tB, '项目 B 鉴权核查完成：已兼容 Cookie')
      const { stdout: bothWakeup } = await awaitBothDone
      assert.ok(bothWakeup.includes(tA) && bothWakeup.includes(tB), `await-outbox 须等 A、B 全部完成后再唤醒: ${bothWakeup}`)
      await completeOne(tC, '目录 C 绝密成果 BODY_SECRET_C')
      await completeOne(tBOther, '他窗 B 绝密成果 BODY_SECRET_B_OTHER')

      const multiReceiptHook = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'win-multi',
          invocationNum: 0,
          lastUserInput: '看看结果',
          workspacePaths: [realA, realB, realC],
        },
      )
      const receiptParsed = JSON.parse(multiReceiptHook.stdout) as { terminationBehavior?: string; errorMessage?: unknown; injectSteps?: Array<{ errorMessage?: { userMessage?: string } }> }
      assert.equal(receiptParsed.terminationBehavior, 'terminate')
      assert.equal(receiptParsed.errorMessage, undefined)
      const receiptDir = receiptParsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''
      assert.ok(receiptDir.includes('项目 A 性能核查完成') && receiptDir.includes('项目 B 鉴权核查完成'), '多目录 A、B 完结回执须全部送达原窗')
      assert.equal(receiptDir.includes('BODY_SECRET_C'), false, '未授权目录 C 回执正文绝不能泄露')
      assert.equal(receiptDir.includes('BODY_SECRET_B_OTHER'), false, '同目录他窗回执正文绝不能泄露')
      assert.equal(coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-multi', workspace: realA }).length, 0, '目录 A 回执须按目录 A 完成 ACK')
      assert.equal(coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-multi', workspace: realB }).length, 0, '目录 B 回执须按目录 B 完成 ACK')

      const tCrossAck = await cliSubmit('win-multi', realB, '验证跨目录 ACK 与接管隔离', '检查接管收件')
      await coord.runDispatchTick()
      const vCross = coord.domain.get(tCrossAck)!
      const tokCross = readFileSync(coord.domain.workerTokenPathFor(tCrossAck, vCross.assignmentId!, vCross.generation), 'utf8').trim()
      await workerCall(port, tokCross, 'sa_worker_attention', {
        kind: 'question',
        prompt: 'B 目录在途工作待确认事项',
      })
      const pullBRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-multi',
          workspace: realA,
          workspaces: [realA, realB],
          status: 'active',
          requireOutboxAck: true,
        }),
      })
      const pullB = await pullBRes.json() as { deliveredOutbox: Array<{ ackId: string; workspace?: string }> }
      assert.equal(pullB.deliveredOutbox.length, 1)
      assert.equal(pullB.deliveredOutbox[0]!.workspace, realB)
      const ackIdB = pullB.deliveredOutbox[0]!.ackId

      const wrongWsAckRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-multi',
          workspace: realA,
          ackOutbox: [ackIdB],
        }),
      })
      const wrongWsAck = await wrongWsAckRes.json() as { acknowledged: number }
      assert.equal(wrongWsAck.acknowledged, 0, '用目录 A 确认目录 B 的 ackId 必须无效')

      const sidNewB = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-new-b',
        'x-super-agent-workspace': realB,
      })
      const tkB = await mcpCall<{ summary: { takenOver: number } }>(port, coord.authToken, sidNewB, 'sa_takeover', {
        opId: 'r2-tk-b-transfer',
        scope: 'ticket',
        ticketIds: [tCrossAck],
        foregroundRevision: 0,
      })
      assert.equal(tkB.isError, false, tkB.rawText)
      assert.equal(tkB.data.summary.takenOver, 1)

      const staleOldAckRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-multi',
          workspace: realB,
          ackOutbox: [ackIdB],
        }),
      })
      const staleOldAck = await staleOldAckRes.json() as { acknowledged: number }
      assert.equal(staleOldAck.acknowledged, 0, '接管后旧窗口过期 ackId 不得确认已迁移消息')

      const newWinPullRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-new-b',
          workspace: realB,
          status: 'active',
          requireOutboxAck: true,
        }),
      })
      const newWinPull = await newWinPullRes.json() as { deliveredOutbox: Array<{ ackId: string; text: string }> }
      assert.equal(newWinPull.deliveredOutbox.length, 1, '新持有窗口必须能领取迁移后的待收回执')
      assert.ok(newWinPull.deliveredOutbox[0]!.text.includes('B 目录在途工作待确认事项'))

      const rightAckRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-new-b',
          workspace: realB,
          ackOutbox: [newWinPull.deliveredOutbox[0]!.ackId],
        }),
      })
      assert.equal((await rightAckRes.json() as { acknowledged: number }).acknowledged, 1)

      const dupAckRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-new-b',
          workspace: realB,
          ackOutbox: [newWinPull.deliveredOutbox[0]!.ackId],
        }),
      })
      assert.equal((await dupAckRes.json() as { acknowledged: number }).acknowledged, 0, '重复 ACK 不得重复确认')

      const tDoneRollover = await cliSubmit('win-multi', realB, '已完结工作待收回执接管测试', '验证完结后接管回执')
      await coord.runDispatchTick()
      await completeOne(tDoneRollover, 'B 目录完结后待收回执')
      const fgTakeoverRes = await fetch(`http://127.0.0.1:${port}/router/foreground`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-new-b',
          workspace: realB,
          id: tDoneRollover,
          action: 'takeover',
          foregroundRevision: 0,
          opId: 'r2-fg-tk-done',
        }),
      })
      assert.equal(fgTakeoverRes.status, 200)
      const oldWinAfterFgRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-multi',
          workspace: realA,
          workspaces: [realA, realB],
          status: 'active',
        }),
      })
      const oldWinAfterFg = await oldWinAfterFgRes.json() as { deliveredOutbox: unknown[] }
      assert.equal(oldWinAfterFg.deliveredOutbox.length, 0, '完结回执迁走后旧窗口不得再领取')

      const newWinDoneRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-cli',
          clientSessionId: 'win-new-b',
          workspace: realB,
          status: 'active',
        }),
      })
      const newWinDone = await newWinDoneRes.json() as { deliveredOutbox: Array<{ text: string }> }
      assert.equal(newWinDone.deliveredOutbox.length, 1)
      assert.ok(newWinDone.deliveredOutbox[0]!.text.includes('B 目录完结后待收回执'))

      const sidDisconnect = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-disconnect',
        'x-super-agent-workspace': realA,
        'x-super-agent-outbox-ack': '1',
      })
      const sseAbort = new AbortController()
      const sseRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${coord.authToken}`,
          'Mcp-Session-Id': sidDisconnect,
          Accept: 'text/event-stream',
        },
        signal: sseAbort.signal,
      })
      assert.equal(sseRes.status, 200)
      const sseReader = sseRes.body!.getReader()
      const tDisc = await cliSubmit('win-disconnect', realA, '验证 SSE 断连未 ACK 补收', '验证断连补收')
      await coord.runDispatchTick()
      await completeOne(tDisc, 'SSE 断连前送出但未 ACK 的结果')
      let sseChunk = ''
      const decoder = new TextDecoder()
      while (!sseChunk.includes('SSE 断连前送出但未 ACK 的结果')) {
        const next = await sseReader.read()
        if (next.done) break
        sseChunk += decoder.decode(next.value, { stream: true })
      }
      assert.ok(sseChunk.includes('ackId'), 'SSE 必须下发需显式确认的 ackId')
      sseAbort.abort()
      await sseReader.cancel().catch(() => {})
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 25))
        const probeRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
          body: JSON.stringify({
            surface: 'agy-cli',
            clientSessionId: 'win-disconnect',
            workspace: realA,
            status: 'active',
            requireOutboxAck: true,
          }),
        })
        const probe = await probeRes.json() as { deliveredOutbox: Array<{ ackId: string; text: string }> }
        if (probe.deliveredOutbox.length === 1) {
          assert.ok(probe.deliveredOutbox[0]!.text.includes('SSE 断连前送出但未 ACK 的结果'))
          const recoverAck = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
            body: JSON.stringify({
              surface: 'agy-cli',
              clientSessionId: 'win-disconnect',
              workspace: realA,
              ackOutbox: [probe.deliveredOutbox[0]!.ackId],
            }),
          })
          assert.equal((await recoverAck.json() as { acknowledged: number }).acknowledged, 1, '断连补收后须成功 ACK')
          break
        }
        assert.ok(i < 39, 'SSE 断连后未 ACK 消息必须自动释放并被后续心跳补收')
      }
      assert.equal(
        coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-disconnect', workspace: realA }).length,
        0,
        '断连补收并 ACK 后 Outbox 须清零',
      )

      const tIdleBusy = await cliSubmit('win-idle-busy', realB, '验证多目录忙态延后推送', '检查副目录忙态控制')
      await coord.runDispatchTick()
      await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({ surface: 'agy-cli', clientSessionId: 'win-idle-busy', workspace: realA, workspaces: [realA, realB], status: 'active' }),
      })
      const sidIdleB = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-idle-busy',
        'x-super-agent-workspace': realB,
        'x-super-agent-outbox-ack': '1',
        'x-super-agent-inbox': 'idle',
      })
      const idleAbort = new AbortController()
      const idleSseRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${coord.authToken}`, 'Mcp-Session-Id': sidIdleB, Accept: 'text/event-stream' },
        signal: idleAbort.signal,
      })
      assert.equal(idleSseRes.status, 200)
      const idleReader = idleSseRes.body!.getReader()
      let idleBuf = ''
      const pumpIdle = (async () => {
        const dec = new TextDecoder()
        try {
          for (;;) {
            const next = await idleReader.read()
            if (next.done) break
            idleBuf += dec.decode(next.value, { stream: true })
          }
        } catch {}
      })()
      await completeOne(tIdleBusy, '副目录非紧急完结回执')
      await new Promise(r => setTimeout(r, 120))
      assert.equal(idleBuf.includes('副目录非紧急完结回执'), false, '主目录 A 活跃时副目录 B 的 whenIdle 订阅不得提前推送非紧急回执')
      await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({ surface: 'agy-cli', clientSessionId: 'win-idle-busy', workspace: realA, workspaces: [realA, realB], status: 'idle' }),
      })
      for (let i = 0; i < 40 && !idleBuf.includes('副目录非紧急完结回执'); i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      assert.ok(idleBuf.includes('副目录非紧急完结回执'), '主窗切回 idle 后副目录 B 的 whenIdle 订阅须及时推送回执')
      idleAbort.abort()
      await idleReader.cancel().catch(() => {})
      await pumpIdle
    } finally {
      await coord.stop()
    }
  })
})

test('R2-5 (PR45补修): await-outbox 静止暂停语义、活跃与待收并存防漏监听、多义候选唤醒脱敏与分窗/全局暂缓跳过', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const wsA = join(dir, 'proj-r2-5-a')
    const wsB = join(dir, 'proj-r2-5-b')
    const wsOther = join(dir, 'proj-r2-5-other')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })
    mkdirSync(wsOther, { recursive: true })
    const realA = realpathSync(wsA)
    const realB = realpathSync(wsB)
    const realOther = realpathSync(wsOther)
    const agy = new R2MockAdapter('agy-cli')
    const codex = new R2MockAdapter('codex-app-server')
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(20),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
    })
    const port = await coord.start()
    try {
      const cliEnv = { ...process.env, HOME: join(dir, 'cli-home-r2-5') }
      mkdirSync(cliEnv.HOME, { recursive: true })
      const cliSubmit = async (
        surface: PoolKey,
        session: string,
        workspace: string,
        title: string,
        message: string,
      ) => {
        const { stdout } = await execFileAsync(
          process.execPath,
          [CLI_BIN, 'submit', '--home', homeDir, '--surface', surface, '--session', session, '--workspace', workspace, '--mode', 'live_read', '--title', title, '--message', message],
          { cwd: workspace, env: cliEnv, encoding: 'utf8' },
        )
        return (JSON.parse(stdout) as { tickets: Array<{ id: string }> }).tickets[0]!.id
      }
      const completeTicket = async (tid: string, summary: string) => {
        const v = coord.domain.get(tid)!
        if (v.poolKey === 'codex-cli') codex.markExited(v.assignmentId!)
        else agy.markExited(v.assignmentId!)
        const tok = readFileSync(coord.domain.workerTokenPathFor(tid, v.assignmentId!, v.generation), 'utf8').trim()
        await workerCall(port, tok, 'sa_worker_report', { summary, accepted: true, requirementsVersion: v.requirementsVersion })
      }

      const tActiveA = await cliSubmit('agy-cli', 'win-mix', realA, '目录 A 在途分析', '分析 A')
      const tDoneB = await cliSubmit('agy-cli', 'win-mix', realB, '目录 B 先行完结', '核查 B')
      await coord.runDispatchTick()
      await completeTicket(tDoneB, 'B 已先完结且待收成果')
      for (let i = 0; i < 25; i += 1) {
        coord.domain.store.enqueueOutbox({
          id: `noise-ob-${i}`,
          channel: { source: 'local:agy-cli', thread: 'win-noise', address: { surface: 'agy-cli', clientSessionId: 'win-noise', workspace: realOther } },
          kind: 'reply',
          text: `无关噪声消息-${i}`,
        }, false)
      }
      assert.equal(coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-mix', workspace: realB }).length, 1)

      let mixSettled = false
      const awaitMix = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-mix', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '8'],
        { cwd: realA, env: cliEnv, encoding: 'utf8' },
      ).then(res => { mixSettled = true; return res.stdout })
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 2; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      assert.ok(coord.eventSubscriberCount >= 2, '活跃 A 与已完结待收 B 所在两个目录均须进入监听范围（不受 20 条 outbox 上限影响）')
      await new Promise(r => setTimeout(r, 150))
      assert.equal(mixSettled, false, 'A 仍在执行时不得因 B 已完结而提前唤醒')
      assert.equal(
        coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-mix', workspace: realB }).length,
        1,
        '监听期间 B 的待收回执绝不能被提前 ACK 消费',
      )
      await completeTicket(tActiveA, 'A 后完结成果')
      const mixOut = await awaitMix
      assert.ok(mixOut.includes(tActiveA) && mixOut.includes('A 后完结成果'), `唤醒输出须包含 A 成果: ${mixOut}`)
      assert.ok(mixOut.includes(tDoneB) && mixOut.includes('B 已先完结且待收成果'), `唤醒输出须包含已完结待收 B 成果: ${mixOut}`)
      assert.equal(
        coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-mix', workspace: realB }).length,
        1,
        '唤醒退出后 B 回执仍保持待收，不伪造已展示/提前 ACK',
      )
      assert.equal(
        coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-mix', workspace: realA }).length,
        1,
        '唤醒退出后 A 回执仍保持待收，不伪造已展示/提前 ACK',
      )

      const sidPauseBefore = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-pause-before',
        'x-super-agent-workspace': realA,
      })
      const pSub1 = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sidPauseBefore, 'sa_submit', {
        opId: 'r2-5-pb',
        message: '验证先暂停后完结',
        tasks: [
          { title: '先行暂停工作 A', instructions: '工作 A', mode: 'live_read' },
          { title: '后续完结工作 B', instructions: '工作 B', mode: 'live_read' },
        ],
      })
      const [tPbA, tPbB] = pSub1.data.tickets.map(t => t.id) as [string, string]
      await coord.runDispatchTick()
      const pausePbA = await mcpCall(port, coord.authToken, sidPauseBefore, 'sa_control', {
        opId: 'r2-5-pb-pause-a',
        id: tPbA,
        action: 'pause',
        foregroundRevision: 0,
      })
      assert.equal(pausePbA.isError, false, pausePbA.rawText)
      await coord.runDispatchTick()
      assert.equal(coord.domain.get(tPbA)!.status, 'paused')

      const awaitPb = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-pause-before', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realA, env: cliEnv, encoding: 'utf8' },
      )
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 1; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      await completeTicket(tPbB, 'B 在 A 暂停后顺利完成')
      const { stdout: pbOut } = await awaitPb
      assert.equal(pbOut.includes('timeout'), false, `已暂停的 A 不得阻塞 B 完成唤醒: ${pbOut}`)
      assert.ok(pbOut.includes(tPbB) && pbOut.includes('completed'), `应正常唤醒并输出 B: ${pbOut}`)
      assert.equal(coord.domain.get(tPbA)!.status, 'paused')

      const sidPauseDuring = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-pause-during',
        'x-super-agent-workspace': realA,
      })
      const pSub2 = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sidPauseDuring, 'sa_submit', {
        opId: 'r2-5-pd',
        message: '验证监听中暂停再完结',
        tasks: [
          { title: '监听中暂停工作 A', instructions: '工作 A', mode: 'live_read' },
          { title: '监听中完结工作 B', instructions: '工作 B', mode: 'live_read' },
        ],
      })
      const [tPdA, tPdB] = pSub2.data.tickets.map(t => t.id) as [string, string]
      await coord.runDispatchTick()
      const awaitPd = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-pause-during', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realA, env: cliEnv, encoding: 'utf8' },
      )
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 1; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      const pausePdA = await mcpCall(port, coord.authToken, sidPauseDuring, 'sa_control', {
        opId: 'r2-5-pd-pause-a',
        id: tPdA,
        action: 'pause',
        foregroundRevision: 0,
      })
      assert.equal(pausePdA.isError, false)
      await coord.runDispatchTick()
      assert.equal(coord.domain.get(tPdA)!.status, 'paused')
      await completeTicket(tPdB, '监听中暂停 A 后 B 完成')
      const { stdout: pdOut } = await awaitPd
      assert.equal(pdOut.includes('timeout'), false, `监听中暂停 A 后其余工作静止须正常唤醒: ${pdOut}`)
      assert.ok(pdOut.includes(tPdB) && pdOut.includes('completed') && pdOut.includes(tPdA) && pdOut.includes('paused'), `唤醒输出异常: ${pdOut}`)

      const resumePdA = await mcpCall(port, coord.authToken, sidPauseDuring, 'sa_control', {
        opId: 'r2-5-pd-resume-a',
        id: tPdA,
        action: 'resume',
        foregroundRevision: 0,
      })
      assert.equal(resumePdA.isError, false, resumePdA.rawText)
      await coord.runDispatchTick()
      assert.equal(coord.domain.get(tPdA)!.status, 'running', '暂停后必须仍支持正常恢复执行')

      const tCrossOther = await cliSubmit('codex-cli', 'win-codex-lead', realA, '他窗跨入口绝密候选标题', '跨入口首候选')
      const tCrossMine = await cliSubmit('agy-cli', 'win-agy-second', realA, '本窗获权第二候选', '本窗第二候选')
      await coord.runDispatchTick()
      coord.domain.subscribeThread({ opId: 'r2-5-sub-c1', ticketId: tCrossOther, thread: 'local:ambig-cross', trackLifecycle: false })
      coord.domain.subscribeThread({ opId: 'r2-5-sub-c2', ticketId: tCrossMine, thread: 'local:ambig-cross', trackLifecycle: false })
      const evCrossRes = await fetch(`http://127.0.0.1:${port}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          opId: 'r2-5-ev-cross',
          source: 'local-event',
          thread: 'local:ambig-cross',
          workspace: realA,
          actorId: 'user-1',
          text: '请确认这条多义事件归属',
          human: true,
        }),
      })
      assert.equal(evCrossRes.status, 200)
      const { stdout: crossWakeOut } = await execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-agy-second', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realA, env: cliEnv, encoding: 'utf8' },
      )
      assert.ok(crossWakeOut.includes(tCrossMine) && crossWakeOut.includes('(attention:'), `跨入口多义首候选属他窗时本窗须正确唤醒: ${crossWakeOut}`)
      assert.equal(crossWakeOut.includes(tCrossOther), false, `输出绝不得泄露跨入口他窗首候选编号: ${crossWakeOut}`)
      assert.equal(crossWakeOut.includes('他窗跨入口绝密候选标题'), false, '输出绝不得泄露无权候选标题')

      const tSameOther = await cliSubmit('agy-cli', 'win-same-lead', realB, '同入口他窗首候选标题', '同入口首候选')
      const tSameMine = await cliSubmit('agy-cli', 'win-same-second', realB, '同入口本窗第二候选', '同入口第二候选')
      await coord.runDispatchTick()
      coord.domain.subscribeThread({ opId: 'r2-5-sub-s1', ticketId: tSameOther, thread: 'local:ambig-same', trackLifecycle: false })
      coord.domain.subscribeThread({ opId: 'r2-5-sub-s2', ticketId: tSameMine, thread: 'local:ambig-same', trackLifecycle: false })
      const evSameRes = await fetch(`http://127.0.0.1:${port}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          opId: 'r2-5-ev-same',
          source: 'local-event',
          thread: 'local:ambig-same',
          workspace: realB,
          actorId: 'user-1',
          text: '同入口分窗多义事件',
          human: true,
        }),
      })
      assert.equal(evSameRes.status, 200)
      const { stdout: sameWakeOut } = await execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-same-second', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realB, env: cliEnv, encoding: 'utf8' },
      )
      assert.ok(sameWakeOut.includes(tSameMine) && sameWakeOut.includes('(attention:'), `同入口多义首候选属他窗时本窗须正确唤醒: ${sameWakeOut}`)
      assert.equal(sameWakeOut.includes(tSameOther), false, `输出不得泄露同入口他窗首候选编号: ${sameWakeOut}`)

      const sameAtt = coord.domain.store.listPendingAttentions().find(a => a.assignmentId.startsWith('ambiguous-event:') && a.ticketId === tSameOther)!
      assert.ok(sameAtt)
      const sidSameMine = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-same-second',
        'x-super-agent-workspace': realB,
      })
      const deferRes = await mcpCall(port, coord.authToken, sidSameMine, 'sa_resolve_attention', {
        opId: 'r2-5-defer-same',
        attentionId: sameAtt.id,
        defer: true,
        foregroundRevision: 0,
      })
      assert.equal(deferRes.isError, false, deferRes.rawText)

      let deferredEarly = false
      const awaitDeferredMine = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-same-second', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realB, env: cliEnv, encoding: 'utf8' },
      ).then(res => { deferredEarly = true; return res.stdout })
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 1; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      await new Promise(r => setTimeout(r, 150))
      assert.equal(deferredEarly, false, '本窗已暂缓的多义 Attention 不得重复唤醒')

      const { stdout: otherStillWakes } = await execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-same-lead', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realB, env: cliEnv, encoding: 'utf8' },
      )
      assert.ok(
        otherStillWakes.includes(tSameOther) && otherStillWakes.includes(`(attention:${sameAtt.id})`) && !otherStillWakes.includes(tSameMine),
        `本窗暂缓不得影响他窗正常被多义 Attention 唤醒且不泄露本窗候选: ${otherStillWakes}`,
      )

      await completeTicket(tSameMine, '暂缓多义后本窗工作正常完结')
      const deferredDoneOut = await awaitDeferredMine
      assert.ok(
        deferredDoneOut.includes(tSameMine) && deferredDoneOut.includes('completed') && !deferredDoneOut.includes(`(attention:${sameAtt.id})`),
        `本窗跳过已暂缓多义后应在自身工作完结时正常唤醒: ${deferredDoneOut}`,
      )

      const legacyGlobalAtt = coord.domain.store.getAttention(sameAtt.id)!
      coord.domain.store.saveAttention({
        ...legacyGlobalAtt,
        response: { deferred: true },
      })
      let legacyEarly = false
      const awaitLegacyGlobal = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-same-lead', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realB, env: cliEnv, encoding: 'utf8' },
      ).then(res => { legacyEarly = true; return res.stdout })
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 1; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      await new Promise(r => setTimeout(r, 150))
      assert.equal(legacyEarly, false, '兼容既有全局暂缓记录 (response.deferred=true) 不得重复唤醒')
      await completeTicket(tSameOther, '全局暂缓兼容后正常完结')
      const legacyDoneOut = await awaitLegacyGlobal
      assert.ok(legacyDoneOut.includes(tSameOther) && legacyDoneOut.includes('completed'))

      const sidSessionOnly = await mcpInit(port, coord.authToken, {
        'x-super-agent-client-session': 'win-mix',
        'x-super-agent-workspace': realB,
      })
      const sessionOnlyPending = await mcpCall<{ items: unknown[] }>(port, coord.authToken, sidSessionOnly, 'sa_read', { ref: 'outbox:pending' })
      assert.equal(sessionOnlyPending.isError, false)
      assert.equal(sessionOnlyPending.data.items.length, 0, '缺 surface 仅带 session 的会话读取 outbox:pending 不得越权跨窗返回')

      const sidNoWsOnly = await mcpInit(port, coord.authToken, {
        'x-super-agent-workspace': NO_WORKSPACE_SCOPE,
      })
      const noWsRead = await mcpCall<{ items: unknown[] }>(port, coord.authToken, sidNoWsOnly, 'sa_read', { ref: 'outbox:pending' })
      assert.equal(noWsRead.isError, false)
      assert.equal(noWsRead.data.items.length, 0, '无 channel 的 sa:no-workspace 会话读取 outbox:pending 必须返回空')

      const sidNoWsReal = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-nows-iso',
        'x-super-agent-workspace': NO_WORKSPACE_SCOPE,
      })
      const subNoWsIso = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sidNoWsReal, 'sa_submit', {
        opId: 'r2-5-nows-iso',
        workspace: NO_WORKSPACE_SCOPE,
        message: '无目录独立在途工作',
        tasks: [{ title: '无目录独立分析', instructions: '只读无目录', mode: 'live_read' }],
      })
      const tNoWsIso = subNoWsIso.data.tickets[0]!.id
      const tPhysDoneSameSess = await cliSubmit('agy-cli', 'win-nows-iso', realA, '同会话物理历史待收', '物理待收')
      await coord.runDispatchTick()
      await completeTicket(tPhysDoneSameSess, '物理目录回执不得混入无目录监听')
      const awaitNoWs = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-nows-iso', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realA, env: cliEnv, encoding: 'utf8' },
      )
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 1; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      await completeTicket(tNoWsIso, '无目录独立分析完成')
      const { stdout: noWsWakeOut } = await awaitNoWs
      assert.ok(noWsWakeOut.includes(tNoWsIso) && noWsWakeOut.includes('completed'))
      assert.equal(noWsWakeOut.includes(tPhysDoneSameSess), false, '活跃全为 sa:no-workspace 时双向隔离不得混入物理目录待收')

      const tExplicit = await cliSubmit('agy-cli', 'win-explicit-tk', realA, '显式编号等待验证', '显式编号')
      await coord.runDispatchTick()
      const awaitExplicit = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--ticket', tExplicit, '--session', 'win-explicit-tk', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realA, env: cliEnv, encoding: 'utf8' },
      )
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 1; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      await completeTicket(tExplicit, '显式编号工作完成')
      const { stdout: explicitOut } = await awaitExplicit
      assert.ok(explicitOut.includes(tExplicit) && explicitOut.includes('completed'), `显式 --ticket 等待兼容性须保持: ${explicitOut}`)

      const sidDonePause = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-done-then-pause',
        'x-super-agent-workspace': realA,
      })
      const subDp = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sidDonePause, 'sa_submit', {
        opId: 'r2-5-done-then-pause',
        message: '验证完成 B 后再暂停 A',
        tasks: [
          { title: '后暂停工作 A', instructions: '运行后暂停 A', mode: 'live_read' },
          { title: '先完结工作 B', instructions: '先完结 B', mode: 'live_read' },
        ],
      })
      const [tDpA, tDpB] = subDp.data.tickets.map(t => t.id) as [string, string]
      await coord.runDispatchTick()
      let dpSettled = false
      const awaitDp = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-done-then-pause', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realA, env: cliEnv, encoding: 'utf8' },
      ).then(res => { dpSettled = true; return res.stdout })
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 1; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      await completeTicket(tDpB, 'B 先完成待收成果-DP')
      await new Promise(r => setTimeout(r, 120))
      assert.equal(dpSettled, false, '仅 B 完成、A 仍在途时不得提前唤醒')
      assert.equal(
        coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-done-then-pause', workspace: realA }).length,
        1,
        'A 未停稳前 B 的待收回执不得被提前 ACK',
      )

      const origRequestStop = agy.requestStop.bind(agy)
      let releaseStopGate: (() => void) | null = null
      const stopEntered = new Promise<void>(resolveEntered => {
        agy.requestStop = async handle => {
          if (handle.assignmentId === coord.domain.get(tDpA)!.assignmentId) {
            resolveEntered()
            await new Promise<void>(r => { releaseStopGate = r })
          }
          await origRequestStop(handle)
        }
      })
      try {
        const pauseDpA = await mcpCall(port, coord.authToken, sidDonePause, 'sa_control', {
          opId: 'r2-5-dp-pause-a',
          id: tDpA,
          action: 'pause',
          foregroundRevision: 0,
        })
        assert.equal(pauseDpA.isError, false, pauseDpA.rawText)
        await stopEntered
        assert.equal(coord.domain.get(tDpA)!.status, 'pause_requested', '停止未确认前工单须处于 pause_requested')
        await new Promise(r => setTimeout(r, 120))
        assert.equal(dpSettled, false, '停止请求已提交但未停稳前绝不能提前唤醒')
        releaseStopGate!()
      } finally {
        agy.requestStop = origRequestStop
      }
      const dpOut = await awaitDp
      assert.equal(dpOut.includes('timeout'), false, `B 先完成后再暂停 A 必须正常唤醒而非超时: ${dpOut}`)
      assert.ok(dpOut.includes(tDpB) && dpOut.includes('B 先完成待收成果-DP'), `唤醒输出须包含 B 成果: ${dpOut}`)
      assert.ok(dpOut.includes(tDpA) && dpOut.includes('paused'), `唤醒输出须标明 A 为 paused: ${dpOut}`)
      assert.equal(coord.domain.get(tDpA)!.status, 'paused')
      assert.equal(
        coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-done-then-pause', workspace: realA }).length,
        1,
        '唤醒退出后 B 的待收回执仍须保持 pending，无提前 ACK',
      )
      const resumeDpA = await mcpCall(port, coord.authToken, sidDonePause, 'sa_control', {
        opId: 'r2-5-dp-resume-a',
        id: tDpA,
        action: 'resume',
        foregroundRevision: 0,
      })
      assert.equal(resumeDpA.isError, false, resumeDpA.rawText)
      await coord.runDispatchTick()
      assert.equal(coord.domain.get(tDpA)!.status, 'running', '暂停后恢复 A 须重新进入正常执行状态')

      const sidDoneCancel = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-done-then-cancel',
        'x-super-agent-workspace': realB,
      })
      const subDc = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sidDoneCancel, 'sa_submit', {
        opId: 'r2-5-done-then-cancel',
        message: '验证完成 B 后再取消 A',
        tasks: [
          { title: '后取消工作 A', instructions: '运行后取消 A', mode: 'live_read' },
          { title: '先完结工作 B', instructions: '先完结 B', mode: 'live_read' },
        ],
      })
      const [tDcA, tDcB] = subDc.data.tickets.map(t => t.id) as [string, string]
      await coord.runDispatchTick()
      let dcSettled = false
      const awaitDc = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-done-then-cancel', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realB, env: cliEnv, encoding: 'utf8' },
      ).then(res => { dcSettled = true; return res.stdout })
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 1; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      await completeTicket(tDcB, 'B 先完成待收成果-DC')
      await new Promise(r => setTimeout(r, 120))
      assert.equal(dcSettled, false, '仅 B 完成、A 仍在途时不得提前唤醒')
      const cancelDcA = await mcpCall(port, coord.authToken, sidDoneCancel, 'sa_control', {
        opId: 'r2-5-dc-cancel-a',
        id: tDcA,
        action: 'cancel',
        foregroundRevision: 0,
      })
      assert.equal(cancelDcA.isError, false, cancelDcA.rawText)
      const dcOut = await awaitDc
      assert.equal(dcOut.includes('timeout'), false, `B 先完成后再取消 A 必须正常唤醒而非超时: ${dcOut}`)
      assert.ok(dcOut.includes(tDcB) && dcOut.includes('B 先完成待收成果-DC'), `唤醒输出须包含 B 成果: ${dcOut}`)
      assert.ok(dcOut.includes(tDcA) && dcOut.includes('cancelled'), `唤醒输出须标明 A 为 cancelled: ${dcOut}`)
      assert.equal(coord.domain.get(tDcA)!.status, 'cancelled')
      assert.equal(
        coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-done-then-cancel', workspace: realB }).length,
        1,
        '取消唤醒退出后 B 的待收回执仍须保持 pending，无提前 ACK',
      )

      const sidRace = await mcpInit(port, coord.authToken, {
        'x-super-agent-surface': 'agy-cli',
        'x-super-agent-client-session': 'win-sse-wait-race',
        'x-super-agent-workspace': realA,
      })
      const subRace = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sidRace, 'sa_submit', {
        opId: 'r2-5-race',
        message: '验证 SSE 与 sa_wait 同时触发只输出一次且无残留',
        tasks: [
          { title: '并发完结工作 R1', instructions: '并发 R1', mode: 'live_read' },
          { title: '并发完结工作 R2', instructions: '并发 R2', mode: 'live_read' },
        ],
      })
      const [tR1, tR2] = subRace.data.tickets.map(t => t.id) as [string, string]
      await coord.runDispatchTick()
      const awaitRace = execFileAsync(
        process.execPath,
        [CLI_BIN, 'await-outbox', '--session', 'win-sse-wait-race', '--surface', 'agy-cli', '--home', homeDir, '--timeout', '6'],
        { cwd: realA, env: cliEnv, encoding: 'utf8' },
      )
      for (let i = 0; i < 60 && coord.eventSubscriberCount < 1; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      await Promise.all([
        completeTicket(tR1, '并发成果 R1'),
        completeTicket(tR2, '并发成果 R2'),
      ])
      const { stdout: raceOut } = await awaitRace
      const raceLines = raceOut.trim().split('\n').filter(Boolean)
      assert.equal(raceLines.length, 2, `SSE 与 sa_wait 同时触发须严格输出每个工单一次: ${raceOut}`)
      assert.equal(raceLines.filter(l => l.includes(tR1)).length, 1)
      assert.equal(raceLines.filter(l => l.includes(tR2)).length, 1)
      for (let i = 0; i < 40 && coord.eventSubscriberCount > 0; i += 1) {
        await new Promise(r => setTimeout(r, 25))
      }
      assert.equal(coord.eventSubscriberCount, 0, '唤醒退出后不得残留任何 SSE 订阅或等待')
      assert.equal(
        coord.domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'win-sse-wait-race', workspace: realA }).length,
        2,
        '并发唤醒退出后两项待收回执均保持 pending，无提前 ACK',
      )
    } finally {
      await coord.stop()
    }
  })
})
