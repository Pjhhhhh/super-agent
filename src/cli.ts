/** @author Pjh */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DEFAULT_AUTO_ROUTE_POLICY,
  NO_WORKSPACE_SCOPE,
  isNoWorkspace,
  parseAutoRouteDecisionMode,
  parseAutoRouteMode,
  parseAutoRoutePolicy,
  parsePoolKey,
  resolveSurfaceAutoRoute,
  type AutoRouteDecisionMode, 
  type AutoRouteMode,
  type AutoRoutePolicy,
  type PoolKey,
} from './contracts.ts'
import { Domain } from './domain.ts'
import { createConsistencyBackup, inspectExistingSqliteStartupSha, listBackups } from './backup.ts'
import { installHostHooks } from './hooks-config.ts'
import { CoordinatorServer } from './http-mcp.ts'
import { installLaunchdAgents, uninstallLaunchdAgents } from './launchd.ts'
import { deployRelease, rollbackRelease } from './deploy.ts'
import { formatReportText, generateLedgerReport } from './report.ts'
import type { DoctorOutput, PolicyStatusOutput } from './cli-contracts.ts'
import { drainCanaryOutboxViaInbox, inspectDoctorDiagnostics, runCanarySuite } from './canary.ts'
import { probeAgyHostCompatibility } from './host-version.ts'
import { readReleaseMeta, resolveDefaultReleasesRoot } from './paths.ts'
import {
  isLoopbackLsAddress,
  loadAutoRoutePolicyFile,
  resolvePaths,
  resolveRepoGitSha,
  saveAgyAppEndpointInfo,
  saveAutoRoutePolicyFile,
  type DaemonBuildInfo,
} from './paths.ts'
import { buildTakeoverCommand, formatTokenUsage, formatWorkspaceLabel, launchRexObserver, runWatchObserver } from './rex-observer.ts'
import { defaultSettingsPath, loadHostRoutingSettings } from './settings.ts'
import { disabledFeatureForCliCommand, featureDisabledMessage, readFeaturesSafe, resolveRuntimeFeatureFlags } from './features.ts'
import { SourcePoller } from './source-poller.ts'
import {
  IndependentWatchdog,
  applyWatchdogPolicyAdjustment,
  listWatchdogPolicyHistory,
  rollbackWatchdogPolicy,
} from './independent-watchdog.ts'
import { runAwaitOutboxCommand } from './cli/await-outbox.ts'
import { runForegroundSurfaceWrapperCommand, runInboxCommand } from './cli/surface-wrappers.ts'
import { runAdminCancelReconcileIfRequested, runTicketCommand } from './cli/ticket-commands.ts'

interface DaemonConnection {
  readonly port: number
  readonly authToken: string
}

interface ParsedCliArgs {
  readonly flags: ReadonlyMap<string, string>
  readonly booleans: ReadonlySet<string>
  readonly positionals: readonly string[]
}

const BOOLEAN_FLAGS = new Set([
  '--no-load',
  '--skip-checks',
  '--skip-install',
  '--canary',
  '--no-canary',
  '--include-canary',
  '--sync-hooks',
  '--no-sync-hooks',
  '--rollback-release',
  '--no-workspace',
  '--all',
  '--include-archived',
  '--allow',
  '--deny',
  '--defer',
  '--accepted',
  '--rejected',
  '--dirty',
  '--once',
  '--once-approval',
  '--observe',
  '--policy-apply',
  '--policy-history',
  '--dry-run',
  '--uninstall',
  '--bot',
  '--context',
  '--cross-system',
  '--allow-all-workspaces',
  '--confirm-no-active-execution',
  '--ack-dirty-lease',
  '--isolate-worktree',
  '--allow-model-turn',
  '--list',
  '--help',
  '-h',
])

const VALUE_FLAGS = new Set([
  '--home',
  '--settings',
  '--port',
  '--plist-dir',
  '--ref',
  '--releases-dir',
  '--since',
  '--format',
  '--health-timeout-ms',
  '--timeout-ms',
  '--agy-hooks',
  '--codex-hooks',
  '--canary-surface',
  '--workspace',
  '--surface',
  '--offset',
  '--limit',
  '--message',
  '--title',
  '--mode',
  '--role',
  '--session',
  '--text',
  '--reply',
  '--token-file',
  '--url',
  '--checkpoint',
  '--summary',
  '--kind',
  '--prompt',
  '--options',
  '--evidence',
  '--requirements-version',
  '--ticket',
  '--target',
  '--timeout',
  '--source',
  '--revision',
  '--report',
  '--codex-socket',
  '--codex-home',
  '--input',
  '--thread',
  '--actor',
  '--parent',
  '--priority',
  '--budget',
  '--complexity',
  '--reason',
  '--hard-timeout',
  '--rollback',
  '--explain',
  '--to-home',
  '--scope',
  '--tickets',
  '--source-pool',
  '--target-pool',
  '--model',
  '--effort',
  '--new-model',
  '--new-effort',
  '--expires',
  '--sources',
  '--id',
  '--answer',
  '--progress',
  '--assignment',
  '--generation',
])

function parseCliArgs(args: readonly string[]): ParsedCliArgs {
  const flags = new Map<string, string>()
  const booleans = new Set<string>()
  const positionals: string[] = []
  let stopFlags = false

  for (let i = 0; i < args.length; i++) {
    const current = args[i]!
    if (stopFlags) {
      positionals.push(current)
      continue
    }
    if (current === '--') {
      stopFlags = true
      continue
    }
    if (!current.startsWith('-') || current === '-') {
      positionals.push(current)
      continue
    }
    const eqIdx = current.indexOf('=')
    if (eqIdx !== -1) {
      const name = current.slice(0, eqIdx)
      const value = current.slice(eqIdx + 1)
      if (BOOLEAN_FLAGS.has(name)) {
        throw new Error(`布尔选项 ${name} 不接受参数值`)
      }
      if (!VALUE_FLAGS.has(name)) {
        throw new Error(`未知选项: ${name}`)
      }
      if (!value) {
        throw new Error(`选项 ${name} 缺少参数值`)
      }
      flags.set(name, value)
      continue
    }
    if (BOOLEAN_FLAGS.has(current)) {
      booleans.add(current)
      continue
    }
    if (VALUE_FLAGS.has(current)) {
      const next = args[i + 1]
      if (next === undefined || (next.startsWith('--') && next.length > 2)) {
        throw new Error(`选项 ${current} 缺少参数值`)
      }
      flags.set(current, next)
      i++
      continue
    }
    throw new Error(`未知选项: ${current}`)
  }

  return { flags, booleans, positionals }
}

const MAX_VALID_PID = 2_147_483_647

type PidProbeState = 'alive' | 'not_found' | 'unknown'

function probePidState(pid: number): PidProbeState {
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

function parseStrictInt(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
  return Number.NaN
}

function isPidAlive(pid: number): boolean {
  return probePidState(pid) === 'alive'
}

function readAutoRoutePolicyReadOnly(paths: ReturnType<typeof resolvePaths>): AutoRoutePolicy {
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

function parseIntFlag(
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

function loadDaemonConnection(homeOverride?: string): DaemonConnection | null {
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

type CoordinatorState =
  | { readonly state: 'online'; readonly pid: number; readonly conn: DaemonConnection }
  | { readonly state: 'confirmed_offline' }
  | { readonly state: 'unknown'; readonly reason: string }

function inspectCoordinatorState(paths: ReturnType<typeof resolvePaths>): CoordinatorState {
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

function assertNotBackgroundWorkerEnvironment(commandName: string): void {
  const detected = BACKGROUND_WORKER_ENV_KEYS.filter(key => {
    const val = process.env[key]
    return typeof val === 'string' && val.trim().length > 0
  })
  if (detected.length > 0) {
    throw new Error(`禁止后台 Worker 执行 ${commandName} 命令（检测到标记: ${detected.join(', ')}）`)
  }
}

function assertNotWorkerEnvironmentForAdmin(): void {
  const detected = WORKER_ADMIN_BLOCK_ENV_KEYS.filter(key => {
    const val = process.env[key]
    return typeof val === 'string' && val.trim().length > 0
  })
  if (detected.length > 0) {
    throw new Error(`禁止在后台 Worker 执行环境中加载管理员凭证或发起人工核销（检测到标记: ${detected.join(', ')}）`)
  }
}

function loadAdminConnection(homeOverride?: string): { readonly port: number; readonly adminToken: string } {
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

async function callRouterMcpTool(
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

async function callDaemonWatchdogOnce(conn: DaemonConnection): Promise<unknown> {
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

async function runWatchdogOnce(homeOverride?: string): Promise<unknown> {
  const conn = loadDaemonConnection(homeOverride)
  if (conn) {
    return callDaemonWatchdogOnce(conn)
  }
  return new IndependentWatchdog(resolvePaths({ homeDir: homeOverride })).inspectOnce()
}


function decorateTickets(result: unknown): unknown {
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

function normalizeWatchWorkspace(raw: string): string {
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

function resolveWorkerMcpUrl(rawUrl?: string, homeOverride?: string): string {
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

function parseEvidenceFlag(raw?: string): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

async function callWorkerMcpTool(options: {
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

function usage(): string {
  return [
    '用法: super-agent <command> [options]',
    '',
    '命令:',
    '  inbox --surface S --session S --workspace D [--once] [--codex-socket P] [--allow-model-turn]  空闲时接收后台回执，完整写出后确认',
    '  agy [--workspace D | --no-workspace] [--session ID] [--home D]  交互式 AGY CLI 薄包装器，空闲时实时回投后台回执',
    '  codex [--workspace D | --no-workspace] [--session ID] [--home D] [--codex-home D]  交互式 Codex CLI 薄包装器，空闲时实时回投后台回执',
    '  takeover <ticketId|sessionId> [--dry-run] [--home D]  本机接管 AGY/Codex 隔离会话',
  '  takeover T-01 --surface S --session ID [--workspace D] [--revision N] [--scope ticket|project|pool] [--tickets T1,T2] [--source-pool P] [--cross-system] [--new-model M] [--new-effort E] [--allow-all-workspaces]  转交前台归属或跨池迁移',
    '  event --input <JSON文件或->  提交一条本机来源记录',
    '  daemon [--port P]               启动常驻 Coordinator 守护进程',
    '  deploy [--ref REF] [--releases-dir D] [--plist-dir D] [--home D] [--no-load] [--sync-hooks|--no-sync-hooks] [--skip-checks] [--skip-install] [--canary|--no-canary] [--rollback-release | rollback]  发布到独立目录并支持失败自动回滚',
    '  doctor [--home D]               只读诊断守护进程、发布目录、launchd 与宿主版本兼容性',
    '  report [--since 24h|7d|all] [--surface S] [--format json|text] [--include-canary] [--home D]  只读统计正式账本真实指标',
    '  canary [--surface S] [--home D] [--timeout-ms N]  在隔离沙箱跑 3 单金丝雀验收',
    '  install-launchd [--uninstall] [--no-load] [--plist-dir D] [--home D]  安装或卸载 launchd 用户级常驻服务 plist',
    '  install-hooks [--uninstall] [--dry-run] [--home D] [--agy-hooks P] [--codex-hooks P]  安装或卸载三端自动路由 Hook',
    '  backup [--reason R] [--list] [--home D]  主动创建或列出一致性备份（在线走 Coordinator，离线本地执行）',
    '  on [--surface S]                开启默认或指定端自动路由（不传 --surface 时同时将各端覆盖重置为继承；Coordinator 常驻不变）',
    '  off [--surface S]               切回默认或指定端原生直通（离线可用；不传 --surface 时同时重置各端覆盖；在途工单不受影响）',
    '  policy [status] | set <auto-route|passthrough|inherit> [--surface S]  查看或设置 Auto-Route Policy 与三端生效态',
    '  watchdog --observe [--once] [--ticket T-01] [--home D]  独立只读检查响应与账本进展',
    '  watchdog [--once] [--explain T-01] [--policy-history] [--policy-apply --reason R ...] [--rollback V] [--home D] [--settings P]  执行休眠鲁棒 Watchdog 巡检、解释与策略维护',
    '  watch [--once] [--workspace D | --no-workspace] [--surface S] [--home D]  订阅 events.sock 只读渲染看板',
    '  rex [--dry-run] [--home D]      拉起只读 Rex 分屏观察器（rex new / rex split --focus=false）',
    '  status [--workspace D | --no-workspace] [--surface S] [--all] [--include-archived]  查看工单与池态势',
    '  read <ref> [--offset N] [--limit N]           分页查看事件/工单/证据详情',
    '  submit [--workspace D | --no-workspace] --message M [--title T] [--mode write|live_read|exclusive_exec] [--role worker|reviewer] [--surface S] [--target-pool P] [--model M] [--effort E] [--session ID] [--isolate-worktree]',
    '  spawn-subtask <parentTicketId> --title T --text M [--mode ...] [--role ...] [--workspace D] [--priority N] [--budget N] [--complexity simple|standard|complex] [--isolate-worktree]  从父工单派生受限子工单',
    '  follow <ticketId> --text T [--mode write|live_read|exclusive_exec]',
    '  pause <ticketId>                暂停工单',
    '  cancel <ticketId> [--confirm-no-active-execution --assignment A [--generation N] [--ack-dirty-lease] [--surface S --session C] [--revision N] [--workspace D | --no-workspace] [--reason R]]  取消工单或管理员核销 needs_reconcile',
    '  resume <ticketId>               恢复暂停/失败工单',
    '  approve <attentionId> [--allow|--deny|--defer] [--once-approval] [--target T-01] [--reply R] [--workspace D]',
    '  event --source S --thread source:id --text T [--workspace W] [--bot] [--actor A]',
    '  poll-sources [--once]           轮询外部 GitHub / Gitea 评论事件源',
    '  subscribe <ticketId> --thread source:id [--context]',
    '  unsubscribe --thread source:id [--ticket T]',
    '  await-outbox [--session S] [--surface S] [--ticket T1,T2] [--timeout Sec]  阻塞等待指定会话/工单的终态或 Attention 唤醒',
    '  worker-progress --token-file F [--url U] --checkpoint T [--evidence JSON]',
    '  worker-attention --token-file F [--url U] [--kind question|approval] --prompt T [--options a,b] [--dirty]',
    '  worker-report --token-file F [--url U] [--accepted|--rejected] [--requirements-version N] --summary T [--evidence JSON]',
  ].join('\n')
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const [command, ...rest] = argv
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`)
    return
  }

  const parsed = parseCliArgs(rest)
  const homeOverride = parsed.flags.get('--home')
  const settingsOverride = parsed.flags.get('--settings')
  const disabledFeature = disabledFeatureForCliCommand(command, parsed, resolveRuntimeFeatureFlags({ homeDir: homeOverride, settingsPath: settingsOverride }))
  if (disabledFeature) throw new Error(featureDisabledMessage(disabledFeature))
  if (
    command === 'takeover'
    && parsed.positionals[0]?.trim()
    && !parsed.flags.has('--surface')
    && !parsed.flags.has('--session')
    && !parsed.flags.has('--scope')
    && !parsed.flags.has('--tickets')
  ) {
    const targetRef = parsed.positionals[0]!.trim()
    const dryRun = parsed.booleans.has('--dry-run')
    const paths = resolvePaths({ homeDir: homeOverride })
    let resolvedSessionId = targetRef
    let resolvedPool: string | null = null
    if (/^T-\d+$/i.test(targetRef) && existsSync(paths.dbPath)) {
      const domain = new Domain({ dbPath: paths.dbPath })
      try {
        const row = domain.store.getTicketIndex(targetRef.toUpperCase())
        if (!row) throw new Error(`找不到工单 ${targetRef}`)
        const handles = domain.store.listWorkerHandlesByTicket(row.id)
        const latest = handles[handles.length - 1]
        if (!latest?.hostSessionId) throw new Error(`工单 ${row.id} 尚无可接管的宿主会话`)
        resolvedSessionId = latest.hostSessionId
        resolvedPool = latest.adapter === 'codex-app-server' ? 'codex-cli' : 'agy-cli'
      } finally {
        domain.close()
      }
    }
    if (!resolvedSessionId || resolvedSessionId.includes('/') || resolvedSessionId.includes('\\') || resolvedSessionId.includes('..') || resolvedSessionId.includes('\0')) {
      throw new Error(`无效的会话 ID: ${resolvedSessionId}`)
    }
    if (resolvedPool === 'codex-cli') {
      const cmd = 'codex'
      const args = ['resume', resolvedSessionId]
      if (dryRun) {
        process.stdout.write(JSON.stringify({ ok: true, poolKey: 'codex-cli', sessionId: resolvedSessionId, command: `${cmd} ${args.join(' ')}`, linked: [] }) + '\n')
        return
      }
      const child = spawn(cmd, args, { stdio: 'inherit' })
      await new Promise<void>((res, rej) => {
        child.on('exit', code => code === 0 ? res() : rej(new Error(`codex 退出码 ${code ?? 'unknown'}`)))
        child.on('error', rej)
      })
      return
    }
    const hostCliRoot = join(homedir(), '.gemini', 'antigravity-cli')
    const isolatedCliRoot = join(paths.homeDir, 'agy-gemini', 'antigravity-cli')
    const linked: string[] = []
    const ensureSymlink = (src: string, dest: string) => {
      if (!existsSync(src)) return
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
      let alreadyLinked = false
      try {
        const st = lstatSync(dest)
        if (st.isSymbolicLink() && realpathSync(dest) === realpathSync(src)) {
          alreadyLinked = true
        } else if (st.isSymbolicLink()) {
          unlinkSync(dest)
        } else {
          return
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      if (!alreadyLinked && !dryRun) {
        symlinkSync(src, dest)
      }
      linked.push(dest)
    }
    ensureSymlink(join(isolatedCliRoot, 'brain', resolvedSessionId), join(hostCliRoot, 'brain', resolvedSessionId))
    for (const ext of ['', '.pb', '.json', '.jsonl', '.sqlite', '.db']) {
      ensureSymlink(
        join(isolatedCliRoot, 'conversations', `${resolvedSessionId}${ext}`),
        join(hostCliRoot, 'conversations', `${resolvedSessionId}${ext}`),
      )
    }
    const agyCmd = 'agy'
    const agyArgs = ['--conversation', resolvedSessionId]
    if (dryRun) {
      process.stdout.write(JSON.stringify({ ok: true, poolKey: 'agy-cli', sessionId: resolvedSessionId, command: `${agyCmd} ${agyArgs.join(' ')}`, linked }) + '\n')
      return
    }
    const child = spawn(agyCmd, agyArgs, { stdio: 'inherit' })
    await new Promise<void>((res, rej) => {
      child.on('exit', code => code === 0 ? res() : rej(new Error(`agy 退出码 ${code ?? 'unknown'}`)))
      child.on('error', rej)
    })
    return
  }
  const envLsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim()
  const envCsrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim()
  const skipEndpointSync = new Set(['watchdog', 'policy', 'on', 'off', 'backup', 'install-hooks']).has(command)
    || (command === 'cancel' && parsed.booleans.has('--confirm-no-active-execution'))
  if (!skipEndpointSync && envLsAddress && envCsrfToken && isLoopbackLsAddress(envLsAddress)) {
    try {
      const envProjectId = process.env.ANTIGRAVITY_PROJECT_ID?.trim()
      saveAgyAppEndpointInfo(resolvePaths({ homeDir: homeOverride }).agyAppEndpointPath, {
        address: envLsAddress,
        csrfToken: envCsrfToken,
        workspaceDir: process.cwd(),
        ...(envProjectId ? { projectId: envProjectId } : {}),
      })
    } catch {}
  }

  if (command === 'worker-progress' || command === 'worker-attention' || command === 'worker-report') {
    const tokenFile = parsed.flags.get('--token-file')
    const url = parsed.flags.get('--url')
    const evidence = parseEvidenceFlag(parsed.flags.get('--evidence'))

    if (command === 'worker-progress') {
      const checkpoint = parsed.flags.get('--checkpoint') ?? parsed.flags.get('--text') ?? ''
      if (!checkpoint.trim()) throw new Error('worker-progress 需要提供 --checkpoint <text>')
      const result = await callWorkerMcpTool({
        tokenFile,
        url,
        homeOverride,
        toolName: 'sa_worker_progress',
        toolArgs: {
          checkpoint: checkpoint.trim(),
          ...(evidence !== undefined ? { evidence } : {}),
        },
      })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }

    if (command === 'worker-attention') {
      const kindRaw = parsed.flags.get('--kind') ?? 'question'
      if (kindRaw !== 'question' && kindRaw !== 'approval') {
        throw new Error('worker-attention 的 --kind 仅支持 question | approval')
      }
      const prompt = parsed.flags.get('--prompt') ?? parsed.flags.get('--text') ?? ''
      if (!prompt.trim()) throw new Error('worker-attention 需要提供 --prompt <text>')
      const optionsRaw = parsed.flags.get('--options')
      const options = optionsRaw ? optionsRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined
      const result = await callWorkerMcpTool({
        tokenFile,
        url,
        homeOverride,
        toolName: 'sa_worker_attention',
        toolArgs: {
          kind: kindRaw,
          prompt: prompt.trim(),
          ...(options && options.length > 0 ? { options } : {}),
          ...(parsed.booleans.has('--dirty') ? { dirtyWorktree: true } : {}),
        },
      })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }

    const hasAccepted = parsed.booleans.has('--accepted')
    const hasRejected = parsed.booleans.has('--rejected')
    if (hasAccepted && hasRejected) {
      throw new Error('worker-report 的 --accepted 与 --rejected 不能同时指定')
    }
    const summary = parsed.flags.get('--summary') ?? parsed.flags.get('--text') ?? ''
    if (!summary.trim()) throw new Error('worker-report 需要提供 --summary <text>')
    const version = parsed.flags.get('--requirements-version')
    const result = await callWorkerMcpTool({
      tokenFile,
      url,
      homeOverride,
      toolName: 'sa_worker_report',
      toolArgs: {
        summary: summary.trim(),
        accepted: !hasRejected,
        ...(version !== undefined ? {requirementsVersion:parseIntFlag(version, '--requirements-version', {min:1})} : {}),
        ...(evidence !== undefined ? { evidence } : {}),
      },
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'daemon') {
    const portRaw = parsed.flags.get('--port')
    const port = portRaw !== undefined ? parseIntFlag(portRaw, '--port', { min: 1, max: 65535 }) : undefined
    const server = new CoordinatorServer({
      paths: resolvePaths({ homeDir: homeOverride }),
      settingsPath: settingsOverride ?? defaultSettingsPath(homeOverride),
      ...(port !== undefined ? { port } : {}),
    })
    const boundPort = await server.start()
    process.stdout.write(`${JSON.stringify({ status: 'listening', port: boundPort, mcpUrl: server.mcpUrl })}\n`)
    const shutdown = () => {
      void server.stop().then(() => process.exit(0))
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    await new Promise(() => {})
    return
  }

  if (command === 'watchdog') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const explainId = parsed.flags.get('--explain')
    if (explainId) {
      const result = await new IndependentWatchdog(paths).explainTicket(explainId)
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }
    if (parsed.booleans.has('--policy-history')) {
      process.stdout.write(`${JSON.stringify(listWatchdogPolicyHistory(paths), null, 2)}\n`)
      return
    }
    const rollbackVer = parsed.flags.get('--rollback')
    if (rollbackVer !== undefined) {
      const target = parseIntFlag(rollbackVer, '--rollback', { min: 1 })
      process.stdout.write(`${JSON.stringify(rollbackWatchdogPolicy(paths, target), null, 2)}\n`)
      return
    }
    if (parsed.booleans.has('--policy-apply')) {
      const reason = parsed.flags.get('--reason')?.trim() ?? ''
      if (!reason) throw new Error('watchdog --policy-apply 需要 --reason')
      const hardTimeoutRaw = parsed.flags.get('--hard-timeout')
      const hardTimeoutMs = hardTimeoutRaw !== undefined
        ? parseIntFlag(hardTimeoutRaw, '--hard-timeout', { min: 1000 })
        : undefined
      const entry = applyWatchdogPolicyAdjustment(paths, {
        opId: randomUUID(),
        author: 'user',
        reason,
        ...(hardTimeoutMs !== undefined ? { hardTimeoutMs } : {}),
      })
      process.stdout.write(`${JSON.stringify(entry, null, 2)}\n`)
      return
    }
    const observer = parsed.booleans.has('--observe') ? new IndependentWatchdog(paths) : null
    const inspect = () => observer ? observer.inspectOnce(parsed.flags.get('--ticket')) : runWatchdogOnce(homeOverride)
    const once = parsed.booleans.has('--once')
    if (once) {
      const report = await inspect()
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      return
    }
    let running = false
    const runTick = async () => {
      if (running) return
      running = true
      try {
        const report = await inspect()
        process.stdout.write(`${JSON.stringify(report)}\n`)
      } finally {
        running = false
      }
    }
    await runTick()
    const timer = setInterval(() => {
      void runTick().catch(error => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      })
    }, 60_000)
    const shutdown = () => {
      clearInterval(timer)
      process.exit(0)
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    await new Promise(() => {})
    return
  }

  if (command === 'rex') {
    const launch = await launchRexObserver({
      ...(homeOverride !== undefined ? { homeDir: homeOverride } : {}),
      dryRun: parsed.booleans.has('--dry-run'),
      ...(process.env.SUPER_AGENT_REX_BIN?.trim() ? { rexBin: process.env.SUPER_AGENT_REX_BIN.trim() } : {}),
    })
    process.stdout.write(`${JSON.stringify(launch)}\n`)
    return
  }

  if (command === 'watch') {
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const rawWorkspace = parsed.flags.get('--workspace')
    const surfaceRaw = parsed.flags.get('--surface')
    if (noWorkspace && rawWorkspace !== undefined) {
      throw new Error('--no-workspace 与 --workspace 不能同时指定')
    }
    const workspace = noWorkspace ? NO_WORKSPACE_SCOPE : rawWorkspace !== undefined ? normalizeWatchWorkspace(rawWorkspace) : undefined
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
    const controller = new AbortController()
    process.on('SIGINT', () => controller.abort())
    process.on('SIGTERM', () => controller.abort())
    await runWatchObserver({
      socketPath: resolvePaths({ homeDir: homeOverride }).eventsSockPath,
      once: parsed.booleans.has('--once'),
      filter: {
        ...(workspace !== undefined ? { workspace } : {}),
        ...(surface !== undefined ? { surface } : {}),
      },
      signal: controller.signal,
    })
    return
  }

  if (command === 'report') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const since = parsed.flags.get('--since') ?? '24h'
    const surfaceRaw = parsed.flags.get('--surface')
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : null
    const format = (parsed.flags.get('--format') ?? 'json').toLowerCase()
    const report = generateLedgerReport({
      dbPath: paths.dbPath,
      since,
      surface,
      includeCanary: parsed.booleans.has('--include-canary'),
    })
    if (format === 'text') {
      process.stdout.write(`${formatReportText(report)}\n`)
    } else {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    }
    return
  }

  if (command === 'doctor') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const hostCompatibility = probeAgyHostCompatibility()
    const plistDir = parsed.flags.get('--plist-dir') ?? join(homedir(), 'Library', 'LaunchAgents')
    const daemonPlist = join(plistDir, 'io.super-agent.coordinator.plist')
    let launchdPointsToRelease = false
    let launchdWorkingDir: string | null = null
    if (existsSync(daemonPlist)) {
      const xml = readFileSync(daemonPlist, 'utf8')
      const m = /<key>WorkingDirectory<\/key>\s*<string>([^<]+)<\/string>/.exec(xml)
      launchdWorkingDir = m ? m[1]!.trim() : null
      launchdPointsToRelease = Boolean(launchdWorkingDir && launchdWorkingDir.includes('/releases/'))
    }
    const localMeta = readReleaseMeta()
    const localGitSha = resolveRepoGitSha()
    const settingsFile = settingsOverride ?? defaultSettingsPath(homeOverride)
    const diag = inspectDoctorDiagnostics({
      agyHooksPath: parsed.flags.get('--agy-hooks') ?? join(homedir(), '.gemini', 'config', 'hooks.json'),
      codexHooksPath: parsed.flags.get('--codex-hooks') ?? join(process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'hooks.json'),
      settingsFile,
      launchdPointsToRelease,
    })
    const conn = (() => { try { return loadDaemonConnection(homeOverride) } catch { return null } })()
    let daemon: DoctorOutput['daemon'] = { online: false }
    if (conn) {
      try {
        const hz = await fetch(`http://127.0.0.1:${conn.port}/healthz`, { signal: AbortSignal.timeout(2_000) })
        if (hz.ok) {
          const body = await hz.json() as { pid?: number; port?: number; buildInfo?: DaemonBuildInfo }
          const runningSha = body.buildInfo?.gitSha ?? null
          daemon = {
            online: true,
            pid: body.pid ?? null,
            port: body.port ?? conn.port,
            buildInfo: body.buildInfo ?? null,
            localGitSha,
            versionSkew: Boolean(runningSha && localGitSha && runningSha !== localGitSha),
          }
        }
      } catch (err) {
        daemon = { online: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    const doctorPayload = {
      checkedAt: new Date().toISOString(),
      homeDir: paths.homeDir,
      daemon,
      release: {
        releasesRoot: resolveDefaultReleasesRoot(parsed.flags.get('--releases-dir')),
        localReleaseMeta: localMeta,
        launchdPlistPath: daemonPlist,
        launchdWorkingDir,
        launchdPointsToRelease,
      },
      hooks: diag.hooks,
      settingsHealth: diag.settingsHealth,
      hostCompatibility,
      features: readFeaturesSafe(settingsFile),
    } satisfies DoctorOutput
    process.stdout.write(`${JSON.stringify(doctorPayload, null, 2)}\n`)
    return
  }

  if (command === 'canary') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const conn = loadDaemonConnection(homeOverride)
    if (!conn) throw new Error('Coordinator 守护进程未在线，无法执行 canary')
    const raw = parsed.flags.get('--surface')?.trim()
    const targets: PoolKey[] = raw === 'all' ? ['agy-cli', 'codex-cli'] : [raw ? parsePoolKey(raw, 'surface') : 'agy-cli']
    const tRaw = parsed.flags.get('--timeout-ms')
    const timeoutMs = tRaw ? parseIntFlag(tRaw, '--timeout-ms', { min: 1_000, max: 600_000 }) : 90_000
    const results = []
    for (const s of targets) results.push(await runCanarySuite({ homeDir: paths.homeDir, surface: s, timeoutMs, verifyRealExecution: true, drainOutbox: args => drainCanaryOutboxViaInbox(conn, args), caller: { callTool: (n, a, sv, sid, ws) => callRouterMcpTool(conn, n, a, sv, sid, ws) as Promise<Record<string, unknown>> } }))
    const out = targets.length === 1 ? results[0]! : { ok: results.every(r => r.ok), results }
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
    if (!out.ok) process.exitCode = 1
    return
  }

  if (command === 'deploy') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const sourceRepoDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const releasesRoot = parsed.flags.get('--releases-dir')
    const plistDir = parsed.flags.get('--plist-dir')
    const loadLaunchd = !parsed.booleans.has('--no-load')
    const explicitSyncHooks = parsed.booleans.has('--sync-hooks')
    const noSyncHooks = parsed.booleans.has('--no-sync-hooks')
    const syncHooks = noSyncHooks ? false : (explicitSyncHooks || (loadLaunchd && !releasesRoot && !plistDir))
    const agyHooksPath = parsed.flags.get('--agy-hooks')
    const codexHooksPath = parsed.flags.get('--codex-hooks')
    const healthTimeoutRaw = parsed.flags.get('--health-timeout-ms')
    const healthTimeoutMs = healthTimeoutRaw ? parseIntFlag(healthTimeoutRaw, '--health-timeout-ms', { min: 200, max: 120_000 }) : 10_000
    if (parsed.booleans.has('--rollback-release') || parsed.positionals[0] === 'rollback') {
      const rolled = await rollbackRelease({
        releasesRoot,
        paths,
        plistDir,
        loadLaunchd,
        syncHooks,
        agyHooksPath,
        codexHooksPath,
        sourceRepoDir,
        healthTimeoutMs,
      })
      process.stdout.write(`${JSON.stringify(rolled, null, 2)}\n`)
      if (!rolled.ok) process.exitCode = 1
      return
    }
    const wantCanary = parsed.booleans.has('--canary') && !parsed.booleans.has('--no-canary')
    const result = await deployRelease({
      sourceRepoDir,
      ref: parsed.flags.get('--ref'),
      releasesRoot,
      paths,
      plistDir,
      loadLaunchd,
      syncHooks,
      agyHooksPath,
      codexHooksPath,
      skipChecks: parsed.booleans.has('--skip-checks'),
      skipInstall: parsed.booleans.has('--skip-install'),
      healthTimeoutMs,
      ...(wantCanary
        ? {
            canaryFn: async () => {
              const conn = loadDaemonConnection(homeOverride)
              if (!conn) return { ok: false, error: '金丝雀阶段守护进程不可达' }
              const canaryTimeoutRaw = parsed.flags.get('--timeout-ms')
              const canaryTimeoutMs = canaryTimeoutRaw ? parseIntFlag(canaryTimeoutRaw, '--timeout-ms', { min: 1_000, max: 600_000 }) : 180_000
              const cRaw = parsed.flags.get('--canary-surface')?.trim()
              const avail: PoolKey[] = (['agy', 'codex'] as const).flatMap((b, i) => spawnSync('which', [b], { stdio: 'ignore' }).status === 0 ? [i === 0 ? 'agy-cli' : 'codex-cli'] : [])
              const canaryTargets: PoolKey[] = cRaw === 'all' ? ['agy-cli', 'codex-cli'] : cRaw ? [parsePoolKey(cRaw, 'canary-surface')] : (avail.length ? avail : ['agy-cli'])
              const failures: string[] = []
              for (const s of canaryTargets) {
                const c = await runCanarySuite({ homeDir: paths.homeDir, surface: s, timeoutMs: canaryTimeoutMs, verifyRealExecution: true, drainOutbox: args => drainCanaryOutboxViaInbox(conn, args), caller: { callTool: (n, a, sv, sid, ws) => callRouterMcpTool(conn, n, a, sv, sid, ws) as Promise<Record<string, unknown>> } })
                if (!c.ok) failures.push(`[${s}] ${c.checks.filter(x => !x.ok).map(x => x.error ?? x.id).join('；')}`)
              }
              return { ok: failures.length === 0, ...(failures.length ? { error: failures.join(' | ') } : {}) }
            },
          }
        : {}),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.ok) process.exitCode = 1
    return
  }

  if (command === 'install-launchd') {
    const plistDir = parsed.flags.get('--plist-dir')
    const load = !parsed.booleans.has('--no-load')
    if (parsed.booleans.has('--uninstall')) {
      const res = uninstallLaunchdAgents({ plistDir, unload: load })
      process.stdout.write(`${JSON.stringify(res)}\n`)
      return
    }
    const paths = resolvePaths({ homeDir: homeOverride })
    const cliEntry = fileURLToPath(import.meta.url)
    const res = installLaunchdAgents({ paths, cliEntry, plistDir, load })
    process.stdout.write(`${JSON.stringify(res)}\n`)
    return
  }

  if (command === 'install-hooks') {
    assertNotBackgroundWorkerEnvironment('install-hooks')
    if (parsed.flags.has('--home') && !homeOverride?.trim()) {
      throw new Error('--home 不能为空')
    }
    const res = installHostHooks({
      ...(homeOverride ? { homeDir: homeOverride } : {}),
      agyHooksPath: parsed.flags.get('--agy-hooks'),
      codexHooksPath: parsed.flags.get('--codex-hooks'),
      uninstall: parsed.booleans.has('--uninstall'),
      dryRun: parsed.booleans.has('--dry-run'),
    })
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    return
  }

  if (command === 'backup') {
    if (parsed.flags.has('--home') && !homeOverride?.trim()) {
      throw new Error('--home 不能为空')
    }
    assertNotBackgroundWorkerEnvironment('backup')
    if (parsed.positionals.length > 0) {
      throw new Error(`backup 不接受位置参数: ${parsed.positionals.join(' ')}`)
    }
    for (const flag of parsed.flags.keys()) {
      if (flag !== '--reason' && flag !== '--home') {
        throw new Error(`backup 不支持选项: ${flag}`)
      }
    }
    for (const flag of parsed.booleans) {
      if (flag !== '--list') {
        throw new Error(`backup 不支持布尔选项: ${flag}`)
      }
    }
    const isList = parsed.booleans.has('--list')
    const rawReason = parsed.flags.get('--reason')
    if (isList && rawReason !== undefined) {
      throw new Error('backup --list 与 --reason 不能同时指定')
    }
    if (rawReason !== undefined && !rawReason.trim()) {
      throw new Error('--reason 不能为空')
    }
    const reason = rawReason?.trim() || 'manual'
    const paths = resolvePaths({ homeDir: homeOverride })
    const daemonState = inspectCoordinatorState(paths)

    if (daemonState.state === 'unknown') {
      throw new Error(`${daemonState.reason}，禁止本地回退备份`)
    }
    if (daemonState.state === 'online') {
      const envTimeout = Number(process.env.SA_BACKUP_HTTP_TIMEOUT_MS)
      const timeoutMs = Number.isFinite(envTimeout) && envTimeout >= 50 && envTimeout <= 60_000
        ? Math.trunc(envTimeout)
        : 15_000
      const res = await fetch(`http://127.0.0.1:${daemonState.conn.port}/backup`, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemonState.conn.authToken}`,
        },
        body: JSON.stringify(isList ? { list: true } : { reason }),
      })
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).trim()
        let detail = text
        if (text) {
          try {
            const errBody = JSON.parse(text) as { error?: unknown }
            if (typeof errBody.error === 'string' && errBody.error.trim()) detail = errBody.error.trim()
          } catch {}
        }
        throw new Error(detail ? `在线备份请求失败 (HTTP ${res.status}): ${detail}` : `在线备份请求失败 (HTTP ${res.status})`)
      }
      const payload = await res.json()
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      return
    }

    if (isList) {
      process.stdout.write(`${JSON.stringify({ ok: true, backups: listBackups(paths.backupsDir) }, null, 2)}\n`)
      return
    }
    const dbNonEmpty = inspectExistingSqliteStartupSha(paths.dbPath).nonEmpty
    const configFiles = existsSync(paths.autoRoutePolicyPath)
      ? [{ name: 'auto-route-policy.json', sourcePath: paths.autoRoutePolicyPath }]
      : []
    const backup = createConsistencyBackup({
      backupsDir: paths.backupsDir,
      reason,
      gitSha: resolveRepoGitSha() ?? 'unknown',
      ...(dbNonEmpty ? { dbPath: paths.dbPath } : {}),
      configFiles,
    })
    process.stdout.write(`${JSON.stringify(backup, null, 2)}\n`)
    return
  }

  if (command === 'on' || command === 'off' || command === 'policy') {
    const paths = resolvePaths({ homeDir: homeOverride })
    const daemonState = inspectCoordinatorState(paths)
    const conn = daemonState.state === 'online' ? daemonState.conn : null
    const applyPatchWithStateGuard = async (patch: {
      defaultMode?: AutoRouteDecisionMode
      surface?: PoolKey
      mode?: AutoRouteMode
      resetSurfaces?: boolean
    }): Promise<AutoRoutePolicy> => {
      if (daemonState.state === 'unknown') {
        throw new Error(`${daemonState.reason}，禁止离线改写路由策略`)
      }
      if (daemonState.state === 'online') {
        const res = await callRouterMcpTool(daemonState.conn, 'sa_policy', { action: 'set', ...patch }) as { policy: AutoRoutePolicy }
        return res.policy
      }
      const dbNonEmpty = inspectExistingSqliteStartupSha(paths.dbPath).nonEmpty
      const hasPolicyFile = existsSync(paths.autoRoutePolicyPath)
      if (dbNonEmpty || hasPolicyFile) {
        createConsistencyBackup({
          backupsDir: paths.backupsDir,
          reason: 'policy-change',
          gitSha: resolveRepoGitSha() ?? 'unknown',
          ...(dbNonEmpty ? { dbPath: paths.dbPath } : {}),
          configFiles: hasPolicyFile
            ? [{ name: 'auto-route-policy.json', sourcePath: paths.autoRoutePolicyPath }]
            : [],
        })
      }
      const settings = loadHostRoutingSettings(settingsOverride ?? defaultSettingsPath(homeOverride))
      const domain = new Domain({ dbPath: paths.dbPath, settings })
      try {
        const next = domain.setAutoRoutePolicy(patch)
        saveAutoRoutePolicyFile(paths.autoRoutePolicyPath, next)
        return next
      } finally {
        domain.close()
      }
    }
    const formatPolicySummary = (policy: AutoRoutePolicy): PolicyStatusOutput => ({
      policy,
      effective: {
        'agy-app': resolveSurfaceAutoRoute(policy, 'agy-app'),
        'agy-cli': resolveSurfaceAutoRoute(policy, 'agy-cli'),
        'codex-cli': resolveSurfaceAutoRoute(policy, 'codex-cli'),
      },
    })

    if (command === 'policy') {
      const sub = parsed.positionals[0]
      if (!sub || sub === 'status') {
        if (conn) {
          const res = await callRouterMcpTool(conn, 'sa_policy', { action: 'get' }) as { policy: AutoRoutePolicy }
          process.stdout.write(`${JSON.stringify(formatPolicySummary(res.policy), null, 2)}\n`)
          return
        }
        const disk = readAutoRoutePolicyReadOnly(paths)
        if (daemonState.state === 'unknown') {
          process.stdout.write(`${JSON.stringify({
            ...formatPolicySummary(disk),
            offline: false,
            unknown: true,
            daemonState: 'unknown',
            daemonReason: daemonState.reason,
          }, null, 2)}\n`)
          return
        }
        process.stdout.write(`${JSON.stringify({
          ...formatPolicySummary(disk),
          offline: true,
          daemonState: 'confirmed_offline',
        }, null, 2)}\n`)
        return
      }
      if (sub === 'set') {
        assertNotBackgroundWorkerEnvironment('policy set')
        const modeRaw = parsed.positionals[1] ?? parsed.flags.get('--mode')
        const surfaceRaw = parsed.flags.get('--surface')
        const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
        const patch = surface
          ? { surface, mode: parseAutoRouteMode(modeRaw) }
          : { defaultMode: parseAutoRouteDecisionMode(modeRaw), resetSurfaces: true }
        const policy = await applyPatchWithStateGuard(patch)
        process.stdout.write(`${JSON.stringify(formatPolicySummary(policy), null, 2)}\n`)
        return
      }
      throw new Error(`policy 未知子参数: ${sub}`)
    }

    assertNotBackgroundWorkerEnvironment(command)
    const decision: AutoRouteDecisionMode = command === 'on' ? 'auto-route' : 'passthrough'
    const surfaceRaw = parsed.flags.get('--surface')
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
    const patch = surface
      ? { surface, mode: decision }
      : { defaultMode: decision, resetSurfaces: true }
    const policy = await applyPatchWithStateGuard(patch)
    const notice = command === 'on'
      ? '已启用自动路由（新发话进入只读 Router；Coordinator 常驻不变）'
      : '已切回原生直通（新发话由宿主直接执行；在途 Ticket 与显式 sa_submit 不受影响）'
    process.stdout.write(`${JSON.stringify({ notice, ...formatPolicySummary(policy), offline: daemonState.state === 'confirmed_offline' }, null, 2)}\n`)
    return
  }

  if (command === 'status') {
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const rawWorkspace = parsed.flags.get('--workspace')
    const surfaceRaw = parsed.flags.get('--surface')
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
    const all = parsed.booleans.has('--all')
    const includeArchived = parsed.booleans.has('--include-archived')
    if (noWorkspace && rawWorkspace !== undefined) {
      throw new Error('--no-workspace 与 --workspace 不能同时指定')
    }
    if (noWorkspace && all) {
      throw new Error('--no-workspace 与 --all 不能同时指定')
    }
    if (rawWorkspace !== undefined && !rawWorkspace.trim()) {
      throw new Error('工作目录 不能为空')
    }
    const workspace = noWorkspace ? NO_WORKSPACE_SCOPE : rawWorkspace
    const filterArgs = {
      ...(workspace !== undefined ? { workspace } : {}),
      ...(surface !== undefined ? { surface } : {}),
      ...(all ? { all: true } : {}),
      ...(includeArchived ? { includeArchived: true } : {}),
    }
    const conn = loadDaemonConnection(homeOverride)
    if (conn) {
      const paths = resolvePaths({ homeDir: homeOverride })
      let buildInfo: DaemonBuildInfo | null = null
      try {
        const daemonJson = JSON.parse(readFileSync(paths.daemonInfoPath, 'utf8')) as { buildInfo?: DaemonBuildInfo }
        if (daemonJson.buildInfo) buildInfo = daemonJson.buildInfo
      } catch {}
      if (!buildInfo) {
        try {
          const hz = await fetch(`http://127.0.0.1:${conn.port}/healthz`, { signal: AbortSignal.timeout(1500) })
          if (hz.ok) {
            const body = await hz.json() as { buildInfo?: DaemonBuildInfo }
            if (body.buildInfo) buildInfo = body.buildInfo
          }
        } catch {}
      }
      const localGitSha = resolveRepoGitSha()
      const versionSkew = Boolean(buildInfo?.gitSha && localGitSha && buildInfo.gitSha !== localGitSha)
      const result = await callRouterMcpTool(conn, 'sa_status', filterArgs, surface) as Record<string, unknown>
      process.stdout.write(`${JSON.stringify(decorateTickets({
        ...result,
        ...(buildInfo ? { buildInfo, localGitSha, versionSkew } : {}),
      }), null, 2)}\n`)
      return
    }
    const paths = resolvePaths({ homeDir: homeOverride })
    const settings = loadHostRoutingSettings(settingsOverride ?? defaultSettingsPath(homeOverride))
    const domain = new Domain({ dbPath: paths.dbPath, settings })
    try {
      const tickets = domain.list(all ? { all: true, includeArchived } : filterArgs)
      const archivedCount = domain.countArchived(all ? { all: true } : {
        ...(workspace !== undefined ? { workspace } : {}),
        ...(surface !== undefined ? { surface } : {}),
      })
      process.stdout.write(`${JSON.stringify(decorateTickets({
        tickets,
        archivedCount,
        archiveRetentionDays: domain.getArchiveRetentionDays(),
        offline: true,
      }), null, 2)}\n`)
    } finally {
      domain.close()
    }
    return
  }

  if (command === 'poll-sources') {
    const conn = !settingsOverride ? loadDaemonConnection(homeOverride) : null
    if (conn) {
      const res = await fetch(`http://127.0.0.1:${conn.port}/sources/poll`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${conn.authToken}`,
        },
        body: '{}',
      })
      const body = await res.json() as Record<string, unknown>
      if (!res.ok) {
        throw new Error(typeof body.error === 'string' ? body.error : `poll-sources 失败 (${res.status})`)
      }
      process.stdout.write(`${JSON.stringify(body, null, 2)}\n`)
      return
    }
    const paths = resolvePaths({ homeDir: homeOverride })
    const settings = loadHostRoutingSettings(settingsOverride ?? defaultSettingsPath(homeOverride))
    const domain = new Domain({ dbPath: paths.dbPath, settings })
    try {
      const poller = new SourcePoller({ domain, settings })
      const report = await poller.pollOnce()
      process.stdout.write(`${JSON.stringify({ ...report, offline: true }, null, 2)}\n`)
    } finally {
      domain.close()
    }
    return
  }

  if (command === 'read') {
    const ref = parsed.positionals[0]
    if (!ref) throw new Error('read 命令需要提供 <ref>')
    const offsetRaw = parsed.flags.get('--offset')
    const limitRaw = parsed.flags.get('--limit')
    const offset = offsetRaw !== undefined ? parseIntFlag(offsetRaw, '--offset', { min: 0 }) : 0
    const limit = limitRaw !== undefined ? parseIntFlag(limitRaw, '--limit', { min: 1, max: 100 }) : 20
    const conn = loadDaemonConnection(homeOverride)
    if (conn) {
      const result = await callRouterMcpTool(conn, 'sa_read', { ref, offset, limit })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }
    const domain = new Domain({ dbPath: resolvePaths({ homeDir: homeOverride }).dbPath })
    try {
      process.stdout.write(`${JSON.stringify(domain.read(ref, { offset, limit }) ?? null, null, 2)}\n`)
    } finally {
      domain.close()
    }
    return
  }

  if (command === 'inbox') {
    await runInboxCommand({ parsed, homeOverride, loadDaemonConnection })
    return
  }

  if (command === 'agy' || command === 'codex') {
    await runForegroundSurfaceWrapperCommand(command, { parsed, homeOverride, loadDaemonConnection })
    return
  }

  if (command === 'pause' || command === 'cancel' || command === 'resume') {
    if (await runAdminCancelReconcileIfRequested({
      command,
      parsed,
      homeOverride,
      parseIntFlag,
      normalizeWatchWorkspace,
      loadAdminConnection,
    })) {
      return
    }
  }

  const conn = loadDaemonConnection(homeOverride)
  if (!conn) throw new Error('Coordinator 守护进程未运行，请先执行 super-agent daemon')

  if (await runTicketCommand({
    command,
    parsed,
    conn,
    homeOverride,
    settingsOverride,
    parseIntFlag,
    normalizeWatchWorkspace,
    callRouterMcpTool,
  })) {
    return
  }

  if (command === 'await-outbox') {
    await runAwaitOutboxCommand({ parsed, conn, parseIntFlag, callRouterMcpTool })
    return
  }

  throw new Error(`未知子命令: ${command}\n\n${usage()}`)
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false
  let entryPath = process.argv[1]
  try {
    entryPath = realpathSync(entryPath)
  } catch {}
  return entryPath.endsWith('cli.ts')
})()
if (isEntrypoint) {
  runCli().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
