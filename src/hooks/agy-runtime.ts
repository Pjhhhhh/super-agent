import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  isSafeAgySessionId,
  resolveAgyTranscriptLogPath,
  resolveDefaultAgyBrainDir,
} from '../adapters/agy-host.ts'
import {
  cancelAgyCascadeInvocation,
  deleteAgyAgentMessage,
  maybeSyncAgyAppEndpoint,
  resolveAgyAppLsEndpoint,
} from '../adapters/agy-ls-client.ts'
import { safeWriteAtomic, sha256Hex } from './state.ts'
import {
  type HookHost,
  type HookInjectedState,
  type HookInput,
  isRecord,
  type LastInjectedQueued,
  type QueuedUserMessage,
  type SurfaceName,
  type TranscriptTailInfo,
  type UndeliveredAgyMessages,
} from './types.ts'

export {
  cancelAgyCascadeInvocation,
  deleteAgyAgentMessage,
  maybeSyncAgyAppEndpoint,
  resolveAgyAppLsEndpoint,
}

interface ProtoVarint {
  readonly value: number
  readonly next: number
}

type ProtoField =
  | { readonly fieldNo: number; readonly wire: 0; readonly value: number }
  | { readonly fieldNo: number; readonly wire: 2; readonly value: Buffer }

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

export function resolveHookTranscriptPath(
  host: HookHost,
  surface: SurfaceName,
  sessionId: string,
  input: HookInput,
): string | undefined {
  const explicit = typeof input.transcriptPath === 'string'
    ? input.transcriptPath.trim()
    : (typeof input.transcript_path === 'string' ? input.transcript_path.trim() : '')
  if (explicit) return explicit
  if (host !== 'agy' || !sessionId || !isSafeAgySessionId(sessionId)) return undefined
  const brainDir = resolveBrainSessionDir(input, sessionId)
  const candidates: string[] = []
  if (brainDir) {
    candidates.push(
      join(brainDir, '.system_generated', 'logs', 'transcript.jsonl'),
      join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl'),
    )
  }
  const defaultBrain = resolveDefaultAgyBrainDir(surface === 'agy-cli' ? 'agy-cli' : 'agy-app')
  const defaultFull = resolveAgyTranscriptLogPath(defaultBrain, sessionId, 'transcript_full.jsonl')
  const defaultCompact = resolveAgyTranscriptLogPath(defaultBrain, sessionId, 'transcript.jsonl')
  if (defaultCompact) candidates.push(defaultCompact)
  if (defaultFull) candidates.push(defaultFull)
  return candidates.find(p => existsSync(p))
}

export function checkAgyVersionCompatibility(homeDir: string): { supported: boolean; reason: string } {
  const versionOverride = process.env.SA_AGY_VERSION_OVERRIDE?.trim() || ''
  if (versionOverride) {
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(versionOverride)
    if (!m) return { supported: false, reason: `unparseable version ${versionOverride}` }
    const major = Number(m[1])
    const minor = Number(m[2])
    const patch = Number(m[3])
    const supported = major === 1 && ((minor === 5 && patch >= 29) || minor === 6)
    return supported ? { supported: true, reason: '' } : { supported: false, reason: `unsupported AGY version ${major}.${minor}.${patch}` }
  }
  try {
    const info: unknown = JSON.parse(readFileSync(join(homeDir, 'daemon.json'), 'utf8'))
    if (isRecord(info) && isRecord(info.hostCompatibility) && info.hostCompatibility.supported === false) {
      return { supported: false, reason: String(info.hostCompatibility.reason ?? 'unsupported host version') }
    }
  } catch {}
  return { supported: true, reason: '' }
}

export function inspectTranscriptUserTail(transcriptPath: string | undefined): TranscriptTailInfo {
  const empty: TranscriptTailInfo = {
    userCount: 0,
    lastUserMarker: '',
    hasStepAfterLastUser: false,
    lastUserMediaPaths: [],
    hasNativeModelReply: false,
  }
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
    let hasNativeModelReply = false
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
        if (
          t === 'PLANNER_RESPONSE'
          || String(row.source ?? '').toUpperCase() === 'MODEL'
          || String(row.role ?? '').toLowerCase() === 'assistant'
        ) {
          hasNativeModelReply = true
        }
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
    return { userCount, lastUserMarker, hasStepAfterLastUser, lastUserMediaPaths, lastUserText, hasNativeModelReply }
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
