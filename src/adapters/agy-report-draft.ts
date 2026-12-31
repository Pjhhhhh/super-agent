/** @author Pjh */
import { existsSync, readFileSync } from 'node:fs'
import { resolveAgyTranscriptLogPath } from './agy-host.ts'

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

export function parseRetryAfterFromText(text: string): number | null {
  if (!text) return null
  const resetsMatch = /resets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text)
  if (resetsMatch) {
    let totalMs = 0
    const partRe = /(\d+)\s*([dhms])/gi
    let m: RegExpExecArray | null
    while ((m = partRe.exec(resetsMatch[1]!)) !== null) {
      const value = Number(m[1])
      const unit = m[2]!.toLowerCase()
      if (unit === 'd') totalMs += value * 86_400_000
      else if (unit === 'h') totalMs += value * 3_600_000
      else if (unit === 'm') totalMs += value * 60_000
      else if (unit === 's') totalMs += value * 1_000
    }
    if (totalMs > 0) return totalMs
  }
  const secMatch = /(?:retry[- ]?after|try\s+again\s+in)\s+(\d+)\s*(?:s|sec|seconds?)?/i.exec(text)
  if (secMatch) {
    const sec = Number(secMatch[1])
    if (Number.isFinite(sec) && sec > 0) return sec * 1_000
  }
  const minMatch = /(?:retry[- ]?after|try\s+again\s+in)\s+(\d+)\s*(?:m|min|minutes?)/i.exec(text)
  if (minMatch) {
    const min = Number(minMatch[1])
    if (Number.isFinite(min) && min > 0) return min * 60_000
  }
  return null
}

export interface ExtractedReportDraft {
  readonly accepted: boolean
  readonly summary: string
  readonly evidence?: readonly unknown[]
  readonly requirementsVersion?: number
  readonly deniedReason?: string | null
}

function unwrapTranscriptString(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed.trim()
    } catch {}
  }
  return trimmed
}

function unwrapTranscriptObject(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
        if (typeof parsed === 'string') {
          const nested = JSON.parse(parsed)
          if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
            return nested as Record<string, unknown>
          }
        }
      } catch {}
    }
  }
  return {}
}

export function extractLatestReportDraftFromTranscript(
  brainDirs: readonly string[],
  hostSessionId: string,
): ExtractedReportDraft | null {
  const sid = hostSessionId.trim()
  if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..') || sid.includes('\0')) {
    return null
  }
  for (const brainDir of brainDirs) {
    for (const fileName of ['transcript_full.jsonl', 'transcript.jsonl'] as const) {
      const transcriptPath = resolveAgyTranscriptLogPath(brainDir, sid, fileName)
      if (!transcriptPath || !existsSync(transcriptPath)) continue
      let raw: string
      try {
        raw = readFileSync(transcriptPath, 'utf8')
      } catch {
        continue
      }
      let lastDraft: ExtractedReportDraft | null = null
      let lastDenied: string | null = null
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed || !trimmed.includes('sa_worker_report')) continue
        let row: Record<string, unknown>
        try {
          row = asRecord(JSON.parse(trimmed))
        } catch {
          continue
        }
        const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : []
        for (const tc of toolCalls) {
          const call = asRecord(tc)
          const name = unwrapTranscriptString(firstNonEmptyString(call.name, call.tool_name))
          const args = unwrapTranscriptObject(call.args ?? call.arguments ?? call.input)
          const innerTool = unwrapTranscriptString(firstNonEmptyString(args.ToolName, args.toolName, args.tool_name))
          const isReportCall = name.includes('sa_worker_report') || innerTool === 'sa_worker_report'
          if (!isReportCall) continue
          const payload = innerTool === 'sa_worker_report'
            ? unwrapTranscriptObject(args.Arguments ?? args.arguments)
            : args
          const summary = typeof payload.summary === 'string' ? payload.summary.trim() : ''
          if (!summary) continue
          const accepted = payload.accepted !== false
          const evidence = Array.isArray(payload.evidence) ? payload.evidence : undefined
          const reqVer = typeof payload.requirementsVersion === 'number' && Number.isSafeInteger(payload.requirementsVersion) && payload.requirementsVersion > 0
            ? payload.requirementsVersion
            : undefined
          lastDraft = {
            accepted,
            summary,
            ...(evidence ? { evidence } : {}),
            ...(reqVer !== undefined ? { requirementsVersion: reqVer } : {}),
          }
        }
        const rowType = typeof row.type === 'string' ? row.type.trim().toUpperCase() : ''
        const rowRole = typeof row.role === 'string' ? row.role.trim().toLowerCase() : ''
        const content = typeof row.content === 'string' ? row.content : ''
        const isUserPromptRow = rowType === 'USER_INPUT'
          || rowRole === 'user'
          || content.trimStart().startsWith('<USER_REQUEST>')
          || content.includes('[Super Agent Worker Assignment]')
        const statusUpper = typeof row.status === 'string' ? row.status.toUpperCase() : ''
        const hasErrorFlag = statusUpper === 'ERROR' || statusUpper === 'FAILED' || Boolean(row.error)
        if (!isUserPromptRow && content && content.includes('sa_worker_report') && (hasErrorFlag || /denied|rejected|禁止/i.test(content))) {
          lastDenied = content.slice(0, 400)
        }
      }
      if (lastDraft) {
        return lastDenied ? { ...lastDraft, deniedReason: lastDenied } : lastDraft
      }
    }
  }
  return null
}
