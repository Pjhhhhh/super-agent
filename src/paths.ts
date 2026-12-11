/** @author Pjh 解析 $SUPER_AGENT_HOME、本机凭证与短路径 SUN_LEN 安全 Unix Socket 目录。 */
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export interface SuperAgentPaths {
  readonly homeDir: string
  readonly dbPath: string
  readonly authTokenPath: string
  readonly daemonInfoPath: string
  readonly workerTokenDir: string
  readonly leaseDir: string
  readonly worktreeDir: string
  readonly logDir: string
  readonly socketDir: string
  readonly eventsSockPath: string
  readonly codexSockPath: string
}

export function resolveSuperAgentHome(override?: string): string {
  const raw = override?.trim() || process.env.SUPER_AGENT_HOME?.trim()
  if (raw) return resolve(raw)
  return join(homedir(), '.local', 'state', 'super-agent')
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
    daemonInfoPath: join(home, 'daemon.json'),
    workerTokenDir: join(home, 'worker-tokens'),
    leaseDir: join(home, 'leases'),
    worktreeDir: join(home, 'worktrees'),
    logDir: join(home, 'logs'),
    socketDir: sock,
    eventsSockPath: join(sock, 'events.sock'),
    codexSockPath: join(sock, 'codex.sock'),
  }
}

export function ensurePaths(paths: SuperAgentPaths): void {
  for (const dir of [
    paths.homeDir,
    paths.workerTokenDir,
    paths.leaseDir,
    paths.worktreeDir,
    paths.logDir,
    paths.socketDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  }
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
