/** @author Pjh */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { clearLine, createInterface, cursorTo } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DEFAULT_AUTO_ROUTE_POLICY,
  NO_WORKSPACE_SCOPE,
  POOL_KEYS,
  executionPoolSupportsNoWorkspace,
  isNoWorkspace,
  parseAccessMode,
  parseAgentRole,
  parseAutoRouteDecisionMode,
  parseAutoRouteMode,
  parseAutoRoutePolicy,
  parseExecutionPoolKey,
  parsePoolKey,
  parseOptionalReasoningEffort,
  poolSupportsNoWorkspace,
  resolveDefaultExecutionPool,
  resolveSurfaceAutoRoute,
  type AutoRouteDecisionMode, type DeliveryStage,
  type AutoRouteMode,
  type AutoRoutePolicy,
  type PoolKey,
  type ReasoningEffort,
  type TaskInput,
} from './contracts.ts'
import { Domain } from './domain.ts'
import { isAttentionDeferredForChannel } from './event-attention-gate.ts'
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
import { socketDisplay } from './codex-inbox.ts'
import { formatInboxReceiptLines, listenInbox } from './inbox.ts'
import {
  IndependentWatchdog,
  applyWatchdogPolicyAdjustment,
  listWatchdogPolicyHistory,
  rollbackWatchdogPolicy,
} from './independent-watchdog.ts'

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
    const surface = parsePoolKey(parsed.flags.get('--surface'), 'surface')
    const clientSessionId = parsed.flags.get('--session')?.trim()
    if (!clientSessionId) throw new Error('inbox 需要 --session')
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const rawWorkspace = parsed.flags.get('--workspace')
    if (noWorkspace && rawWorkspace !== undefined) {
      throw new Error('--no-workspace 与 --workspace 不能同时指定')
    }
    const workspace = noWorkspace || (rawWorkspace !== undefined && isNoWorkspace(rawWorkspace))
      ? NO_WORKSPACE_SCOPE
      : realpathSync(rawWorkspace ?? process.cwd())
    if (isNoWorkspace(workspace) && !poolSupportsNoWorkspace(surface)) {
      throw new Error(`入口 ${surface} 不支持无目录会话`)
    }
    const abort = new AbortController()
    const socket = parsed.flags.get('--codex-socket')
    if (socket && isNoWorkspace(workspace)) throw new Error('--codex-socket 不支持无目录会话')
    if (socket && surface !== 'codex-cli') throw new Error('--codex-socket 仅适用于受控 Codex 前台')
    if (socket) {
      const workerSock = resolvePaths({ homeDir: homeOverride }).codexSockPath
      const canonicalWorkerSock = existsSync(workerSock)
        ? realpathSync(workerSock)
        : existsSync(dirname(workerSock))
          ? resolve(realpathSync(dirname(workerSock)), basename(workerSock))
          : workerSock
      if (realpathSync(socket) === canonicalWorkerSock) {
        throw new Error('不能把 Worker 执行端当作前台')
      }
    }
    const stop = () => abort.abort()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    const allowModelTurn = parsed.booleans.has('--allow-model-turn')
    try {
      await listenInbox({
        surface, clientSessionId, workspace, once: parsed.booleans.has('--once'), signal: abort.signal,
        connect: () => loadDaemonConnection(homeOverride),
        display: socket
          ? socketDisplay(socket, clientSessionId, workspace, abort.signal, { allowModelTurn })
          : items => new Promise((resolve, reject) => {
              const rendered = formatInboxReceiptLines(items)
              process.stdout.write(`${rendered}\n`, error => error ? reject(error) : resolve())
            }),
      })
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
    return
  }

  if (command === 'agy' || command === 'codex') {
    const surface: PoolKey = command === 'agy' ? 'agy-cli' : 'codex-cli'
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const rawWorkspace = parsed.flags.get('--workspace')
    if (noWorkspace && rawWorkspace !== undefined) {
      throw new Error('--no-workspace 与 --workspace 不能同时指定')
    }
    const workspace = noWorkspace || (rawWorkspace !== undefined && isNoWorkspace(rawWorkspace))
      ? NO_WORKSPACE_SCOPE
      : realpathSync(rawWorkspace ?? process.cwd())
    if (isNoWorkspace(workspace) && !poolSupportsNoWorkspace(surface)) {
      throw new Error(`入口 ${surface} 不支持无目录会话`)
    }
    const paths = resolvePaths({ homeDir: homeOverride })
    const cliSessionsPath = join(paths.homeDir, 'cli-sessions.json')
    const cliSessionKey = `${surface}\0${workspace}`
    const loadSavedSession = (): { clientSessionId: string; hostCreated: boolean } | undefined => {
      try {
        const parsedSessions = JSON.parse(readFileSync(cliSessionsPath, 'utf8')) as Record<string, unknown>
        const value = parsedSessions[cliSessionKey]
        if (typeof value === 'string' && value.trim()) {
          return { clientSessionId: value.trim(), hostCreated: true }
        }
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const rec = value as Record<string, unknown>
          const cid = typeof rec.clientSessionId === 'string' ? rec.clientSessionId.trim() : ''
          if (cid) return { clientSessionId: cid, hostCreated: rec.hostCreated === true }
        }
        return undefined
      } catch {
        return undefined
      }
    }
    const saveSessionState = (nextId: string, hostCreated: boolean): void => {
      try {
        let current: Record<string, unknown> = {}
        try {
          const parsedSessions = JSON.parse(readFileSync(cliSessionsPath, 'utf8')) as Record<string, unknown>
          for (const [k, v] of Object.entries(parsedSessions)) {
            if (typeof v === 'string' && v.trim()) current[k] = { clientSessionId: v.trim(), hostCreated: true }
            else if (v && typeof v === 'object' && !Array.isArray(v)) current[k] = v
          }
        } catch {}
        current[cliSessionKey] = { clientSessionId: nextId, hostCreated }
        mkdirSync(dirname(cliSessionsPath), { recursive: true, mode: 0o700 })
        const tmpPath = `${cliSessionsPath}.${process.pid}.${randomUUID()}.tmp`
        writeFileSync(tmpPath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 })
        chmodSync(tmpPath, 0o600)
        renameSync(tmpPath, cliSessionsPath)
      } catch {}
    }
    const explicitSession = parsed.flags.get('--session')?.trim()
    const restoredSession = explicitSession ? undefined : loadSavedSession()
    let sessionId = explicitSession || restoredSession?.clientSessionId || randomUUID()
    let lockedHostSession = Boolean(explicitSession || restoredSession?.hostCreated)
    const cwd = isNoWorkspace(workspace) ? process.cwd() : workspace
    const childEnv: NodeJS.ProcessEnv = { ...process.env }
    const codexHomeOverride = parsed.flags.get('--codex-home')?.trim()
    if (homeOverride) childEnv.SUPER_AGENT_HOME = resolve(homeOverride)
    childEnv.SA_WRAPPER_CLIENT_SESSION_ID = sessionId
    childEnv.SA_SURFACE = surface
    if (codexHomeOverride) {
      childEnv.CODEX_HOME = resolve(codexHomeOverride)
    } else if (command === 'codex' && homeOverride && !childEnv.CODEX_HOME?.trim()) {
      process.stderr.write(`[super-agent] 提示：已指定隔离 --home ${resolve(homeOverride)}，建议同时传 --codex-home 或设置 CODEX_HOME 以确保命中隔离 hooks.json。\n`)
    }
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: `${command}> `,
    })
    let closing = false
    let inboxAbort = new AbortController()
    let inboxLoop: Promise<void> = Promise.resolve()
    const writeLinePreserveInput = (text: string): Promise<void> => new Promise((resolveWrite, rejectWrite) => {
      if (process.stdout.isTTY) {
        clearLine(process.stdout, 0)
        cursorTo(process.stdout, 0)
      }
      process.stdout.write(`${text}\n`, error => {
        if (error) {
          rejectWrite(error)
          return
        }
        if (!closing) { try { rl.prompt(true) } catch {} }
        resolveWrite()
      })
    })
    const startInboxForSession = (targetSessionId: string) => {
      if (closing) return
      inboxAbort.abort()
      const controller = new AbortController()
      inboxAbort = controller
      inboxLoop = listenInbox({
        surface,
        clientSessionId: targetSessionId,
        workspace,
        once: false,
        signal: controller.signal,
        connect: () => loadDaemonConnection(homeOverride),
        display: async items => {
          await writeLinePreserveInput(formatInboxReceiptLines(items))
          return { kind: 'stdout_sink', at: new Date().toISOString() }
        },
      }).catch(error => {
        if (!controller.signal.aborted) {
          process.stderr.write(`[super-agent] inbox 监听异常退出: ${error instanceof Error ? error.message : String(error)}\n`)
        }
      })
    }
    const hookScriptPath = fileURLToPath(new URL('../bin/auto-route-hook.mjs', import.meta.url))
    const runHookPreflight = (line: string): Promise<{ intercepted: boolean; reply: string }> => new Promise(resolveHook => {
      const hookArgs = [
        hookScriptPath,
        '--host',
        command,
        '--surface',
        surface,
        '--event',
        command === 'agy' ? 'PreInvocation' : 'UserPromptSubmit',
        ...(homeOverride ? ['--home', resolve(homeOverride)] : []),
      ]
      const payload = command === 'agy'
        ? {
            conversationId: sessionId,
            invocationNum: 0,
            lastUserInput: line,
            workspacePaths: isNoWorkspace(workspace) ? [] : [workspace],
          }
        : {
            session_id: sessionId,
            prompt: line,
            cwd,
          }
      const child = spawn(process.execPath, hookArgs, { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      let settled = false
      const finish = (result: { intercepted: boolean; reply: string }) => {
        if (settled) return
        settled = true
        resolveHook(result)
      }
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.once('error', () => finish({ intercepted: false, reply: '' }))
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
        finish({ intercepted: false, reply: '' })
      }, 32_000)
      timer.unref?.()
      child.once('close', code => {
        clearTimeout(timer)
        if (code !== 0) {
          finish({ intercepted: false, reply: '' })
          return
        }
        try {
          const parsedOut = JSON.parse(stdout.trim() || '{}') as Record<string, unknown>
          const isTerminated = parsedOut.terminationBehavior === 'terminate' || parsedOut.decision === 'block'
          if (!isTerminated) {
            finish({ intercepted: false, reply: '' })
            return
          }
          let reply = ''
          if (typeof parsedOut.reason === 'string' && parsedOut.reason.trim()) {
            reply = parsedOut.reason.trim()
          }
          const steps = Array.isArray(parsedOut.injectSteps) ? parsedOut.injectSteps : []
          for (const rawStep of steps) {
            if (!rawStep || typeof rawStep !== 'object') continue
            const step = rawStep as Record<string, unknown>
            const errObj = step.errorMessage as Record<string, unknown> | undefined
            if (typeof errObj?.userMessage === 'string' && errObj.userMessage.trim()) {
              reply = errObj.userMessage.trim()
              break
            }
            const sysObj = step.systemMessage as Record<string, unknown> | undefined
            const meta = sysObj?.metadata as Record<string, unknown> | undefined
            if (typeof meta?.user_markdown === 'string' && meta.user_markdown.trim()) {
              reply = meta.user_markdown.trim()
              break
            }
            if (typeof sysObj?.systemMessage === 'string' && sysObj.systemMessage.trim()) {
              reply = sysObj.systemMessage.trim()
              break
            }
          }
          finish({ intercepted: true, reply })
        } catch {
          finish({ intercepted: false, reply: '' })
        }
      })
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify(payload))
    })
    const runHostTurn = async (line: string): Promise<{ reply: string; nextSessionId?: string; bindCurrentSession?: boolean }> => {
      const preflight = await runHookPreflight(line)
      if (preflight.intercepted) {
        return { reply: preflight.reply, bindCurrentSession: true }
      }
      return await new Promise((resolveTurn, rejectTurn) => {
        const bin = command === 'agy'
          ? (process.env.SA_AGY_BIN?.trim() || 'agy')
          : (process.env.SA_CODEX_BIN?.trim() || 'codex')
        const args = command === 'agy'
          ? [
              '--no-server',
              ...(lockedHostSession ? ['--conversation', sessionId] : []),
              '-p',
              line,
              '--output-format',
              'json',
            ]
          : [
              'exec',
              ...(lockedHostSession ? ['resume', sessionId] : []),
              '--json',
              '--skip-git-repo-check',
              line,
            ]
        const child = spawn(bin, args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', chunk => { stdout += String(chunk) })
        child.stderr.on('data', chunk => { stderr += String(chunk) })
        child.once('error', rejectTurn)
        child.once('close', code => {
          let nextSessionId: string | undefined
          let reply = ''
          if (command === 'agy') {
            try {
              const parsedJson = JSON.parse(stdout.trim()) as Record<string, unknown>
              const cid = parsedJson.conversation_id ?? parsedJson.conversationId ?? parsedJson.sessionId
              if (typeof cid === 'string' && cid.trim()) nextSessionId = cid.trim()
              const textCandidate = parsedJson.response ?? parsedJson.result ?? parsedJson.message ?? parsedJson.text
              reply = typeof textCandidate === 'string' ? textCandidate.trim() : stdout.trim()
            } catch {
              reply = stdout.trim()
            }
            if (!reply && stderr.trim()) {
              const agyErrMatch = /AGY_ERROR:\s*(\{[^\n]*\})/.exec(stderr)
              if (agyErrMatch) {
                try {
                  const errParsed = JSON.parse(agyErrMatch[1]!) as Record<string, unknown>
                  if (typeof errParsed.short_error === 'string' && errParsed.short_error.trim()) {
                    reply = errParsed.short_error.trim()
                  }
                } catch {}
              }
            }
          } else {
            const messages: string[] = []
            for (const rawLine of stdout.split('\n')) {
              const trimmed = rawLine.trim()
              if (!trimmed) continue
              try {
                const ev = JSON.parse(trimmed) as Record<string, unknown>
                if (ev.type === 'thread.started' && typeof ev.thread_id === 'string' && ev.thread_id.trim()) {
                  nextSessionId = ev.thread_id.trim()
                }
                const item = ev.item as Record<string, unknown> | undefined
                if (ev.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
                  messages.push(item.text.trim())
                }
              } catch {}
            }
            reply = messages.join('\n').trim() || stdout.trim()
          }
          if (code !== 0 && !reply) {
            rejectTurn(new Error(stderr.trim() || `${bin} 退出码 ${String(code)}`))
            return
          }
          resolveTurn({ reply: reply || stderr.trim(), ...(nextSessionId ? { nextSessionId } : {}) })
        })
      })
    }
    startInboxForSession(sessionId)
    let turnQueue: Promise<void> = Promise.resolve()
    const stopAll = () => {
      if (closing) return
      closing = true
      inboxAbort.abort()
      rl.close()
    }
    process.once('SIGINT', stopAll)
    process.once('SIGTERM', stopAll)
    rl.prompt()
    await new Promise<void>(resolveClosed => {
      rl.on('line', rawLine => {
        const line = rawLine.trim()
        if (!line) {
          if (!closing) rl.prompt()
          return
        }
        if (line === '/exit' || line === '/quit') {
          rl.pause()
          turnQueue = turnQueue.then(() => { stopAll() })
          return
        }
        turnQueue = turnQueue.then(async () => {
          try {
            const res = await runHostTurn(line)
            if (res.nextSessionId && (!lockedHostSession || res.nextSessionId !== sessionId)) {
              sessionId = res.nextSessionId
              childEnv.SA_WRAPPER_CLIENT_SESSION_ID = sessionId
              lockedHostSession = true
              saveSessionState(sessionId, true)
              startInboxForSession(sessionId)
            } else if (res.bindCurrentSession) {
              saveSessionState(sessionId, lockedHostSession)
            }
            if (res.reply) {
              await writeLinePreserveInput(res.reply)
            } else if (!closing) {
              rl.prompt(true)
            }
          } catch (error) {
            await writeLinePreserveInput(`[error] ${error instanceof Error ? error.message : String(error)}`).catch(() => {})
          }
        })
      })
      rl.once('close', () => {
        void turnQueue.catch(() => {}).finally(() => {
          closing = true
          inboxAbort.abort()
          resolveClosed()
        })
      })
    })
    await turnQueue.catch(() => {})
    await inboxLoop.catch(() => {})
    process.off('SIGINT', stopAll)
    process.off('SIGTERM', stopAll)
    process.stdin.pause()
    process.stdin.unref?.()
    if (!process.stdin.destroyed) process.stdin.destroy()
    return
  }

  if (command === 'pause' || command === 'cancel' || command === 'resume') {
    const id = parsed.positionals[0]
    if (!id) throw new Error(`${command} 需要提供 <ticketId>`)
    const confirmNoActiveExecution = parsed.booleans.has('--confirm-no-active-execution')
    const ackDirtyLease = parsed.booleans.has('--ack-dirty-lease')
    const rawAssignment = parsed.flags.get('--assignment')
    const rawGeneration = parsed.flags.get('--generation')
    const rawReason = parsed.flags.get('--reason')
    const hasManualWriteOffFlag = confirmNoActiveExecution
      || ackDirtyLease
      || rawAssignment !== undefined
      || rawGeneration !== undefined
      || rawReason !== undefined
    if ((command === 'pause' || command === 'resume') && hasManualWriteOffFlag) {
      throw new Error(`${command} 不支持人工核销参数（--confirm-no-active-execution / --assignment / --ack-dirty-lease / --generation / --reason）`)
    }
    if (!confirmNoActiveExecution && hasManualWriteOffFlag) {
      throw new Error('--assignment / --ack-dirty-lease / --generation / --reason 仅可配合 --confirm-no-active-execution 使用')
    }
    if (confirmNoActiveExecution) {
      const assignmentId = rawAssignment?.trim()
      if (rawAssignment !== undefined && !assignmentId) {
        throw new Error('--assignment 不能为空')
      }
      const generation = rawGeneration !== undefined
        ? parseIntFlag(rawGeneration, '--generation', { min: 1 })
        : undefined
      const reason = rawReason?.trim()
      if (rawReason !== undefined && !reason) {
        throw new Error('--reason 不能为空')
      }
      const noWorkspace = parsed.booleans.has('--no-workspace')
      const rawWorkspace = parsed.flags.get('--workspace')
      if (noWorkspace && rawWorkspace !== undefined) {
        throw new Error('--no-workspace 与 --workspace 不能同时指定')
      }
      if (rawWorkspace !== undefined && !rawWorkspace.trim()) {
        throw new Error('工作目录 不能为空')
      }
      const controlWorkspace = noWorkspace
        ? NO_WORKSPACE_SCOPE
        : (rawWorkspace !== undefined ? normalizeWatchWorkspace(rawWorkspace) : undefined)
      const surfaceRaw = parsed.flags.get('--surface')
      const sessionRaw = parsed.flags.get('--session')
      const revisionRaw = parsed.flags.get('--revision')
      if ((surfaceRaw !== undefined) !== (sessionRaw !== undefined)) {
        throw new Error('--surface 与 --session 必须同时提供或同时省略')
      }
      const surface = surfaceRaw !== undefined ? parsePoolKey(surfaceRaw, 'surface') : undefined
      const clientSessionId = sessionRaw !== undefined ? sessionRaw.trim() : undefined
      if (sessionRaw !== undefined && !clientSessionId) {
        throw new Error('--session 不能为空')
      }
      const foregroundRevision = revisionRaw !== undefined
        ? parseIntFlag(revisionRaw, '--revision', { min: 0 })
        : undefined
      const adminConn = loadAdminConnection(homeOverride)
      const res = await fetch(`http://127.0.0.1:${adminConn.port}/admin/reconcile-cancel`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminConn.adminToken}`,
        },
        body: JSON.stringify({
          opId: randomUUID(),
          id,
          confirmNoActiveExecution: true,
          ...(assignmentId !== undefined ? { assignmentId } : {}),
          ...(generation !== undefined ? { generation } : {}),
          ...(ackDirtyLease ? { ackDirtyLease: true } : {}),
          ...(surface !== undefined && clientSessionId !== undefined ? { surface, clientSessionId } : {}),
          ...(foregroundRevision !== undefined ? { foregroundRevision } : {}),
          ...(controlWorkspace !== undefined ? { workspace: controlWorkspace } : {}),
          ...(reason !== undefined ? { reason } : {}),
        }),
      })
      const body = await res.json().catch(() => ({})) as { error?: string }
      if (!res.ok) {
        throw new Error(typeof body.error === 'string' && body.error ? body.error : `管理员核销失败 (HTTP ${res.status})`)
      }
      process.stdout.write(`${JSON.stringify(body, null, 2)}\n`)
      return
    }
  }

  const conn = loadDaemonConnection(homeOverride)
  if (!conn) throw new Error('Coordinator 守护进程未运行，请先执行 super-agent daemon')

  if (command === 'takeover') {
    const surface = parsePoolKey(parsed.flags.get('--surface'), 'surface')
    const clientSessionId = parsed.flags.get('--session')?.trim()
    const explicitWorkspaceFlag = parsed.flags.get('--workspace')
    if (explicitWorkspaceFlag !== undefined && !explicitWorkspaceFlag.trim()) {
      throw new Error('接管工作区 --workspace 不能为空')
    }
    const callerWorkspace = realpathSync(explicitWorkspaceFlag ?? process.cwd())
    const explicitWorkspace = explicitWorkspaceFlag !== undefined ? realpathSync(explicitWorkspaceFlag) : undefined
    const id = parsed.positionals[0]?.trim()
    const scope = parsed.flags.get('--scope')?.trim()
    if (scope !== undefined && scope !== 'ticket' && scope !== 'project' && scope !== 'pool') {
      throw new Error(`接管范围 --scope 无效：${scope}`)
    }
    let ticketIds: string[] | undefined
    const rawTicketsFlag = parsed.flags.get('--tickets')
    if (rawTicketsFlag !== undefined) {
      ticketIds = rawTicketsFlag.trim() === '' ? [] : rawTicketsFlag.split(',').map(v => v.trim())
    }
    if (!clientSessionId) throw new Error('请指定 --session')
    if (scope !== 'project' && scope !== 'pool' && !id && ticketIds === undefined) {
      throw new Error('请指定工单或 --tickets')
    }
    const foregroundRevision = parsed.flags.get('--revision') !== undefined
      ? parseIntFlag(parsed.flags.get('--revision') ?? '', '--revision', { min: 0 })
      : undefined
    const sourcePool = parsed.flags.get('--source-pool')?.trim()
    const allowAllWorkspaces = parsed.booleans.has('--allow-all-workspaces')
    const newModel = parsed.flags.get('--new-model')?.trim()
    const rawNewEffort = parsed.flags.get('--new-effort')
    const newReasoningEffort = parseOptionalReasoningEffort(rawNewEffort, '--new-effort')
    if (rawNewEffort !== undefined && newReasoningEffort === undefined) {
      throw new Error(`--new-effort 无效: ${rawNewEffort}`)
    }
    const crossSystem = parsed.booleans.has('--cross-system')
      || Boolean(scope || sourcePool || newModel || newReasoningEffort || ticketIds !== undefined || allowAllWorkspaces)
    const authorized = parsed.booleans.has('--allow') && !parsed.booleans.has('--deny')
    const reportRef = parsed.flags.get('--report')
    const instructions = parsed.flags.get('--text')
    const takeoverWorkspaceField = explicitWorkspace !== undefined ? { workspace: explicitWorkspace } : (!allowAllWorkspaces && scope !== 'ticket') ? { workspace: callerWorkspace } : {}
    const result = await fetch(`http://127.0.0.1:${conn.port}/router/foreground`, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + conn.authToken },
      body: JSON.stringify({
        ...(id ? { id } : {}),
        ...(ticketIds !== undefined ? { ticketIds } : {}),
        surface,
        callerWorkspace,
        ...takeoverWorkspaceField,
        clientSessionId,
        ...(foregroundRevision !== undefined ? { foregroundRevision } : {}),
        action: command, authorized,
        ...(crossSystem ? { crossSystem: true } : {}),
        ...(scope ? { scope } : {}),
        ...(sourcePool ? { sourcePool } : {}),
        ...(allowAllWorkspaces ? { allowAllWorkspaces: true } : {}),
        ...(newModel ? { newModel } : {}),
        ...(newReasoningEffort ? { newReasoningEffort } : {}),
        reportRef, instructions, opId: randomUUID(),
      }),
    })
    const data = await result.json() as { error?: string }
    if (!result.ok) throw new Error(data.error ?? '前台操作失败')
    process.stdout.write(JSON.stringify(data) + '\n')
    return
  }

  const foreground = () => {
    const surface = parsed.flags.get('--surface')
    const session = parsed.flags.get('--session')
    const revision = parsed.flags.get('--revision')
    if (surface === undefined && session === undefined && revision === undefined) return {}
    if (!session?.trim()) {
      throw new Error(surface !== undefined
        ? '指定 --surface 时必须同时提供 --session 以明确当前操作窗口'
        : '需要提供 --session')
    }
    return {
      surface: parsePoolKey(surface, 'surface'),
      clientSessionId: session.trim(),
      foregroundRevision: parseIntFlag(revision ?? '0', '--revision', { min: 0 }),
    }
  }

  if (command === 'submit') {
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const rawWorkspace = parsed.flags.get('--workspace')
    if (noWorkspace && rawWorkspace !== undefined) {
      throw new Error('--no-workspace 与 --workspace 不能同时指定')
    }
    if (rawWorkspace !== undefined && !rawWorkspace.trim()) {
      throw new Error('工作目录 不能为空')
    }
    const isNoWs = noWorkspace || (rawWorkspace !== undefined && isNoWorkspace(rawWorkspace.trim()))
    const workspace = isNoWs ? NO_WORKSPACE_SCOPE : (rawWorkspace ?? process.cwd())
    const message = parsed.flags.get('--message') ?? ''
    const title = parsed.flags.get('--title') ?? ''
    const modeRaw = parsed.flags.get('--mode')
    const mode = parseAccessMode(modeRaw ?? (isNoWs ? 'live_read' : 'write'))
    if (isNoWs && mode !== 'live_read') {
      throw new Error('无目录会话仅支持 --mode live_read')
    }
    const role = parseAgentRole(parsed.flags.get('--role') ?? 'worker')
    const surfaceRaw = parsed.flags.get('--surface')
    const settings = loadHostRoutingSettings(settingsOverride ?? defaultSettingsPath(homeOverride))
    const surface: PoolKey = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : settings.defaultSurface
    const targetPoolRaw = parsed.flags.get('--target-pool')
    const targetPool = targetPoolRaw !== undefined ? parseExecutionPoolKey(targetPoolRaw, '--target-pool') : undefined
    const defaultPool = resolveDefaultExecutionPool(surface)
    if (targetPool !== undefined && targetPool !== defaultPool) {
      throw new Error(`当前前台 ${surface} 仅允许使用 ${defaultPool} 后台执行池，禁止跨体系混用 ${targetPool}`)
    }
    const effectivePool = targetPool ?? defaultPool
    if (isNoWs && !executionPoolSupportsNoWorkspace(effectivePool)) {
      throw new Error(`无目录会话仅支持 AGY CLI 只读执行；当前目标池为 ${effectivePool}（Codex CLI 不支持无目录工单）`)
    }
    const model = parsed.flags.get('--model')?.trim() || undefined
    const rawEffort = parsed.flags.get('--effort')
    const reasoningEffort = parseOptionalReasoningEffort(rawEffort, '--effort')
    if (rawEffort !== undefined && reasoningEffort === undefined) {
      throw new Error(`--effort 无效: ${rawEffort}`)
    }
    const clientSessionId = parsed.flags.get('--session') ?? `cli-${process.pid}`
    const task: TaskInput = {
      title,
      instructions: message,
      mode,
      role,
      ...(targetPool !== undefined ? { targetPool } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(parsed.booleans.has('--isolate-worktree') ? { isolateWorktree: true } : {}),
    }
    const result = await callRouterMcpTool(
      conn,
      'sa_submit',
      { opId: randomUUID(), workspace, message, tasks: [task], surface, clientSessionId },
      surface,
      clientSessionId,
    )
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'follow') {
    const id = parsed.positionals[0]
    const text = parsed.flags.get('--text')
    const modeRaw = parsed.flags.get('--mode')
    const mode = modeRaw !== undefined ? parseAccessMode(modeRaw) : undefined
    if (!id || !text) throw new Error('follow 需要提供 <ticketId> 和 --text')
    const result = await callRouterMcpTool(conn, 'sa_follow', {
      ...foreground(),
      opId: randomUUID(),
      id,
      text,
      ...(mode !== undefined ? { mode } : {}),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'event') {
    const source = parsed.flags.get('--source')?.trim() ?? ''
    const thread = parsed.flags.get('--thread')?.trim() ?? ''
    const text = parsed.flags.get('--text') ?? ''
    const workspace = parsed.flags.get('--workspace')?.trim()
    const actorId = parsed.flags.get('--actor')?.trim()
    const human = !parsed.booleans.has('--bot')
    const input = parsed.flags.get('--input')
    const record = input ? JSON.parse(readFileSync(input === '-' ? 0 : input, 'utf8')) : undefined
    if (input && (!record || typeof record !== 'object' || Array.isArray(record))) throw new Error('事件需要 JSON 对象')
    if (!input && (!source || !thread || !text.trim())) {
      throw new Error('event 需要提供 --source <src> --thread <source:id> --text <msg>')
    }
    const res = await fetch(`http://127.0.0.1:${conn.port}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${conn.authToken}`,
      },
      redirect: 'error',
      body: JSON.stringify(record ?? {
        opId: randomUUID(),
        ...foreground(),
        source,
        thread,
        text,
        human,
        ...(workspace ? { workspace } : {}),
        ...(actorId ? { actorId } : {}),
      }),
    })
    const body = await res.json() as Record<string, unknown>
    if (!res.ok) {
      throw new Error(typeof body.error === 'string' ? body.error : `event 上报失败 (${res.status})`)
    }
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`)
    return
  }

  if (command === 'subscribe') {
    const ticketId = parsed.positionals[0]
    const thread = parsed.flags.get('--thread')?.trim() ?? ''
    const contextOnly = parsed.booleans.has('--context')
    if (!ticketId || !thread) throw new Error('subscribe 需要提供 <ticketId> 和 --thread <source:id>')
    const result = await callRouterMcpTool(conn, 'sa_subscribe', {
      opId: randomUUID(),
      ...foreground(),
      action: 'subscribe',
      ticketId,
      thread,
      contextOnly,
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'unsubscribe') {
    const thread = parsed.flags.get('--thread')?.trim() ?? ''
    const ticketId = parsed.flags.get('--ticket')?.trim() ?? parsed.positionals[0]
    if (!thread) throw new Error('unsubscribe 需要提供 --thread <source:id>')
    const result = await callRouterMcpTool(conn, 'sa_subscribe', {
      opId: randomUUID(),
      ...foreground(),
      action: 'unsubscribe',
      thread,
      ...(ticketId ? { ticketId } : {}),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'spawn-subtask') {
    const parentTicketId = parsed.positionals[0] ?? parsed.flags.get('--parent') ?? ''
    const title = parsed.flags.get('--title') ?? ''
    const instructions = parsed.flags.get('--text') ?? ''
    if (!parentTicketId || !title || !instructions) {
      throw new Error('spawn-subtask 需要 <parentTicketId>、--title 与 --text')
    }
    const priorityRaw = parsed.flags.get('--priority')
    const budgetRaw = parsed.flags.get('--budget')
    const complexity = parsed.flags.get('--complexity')
    const modeRaw = parsed.flags.get('--mode')
    const roleRaw = parsed.flags.get('--role')
    const workspace = parsed.flags.get('--workspace')
    const result = await callRouterMcpTool(conn, 'sa_spawn_subtask', {
      ...foreground(),
      opId: randomUUID(),
      parentTicketId,
      title,
      instructions,
      ...(modeRaw ? { mode: parseAccessMode(modeRaw) } : {}),
      ...(roleRaw ? { role: parseAgentRole(roleRaw) } : {}),
      ...(workspace ? { workspace } : {}),
      ...(priorityRaw !== undefined ? { priority: parseIntFlag(priorityRaw, '--priority', { min: -10, max: 100 }) } : {}),
      ...(budgetRaw !== undefined ? { budgetTokens: parseIntFlag(budgetRaw, '--budget', { min: 1 }) } : {}),
      ...(complexity ? { complexity } : {}),
      ...(parsed.booleans.has('--isolate-worktree') ? { isolateWorktree: true } : {}),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'pause' || command === 'cancel' || command === 'resume') {
    const id = parsed.positionals[0]
    if (!id) throw new Error(`${command} 需要提供 <ticketId>`)
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const rawWorkspace = parsed.flags.get('--workspace')
    if (noWorkspace && rawWorkspace !== undefined) {
      throw new Error('--no-workspace 与 --workspace 不能同时指定')
    }
    if (rawWorkspace !== undefined && !rawWorkspace.trim()) {
      throw new Error('工作目录 不能为空')
    }
    const controlWorkspace = noWorkspace
      ? NO_WORKSPACE_SCOPE
      : (rawWorkspace !== undefined ? normalizeWatchWorkspace(rawWorkspace) : undefined)
    const fg = foreground()
    const result = await callRouterMcpTool(
      conn,
      'sa_control',
      {
        ...fg,
        opId: randomUUID(),
        id,
        action: command,
      },
      fg.surface,
      fg.clientSessionId,
      controlWorkspace,
    )
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'approve') {
    const attentionId = parsed.positionals[0]
    if (!attentionId) throw new Error('approve 需要提供 <attentionId>')
    const allow = parsed.booleans.has('--allow')
    const deny = parsed.booleans.has('--deny')
    const defer = parsed.booleans.has('--defer')
    if ([allow, deny, defer].filter(Boolean).length > 1) {
      throw new Error('--allow、--deny 与 --defer 不能同时使用')
    }
    const rawTarget = parsed.flags.get('--target')
    const targetTrim = rawTarget?.trim()
    if (rawTarget !== undefined && !targetTrim) {
      throw new Error('--target 不能为空')
    }
    if (targetTrim !== undefined) {
      if (!/^T-\d+$/i.test(targetTrim)) throw new Error(`无效 --target 工单编号: ${targetTrim}`)
      if (deny || defer) throw new Error('--target 不能与 --deny 或 --defer 同时使用')
    }
    const targetTicketId = targetTrim ? targetTrim.toUpperCase() : undefined
    const reply = parsed.flags.get('--reply'), fg = foreground(), approveWorkspace = parsed.flags.get('--workspace')?.trim() || undefined
    const result = await callRouterMcpTool(conn, 'sa_resolve_attention', {
      ...fg, opId: randomUUID(), attentionId,
      ...(allow ? { allow: true } : deny ? { allow: false } : {}),
      ...(defer ? { defer: true } : {}),
      ...(targetTicketId !== undefined ? { targetTicketId } : {}),
      ...(parsed.booleans.has('--once-approval') ? { scope: 'once' } : {}),
      ...(reply !== undefined ? { reply } : {}),
    }, fg.surface, fg.clientSessionId, approveWorkspace)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'await-outbox') {
    const sessionId = parsed.flags.get('--session')?.trim()
    const surfaceRaw = parsed.flags.get('--surface')?.trim()
    const surface = surfaceRaw ? parsePoolKey(surfaceRaw, 'surface') : undefined
    const noWorkspace = parsed.booleans.has('--no-workspace')
    const explicitWorkspace = parsed.flags.get('--workspace')?.trim()
    if (noWorkspace && explicitWorkspace) {
      throw new Error('--no-workspace 与 --workspace 不能同时使用')
    }
    const ticketRaw = parsed.flags.get('--ticket')?.trim()
    const ticketSet = ticketRaw
      ? new Set(ticketRaw.split(',').map(s => s.trim().toUpperCase()).filter(Boolean))
      : null
    const timeoutRaw = parsed.flags.get('--timeout')
    const timeoutSec = timeoutRaw !== undefined
      ? parseIntFlag(timeoutRaw, '--timeout', { min: 1, max: 3600 })
      : 600
    const terminalOrPaused = new Set(['completed', 'failed', 'cancelled', 'needs_reconcile', 'paused'])
    const effectiveSurface: PoolKey = surface ?? 'codex-cli'
    const effectiveSessionId = sessionId || 'default'
    const scopeSurface: PoolKey | undefined = surface ?? (sessionId ? effectiveSurface : undefined)
    type WaitTicket = {
      id?: string
      status?: string
      deliveryStage?: DeliveryStage
      workspace?: string
      surface?: string
      clientSessionId?: string
      summary?: string | null
      waitReason?: string | null
      title?: string
    }
    type WaitCandidate = {
      ticketId?: string
      title?: string
      workspace?: string
      heldByCaller?: boolean
    }
    type WaitAttention = {
      id?: string
      ticketId?: string
      assignmentId?: string
      prompt?: string
      workspace?: string
      ambiguous?: boolean
      ambiguousEventId?: string
      ambiguousCandidates?: readonly WaitCandidate[]
      ticket?: WaitTicket
      response?: { deferred?: boolean; deferredChannels?: readonly string[] } | null
    }
    type PendingOutboxEntry = { id: string; ticketId: string | null; workspace: string }

    const formatTicketLine = (t: WaitTicket) => {
      const id = String(t.id ?? '')
      const status = String(t.status ?? '')
      const stage = typeof t.deliveryStage === 'string'
        && (t.deliveryStage === 'pending_delivery' || t.deliveryStage === 'needs_reconcile' || t.deliveryStage === 'committed_unmerged' || t.deliveryStage === 'delivery_unconfirmed')
        ? `/${t.deliveryStage}`
        : ''
      const ws = String(t.workspace ?? '')
      const summary = String(t.summary ?? t.waitReason ?? t.title ?? '').replace(/\s+/g, ' ').slice(0, 160)
      return `[Super Agent Wakeup] ${id} (${status}${stage}) [${ws}]: ${summary}`
    }
    const isAmbiguousAttention = (a: WaitAttention): boolean =>
      a.ambiguous === true || String(a.assignmentId ?? '').startsWith('ambiguous-event:')
    const isDeferredForWaiter = (a: WaitAttention): boolean =>
      isAttentionDeferredForChannel(a, scopeSurface && sessionId ? { surface: scopeSurface, clientSessionId: sessionId } : null)
    const formatAttentionLine = (a: WaitAttention, matchedCandidates?: readonly WaitCandidate[]) => {
      const id = String(a.id ?? '')
      if (isAmbiguousAttention(a) && matchedCandidates?.length) {
        const leadId = String(matchedCandidates[0]?.ticketId ?? '')
        const totalVisible = Array.isArray(a.ambiguousCandidates) ? a.ambiguousCandidates.length : 0
        const eventId = String(a.ambiguousEventId ?? String(a.assignmentId ?? '').replace(/^ambiguous-event:/, ''))
        const safePrompt = totalVisible > matchedCandidates.length
          ? `[多义事件待澄清] event:${eventId} 涉及当前有权候选工单 (${matchedCandidates.map(c => String(c.ticketId ?? '')).join(', ')})，请确认目标工单或暂缓/忽略`
          : String(a.prompt ?? '')
        return `[Super Agent Wakeup] ${leadId} (attention:${id}): ${safePrompt.replace(/\s+/g, ' ').slice(0, 160)}`
      }
      const ticketId = String(a.ticketId ?? '')
      const prompt = String(a.prompt ?? '').replace(/\s+/g, ' ').slice(0, 160)
      return `[Super Agent Wakeup] ${ticketId} (attention:${id}): ${prompt}`
    }
    const normalizeWs = (raw: string): string => {
      const resolved = resolve(raw)
      return existsSync(resolved) ? realpathSync(resolved) : resolved
    }
    const explicitScopeWorkspace = noWorkspace
      ? NO_WORKSPACE_SCOPE
      : explicitWorkspace
        ? normalizeWs(explicitWorkspace)
        : null
    let workspaceDomain: 'any' | 'physical' | 'no-workspace' = 'any'
    const matchesWorkspaceDomain = (ws: string): boolean => {
      if (workspaceDomain === 'physical') return !isNoWorkspace(ws)
      if (workspaceDomain === 'no-workspace') return isNoWorkspace(ws)
      return true
    }
    const matchesScope = (item: WaitTicket): boolean => {
      if (sessionId && item.clientSessionId !== sessionId) return false
      if (scopeSurface && item.surface !== scopeSurface) return false
      if (explicitScopeWorkspace && item.workspace !== explicitScopeWorkspace) return false
      if (!matchesWorkspaceDomain(String(item.workspace ?? ''))) return false
      return !ticketSet?.size || ticketSet.has(String(item.id ?? '').toUpperCase())
    }
    const watched = new Set<string>(ticketSet ?? [])
    let activeWatchedIds: string[] = []
    const matchAttentionCandidates = (
      a: WaitAttention,
      scopeById: Map<string, WaitTicket>,
      ids: Set<string>,
    ): WaitCandidate[] => {
      if (isDeferredForWaiter(a)) return []
      if (isAmbiguousAttention(a)) {
        const candidates = Array.isArray(a.ambiguousCandidates) ? a.ambiguousCandidates : []
        return candidates.filter(c => {
          const cid = String(c.ticketId ?? '').toUpperCase()
          if (!cid || !scopeById.has(cid)) return false
          if (sessionId && c.heldByCaller === false) return false
          if (ticketSet?.size && !ids.has(cid)) return false
          return true
        })
      }
      const tid = String(a.ticketId ?? '').toUpperCase()
      if (!tid || !ids.has(tid)) return []
      const host = scopeById.get(tid)
      if (!host) return []
      if (a.ticket && !matchesScope(a.ticket)) return []
      return [{ ticketId: tid, title: host.title, workspace: host.workspace }]
    }
    const fetchStatusSnapshot = async (signal?: AbortSignal) => {
      const statusArgs = explicitScopeWorkspace
        ? { ...(scopeSurface ? { surface: scopeSurface } : {}), workspace: explicitScopeWorkspace }
        : scopeSurface
          ? { surface: scopeSurface }
          : { all: true }
      return await callRouterMcpTool(
        conn,
        'sa_status',
        statusArgs,
        scopeSurface,
        sessionId,
        explicitScopeWorkspace ?? undefined,
        signal,
      ) as { tickets?: WaitTicket[]; attentions?: WaitAttention[] }
    }
    const fetchPendingOutbox = async (
      tickets: readonly WaitTicket[],
      signal?: AbortSignal,
    ): Promise<PendingOutboxEntry[]> => {
      if (ticketSet?.size || !sessionId || !scopeSurface) return []
      const scopeTickets = tickets.filter(matchesScope)
      const queryWorkspaces = explicitScopeWorkspace
        ? [explicitScopeWorkspace]
        : (() => {
            const unique = [...new Set(
              scopeTickets
                .map(t => (typeof t.workspace === 'string' && t.workspace.trim() ? t.workspace.trim() : ''))
                .filter(ws => ws && matchesWorkspaceDomain(ws)),
            )]
            if (unique.length > 0) return unique
            const fallbackWs = workspaceDomain === 'no-workspace' ? NO_WORKSPACE_SCOPE : normalizeWs(process.cwd())
            return matchesWorkspaceDomain(fallbackWs) ? [fallbackWs] : []
          })()
      const settled = await Promise.allSettled(queryWorkspaces.map(async ws => {
        const res = await callRouterMcpTool(
          conn,
          'sa_read',
          { ref: 'outbox:pending' },
          scopeSurface,
          sessionId,
          ws,
          signal,
        ) as { items?: Array<{ id?: string; ticketId?: string | null; workspace?: string | null }> }
        const out: PendingOutboxEntry[] = []
        for (const item of res?.items ?? []) {
          const id = typeof item?.id === 'string' ? item.id : ''
          if (!id) continue
          const ticketId = typeof item?.ticketId === 'string' && item.ticketId.trim()
            ? item.ticketId.trim().toUpperCase()
            : null
          const itemWs = typeof item?.workspace === 'string' && item.workspace.trim()
            ? item.workspace.trim()
            : ws
          if (itemWs !== ws || !matchesWorkspaceDomain(itemWs)) continue
          out.push({ id, ticketId, workspace: itemWs })
        }
        return out
      }))
      const entries: PendingOutboxEntry[] = []
      for (const r of settled) {
        if (r.status === 'fulfilled') entries.push(...r.value)
      }
      return entries
    }
    const observe = (
      items: readonly WaitTicket[],
      attentions: readonly WaitAttention[],
      pendingOutbox: readonly PendingOutboxEntry[],
    ): string | undefined => {
      const scope = items.filter(matchesScope)
      const scopeById = new Map<string, WaitTicket>(scope.map(t => [String(t.id ?? '').toUpperCase(), t]))
      const pendingTicketIds = new Set<string>()
      for (const entry of pendingOutbox) {
        if (entry.ticketId && scopeById.has(entry.ticketId)) pendingTicketIds.add(entry.ticketId)
      }
      if (!ticketSet?.size) {
        const hadWatched = watched.size > 0
        for (const id of [...watched]) {
          if (!scopeById.has(id)) watched.delete(id)
        }
        for (const ticket of scope) {
          const tid = String(ticket.id ?? '').toUpperCase()
          if (!tid) continue
          if (!terminalOrPaused.has(String(ticket.status ?? '')) || pendingTicketIds.has(tid)) watched.add(tid)
        }
        for (const a of attentions) {
          if (isDeferredForWaiter(a) || isAmbiguousAttention(a)) continue
          const tid = String(a.ticketId ?? '').toUpperCase()
          if (tid && scopeById.has(tid)) watched.add(tid)
        }
        if (hadWatched && watched.size === 0 && !attentions.some(a => matchAttentionCandidates(a, scopeById, watched).length > 0)) {
          return '[Super Agent Wakeup] 已无当前窗口归属的在途工作'
        }
      }
      for (const a of attentions) {
        const matched = matchAttentionCandidates(a, scopeById, watched)
        if (matched.length > 0) return formatAttentionLine(a, matched)
      }
      if (!watched.size) {
        for (const ticket of scope) {
          const tid = String(ticket.id ?? '').toUpperCase()
          if (tid) watched.add(tid)
        }
      }
      const batch = scope.filter(t => watched.has(String(t.id ?? '').toUpperCase()))
      if (batch.length && batch.length === watched.size && batch.every(t => terminalOrPaused.has(String(t.status ?? '')))) {
        activeWatchedIds = []
        return batch.map(formatTicketLine).join('\n')
      }
      activeWatchedIds = batch
        .filter(t => !terminalOrPaused.has(String(t.status ?? '')))
        .map(t => String(t.id ?? '').toUpperCase())
        .filter(Boolean)
      return undefined
    }
    const before = await fetchStatusSnapshot()
    if (!explicitScopeWorkspace && !ticketSet?.size) {
      const initialScope = (before.tickets ?? []).filter(matchesScope)
      const activeInitial = initialScope.filter(t => !terminalOrPaused.has(String(t.status ?? '')))
      const domainBasis = activeInitial.length ? activeInitial : initialScope
      if (domainBasis.some(t => !isNoWorkspace(String(t.workspace ?? '')))) {
        workspaceDomain = 'physical'
      } else if (domainBasis.length > 0) {
        workspaceDomain = 'no-workspace'
      }
    }
    const beforePending = await fetchPendingOutbox(before.tickets ?? [])
    const ready = observe(before.tickets ?? [], before.attentions ?? [], beforePending)
    if (ready) {
      process.stdout.write(ready + '\n')
      return
    }

    const inferredWorkspaces = explicitScopeWorkspace
      ? [explicitScopeWorkspace]
      : (() => {
          const scopedTickets = (before.tickets ?? []).filter(matchesScope)
          const scopeById = new Map<string, WaitTicket>(scopedTickets.map(t => [String(t.id ?? '').toUpperCase(), t]))
          const sourceTickets = watched.size > 0
            ? scopedTickets.filter(t => watched.has(String(t.id ?? '').toUpperCase()))
            : scopedTickets
          const wsSet = new Set<string>()
          const addWs = (raw: unknown) => {
            if (typeof raw !== 'string' || !raw.trim()) return
            const ws = raw.trim()
            if (!matchesWorkspaceDomain(ws)) return
            wsSet.add(ws)
          }
          for (const t of sourceTickets) addWs(t.workspace)
          for (const entry of beforePending) {
            if (!entry.ticketId || scopeById.has(entry.ticketId)) addWs(entry.workspace)
          }
          const unique = [...wsSet]
          if (unique.length > 0) return unique
          return [workspaceDomain === 'no-workspace' ? NO_WORKSPACE_SCOPE : normalizeWs(process.cwd())]
        })()

    const controller = new AbortController()
    let outputLine: string | undefined
    const deadlineMs = Date.now() + timeoutSec * 1000
    const timer = setTimeout(() => {
      if (outputLine === undefined) outputLine = '[Super Agent Wakeup] timeout'
      controller.abort()
    }, timeoutSec * 1000)

    let recheckRunning: Promise<void> | null = null
    let recheckPending = false
    let pendingTriggerItems: Array<{ ticketId?: string | null }> = []
    const runRecheckOnce = async (): Promise<void> => {
      if (outputLine !== undefined || controller.signal.aborted) return
      const triggerItems = pendingTriggerItems
      pendingTriggerItems = []
      const latest = await fetchStatusSnapshot(controller.signal)
      if (outputLine !== undefined || controller.signal.aborted) return
      const latestPending = await fetchPendingOutbox(latest.tickets ?? [], controller.signal)
      if (outputLine !== undefined || controller.signal.aborted) return
      const result = observe(latest.tickets ?? [], latest.attentions ?? [], latestPending)
      if (result) {
        outputLine = result
        controller.abort()
        return
      }
      if (ticketSet?.size && triggerItems.some(i => i.ticketId && ticketSet.has(i.ticketId.toUpperCase()))) {
        const matched = (latest.tickets ?? []).filter(t =>
          matchesScope(t)
          && ticketSet.has(String(t.id ?? '').toUpperCase())
          && terminalOrPaused.has(String(t.status ?? '')),
        )
        if (matched.length === ticketSet.size) {
          outputLine = matched.map(formatTicketLine).join('\n')
          controller.abort()
        }
      }
    }
    const recheck = (items?: ReadonlyArray<{ ticketId?: string | null }>): Promise<void> => {
      if (items?.length) pendingTriggerItems.push(...items)
      recheckPending = true
      if (recheckRunning) return recheckRunning
      recheckRunning = (async () => {
        try {
          while (recheckPending && outputLine === undefined && !controller.signal.aborted) {
            recheckPending = false
            await runRecheckOnce()
          }
        } catch (error) {
          if (!controller.signal.aborted) throw error
        } finally {
          recheckRunning = null
        }
      })()
      return recheckRunning
    }

    const waitForStatusChanges = async (): Promise<void> => {
      const seenImmediateKeys = new Set<string>()
      while (outputLine === undefined && !controller.signal.aborted) {
        if (recheckRunning) await recheckRunning.catch(() => {})
        if (outputLine !== undefined || controller.signal.aborted) break
        const targetIds = [...activeWatchedIds]
        if (targetIds.length === 0) break
        const remainingMs = deadlineMs - Date.now()
        if (remainingMs < 100) break
        const waitKey = targetIds.join(',')
        if (seenImmediateKeys.has(waitKey)) break
        let waitRes: { wokenBy?: string } | undefined
        try {
          const waitArgs: Record<string, unknown> = {
            ticketIds: targetIds,
            timeoutMs: Math.min(120_000, remainingMs),
            ...(sessionId && scopeSurface ? { surface: scopeSurface, clientSessionId: sessionId } : {}),
          }
          waitRes = await callRouterMcpTool(
            conn,
            'sa_wait',
            waitArgs,
            sessionId ? scopeSurface : undefined,
            sessionId,
            explicitScopeWorkspace ?? undefined,
            controller.signal,
          ) as { wokenBy?: string }
        } catch {
          break
        }
        if (outputLine !== undefined || controller.signal.aborted) break
        const wokenBy = waitRes?.wokenBy
        if (wokenBy === 'daemon_stopping' || wokenBy === 'cancelled') break
        await recheck().catch(() => {})
        if (outputLine !== undefined || controller.signal.aborted) break
        if (wokenBy !== 'timeout') {
          const nextKey = activeWatchedIds.join(',')
          if (activeWatchedIds.length === 0 || nextKey === waitKey) break
          seenImmediateKeys.add(waitKey)
        }
      }
    }

    try {
      await Promise.all([
        ...inferredWorkspaces.map(listenWorkspace => listenInbox({
          surface: effectiveSurface,
          clientSessionId: effectiveSessionId,
          workspace: listenWorkspace,
          once: false,
          signal: controller.signal,
          connect: () => conn,
          display: async items => {
            if (outputLine !== undefined || controller.signal.aborted) return null
            await recheck(items)
            return null
          },
        })),
        waitForStatusChanges(),
      ])
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
    if (outputLine) {
      process.stdout.write(`${outputLine}\n`)
    }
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
