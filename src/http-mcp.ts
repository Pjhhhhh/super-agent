/** @author Pjh 单例 Coordinator 环回 Streamable HTTP MCP 服务端、双端点鉴权、2 秒防抖合并与守护进程生命周期。 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import {
  isPoolKey,
  parseAccessMode,
  parseAgentRole,
  parseGitDeliveryMode,
  parsePoolKey,
  type AccessMode,
  type AdapterKind,
  type ChannelContext,
  type ControlAction,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type LaunchContext,
  type OutboxRecord,
  type PoolKey,
  type TaskInput,
} from './contracts.ts'
import { Domain, type DispatchSummary } from './domain.ts'
import { ensurePaths, loadOrCreateAuthToken, resolvePaths, type SuperAgentPaths } from './paths.ts'
import { defaultSettingsPath, loadHostRoutingSettings } from './settings.ts'
import { Watchdog, type WatchdogOptions, type WatchdogReport } from './watchdog.ts'

interface JsonRpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

interface RouterSession {
  readonly id: string
  channel?: ChannelContext
  readonly sseClients: Set<ServerResponse>
}

interface WorkerTokenRecord {
  readonly tokenHash: string
  readonly tokenPath: string
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
}

export type CoordinatorWatchdogOptions = Omit<
  WatchdogOptions,
  'domain' | 'adapters' | 'clock' | 'clockMs' | 'monotonicMs'
>

export interface CoordinatorServerOptions {
  readonly paths?: SuperAgentPaths
  readonly settings?: HostRoutingSettings
  readonly settingsPath?: string
  readonly port?: number
  readonly coalesceMs?: number
  readonly allowOrigins?: readonly string[]
  readonly adapters?: Partial<Record<AdapterKind, HostWorkerAdapter>>
  readonly panelHtmlProvider?: () => string
  readonly onTicketChanged?: (event: { type: string; data: unknown }) => void
  readonly clock?: () => string
  readonly clockMs?: () => number
  readonly monotonicMs?: () => number
  readonly watchdogIntervalMs?: number | null
  readonly watchdogOptions?: CoordinatorWatchdogOptions
}

const DEFAULT_PANEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Super Agent</title></head>
<body><main id="app">Super Agent 控制台面板加载中</main></body>
</html>`

const ROUTER_TOOLS = [
  {
    name: 'sa_submit',
    description: '向 Coordinator 提交新工单并按来源入口分池拆单',
    inputSchema: {
      type: 'object',
      required: ['workspace', 'message', 'tasks'],
      properties: {
        opId: { type: 'string' },
        workspace: { type: 'string' },
        repoCommonDir: { type: 'string' },
        message: { type: 'string' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
        tasks: { type: 'array', items: { type: 'object' } },
      },
    },
  },
  {
    name: 'sa_follow',
    description: '向已有工单追加补充要求或切换访问模式',
    inputSchema: {
      type: 'object',
      required: ['id', 'text'],
      properties: {
        opId: { type: 'string' },
        id: { type: 'string' },
        text: { type: 'string' },
        mode: { type: 'string', enum: ['live_read', 'exclusive_exec', 'write', 'read'] },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_status',
    description: '查询当前工作区与接入端（或全局 --all）的工单和并发池态势',
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
        all: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sa_read',
    description: '按引用链分页读取 Event / Thread / Ticket / Assignment / Report / Evidence / Attention 详情',
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      required: ['ref'],
      properties: {
        ref: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'sa_control',
    description: '暂停、取消或恢复指定工单',
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      required: ['id', 'action'],
      properties: {
        opId: { type: 'string' },
        id: { type: 'string' },
        action: { type: 'string', enum: ['pause', 'cancel', 'resume'] },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_resolve_attention',
    description: '回复工单挂起的 Attention 提问或安全审批',
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      required: ['attentionId'],
      properties: {
        opId: { type: 'string' },
        attentionId: { type: 'string' },
        allow: { type: 'boolean' },
        reply: { type: 'string' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_open_panel',
    description: '打开 Super Agent 实时分池队列与 Attention 交互面板',
    _meta: {
      ui: { resourceUri: 'ui://super-agent/panel.html', visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Super Agent' },
          { type: 'global', title: 'Super Agent' },
        ],
      },
    },
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
        all: { type: 'boolean' },
      },
    },
  },
] as const

const WORKER_TOOLS = [
  {
    name: 'sa_worker_progress',
    description: '向 Coordinator 上报当前执行代次的进展检查点或证据',
    inputSchema: {
      type: 'object',
      properties: {
        checkpoint: { type: 'string' },
        evidence: {},
      },
    },
  },
  {
    name: 'sa_worker_attention',
    description: '挂起当前执行轮并创建需要人类答复或审批的 Attention 阻塞项',
    inputSchema: {
      type: 'object',
      required: ['kind', 'prompt'],
      properties: {
        kind: { type: 'string', enum: ['question', 'approval'] },
        prompt: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        dirtyWorktree: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sa_worker_report',
    description: '提交当前执行代次的结构化完工报告触发有序静默与门禁验收',
    inputSchema: {
      type: 'object',
      required: ['summary', 'accepted'],
      properties: {
        summary: { type: 'string' },
        accepted: { type: 'boolean' },
        requirementsVersion: { type: 'integer' },
        turnId: { type: 'string' },
        evidence: {},
      },
    },
  },
] as const

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'utf8')
  const b = Buffer.from(bHex, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function asObj(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function readBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1]!.trim() : null
}

function normalizeLocalOrigins(origins?: readonly string[]): ReadonlySet<string> {
  const allowed = new Set<string>()
  if (!origins) return allowed
  for (const raw of origins) {
    const trimmed = raw.trim()
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error(`allowOrigins 包含非法 Origin: ${raw}`)
    }
    const host = parsed.hostname.toLowerCase()
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !isLoopback) {
      throw new Error(`allowOrigins 仅允许本机环回 Origin: ${raw}`)
    }
    allowed.add(parsed.origin)
  }
  return allowed
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) {
        fail(new Error('请求体超过 4 MiB 上限'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('JSON 请求体解析失败'))
      }
    })
    req.on('error', err => fail(err instanceof Error ? err : new Error(String(err))))
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

function rpcOk(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result }
}

function rpcErr(id: string | number | null | undefined, code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

function parseTaskInputs(rawTasks: unknown): TaskInput[] {
  if (!Array.isArray(rawTasks)) throw new Error('tasks 必须为数组')
  return rawTasks.map(item => {
    const obj = asObj(item)
    const deps = Array.isArray(obj.dependencies)
      ? obj.dependencies.filter((d): d is string => typeof d === 'string')
      : undefined
    const targetPool = isPoolKey(obj.targetPool) ? obj.targetPool : undefined
    const mode: AccessMode | 'read' = obj.mode === 'read' ? 'read' : parseAccessMode(obj.mode ?? 'live_read')
    const role = obj.role === 'analysis' ? 'analysis' : parseAgentRole(obj.role ?? 'worker')
    const gitDeliveryMode = obj.gitDeliveryMode !== undefined ? parseGitDeliveryMode(obj.gitDeliveryMode) : undefined
    return {
      ...(typeof obj.key === 'string' ? { key: obj.key } : {}),
      title: String(obj.title ?? ''),
      instructions: String(obj.instructions ?? ''),
      mode,
      role,
      ...(deps !== undefined ? { dependencies: deps } : {}),
      ...(targetPool !== undefined ? { targetPool } : {}),
      ...(typeof obj.isolateWorktree === 'boolean' ? { isolateWorktree: obj.isolateWorktree } : {}),
      ...(gitDeliveryMode !== undefined ? { gitDeliveryMode } : {}),
    }
  })
}

/** @author Pjh Coordinator HTTP MCP 常驻守护宿主：隔离 /mcp 与 /mcp/worker，防串台并按 2 秒防抖刷出 Outbox。 */
export class CoordinatorServer {
  readonly paths: SuperAgentPaths
  readonly domain: Domain
  readonly watchdog: Watchdog
  readonly authToken: string
  private readonly adapters: Partial<Record<AdapterKind, HostWorkerAdapter>>
  private readonly coalesceMs: number
  private readonly allowOrigins: ReadonlySet<string>
  private readonly panelHtmlProvider: () => string
  private readonly onTicketChanged?: (event: { type: string; data: unknown }) => void
  private readonly sessions = new Map<string, RouterSession>()
  private readonly workerTokens = new Map<string, WorkerTokenRecord>()
  private readonly assignmentTokenIndex = new Map<string, string>()
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly debounceIds = new Map<string, Set<string>>()
  private readonly requestedPort?: number
  private readonly watchdogIntervalMs: number | null
  private watchdogTimer: ReturnType<typeof setInterval> | null = null
  private watchdogInFlight: Promise<WatchdogReport> | null = null
  private stopped = false
  private server: Server | null = null
  private boundPort = 0
  private ownsDaemonInfo = false

  constructor(options: CoordinatorServerOptions = {}) {
    this.paths = options.paths ?? resolvePaths()
    ensurePaths(this.paths)
    this.authToken = loadOrCreateAuthToken(this.paths.authTokenPath)
    const settings = options.settings ?? loadHostRoutingSettings(options.settingsPath ?? defaultSettingsPath())
    this.adapters = options.adapters ?? {}
    this.coalesceMs = options.coalesceMs ?? 2000
    this.allowOrigins = normalizeLocalOrigins(options.allowOrigins)
    this.panelHtmlProvider = options.panelHtmlProvider ?? (() => DEFAULT_PANEL_HTML)
    this.onTicketChanged = options.onTicketChanged
    this.requestedPort = options.port
    this.watchdogIntervalMs = options.watchdogIntervalMs === undefined ? 30_000 : options.watchdogIntervalMs

    const initialPort = options.port ?? settings.listenPort ?? 0
    this.domain = new Domain({
      dbPath: this.paths.dbPath,
      settings,
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.clockMs ? { clockMs: options.clockMs } : {}),
      workerMcpUrl: `http://127.0.0.1:${initialPort}/mcp/worker`,
      tokenDir: this.paths.workerTokenDir,
      onLaunchPrepared: ctx => this.issueWorkerToken(ctx),
      onGenerationEnded: (assignmentId, generation) => this.revokeWorkerToken(assignmentId, generation),
    })
    this.watchdog = new Watchdog({
      domain: this.domain,
      adapters: this.adapters,
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.clockMs ? { clockMs: options.clockMs } : {}),
      ...(options.monotonicMs ? { monotonicMs: options.monotonicMs } : {}),
      ...options.watchdogOptions,
    })
  }

  get port(): number { return this.boundPort }
  get mcpUrl(): string { return `http://127.0.0.1:${this.boundPort}/mcp` }
  get workerMcpUrl(): string { return `http://127.0.0.1:${this.boundPort}/mcp/worker` }

  registerAdapter(kind: AdapterKind, adapter: HostWorkerAdapter): void {
    this.adapters[kind] = adapter
  }

  private assignmentKey(assignmentId: string, generation: number): string {
    return `${assignmentId}:${generation}`
  }

  private issueWorkerToken(ctx: LaunchContext): void {
    this.revokeWorkerToken(ctx.assignmentId, ctx.generation)
    const rawToken = randomBytes(24).toString('hex')
    const tokenHash = sha256Hex(rawToken)
    mkdirSync(dirname(ctx.workerTokenPath), { recursive: true, mode: 0o700 })
    writeFileSync(ctx.workerTokenPath, `${rawToken}\n`, { mode: 0o600 })
    chmodSync(ctx.workerTokenPath, 0o600)
    const record: WorkerTokenRecord = {
      tokenHash,
      tokenPath: ctx.workerTokenPath,
      ticketId: ctx.ticketId,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
    }
    this.workerTokens.set(tokenHash, record)
    this.assignmentTokenIndex.set(this.assignmentKey(ctx.assignmentId, ctx.generation), tokenHash)
  }

  private revokeWorkerToken(assignmentId: string, generation: number): void {
    const keyStr = this.assignmentKey(assignmentId, generation)
    const tokenHash = this.assignmentTokenIndex.get(keyStr)
    if (!tokenHash) return
    const record = this.workerTokens.get(tokenHash)
    this.workerTokens.delete(tokenHash)
    this.assignmentTokenIndex.delete(keyStr)
    if (record) {
      try { unlinkSync(record.tokenPath) } catch {}
    }
  }

  private resolveActiveWorkerToken(rawToken: string | null): WorkerTokenRecord | null {
    if (!rawToken) return null
    const tokenHash = sha256Hex(rawToken)
    const record = this.workerTokens.get(tokenHash)
    if (!record) return null
    const ticket = this.domain.store.getTicketIndex(record.ticketId)
    const active = ticket !== undefined
      && ticket.activeAssignmentId === record.assignmentId
      && ticket.activeGeneration === record.generation
      && ['launching', 'running', 'waiting', 'verifying'].includes(ticket.status)
    if (!active) {
      this.revokeWorkerToken(record.assignmentId, record.generation)
      return null
    }
    return record
  }

  private acquireDaemonLock(): void {
    const placeholder = JSON.stringify({
      pid: process.pid,
      port: 0,
      startedAt: new Date().toISOString(),
      socketDir: this.paths.socketDir,
    }, null, 2)

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(this.paths.daemonInfoPath, placeholder, { flag: 'wx', mode: 0o600 })
        chmodSync(this.paths.daemonInfoPath, 0o600)
        this.ownsDaemonInfo = true
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        let existingPid = 0
        let existingPort = 0
        try {
          const parsed = asObj(JSON.parse(readFileSync(this.paths.daemonInfoPath, 'utf8')))
          existingPid = typeof parsed.pid === 'number' ? parsed.pid : Number(parsed.pid ?? 0)
          existingPort = typeof parsed.port === 'number' ? parsed.port : Number(parsed.port ?? 0)
        } catch {
          existingPid = 0
        }
        if (isPidAlive(existingPid)) {
          throw new Error(`Coordinator 守护进程已在运行 (pid=${existingPid}, port=${existingPort})，拒绝重复启动`)
        }
        try { unlinkSync(this.paths.daemonInfoPath) } catch {}
      }
    }
    throw new Error(`无法获取 Coordinator 单例锁: ${this.paths.daemonInfoPath}`)
  }

  private writeDaemonInfo(port: number): void {
    const tmpPath = `${this.paths.daemonInfoPath}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(tmpPath, JSON.stringify({
      pid: process.pid,
      port,
      startedAt: new Date().toISOString(),
      socketDir: this.paths.socketDir,
    }, null, 2), { mode: 0o600 })
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, this.paths.daemonInfoPath)
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort
    this.acquireDaemonLock()
    const targetPort = this.requestedPort ?? this.domain.getSettings().listenPort ?? 0
    const server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(targetPort, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('无法获取 Coordinator HTTP 监听端口')
      this.server = server
      this.boundPort = addr.port
      this.domain.setWorkerEndpoint(`http://127.0.0.1:${this.boundPort}/mcp/worker`)
      this.writeDaemonInfo(this.boundPort)
      this.stopped = false
      await this.domain.reconcileStartup(this.adapters)
      if (this.watchdogIntervalMs !== null && this.watchdogIntervalMs > 0) {
        this.watchdogTimer = setInterval(() => {
          void this.runWatchdogTick().catch(() => {})
        }, this.watchdogIntervalMs)
        this.watchdogTimer.unref?.()
      }
      return this.boundPort
    } catch (error) {
      if (this.server) {
        const active = this.server
        this.server = null
        const closed = new Promise<void>(resolve => active.close(() => resolve()))
        active.closeAllConnections?.()
        await closed
      } else {
        try { server.close() } catch {}
      }
      if (this.ownsDaemonInfo) {
        this.ownsDaemonInfo = false
        try { unlinkSync(this.paths.daemonInfoPath) } catch {}
      }
      throw error
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = null
    }
    if (this.watchdogInFlight) {
      try { await this.watchdogInFlight } catch {}
    }
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    this.debounceIds.clear()
    for (const session of this.sessions.values()) {
      for (const sse of session.sseClients) {
        try { sse.end() } catch {}
      }
      session.sseClients.clear()
    }
    this.sessions.clear()
    for (const keyStr of [...this.assignmentTokenIndex.keys()]) {
      const [assignmentId, genRaw] = keyStr.split(':')
      if (assignmentId && genRaw) this.revokeWorkerToken(assignmentId, Number(genRaw))
    }
    if (this.server) {
      const s = this.server
      this.server = null
      const closed = new Promise<void>(resolve => s.close(() => resolve()))
      s.closeAllConnections?.()
      await closed
    }
    if (this.ownsDaemonInfo) {
      this.ownsDaemonInfo = false
      try { unlinkSync(this.paths.daemonInfoPath) } catch {}
    }
    if (this.watchdogInFlight) {
      try { await this.watchdogInFlight } catch {}
    }
    this.domain.close()
  }

  async runDispatchTick(): Promise<DispatchSummary> {
    const summary = await this.domain.dispatchTick(this.adapters)
    this.drainOutbox()
    if (summary.launched.length || summary.delivered.length || summary.stopped.length) {
      this.onTicketChanged?.({ type: 'dispatch.tick', data: summary })
    }
    return summary
  }

  async runWatchdogTick(): Promise<WatchdogReport> {
    if (this.watchdogInFlight) return this.watchdogInFlight
    const run = (async () => {
      const report = await this.watchdog.inspectOnce()
      if (!this.stopped) {
        this.drainOutbox()
        if (report.reconciled.some(entry => entry.applied)) {
          this.onTicketChanged?.({ type: 'watchdog.reconciled', data: report })
        }
      }
      return report
    })()
    this.watchdogInFlight = run
    try {
      return await run
    } finally {
      if (this.watchdogInFlight === run) {
        this.watchdogInFlight = null
      }
    }
  }

  private checkHostAndOrigin(req: IncomingMessage, res: ServerResponse): boolean {
    const expectedHost = `127.0.0.1:${this.boundPort}`
    if (req.headers.host !== expectedHost) {
      sendJson(res, 403, { error: `拒绝非环回固定 Host 请求: ${String(req.headers.host ?? '')}` })
      return false
    }
    const origin = req.headers.origin
    if (typeof origin === 'string' && origin.trim().length > 0) {
      const trimmedOrigin = origin.trim()
      if (!this.allowOrigins.has(trimmedOrigin)) {
        sendJson(res, 403, { error: `拒绝跨源 Origin 请求: ${trimmedOrigin}` })
        return false
      }
    }
    return true
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.checkHostAndOrigin(req, res)) return
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'

    if (urlPath === '/mcp/worker') {
      await this.handleWorkerEndpoint(req, res)
      return
    }
    if (urlPath === '/mcp') {
      await this.handleRouterEndpoint(req, res)
      return
    }
    if (urlPath === '/watchdog/once') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Watchdog 端点仅接受 POST' })
        return
      }
      if (!this.verifyRouterAuth(req, res)) return
      if (this.stopped) {
        sendJson(res, 503, { error: 'Coordinator 正在停机' })
        return
      }
      try {
        const report = await this.runWatchdogTick()
        sendJson(res, 200, { mode: 'daemon', port: this.boundPort, ...report })
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (urlPath === '/healthz' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, port: this.boundPort })
      return
    }
    sendJson(res, 404, { error: 'Not found' })
  }

  private verifyRouterAuth(req: IncomingMessage, res: ServerResponse): boolean {
    const token = readBearerToken(req)
    if (!token || !timingSafeHexEqual(sha256Hex(token), sha256Hex(this.authToken))) {
      sendJson(res, 401, { error: 'Router Bearer Token 无效或缺失' })
      return false
    }
    return true
  }

  private async handleRouterEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.verifyRouterAuth(req, res)) return
    const sessionHeader = typeof req.headers['mcp-session-id'] === 'string'
      ? req.headers['mcp-session-id'].trim()
      : undefined

    if (req.method === 'GET') {
      if (!sessionHeader) {
        sendJson(res, 400, { error: 'SSE 订阅缺少 Mcp-Session-Id 头' })
        return
      }
      const session = this.sessions.get(sessionHeader)
      if (!session) {
        sendJson(res, 404, { error: 'Mcp-Session-Id 不存在或守护进程已重启' })
        return
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Mcp-Session-Id': session.id,
      })
      const removeClient = () => { session.sseClients.delete(res) }
      req.on('close', removeClient)
      res.on('close', removeClient)
      res.on('error', removeClient)
      try {
        res.write(': connected\n\n')
      } catch {
        removeClient()
        return
      }
      session.sseClients.add(res)
      this.flushPendingForSession(session)
      return
    }

    if (req.method === 'DELETE') {
      if (!sessionHeader || !this.sessions.has(sessionHeader)) {
        sendJson(res, 404, { error: 'Mcp-Session-Id 不存在' })
        return
      }
      const session = this.sessions.get(sessionHeader)!
      for (const sse of session.sseClients) sse.end()
      this.sessions.delete(sessionHeader)
      res.writeHead(204).end()
      return
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' })
      return
    }

    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, rpcErr(null, -32700, error instanceof Error ? error.message : String(error)))
      return
    }

    const reqObj = asObj(body)
    const method = typeof reqObj.method === 'string' ? reqObj.method : ''
    const rpcReq: JsonRpcRequest = {
      id: typeof reqObj.id === 'string' || typeof reqObj.id === 'number' || reqObj.id === null ? reqObj.id : undefined,
      method,
      params: asObj(reqObj.params),
    }

    if (method === 'initialize') {
      const sessionId = randomUUID()
      const headerSurface = req.headers['x-super-agent-surface']
      const headerClientId = req.headers['x-super-agent-client-session']
      let boundChannel: ChannelContext | undefined
      if (headerSurface !== undefined || headerClientId !== undefined) {
        let surface: PoolKey
        try {
          surface = headerSurface !== undefined
            ? parsePoolKey(headerSurface, 'x-super-agent-surface')
            : this.domain.getSettings().defaultSurface
        } catch (error) {
          sendJson(res, 400, rpcErr(rpcReq.id, -32602, error instanceof Error ? error.message : String(error)))
          return
        }
        const clientSessionId = typeof headerClientId === 'string' && headerClientId.trim()
          ? headerClientId.trim()
          : sessionId
        boundChannel = { surface, clientSessionId }
      }
      this.sessions.set(sessionId, {
        id: sessionId,
        channel: boundChannel,
        sseClients: new Set(),
      })
      sendJson(res, 200, rpcOk(rpcReq.id, {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: { name: 'super-agent', version: '0.1.0' },
      }), { 'Mcp-Session-Id': sessionId })
      return
    }

    if (!sessionHeader) {
      sendJson(res, 400, rpcErr(rpcReq.id, -32600, '缺少 Mcp-Session-Id 头'))
      return
    }
    const session = this.sessions.get(sessionHeader)
    if (!session) {
      sendJson(res, 404, rpcErr(rpcReq.id, -32001, 'Unknown or expired Mcp-Session-Id'))
      return
    }

    if (method === 'notifications/initialized') {
      res.writeHead(202).end()
      return
    }
    if (method === 'ping') {
      sendJson(res, 200, rpcOk(rpcReq.id, {}))
      return
    }
    if (method === 'tools/list') {
      sendJson(res, 200, rpcOk(rpcReq.id, { tools: ROUTER_TOOLS }))
      return
    }
    if (method === 'resources/list') {
      sendJson(res, 200, rpcOk(rpcReq.id, {
        resources: [{
          uri: 'ui://super-agent/panel.html',
          name: 'Super Agent 控制台面板',
          mimeType: 'text/html;profile=mcp-app',
          _meta: { ui: { prefersBorder: false } },
        }],
      }))
      return
    }
    if (method === 'resources/read') {
      const uri = typeof rpcReq.params?.uri === 'string' ? rpcReq.params.uri : ''
      if (uri !== 'ui://super-agent/panel.html') {
        sendJson(res, 200, rpcErr(rpcReq.id, -32002, `未知面板资源: ${uri}`))
        return
      }
      sendJson(res, 200, rpcOk(rpcReq.id, {
        contents: [{
          uri,
          mimeType: 'text/html;profile=mcp-app',
          text: this.panelHtmlProvider(),
          _meta: { ui: { prefersBorder: false } },
        }],
      }))
      return
    }
    if (method === 'tools/call') {
      try {
        const result = await this.executeRouterTool(session, rpcReq.params ?? {})
        sendJson(res, 200, rpcOk(rpcReq.id, result))
      } catch (error) {
        sendJson(res, 200, rpcErr(rpcReq.id, -32000, error instanceof Error ? error.message : String(error)))
      }
      return
    }
    sendJson(res, 200, rpcErr(rpcReq.id, -32601, `未知 MCP 方法: ${method}`))
  }

  private resolveSessionChannel(
    session: RouterSession,
    args: Record<string, unknown>,
    bindDefault: boolean,
  ): ChannelContext | undefined {
    const requestedSurface = args.surface !== undefined ? parsePoolKey(args.surface, 'surface') : undefined
    let requestedClient: string | undefined
    if (args.clientSessionId !== undefined) {
      if (typeof args.clientSessionId !== 'string' || !args.clientSessionId.trim()) {
        throw new Error('clientSessionId 必须为非空字符串')
      }
      requestedClient = args.clientSessionId.trim()
    }

    if (session.channel) {
      if (requestedSurface !== undefined && requestedSurface !== session.channel.surface) {
        throw new Error(`会话已绑定 ${session.channel.surface}，禁止伪造切换至 ${requestedSurface}`)
      }
      if (requestedClient !== undefined && requestedClient !== session.channel.clientSessionId) {
        throw new Error('会话已绑定 clientSessionId，禁止在同一 MCP 会话内冒用其他窗口标识')
      }
      return session.channel
    }

    if (!bindDefault && requestedSurface === undefined && requestedClient === undefined) {
      return undefined
    }
    const defaultSurface = this.domain.getSettings().defaultSurface
    session.channel = {
      surface: requestedSurface ?? defaultSurface,
      clientSessionId: requestedClient ?? session.id,
    }
    this.flushPendingForSession(session)
    return session.channel
  }

  private bindSessionChannel(session: RouterSession, args: Record<string, unknown>): ChannelContext {
    return this.resolveSessionChannel(session, args, true)!
  }

  private buildPanelStructuredContent(args: Record<string, unknown>, sessionChannel?: ChannelContext) {
    const all = args.all === true
    const surface: PoolKey | undefined = isPoolKey(args.surface) ? args.surface : sessionChannel?.surface
    const workspace = typeof args.workspace === 'string' && args.workspace.trim() ? args.workspace.trim() : undefined
    const tickets = this.domain.list(all ? { all: true } : { workspace, surface })
    const allTickets = this.domain.list({ all: true })
    const settings = this.domain.getSettings()
    const pools = (['agy-app', 'agy-cli', 'codex-cli'] as const).map(poolKey => ({
      poolKey,
      maxWorkers: settings.pools[poolKey].maxWorkers,
      activeSlots: allTickets.filter(t => t.poolKey === poolKey && t.holdsSlot).length,
      queuedCount: allTickets.filter(t => t.poolKey === poolKey && t.status === 'queued').length,
      rateLimited: this.domain.isPoolRateLimited(poolKey),
    }))
    const attentions = allTickets.flatMap(ticket => {
      const pending = this.domain.store.getPendingAttentionForTicket(ticket.id)
      return pending ? [{ ...pending, poolKey: ticket.poolKey, surface: ticket.surface, workspace: ticket.workspace }] : []
    })
    return {
      filter: all ? { all: true } : { surface: surface ?? null, workspace: workspace ?? null },
      pools,
      tickets,
      attentions,
      leases: this.domain.store.listLeases(),
    }
  }

  private async executeRouterTool(session: RouterSession, params: Record<string, unknown>) {
    const name = typeof params.name === 'string' ? params.name : ''
    const args = asObj(params.arguments)

    if (name === 'sa_submit') {
      const channel = this.bindSessionChannel(session, args)
      const submitted = this.domain.submit({
        opId: typeof args.opId === 'string' && args.opId ? args.opId : randomUUID(),
        workspace: String(args.workspace ?? ''),
        ...(typeof args.repoCommonDir === 'string' && args.repoCommonDir ? { repoCommonDir: args.repoCommonDir } : {}),
        message: String(args.message ?? ''),
        tasks: parseTaskInputs(args.tasks),
        channel,
      })
      const dispatch = await this.runDispatchTick()
      const tickets = submitted.map(item => this.domain.get(item.id) ?? item)
      this.onTicketChanged?.({ type: 'ticket.submitted', data: { tickets, dispatch } })
      return {
        content: [{ type: 'text', text: JSON.stringify({ tickets, dispatch }) }],
        structuredContent: { tickets, dispatch },
      }
    }

    if (name === 'sa_follow') {
      this.resolveSessionChannel(session, args, false)
      const mode = args.mode !== undefined ? parseAccessMode(args.mode) : undefined
      const followed = this.domain.follow({
        opId: typeof args.opId === 'string' && args.opId ? args.opId : randomUUID(),
        id: String(args.id ?? ''),
        text: String(args.text ?? ''),
        ...(mode !== undefined ? { mode } : {}),
      })
      const dispatch = await this.runDispatchTick()
      const ticket = this.domain.get(followed.id) ?? followed
      this.onTicketChanged?.({ type: 'ticket.followed', data: { ticket, dispatch } })
      return {
        content: [{ type: 'text', text: JSON.stringify({ ticket, dispatch }) }],
        structuredContent: { ticket, dispatch },
      }
    }

    if (name === 'sa_status') {
      const channel = this.resolveSessionChannel(session, args, false)
      const structured = this.buildPanelStructuredContent(args, channel)
      return {
        content: [{ type: 'text', text: JSON.stringify(structured) }],
        structuredContent: structured,
      }
    }

    if (name === 'sa_read') {
      const page = this.domain.read(String(args.ref ?? ''), {
        offset: typeof args.offset === 'number' ? args.offset : 0,
        limit: typeof args.limit === 'number' ? args.limit : 20,
      })
      if (!page) throw new Error(`找不到引用 ${String(args.ref ?? '')}`)
      return {
        content: [{ type: 'text', text: JSON.stringify(page) }],
        structuredContent: page,
      }
    }

    if (name === 'sa_control') {
      this.resolveSessionChannel(session, args, false)
      const actionRaw = String(args.action ?? '')
      if (actionRaw !== 'pause' && actionRaw !== 'cancel' && actionRaw !== 'resume') {
        throw new Error(`无效的控制动作: ${actionRaw}`)
      }
      const action: ControlAction = actionRaw
      const controlled = this.domain.control({
        opId: typeof args.opId === 'string' && args.opId ? args.opId : randomUUID(),
        id: String(args.id ?? ''),
        action,
      })
      const dispatch = await this.runDispatchTick()
      const ticket = this.domain.get(controlled.id) ?? controlled
      this.onTicketChanged?.({ type: 'ticket.controlled', data: { ticket, dispatch } })
      return {
        content: [{ type: 'text', text: JSON.stringify({ ticket, dispatch }) }],
        structuredContent: { ticket, dispatch },
      }
    }

    if (name === 'sa_resolve_attention') {
      this.resolveSessionChannel(session, args, false)
      const resolved = this.domain.resolveAttention({
        opId: typeof args.opId === 'string' && args.opId ? args.opId : randomUUID(),
        attentionId: String(args.attentionId ?? ''),
        ...(typeof args.allow === 'boolean' ? { allow: args.allow } : {}),
        ...(typeof args.reply === 'string' ? { reply: args.reply } : {}),
      })
      const dispatch = await this.runDispatchTick()
      const ticket = this.domain.get(resolved.id) ?? resolved
      this.onTicketChanged?.({ type: 'attention.resolved', data: { ticket, dispatch } })
      return {
        content: [{ type: 'text', text: JSON.stringify({ ticket, dispatch }) }],
        structuredContent: { ticket, dispatch },
      }
    }

    if (name === 'sa_open_panel') {
      const channel = this.resolveSessionChannel(session, args, false)
      const structured = this.buildPanelStructuredContent(args, channel)
      return {
        content: [{ type: 'text', text: `Super Agent 当前工单数: ${structured.tickets.length}` }],
        structuredContent: structured,
      }
    }

    throw new Error(`未知 Router 工具: ${name}`)
  }

  private async handleWorkerEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Worker 回调端点仅接受 POST' })
      return
    }
    const tokenRecord = this.resolveActiveWorkerToken(readBearerToken(req))
    if (!tokenRecord) {
      sendJson(res, 401, { error: 'Worker Token 无效、已过期或对应工单代次已终止' })
      return
    }

    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, rpcErr(null, -32700, error instanceof Error ? error.message : String(error)))
      return
    }

    const reqObj = asObj(body)
    const method = typeof reqObj.method === 'string' ? reqObj.method : ''
    const id = typeof reqObj.id === 'string' || typeof reqObj.id === 'number' || reqObj.id === null ? reqObj.id : undefined
    const params = asObj(reqObj.params)

    if (method === 'initialize') {
      sendJson(res, 200, rpcOk(id, {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'super-agent-worker', version: '0.1.0' },
      }))
      return
    }
    if (method === 'notifications/initialized') {
      res.writeHead(202).end()
      return
    }
    if (method === 'tools/list') {
      sendJson(res, 200, rpcOk(id, { tools: WORKER_TOOLS }))
      return
    }
    if (method !== 'tools/call') {
      sendJson(res, 200, rpcErr(id, -32601, `Worker 端点禁止调用该方法: ${method}`))
      return
    }

    const toolName = typeof params.name === 'string' ? params.name : ''
    const args = asObj(params.arguments)

    if (
      (typeof args.ticketId === 'string' && args.ticketId !== tokenRecord.ticketId)
      || (typeof args.assignmentId === 'string' && args.assignmentId !== tokenRecord.assignmentId)
      || (typeof args.generation === 'number' && args.generation !== tokenRecord.generation)
    ) {
      sendJson(res, 200, rpcErr(id, -32003, 'Worker Token 仅允许回报自身绑定的 (ticketId, assignmentId, generation)'))
      return
    }

    try {
      if (toolName === 'sa_worker_progress') {
        const view = this.domain.progress(tokenRecord.ticketId, {
          assignmentId: tokenRecord.assignmentId,
          generation: tokenRecord.generation,
          ...(typeof args.checkpoint === 'string' ? { checkpoint: args.checkpoint } : {}),
          ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
        })
        this.onTicketChanged?.({ type: 'worker.progress', data: view })
        sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(view) }], structuredContent: view }))
        return
      }

      if (toolName === 'sa_worker_attention') {
        const kind = args.kind === 'approval' ? 'approval' : 'question'
        const options = Array.isArray(args.options)
          ? args.options.filter((opt): opt is string => typeof opt === 'string')
          : undefined
        const record = this.domain.raiseAttention({
          id: tokenRecord.ticketId,
          assignmentId: tokenRecord.assignmentId,
          generation: tokenRecord.generation,
          kind,
          prompt: String(args.prompt ?? ''),
          ...(options !== undefined ? { options } : {}),
          ...(typeof args.dirtyWorktree === 'boolean' ? { dirtyWorktree: args.dirtyWorktree } : {}),
        })
        this.drainOutbox()
        this.onTicketChanged?.({ type: 'worker.attention', data: record })
        sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(record) }], structuredContent: record }))
        return
      }

      if (toolName === 'sa_worker_report') {
        const ticket = this.domain.get(tokenRecord.ticketId)
        const view = await this.domain.verifyAndComplete(tokenRecord.ticketId, {
          assignmentId: tokenRecord.assignmentId,
          generation: tokenRecord.generation,
          requirementsVersion: typeof args.requirementsVersion === 'number'
            ? args.requirementsVersion
            : (ticket?.requirementsVersion ?? 1),
          ...(typeof args.turnId === 'string' ? { turnId: args.turnId } : {}),
          summary: String(args.summary ?? ''),
          accepted: args.accepted === true,
          ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
        }, this.adapters)
        await this.runDispatchTick()
        this.onTicketChanged?.({ type: 'worker.report', data: view })
        sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(view) }], structuredContent: view }))
        return
      }

      sendJson(res, 200, rpcErr(id, -32601, `Worker 回调面不暴露工具: ${toolName}`))
    } catch (error) {
      sendJson(res, 200, rpcErr(id, -32000, error instanceof Error ? error.message : String(error)))
    }
  }

  private findOnlineSessions(source: string, thread: string): RouterSession[] {
    const result: RouterSession[] = []
    for (const session of this.sessions.values()) {
      if (!session.sseClients.size || !session.channel) continue
      if (`local:${session.channel.surface}` === source && session.channel.clientSessionId === thread) {
        result.push(session)
      }
    }
    return result
  }

  private emitSseMessages(sessions: readonly RouterSession[], messages: readonly OutboxRecord[]): void {
    if (!sessions.length || !messages.length) return
    const text = messages.map(m => (m.ticketId ? `[${m.ticketId}] ${m.text}` : m.text)).join('\n')
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: {
        level: 'info',
        data: {
          text,
          items: messages.map(m => ({ id: m.id, kind: m.kind, ticketId: m.ticketId ?? null, text: m.text })),
        },
      },
    })
    const frame = `event: message\ndata: ${payload}\n\n`
    for (const session of sessions) {
      for (const client of [...session.sseClients]) {
        if (client.writableEnded || client.destroyed) {
          session.sseClients.delete(client)
          continue
        }
        try {
          client.write(frame)
        } catch {
          session.sseClients.delete(client)
          try { client.destroy() } catch {}
        }
      }
    }
  }

  private flushPendingForSession(session: RouterSession): void {
    if (!session.channel || !session.sseClients.size) return
    const source = `local:${session.channel.surface}`
    const thread = session.channel.clientSessionId
    const sent = this.domain.store.flushOutbox({ source, thread })
    this.emitSseMessages([session], sent)
  }

  drainOutbox(): void {
    const pending = this.domain.store.listOutbox('pending')
    for (const item of pending) {
      const source = item.channel.source
      const thread = item.channel.thread
      const sessions = this.findOnlineSessions(source, thread)
      if (!sessions.length) continue

      if (item.immediate) {
        const flushed = this.domain.store.flushOutbox({ source, thread, ids: [item.id] })
        this.emitSseMessages(sessions, flushed)
        continue
      }

      const channelKey = `${source}\0${thread}`
      const bucket = this.debounceIds.get(channelKey) ?? new Set<string>()
      bucket.add(item.id)
      this.debounceIds.set(channelKey, bucket)
      if (!this.debounceTimers.has(channelKey)) {
        const timer = setTimeout(() => {
          this.debounceTimers.delete(channelKey)
          const bufferedIds = [...(this.debounceIds.get(channelKey) ?? [])]
          this.debounceIds.delete(channelKey)
          const liveSessions = this.findOnlineSessions(source, thread)
          if (!liveSessions.length || !bufferedIds.length) return
          const flushed = this.domain.store.flushOutbox({ source, thread, ids: bufferedIds })
          this.emitSseMessages(liveSessions, flushed)
        }, this.coalesceMs)
        this.debounceTimers.set(channelKey, timer)
      }
    }
  }
}
