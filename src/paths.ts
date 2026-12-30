/** @author Pjh */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_AUTO_ROUTE_POLICY,
  isNoWorkspace,
  parseAutoRoutePolicy,
  type AutoRoutePolicy,
  type ResolvedOrchestratorSnapshot,
} from './contracts.ts'

export interface SuperAgentPaths {
  readonly homeDir: string
  readonly dbPath: string
  readonly authTokenPath: string
  readonly adminDir: string
  readonly adminTokenPath: string
  readonly backupsDir: string
  readonly daemonInfoPath: string
  readonly agyAppEndpointPath: string
  readonly autoRoutePolicyPath: string
  readonly workerSessionsPath: string
  readonly workerClaimsDir: string
  readonly workerTokenDir: string
  readonly leaseDir: string
  readonly worktreeDir: string
  readonly logDir: string
  readonly socketDir: string
  readonly emptyWorkspaceDir: string
  readonly eventsSockPath: string
  readonly codexSockPath: string
}

export interface AgyAppEndpointInfo {
  readonly address: string
  readonly csrfToken: string
  readonly projects?: Readonly<Record<string, string>>
  readonly updatedAt: string
}

export function canonicalPath(dir: string): string {
  const abs = resolve(dir)
  try { return realpathSync(abs) } catch { return abs }
}

export function isPathInsideOrSame(childDir: string, parentDir: string): boolean {
  const rel = relative(canonicalPath(parentDir), canonicalPath(childDir))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function assertIsolatedTestHomeAllowed(target: string): void {
  const forbidden = [join(homedir(), '.local', 'state', 'super-agent'), process.env.SA_REAL_OFFICIAL_HOME?.trim() || '']
  if (process.env.SA_ISOLATED_TEST === '1' && forbidden.some(home => home && resolve(home) === target)) throw new Error('隔离测试禁止访问正式 SUPER_AGENT_HOME')
}

export function resolveSuperAgentHome(override?: string): string {
  const raw = override?.trim() || process.env.SUPER_AGENT_HOME?.trim()
  const resolved = raw ? resolve(raw) : resolve(join(homedir(), '.local', 'state', 'super-agent'))
  assertIsolatedTestHomeAllowed(resolved)
  return resolved
}

export function resolveDefaultReleasesRoot(override?: string): string {
  const raw = override?.trim() || process.env.SUPER_AGENT_RELEASES_DIR?.trim()
  if (raw) return resolve(raw)
  return join(homedir(), '.local', 'share', 'super-agent')
}

const MAX_UNIX_SOCKET_BYTES = 80

export function resolveShortSocketDir(homeDir: string, override?: string): string {
  if (override?.trim()) return resolve(override.trim())
  const baseTmp = process.env.TMPDIR?.trim() || tmpdir() || '/tmp'
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const hash8 = createHash('sha256').update(homeDir).digest('hex').slice(0, 8)
  const candidate = join(baseTmp, `sa-${uid}-${hash8}`)
  const maxCandidateBytes = Math.max(
    Buffer.byteLength(join(candidate, 'events.sock'), 'utf8'),
    Buffer.byteLength(join(candidate, 'codex.sock'), 'utf8'),
  )
  if (maxCandidateBytes < MAX_UNIX_SOCKET_BYTES) return candidate
  return join('/tmp', `sa-${uid}-${hash8}`)
}

export function resolvePaths({
  homeDir,
  socketDir,
}: { homeDir?: string; socketDir?: string } = {}): SuperAgentPaths {
  const home = resolveSuperAgentHome(homeDir)
  const sock = resolveShortSocketDir(home, socketDir)
  return {
    homeDir: home,
    dbPath: join(home, 'state.sqlite'),
    authTokenPath: join(home, 'auth.token'),
    adminDir: join(home, 'admin'),
    adminTokenPath: join(home, 'admin', 'admin.token'),
    backupsDir: join(home, 'backups'),
    daemonInfoPath: join(home, 'daemon.json'),
    agyAppEndpointPath: join(home, 'agy-app-endpoint.json'),
    autoRoutePolicyPath: join(home, 'auto-route-policy.json'),
    workerSessionsPath: join(home, 'worker-sessions.json'),
    workerClaimsDir: join(home, 'worker-claims'),
    workerTokenDir: join(home, 'worker-tokens'),
    leaseDir: join(home, 'leases'),
    worktreeDir: join(home, 'worktrees'),
    logDir: join(home, 'logs'),
    socketDir: sock,
    emptyWorkspaceDir: join(sock, 'empty'),
    eventsSockPath: join(sock, 'events.sock'),
    codexSockPath: join(sock, 'codex.sock'),
  }
}

export function ensurePaths(paths: SuperAgentPaths): void {
  for (const dir of [
    paths.homeDir,
    paths.adminDir,
    paths.workerClaimsDir,
    paths.workerTokenDir,
    paths.leaseDir,
    paths.worktreeDir,
    paths.logDir,
    paths.socketDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  }
  mkdirSync(paths.emptyWorkspaceDir, { recursive: true, mode: 0o700 })
  chmodSync(paths.emptyWorkspaceDir, 0o555)
  for (const sockPath of [paths.eventsSockPath, paths.codexSockPath]) {
    if (Buffer.byteLength(sockPath, 'utf8') >= MAX_UNIX_SOCKET_BYTES) {
      throw new Error(`Unix Socket 路径须严格低于 ${MAX_UNIX_SOCKET_BYTES} 字节安全上限: ${sockPath}`)
    }
  }
}

function linkHostAgyOauthToken(cliDir: string): void {
  const hostToken = join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  if (!existsSync(hostToken)) return
  const targetToken = join(cliDir, 'antigravity-oauth-token')
  try {
    const stat = lstatSync(targetToken)
    if (stat.isSymbolicLink() && canonicalPath(targetToken) === canonicalPath(hostToken)) return
    unlinkSync(targetToken)
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  symlinkSync(hostToken, targetToken)
}

export function ensureIsolatedAgyGeminiDir(homeDir: string): string {
  const geminiDir = join(resolve(homeDir), 'agy-gemini')
  const configDir = join(geminiDir, 'config')
  const cliDir = join(geminiDir, 'antigravity-cli')
  const mcpConfigPath = join(configDir, 'mcp_config.json')
  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  mkdirSync(cliDir, { recursive: true, mode: 0o700 })
  linkHostAgyOauthToken(cliDir)
  const expected = '{"mcpServers":{}}\n'
  let needsWrite = true
  try {
    needsWrite = readFileSync(mcpConfigPath, 'utf8') !== expected
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (needsWrite) {
    writeFileSync(mcpConfigPath, expected, { mode: 0o600 })
    chmodSync(mcpConfigPath, 0o600)
  }
  sanitizeIsolatedAgyConfigJson(join(configDir, 'config.json'))
  return geminiDir
}

function sanitizeIsolatedAgyConfigJson(configPath: string): void {
  if (!existsSync(configPath)) return
  const prevConfig = readJsonRecordSafe(configPath)
  const prevUserSettings = typeof prevConfig.userSettings === 'object' && prevConfig.userSettings !== null && !Array.isArray(prevConfig.userSettings)
    ? (prevConfig.userSettings as Record<string, unknown>)
    : null
  if (!prevUserSettings) return
  let changed = false
  const nextUserSettings: Record<string, unknown> = { ...prevUserSettings }
  for (const field of ['orchestratorModel', 'orchestratorExecutorModel'] as const) {
    const val = nextUserSettings[field]
    if (typeof val === 'string' && val.trim() && !val.trim().startsWith('MODEL_')) {
      nextUserSettings[field] = 'MODEL_UNSPECIFIED'
      changed = true
    }
  }
  if (changed) {
    writeJsonAtomic600(configPath, {
      ...prevConfig,
      userSettings: nextUserSettings,
    })
  }
}

export function ensureIsolatedAgyWorkerGeminiDir(
  homeDir: string,
  assignmentId: string,
  generation: number,
  orchestrator: ResolvedOrchestratorSnapshot | null,
): string {
  const sharedGeminiDir = ensureIsolatedAgyGeminiDir(homeDir)
  const sharedBrainDir = join(sharedGeminiDir, 'antigravity-cli', 'brain')
  mkdirSync(sharedBrainDir, { recursive: true, mode: 0o700 })
  const safeId = assignmentId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'worker'
  const safeGen = Number.isSafeInteger(generation) && generation >= 0 ? generation : 0
  const workerGeminiDir = join(resolve(homeDir), 'agy-gemini-workers', `${safeId}-g${safeGen}`)
  const workerConfigDir = join(workerGeminiDir, 'config')
  const workerCliDir = join(workerGeminiDir, 'antigravity-cli')
  mkdirSync(workerConfigDir, { recursive: true, mode: 0o700 })
  mkdirSync(workerCliDir, { recursive: true, mode: 0o700 })
  linkHostAgyOauthToken(workerCliDir)
  const mcpConfigPath = join(workerConfigDir, 'mcp_config.json')
  const expectedMcp = '{"mcpServers":{}}\n'
  let needsMcpWrite = true
  try {
    needsMcpWrite = readFileSync(mcpConfigPath, 'utf8') !== expectedMcp
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (needsMcpWrite) {
    writeFileSync(mcpConfigPath, expectedMcp, { mode: 0o600 })
    chmodSync(mcpConfigPath, 0o600)
  }
  const workerBrainLink = join(workerCliDir, 'brain')
  let linkReady = false
  try {
    const stat = lstatSync(workerBrainLink)
    if (stat.isSymbolicLink()) {
      if (canonicalPath(workerBrainLink) === canonicalPath(sharedBrainDir)) {
        linkReady = true
      } else {
        unlinkSync(workerBrainLink)
      }
    } else {
      linkReady = true
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!linkReady) {
    symlinkSync(sharedBrainDir, workerBrainLink, 'dir')
  }
  syncIsolatedAgyOrchestratorSettings(workerGeminiDir, orchestrator)
  return workerGeminiDir
}

export function ensureIsolatedAgyWatchdogHome(homeDir: string): {
  readonly isolatedHome: string
  readonly brainDir: string
} {
  const isolatedHome = join(resolve(homeDir), 'agy-watchdog-home')
  const geminiDir = join(isolatedHome, '.gemini')
  const cliDir = join(geminiDir, 'antigravity-cli')
  const configDir = join(geminiDir, 'config')
  const brainDir = join(cliDir, 'brain')
  mkdirSync(cliDir, { recursive: true, mode: 0o700 })
  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  mkdirSync(brainDir, { recursive: true, mode: 0o700 })
  writeJsonAtomic600(join(configDir, 'mcp_config.json'), { mcpServers: {} })
  writeJsonAtomic600(join(configDir, 'hooks.json'), {})
  linkHostAgyOauthToken(cliDir)
  return { isolatedHome, brainDir }
}

function readJsonRecordSafe(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    return {}
  }
}

function writeJsonAtomic600(filePath: string, data: Record<string, unknown>): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const content = `${JSON.stringify(data, null, 2)}\n`
  let needsWrite = true
  try {
    needsWrite = readFileSync(filePath, 'utf8') !== content
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!needsWrite) return
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, content, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, filePath)
}

export function syncIsolatedAgyOrchestratorSettings(
  geminiDir: string,
  orchestrator: ResolvedOrchestratorSnapshot | null,
): void {
  const resolved = resolve(geminiDir)
  const cliDir = join(resolved, 'antigravity-cli')
  const settingsPath = join(cliDir, 'settings.json')
  const configDir = join(resolved, 'config')
  const configPath = join(configDir, 'config.json')
  const prevSettings = readJsonRecordSafe(settingsPath)
  const nextSettings: Record<string, unknown> = { ...prevSettings }
  const rawPlanner = orchestrator?.planner?.trim() || ''
  const rawExecutor = orchestrator?.executor?.trim() || ''
  const planner = rawPlanner && !rawPlanner.startsWith('MODEL_') ? rawPlanner : ''
  const executor = rawExecutor && !rawExecutor.startsWith('MODEL_') ? rawExecutor : ''
  if (orchestrator && (planner || executor)) {
    nextSettings.orchestrator = { planner, executor }
    writeJsonAtomic600(settingsPath, nextSettings)
  } else if ('orchestrator' in nextSettings) {
    delete nextSettings.orchestrator
    writeJsonAtomic600(settingsPath, nextSettings)
  }
  sanitizeIsolatedAgyConfigJson(configPath)
}

export function normalizeLoopbackLsBaseUrl(rawAddress: string): string {
  const trimmed = rawAddress.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Antigravity ConversationService 地址必须为本机环回地址')
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(trimmed)
  const withScheme = hasScheme ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error('Antigravity ConversationService 地址必须为本机环回地址')
  }
  const host = parsed.hostname.toLowerCase()
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  const portOk = parsed.port === '' || (
    /^\d+$/.test(parsed.port)
    && Number(parsed.port) >= 1
    && Number(parsed.port) <= 65535
  )
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !isLoopback
    || !portOk
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('Antigravity ConversationService 地址必须为本机环回地址')
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return cleanPath ? `${parsed.origin}${cleanPath}` : parsed.origin
}

export function isLoopbackLsAddress(rawAddress: string): boolean {
  try {
    normalizeLoopbackLsBaseUrl(rawAddress)
    return true
  } catch {
    return false
  }
}

function normalizeProjectWorkspacePath(rawWorkspace: string): string {
  const trimmed = rawWorkspace.trim()
  try {
    return realpathSync(trimmed)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return resolve(trimmed)
  }
}

export function loadAgyAppEndpointInfo(endpointPath: string): AgyAppEndpointInfo | null {
  let raw: string
  try {
    raw = readFileSync(endpointPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  const address = typeof obj.address === 'string' ? obj.address.trim() : ''
  const csrfToken = typeof obj.csrfToken === 'string' ? obj.csrfToken.trim() : ''
  if (!address || !csrfToken || !isLoopbackLsAddress(address)) return null
  let projects: Record<string, string> | undefined
  if (typeof obj.projects === 'object' && obj.projects !== null && !Array.isArray(obj.projects)) {
    const entries: Record<string, string> = {}
    for (const [k, v] of Object.entries(obj.projects as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim() && k.trim() && !isNoWorkspace(k.trim())) {
        entries[k.trim()] = v.trim()
      }
    }
    if (Object.keys(entries).length > 0) projects = entries
  }
  const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt.trim()
    ? obj.updatedAt.trim()
    : new Date(0).toISOString()
  return {
    address,
    csrfToken,
    ...(projects ? { projects } : {}),
    updatedAt,
  }
}

export function saveAgyAppEndpointInfo(
  endpointPath: string,
  update: { address: string; csrfToken: string; workspaceDir?: string; projectId?: string },
): void {
  const normalizedAddress = normalizeLoopbackLsBaseUrl(update.address)
  const csrfToken = update.csrfToken.trim()
  if (!csrfToken) {
    throw new Error('Antigravity ConversationService CSRF Token 不能为空')
  }
  const existing = loadAgyAppEndpointInfo(endpointPath)
  const projects: Record<string, string> = { ...(existing?.projects ?? {}) }
  const rawWorkspace = update.workspaceDir?.trim()
  const rawProjectId = update.projectId?.trim()
  if (rawWorkspace && !isNoWorkspace(rawWorkspace) && rawProjectId) {
    projects[normalizeProjectWorkspacePath(rawWorkspace)] = rawProjectId
  }
  const record: AgyAppEndpointInfo = {
    address: normalizedAddress,
    csrfToken,
    ...(Object.keys(projects).length > 0 ? { projects } : {}),
    updatedAt: new Date().toISOString(),
  }
  mkdirSync(dirname(endpointPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${endpointPath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, endpointPath)
}

export function loadOrCreateAuthToken(authTokenPath: string): string {
  try {
    const existing = readFileSync(authTokenPath, 'utf8').trim()
    if (existing.length >= 16) return existing
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const token = randomBytes(32).toString('hex')
  mkdirSync(dirname(authTokenPath), { recursive: true, mode: 0o700 })
  writeFileSync(authTokenPath, `${token}\n`, { mode: 0o600 })
  chmodSync(authTokenPath, 0o600)
  return token
}

export function loadOrCreateAdminToken(adminTokenPath: string, disallowToken?: string): string {
  try {
    const existing = readFileSync(adminTokenPath, 'utf8').trim()
    if (existing.length >= 32 && (!disallowToken || existing !== disallowToken)) {
      chmodSync(dirname(adminTokenPath), 0o700)
      chmodSync(adminTokenPath, 0o600)
      return existing
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  let token = randomBytes(32).toString('hex')
  while (disallowToken && token === disallowToken) {
    token = randomBytes(32).toString('hex')
  }
  const dir = dirname(adminTokenPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const tmpPath = `${adminTokenPath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${token}\n`, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, adminTokenPath)
  chmodSync(adminTokenPath, 0o600)
  return token
}

function writePrivateJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, filePath)
}

export function loadAutoRoutePolicyFile(policyPath: string): AutoRoutePolicy {
  try {
    const raw = readFileSync(policyPath, 'utf8')
    return parseAutoRoutePolicy(JSON.parse(raw))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_AUTO_ROUTE_POLICY
    if (error instanceof SyntaxError) return DEFAULT_AUTO_ROUTE_POLICY
    throw error
  }
}

export function saveAutoRoutePolicyFile(policyPath: string, policy: AutoRoutePolicy): void {
  writePrivateJsonAtomic(policyPath, policy)
}

export function saveWorkerSessionsFile(filePath: string, hostSessionIds: readonly string[]): void {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const id of hostSessionIds) {
    const trimmed = id.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    unique.push(trimmed)
    if (unique.length >= 5000) break
  }
  writePrivateJsonAtomic(filePath, {
    sessionIds: unique,
    updatedAt: new Date().toISOString(),
  })
}

export interface ReleaseMeta {
  readonly gitSha: string
  readonly fullSha?: string
  readonly deployedAt?: string
  readonly sourceRepoDir?: string
  readonly releaseDir?: string
}

export function readReleaseMeta(releaseDir?: string): ReleaseMeta | null {
  const cwd = releaseDir?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const metaPath = join(cwd, '.release-meta.json')
  try {
    if (!existsSync(metaPath)) return null
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    const gitSha = typeof parsed.gitSha === 'string' && parsed.gitSha.trim() ? parsed.gitSha.trim() : ''
    if (!gitSha) return null
    return {
      gitSha,
      ...(typeof parsed.fullSha === 'string' && parsed.fullSha.trim() ? { fullSha: parsed.fullSha.trim() } : {}),
      ...(typeof parsed.deployedAt === 'string' && parsed.deployedAt.trim() ? { deployedAt: parsed.deployedAt.trim() } : {}),
      ...(typeof parsed.sourceRepoDir === 'string' && parsed.sourceRepoDir.trim() ? { sourceRepoDir: parsed.sourceRepoDir.trim() } : {}),
      ...(typeof parsed.releaseDir === 'string' && parsed.releaseDir.trim() ? { releaseDir: parsed.releaseDir.trim() } : {}),
    }
  } catch {
    return null
  }
}

export interface DaemonBuildInfo {
  readonly gitSha: string | null
  readonly startedAt: string
  readonly toolCount: number
  readonly toolNamesDigest: string
  readonly releaseDir?: string | null
  readonly sourceRepoDir?: string | null
}

export function resolveRepoGitSha(repoDir?: string): string | null {
  const cwd = repoDir?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), '..')
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).trim()
    if (out) return out
  } catch {}
  return readReleaseMeta(cwd)?.gitSha ?? null
}

export function computeDaemonBuildInfo(
  toolNames: readonly string[],
  startedAt: string,
  repoDir?: string,
): DaemonBuildInfo {
  const sorted = [...toolNames].sort()
  const toolNamesDigest = createHash('sha256').update(sorted.join('\n')).digest('hex').slice(0, 12)
  const meta = readReleaseMeta(repoDir)
  const releaseDir = process.env.SUPER_AGENT_RELEASE_DIR?.trim() || meta?.releaseDir || null
  const sourceRepoDir = process.env.SUPER_AGENT_SOURCE_REPO?.trim() || meta?.sourceRepoDir || null
  return {
    gitSha: resolveRepoGitSha(repoDir),
    startedAt,
    toolCount: sorted.length,
    toolNamesDigest,
    releaseDir,
    sourceRepoDir,
  }
}

export function resolveWorkerBrainTarget(workerGeminiDir: string, homeDir: string): string {
  const brainLink = join(workerGeminiDir, 'antigravity-cli', 'brain')
  try { return realpathSync(brainLink) } catch { return join(homeDir, 'agy-gemini', 'antigravity-cli', 'brain') }
}
