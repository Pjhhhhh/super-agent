import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { detectAgyHookSurface, extractAgyHookWorkspaces } from '../adapters/agy-host.ts'
import {
  type AutoRoutePolicy,
  DIRECT_TURN_TTL_MS,
  type DaemonInfo,
  type DaemonState,
  type EffectiveMode,
  type HookArgs,
  type HookHost,
  type HookInput,
  isRecord,
  MAX_UNIX_SOCKET_BYTES,
  MAX_VALID_PID,
  NO_WORKSPACE,
  type SessionEffectiveModeResult,
  type SessionModeOverride,
  type SessionRouteRecord,
  type SurfaceName,
  toOverrideMode,
  VALID_SURFACES,
  WORKER_MARKERS,
} from './types.ts'

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function safeWriteAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, filePath)
}

function directTurnPath(homeDir: string, sessionId: string): string | null {
  if (!sessionId) return null
  return join(homeDir, 'direct-turns', `${sha256Hex(sessionId)}.json`)
}

export function grantDirectTurn(homeDir: string, sessionId: string): void {
  const file = directTurnPath(homeDir, sessionId)
  if (!file) return
  const now = Date.now()
  safeWriteAtomic(file, {
    sessionId,
    grantedAt: now,
    expiresAt: now + DIRECT_TURN_TTL_MS,
  })
}

export function hasActiveDirectTurn(homeDir: string, sessionId: string): boolean {
  const file = directTurnPath(homeDir, sessionId)
  if (!file || !existsSync(file)) return false
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (isRecord(raw) && typeof raw.expiresAt === 'number' && raw.expiresAt > Date.now()) {
      return true
    }
  } catch {}
  try { unlinkSync(file) } catch {}
  return false
}

export function revokeDirectTurn(homeDir: string, sessionId: string): void {
  const file = directTurnPath(homeDir, sessionId)
  if (!file) return
  try { unlinkSync(file) } catch {}
}

export function isBackgroundEnv(): boolean {
  return process.env.SA_WORKER_HOST === '1'
    || process.env.SA_RESIDENT_ROUTER_SELF === '1'
    || Boolean(process.env.SA_ASSIGNMENT_ID?.trim())
    || Boolean(process.env.SA_TICKET_ID?.trim())
}

export function parseArgs(argv: readonly string[]): HookArgs {
  let host = ''
  let event = ''
  let homeDir = ''
  let surface = ''
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--host' && argv[i + 1]) host = argv[++i].trim()
    else if (a.startsWith('--host=')) host = a.slice(7).trim()
    else if (a === '--event' && argv[i + 1]) event = argv[++i].trim()
    else if (a.startsWith('--event=')) event = a.slice(8).trim()
    else if (a === '--home' && argv[i + 1]) homeDir = argv[++i].trim()
    else if (a.startsWith('--home=')) homeDir = a.slice(7).trim()
    else if (a === '--surface' && argv[i + 1]) surface = argv[++i].trim().toLowerCase()
    else if (a.startsWith('--surface=')) surface = a.slice(10).trim().toLowerCase()
  }
  if (!surface && !isBackgroundEnv()) {
    const envSurface = process.env.SA_SURFACE?.trim().toLowerCase() ?? ''
    if (VALID_SURFACES.has(envSurface)) surface = envSurface
  }
  return { host, event, homeDir, surface }
}

export function readHookStdin(): Promise<string> {
  return new Promise(resolveInput => {
    let data = ''
    let done = false
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    let maxTimer: ReturnType<typeof setTimeout> | null = null
    const finish = (): void => {
      if (done) return
      done = true
      if (idleTimer) clearTimeout(idleTimer)
      if (maxTimer) clearTimeout(maxTimer)
      resolveInput(data)
    }
    const armIdle = (): void => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(finish, 900)
    }
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => {
      data += String(chunk)
      armIdle()
    })
    process.stdin.on('end', finish)
    process.stdin.on('error', finish)
    armIdle()
    maxTimer = setTimeout(finish, 5000)
  })
}

export function resolveHomeDir(override: string): string {
  const officialHome = resolve(join(homedir(), '.local', 'state', 'super-agent'))
  const target = resolve(override || process.env.SUPER_AGENT_HOME?.trim() || officialHome)
  const realOfficialHome = process.env.SA_REAL_OFFICIAL_HOME?.trim()
  if (process.env.SA_ISOLATED_TEST === '1' && (target === officialHome || (realOfficialHome && target === resolve(realOfficialHome)))) {
    throw new Error('隔离测试禁止访问正式 SUPER_AGENT_HOME')
  }
  return target
}

export function resolveSocketDir(homeDir: string): string {
  const baseTmp = process.env.TMPDIR?.trim() || tmpdir() || '/tmp'
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const hash8 = createHash('sha256').update(homeDir).digest('hex').slice(0, 8)
  const candidate = join(baseTmp, `sa-${uid}-${hash8}`)
  const maxBytes = Math.max(
    Buffer.byteLength(join(candidate, 'events.sock'), 'utf8'),
    Buffer.byteLength(join(candidate, 'codex.sock'), 'utf8'),
  )
  return maxBytes < MAX_UNIX_SOCKET_BYTES ? candidate : join('/tmp', `sa-${uid}-${hash8}`)
}

export function detectSurface(host: HookHost, input: HookInput): SurfaceName {
  if (host === 'codex') return 'codex-cli'
  return detectAgyHookSurface(input)
}

export function extractSessionId(host: HookHost, input: HookInput): string {
  const wrapperSessionId = !isBackgroundEnv() ? (process.env.SA_WRAPPER_CLIENT_SESSION_ID?.trim() ?? '') : ''
  const raw = wrapperSessionId || (host === 'codex'
    ? (input.session_id ?? input.sessionId ?? input.thread_id ?? process.env.CODEX_THREAD_ID ?? '')
    : (input.conversationId ?? input.session_id ?? input.sessionId ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? ''))
  return typeof raw === 'string' ? raw.trim() : ''
}

export function extractWorkspaces(host: HookHost, input: HookInput): string[] {
  const norm = (p: string): string => {
    const abs = resolve(p)
    try { return realpathSync(abs) } catch { return abs }
  }
  if (host === 'agy') {
    const physical = extractAgyHookWorkspaces(input, norm)
    return physical.length === 0 ? [NO_WORKSPACE] : physical
  }
  const c = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : process.cwd()
  return [norm(c)]
}

function readTranscriptHead(transcriptPath: string): string {
  if (!transcriptPath || !existsSync(transcriptPath)) return ''
  try {
    const fd = openSync(transcriptPath, 'r')
    try {
      const buf = Buffer.allocUnsafe(4096)
      const n = readSync(fd, buf, 0, 4096, 0)
      return buf.subarray(0, n).toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}

export function isKnownWorkerSession(
  homeDir: string,
  sessionId: string,
  input: HookInput,
  promptText: string,
): boolean {
  if (process.env.SA_WORKER_HOST === '1' || process.env.SA_ASSIGNMENT_ID?.trim() || process.env.SA_TICKET_ID?.trim()) {
    return true
  }
  if (promptText && WORKER_MARKERS.some(m => promptText.includes(m))) {
    if (sessionId) {
      try {
        safeWriteAtomic(join(homeDir, 'worker-claims', `${sha256Hex(sessionId)}.json`), {
          sessionId,
          claimedAt: new Date().toISOString(),
        })
      } catch {}
    }
    return true
  }
  if (sessionId) {
    try {
      if (existsSync(join(homeDir, 'worker-claims', `${sha256Hex(sessionId)}.json`))) return true
    } catch {}
    try {
      const wsFile = join(homeDir, 'worker-sessions.json')
      if (existsSync(wsFile)) {
        const parsed: unknown = JSON.parse(readFileSync(wsFile, 'utf8'))
        if (isRecord(parsed) && Array.isArray(parsed.sessionIds) && parsed.sessionIds.includes(sessionId)) return true
      }
    } catch {}
  }
  const tp = typeof input.transcriptPath === 'string'
    ? input.transcriptPath
    : (typeof input.transcript_path === 'string' ? input.transcript_path : '')
  if (tp) {
    const head = readTranscriptHead(tp)
    if (WORKER_MARKERS.some(m => head.includes(m))) {
      if (sessionId) {
        try {
          safeWriteAtomic(join(homeDir, 'worker-claims', `${sha256Hex(sessionId)}.json`), {
            sessionId,
            claimedAt: new Date().toISOString(),
          })
        } catch {}
      }
      return true
    }
  }
  return false
}

export function loadPolicy(homeDir: string): AutoRoutePolicy {
  const def: AutoRoutePolicy = {
    version: 1,
    defaultMode: 'passthrough',
    surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
    updatedAt: '1970-01-01T00:00:00.000Z',
  }
  try {
    const p = join(homeDir, 'auto-route-policy.json')
    if (!existsSync(p)) return def
    const parsed: unknown = JSON.parse(readFileSync(p, 'utf8'))
    if (!isRecord(parsed)) return def
    const surfaces = isRecord(parsed.surfaces) ? parsed.surfaces : {}
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      defaultMode: parsed.defaultMode === 'auto-route' ? 'auto-route' : 'passthrough',
      surfaces: {
        'agy-app': toOverrideMode(surfaces['agy-app']),
        'agy-cli': toOverrideMode(surfaces['agy-cli']),
        'codex-cli': toOverrideMode(surfaces['codex-cli']),
      },
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : def.updatedAt,
    }
  } catch {
    return def
  }
}

export function resolveEffectiveMode(policy: AutoRoutePolicy, surface: SurfaceName): EffectiveMode {
  const override = policy.surfaces[surface] ?? 'inherit'
  return override === 'inherit' ? policy.defaultMode : override
}

function sessionModePath(homeDir: string, sessionId: string): string | null {
  if (!sessionId) return null
  return join(homeDir, 'session-modes', `${sha256Hex(sessionId)}.json`)
}

export function readSessionRouteRecord(homeDir: string, sessionId: string): SessionRouteRecord | null {
  const file = sessionModePath(homeDir, sessionId)
  if (!file || !existsSync(file)) return null
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isRecord(raw)) return null
    return {
      sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : sessionId,
      mode: toOverrideMode(raw.mode),
      autoRoutedOnce: raw.autoRoutedOnce === true,
      nativeExempt: raw.nativeExempt === true,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '1970-01-01T00:00:00.000Z',
    }
  } catch {
    return null
  }
}

export function writeSessionRouteRecord(
  homeDir: string,
  sessionId: string,
  patch: {
    readonly mode?: SessionModeOverride
    readonly autoRoutedOnce?: boolean
    readonly nativeExempt?: boolean
  },
): SessionRouteRecord | null {
  const file = sessionModePath(homeDir, sessionId)
  if (!file) return null
  const prev = readSessionRouteRecord(homeDir, sessionId)
  const next: SessionRouteRecord = {
    sessionId,
    mode: patch.mode ?? prev?.mode ?? 'inherit',
    autoRoutedOnce: patch.autoRoutedOnce ?? prev?.autoRoutedOnce ?? false,
    nativeExempt: patch.nativeExempt ?? prev?.nativeExempt ?? false,
    updatedAt: new Date().toISOString(),
  }
  try {
    safeWriteAtomic(file, next)
  } catch {}
  return next
}

export function markSessionAutoRouted(homeDir: string, sessionId: string): void {
  if (!sessionId) return
  const prev = readSessionRouteRecord(homeDir, sessionId)
  if (prev?.autoRoutedOnce && !prev.nativeExempt) return
  writeSessionRouteRecord(homeDir, sessionId, { autoRoutedOnce: true, nativeExempt: false })
}

export function resolveSessionEffectiveMode(params: {
  readonly homeDir: string
  readonly surface: SurfaceName
  readonly sessionId: string
  readonly policy: AutoRoutePolicy
  readonly hasHandledTriggers?: boolean
  readonly hasNativeModelReply?: boolean
  readonly persistNativeExempt?: boolean
}): SessionEffectiveModeResult {
  const surfaceMode = resolveEffectiveMode(params.policy, params.surface)
  if (!params.sessionId) {
    return { surfaceMode, sessionMode: 'inherit', effectiveMode: surfaceMode, nativeExempt: false, autoRoutedOnce: false }
  }
  const record = readSessionRouteRecord(params.homeDir, params.sessionId)
  const sessionMode: SessionModeOverride = record?.mode ?? 'inherit'
  const autoRoutedOnce = Boolean(record?.autoRoutedOnce) || Boolean(params.hasHandledTriggers)
  if (sessionMode === 'passthrough' || sessionMode === 'auto-route') {
    return { surfaceMode, sessionMode, effectiveMode: sessionMode, nativeExempt: false, autoRoutedOnce }
  }
  if (surfaceMode === 'auto-route' && !autoRoutedOnce && (record?.nativeExempt || params.hasNativeModelReply)) {
    if (!record?.nativeExempt && params.persistNativeExempt !== false) {
      writeSessionRouteRecord(params.homeDir, params.sessionId, {
        mode: 'inherit',
        autoRoutedOnce: false,
        nativeExempt: true,
      })
    }
    return { surfaceMode, sessionMode, effectiveMode: 'passthrough', nativeExempt: true, autoRoutedOnce: false }
  }
  const nativeExempt = Boolean(surfaceMode === 'passthrough' && !autoRoutedOnce && record?.nativeExempt)
  return { surfaceMode, sessionMode, effectiveMode: surfaceMode, nativeExempt, autoRoutedOnce }
}

export function formatSessionRouteLabel(route: SessionEffectiveModeResult): string {
  if (route.nativeExempt) return 'passthrough（native-exempt，既有原生会话免拦截）'
  if (route.sessionMode !== 'inherit') return `${route.effectiveMode}（override=${route.sessionMode}）`
  return `${route.effectiveMode}（inherit）`
}

function parseStrictIntHook(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
  return Number.NaN
}

function getErrnoCode(err: unknown): string {
  return isRecord(err) && typeof err.code === 'string' ? err.code : ''
}

function probePidStateHook(pid: number): 'alive' | 'not_found' | 'unknown' {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_VALID_PID) return 'unknown'
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'EPERM') return 'alive'
    if (code === 'ESRCH') return 'not_found'
    return 'unknown'
  }
}

export function inspectDaemonState(homeDir: string): DaemonState {
  const daemonPath = join(homeDir, 'daemon.json')
  const tokenPath = join(homeDir, 'auth.token')
  if (!existsSync(daemonPath)) {
    return { state: 'confirmed_offline' }
  }
  let info: unknown
  try {
    info = JSON.parse(readFileSync(daemonPath, 'utf8'))
  } catch {
    return { state: 'unknown', reason: 'daemon.json 解析失败' }
  }
  if (!isRecord(info)) {
    return { state: 'unknown', reason: 'daemon.json 格式无效' }
  }
  const pid = parseStrictIntHook(info.pid)
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_VALID_PID) {
    return { state: 'unknown', reason: 'daemon.json 中的 pid 无效或超出有效范围' }
  }
  const pidState = probePidStateHook(pid)
  if (pidState === 'not_found') {
    return { state: 'confirmed_offline' }
  }
  if (pidState !== 'alive') {
    return { state: 'unknown', reason: `无法确认 Coordinator 进程（PID ${pid}）状态` }
  }
  const port = parseStrictIntHook(info.port)
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    return { state: 'unknown', reason: `Coordinator 进程存活（PID ${pid}）但端口无效` }
  }
  if (!existsSync(tokenPath)) {
    return { state: 'unknown', reason: `Coordinator 进程存活（PID ${pid}）但缺少 auth.token` }
  }
  let authToken = ''
  try {
    authToken = readFileSync(tokenPath, 'utf8').trim()
  } catch {
    return { state: 'unknown', reason: `Coordinator 进程存活（PID ${pid}）但无法读取 auth.token` }
  }
  if (!authToken) {
    return { state: 'unknown', reason: `Coordinator 进程存活（PID ${pid}）但 auth.token 为空` }
  }
  return { state: 'online', pid, port, authToken }
}

export function readLiveDaemon(homeDir: string): DaemonInfo | null {
  try {
    const daemonPath = join(homeDir, 'daemon.json')
    const tokenPath = join(homeDir, 'auth.token')
    if (!existsSync(daemonPath) || !existsSync(tokenPath)) return null
    const info: unknown = JSON.parse(readFileSync(daemonPath, 'utf8'))
    if (!isRecord(info)) return null
    const pid = parseStrictIntHook(info.pid)
    const port = parseStrictIntHook(info.port)
    if (
      !Number.isSafeInteger(pid)
      || pid < 1
      || pid > MAX_VALID_PID
      || !Number.isSafeInteger(port)
      || port <= 0
      || port > 65535
    ) {
      return null
    }
    if (probePidStateHook(pid) !== 'alive') return null
    const sockDir = typeof info.socketDir === 'string' && info.socketDir.trim()
      ? info.socketDir.trim()
      : resolveSocketDir(homeDir)
    if (!existsSync(join(sockDir, 'events.sock'))) return null
    const authToken = readFileSync(tokenPath, 'utf8').trim()
    if (!authToken) return null
    return { pid, port, authToken }
  } catch {
    return null
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return getErrnoCode(err) === 'EPERM'
  }
}

export function collectAncestorPids(maxHops = 6): Set<number> {
  const pids = new Set<number>([process.pid])
  let cur = process.ppid
  for (let i = 0; i < maxHops && Number.isSafeInteger(cur) && cur > 1; i++) {
    if (pids.has(cur)) break
    pids.add(cur)
    try {
      const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(cur)], { encoding: 'utf8', timeout: 150 }).trim()
      const next = Number(out)
      if (!Number.isSafeInteger(next) || next <= 1) break
      cur = next
    } catch {
      break
    }
  }
  return pids
}
