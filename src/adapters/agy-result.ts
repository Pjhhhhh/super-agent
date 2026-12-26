/** @author Pjh */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { MissedResultCandidate, WorkerHandle, WorkerInput } from '../contracts.ts'
import { evaluateHostInputHistory } from '../input-evidence.ts'

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function firstNonEmptyString(...candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }
  return ''
}

function safeSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'worker'
}

export function isSafeAgySessionId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const sid = raw.trim()
  if (!sid) return false
  return !sid.includes('/') && !sid.includes('\\') && !sid.includes('..') && !/[\s\0-\u001f\u007f]/.test(sid)
}

export function resolveAgyBrainDirCandidates(options: {
  readonly homeDir?: string
  readonly assignmentId?: string | null
  readonly generation?: number | null
  readonly extraBrainDirs?: readonly (string | null | undefined)[]
  readonly includeUserDefaults?: boolean
}): string[] {
  const dirs: string[] = []
  const push = (value?: string | null): void => {
    if (typeof value === 'string' && value.trim()) dirs.push(value.trim())
  }
  if (options.extraBrainDirs) {
    for (const dir of options.extraBrainDirs) push(dir)
  }
  if (options.homeDir?.trim()) {
    const homeDir = options.homeDir.trim()
    if (options.assignmentId?.trim()) {
      const safeId = safeSegment(options.assignmentId.trim())
      if (typeof options.generation === 'number' && Number.isFinite(options.generation)) {
        push(join(homeDir, 'agy-gemini-workers', `${safeId}-g${options.generation}`, 'antigravity-cli', 'brain'))
      }
      push(join(homeDir, 'agy-gemini-workers', safeId, 'antigravity-cli', 'brain'))
    }
    push(join(homeDir, 'agy-gemini', 'antigravity-cli', 'brain'))
  }
  if (options.includeUserDefaults) {
    const userHome = homedir()
    push(join(userHome, '.gemini', 'antigravity-cli', 'brain'))
    push(join(userHome, '.gemini', 'antigravity', 'brain'))
  }
  return [...new Set(dirs)]
}

export function resolveAgyTranscriptPath(options: {
  readonly brainDirs: readonly string[]
  readonly hostSessionId?: string | null
  readonly preferFull?: boolean
  readonly allowSingleDirFallback?: boolean
}): string | null {
  const fileNames = options.preferFull
    ? ['transcript_full.jsonl', 'transcript.jsonl']
    : ['transcript.jsonl', 'transcript_full.jsonl']
  const sid = typeof options.hostSessionId === 'string' ? options.hostSessionId.trim() : ''
  if (isSafeAgySessionId(sid)) {
    for (const brainDir of options.brainDirs) {
      for (const fileName of fileNames) {
        const candidate = join(brainDir, sid, '.system_generated', 'logs', fileName)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  if (options.allowSingleDirFallback) {
    for (const brainDir of options.brainDirs) {
      if (!brainDir.includes('/agy-gemini-workers/') || !existsSync(brainDir)) continue
      try {
        for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          for (const fileName of fileNames) {
            const nested = join(brainDir, entry.name, '.system_generated', 'logs', fileName)
            if (existsSync(nested)) return nested
          }
        }
      } catch {}
    }
  }
  return null
}

function extractTextBlocks(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : []
  if (Array.isArray(value)) {
    const blocks: string[] = []
    for (const item of value) {
      if (typeof item === 'string' && item.length > 0) blocks.push(item)
      else if (typeof item === 'object' && item !== null) {
        const rec = item as Record<string, unknown>
        if (typeof rec.text === 'string' && rec.text.length > 0) blocks.push(rec.text)
      }
    }
    return blocks
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>
    if (typeof rec.text === 'string' && rec.text.length > 0) return [rec.text]
  }
  return []
}

function extractTrustedAgyUserInput(
  parsed: unknown,
): { readonly blocks: readonly string[]; readonly truncated: boolean } | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  const rawType = typeof obj.type === 'string' ? obj.type.toUpperCase() : ''
  const isTruncated = obj.truncated === true
    || (Array.isArray(obj.truncated_fields) && obj.truncated_fields.some(f => String(f).toLowerCase() === 'content'))
  if (rawType) {
    if (rawType !== 'USER_INPUT') return null
    if (isTruncated) return { blocks: [], truncated: true }
    return { blocks: extractTextBlocks(obj.content), truncated: false }
  }
  if (obj.role === 'user') {
    if (isTruncated) return { blocks: [], truncated: true }
    const textBlocks = extractTextBlocks(obj.text)
    return { blocks: textBlocks.length > 0 ? textBlocks : extractTextBlocks(obj.content), truncated: false }
  }
  return null
}

function scanTranscriptTail(targetPath: string): {
  readonly blocks: string[]
  readonly truncated: boolean
  readonly sawTruncatedUserInput: boolean
  readonly corruptedLines: number
  readonly mtimeMs: number
} | null {
  let fd: number | undefined
  let raw = ''
  let mtimeMs = 0
  let truncated = false
  try {
    fd = openSync(targetPath, 'r')
    const stat = fstatSync(fd)
    const size = stat.size
    mtimeMs = stat.mtimeMs
    const start = Math.max(0, size - 1024 * 1024)
    truncated = start > 0
    const len = size - start
    const bytes = Buffer.alloc(len)
    raw = bytes.toString('utf8', 0, readSync(fd, bytes, 0, len, start))
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
  const lines = raw.split('\n')
  if (truncated) lines.shift()
  let corruptedLines = 0
  let sawTruncatedUserInput = false
  const blocks: string[] = []
  for (const line of lines) {
    if (!line.trim()) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      corruptedLines++
      continue
    }
    const entry = extractTrustedAgyUserInput(parsed)
    if (!entry) continue
    if (entry.truncated) {
      sawTruncatedUserInput = true
      continue
    }
    for (const block of entry.blocks) {
      if (block) blocks.push(block)
    }
  }
  return { blocks, truncated, sawTruncatedUserInput, corruptedLines, mtimeMs }
}

export function checkAgyInputInHistory(options: {
  readonly brainDirs: readonly string[]
  readonly handle: WorkerHandle
  readonly input: WorkerInput
}): 'found' | 'missing' | 'unknown' {
  const transcriptPath = resolveAgyTranscriptPath({
    brainDirs: options.brainDirs,
    hostSessionId: options.handle.hostSessionId,
    preferFull: false,
  })
  if (!transcriptPath) return 'unknown'
  let scan = scanTranscriptTail(transcriptPath)
  if (!scan) return 'unknown'
  if (scan.sawTruncatedUserInput) {
    const fullPath = resolveAgyTranscriptPath({
      brainDirs: options.brainDirs,
      hostSessionId: options.handle.hostSessionId,
      preferFull: true,
    })
    if (fullPath && fullPath !== transcriptPath) {
      const fullScan = scanTranscriptTail(fullPath)
      if (fullScan) scan = fullScan
    }
  }
  return evaluateHostInputHistory(
    {
      blocks: scan.blocks,
      frameDelimiters: ['\n\n'],
      truncated: scan.truncated || scan.sawTruncatedUserInput,
      corruptedLines: scan.corruptedLines,
      historyMtimeMs: scan.mtimeMs,
    },
    options.input,
    options.handle,
  )
}

export function collectAgyMissedResult(options: {
  readonly brainDirs: readonly string[]
  readonly handle: WorkerHandle
  readonly lastStopReason?: string | null
  readonly exited?: boolean
  readonly lastExitCode?: number | null
  readonly promptInFlight?: boolean
}): MissedResultCandidate | null {
  if (options.promptInFlight) return null
  const transcriptPath = resolveAgyTranscriptPath({
    brainDirs: options.brainDirs,
    hostSessionId: options.handle.hostSessionId,
    preferFull: true,
  })
  if (!transcriptPath) return null
  let raw = ''
  try {
    raw = readFileSync(transcriptPath, 'utf8')
  } catch {
    return null
  }
  let lastReply = ''
  let sawTrailingStepFailure = false
  let pendingSubagentReply = false
  let transcriptStopReason: string | null = null
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let row: Record<string, unknown>
    try {
      row = asRecord(JSON.parse(trimmed))
    } catch {
      continue
    }
    const rawStop = firstNonEmptyString(row.stopReason, row.stop_reason, asRecord(row.result).stopReason)
    if (rawStop) transcriptStopReason = rawStop
    const rowType = typeof row.type === 'string' ? row.type.toUpperCase() : ''
    const rowSource = typeof row.source === 'string' ? row.source.toUpperCase() : ''
    const rowStatus = typeof row.status === 'string' ? row.status.toUpperCase() : ''
    const isFailedStep = rowStatus === 'ERROR' || rowStatus === 'CANCELED' || rowStatus === 'CANCELLED'
    if (rowType === 'SYSTEM_MESSAGE') {
      pendingSubagentReply = false
      continue
    }
    if (rowType === 'GENERIC') {
      if (isFailedStep) sawTrailingStepFailure = true
      const genericText = firstNonEmptyString(row.content, row.text)
      if (genericText.includes('Created the following subagent:')) {
        pendingSubagentReply = true
      }
      continue
    }
    if (rowType !== 'PLANNER_RESPONSE' && (rowType || rowSource !== 'MODEL')) continue
    if (isFailedStep) {
      sawTrailingStepFailure = true
      continue
    }
    const text = firstNonEmptyString(row.content, row.text, asRecord(row.message).content)
    if (text) {
      lastReply = text
      sawTrailingStepFailure = false
    }
  }
  if (!lastReply) return null
  const stopReason = options.lastStopReason ?? transcriptStopReason
  const exitCode = options.exited ? (options.lastExitCode ?? null) : null
  const incompleteByStop = Boolean(stopReason && stopReason !== 'end_turn')
  const incompleteByExit = Boolean(exitCode !== null && exitCode !== 0 && stopReason !== 'end_turn')
  const requirementsVersion = options.handle.requirementsVersion ?? 1
  if (incompleteByStop || incompleteByExit || sawTrailingStepFailure || pendingSubagentReply) {
    return {
      assignmentId: options.handle.assignmentId,
      generation: options.handle.generation,
      requirementsVersion,
      threadId: options.handle.hostSessionId,
      turnId: options.handle.hostTurnId ?? null,
      summary: lastReply,
      accepted: false,
      evidence: [{
        source: 'agy.transcript.planner_response',
        threadId: options.handle.hostSessionId,
        incomplete: true,
        ...(stopReason ? { stopReason } : {}),
        ...(exitCode !== null ? { exitCode } : {}),
        recovered: true,
      }],
    }
  }
  return {
    assignmentId: options.handle.assignmentId,
    generation: options.handle.generation,
    requirementsVersion,
    threadId: options.handle.hostSessionId,
    turnId: options.handle.hostTurnId ?? null,
    summary: lastReply,
    accepted: true,
    evidence: [{ source: 'agy.transcript.planner_response', threadId: options.handle.hostSessionId, recovered: true }],
  }
}
