/** @author Pjh */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_AUTO_ROUTE_POLICY,
  parseAutoRoutePolicy,
  type AutoRoutePolicy,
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
