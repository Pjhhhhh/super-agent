/** @author Pjh */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isNoWorkspace } from '../contracts.ts'

export interface AgyAppEndpointInfo {
  readonly address: string
  readonly csrfToken: string
  readonly projects?: Readonly<Record<string, string>>
  readonly updatedAt: string
}

export interface AgyAppPushEndpoint {
  readonly address: string
  readonly csrfToken: string
}

export interface AgyAppIdleState {
  readonly ok: boolean
  readonly idle: boolean
}

export interface AgyAppPushTransport {
  probeConversationIdle(endpoint: AgyAppPushEndpoint, conversationId: string): Promise<AgyAppIdleState>
  sendSyncTrigger(endpoint: AgyAppPushEndpoint, conversationId: string, text: string): Promise<boolean>
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function isPidAliveLocal(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'EPERM'
  }
}

function collectAncestorPidsLocal(maxHops = 6): Set<number> {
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

function writeEndpointAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, filePath)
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
  const obj = asRecord(parsed)
  const address = typeof obj.address === 'string' ? obj.address.trim() : ''
  const csrfToken = typeof obj.csrfToken === 'string' ? obj.csrfToken.trim() : ''
  if (!address || !csrfToken || !isLoopbackLsAddress(address)) return null
  let projects: Record<string, string> | undefined
  if (typeof obj.projects === 'object' && obj.projects !== null && !Array.isArray(obj.projects)) {
    const entries: Record<string, string> = {}
    for (const [k, v] of Object.entries(asRecord(obj.projects))) {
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
  writeEndpointAtomic(endpointPath, record)
}

export function resolveAgyAppLsEndpoint(
  surface: string,
  input: Record<string, unknown> = {},
  sessionId = '',
): AgyAppPushEndpoint | null {
  if (surface !== 'agy-app') return null
  const address = process.env.ANTIGRAVITY_LS_ADDRESS?.trim()
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim()
  if (address && csrfToken) {
    try {
      const normalized = normalizeLoopbackLsBaseUrl(address)
      return { address: normalized, csrfToken }
    } catch {
      return null
    }
  }
  let daemonDir = ''
  const overrideDir = process.env.SA_AGY_DAEMON_DIR?.trim()
  if (overrideDir) {
    daemonDir = overrideDir
  } else {
    const rawTp = String(input.transcriptPath ?? input.transcript_path ?? input.artifactDirectoryPath ?? '').replaceAll(
      '\\',
      '/',
    )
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
  let files: string[] = []
  try {
    files = readdirSync(daemonDir).filter(name => /^hub_\d+\.json$/i.test(name))
  } catch {
    return null
  }
  const active: Array<{ pid: number; httpPort: number; csrfToken: string }> = []
  for (const name of files) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(daemonDir, name), 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
      const obj = asRecord(parsed)
      const pid = obj.pid
      const httpPort = obj.httpPort
      const tok = typeof obj.csrfToken === 'string' ? obj.csrfToken.trim() : ''
      if (
        typeof pid === 'number'
        && Number.isSafeInteger(pid)
        && pid > 1
        && isPidAliveLocal(pid)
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
  const ancestors = collectAncestorPidsLocal(6)
  const chosen = active.find(entry => ancestors.has(entry.pid)) ?? (active.length === 1 ? active[0] : null)
  if (!chosen) return null
  return {
    address: `http://127.0.0.1:${chosen.httpPort}`,
    csrfToken: chosen.csrfToken,
  }
}

export function maybeSyncAgyAppEndpoint(
  homeDir: string,
  surface: string,
  workspace: string,
  input: Record<string, unknown> = {},
  sessionId = '',
): void {
  if (surface !== 'agy-app') return
  const ep = resolveAgyAppLsEndpoint(surface, input, sessionId)
  if (!ep) return
  try {
    const endpointPath = join(homeDir, 'agy-app-endpoint.json')
    let projects: Record<string, string> = {}
    if (existsSync(endpointPath)) {
      try {
        const old: unknown = JSON.parse(readFileSync(endpointPath, 'utf8'))
        const oldObj = asRecord(old)
        if (typeof oldObj.projects === 'object' && oldObj.projects !== null && !Array.isArray(oldObj.projects)) {
          projects = Object.fromEntries(
            Object.entries(asRecord(oldObj.projects)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
          )
        }
      } catch {}
    }
    const projectId = process.env.ANTIGRAVITY_PROJECT_ID?.trim()
    if (projectId && workspace && !isNoWorkspace(workspace)) {
      projects[workspace] = projectId
    }
    writeEndpointAtomic(endpointPath, {
      address: ep.address,
      csrfToken: ep.csrfToken,
      ...(Object.keys(projects).length ? { projects } : {}),
      updatedAt: new Date().toISOString(),
    })
  } catch {}
}

export function createAgyAppConnectRpcTransport(): AgyAppPushTransport {
  return {
    async probeConversationIdle(endpoint, conversationId) {
      const baseUrl = normalizeLoopbackLsBaseUrl(endpoint.address)
      const stateRes = await fetch(`${baseUrl}/product.v1.ConversationService/GetConversation`, {
        method: 'POST',
        signal: AbortSignal.timeout(4_000),
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': endpoint.csrfToken,
        },
        body: JSON.stringify({ conversationId }),
      })
      if (!stateRes.ok) return { ok: false, idle: false }
      const stateBody = asRecord(await stateRes.json().catch(() => ({})))
      const directState = asRecord(stateBody.state)
      const nestedConv = asRecord(stateBody.conversation)
      const nestedState = asRecord(nestedConv.state)
      const runState = typeof directState.runState === 'string' && directState.runState.trim()
        ? directState.runState.trim()
        : (typeof nestedState.runState === 'string' ? nestedState.runState.trim() : '')
      const hasQueuedSteps = (Array.isArray(directState.queuedSteps) && directState.queuedSteps.length > 0)
        || (Array.isArray(nestedState.queuedSteps) && nestedState.queuedSteps.length > 0)
      return {
        ok: true,
        idle: runState === 'RUN_STATE_IDLE' && !hasQueuedSteps,
      }
    },
    async sendSyncTrigger(endpoint, conversationId, text) {
      const baseUrl = normalizeLoopbackLsBaseUrl(endpoint.address)
      const pushRes = await fetch(`${baseUrl}/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage`, {
        method: 'POST',
        signal: AbortSignal.timeout(5_000),
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': endpoint.csrfToken,
        },
        body: JSON.stringify({
          cascadeId: conversationId,
          items: [{ text }],
        }),
      })
      return pushRes.ok
    },
  }
}

export async function deleteAgyAgentMessage(
  lsEndpoint: AgyAppPushEndpoint | null,
  sessionId: string,
  messageId: string,
): Promise<boolean> {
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

export async function cancelAgyCascadeInvocation(
  lsEndpoint: AgyAppPushEndpoint | null,
  sessionId: string,
): Promise<boolean> {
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
