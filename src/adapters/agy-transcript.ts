/** @author Pjh Antigravity 本地 transcript.jsonl 字节游标增量 Token 用量采集与口径归一化。 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { TokenUsageSource, TokenUsageSummary } from '../contracts.ts'

const USAGE_KEYS = [
  'input_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'output_tokens',
  'reasoning_tokens',
  'thinking_tokens',
] as const

interface CachedAgyTranscript {
  size: number
  mtimeMs: number
  parsedOffset: number
  lineIndex: number
  deduped: Map<string, Record<string, unknown>>
  summary: TokenUsageSummary | null
}

const MAX_CACHE_ENTRIES = 512
const transcriptCache = new Map<string, CachedAgyTranscript>()

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0
}

function hasAnyFiniteUsage(row: Record<string, unknown>): boolean {
  return USAGE_KEYS.some(key => typeof row[key] === 'number' && Number.isFinite(row[key] as number) && (row[key] as number) >= 0)
}

function isSafeConversationId(conversationId: string): boolean {
  const trimmed = conversationId.trim()
  if (!trimmed) return false
  return !trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('\0') && !trimmed.includes('..')
}

function buildSummaryFromDeduped(
  deduped: Map<string, Record<string, unknown>>,
  source: Extract<TokenUsageSource, 'agy-app' | 'agy-cli'>,
): TokenUsageSummary | null {
  if (deduped.size === 0) return null

  let inputTokens = 0
  let cachedInputTokens = 0
  let cacheWriteInputTokens = 0
  let outputTokens = 0
  let reasoningOutputTokens = 0
  let latestCreatedAt = ''

  for (const row of deduped.values()) {
    const rawInput = nonNegInt(row.input_tokens)
    const cached = nonNegInt(row.cache_read_tokens)
    const cacheWrite = nonNegInt(row.cache_write_tokens)
    const output = nonNegInt(row.output_tokens)
    const reasoning = nonNegInt(row.reasoning_tokens ?? row.thinking_tokens)

    inputTokens += rawInput + cached
    cachedInputTokens += cached
    cacheWriteInputTokens += cacheWrite
    outputTokens += output
    reasoningOutputTokens += reasoning

    if (typeof row.created_at === 'string' && row.created_at.trim()) {
      latestCreatedAt = row.created_at.trim()
    }
  }

  const totalTokens = inputTokens + outputTokens
  if (totalTokens <= 0) return null

  return {
    totalTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    modelContextWindow: null,
    costUsd: null,
    source,
    updatedAt: latestCreatedAt || new Date().toISOString(),
  }
}

export function readAgyTranscriptUsage(options: {
  readonly transcriptPath?: string
  readonly brainDir?: string
  readonly conversationId?: string
  readonly source: Extract<TokenUsageSource, 'agy-app' | 'agy-cli'>
}): TokenUsageSummary | null {
  let transcriptPath = options.transcriptPath?.trim() || ''
  if (!transcriptPath) {
    const conversationId = options.conversationId?.trim() || ''
    const brainDir = options.brainDir?.trim() || ''
    if (!brainDir || !isSafeConversationId(conversationId)) return null
    transcriptPath = join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl')
  }
  const cacheKey = `${options.source}:${resolve(transcriptPath)}`
  if (!existsSync(transcriptPath)) return null

  let stat
  try {
    stat = statSync(transcriptPath)
  } catch {
    return null
  }
  if (!stat.isFile()) return null

  let entry = transcriptCache.get(cacheKey)
  if (entry && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs) {
    return entry.summary
  }
  if (!entry || stat.size < entry.parsedOffset) {
    entry = {
      size: 0,
      mtimeMs: 0,
      parsedOffset: 0,
      lineIndex: 0,
      deduped: new Map(),
      summary: null,
    }
    if (transcriptCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = transcriptCache.keys().next().value
      if (oldest) transcriptCache.delete(oldest)
    }
    transcriptCache.set(cacheKey, entry)
  }

  const deltaBytes = stat.size - entry.parsedOffset
  if (deltaBytes > 0) {
    const fd = openSync(transcriptPath, 'r')
    try {
      const buffer = Buffer.allocUnsafe(deltaBytes)
      let bytesRead = 0
      while (bytesRead < deltaBytes) {
        const chunk = readSync(fd, buffer, bytesRead, deltaBytes - bytesRead, entry.parsedOffset + bytesRead)
        if (chunk <= 0) break
        bytesRead += chunk
      }
      const slice = buffer.subarray(0, bytesRead)
      const lastNewline = slice.lastIndexOf(0x0a)
      if (lastNewline >= 0) {
        const completeText = slice.subarray(0, lastNewline).toString('utf8')
        const lines = completeText.split(/\r?\n/)
        for (const rawLine of lines) {
          const lineNo = entry.lineIndex++
          const trimmed = rawLine.trim()
          if (!trimmed) continue
          let parsed: unknown
          try {
            parsed = JSON.parse(trimmed)
          } catch {
            continue
          }
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
          const row = parsed as Record<string, unknown>
          if (!hasAnyFiniteUsage(row)) continue
          const key = typeof row.step_index === 'number' && Number.isFinite(row.step_index)
            ? `step:${row.step_index}`
            : `line:${lineNo}`
          entry.deduped.set(key, row)
        }
        entry.parsedOffset += lastNewline + 1
        entry.summary = buildSummaryFromDeduped(entry.deduped, options.source)
      }
    } catch {
      return entry.summary
    } finally {
      closeSync(fd)
    }
  }

  entry.size = stat.size
  entry.mtimeMs = stat.mtimeMs
  return entry.summary
}
