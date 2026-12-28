/** @author Pjh */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_AUTO_ROUTE_POLICY,
  NO_WORKSPACE_SCOPE,
  isNoWorkspace,
  parseAutoRoutePolicy,
  type AutoRoutePolicy,
  type PoolKey,
} from '../contracts.ts'
import { IndependentWatchdog } from '../independent-watchdog.ts'
import { loadAutoRoutePolicyFile, resolvePaths } from '../paths.ts'
import { buildTakeoverCommand, formatTokenUsage, formatWorkspaceLabel } from '../rex-observer.ts'

export interface DaemonConnection {
  readonly port: number
  readonly authToken: string
}

export interface ParsedCliArgs {
  readonly flags: ReadonlyMap<string, string>
  readonly booleans: ReadonlySet<string>
  readonly positionals: readonly string[]
}

const MAX_VALID_PID = 2_147_483_647

type PidProbeState = 'alive' | 'not_found' | 'unknown'

export function probePidState(pid: number): PidProbeState {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_VALID_PID) return 'unknown'
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EPERM') return 'alive'
    if (code === 'ESRCH') return 'not_found'
    return 'unknown'
  }
}

export function parseStrictInt(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
  return Number.NaN
}

export function isPidAlive(pid: number): boolean {
  return probePidState(pid) === 'alive'
}

export function readAutoRoutePolicyReadOnly(paths: ReturnType<typeof resolvePaths>): AutoRoutePolicy {
  if (existsSync(paths.autoRoutePolicyPath)) {
    return loadAutoRoutePolicyFile(paths.autoRoutePolicyPath)
  }
  if (!existsSync(paths.dbPath)) {
    return DEFAULT_AUTO_ROUTE_POLICY
  }
  try {
    if (statSync(paths.dbPath).size === 0) {
      return DEFAULT_AUTO_ROUTE_POLICY
    }
  } catch {
    return DEFAULT_AUTO_ROUTE_POLICY
  }
  let ro: DatabaseSync | null = null
  try {
    const hasWal = existsSync(`${paths.dbPath}-wal`)
    const target = hasWal ? paths.dbPath : `${pathToFileURL(paths.dbPath).href}?mode=ro&immutable=1`
    ro = new DatabaseSync(target, { readOnly: true })
    ro.exec('PRAGMA busy_timeout = 5000;')
    const row = ro
      .prepare("SELECT value FROM sa_aggregate WHERE kind = 'policy' AND id = 'auto_route'")
      .get() as { value?: unknown } | undefined
    if (row && typeof row.value === 'string') {
      return parseAutoRoutePolicy(JSON.parse(row.value))
    }
    return DEFAULT_AUTO_ROUTE_POLICY
  } catch {
    return DEFAULT_AUTO_ROUTE_POLICY
  } finally {
    if (ro) {
      try { ro.close() } catch {}
    }
  }
}

export function parseIntFlag(
  raw: string,
  flagName: string,
  { min, max }: { min: number; max?: number },
): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flagName} 必须为整数: ${raw}`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    const range = max !== undefined ? `[${min}, ${max}]` : `>= ${min}`
    throw new Error(`${flagName} 超出有效范围 ${range}: ${raw}`)
  }
  return value
}

export function loadDaemonConnection(homeOverride?: string): DaemonConnection | null {
  const forbiddenPort = Number(process.env.SA_FORBID_OFFICIAL_PORT ?? 0)
  const assertAllowedPort = (port: number) => {
    if (process.env.SA_ISOLATED_TEST === '1' && forbiddenPort > 0 && port === forbiddenPort) {
      throw new Error(`隔离测试禁止连接正式端口 ${forbiddenPort}`)
    }
  }
  const paths = resolvePaths({ homeDir: homeOverride })
  if (!existsSync(paths.daemonInfoPath) || !existsSync(paths.authTokenPath)) return null
  let rawInfo: unknown
  try {
    rawInfo = JSON.parse(readFileSync(paths.daemonInfoPath, 'utf8'))
  } catch {
    return null
  }
  if (typeof rawInfo !== 'object' || rawInfo === null || Array.isArray(rawInfo)) return null
  const info = rawInfo as { pid?: unknown; port?: unknown }
  const pid = parseStrictInt(info.pid)
  if (!isPidAlive(pid)) return null
  const port = parseStrictInt(info.port)
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) return null
  assertAllowedPort(port)
  const authToken = readFileSync(paths.authTokenPath, 'utf8').trim()
  return authToken ? { port, authToken } : null
}

export type CoordinatorState =
  | { readonly state: 'online'; readonly pid: number; readonly conn: DaemonConnection }
  | { readonly state: 'confirmed_offline' }
  | { readonly state: 'unknown'; readonly reason: string }

export function inspectCoordinatorState(paths: ReturnType<typeof resolvePaths>): CoordinatorState {
  if (!existsSync(paths.daemonInfoPath)) {
    return { state: 'confirmed_offline' }
  }
  let info: unknown
  try {
    info = JSON.parse(readFileSync(paths.daemonInfoPath, 'utf8'))
  } catch {
    return { state: 'unknown', reason: 'daemon.json 解析失败，无法确认 Coordinator 离线状态' }
  }
  if (typeof info !== 'object' || info === null || Array.isArray(info)) {
    return { state: 'unknown', reason: 'daemon.json 格式无效，无法确认 Coordinator 离线状态' }
  }
  const obj = info as { pid?: unknown; port?: unknown }
  const pid = parseStrictInt(obj.pid)
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_VALID_PID) {
    return { state: 'unknown', reason: 'daemon.json 中的 pid 无效或超出有效范围，无法确认 Coordinator 离线状态' }
  }
  const pidState = probePidState(pid)
  if (pidState === 'not_found') {
    return { state: 'confirmed_offline' }
  }
  if (pidState !== 'alive') {
    return { state: 'unknown', reason: `无法确认 Coordinator 进程（PID ${pid}）状态` }
  }
  const port = parseStrictInt(obj.port)
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    return { state: 'unknown', reason: `Coordinator 正在运行（PID ${pid}），但 daemon.json 端口无效` }
  }
  if (!existsSync(paths.authTokenPath)) {
    return { state: 'unknown', reason: `Coordinator 正在运行（PID ${pid}），但缺少 auth.token` }
  }
  const authToken = readFileSync(paths.authTokenPath, 'utf8').trim()
  if (!authToken) {
    return { state: 'unknown', reason: `Coordinator 正在运行（PID ${pid}），但 auth.token 为空` }
  }
  return { state: 'online', pid, conn: { port, authToken } }
}

const WORKER_ADMIN_BLOCK_ENV_KEYS = ['SA_WORKER_HOST', 'SA_ASSIGNMENT_ID', 'SA_TICKET_ID', 'CODEX_SANDBOX'] as const
const BACKGROUND_WORKER_ENV_KEYS = ['SA_WORKER_HOST', 'SA_ASSIGNMENT_ID', 'SA_TICKET_ID'] as const

export function assertNotBackgroundWorkerEnvironment(commandName: string): void {
  const detected = BACKGROUND_WORKER_ENV_KEYS.filter(key => {
    const val = process.env[key]
    return typeof val === 'string' && val.trim().length > 0
  })
  if (detected.length > 0) {
    throw new Error(`禁止后台 Worker 执行 ${commandName} 命令（检测到标记: ${detected.join(', ')}）`)
  }
}

export function assertNotWorkerEnvironmentForAdmin(): void {
  const detected = WORKER_ADMIN_BLOCK_ENV_KEYS.filter(key => {
    const val = process.env[key]
    return typeof val === 'string' && val.trim().length > 0
  })
  if (detected.length > 0) {
    throw new Error(`禁止在后台 Worker 执行环境中加载管理员凭证或发起人工核销（检测到标记: ${detected.join(', ')}）`)
  }
}

export function loadAdminConnection(homeOverride?: string): { readonly port: number; readonly adminToken: string } {
  assertNotWorkerEnvironmentForAdmin()
  const paths = resolvePaths({ homeDir: homeOverride })
  if (!existsSync(paths.daemonInfoPath)) {
    throw new Error('Coordinator daemon.json 不存在，无法连接独立管理通道')
  }
  let rawInfo: unknown
  try {
    rawInfo = JSON.parse(readFileSync(paths.daemonInfoPath, 'utf8'))
  } catch {
    throw new Error('daemon.json 解析失败，无法确认 Coordinator 运行状态')
  }
  if (typeof rawInfo !== 'object' || rawInfo === null || Array.isArray(rawInfo)) {
    throw new Error('daemon.json 格式无效，无法连接独立管理通道')
  }
  const info = rawInfo as { pid?: unknown; port?: unknown }
  const pid = parseStrictInt(info.pid)
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_VALID_PID) {
    throw new Error('daemon.json 中的 pid 无效或超出有效范围，无法连接独立管理通道')
  }
  const pidState = probePidState(pid)
  if (pidState === 'not_found') {
    throw new Error('Coordinator 未运行，无法连接独立管理通道')
  }
  if (pidState !== 'alive') {
    throw new Error(`无法确认 Coordinator 进程（PID ${pid}）状态，无法连接独立管理通道`)
  }
  const port = parseStrictInt(info.port)
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    throw new Error('daemon.json 中的 port 无效')
  }
  if (!existsSync(paths.adminTokenPath)) {
    throw new Error(`独立管理凭证不存在或无权访问: ${paths.adminTokenPath}`)
  }
  const adminToken = readFileSync(paths.adminTokenPath, 'utf8').trim()
  if (adminToken.length < 32) {
    throw new Error('独立管理凭证无效')
  }
  return { port, adminToken }
}

export async function callRouterMcpTool(
  conn: DaemonConnection,
  toolName: string,
  toolArgs: Record<string, unknown>,
  surface?: PoolKey,
  clientSessionId?: string,
  workspace?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const url = `http://127.0.0.1:${conn.port}/mcp`
  const initHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${conn.authToken}`,
    ...(surface ? { 'x-super-agent-surface': surface } : {}),
    ...(clientSessionId ? { 'x-super-agent-client-session': clientSessionId } : {}),
    ...(workspace ? { 'x-super-agent-workspace-encoded': encodeURIComponent(workspace) } : {}),
  }
  const initRes = await fetch(url, {
    method: 'POST',
    headers: initHeaders,
    ...(signal ? { signal } : {}),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  if (!initRes.ok) throw new Error(`MCP initialize 失败: HTTP ${initRes.status}`)
  const sessionId = initRes.headers.get('mcp-session-id')
  if (!sessionId) throw new Error('服务端未返回 Mcp-Session-Id')

  try {
    const callRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${conn.authToken}`,
        'Mcp-Session-Id': sessionId,
      },
      ...(signal ? { signal } : {}),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: toolName, arguments: toolArgs },
      }),
    })
    if (!callRes.ok) {
      const rawText = (await callRes.text().catch(() => '')).trim()
      let message = rawText
      if (rawText) {
        try {
          const parsedErr = JSON.parse(rawText) as { error?: { message?: string } | string }
          if (typeof parsedErr.error === 'string') message = parsedErr.error
          else if (typeof parsedErr.error?.message === 'string') message = parsedErr.error.message
        } catch {}
      }
      throw new Error(message ? `MCP 调用失败 (HTTP ${callRes.status}): ${message}` : `MCP 调用失败: HTTP ${callRes.status}`)
    }
    const payload = await callRes.json() as { error?: { message?: string }; result?: { structuredContent?: unknown } }
    if (payload.error) {
      throw new Error(payload.error.message ?? `MCP 调用失败: HTTP ${callRes.status}`)
    }
    return payload.result?.structuredContent ?? payload.result
  } finally {
    await fetch(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${conn.authToken}`, 'Mcp-Session-Id': sessionId },
      signal: AbortSignal.timeout(1000),
    }).catch(() => {})
  }
}

export async function callDaemonWatchdogOnce(conn: DaemonConnection): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${conn.port}/watchdog/once`, {
    signal: AbortSignal.timeout(15_000), redirect: 'error', method: 'POST',
    headers: { Authorization: `Bearer ${conn.authToken}` },
  })
  if (!res.ok) {
    const rawText = (await res.text().catch(() => '')).trim()
    let message = rawText
    if (rawText) {
      try {
        const parsedErr = JSON.parse(rawText) as { error?: string }
        if (typeof parsedErr.error === 'string') message = parsedErr.error
      } catch {}
    }
    throw new Error(message ? `Watchdog 调用失败 (HTTP ${res.status}): ${message}` : `Watchdog 调用失败: HTTP ${res.status}`)
  }
  return res.json()
}

export async function runWatchdogOnce(homeOverride?: string): Promise<unknown> {
  const conn = loadDaemonConnection(homeOverride)
  if (conn) {
    return callDaemonWatchdogOnce(conn)
  }
  return new IndependentWatchdog(resolvePaths({ homeDir: homeOverride })).inspectOnce()
}

export function decorateTickets(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || !Array.isArray((result as { tickets?: unknown }).tickets)) {
    return result
  }
  const tickets = (result as { tickets: Record<string, unknown>[] }).tickets.map(ticket => ({
    ...ticket,
    workspaceLabel: formatWorkspaceLabel(String(ticket.workspace ?? '')),
    tokenUsageText: formatTokenUsage((ticket.tokenUsage ?? null) as Parameters<typeof formatTokenUsage>[0]),
    takeoverCommand: buildTakeoverCommand(
      ticket.poolKey as PoolKey,
      typeof ticket.threadId === 'string' ? ticket.threadId : null,
    ),
  }))
  return { ...result, tickets }
}

export function normalizeWatchWorkspace(raw: string): string {
  const trimmed = raw.trim()
  if (isNoWorkspace(trimmed)) return NO_WORKSPACE_SCOPE
  const abs = resolve(trimmed)
  try { return realpathSync(abs) } catch {}
  const trailing: string[] = []
  let current = abs
  while (true) {
    const parent = dirname(current)
    if (parent === current) return abs
    trailing.unshift(basename(current))
    current = parent
    if (existsSync(current)) {
      try { return join(realpathSync(current), ...trailing) } catch { return abs }
    }
  }
}

export function resolveWorkerMcpUrl(rawUrl?: string, homeOverride?: string): string {
  let candidate = rawUrl?.trim() ?? ''
  if (!candidate) {
    const paths = resolvePaths({ homeDir: homeOverride })
    if (!existsSync(paths.daemonInfoPath)) {
      throw new Error('未传入 --url 且 Coordinator daemon.json 不存在')
    }
    const info = JSON.parse(readFileSync(paths.daemonInfoPath, 'utf8')) as { port?: unknown }
    const port = typeof info.port === 'number' ? info.port : Number(info.port)
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
      throw new Error('daemon.json 中的 port 无效')
    }
    candidate = `http://127.0.0.1:${port}/mcp/worker`
  }
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`Worker 回调 URL 格式无效: ${candidate}`)
  }
  const host = parsed.hostname.toLowerCase()
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !isLoopback) {
    throw new Error(`Worker 回调 URL 仅允许本机环回地址: ${candidate}`)
  }
  return parsed.toString()
}

export function parseEvidenceFlag(raw?: string): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

export async function callWorkerMcpTool(options: {
  readonly tokenFile?: string
  readonly url?: string
  readonly homeOverride?: string
  readonly toolName: 'sa_worker_progress' | 'sa_worker_attention' | 'sa_worker_report'
  readonly toolArgs: Record<string, unknown>
}): Promise<unknown> {
  const tokenFile = options.tokenFile?.trim() ?? ''
  if (!tokenFile) throw new Error(`${options.toolName} 需要提供 --token-file <path>`)
  if (!existsSync(tokenFile)) throw new Error(`Worker Token 文件不存在: ${tokenFile}`)
  const workerToken = readFileSync(tokenFile, 'utf8').trim()
  if (!workerToken) throw new Error(`Worker Token 文件为空: ${tokenFile}`)
  const workerUrl = resolveWorkerMcpUrl(options.url, options.homeOverride)

  const res = await fetch(workerUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${workerToken}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: options.toolName, arguments: options.toolArgs },
    }),
  })
  if (!res.ok) {
    const rawText = (await res.text().catch(() => '')).trim()
    let message = rawText
    if (rawText) {
      try {
        const parsedErr = JSON.parse(rawText) as { error?: { message?: string } | string }
        if (typeof parsedErr.error === 'string') message = parsedErr.error
        else if (typeof parsedErr.error?.message === 'string') message = parsedErr.error.message
      } catch {}
    }
    throw new Error(message ? `Worker 回调失败 (HTTP ${res.status}): ${message}` : `Worker 回调失败: HTTP ${res.status}`)
  }
  const payload = await res.json() as { error?: { message?: string }; result?: { structuredContent?: unknown } }
  if (payload.error) {
    throw new Error(payload.error.message ?? `Worker 回调失败: HTTP ${res.status}`)
  }
  return payload.result?.structuredContent ?? payload.result
}
