import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { collectAncestorPids, isPidAlive, safeWriteAtomic, sha256Hex } from './state.ts'
import {
  type HookInjectedState,
  type HookInput,
  isRecord,
  type LastInjectedQueued,
  type LsEndpoint,
  NO_WORKSPACE,
  type QueuedUserMessage,
  type SurfaceName,
  type TranscriptTailInfo,
  type UndeliveredAgyMessages,
} from './types.ts'

interface ProtoVarint {
  readonly value: number
  readonly next: number
}

type ProtoField =
  | { readonly fieldNo: number; readonly wire: 0; readonly value: number }
  | { readonly fieldNo: number; readonly wire: 2; readonly value: Buffer }

export function resolveAgyAppLsEndpoint(
  surface: SurfaceName,
  input: HookInput = {},
  sessionId = '',
): LsEndpoint | null {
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
      const obj: unknown = JSON.parse(readFileSync(join(daemonDir, name), 'utf8'))
      if (!isRecord(obj)) continue
      const pid = obj.pid
      const httpPort = obj.httpPort
      const tok = typeof obj.csrfToken === 'string' ? obj.csrfToken.trim() : ''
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

export function maybeSyncAgyAppEndpoint(
  homeDir: string,
  surface: SurfaceName,
  workspace: string,
  input: HookInput = {},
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
        if (isRecord(old) && isRecord(old.projects)) {
          projects = Object.fromEntries(
            Object.entries(old.projects).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
          )
        }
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

function hookInjectedPath(homeDir: string, sessionId: string): string | null {
  if (!sessionId) return null
  return join(homeDir, 'hook-injected', `${sha256Hex(sessionId)}.json`)
}

export function readHookInjectedState(homeDir: string, sessionId: string): HookInjectedState {
  const file = hookInjectedPath(homeDir, sessionId)
  if (!file || !existsSync(file)) {
    return { handledTriggerIds: [], lastInjectedQueued: null, repeatCount: 0 }
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isRecord(raw)) {
      return { handledTriggerIds: [], lastInjectedQueued: null, repeatCount: 0 }
    }
    const handledTriggerIds = Array.isArray(raw.handledTriggerIds)
      ? raw.handledTriggerIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())).slice(-32)
      : []
    const lastQueued = isRecord(raw.lastInjectedQueued) ? raw.lastInjectedQueued : null
    const lastInjectedQueued: LastInjectedQueued | null = lastQueued
      && typeof lastQueued.expectedUserCount === 'number'
      && Number.isSafeInteger(lastQueued.expectedUserCount)
      && typeof lastQueued.text === 'string'
      ? { expectedUserCount: lastQueued.expectedUserCount, text: lastQueued.text }
      : null
    const repeatCount = typeof raw.repeatCount === 'number' && Number.isSafeInteger(raw.repeatCount) && raw.repeatCount >= 0
      ? raw.repeatCount
      : 0
    const pendingForegroundContext = typeof raw.pendingForegroundContext === 'string' && raw.pendingForegroundContext.trim()
      ? raw.pendingForegroundContext.slice(0, 2000)
      : null
    return { handledTriggerIds, lastInjectedQueued, repeatCount, pendingForegroundContext }
  } catch {
    return { handledTriggerIds: [], lastInjectedQueued: null, repeatCount: 0 }
  }
}

export function writeHookInjectedState(homeDir: string, sessionId: string, state: HookInjectedState): void {
  const file = hookInjectedPath(homeDir, sessionId)
  if (!file) return
  try {
    const handledTriggerIds = Array.isArray(state.handledTriggerIds)
      ? [...new Set(state.handledTriggerIds.filter(id => typeof id === 'string' && Boolean(id.trim())))].slice(-32)
      : []
    safeWriteAtomic(file, {
      handledTriggerIds,
      lastInjectedQueued: state.lastInjectedQueued ?? null,
      repeatCount: Number.isSafeInteger(state.repeatCount) && state.repeatCount >= 0 ? state.repeatCount : 0,
      pendingForegroundContext: typeof state.pendingForegroundContext === 'string' && state.pendingForegroundContext.trim()
        ? state.pendingForegroundContext.slice(0, 2000)
        : null,
      updatedAt: new Date().toISOString(),
    })
  } catch {}
}

export function clearHookInjectedState(homeDir: string, sessionId: string): void {
  const file = hookInjectedPath(homeDir, sessionId)
  if (!file) return
  try { unlinkSync(file) } catch {}
}

function readProtoVarint(buf: Buffer, offset: number): ProtoVarint | null {
  let result = 0
  let shift = 0
  let pos = offset
  while (pos < buf.length) {
    const byte = buf[pos++]
    result += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos }
    }
    shift += 7
    if (shift > 53) return null
  }
  return null
}

function iterProtoFields(buf: Buffer): ProtoField[] {
  const fields: ProtoField[] = []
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
      fields.push({ fieldNo, wire: 0, value: val.value })
    } else if (wire === 1) {
      if (pos + 8 > buf.length) break
      pos += 8
    } else if (wire === 2) {
      const len = readProtoVarint(buf, pos)
      if (!len || len.value < 0 || len.next + len.value > buf.length) break
      pos = len.next
      fields.push({ fieldNo, wire: 2, value: buf.subarray(pos, pos + len.value) })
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

function extractUserTextFromStepPayload(stepPayloadB64: unknown): string {
  if (typeof stepPayloadB64 !== 'string' || !stepPayloadB64.trim()) return ''
  try {
    const raw = Buffer.from(stepPayloadB64, 'base64')
    for (const outer of iterProtoFields(raw)) {
      if (outer.fieldNo !== 19 || outer.wire !== 2) continue
      const itemTexts: string[] = []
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

function resolveBrainSessionDir(input: HookInput, sessionId: string): string | null {
  const rawTp = String(input.transcriptPath ?? input.transcript_path ?? input.artifactDirectoryPath ?? '').replaceAll(
    '\\',
    '/',
  )
  const match = /^(.*\/brain\/([^/]+))(?:\/|$)/.exec(rawTp)
  if (!match) return null
  if (sessionId && match[2] !== sessionId) return null
  return match[1]
}

export function extractPlainUserRequestText(contentRaw: string): string {
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(contentRaw)
  return m ? m[1].trim() : contentRaw.trim()
}

export function inspectUndeliveredAgyMessages(input: HookInput, sessionId: string): UndeliveredAgyMessages {
  const empty: UndeliveredAgyMessages = { earliestUser: null, hasNonUser: false }
  const brainDir = resolveBrainSessionDir(input, sessionId)
  if (!brainDir) return empty
  const messagesDir = join(brainDir, '.system_generated', 'messages')
  const undeliveredDir = join(messagesDir, 'undelivered')
  if (!existsSync(undeliveredDir)) return empty
  let names: string[] = []
  try {
    names = readdirSync(undeliveredDir).filter(name => name && !name.startsWith('.') && !name.includes('/') && !name.includes('..'))
  } catch {
    return empty
  }
  const candidates: Array<{ messageId: string; text: string; ts: number }> = []
  let hasNonUser = false
  for (const messageId of names) {
    const file = join(messagesDir, `${messageId}.json`)
    if (!existsSync(file)) continue
    try {
      const obj: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (!isRecord(obj)) continue
      if (sessionId && typeof obj.recipient === 'string' && obj.recipient && obj.recipient !== sessionId) continue
      const sender = typeof obj.sender === 'string' ? obj.sender.trim() : ''
      if (sender !== 'user') {
        if (sender) hasNonUser = true
        continue
      }
      const text = extractUserTextFromStepPayload(obj.stepPayload)
        || (typeof obj.text === 'string' ? obj.text.trim() : '')
      if (!text) continue
      const ts = typeof obj.timestamp === 'string' ? (Date.parse(obj.timestamp) || 0) : 0
      candidates.push({ messageId, text, ts })
    } catch {}
  }
  if (candidates.length === 0) return { earliestUser: null, hasNonUser }
  candidates.sort((a, b) => (a.ts - b.ts) || a.messageId.localeCompare(b.messageId))
  return { earliestUser: { messageId: candidates[0].messageId, text: candidates[0].text }, hasNonUser }
}

export function peekEarliestUndeliveredUserMessage(input: HookInput, sessionId: string): QueuedUserMessage | null {
  return inspectUndeliveredAgyMessages(input, sessionId).earliestUser
}

export function isAgyNonUserReactiveWakeup(
  tail: TranscriptTailInfo,
  promptText: string,
  undelivered: UndeliveredAgyMessages,
): boolean {
  return tail.hasStepAfterLastUser
    && !undelivered.earliestUser
    && undelivered.hasNonUser
    && (!promptText || !tail.lastUserText || promptText === tail.lastUserText)
}

export async function deleteAgyAgentMessage(
  lsEndpoint: LsEndpoint | null,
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
  lsEndpoint: LsEndpoint | null,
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

export function inspectTranscriptUserTail(transcriptPath: string | undefined): TranscriptTailInfo {
  const empty: TranscriptTailInfo = { userCount: 0, lastUserMarker: '', hasStepAfterLastUser: false, lastUserMediaPaths: [] }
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
    let lastUserMediaPaths: string[] = []
    let lastUserText = ''
    const collectMediaPaths = (row: Record<string, unknown>, contentRaw: string): string[] => {
      const found: string[] = []
      const pushCandidate = (raw: unknown): void => {
        if (typeof raw !== 'string') return
        const p = raw.trim().replace(/^file:\/\//i, '')
        if (!p || !p.startsWith('/') || p.includes('\0') || p.includes('\n')) return
        if (!found.includes(p)) found.push(p)
      }
      for (const field of [row.media, row.attachments]) {
        if (!Array.isArray(field)) continue
        for (const item of field) {
          if (typeof item === 'string') pushCandidate(item)
          else if (isRecord(item)) {
            pushCandidate(item.path ?? item.filePath ?? item.uri ?? item.url)
          }
        }
      }
      if (contentRaw.includes('<ADDITIONAL_METADATA>')) {
        const cleanedMeta = contentRaw.replace(/<SKILL>[\s\S]*?<\/SKILL>/gi, ' ')
        for (const m of cleanedMeta.matchAll(/(?:file:\/\/)?(\/[^\s"'<>]+\.(?:png|jpe?g|webp|gif|pdf|txt|md|csv|json))/gi)) {
          if (m[1]) pushCandidate(m[1])
        }
      }
      return found
    }
    const processLine = (rawLine: string): void => {
      const line = rawLine.trim()
      if (!line) return
      try {
        const row: unknown = JSON.parse(line)
        if (!isRecord(row)) return
        const t = String(row.type ?? '').toUpperCase()
        if (t === 'USER_INPUT' || row.role === 'user') {
          userCount += 1
          hasStepAfterLastUser = false
          const contentRaw = typeof row.content === 'string'
            ? row.content
            : (Array.isArray(row.content)
                ? row.content.map(c => (isRecord(c) ? String(c.text ?? '') : '')).join('')
                : String(row.text ?? ''))
          const contentDigest = createHash('sha256').update(contentRaw).digest('hex').slice(0, 16)
          lastUserMarker = `${String(row.step_index ?? userCount)}:${userCount}:${contentDigest}`
          lastUserMediaPaths = collectMediaPaths(row, contentRaw)
          lastUserText = extractPlainUserRequestText(contentRaw)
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
    return { userCount, lastUserMarker, hasStepAfterLastUser, lastUserMediaPaths, lastUserText }
  } catch {
    return empty
  }
}

export function computeStableTriggerId(
  surface: SurfaceName,
  sessionId: string,
  input: HookInput,
  promptText: string,
  transcriptPath: string | undefined,
  tailInfo: TranscriptTailInfo | null = null,
): string {
  const hostTurnId = [
    input.turn_id,
    input.turnId,
    input.request_id,
    input.requestId,
    input.message_id,
    input.messageId,
  ].find((v): v is string => typeof v === 'string' && Boolean(v.trim()))
  if (hostTurnId) {
    const digest = createHash('sha256')
      .update(`${surface}\0${sessionId}\0turn\0${hostTurnId.trim()}\0${promptText}`)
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
