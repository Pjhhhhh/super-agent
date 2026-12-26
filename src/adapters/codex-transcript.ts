/** @author Pjh */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, type Dirent, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ReasoningEffort, TokenUsageSummary } from '../contracts.ts'

const TAIL_WINDOWS = [64 * 1024, 256 * 1024, 1024 * 1024] as const
const MAX_CACHE_ENTRIES = 512
const NEGATIVE_CACHE_TTL_MS = 15_000

const rolloutPathCache = new Map<string, string>()
const missingRolloutCache = new Map<string, number>()
const usageCache = new Map<string, { size: number; mtimeMs: number; summary: TokenUsageSummary | null }>()

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function isSafeThreadId(threadId: string): boolean {
  const trimmed = threadId.trim()
  if (!trimmed) return false
  return !trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('\0') && !trimmed.includes('..')
}

function findRolloutPathRecursive(dir: string, suffix: string, depth: number): string | null {
  if (depth > 4 || !existsSync(dir)) return null
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  entries.sort((a, b) => b.name.localeCompare(a.name))
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(suffix)) {
      return join(dir, entry.name)
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const hit = findRolloutPathRecursive(join(dir, entry.name), suffix, depth + 1)
      if (hit) return hit
    }
  }
  return null
}

export function resolveCodexRolloutPath(options: {
  readonly transcriptPath?: string
  readonly threadId?: string
  readonly codexHomeDir?: string
  readonly skipNegativeCache?: boolean
}): string | null {
  const explicit = options.transcriptPath?.trim()
  if (explicit && existsSync(explicit)) return explicit
  const threadId = options.threadId?.trim() || ''
  if (!isSafeThreadId(threadId)) return null
  const codexHome = options.codexHomeDir?.trim() || process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  const cacheKey = `${resolve(codexHome)}:${threadId}`
  const cached = rolloutPathCache.get(cacheKey)
  if (cached) {
    if (existsSync(cached)) return cached
    rolloutPathCache.delete(cacheKey)
  }
  const nowMs = Date.now()
  if (!options.skipNegativeCache) {
    const missingUntil = missingRolloutCache.get(cacheKey)
    if (missingUntil !== undefined && nowMs < missingUntil) {
      return null
    }
    if (missingUntil !== undefined) {
      missingRolloutCache.delete(cacheKey)
    }
  }
  const sessionsDir = join(codexHome, 'sessions')
  const found = findRolloutPathRecursive(sessionsDir, `-${threadId}.jsonl`, 0)
  if (found) {
    missingRolloutCache.delete(cacheKey)
    if (rolloutPathCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = rolloutPathCache.keys().next().value
      if (oldest) rolloutPathCache.delete(oldest)
    }
    rolloutPathCache.set(cacheKey, found)
    return found
  }
  if (!options.skipNegativeCache) {
    if (missingRolloutCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = missingRolloutCache.keys().next().value
      if (oldest) missingRolloutCache.delete(oldest)
    }
    missingRolloutCache.set(cacheKey, nowMs + NEGATIVE_CACHE_TTL_MS)
  }
  return null
}

function parseTokenCountLine(rawLine: string): TokenUsageSummary | null {
  const trimmed = rawLine.trim()
  if (!trimmed || !trimmed.includes('token_count')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  const obj = asRecord(parsed)
  if (!obj || obj.type !== 'event_msg') return null
  const payload = asRecord(obj.payload)
  if (!payload || payload.type !== 'token_count') return null
  const info = asRecord(payload.info)
  if (!info) return null
  const total = asRecord(info.total_token_usage)
  if (!total) return null

  const inputTokens = nonNegInt(total.input_tokens)
  const cachedInputTokens = nonNegInt(total.cached_input_tokens)
  const cacheWriteInputTokens = nonNegInt(total.cache_write_input_tokens)
  const outputTokens = nonNegInt(total.output_tokens)
  const reasoningOutputTokens = nonNegInt(total.reasoning_output_tokens)
  const totalTokens = nonNegInt(total.total_tokens) || (inputTokens + outputTokens)
  const modelContextWindow = typeof info.model_context_window === 'number' && info.model_context_window > 0
    ? Math.trunc(info.model_context_window)
    : null
  const timestamp = typeof obj.timestamp === 'string' && obj.timestamp.trim()
    ? obj.timestamp.trim()
    : new Date().toISOString()

  if (totalTokens <= 0 && inputTokens === 0 && outputTokens === 0) return null
  return {
    totalTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    modelContextWindow,
    costUsd: null,
    source: 'codex-rollout',
    updatedAt: timestamp,
  }
}

export function readCodexRolloutUsage(options: {
  readonly transcriptPath?: string
  readonly threadId?: string
  readonly codexHomeDir?: string
}): TokenUsageSummary | null {
  const rolloutPath = resolveCodexRolloutPath(options)
  if (!rolloutPath) return null

  let stat: Stats
  try {
    stat = statSync(rolloutPath)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size === 0) return null

  const cacheKey = resolve(rolloutPath)
  const cached = usageCache.get(cacheKey)
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.summary
  }

  let summary: TokenUsageSummary | null = null
  const fd = openSync(rolloutPath, 'r')
  try {
    for (const windowBytes of TAIL_WINDOWS) {
      const readLen = Math.min(stat.size, windowBytes)
      const offset = Math.max(0, stat.size - readLen)
      const buf = Buffer.allocUnsafe(readLen)
      let totalRead = 0
      while (totalRead < readLen) {
        const n = readSync(fd, buf, totalRead, readLen - totalRead, offset + totalRead)
        if (n <= 0) break
        totalRead += n
      }
      let text = buf.subarray(0, totalRead).toString('utf8')
      if (offset > 0) {
        const firstNewline = text.indexOf('\n')
        text = firstNewline === -1 ? '' : text.slice(firstNewline + 1)
      }
      const lines = text.split(/\r?\n/)
      for (let i = lines.length - 1; i >= 0; i--) {
        const hit = parseTokenCountLine(lines[i]!)
        if (hit) {
          summary = hit
          break
        }
      }
      if (summary || readLen >= stat.size) break
    }
  } catch {
    return cached?.summary ?? null
  } finally {
    closeSync(fd)
  }

  if (usageCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = usageCache.keys().next().value
    if (oldest) usageCache.delete(oldest)
  }
  usageCache.set(cacheKey, { size: stat.size, mtimeMs: stat.mtimeMs, summary })
  return summary
}

export interface CodexRolloutBoundary {
  readonly rolloutPath: string | null
  readonly byteOffset: number
  readonly turnContextCount: number
  readonly seenTurnIds: readonly string[]
}

export interface CodexRolloutModelEvidence {
  readonly rolloutPath: string
  readonly turnContextCount: number
  readonly models: readonly string[]
  readonly efforts: readonly ReasoningEffort[]
  readonly latestModel: string | null
  readonly latestEffort: ReasoningEffort | null
  readonly latestAt: string | null
}

function parseEffortToken(value: unknown): ReasoningEffort | null {
  if (typeof value !== 'string') return null
  const lower = value.trim().toLowerCase()
  if (lower === 'low' || lower === 'medium' || lower === 'high' || lower === 'xhigh' || lower === 'max') {
    return lower
  }
  return null
}

function extractPayloadTurnId(payload: Record<string, unknown>): string | null {
  const raw = payload.turn_id ?? payload.turnId
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

export function snapshotCodexRolloutBoundary(options: {
  readonly transcriptPath?: string
  readonly threadId?: string
  readonly codexHomeDir?: string
}): CodexRolloutBoundary {
  const rolloutPath = resolveCodexRolloutPath({ ...options, skipNegativeCache: true })
  if (!rolloutPath || !existsSync(rolloutPath)) {
    return {
      rolloutPath: null,
      byteOffset: 0,
      turnContextCount: 0,
      seenTurnIds: [],
    }
  }
  let buf: Buffer
  try {
    buf = readFileSync(rolloutPath)
  } catch {
    return {
      rolloutPath: null,
      byteOffset: 0,
      turnContextCount: 0,
      seenTurnIds: [],
    }
  }
  let turnContextCount = 0
  const seenTurnIdSet = new Set<string>()
  for (const line of buf.toString('utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes('turn_context')) continue
    let obj: Record<string, unknown> | null = null
    try {
      obj = asRecord(JSON.parse(trimmed))
    } catch {
      continue
    }
    if (!obj || obj.type !== 'turn_context') continue
    const payload = asRecord(obj.payload)
    if (!payload) continue
    turnContextCount += 1
    const rowTurnId = extractPayloadTurnId(payload)
    if (rowTurnId) seenTurnIdSet.add(rowTurnId)
  }
  return {
    rolloutPath,
    byteOffset: buf.length,
    turnContextCount,
    seenTurnIds: [...seenTurnIdSet],
  }
}

export function readCodexRolloutModelEvidence(options: {
  readonly transcriptPath?: string
  readonly threadId?: string
  readonly codexHomeDir?: string
  readonly minTimestamp?: string | null
  readonly boundary?: CodexRolloutBoundary | null
  readonly turnId?: string | null
}): CodexRolloutModelEvidence | null {
  const rolloutPath = resolveCodexRolloutPath({ ...options, skipNegativeCache: true })
  if (!rolloutPath) return null
  let buf: Buffer
  try {
    buf = readFileSync(rolloutPath)
  } catch {
    return null
  }
  const boundary = options.boundary
  const boundaryMatches = Boolean(boundary && (boundary.rolloutPath === null || resolve(boundary.rolloutPath) === resolve(rolloutPath)))
  let raw = ''
  let seenTurnIdSet = new Set<string>()
  if (boundaryMatches && boundary && boundary.byteOffset > 0) {
    if (buf.length === boundary.byteOffset) {
      return {
        rolloutPath,
        turnContextCount: 0,
        models: [],
        efforts: [],
        latestModel: null,
        latestEffort: null,
        latestAt: null,
      }
    }
    if (buf.length > boundary.byteOffset) {
      raw = buf.subarray(boundary.byteOffset).toString('utf8')
      seenTurnIdSet = new Set(boundary.seenTurnIds)
    } else {
      raw = buf.toString('utf8')
    }
  } else {
    raw = buf.toString('utf8')
  }
  const expectedTurnId = typeof options.turnId === 'string' && options.turnId.trim() ? options.turnId.trim() : null
  const minMs = typeof options.minTimestamp === 'string' && options.minTimestamp.trim()
    ? Date.parse(options.minTimestamp)
    : Number.NaN
  const thresholdMs = Number.isFinite(minMs) ? minMs - 1_000 : null
  let turnContextCount = 0
  const modelSet = new Set<string>()
  const effortSet = new Set<ReasoningEffort>()
  let latestModel: string | null = null
  let latestEffort: ReasoningEffort | null = null
  let latestAt: string | null = null
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes('turn_context')) continue
    let obj: Record<string, unknown> | null = null
    try {
      obj = asRecord(JSON.parse(trimmed))
    } catch {
      continue
    }
    if (!obj || obj.type !== 'turn_context') continue
    const payload = asRecord(obj.payload)
    if (!payload) continue
    const rowTurnId = extractPayloadTurnId(payload)
    if (expectedTurnId && rowTurnId && rowTurnId !== expectedTurnId) continue
    if (rowTurnId && seenTurnIdSet.has(rowTurnId)) continue
    const rowAt = typeof obj.timestamp === 'string' && obj.timestamp.trim() ? obj.timestamp.trim() : null
    if (thresholdMs !== null && rowAt) {
      const rowMs = Date.parse(rowAt)
      if (Number.isFinite(rowMs) && rowMs < thresholdMs) continue
    }
    turnContextCount += 1
    const model = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : null
    if (model) {
      modelSet.add(model)
      latestModel = model
    }
    const effort = parseEffortToken(payload.effort ?? payload.reasoning_effort ?? payload.reasoningEffort)
    if (effort) {
      effortSet.add(effort)
      latestEffort = effort
    }
    if (rowAt) {
      latestAt = rowAt
    }
  }
  return {
    rolloutPath,
    turnContextCount,
    models: [...modelSet],
    efforts: [...effortSet],
    latestModel,
    latestEffort,
    latestAt,
  }
}

const HEALTH_SHELL_TOOL_NAMES = new Set(['run_command', 'exec_command', 'shell_command', 'shell', 'Bash'])
const HEALTH_EMBEDDED_SHELL_RE = /\btools\.(?:exec_command|shell_command|shell)\s*\(/
const HEALTH_PTY_ERR_RE = /failed to create pty|operation not permitted|sandbox-exec:.*deny/i
const HEALTH_READ_BODY_PREFIX_RE = /^(?:Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?)?(?:Showing lines |Partial read |Showing binary file )/i

export function parseCodexToolOutput(rawOutput: unknown): { readonly text: string; readonly zeroExit: boolean } {
  const parts: string[] = []
  let sawZero = false
  let sawNonZero = false
  const inspectText = (txt: string) => {
    parts.push(txt)
    const trimmed = txt.trim()
    if (trimmed.startsWith('{')) {
      try {
        const obj = asRecord(JSON.parse(trimmed))
        const ec = typeof obj?.exit_code === 'number' ? obj.exit_code : asRecord(obj?.metadata)?.exit_code
        if (ec === 0) sawZero = true
        else if (typeof ec === 'number') sawNonZero = true
      } catch {}
    }
  }
  if (typeof rawOutput === 'string') inspectText(rawOutput)
  else if (Array.isArray(rawOutput)) {
    for (const chunk of rawOutput) {
      const c = asRecord(chunk)
      if (typeof c?.text === 'string') inspectText(c.text)
    }
  } else {
    inspectText(JSON.stringify(rawOutput ?? ''))
  }
  const text = parts.join('\n')
  const zeroExit = (sawZero && !sawNonZero) || (!sawNonZero && /(?:^|\n)(?:Exit code|Process exited with code):\s*0\b/i.test(text))
  return { text, zeroExit }
}

export function inspectTranscriptExecutionHealth(transcriptPath: string | null): { readonly ptyErrorCount: number; readonly shellExecuted: boolean } {
  if (!transcriptPath || !existsSync(transcriptPath)) return { ptyErrorCount: 0, shellExecuted: false }
  let raw = ''
  try { raw = readFileSync(transcriptPath, 'utf8') } catch { return { ptyErrorCount: 0, shellExecuted: false } }
  let ptyErrorCount = 0
  let shellExecuted = false
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj: Record<string, unknown> | null = null
    try { obj = asRecord(JSON.parse(trimmed)) } catch { continue }
    if (!obj) continue
    const rowType = typeof obj.type === 'string' ? obj.type : ''
    const upperType = rowType.toUpperCase()
    if (rowType === 'event_msg') {
      const item = asRecord(asRecord(obj.payload)?.item)
      if (item?.type === 'CommandExecution') {
        shellExecuted = true
        if (item.exit_code !== 0 && HEALTH_PTY_ERR_RE.test(String(item.aggregated_output ?? ''))) ptyErrorCount += 1
      }
      continue
    }
    if (rowType === 'response_item') {
      const payload = asRecord(obj.payload)
      const pType = typeof payload?.type === 'string' ? payload.type : ''
      if (pType === 'additional_tools' || pType === 'message') continue
      if (pType === 'custom_tool_call' || pType === 'function_call') {
        const name = typeof payload?.name === 'string' ? payload.name : ''
        if (HEALTH_SHELL_TOOL_NAMES.has(name) || (name === 'exec' && typeof payload?.input === 'string' && HEALTH_EMBEDDED_SHELL_RE.test(payload.input))) shellExecuted = true
      } else if (pType === 'custom_tool_call_output' || pType === 'function_call_output') {
        const parsed = parseCodexToolOutput(payload?.output)
        if (!parsed.zeroExit && HEALTH_PTY_ERR_RE.test(parsed.text)) ptyErrorCount += 1
      }
      continue
    }
    if (upperType === 'PLANNER_RESPONSE' && Array.isArray(obj.tool_calls)) {
      if (obj.tool_calls.some(tc => HEALTH_SHELL_TOOL_NAMES.has(String(asRecord(tc)?.name ?? '').trim()))) shellExecuted = true
    } else if (upperType === 'TOOL_RESULT' || upperType === 'ERROR_MESSAGE' || upperType === 'GENERIC') {
      const toolName = String(obj.tool_name ?? obj.name ?? '').trim()
      if (HEALTH_SHELL_TOOL_NAMES.has(toolName)) shellExecuted = true
      const content = typeof obj.content === 'string' ? obj.content : ''
      const hasZero = obj.exit_code === 0 || /\bCommand exited with code 0\b/i.test(content)
      if (!HEALTH_READ_BODY_PREFIX_RE.test(content) && !hasZero && HEALTH_PTY_ERR_RE.test(content)) ptyErrorCount += 1
    }
  }
  return { ptyErrorCount, shellExecuted }
}
