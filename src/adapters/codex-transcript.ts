/** @author Pjh Codex 本地 rollout JSONL 尾部逆向只读 Token 采集（零私有 SQLite 耦合、严格缓存包含口径）。 */
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { TokenUsageSummary } from '../contracts.ts'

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
  let entries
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
  const missingUntil = missingRolloutCache.get(cacheKey)
  const nowMs = Date.now()
  if (missingUntil !== undefined && nowMs < missingUntil) {
    return null
  }
  if (missingUntil !== undefined) {
    missingRolloutCache.delete(cacheKey)
  }
  const sessionsDir = join(codexHome, 'sessions')
  const found = findRolloutPathRecursive(sessionsDir, `-${threadId}.jsonl`, 0)
  if (found) {
    if (rolloutPathCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = rolloutPathCache.keys().next().value
      if (oldest) rolloutPathCache.delete(oldest)
    }
    rolloutPathCache.set(cacheKey, found)
    return found
  }
  if (missingRolloutCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = missingRolloutCache.keys().next().value
    if (oldest) missingRolloutCache.delete(oldest)
  }
  missingRolloutCache.set(cacheKey, nowMs + NEGATIVE_CACHE_TTL_MS)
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

  let stat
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
