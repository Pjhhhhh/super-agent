/** @author Pjh Antigravity 本地 transcript.jsonl 只读 Token 用量采集与口径归一化。 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TokenUsageSource, TokenUsageSummary } from '../contracts.ts'

const USAGE_KEYS = [
  'input_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'output_tokens',
  'reasoning_tokens',
  'thinking_tokens',
] as const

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

export function readAgyTranscriptUsage(options: {
  readonly brainDir: string
  readonly conversationId: string
  readonly source: Extract<TokenUsageSource, 'agy-app' | 'agy-cli'>
}): TokenUsageSummary | null {
  const conversationId = options.conversationId.trim()
  if (!options.brainDir.trim() || !isSafeConversationId(conversationId)) return null

  const transcriptPath = join(options.brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl')
  if (!existsSync(transcriptPath)) return null

  let rawText: string
  try {
    rawText = readFileSync(transcriptPath, 'utf8')
  } catch {
    return null
  }

  const deduped = new Map<string, Record<string, unknown>>()
  const lines = rawText.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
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
      : `line:${i}`
    deduped.set(key, row)
  }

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
    source: options.source,
    updatedAt: latestCreatedAt || new Date().toISOString(),
  }
}
