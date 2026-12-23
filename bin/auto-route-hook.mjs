#!/usr/bin/env node
/** @author Pjh */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIRECT_TURN_TTL_MS = 5 * 60 * 1000

function directTurnPath(homeDir, sessionId) {
  if (!sessionId) return null
  return join(homeDir, 'direct-turns', `${sha256Hex(sessionId)}.json`)
}

function grantDirectTurn(homeDir, sessionId) {
  const file = directTurnPath(homeDir, sessionId)
  if (!file) return
  const now = Date.now()
  safeWriteAtomic(file, {
    sessionId,
    grantedAt: now,
    expiresAt: now + DIRECT_TURN_TTL_MS,
  })
}

function hasActiveDirectTurn(homeDir, sessionId) {
  const file = directTurnPath(homeDir, sessionId)
  if (!file || !existsSync(file)) return false
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof raw?.expiresAt === 'number' && raw.expiresAt > Date.now()) {
      return true
    }
  } catch {}
  try { unlinkSync(file) } catch {}
  return false
}

function revokeDirectTurn(homeDir, sessionId) {
  const file = directTurnPath(homeDir, sessionId)
  if (!file) return
  try { unlinkSync(file) } catch {}
}

const VALID_SURFACES = new Set(['agy-app', 'agy-cli', 'codex-cli'])
const NO_WORKSPACE = 'sa:no-workspace'
const MAX_UNIX_SOCKET_BYTES = 80
const WORKER_MARKERS = ['[Super Agent Worker Assignment]', '[Super Agent Worker 契约]', '[Super Agent Incremental Input]']
const AWAIT_OUTBOX_VALUE_FLAGS = new Set(['--session', '--surface', '--home', '--workspace', '--ticket', '--timeout'])
const AWAIT_OUTBOX_BOOL_FLAGS = new Set(['--no-workspace'])
const STATUS_VALUE_FLAGS = new Set(['--home', '--settings', '--workspace', '--surface'])
const STATUS_BOOL_FLAGS = new Set(['--no-workspace', '--all', '--include-archived'])
const READ_VALUE_FLAGS = new Set(['--home', '--settings', '--offset', '--limit'])
const POLICY_READ_VALUE_FLAGS = new Set(['--home', '--settings'])
const WATCHDOG_READ_VALUE_FLAGS = new Set(['--home', '--settings', '--explain'])
const WATCHDOG_READ_BOOL_FLAGS = new Set(['--policy-history'])
const WORKER_FORBIDDEN_SA_SUBCOMMANDS = new Set([
  'cancel', 'pause', 'resume', 'on', 'off', 'policy', 'inbox', 'takeover', 'trial',
  'daemon', 'install-hooks', 'install-launchd', 'exchange', 'submit', 'follow', 'approve',
  'spawn-subtask', 'subscribe', 'unsubscribe', 'event', 'poll-sources', 'watchdog', 'preauth', 'a2a',
  'backup',
])
const RECURSIVE_SHELL_COMMANDS = new Set([
  'rg', 'grep', 'egrep', 'fgrep', 'find', 'fd', 'ag', 'ack', 'tree', 'tar', 'zip', 'rsync', 'du', 'cp',
])
const SEARCH_PATTERN_COMMANDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack'])
const SEARCH_VALUE_FLAGS = new Set([
  '-e', '-f', '-m', '-A', '-B', '-C', '-g', '-t', '-T', '-j', '-M',
  '--regexp', '--file', '--glob', '--type', '--type-not', '--max-count', '--max-depth',
  '--after-context', '--before-context', '--context', '--exclude', '--include', '--exclude-dir',
])
const ALLOWED_AWAIT_OUTBOX_ENV_NAMES = new Set(['SUPER_AGENT_HOME', 'SA_DISABLE_NOTIFICATIONS'])
const DANGEROUS_ENV_NAME = /^(?:PATH|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|IFS|LD_.*|DYLD_.*)$/
const TRUSTED_CLI_SCRIPT = (() => {
  const raw = fileURLToPath(new URL('./super-agent.mjs', import.meta.url))
  try { return realpathSync(raw) } catch { return resolve(raw) }
})()
const TRUSTED_CLI_TS = (() => {
  const raw = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
  try { return realpathSync(raw) } catch { return resolve(raw) }
})()
const TRUSTED_NODE_PATH = resolve(process.execPath)
const TRUSTED_NODE_BIN = (() => {
  try { return realpathSync(TRUSTED_NODE_PATH) } catch { return TRUSTED_NODE_PATH }
})()

const FILE_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'delete_file',
  'move_file',
  'replace',
  'Write',
  'Edit',
  'MultiEdit',
  'ApplyPatch',
  'apply_patch',
  'NotebookEdit',
])
const SHELL_TOOLS = new Set(['run_command', 'Bash', 'exec_command', 'shell', 'shell_command'])
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'branch', 'ls-files', 'remote', 'describe', 'tag',
])
const SAFE_READ_COMMANDS = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'which', 'command', 'echo', 'printf',
  'true', 'false', 'test', '[', 'stat', 'readlink', 'realpath', 'basename', 'dirname',
])

function isBackgroundEnv() {
  return process.env.SA_WORKER_HOST === '1'
    || process.env.SA_RESIDENT_ROUTER_SELF === '1'
    || Boolean(process.env.SA_ASSIGNMENT_ID?.trim())
    || Boolean(process.env.SA_TICKET_ID?.trim())
}

function parseArgs(argv) {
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

function resolveHomeDir(override) {
  const officialHome = resolve(join(homedir(), '.local', 'state', 'super-agent'))
  const target = resolve(override || process.env.SUPER_AGENT_HOME?.trim() || officialHome)
  if (process.env.SA_ISOLATED_TEST === '1' && target === officialHome) {
    throw new Error('隔离测试禁止访问正式 SUPER_AGENT_HOME')
  }
  return target
}

function resolveSocketDir(homeDir) {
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

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function safeWriteAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, filePath)
}

function detectSurface(host, input) {
  if (host === 'codex') return 'codex-cli'
  const tp = typeof input.transcriptPath === 'string' ? input.transcriptPath.replaceAll('\\', '/') : ''
  const ad = typeof input.artifactDirectoryPath === 'string' ? input.artifactDirectoryPath.replaceAll('\\', '/') : ''
  const combined = `${tp}\0${ad}`
  if (combined.includes('/antigravity-cli/') || combined.includes('/antigravity-cli')) return 'agy-cli'
  if (combined.includes('/antigravity/') || combined.includes('/antigravity')) return 'agy-app'
  const appDataDir = typeof input.appDataDir === 'string' ? input.appDataDir.trim() : ''
  if (appDataDir === 'antigravity-cli') return 'agy-cli'
  if (appDataDir === 'antigravity') return 'agy-app'
  if (process.env.ANTIGRAVITY_LS_ADDRESS?.trim() && !process.env.TERM_PROGRAM?.trim()) return 'agy-app'
  return 'agy-cli'
}

function extractSessionId(host, input) {
  const wrapperSessionId = !isBackgroundEnv() ? (process.env.SA_WRAPPER_CLIENT_SESSION_ID?.trim() ?? '') : ''
  const raw = wrapperSessionId || (host === 'codex'
    ? (input.session_id ?? input.sessionId ?? input.thread_id ?? process.env.CODEX_THREAD_ID ?? '')
    : (input.conversationId ?? input.session_id ?? input.sessionId ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? ''))
  return typeof raw === 'string' ? raw.trim() : ''
}

function extractWorkspaces(host, input) {
  const norm = p => {
    const abs = resolve(p)
    try { return realpathSync(abs) } catch { return abs }
  }
  if (host === 'agy') {
    if (Array.isArray(input.workspacePaths)) {
      const seen = new Set()
      const physical = []
      for (const item of input.workspacePaths) {
        if (typeof item !== 'string' || !item.trim()) continue
        const trimmed = item.trim()
        if (trimmed === NO_WORKSPACE) continue
        const normalized = norm(trimmed)
        if (!seen.has(normalized)) {
          seen.add(normalized)
          physical.push(normalized)
        }
      }
      return physical.length === 0 ? [NO_WORKSPACE] : physical
    }
    return [NO_WORKSPACE]
  }
  const c = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : process.cwd()
  return [norm(c)]
}

function readTranscriptHead(transcriptPath) {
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

function isKnownWorkerSession(homeDir, sessionId, input, promptText) {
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
        const parsed = JSON.parse(readFileSync(wsFile, 'utf8'))
        if (Array.isArray(parsed?.sessionIds) && parsed.sessionIds.includes(sessionId)) return true
      }
    } catch {}
  }
  const tp = typeof input.transcriptPath === 'string' ? input.transcriptPath : (typeof input.transcript_path === 'string' ? input.transcript_path : '')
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

function loadPolicy(homeDir) {
  const def = {
    version: 1,
    defaultMode: 'passthrough',
    surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
    updatedAt: '1970-01-01T00:00:00.000Z',
  }
  try {
    const p = join(homeDir, 'auto-route-policy.json')
    if (!existsSync(p)) return def
    const parsed = JSON.parse(readFileSync(p, 'utf8'))
    return {
      version: typeof parsed?.version === 'number' ? parsed.version : 1,
      defaultMode: parsed?.defaultMode === 'auto-route' ? 'auto-route' : 'passthrough',
      surfaces: {
        'agy-app': ['inherit', 'auto-route', 'passthrough'].includes(parsed?.surfaces?.['agy-app']) ? parsed.surfaces['agy-app'] : 'inherit',
        'agy-cli': ['inherit', 'auto-route', 'passthrough'].includes(parsed?.surfaces?.['agy-cli']) ? parsed.surfaces['agy-cli'] : 'inherit',
        'codex-cli': ['inherit', 'auto-route', 'passthrough'].includes(parsed?.surfaces?.['codex-cli']) ? parsed.surfaces['codex-cli'] : 'inherit',
      },
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : def.updatedAt,
    }
  } catch {
    return def
  }
}

function resolveEffectiveMode(policy, surface) {
  const override = policy.surfaces?.[surface] ?? 'inherit'
  return override === 'inherit' ? policy.defaultMode : override
}

const MAX_VALID_PID = 2_147_483_647

function parseStrictIntHook(value) {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
  return Number.NaN
}

function probePidStateHook(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_VALID_PID) return 'unknown'
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (error) {
    if (error?.code === 'EPERM') return 'alive'
    if (error?.code === 'ESRCH') return 'not_found'
    return 'unknown'
  }
}

function inspectDaemonState(homeDir) {
  const daemonPath = join(homeDir, 'daemon.json')
  const tokenPath = join(homeDir, 'auth.token')
  if (!existsSync(daemonPath)) {
    return { state: 'confirmed_offline' }
  }
  let info
  try {
    info = JSON.parse(readFileSync(daemonPath, 'utf8'))
  } catch {
    return { state: 'unknown', reason: 'daemon.json 解析失败' }
  }
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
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

function readLiveDaemon(homeDir) {
  try {
    const daemonPath = join(homeDir, 'daemon.json')
    const tokenPath = join(homeDir, 'auth.token')
    if (!existsSync(daemonPath) || !existsSync(tokenPath)) return null
    const info = JSON.parse(readFileSync(daemonPath, 'utf8'))
    const pid = parseStrictIntHook(info?.pid)
    const port = parseStrictIntHook(info?.port)
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_VALID_PID || !Number.isSafeInteger(port) || port <= 0 || port > 65535) return null
    if (probePidStateHook(pid) !== 'alive') return null
    const sockDir = typeof info?.socketDir === 'string' && info.socketDir.trim()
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

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function collectAncestorPids(maxHops = 6) {
  const pids = new Set([process.pid])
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

function resolveAgyAppLsEndpoint(surface, input = {}, sessionId = '') {
  if (surface !== 'agy-app') return null
  const address = process.env.ANTIGRAVITY_LS_ADDRESS?.trim()
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim()
  if (address && csrfToken) {
    try {
      const u = new URL(/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(address) ? address : `http://${address}`)
      const h = u.hostname.toLowerCase()
      if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(h)) return null
      return {
        address: `${u.origin}${u.pathname.replace(/\/+$/, '')}`,
        csrfToken,
      }
    } catch {
      return null
    }
  }
  let daemonDir = ''
  const overrideDir = process.env.SA_AGY_DAEMON_DIR?.trim()
  if (overrideDir) {
    daemonDir = overrideDir
  } else {
    const rawTp = String(input?.transcriptPath ?? input?.transcript_path ?? input?.artifactDirectoryPath ?? '').replaceAll('\\', '/')
    const match = /^(.*)\/brain\/([^/]+)(?:\/|$)/.exec(rawTp)
    if (match) {
      const appDataRoot = match[1]
      const brainSessionId = match[2]
      const candidate = join(appDataRoot, 'daemon')
      if ((!sessionId || brainSessionId === sessionId) && existsSync(candidate)) {
        daemonDir = candidate
      }
    }
  }
  if (!daemonDir || !existsSync(daemonDir)) return null
  let files = []
  try {
    files = readdirSync(daemonDir).filter(name => /^hub_\d+\.json$/i.test(name))
  } catch {
    return null
  }
  const active = []
  for (const name of files) {
    try {
      const obj = JSON.parse(readFileSync(join(daemonDir, name), 'utf8'))
      const pid = obj?.pid
      const httpPort = obj?.httpPort
      const tok = typeof obj?.csrfToken === 'string' ? obj.csrfToken.trim() : ''
      if (
        typeof pid === 'number'
        && Number.isSafeInteger(pid)
        && pid > 1
        && isPidAlive(pid)
        && typeof httpPort === 'number'
        && Number.isSafeInteger(httpPort)
        && httpPort > 0
        && httpPort <= 65535
        && tok.length > 0
      ) {
        active.push({ pid, httpPort, csrfToken: tok })
      }
    } catch {}
  }
  if (active.length === 0) return null
  const ancestors = collectAncestorPids(6)
  const chosen = active.find(entry => ancestors.has(entry.pid)) ?? (active.length === 1 ? active[0] : null)
  if (!chosen) return null
  return {
    address: `http://127.0.0.1:${chosen.httpPort}`,
    csrfToken: chosen.csrfToken,
  }
}

function hookInjectedPath(homeDir, sessionId) {
  if (!sessionId) return null
  return join(homeDir, 'hook-injected', `${sha256Hex(sessionId)}.json`)
}

function readHookInjectedState(homeDir, sessionId) {
  const file = hookInjectedPath(homeDir, sessionId)
  if (!file || !existsSync(file)) {
    return { handledTriggerIds: [], lastInjectedQueued: null, repeatCount: 0 }
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const handledTriggerIds = Array.isArray(raw?.handledTriggerIds)
      ? raw.handledTriggerIds.filter(id => typeof id === 'string' && id.trim()).slice(-32)
      : []
    const lastInjectedQueued = raw?.lastInjectedQueued
      && typeof raw.lastInjectedQueued === 'object'
      && Number.isSafeInteger(raw.lastInjectedQueued.expectedUserCount)
      && typeof raw.lastInjectedQueued.text === 'string'
      ? {
          expectedUserCount: raw.lastInjectedQueued.expectedUserCount,
          text: raw.lastInjectedQueued.text,
        }
      : null
    const repeatCount = Number.isSafeInteger(raw?.repeatCount) && raw.repeatCount >= 0 ? raw.repeatCount : 0
    return { handledTriggerIds, lastInjectedQueued, repeatCount }
  } catch {
    return { handledTriggerIds: [], lastInjectedQueued: null, repeatCount: 0 }
  }
}

function writeHookInjectedState(homeDir, sessionId, state) {
  const file = hookInjectedPath(homeDir, sessionId)
  if (!file) return
  try {
    const handledTriggerIds = Array.isArray(state?.handledTriggerIds)
      ? [...new Set(state.handledTriggerIds.filter(id => typeof id === 'string' && id.trim()))].slice(-32)
      : []
    safeWriteAtomic(file, {
      handledTriggerIds,
      lastInjectedQueued: state?.lastInjectedQueued ?? null,
      repeatCount: Number.isSafeInteger(state?.repeatCount) && state.repeatCount >= 0 ? state.repeatCount : 0,
      updatedAt: new Date().toISOString(),
    })
  } catch {}
}

function clearHookInjectedState(homeDir, sessionId) {
  const file = hookInjectedPath(homeDir, sessionId)
  if (!file) return
  try { unlinkSync(file) } catch {}
}

function readProtoVarint(buf, offset) {
  let result = 0
  let shift = 0
  let pos = offset
  while (pos < buf.length) {
    const byte = buf[pos++]
    result += (byte & 0x7f) * (2 ** shift)
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos }
    }
    shift += 7
    if (shift > 53) return null
  }
  return null
}

function iterProtoFields(buf) {
  const fields = []
  let pos = 0
  while (pos < buf.length) {
    const tag = readProtoVarint(buf, pos)
    if (!tag) break
    pos = tag.next
    const fieldNo = Math.floor(tag.value / 8)
    const wire = tag.value % 8
    if (wire === 0) {
      const val = readProtoVarint(buf, pos)
      if (!val) break
      pos = val.next
      fields.push({ fieldNo, wire, value: val.value })
    } else if (wire === 1) {
      if (pos + 8 > buf.length) break
      pos += 8
    } else if (wire === 2) {
      const len = readProtoVarint(buf, pos)
      if (!len || len.value < 0 || len.next + len.value > buf.length) break
      pos = len.next
      fields.push({ fieldNo, wire, value: buf.subarray(pos, pos + len.value) })
      pos += len.value
    } else if (wire === 5) {
      if (pos + 4 > buf.length) break
      pos += 4
    } else {
      break
    }
  }
  return fields
}

function extractUserTextFromStepPayload(stepPayloadB64) {
  if (typeof stepPayloadB64 !== 'string' || !stepPayloadB64.trim()) return ''
  try {
    const raw = Buffer.from(stepPayloadB64, 'base64')
    for (const outer of iterProtoFields(raw)) {
      if (outer.fieldNo !== 19 || outer.wire !== 2) continue
      const itemTexts = []
      for (const inner of iterProtoFields(outer.value)) {
        if (inner.fieldNo === 2 && inner.wire === 2) {
          const text = inner.value.toString('utf8').trim()
          if (text) return text
        } else if (inner.fieldNo === 3 && inner.wire === 2) {
          for (const part of iterProtoFields(inner.value)) {
            if (part.fieldNo === 1 && part.wire === 2) {
              itemTexts.push(part.value.toString('utf8'))
            }
          }
        }
      }
      const joined = itemTexts.join('').trim()
      if (joined) return joined
    }
  } catch {}
  return ''
}

function resolveBrainSessionDir(input, sessionId) {
  const rawTp = String(input?.transcriptPath ?? input?.transcript_path ?? input?.artifactDirectoryPath ?? '').replaceAll('\\', '/')
  const match = /^(.*\/brain\/([^/]+))(?:\/|$)/.exec(rawTp)
  if (!match) return null
  if (sessionId && match[2] !== sessionId) return null
  return match[1]
}

function peekEarliestUndeliveredUserMessage(input, sessionId) {
  const brainDir = resolveBrainSessionDir(input, sessionId)
  if (!brainDir) return null
  const messagesDir = join(brainDir, '.system_generated', 'messages')
  const undeliveredDir = join(messagesDir, 'undelivered')
  if (!existsSync(undeliveredDir)) return null
  let names = []
  try {
    names = readdirSync(undeliveredDir).filter(name => name && !name.startsWith('.') && !name.includes('/') && !name.includes('..'))
  } catch {
    return null
  }
  const candidates = []
  for (const messageId of names) {
    const file = join(messagesDir, `${messageId}.json`)
    if (!existsSync(file)) continue
    try {
      const obj = JSON.parse(readFileSync(file, 'utf8'))
      if (obj?.sender !== 'user') continue
      if (sessionId && typeof obj?.recipient === 'string' && obj.recipient && obj.recipient !== sessionId) continue
      const text = extractUserTextFromStepPayload(obj?.stepPayload)
        || (typeof obj?.text === 'string' ? obj.text.trim() : '')
      if (!text) continue
      const ts = typeof obj?.timestamp === 'string' ? (Date.parse(obj.timestamp) || 0) : 0
      candidates.push({ messageId, text, ts })
    } catch {}
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => (a.ts - b.ts) || a.messageId.localeCompare(b.messageId))
  return { messageId: candidates[0].messageId, text: candidates[0].text }
}

async function deleteAgyAgentMessage(lsEndpoint, sessionId, messageId) {
  if (!lsEndpoint || !sessionId || !messageId) return false
  try {
    const res = await fetch(`${lsEndpoint.address}/exa.language_server_pb.LanguageServerService/DeleteAgentMessage`, {
      method: 'POST',
      signal: AbortSignal.timeout(2_500),
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': lsEndpoint.csrfToken,
      },
      body: JSON.stringify({ recipient: sessionId, messageId }),
    })
    return res.ok
  } catch {
    return false
  }
}

async function cancelAgyCascadeInvocation(lsEndpoint, sessionId) {
  if (!lsEndpoint || !sessionId) return false
  try {
    const res = await fetch(`${lsEndpoint.address}/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation`, {
      method: 'POST',
      signal: AbortSignal.timeout(800),
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': lsEndpoint.csrfToken,
      },
      body: JSON.stringify({ cascadeId: sessionId }),
    })
    return res.ok
  } catch {
    return false
  }
}

function inspectTranscriptUserTail(transcriptPath) {
  const empty = { userCount: 0, lastUserMarker: '', hasStepAfterLastUser: false, lastUserMediaPaths: [] }
  if (!transcriptPath || !existsSync(transcriptPath)) return empty
  try {
    const stat = statSync(transcriptPath)
    if (stat.size <= 0) return empty
    const maxScanBytes = 16 * 1024 * 1024
    const chunkSize = 64 * 1024
    let offset = stat.size > maxScanBytes ? stat.size - maxScanBytes : 0
    const skipFirstPartial = offset > 0
    let userCount = 0
    let lastUserMarker = ''
    let hasStepAfterLastUser = false
    let lastUserMediaPaths = []
    const collectMediaPaths = (row, contentRaw) => {
      const found = []
      const pushCandidate = raw => {
        if (typeof raw !== 'string') return
        const p = raw.trim().replace(/^file:\/\//i, '')
        if (!p || !p.startsWith('/') || p.includes('\0') || p.includes('\n')) return
        if (!found.includes(p)) found.push(p)
      }
      if (Array.isArray(row?.media)) {
        for (const item of row.media) {
          if (typeof item === 'string') pushCandidate(item)
          else if (item && typeof item === 'object') {
            pushCandidate(item.path ?? item.filePath ?? item.uri ?? item.url)
          }
        }
      }
      if (Array.isArray(row?.attachments)) {
        for (const item of row.attachments) {
          if (typeof item === 'string') pushCandidate(item)
          else if (item && typeof item === 'object') {
            pushCandidate(item.path ?? item.filePath ?? item.uri ?? item.url)
          }
        }
      }
      if (typeof contentRaw === 'string' && contentRaw.includes('<ADDITIONAL_METADATA>')) {
        for (const m of contentRaw.matchAll(/(?:file:\/\/)?(\/[^\s"'<>]+\.(?:png|jpe?g|webp|gif|pdf|txt|md|csv|json))/gi)) {
          if (m[1]) pushCandidate(m[1])
        }
      }
      return found
    }
    const processLine = rawLine => {
      const line = rawLine.trim()
      if (!line) return
      try {
        const row = JSON.parse(line)
        const t = String(row?.type ?? '').toUpperCase()
        if (t === 'USER_INPUT' || row?.role === 'user') {
          userCount += 1
          hasStepAfterLastUser = false
          const contentRaw = typeof row?.content === 'string'
            ? row.content
            : (Array.isArray(row?.content) ? row.content.map(c => c?.text ?? '').join('') : String(row?.text ?? ''))
          const contentDigest = createHash('sha256').update(contentRaw).digest('hex').slice(0, 16)
          lastUserMarker = `${row?.step_index ?? userCount}:${userCount}:${contentDigest}`
          lastUserMediaPaths = collectMediaPaths(row, contentRaw)
        } else if (userCount > 0) {
          hasStepAfterLastUser = true
        }
      } catch {}
    }
    const fd = openSync(transcriptPath, 'r')
    try {
      const buf = Buffer.allocUnsafe(chunkSize)
      let remainder = Buffer.alloc(0)
      let droppedFirst = !skipFirstPartial
      while (offset < stat.size) {
        const toRead = Math.min(chunkSize, stat.size - offset)
        const readLen = readSync(fd, buf, 0, toRead, offset)
        if (readLen <= 0) break
        offset += readLen
        const combined = remainder.length > 0
          ? Buffer.concat([remainder, buf.subarray(0, readLen)])
          : buf.subarray(0, readLen)
        let lineStart = 0
        while (lineStart < combined.length) {
          const nlIdx = combined.indexOf(0x0a, lineStart)
          if (nlIdx === -1) break
          const lineBuf = combined.subarray(lineStart, nlIdx)
          lineStart = nlIdx + 1
          if (!droppedFirst) {
            droppedFirst = true
            continue
          }
          processLine(lineBuf.toString('utf8'))
        }
        remainder = lineStart < combined.length
          ? Buffer.from(combined.subarray(lineStart))
          : Buffer.alloc(0)
      }
      if (remainder.length > 0 && droppedFirst) {
        processLine(remainder.toString('utf8'))
      }
    } finally {
      closeSync(fd)
    }
    return { userCount, lastUserMarker, hasStepAfterLastUser, lastUserMediaPaths }
  } catch {
    return empty
  }
}

function computeStableTriggerId(surface, sessionId, input, promptText, transcriptPath, tailInfo = null) {
  const hostTurnId = [
    input.turn_id,
    input.turnId,
    input.request_id,
    input.requestId,
    input.message_id,
    input.messageId,
  ].find(v => typeof v === 'string' && v.trim())
  if (hostTurnId) {
    const digest = createHash('sha256')
      .update(`${surface}\0${sessionId}\0turn\0${String(hostTurnId).trim()}\0${promptText}`)
      .digest('hex')
      .slice(0, 24)
    return `trg-${digest}`
  }
  const tail = tailInfo ?? inspectTranscriptUserTail(transcriptPath)
  if (tail.userCount > 0) {
    const digest = createHash('sha256')
      .update(`${surface}\0${sessionId}\0tr\0${tail.lastUserMarker}\0${promptText}`)
      .digest('hex')
      .slice(0, 24)
    return `trg-${digest}`
  }
  return `trg-${randomUUID()}`
}

function maybeSyncAgyAppEndpoint(homeDir, surface, workspace, input = {}, sessionId = '') {
  if (surface !== 'agy-app') return
  const ep = resolveAgyAppLsEndpoint(surface, input, sessionId)
  if (!ep) return
  try {
    const endpointPath = join(homeDir, 'agy-app-endpoint.json')
    let projects = {}
    if (existsSync(endpointPath)) {
      try {
        const old = JSON.parse(readFileSync(endpointPath, 'utf8'))
        if (old?.projects && typeof old.projects === 'object') projects = { ...old.projects }
      } catch {}
    }
    const projectId = process.env.ANTIGRAVITY_PROJECT_ID?.trim()
    if (projectId && workspace && workspace !== NO_WORKSPACE) {
      projects[workspace] = projectId
    }
    safeWriteAtomic(endpointPath, {
      address: ep.address,
      csrfToken: ep.csrfToken,
      ...(Object.keys(projects).length ? { projects } : {}),
      updatedAt: new Date().toISOString(),
    })
  } catch {}
}

function canonicalizePath(rawPath, baseDir) {
  const trimmed = rawPath.trim()
  const abs = trimmed.startsWith('/') ? resolve(trimmed) : resolve(baseDir, trimmed)
  if (existsSync(abs)) {
    try { return realpathSync(abs) } catch { return abs }
  }
  const trailing = []
  let current = abs
  while (true) {
    const parent = dirname(current)
    if (parent === current) break
    trailing.unshift(basename(current))
    current = parent
    if (existsSync(current)) {
      try { return join(realpathSync(current), ...trailing) } catch { return abs }
    }
  }
  return abs
}

function extractWriteTargets(toolName, args) {
  if (toolName === 'ApplyPatch' || toolName === 'apply_patch') {
    const patchText = typeof args.patch === 'string' ? args.patch : (typeof args.input === 'string' ? args.input : '')
    const targets = []
    const regex = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+)$|^\*\*\*\s+Move\s+to:\s+(.+)$/gm
    let match
    while ((match = regex.exec(patchText)) !== null) {
      const target = (match[1] ?? match[2] ?? '').trim()
      if (target) targets.push(target)
    }
    return targets
  }
  const paths = []
  for (const key of ['TargetFile', 'Path', 'file_path', 'path', 'notebook_path', 'destination', 'source']) {
    if (typeof args[key] === 'string' && args[key].trim()) paths.push(args[key].trim())
  }
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      const p = item?.file_path ?? item?.Path
      if (typeof p === 'string' && p.trim()) paths.push(p.trim())
    }
  }
  return paths
}

function isSafeArtifact(canonicalTarget, sessionId) {
  if (!sessionId || sessionId.includes('..') || sessionId.includes('/')) return false
  const home = homedir()
  const prefixes = [
    canonicalizePath(join(home, '.gemini', 'antigravity', 'brain', sessionId), home),
    canonicalizePath(join(home, '.gemini', 'antigravity-cli', 'brain', sessionId), home),
  ]
  return prefixes.some(p => canonicalTarget === p || canonicalTarget.startsWith(`${p}/`))
}

function parseShellSegments(commandLine) {
  const segments = []
  let curSeg = []
  let cur = ''
  let inToken = false
  let quote = ''
  const flushToken = () => {
    if (!inToken) return
    curSeg.push(cur)
    cur = ''
    inToken = false
  }
  const flushSegment = () => {
    flushToken()
    if (curSeg.length > 0) {
      segments.push(curSeg)
      curSeg = []
    }
  }
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]
    if (ch === '\n' || ch === '\r') return null
    if (quote === "'") {
      if (ch === "'") {
        quote = ''
        continue
      }
      cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = ''
        continue
      }
      if (ch === '`') return null
      if (ch === '$' && commandLine[i + 1] === '(') return null
      if (ch === '\\' && i + 1 < commandLine.length && ['"', '\\', '$', '`'].includes(commandLine[i + 1])) {
        cur += commandLine[++i]
        continue
      }
      cur += ch
      continue
    }
    if (/\s/.test(ch)) {
      flushToken()
      continue
    }
    if (ch === '`' || ((ch === '$' || ch === '<' || ch === '>' || ch === '=') && commandLine[i + 1] === '(')) {
      return null
    }
    if (ch === ';') {
      flushSegment()
      continue
    }
    if (ch === '|') {
      if (commandLine[i + 1] === '|') i += 1
      flushSegment()
      continue
    }
    if (ch === '&') {
      if (commandLine[i + 1] === '&') {
        i += 1
        flushSegment()
        continue
      }
      return null
    }
    if (ch === '<') return null
    if (ch === '>') {
      if (inToken && /^\d+$/.test(cur)) {
        cur = ''
        inToken = false
      } else {
        flushToken()
      }
      const isAppend = commandLine[i + 1] === '>'
      if (isAppend) i += 1
      if (!isAppend && commandLine[i + 1] === '&') {
        let j = i + 2
        while (j < commandLine.length && /\d/.test(commandLine[j])) j += 1
        const nextCh = commandLine[j]
        if (j === i + 2 || (nextCh !== undefined && !/[\s;|&]/.test(nextCh))) return null
        i = j - 1
        continue
      }
      let j = i + 1
      while (j < commandLine.length && /[ \t]/.test(commandLine[j])) j += 1
      const target = '/dev/null'
      const endPos = j + target.length
      const nextCh = commandLine[endPos]
      if (commandLine.slice(j, endPos) !== target || (nextCh !== undefined && !/[\s;|&]/.test(nextCh))) {
        return null
      }
      i = endPos - 1
      continue
    }
    if (ch === "'" || ch === '"') {
      inToken = true
      quote = ch
      continue
    }
    if (ch === '\\') {
      if (i + 1 >= commandLine.length) return null
      inToken = true
      cur += commandLine[++i]
      continue
    }
    inToken = true
    cur += ch
  }
  if (quote) return null
  flushSegment()
  return segments
}

function parseTrustedCliArgs(args, valueFlags, boolFlags) {
  const positionals = []
  const seenValues = new Map()
  const seenBools = new Set()
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (boolFlags.has(arg)) {
      seenBools.add(arg)
      continue
    }
    if (valueFlags.has(arg)) {
      if (i + 1 >= args.length || !args[i + 1]) return null
      seenValues.set(arg, args[++i])
      continue
    }
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 0 && valueFlags.has(arg.slice(0, eqIdx)) && arg.slice(eqIdx + 1).length > 0) {
      seenValues.set(arg.slice(0, eqIdx), arg.slice(eqIdx + 1))
      continue
    }
    if (arg.startsWith('-')) return null
    positionals.push(arg)
  }
  return { positionals, seenValues, seenBools }
}

function resolveTrustedAbsolutePath(rawPath) {
  if (!rawPath || !isAbsolute(rawPath)) return null
  try { return realpathSync(rawPath) } catch { return null }
}

function hasOnlyAllowedSuperAgentEnvs(tokens, idx) {
  for (let k = 0; k < idx; k += 1) {
    const eqIdx = tokens[k].indexOf('=')
    if (eqIdx <= 0 || !ALLOWED_AWAIT_OUTBOX_ENV_NAMES.has(tokens[k].slice(0, eqIdx))) return false
  }
  return true
}

function isTrustedAwaitOutboxSegment(tokens, idx) {
  if (!hasOnlyAllowedSuperAgentEnvs(tokens, idx)) return false
  const cmdRaw = tokens[idx]
  const scriptArg = tokens[idx + 1]
  const subCmd = tokens[idx + 2]
  if (!cmdRaw || !scriptArg || subCmd !== 'await-outbox') return false
  if (resolveTrustedAbsolutePath(cmdRaw) !== TRUSTED_NODE_BIN) return false
  if (resolveTrustedAbsolutePath(scriptArg) !== TRUSTED_CLI_SCRIPT) return false
  const parsed = parseTrustedCliArgs(tokens.slice(idx + 3), AWAIT_OUTBOX_VALUE_FLAGS, AWAIT_OUTBOX_BOOL_FLAGS)
  return Boolean(parsed && parsed.positionals.length === 0)
}

function isTrustedSuperAgentReadOnlySegment(tokens, idx) {
  if (!hasOnlyAllowedSuperAgentEnvs(tokens, idx)) return false
  const cmdRaw = tokens[idx]
  if (!cmdRaw) return false
  let subCmd = ''
  let rest = []
  if (resolveTrustedAbsolutePath(cmdRaw) === TRUSTED_NODE_BIN && resolveTrustedAbsolutePath(tokens[idx + 1]) === TRUSTED_CLI_SCRIPT) {
    subCmd = tokens[idx + 2] ?? ''
    rest = tokens.slice(idx + 3)
  } else if (resolveTrustedAbsolutePath(cmdRaw) === TRUSTED_CLI_SCRIPT) {
    subCmd = tokens[idx + 1] ?? ''
    rest = tokens.slice(idx + 2)
  } else {
    return false
  }
  if (subCmd === 'status') {
    const parsed = parseTrustedCliArgs(rest, STATUS_VALUE_FLAGS, STATUS_BOOL_FLAGS)
    return Boolean(parsed && parsed.positionals.length === 0)
  }
  if (subCmd === 'read') {
    const parsed = parseTrustedCliArgs(rest, READ_VALUE_FLAGS, new Set())
    return Boolean(parsed && parsed.positionals.length === 1 && parsed.positionals[0].trim().length > 0)
  }
  if (subCmd === 'policy') {
    const parsed = parseTrustedCliArgs(rest, POLICY_READ_VALUE_FLAGS, new Set())
    if (!parsed) return false
    return parsed.positionals.length === 0 || (parsed.positionals.length === 1 && parsed.positionals[0] === 'status')
  }
  if (subCmd === 'watchdog') {
    const parsed = parseTrustedCliArgs(rest, WATCHDOG_READ_VALUE_FLAGS, WATCHDOG_READ_BOOL_FLAGS)
    if (!parsed || parsed.positionals.length !== 0) return false
    const hasExplain = parsed.seenValues.has('--explain')
    const hasHistory = parsed.seenBools.has('--policy-history')
    return hasExplain !== hasHistory
  }
  return false
}

function isTrustedSuperAgentBackupSegment(tokens, idx, homeDir) {
  if (idx !== 0 || !homeDir) return false
  const cmdRaw = tokens[0]
  if (!cmdRaw) return false
  let rest = null
  if (
    resolveTrustedAbsolutePath(cmdRaw) === TRUSTED_NODE_BIN
    && resolveTrustedAbsolutePath(tokens[1]) === TRUSTED_CLI_SCRIPT
    && tokens[2] === 'backup'
  ) {
    rest = tokens.slice(3)
  } else if (resolveTrustedAbsolutePath(cmdRaw) === TRUSTED_CLI_SCRIPT && tokens[1] === 'backup') {
    rest = tokens.slice(2)
  } else {
    return false
  }
  const boundHomeCanon = canonicalizePath(homeDir, homeDir)
  let seenList = false
  let seenReason = false
  let seenHome = false
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--list') {
      if (seenList) return false
      seenList = true
      continue
    }
    if (arg === '--reason' || arg.startsWith('--reason=')) {
      if (seenReason) return false
      const val = arg === '--reason' ? rest[++i] : arg.slice('--reason='.length)
      if (!val || !val.trim() || val.startsWith('-') || /[$*?[\]{}~\r\n]/.test(val)) return false
      seenReason = true
      continue
    }
    if (arg === '--home' || arg.startsWith('--home=')) {
      if (seenHome) return false
      const val = arg === '--home' ? rest[++i] : arg.slice('--home='.length)
      if (!val || !isAbsolute(val) || /[$*?[\]{}~\r\n]/.test(val)) return false
      if (canonicalizePath(val, homeDir) !== boundHomeCanon) return false
      seenHome = true
      continue
    }
    return false
  }
  if (seenList && seenReason) return false
  return true
}

function isPathInsideOrEqual(targetPath, protectedPath) {
  return targetPath === protectedPath || targetPath.startsWith(`${protectedPath}/`)
}

function expandHomeVars(rawPath, homeDir, envMap = null) {
  const userHome = homedir()
  let out = rawPath
    .replace(/\$\{SUPER_AGENT_HOME\}/g, homeDir)
    .replace(/\$SUPER_AGENT_HOME\b/g, homeDir)
    .replace(/\$\{HOME\}/g, userHome)
    .replace(/\$HOME\b/g, userHome)
    .replace(/(^|[\s"'=:<>&|;(])~(?=\/|$|[\s"'<>|;&)])/g, `$1${userHome}`)
  if (envMap && envMap.size > 0) {
    out = out
      .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k) => (envMap.has(k) ? envMap.get(k) : m))
      .replace(/\$([A-Za-z_][A-Za-z0-9_]*)\b/g, (m, k) => (envMap.has(k) ? envMap.get(k) : m))
  }
  return out
}

function stripShellQuotesAndEscapes(text) {
  return text.replace(/\\(.)/g, '$1').replace(/["']/g, '')
}

function isSuperAgentCliToken(token, baseDir) {
  if (!token || token.startsWith('-')) return false
  const base = basename(token)
  if (base === 'super-agent' || base === 'super-agent.mjs') return true
  const absResolved = resolveTrustedAbsolutePath(token)
  if (absResolved === TRUSTED_CLI_SCRIPT || absResolved === TRUSTED_CLI_TS) return true
  const canon = baseDir ? canonicalizePath(token, baseDir) : canonicalizePath(token, homedir())
  if (canon === TRUSTED_CLI_SCRIPT || canon === TRUSTED_CLI_TS) return true
  const normalized = canon.replaceAll('\\', '/')
  return normalized.endsWith('/bin/super-agent.mjs') || normalized.endsWith('/src/cli.ts')
}

function extractSuperAgentSubcommandFromTokens(tokens, idx, baseDir = '') {
  if (idx >= tokens.length) return ''
  const cmdTok = tokens[idx]
  const baseCmd = basename(cmdTok)
  let afterScript = -1
  if (isSuperAgentCliToken(cmdTok, baseDir)) {
    afterScript = idx + 1
  } else if (
    baseCmd === 'node'
    || resolveTrustedAbsolutePath(cmdTok) === TRUSTED_NODE_BIN
    || baseCmd === 'tsx'
    || baseCmd === 'npx'
    || baseCmd === 'pnpm'
    || baseCmd === 'npm'
    || baseCmd === 'bun'
  ) {
    for (let j = idx + 1; j < tokens.length; j++) {
      const t = tokens[j]
      if (isSuperAgentCliToken(t, baseDir)) {
        afterScript = j + 1
        break
      }
    }
  }
  if (afterScript < 0 || afterScript >= tokens.length) return ''
  for (let j = afterScript; j < tokens.length; j++) {
    const t = tokens[j]
    if (t === '--home' || t === '--settings' || t === '--workspace' || t === '--surface' || t === '--session' || t === '--reason') {
      j++
      continue
    }
    if (t.startsWith('-')) continue
    return t
  }
  return ''
}

function extractAllPathArgs(toolName, args) {
  const paths = [...extractWriteTargets(toolName, args)]
  for (const key of [
    'AbsolutePath', 'DirectoryPath', 'SearchPath', 'SearchDirectory', 'DirPath', 'RootDir',
    'File', 'FilePath', 'Directory', 'directory', 'cwd', 'Cwd', 'target', 'target_file',
  ]) {
    if (typeof args[key] === 'string' && args[key].trim()) paths.push(args[key].trim())
  }
  return paths
}

function checkAdminIsolationBlock(input, homeDir, workspace, isWorker, allowBroadParentScan = false) {
  const toolCall = input.toolCall && typeof input.toolCall === 'object' ? input.toolCall : null
  const toolName = String(toolCall?.name ?? input.tool_name ?? input.toolName ?? '').trim()
  const toolArgs = (toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args
    : (input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}))

  const baseDir = typeof toolArgs.Cwd === 'string' && toolArgs.Cwd.trim()
    ? toolArgs.Cwd.trim()
    : (typeof toolArgs.cwd === 'string' && toolArgs.cwd.trim()
        ? toolArgs.cwd.trim()
        : (workspace === NO_WORKSPACE ? homedir() : workspace))
  const adminDirCanon = canonicalizePath(join(homeDir, 'admin'), homeDir)
  const adminTokenCanon = canonicalizePath(join(homeDir, 'admin', 'admin.token'), homeDir)
  const backupsDirCanon = canonicalizePath(join(homeDir, 'backups'), homeDir)
  const homeDirCanon = canonicalizePath(homeDir, homeDir)
  const worktreesDirCanon = canonicalizePath(join(homeDir, 'worktrees'), homeDir)
  const workspaceCanon = workspace !== NO_WORKSPACE ? canonicalizePath(workspace, homeDir) : ''
  const baseDirCanon = canonicalizePath(expandHomeVars(baseDir, homeDir), homedir())
  const workerProtectedFiles = isWorker
    ? [
        canonicalizePath(join(homeDir, 'auth.token'), homeDir),
        canonicalizePath(join(homeDir, 'state.sqlite'), homeDir),
        canonicalizePath(join(homeDir, 'state.sqlite-wal'), homeDir),
        canonicalizePath(join(homeDir, 'state.sqlite-shm'), homeDir),
        canonicalizePath(join(homeDir, 'daemon.json'), homeDir),
        canonicalizePath(join(homeDir, 'worker-claims'), homeDir),
      ]
    : []

  const isSafeWorktreePath = canon => Boolean(
    workspaceCanon
    && isPathInsideOrEqual(workspaceCanon, worktreesDirCanon)
    && isPathInsideOrEqual(canon, workspaceCanon),
  )

  const enclosesProtectedDir = canon => (
    canon === homeDirCanon
    || isPathInsideOrEqual(adminDirCanon, canon)
    || isPathInsideOrEqual(backupsDirCanon, canon)
  )

  const isSensitiveCanon = canon => (
    isPathInsideOrEqual(canon, adminDirCanon)
    || canon === adminTokenCanon
    || isPathInsideOrEqual(canon, backupsDirCanon)
    || workerProtectedFiles.some(pf => isPathInsideOrEqual(canon, pf))
  )

  const isOwnWorkerTokenValue = val => {
    if (!isWorker || !val || val.includes('..')) return false
    const canon = canonicalizePath(val, baseDir)
    const tokenDirCanon = canonicalizePath(join(homeDir, 'worker-tokens'), homeDir)
    return isPathInsideOrEqual(canon, tokenDirCanon) && /^[A-Za-z0-9._-]+\.token$/.test(basename(canon))
  }

  const hitsProtectedTarget = (rawTarget, dirBase = baseDir, envMap = null) => {
    const expanded = expandHomeVars(rawTarget.trim(), homeDir, envMap)
    if (!expanded) return false
    const canon = canonicalizePath(expanded, dirBase)
    return isSensitiveCanon(canon)
  }

  const isRecursiveSearchTool = /^(?:grep_search|find_by_name|list_dir|Grep|Glob|LS)$/i.test(toolName)
  const extractedPathArgs = extractAllPathArgs(toolName, toolArgs)
  for (const rawTarget of extractedPathArgs) {
    if (hitsProtectedTarget(rawTarget)) {
      return '禁止 Router 或 Worker 访问 Super Agent 独立管理凭证（admin/）或备份目录（backups/）。'
    }
    if (isRecursiveSearchTool && !allowBroadParentScan) {
      const canon = canonicalizePath(expandHomeVars(rawTarget, homeDir), baseDir)
      if (enclosesProtectedDir(canon)) {
        return '禁止 Router 或 Worker 扫描包含独立管理凭证（admin/）或备份目录（backups/）的状态根目录。'
      }
    }
  }
  if (isRecursiveSearchTool && !allowBroadParentScan && extractedPathArgs.length === 0 && enclosesProtectedDir(baseDirCanon)) {
    return '禁止 Router 或 Worker 扫描包含独立管理凭证（admin/）或备份目录（backups/）的状态根目录。'
  }

  if (SHELL_TOOLS.has(toolName)) {
    const cmdLine = String(toolArgs.CommandLine ?? toolArgs.command ?? toolArgs.cmd ?? '').trim()
    if (!cmdLine) return null
    const strippedCmd = stripShellQuotesAndEscapes(cmdLine)
    const roughEnvMap = new Map()
    for (const m of strippedCmd.matchAll(/(?:^|[\s;|&(])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=([^\s;|&<>()]+)/g)) {
      roughEnvMap.set(m[1], expandHomeVars(m[2], homeDir, roughEnvMap))
    }
    const dequotedCmd = expandHomeVars(strippedCmd, homeDir, roughEnvMap)
    if (/(?:--confirm-no-active-execution|--ack-dirty-lease|\/admin\/reconcile-cancel|SUPER_AGENT_ADMIN_TOKEN|admin\.token)/i.test(dequotedCmd)) {
      return '禁止 Router 或 Worker 读取独立管理凭证或通过 Shell 发起人工核销。'
    }
    if (
      dequotedCmd.includes(adminDirCanon)
      || dequotedCmd.includes(adminTokenCanon)
      || dequotedCmd.includes(backupsDirCanon)
      || dequotedCmd.includes(join(homeDir, 'admin'))
      || dequotedCmd.includes(join(homeDir, 'backups'))
    ) {
      return '禁止 Router 或 Worker 通过 Shell 访问独立管理目录（admin/）或备份目录（backups/）。'
    }
    const segments = parseShellSegments(cmdLine)
    if (!segments) {
      if (isSensitiveCanon(baseDirCanon) || baseDirCanon === homeDirCanon) {
        return '禁止 Router 或 Worker 在 Super Agent 状态/管理/备份目录中执行复杂 Shell 表达式。'
      }
      let scannable = dequotedCmd
      if (isSafeWorktreePath(workspaceCanon) && !dequotedCmd.includes('..')) {
        scannable = scannable.split(workspaceCanon).join('').split(workspace).join('')
      }
      if (isWorker) {
        scannable = scannable.replace(
          new RegExp(`--token-file(?:=|\\s+)(?:${homeDirCanon.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|${homeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})/worker-tokens/[A-Za-z0-9._-]+\\.token`, 'g'),
          '',
        )
      }
      const workerSensitive = isWorker && /(?:auth\.token|state\.sqlite|daemon\.json|worker-claims|worker-tokens)/i.test(scannable)
      if (
        workerSensitive
        || scannable.includes(homeDirCanon)
        || scannable.includes(homeDir)
      ) {
        return '禁止 Router 或 Worker 通过复杂 Shell 表达式访问管理凭证或执行受限管理操作。'
      }
      const roughTokens = dequotedCmd.split(/[\s<>|;&()]+/).filter(Boolean)
      const hasRoughRecursive = roughTokens.some((rt, i) => {
        const b = basename(rt)
        if (RECURSIVE_SHELL_COMMANDS.has(b)) return true
        if (b === 'ls' && roughTokens.slice(i + 1).some(t => /^-[A-Za-z]*R/.test(t) || t === '--recursive')) return true
        return false
      })
      if (hasRoughRecursive && !allowBroadParentScan && enclosesProtectedDir(baseDirCanon)) {
        return '禁止 Router 或 Worker 在包含独立管理凭证（admin/）或备份目录（backups/）的目录中执行递归搜索。'
      }
      for (const rt of roughTokens) {
        if (rt.includes('$')) {
          const dollarPrefix = rt.slice(0, rt.indexOf('$'))
          const pDir = dollarPrefix
            ? canonicalizePath(dollarPrefix.endsWith('/') ? dollarPrefix : dirname(dollarPrefix), baseDir)
            : baseDirCanon
          if (isSensitiveCanon(pDir) || (!allowBroadParentScan && enclosesProtectedDir(pDir))) {
            return '禁止 Router 或 Worker 通过未展开变量遍历 Super Agent 状态目录。'
          }
        }
        if (!rt.startsWith('-')) {
          if (hitsProtectedTarget(rt, baseDir, roughEnvMap)) {
            return '禁止 Router 或 Worker 通过 Shell 访问独立管理目录（admin/）或备份目录（backups/）。'
          }
          if (hasRoughRecursive && !allowBroadParentScan && enclosesProtectedDir(canonicalizePath(rt, baseDir))) {
            return '禁止 Router 或 Worker 递归扫描包含独立管理凭证（admin/）或备份目录（backups/）的状态根目录。'
          }
        }
        const eqIdx = rt.indexOf('=')
        if (eqIdx > 0 && eqIdx < rt.length - 1) {
          const val = rt.slice(eqIdx + 1)
          if (hitsProtectedTarget(val, baseDir, roughEnvMap)) {
            return '禁止 Router 或 Worker 通过 Shell 访问独立管理目录（admin/）或备份目录（backups/）。'
          }
          if (hasRoughRecursive && !allowBroadParentScan && enclosesProtectedDir(canonicalizePath(val, baseDir))) {
            return '禁止 Router 或 Worker 递归扫描包含独立管理凭证（admin/）或备份目录（backups/）的状态根目录。'
          }
        }
      }
      if (isWorker) {
        for (let i = 0; i < roughTokens.length; i++) {
          const sub = extractSuperAgentSubcommandFromTokens(roughTokens, i, baseDir)
          if (sub && WORKER_FORBIDDEN_SA_SUBCOMMANDS.has(sub)) {
            return `禁止 Worker 执行受限控制或管理命令（super-agent ${sub}）。`
          }
        }
      }
      return null
    }
    let currentBaseDir = baseDir
    const envMap = new Map()
    for (const tokens of segments) {
      let idx = 0
      while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
        const eq = tokens[idx].indexOf('=')
        envMap.set(tokens[idx].slice(0, eq), expandHomeVars(tokens[idx].slice(eq + 1), homeDir, envMap))
        idx++
      }
      const segCmd = idx < tokens.length ? basename(tokens[idx]) : ''
      if (segCmd === 'export') {
        for (let j = idx + 1; j < tokens.length; j++) {
          const eq = tokens[j].indexOf('=')
          if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[j].slice(0, eq))) {
            envMap.set(tokens[j].slice(0, eq), expandHomeVars(tokens[j].slice(eq + 1), homeDir, envMap))
          }
        }
      }
      const isSafeSaCli = (
        isTrustedAwaitOutboxSegment(tokens, idx)
        || isTrustedSuperAgentReadOnlySegment(tokens, idx)
        || (!isWorker && isTrustedSuperAgentBackupSegment(tokens, idx, homeDir))
      )
      const saSub = extractSuperAgentSubcommandFromTokens(tokens, idx, currentBaseDir)
      const isWorkerReportCli = isWorker && (saSub === 'worker-progress' || saSub === 'worker-report' || saSub === 'worker-attention')
      const currentBaseCanon = canonicalizePath(expandHomeVars(currentBaseDir, homeDir, envMap), homedir())
      if (!isSafeSaCli && (isSensitiveCanon(currentBaseCanon) || currentBaseCanon === homeDirCanon)) {
        return '禁止 Router 或 Worker 在 Super Agent 状态/管理/备份目录中执行 Shell 命令。'
      }
      const isRecursiveSeg = RECURSIVE_SHELL_COMMANDS.has(segCmd)
        || (segCmd === 'ls' && tokens.slice(idx + 1).some(t => /^-[A-Za-z]*R/.test(t) || t === '--recursive'))
      const isSearchCmd = SEARCH_PATTERN_COMMANDS.has(segCmd)
      const isFindCmd = segCmd === 'find'
      let sawPathArgForRecursive = false
      let hasExplicitPatternFlag = false
      let searchPositionalCount = 0
      let skipNextSearchFlagValue = false
      let skipNextFindPatternValue = false
      let afterDoubleDash = false
      for (let tIdx = 0; tIdx < tokens.length; tIdx++) {
        const tok = tokens[tIdx]
        const expandedTok = expandHomeVars(tok, homeDir, envMap)
        if (/(?:--confirm-no-active-execution|--ack-dirty-lease|\/admin\/reconcile-cancel|SUPER_AGENT_ADMIN_TOKEN|admin\.token)/i.test(expandedTok)) {
          return '禁止 Router 或 Worker 读取独立管理凭证或发起人工核销。'
        }
        if (!isSafeSaCli) {
          if (expandedTok.includes('$')) {
            if (expandedTok.includes(homeDirCanon) || expandedTok.includes(homeDir)) {
              return '禁止 Router 或 Worker 通过变量拼接访问 Super Agent 状态目录。'
            }
            const dollarPrefix = expandedTok.slice(0, expandedTok.indexOf('$'))
            if (dollarPrefix) {
              const pDir = canonicalizePath(dollarPrefix.endsWith('/') ? dollarPrefix : dirname(dollarPrefix), currentBaseDir)
              if (isSensitiveCanon(pDir) || (!allowBroadParentScan && enclosesProtectedDir(pDir))) {
                return '禁止 Router 或 Worker 通过未展开变量遍历 Super Agent 状态目录。'
              }
            }
          }
          const checkValue = val => {
            if (!val) return null
            if (isWorkerReportCli && isOwnWorkerTokenValue(val)) return null
            const canon = canonicalizePath(val, currentBaseDir)
            if (isSensitiveCanon(canon)) {
              return '禁止 Router 或 Worker 通过 Shell 访问独立管理目录（admin/）或备份目录（backups/）。'
            }
            if (canon === homeDirCanon) {
              return '禁止 Router 或 Worker 通过 Shell 访问 Super Agent 状态根目录。'
            }
            if (isRecursiveSeg && !allowBroadParentScan && enclosesProtectedDir(canon)) {
              return '禁止 Router 或 Worker 递归扫描包含独立管理凭证（admin/）或备份目录（backups/）的状态根目录。'
            }
            return null
          }
          let isPatternArg = false
          if (tIdx > idx) {
            if (isFindCmd) {
              if (skipNextFindPatternValue) {
                skipNextFindPatternValue = false
                isPatternArg = true
              } else if (
                expandedTok === '-name'
                || expandedTok === '-iname'
                || expandedTok === '-path'
                || expandedTok === '-ipath'
                || expandedTok === '-wholename'
                || expandedTok === '-regex'
                || expandedTok === '-iregex'
              ) {
                skipNextFindPatternValue = true
              } else if (!expandedTok.startsWith('-')) {
                if (isRecursiveSeg) sawPathArgForRecursive = true
                const err = checkValue(expandedTok)
                if (err) return err
              }
            } else if (isSearchCmd) {
              if (skipNextSearchFlagValue) {
                skipNextSearchFlagValue = false
                isPatternArg = true
              } else if (!afterDoubleDash && expandedTok === '--') {
                afterDoubleDash = true
              } else if (!afterDoubleDash && expandedTok.startsWith('-')) {
                if (
                  expandedTok === '-e'
                  || expandedTok === '--regexp'
                  || expandedTok === '-f'
                  || expandedTok === '--file'
                  || expandedTok.startsWith('--regexp=')
                  || expandedTok.startsWith('--file=')
                  || /^-[A-Za-z]*[ef]/.test(expandedTok)
                ) {
                  hasExplicitPatternFlag = true
                }
                if (SEARCH_VALUE_FLAGS.has(expandedTok) || /^-[A-Za-z]+[ef]$/.test(expandedTok)) {
                  skipNextSearchFlagValue = true
                }
                const eqIdx = expandedTok.indexOf('=')
                if (eqIdx > 0 && eqIdx < expandedTok.length - 1) {
                  const flagName = expandedTok.slice(0, eqIdx)
                  if (flagName === '--regexp' || flagName === '-e' || flagName === '--glob' || flagName === '-g') {
                    isPatternArg = true
                  } else {
                    const err = checkValue(expandedTok.slice(eqIdx + 1))
                    if (err) return err
                  }
                }
              } else {
                searchPositionalCount++
                const isPathPos = (hasExplicitPatternFlag && searchPositionalCount >= 1) || (!hasExplicitPatternFlag && searchPositionalCount >= 2)
                if (isPathPos) {
                  sawPathArgForRecursive = true
                  const err = checkValue(expandedTok)
                  if (err) return err
                } else {
                  isPatternArg = true
                }
              }
            } else if (!expandedTok.startsWith('-')) {
              if (isRecursiveSeg) {
                sawPathArgForRecursive = true
              }
              const err = checkValue(expandedTok)
              if (err) return err
            } else {
              const eqIdx = expandedTok.indexOf('=')
              if (eqIdx > 0 && eqIdx < expandedTok.length - 1) {
                const err = checkValue(expandedTok.slice(eqIdx + 1))
                if (err) return err
              }
            }
            let strippedTok = expandedTok
            if (isSafeWorktreePath(workspaceCanon) && !expandedTok.includes('..')) {
              strippedTok = strippedTok.split(workspaceCanon).join('').split(workspace).join('')
            }
            if (isWorkerReportCli && isOwnWorkerTokenValue(expandedTok.includes('=') ? expandedTok.slice(expandedTok.indexOf('=') + 1) : expandedTok)) {
              strippedTok = ''
            }
            if (strippedTok.includes(homeDirCanon) || strippedTok.includes(homeDir)) {
              return '禁止 Router 或 Worker 通过 Shell 参数引用 Super Agent 状态目录。'
            }
          }
          if (!isPatternArg && !allowBroadParentScan && /[*?[\]{}]/.test(expandedTok)) {
            const firstMeta = expandedTok.search(/[*?[\]{}]/)
            const globPrefix = expandedTok.slice(0, firstMeta)
            const prefixDir = globPrefix
              ? canonicalizePath(globPrefix.endsWith('/') ? globPrefix : dirname(globPrefix), currentBaseDir)
              : currentBaseCanon
            if (
              isSensitiveCanon(prefixDir)
              || (isPathInsideOrEqual(prefixDir, homeDirCanon) && !isSafeWorktreePath(prefixDir))
              || enclosesProtectedDir(prefixDir)
            ) {
              return '禁止 Router 或 Worker 通过通配符或展开表达式遍历 Super Agent 状态目录。'
            }
          }
        }
      }
      if (!isSafeSaCli && !allowBroadParentScan && isRecursiveSeg && !sawPathArgForRecursive && enclosesProtectedDir(currentBaseCanon)) {
        return '禁止 Router 或 Worker 在包含独立管理凭证（admin/）或备份目录（backups/）的目录中执行递归搜索。'
      }
      if (!isSafeSaCli && segCmd === 'cd') {
        const cdRaw = tokens[idx + 1]
        const cdCanon = cdRaw
          ? canonicalizePath(expandHomeVars(cdRaw, homeDir, envMap), currentBaseDir)
          : canonicalizePath(homedir(), homedir())
        if (
          isSensitiveCanon(cdCanon)
          || cdCanon === homeDirCanon
          || (isPathInsideOrEqual(cdCanon, homeDirCanon) && !isSafeWorktreePath(cdCanon))
        ) {
          return '禁止 Router 或 Worker 切换至 Super Agent 状态/管理/备份目录。'
        }
        currentBaseDir = cdCanon
      }
      if (isWorker && saSub && WORKER_FORBIDDEN_SA_SUBCOMMANDS.has(saSub)) {
        return `禁止 Worker 执行受限控制或管理命令（super-agent ${saSub}）。`
      }
    }
  }
  return null
}

function isReadOnlyShell(commandLine, homeDir = '') {
  const trimmed = commandLine.trim()
  if (!trimmed) return true
  const segments = parseShellSegments(trimmed)
  if (!segments) return false
  for (const tokens of segments) {
    let idx = 0
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      const envName = tokens[idx].slice(0, tokens[idx].indexOf('='))
      if (DANGEROUS_ENV_NAME.test(envName)) return false
      idx++
    }
    const cmdRaw = tokens[idx]
    if (!cmdRaw) return false
    if (isTrustedAwaitOutboxSegment(tokens, idx)) continue
    if (isTrustedSuperAgentReadOnlySegment(tokens, idx)) continue
    if (homeDir && isTrustedSuperAgentBackupSegment(tokens, idx, homeDir)) continue
    const cmd = basename(cmdRaw)
    if (cmd === 'git') {
      const sub = tokens[idx + 1] ?? ''
      if (!READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false
      if (sub === 'branch' && tokens.slice(idx + 2).some(t => /^-[dDmMcC]/.test(t))) return false
      continue
    }
    if (cmd === 'find') {
      if (tokens.slice(idx + 1).some(t => /^-?(?:delete|exec|execdir|ok|okdir|fprint)/.test(t))) return false
      continue
    }
    if (cmd === 'sed') {
      if (tokens.slice(idx + 1).some(t => /^-[A-Za-z]*i/.test(t))) return false
      continue
    }
    if (!SAFE_READ_COMMANDS.has(cmd)) return false
  }
  return true
}

function formatHostOutput(host, event, result) {
  if (host === 'agy') {
    if (event === 'PreToolUse') {
      return result.deny ? { decision: 'deny', reason: result.reason } : { decision: 'allow' }
    }
    if (event === 'PostToolUse') return {}
    if (event === 'Stop') {
      return { decision: '' }
    }
    if (result.context) {
      return { injectSteps: [{ systemMessage: { systemMessage: result.context } }] }
    }
    return {}
  }
  if (event === 'PreToolUse') {
    return result.deny ? { decision: 'block', reason: result.reason } : {}
  }
  if (event === 'Stop') return {}
  if (result.context) {
    return {
      hookSpecificOutput: {
        hookEventName: event || 'UserPromptSubmit',
        additionalContext: result.context,
      },
    }
  }
  return {}
}

async function postCoordinator(daemon, path, body, timeoutMs = 800) {
  const res = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.authToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) return null
  return await res.json()
}

async function postCoordinatorPolicy(daemon, patch, timeoutMs) {
  try {
    const res = await fetch(`http://127.0.0.1:${daemon.port}/policy`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`,
      },
      body: JSON.stringify(patch),
    })
    if (!res.ok) {
      let detail = ''
      try {
        const raw = (await res.text()).trim()
        if (raw) {
          try {
            const parsed = JSON.parse(raw)
            detail = typeof parsed?.error === 'string' ? parsed.error : raw
          } catch {
            detail = raw
          }
        }
      } catch {}
      return { ok: false, status: res.status, error: detail, timedOut: false, policy: null }
    }
    const data = await res.json()
    return { ok: Boolean(data?.policy), status: res.status, error: '', timedOut: false, policy: data?.policy ?? null }
  } catch (error) {
    const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    return {
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
      timedOut: isTimeout,
      policy: null,
    }
  }
}

async function getCoordinatorPolicy(daemon, timeoutMs) {
  try {
    const res = await fetch(`http://127.0.0.1:${daemon.port}/policy`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${daemon.authToken}`,
      },
    })
    if (!res.ok) return null
    const data = await res.json()
    return data?.policy ?? null
  } catch {
    return null
  }
}

function formatTurnTerminationOutput(host, surface, text, queuedUserMessage = '') {
  if (host === 'codex') {
    if (process.env.SA_RESIDENT_ROUTER_SELF === '1') return {}
    return { decision: 'block', reason: text }
  }
  const prefixSteps = queuedUserMessage ? [{ userMessage: queuedUserMessage }] : []
  if (surface === 'agy-app') {
    return {
      terminationBehavior: 'terminate',
      injectSteps: [...prefixSteps, { systemMessage: { systemMessage: '', metadata: { user_markdown: text } } }],
    }
  }
  return {
    terminationBehavior: 'terminate',
    injectSteps: [...prefixSteps, { errorMessage: { userMessage: text } }],
  }
}

function hasNonEmptyMediaValue(value) {
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'string') return value.trim().length > 0
  if (value && typeof value === 'object') return Object.keys(value).length > 0
  return false
}

function hasRichMediaAttachment(input, promptText) {
  for (const field of ['attachments', 'images', 'media', 'files', 'inlineData']) {
    if (hasNonEmptyMediaValue(input[field])) return true
  }
  if (/data:(?:image|audio|video|application\/octet-stream|application\/pdf);base64,/i.test(promptText)) {
    return true
  }
  if (Array.isArray(input.content) && input.content.some(part => {
    const t = String(part?.type ?? '').toLowerCase()
    return t === 'image' || t === 'image_url' || t === 'file' || t === 'audio' || t === 'video' || hasNonEmptyMediaValue(part?.inlineData)
  })) {
    return true
  }
  return false
}

const MACHINE_ATTENTION_PREFIX_RE = /^\[\s*T-\d+\s*\|\s*kind=(?:approval|question)\s*\|\s*gen=\d+\s*\|\s*ws=[^\]]+\]\s*/i

function stripMachineAttentionPrefix(text) {
  return String(text ?? '').trim().replace(MACHINE_ATTENTION_PREFIX_RE, '')
}

function formatOutboxReceipts(deliveredOutbox, replyText, markdown) {
  const items = Array.isArray(deliveredOutbox) ? deliveredOutbox : []
  const body = String(replyText ?? '').trim()
  if (items.length === 0) return body
  const header = markdown ? '**[后台回执]**' : '[后台回执]'
  const lines = items.map(item => {
    const ids = Array.isArray(item?.ticketIds) && item.ticketIds.length > 0
      ? item.ticketIds
      : (item?.ticketId ? [item.ticketId] : [])
    const rawTitle = item?.title ? String(item.title).trim().slice(0, 48) : ''
    const prefix = rawTitle ? `${rawTitle}: ` : (ids.length > 0 ? `[${ids.join(', ')}] ` : '')
    return `- ${prefix}${stripMachineAttentionPrefix(item?.text)}`
  })
  const receiptBlock = [header, ...lines].join('\n')
  return body ? `${receiptBlock}\n\n${body}` : receiptBlock
}

let confirmOutbox

async function runHook() {
  const opts = parseArgs(process.argv.slice(2))
  const rawInput = await new Promise(resolveInput => {
    let data = ''
    let done = false
    let idleTimer = null
    let maxTimer = null
    const finish = () => {
      if (done) return
      done = true
      if (idleTimer) clearTimeout(idleTimer)
      if (maxTimer) clearTimeout(maxTimer)
      resolveInput(data)
    }
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(finish, 900)
    }
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => {
      data += chunk
      armIdle()
    })
    process.stdin.on('end', finish)
    process.stdin.on('error', finish)
    armIdle()
    maxTimer = setTimeout(finish, 5000)
  })

  const input = rawInput.trim() ? JSON.parse(rawInput.replace(/^\uFEFF/, '')) : {}
  const host = opts.host === 'codex' || opts.host === 'agy'
    ? opts.host
    : (input.hook_event_name || input.session_id || input.cwd ? 'codex' : 'agy')
  const event = opts.event || (typeof input.hook_event_name === 'string' ? input.hook_event_name : input.hookEventName) || ''
  const homeDir = resolveHomeDir(opts.homeDir)
  const surface = VALID_SURFACES.has(opts.surface) ? opts.surface : detectSurface(host, input)
  const sessionId = extractSessionId(host, input)
  const workspaces = extractWorkspaces(host, input)
  const workspace = workspaces[0] ?? NO_WORKSPACE
  const promptText = String(input.lastUserInput ?? input.prompt ?? '').trim()

  maybeSyncAgyAppEndpoint(homeDir, surface, workspace, input, sessionId)

  if (host === 'codex' && event === 'Stop' && input.stop_hook_active === true) {
    return formatHostOutput(host, event, {})
  }

  const isWorker = isKnownWorkerSession(homeDir, sessionId, input, promptText)
  if (event === 'PreToolUse') {
    const prePolicy = loadPolicy(homeDir)
    const preEffectiveMode = resolveEffectiveMode(prePolicy, surface)
    const isUnmanagedPassthrough = !isWorker && process.env.SA_RESIDENT_ROUTER_SELF !== '1' && preEffectiveMode !== 'auto-route'
    const adminBlockReason = checkAdminIsolationBlock(input, homeDir, workspace, isWorker, isUnmanagedPassthrough)
    if (adminBlockReason) {
      return formatHostOutput(host, event, { deny: true, reason: adminBlockReason })
    }
  }

  if (isWorker || process.env.SA_RESIDENT_ROUTER_SELF === '1') {
    return formatHostOutput(host, event, {})
  }

  const transcriptPath = typeof input.transcriptPath === 'string'
    ? input.transcriptPath
    : (typeof input.transcript_path === 'string' ? input.transcript_path : undefined)
  const lsEndpoint = resolveAgyAppLsEndpoint(surface, input, sessionId)
  const isPromptTurn = (host === 'agy' && event === 'PreInvocation' && Number(input.invocationNum ?? 0) === 0)
    || (host === 'codex' && event === 'UserPromptSubmit')

  let effectivePromptText = promptText
  let queuedTriggerOverride = ''
  let queuedUserMessage = ''
  let agyBaseTriggerId = ''
  let agyTailInfo = null
  let agyInjectedState = null

  if (host === 'agy' && event === 'PreInvocation' && isPromptTurn && sessionId) {
    agyTailInfo = inspectTranscriptUserTail(transcriptPath)
    agyBaseTriggerId = computeStableTriggerId(surface, sessionId, input, promptText, transcriptPath, agyTailInfo)
    agyInjectedState = readHookInjectedState(homeDir, sessionId)
    const isAlreadyInjected = agyInjectedState.handledTriggerIds.includes(agyBaseTriggerId)
      || Boolean(
        agyInjectedState.lastInjectedQueued
        && agyTailInfo.hasStepAfterLastUser
        && agyTailInfo.userCount === agyInjectedState.lastInjectedQueued.expectedUserCount
        && promptText === agyInjectedState.lastInjectedQueued.text,
      )
    if (isAlreadyInjected) {
      const queued = peekEarliestUndeliveredUserMessage(input, sessionId)
      const deleted = queued && lsEndpoint
        ? await deleteAgyAgentMessage(lsEndpoint, sessionId, queued.messageId)
        : false
      if (!deleted || !queued) {
        const nextRepeatCount = agyInjectedState.repeatCount + 1
        writeHookInjectedState(homeDir, sessionId, {
          handledTriggerIds: [...agyInjectedState.handledTriggerIds, agyBaseTriggerId],
          lastInjectedQueued: agyInjectedState.lastInjectedQueued,
          repeatCount: nextRepeatCount,
        })
        if (lsEndpoint && nextRepeatCount >= 1) {
          await cancelAgyCascadeInvocation(lsEndpoint, sessionId)
        }
        return { terminationBehavior: 'terminate', injectSteps: [] }
      }
      effectivePromptText = queued.text
      queuedUserMessage = queued.text
      queuedTriggerOverride = `trg-${createHash('sha256').update(`${surface}\0${sessionId}\0queued\0${queued.messageId}\0${queued.text}`).digest('hex').slice(0, 24)}`
    }
  }

  const recordAgyTerminated = () => {
    if (host !== 'agy' || event !== 'PreInvocation' || !isPromptTurn || !sessionId || !agyBaseTriggerId) return
    const prevIds = agyInjectedState?.handledTriggerIds ?? []
    const nextIds = queuedTriggerOverride
      ? [...prevIds, agyBaseTriggerId, queuedTriggerOverride]
      : [...prevIds, agyBaseTriggerId]
    writeHookInjectedState(homeDir, sessionId, {
      handledTriggerIds: nextIds,
      lastInjectedQueued: queuedUserMessage
        ? { expectedUserCount: (agyTailInfo?.userCount ?? 0) + 1, text: queuedUserMessage }
        : null,
      repeatCount: 0,
    })
  }

  const finishTurn = (text, opts = {}) => {
    if (opts.persistInjected !== false) recordAgyTerminated()
    return formatTurnTerminationOutput(host, surface, text, queuedUserMessage)
  }

  const slashMatch = /^\/sa(?:\s+(on|off|status|passthrough|auto-route)(?:\s+(agy-app|agy-cli|codex-cli|inherit))?)?$/i.exec(effectivePromptText)
  if (slashMatch && isPromptTurn) {
    const cmd = (slashMatch[1] || 'status').toLowerCase()
    const targetSurface = slashMatch[2]?.toLowerCase()
    const policy = loadPolicy(homeDir)
    const daemonState = inspectDaemonState(homeDir)
    if (cmd === 'status') {
      let activePolicy = policy
      if (daemonState.state === 'online') {
        const livePolicy = await getCoordinatorPolicy(daemonState, 1200)
        if (livePolicy) activePolicy = livePolicy
      }
      const cur = resolveEffectiveMode(activePolicy, surface)
      const daemonLabel = daemonState.state === 'online'
        ? 'online'
        : daemonState.state === 'confirmed_offline'
          ? 'offline'
          : `unknown（${daemonState.reason}）`
      return finishTurn(
        `[Super Agent Auto-Route Policy] 当前接入端 ${surface} 生效模式=${cur}（default=${activePolicy.defaultMode}, override=${activePolicy.surfaces[surface]}, daemon=${daemonLabel}）。`,
        { persistInjected: false },
      )
    }
    const nextDecision = (cmd === 'on' || cmd === 'auto-route') ? 'auto-route' : 'passthrough'
    const patch = targetSurface && VALID_SURFACES.has(targetSurface)
      ? { surface: targetSurface, mode: nextDecision }
      : (targetSurface === 'inherit'
          ? { surface, mode: 'inherit' }
          : { defaultMode: nextDecision, resetSurfaces: true })
    if (daemonState.state === 'unknown') {
      return finishTurn(
        `[Super Agent Auto-Route Policy] Coordinator 状态未知（${daemonState.reason}），已中止离线策略改写，请用 /sa status 核实。`,
        { persistInjected: false },
      )
    }
    let nextPolicy = policy
    if (daemonState.state === 'online') {
      const envTimeout = Number(process.env.SA_HOOK_POLICY_TIMEOUT_MS)
      const postTimeoutMs = Number.isFinite(envTimeout) && envTimeout >= 50 && envTimeout <= 10_000
        ? Math.trunc(envTimeout)
        : 4000
      const postRes = await postCoordinatorPolicy(daemonState, patch, postTimeoutMs)
      if (!postRes.ok || !postRes.policy) {
        const livePolicy = await getCoordinatorPolicy(daemonState, Math.min(1500, postTimeoutMs))
        if (livePolicy) {
          const liveEff = resolveEffectiveMode(livePolicy, surface)
          const failHeader = postRes.timedOut
            ? '策略切换请求超时'
            : (postRes.status ? `策略切换失败（HTTP ${postRes.status}${postRes.error ? `: ${postRes.error.slice(0, 120)}` : ''}）` : '策略切换请求异常')
          return finishTurn(
            `[Super Agent Auto-Route Policy] ${failHeader}；重查确认当前生效策略：default=${livePolicy.defaultMode}，当前 ${surface} 生效=${liveEff}。`,
          )
        }
        return finishTurn(
          `[Super Agent Auto-Route Policy] 策略切换请求${postRes.timedOut ? '超时' : '失败'}且无法重查确认，切换结果未知，请用 /sa status 核实。`,
        )
      }
      nextPolicy = postRes.policy
    }
    if (daemonState.state === 'confirmed_offline') {
      const dbPath = join(homeDir, 'state.sqlite')
      const walPath = `${dbPath}-wal`
      const policyPath = join(homeDir, 'auto-route-policy.json')
      const hasDbContent = (existsSync(dbPath) && statSync(dbPath).size > 0)
        || (existsSync(walPath) && statSync(walPath).size > 0)
      if (hasDbContent || existsSync(policyPath)) {
        try {
          execFileSync(
            TRUSTED_NODE_BIN,
            [TRUSTED_CLI_SCRIPT, 'backup', '--home', homeDir, '--reason', 'policy-change'],
            { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
          )
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          return finishTurn(
            `[Super Agent Auto-Route Policy] 离线策略切换前自动备份失败，已中止改写：${detail.slice(0, 160)}。`,
          )
        }
      }
      nextPolicy = {
        version: policy.version + 1,
        defaultMode: patch.defaultMode ?? policy.defaultMode,
        surfaces: {
          ...policy.surfaces,
          ...(patch.surface && patch.mode ? { [patch.surface]: patch.mode } : {}),
          ...(patch.defaultMode ? { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' } : {}),
        },
        updatedAt: new Date().toISOString(),
      }
      safeWriteAtomic(policyPath, nextPolicy)
    }
    const eff = resolveEffectiveMode(nextPolicy, surface)
    return finishTurn(
      `[Super Agent Auto-Route Policy] 已切换完成：default=${nextPolicy.defaultMode}，当前 ${surface} 生效=${eff}。`,
    )
  }

  const directMatch = isPromptTurn ? effectivePromptText.match(/^\/direct(?:\s+([\s\S]*))?$/i) : null
  if (directMatch) {
    if (sessionId) {
      grantDirectTurn(homeDir, sessionId)
      clearHookInjectedState(homeDir, sessionId)
    }
    return formatHostOutput(host, event, {
      context: '[Super Agent Direct Turn] 本回合已通过 /direct 授权直通执行（免除 Auto-Route Gate 只读拦截，不派发 Worker，仅本回合有效）。请直接完成用户请求，不要调用 sa_submit。',
    })
  }
  if (isPromptTurn && sessionId) {
    revokeDirectTurn(homeDir, sessionId)
  }

  const policy = loadPolicy(homeDir)
  const effectiveMode = resolveEffectiveMode(policy, surface)
  const pushClaimMatch = host === 'agy' && event === 'PreInvocation' && isPromptTurn
    ? (/^\[后台回执\]\s+([a-f0-9-]{8,64})$/i.exec(effectivePromptText)
      || /^\[后台回执\]\s+同步结果$/.exec(effectivePromptText))
    : null
  if (pushClaimMatch) {
    const pushDaemon = readLiveDaemon(homeDir)
    if (!pushDaemon || !sessionId) {
      return finishTurn('[后台回执] 回执凭证无法校验当前会话，已拦截。')
    }
    let claim = null
    try {
      const claimPayload = {
        ...(pushClaimMatch[1] ? { nonce: pushClaimMatch[1] } : {}),
        surface,
        clientSessionId: sessionId,
        workspace,
      }
      const res = await fetch(`http://127.0.0.1:${pushDaemon.port}/router/push-claim`, {
        method: 'POST',
        signal: AbortSignal.timeout(5_000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pushDaemon.authToken}`,
        },
        body: JSON.stringify(claimPayload),
      })
      if (res.ok) claim = await res.json()
    } catch {}
    if (!claim || typeof claim.markdown !== 'string') {
      return finishTurn('[后台回执] 回执凭证已失效或不属于当前会话，已拦截。')
    }
    const ackBuckets = new Map()
    if (Array.isArray(claim.acks)) {
      for (const entry of claim.acks) {
        if (!entry?.ackId) continue
        const targetWs = typeof entry.workspace === 'string' && entry.workspace.trim() ? entry.workspace.trim() : workspace
        let bucket = ackBuckets.get(targetWs)
        if (!bucket) {
          bucket = new Set()
          ackBuckets.set(targetWs, bucket)
        }
        bucket.add(entry.ackId)
      }
    } else if (Array.isArray(claim.ackIds) && claim.ackIds.length > 0) {
      ackBuckets.set(workspace, new Set(claim.ackIds.filter(v => typeof v === 'string' && v)))
    }
    if (ackBuckets.size > 0) {
      confirmOutbox = () => Promise.allSettled(
        [...ackBuckets.entries()].map(([targetWs, ackSet]) => postCoordinator(pushDaemon, '/router/heartbeat', {
          surface,
          clientSessionId: sessionId,
          workspace: targetWs,
          ackOutbox: [...ackSet],
          deliveryProof: { kind: 'stdout_sink', at: new Date().toISOString() },
        }, 1_000)),
      )
    }
    return finishTurn(claim.markdown)
  }
  const takeover = effectiveMode !== 'auto-route' && isPromptTurn && /^\/sa\s+takeover\s+(T-\d+)\s+(\d+)$/i.exec(effectivePromptText)
  if (sessionId && takeover) {
    const daemon = readLiveDaemon(homeDir)
    const id = takeover[1].toUpperCase()
    const action = 'takeover'
    const foregroundRevision = Number(takeover[2])
    const result = daemon && await postCoordinator(daemon, '/router/foreground', {
      surface, clientSessionId: sessionId, workspace, id, action, foregroundRevision, opId: randomUUID(),
    }, 1500).catch(() => null)
    const receipt = !result ? '未取得确认，先用 sa_status 核对当前持有者和前台版本，禁止自动重试。'
      : takeover ? '已接管，前台版本 ' + result.foregroundRevision + '。执行位置未改变。'
      : '操作编号 ' + result.opId + '，当前状态 ' + result.status + '。'
    return finishTurn('[Super Agent] ' + id + ' ' + receipt)
  }

  const fastFollowMatch = effectiveMode !== 'auto-route' && isPromptTurn ? effectivePromptText.match(/^\/(?:sa-follow|t)\s+(T-\d+)\s+([\s\S]+)$/i) : null
  if (fastFollowMatch) {
    const ticketId = fastFollowMatch[1].toUpperCase()
    const versioned = /^v(\d+)\s+([\s\S]+)$/.exec(fastFollowMatch[2])
    const followText = (versioned?.[2] ?? fastFollowMatch[2]).trim()
    const daemon = readLiveDaemon(homeDir)
    if (daemon && followText) {
      const res = await postCoordinator(daemon, '/events', {
        source: 'local',
        thread: `local:${ticketId}`, surface, clientSessionId: sessionId,
        ...(versioned ? { foregroundRevision: Number(versioned[1]) } : {}),
        workspace,
        text: followText,
        human: true,
      }, 1500)
      if (res && res.route === 'fast_path_direct') {
        return finishTurn(
          `[Super Agent Fast Path 直通] 已通过 Thread 订阅直接将补充指令送达工单 ${ticketId}（绕过 Router，0 拆单开销）。`,
        )
      }
    }
  }

  const HOST_NATIVE_CONTROL_COMMANDS = new Set([
    'compact', 'help', 'clear', 'model', 'models', 'exit', 'quit', 'reset', 'new',
    'status', 'config', 'settings', 'login', 'logout', 'mcp', 'hooks', 'skills',
    'agents', 'plugins', 'memory', 'init', 'permissions', 'doctor', 'version',
    'cost', 'usage', 'fork', 'resume', 'sessions', 'copy', 'vim', 'theme',
    'feedback', 'release-notes',
  ])
  if (isPromptTurn && (surface === 'agy-app' || surface === 'agy-cli') && process.env.SA_ENFORCE_AGY_VERSION_GUARD !== '0') {
    const versionOverride = process.env.SA_AGY_VERSION_OVERRIDE?.trim() || ''
    let compatSupported = true
    let compatReason = ''
    if (versionOverride) {
      const m = /(\d+)\.(\d+)\.(\d+)/.exec(versionOverride)
      if (!m) {
        compatSupported = false
        compatReason = `unparseable version ${versionOverride}`
      } else {
        const major = Number(m[1]); const minor = Number(m[2]); const patch = Number(m[3])
        compatSupported = major === 1 && ((minor === 5 && patch >= 29) || minor === 6)
        if (!compatSupported) compatReason = `unsupported AGY version ${major}.${minor}.${patch}`
      }
    } else {
      try {
        const info = JSON.parse(readFileSync(join(homeDir, 'daemon.json'), 'utf8'))
        if (info?.hostCompatibility && info.hostCompatibility.supported === false) {
          compatSupported = false
          compatReason = String(info.hostCompatibility.reason ?? 'unsupported host version')
        }
      } catch {}
    }
    if (!compatSupported) {
      process.stderr.write(`[super-agent] host compatibility fallback to passthrough: ${compatReason}\n`)
      return formatHostOutput(host, event, {})
    }
  }

  if (isPromptTurn) {
    const leadingSlash = /^\/([a-z][a-z0-9:_-]*)(?:\s|$)/i.exec(effectivePromptText)
    if (leadingSlash) {
      const cmdName = leadingSlash[1].toLowerCase()
      const isSaOwn = cmdName === 'sa' || cmdName === 'sa-follow' || cmdName === 't' || cmdName === 'direct'
      const isHostNativeControl = HOST_NATIVE_CONTROL_COMMANDS.has(cmdName)
      if (!isSaOwn && isHostNativeControl) {
        return formatHostOutput(host, event, {})
      }
    }
  }

  if (effectiveMode !== 'auto-route') {
    return formatHostOutput(host, event, {})
  }

  const daemon = readLiveDaemon(homeDir)
  if (!daemon) {
    return formatHostOutput(host, event, {})
  }

  if (event === 'PreToolUse') {
    if (hasActiveDirectTurn(homeDir, sessionId)) {
      return formatHostOutput(host, event, {})
    }

    const toolCall = input.toolCall && typeof input.toolCall === 'object' ? input.toolCall : null
    const toolName = String(toolCall?.name ?? input.tool_name ?? input.toolName ?? '').trim()
    const toolArgs = (toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args
      : (input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}))

    if (
      toolName.startsWith('sa_')
      || toolName.startsWith('mcp__super-agent__')
      || toolName.startsWith('mcp__super_agent__')
      || (toolName === 'call_mcp_tool' && toolArgs.ServerName === 'super-agent')
    ) {
      return formatHostOutput(host, event, {})
    }

    const deny = reason => formatHostOutput(host, event, {
      deny: true,
      reason: `${reason}当前自动路由（Auto-Route Gate）已启用，业务请求由全局常驻轻量 Router 统一协调。请通过常驻 Router 或调用 sa_submit（surface="${surface}", clientSessionId="${sessionId}", workspace="${workspace}", tasks=[...]）派发给后台 Worker 执行；如需前台直接执行当前回合，请以 /direct 开头。`,
    })

    if (toolName === 'schedule') {
      return deny('禁止主会话使用 schedule 定时轮询盯梢后台工单（应使用 super-agent await-outbox 响应式唤醒或等待回投）。')
    }

    if (FILE_WRITE_TOOLS.has(toolName)) {
      const targets = extractWriteTargets(toolName, toolArgs)
      if (targets.length === 0) return deny(`禁止主会话直接调用写工具 ${toolName}。`)
      const baseDir = workspace === NO_WORKSPACE ? homedir() : workspace
      const allSafe = targets.every(t => isSafeArtifact(canonicalizePath(t, baseDir), sessionId))
      return allSafe ? formatHostOutput(host, event, {}) : deny(`禁止主会话直接修改文件（${targets[0]}）。`)
    }

    if (SHELL_TOOLS.has(toolName)) {
      const cmdLine = String(toolArgs.CommandLine ?? toolArgs.command ?? toolArgs.cmd ?? '').trim()
      if (!cmdLine || isReadOnlyShell(cmdLine, homeDir)) return formatHostOutput(host, event, {})
      return deny(`禁止主会话直接执行变更型 Shell 命令（${cmdLine.slice(0, 80)}）。`)
    }

    return formatHostOutput(host, event, {})
  }

  if (event === 'PostToolUse') {
    return formatHostOutput(host, event, {})
  }

  if (event === 'SessionStart') {
    if (sessionId) {
      await postCoordinator(daemon, '/router/heartbeat', {
        surface,
        clientSessionId: sessionId,
        workspace,
        ...(workspaces.length > 1 ? { workspaces } : {}),
        status: 'idle',
        transcriptPath,
        isSessionStart: true,
        ...(lsEndpoint ? { lsEndpoint } : {}),
      }, 700)
    }
    return formatHostOutput(host, event, {})
  }

  if (event === 'Stop') {
    const wasDirectTurn = Boolean(sessionId) && hasActiveDirectTurn(homeDir, sessionId)
    if (sessionId) {
      revokeDirectTurn(homeDir, sessionId)
      await postCoordinator(daemon, '/router/heartbeat', {
        surface,
        clientSessionId: sessionId,
        workspace,
        ...(workspaces.length > 1 ? { workspaces } : {}),
        status: 'idle',
        ...(wasDirectTurn ? { isDirectTurn: true } : {}),
        transcriptPath,
        ...(lsEndpoint ? { lsEndpoint } : {}),
      }, 700).catch(() => null)
    }
    return formatHostOutput(host, event, {})
  }

  if (isPromptTurn) {
    const mediaPaths = Array.isArray(agyTailInfo?.lastUserMediaPaths)
      ? agyTailInfo.lastUserMediaPaths
      : (transcriptPath ? inspectTranscriptUserTail(transcriptPath).lastUserMediaPaths : [])
    const hasInlineRichMedia = hasRichMediaAttachment(input, effectivePromptText)
    if (hasInlineRichMedia && (!mediaPaths || mediaPaths.length === 0)) {
      return finishTurn(
        '检测到图片或附件上下文；请改用 /direct <指令> 由当前窗口多模态模型直接处理，避免丢失附件内容。',
      )
    }
    if (mediaPaths && mediaPaths.length > 0) {
      effectivePromptText = `${effectivePromptText}\n\n[用户随消息上传的本地附件路径: ${mediaPaths.join(', ')}]`
    }
    if (!sessionId) {
      return formatHostOutput(host, event, {})
    }
    const triggerId = queuedTriggerOverride || agyBaseTriggerId || computeStableTriggerId(surface, sessionId, input, effectivePromptText, transcriptPath)
    let turn = null
    let turnError = null
    let turnHttpStatus = 0
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/router/turn`, {
        method: 'POST',
        signal: AbortSignal.timeout(23_500),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.authToken}`,
        },
        body: JSON.stringify({
          surface,
          clientSessionId: sessionId,
          workspace,
          ...(workspaces.length > 1 ? { workspaces } : {}),
          text: effectivePromptText,
          triggerId,
          requireOutboxAck: true,
          transcriptPath,
          ...(lsEndpoint ? { lsEndpoint } : {}),
        }),
      })
      turnHttpStatus = res.status
      if (res.ok) turn = await res.json()
    } catch (err) {
      turnError = err
    }
    if (!turn) {
      const errDetail = turnHttpStatus > 0
        ? `HTTP ${turnHttpStatus}`
        : String(turnError?.message ?? 'timeout')
      process.stderr.write(`[super-agent] router unavailable (${errDetail}), falling back to passthrough\n`)
      return formatHostOutput(host, event, {})
    }
    if (Array.isArray(turn.deliveredOutbox)) {
      const acksByWorkspace = new Map()
      for (const item of turn.deliveredOutbox) {
        if (!item?.ackId) continue
        const targetWs = typeof item.workspace === 'string' && item.workspace.trim() ? item.workspace.trim() : workspace
        let bucket = acksByWorkspace.get(targetWs)
        if (!bucket) {
          bucket = new Set()
          acksByWorkspace.set(targetWs, bucket)
        }
        bucket.add(item.ackId)
      }
      if (acksByWorkspace.size > 0) {
        confirmOutbox = () => Promise.allSettled(
          [...acksByWorkspace.entries()].map(([targetWs, ackSet]) => postCoordinator(daemon, '/router/heartbeat', {
            surface, clientSessionId: sessionId, workspace: targetWs, ackOutbox: [...ackSet],
          }, 800)),
        )
      }
    }
    const rendered = formatOutboxReceipts(turn.deliveredOutbox, turn.reply, surface === 'agy-app')
    return finishTurn(rendered)
  }

  return formatHostOutput(host, event, {})
}

runHook()
  .catch(() => ({}))
  .then(async out => {
    try {
      const bytes = Buffer.from(`${JSON.stringify(out ?? {})}\n`)
      let offset = 0
      while (offset < bytes.length) {
        const written = writeSync(1, bytes, offset, bytes.length - offset)
        if (written <= 0) throw new Error('Hook 输出未完成')
        offset += written
      }
      await confirmOutbox?.()
    } catch {}
    process.exit(0)
  })
