/** @author Pjh */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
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

interface StepUsageDelta {
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly cacheWriteInputTokens: number
  readonly outputTokens: number
  readonly reasoningOutputTokens: number
  readonly createdAt: string
}

interface CachedAgyTranscript {
  size: number
  mtimeMs: number
  parsedOffset: number
  lineIndex: number
  deduped: Map<string, StepUsageDelta>
  inputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  latestCreatedAt: string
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

function toStepDelta(row: Record<string, unknown>): StepUsageDelta {
  const rawInput = nonNegInt(row.input_tokens)
  const cached = nonNegInt(row.cache_read_tokens)
  return {
    inputTokens: rawInput + cached,
    cachedInputTokens: cached,
    cacheWriteInputTokens: nonNegInt(row.cache_write_tokens),
    outputTokens: nonNegInt(row.output_tokens),
    reasoningOutputTokens: nonNegInt(row.reasoning_tokens ?? row.thinking_tokens),
    createdAt: typeof row.created_at === 'string' && row.created_at.trim() ? row.created_at.trim() : '',
  }
}

function buildSummaryFromTotals(
  entry: CachedAgyTranscript,
  source: Extract<TokenUsageSource, 'agy-app' | 'agy-cli'>,
): TokenUsageSummary | null {
  if (entry.deduped.size === 0) return null
  const totalTokens = entry.inputTokens + entry.outputTokens
  if (totalTokens <= 0) return null

  return {
    totalTokens,
    inputTokens: entry.inputTokens,
    cachedInputTokens: entry.cachedInputTokens,
    cacheWriteInputTokens: entry.cacheWriteInputTokens,
    outputTokens: entry.outputTokens,
    reasoningOutputTokens: entry.reasoningOutputTokens,
    modelContextWindow: null,
    costUsd: null,
    source,
    updatedAt: entry.latestCreatedAt || new Date().toISOString(),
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
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      latestCreatedAt: '',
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
          const prev = entry.deduped.get(key)
          const next = toStepDelta(row)
          if (prev) {
            entry.inputTokens -= prev.inputTokens
            entry.cachedInputTokens -= prev.cachedInputTokens
            entry.cacheWriteInputTokens -= prev.cacheWriteInputTokens
            entry.outputTokens -= prev.outputTokens
            entry.reasoningOutputTokens -= prev.reasoningOutputTokens
          }
          entry.inputTokens += next.inputTokens
          entry.cachedInputTokens += next.cachedInputTokens
          entry.cacheWriteInputTokens += next.cacheWriteInputTokens
          entry.outputTokens += next.outputTokens
          entry.reasoningOutputTokens += next.reasoningOutputTokens
          if (next.createdAt) {
            entry.latestCreatedAt = next.createdAt
          }
          entry.deduped.set(key, next)
        }
        entry.parsedOffset += lastNewline + 1
        entry.summary = buildSummaryFromTotals(entry, options.source)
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

export interface AgyTranscriptModelEvidence {
  readonly transcriptPath: string
  readonly plannerStepCount: number
  readonly models: readonly string[]
  readonly latestModel: string | null
  readonly latestAt: string | null
}

export function readAgyTranscriptModelEvidence(options: {
  readonly transcriptPath?: string
  readonly brainDir?: string
  readonly conversationId?: string
  readonly minTimestamp?: string | null
}): AgyTranscriptModelEvidence | null {
  let transcriptPath = options.transcriptPath?.trim() || ''
  if (!transcriptPath) {
    const conversationId = options.conversationId?.trim() || ''
    const brainDir = options.brainDir?.trim() || ''
    if (!brainDir || !isSafeConversationId(conversationId)) return null
    transcriptPath = join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl')
  }
  if (!existsSync(transcriptPath)) return null
  let raw = ''
  try {
    raw = readFileSync(transcriptPath, 'utf8')
  } catch {
    return null
  }
  const minMs = typeof options.minTimestamp === 'string' && options.minTimestamp.trim()
    ? Date.parse(options.minTimestamp)
    : Number.NaN
  const thresholdMs = Number.isFinite(minMs) ? minMs - 1_000 : null
  let plannerStepCount = 0
  const modelSet = new Set<string>()
  let latestModel: string | null = null
  let latestAt: string | null = null
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let row: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
      row = parsed as Record<string, unknown>
    } catch {
      continue
    }
    const rowType = typeof row.type === 'string' ? row.type.toUpperCase() : ''
    if (rowType !== 'PLANNER_RESPONSE') continue
    const rowAt = typeof row.created_at === 'string' && row.created_at.trim() ? row.created_at.trim() : null
    if (thresholdMs !== null && rowAt) {
      const rowMs = Date.parse(rowAt)
      if (Number.isFinite(rowMs) && rowMs < thresholdMs) continue
    }
    plannerStepCount += 1
    const model = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : null
    if (model) {
      modelSet.add(model)
      latestModel = model
    }
    if (rowAt) {
      latestAt = rowAt
    }
  }
  return {
    transcriptPath,
    plannerStepCount,
    models: [...modelSet],
    latestModel,
    latestAt,
  }
}
