import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { Domain, ReportInput } from './domain.ts'
import { extractWorkerInputTags, inspectWorkerInputIdentityDetail, type WorkerHandle, type WorkerInput } from './contracts.ts'
import { resolveCodexRolloutPath } from './adapters/codex-transcript.ts'

export type CodexAnswerPhase = 'final_answer' | 'partial_answer' | 'unphased'

function extractEventMsgText(payload: Record<string, unknown>): string {
  if (typeof payload.message === 'string') return payload.message
  if (typeof payload.text === 'string') return payload.text
  return ''
}

function openVerifiedRolloutTail(threadId: string, home: string): {
  readonly fd: number
  readonly size: number
  readonly mtimeMs: number
  readonly read: (at: number, length: number) => string
} | null {
  const path = resolveCodexRolloutPath({ threadId, codexHomeDir: home })
  if (!path) return null
  let fd: number | undefined
  try {
    const sessionRoot = realpathSync(join(home, 'sessions'))
    if (!realpathSync(path).startsWith(sessionRoot + sep)) return null
    fd = openSync(path, 'r')
    const stat = fstatSync(fd)
    const activeFd = fd
    return {
      fd: activeFd,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      read: (at: number, length: number) => {
        const bytes = Buffer.alloc(length)
        return bytes.toString('utf8', 0, readSync(activeFd, bytes, 0, length, at))
      },
    }
  } catch {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
    return null
  }
}

export interface CodexAnswerResult {
  readonly phase: CodexAnswerPhase
  readonly text: string
  readonly complete: boolean
  readonly source: string
}

export function classifyCodexMessages(
  messages: readonly { readonly phase?: string | null; readonly text: string }[],
  taskCompleteMessage?: string | null,
  turnCompleted = false,
): CodexAnswerResult | null {
  const cleaned = messages
    .map(m => ({ phase: m.phase ?? null, text: m.text.trim() }))
    .filter(m => m.text.length > 0)

  const finals = cleaned.filter(m => m.phase === 'final_answer')
  if (finals.length > 0) {
    return {
      phase: 'final_answer',
      text: finals[finals.length - 1]!.text,
      complete: true,
      source: 'codex.final_answer',
    }
  }

  const nonCommentary = cleaned.filter(m => m.phase !== 'commentary')
  const partials = nonCommentary.filter(m => m.phase === 'partial_answer')
  if (partials.length > 0) {
    return {
      phase: 'partial_answer',
      text: partials[partials.length - 1]!.text,
      complete: false,
      source: 'codex.partial_answer',
    }
  }

  const trimmedTaskComplete = typeof taskCompleteMessage === 'string' ? taskCompleteMessage.trim() : ''
  const commentarySet = new Set(cleaned.filter(m => m.phase === 'commentary').map(m => m.text))
  if (trimmedTaskComplete && !commentarySet.has(trimmedTaskComplete)) {
    return {
      phase: 'final_answer',
      text: trimmedTaskComplete,
      complete: true,
      source: 'codex.task_complete',
    }
  }

  const unphased = nonCommentary.filter(m => !m.phase)
  if (unphased.length > 0) {
    const text = unphased[unphased.length - 1]!.text
    return turnCompleted
      ? { phase: 'unphased', text, complete: true, source: 'codex.unphased' }
      : { phase: 'partial_answer', text, complete: false, source: 'codex.unphased_incomplete' }
  }

  return null
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'object' && item !== null) {
      const rec = item as Record<string, unknown>
      if (rec.type !== undefined && rec.type !== 'input_text' && rec.type !== 'text' && rec.type !== 'output_text') continue
      if (typeof rec.text === 'string' && rec.text.trim()) parts.push(rec.text.trim())
    }
  }
  return parts.join('\n').trim()
}

function extractRawUserMessageBlocks(content: unknown): string[] {
  if (typeof content === 'string') return content ? [content] : []
  if (!Array.isArray(content)) return []
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'object' && item !== null) {
      const rec = item as Record<string, unknown>
      if (rec.type !== undefined && rec.type !== 'input_text' && rec.type !== 'text' && rec.type !== 'output_text') continue
      if (typeof rec.text === 'string' && rec.text.length > 0) parts.push(rec.text)
    }
  }
  return parts
}

export function readCodexAnswer(
  threadId: string,
  turnId: string,
  home = process.env.CODEX_HOME || join(homedir(), '.codex'),
): CodexAnswerResult | null {
  if (!turnId) return null
  const opened = openVerifiedRolloutTail(threadId, home)
  if (!opened) return null
  const { fd, size, read } = opened
  try {
    const first = JSON.parse(read(0, Math.min(size, 512 * 1024)).split('\n', 1)[0]!)
    if (first.type !== 'session_meta' || first.payload?.id !== threadId) return null
    const start = Math.max(0, size - 1024 * 1024)
    const lines = read(start, size - start).split('\n')
    if (start) lines.shift()
    if (fstatSync(fd).size !== size) return null

    const messages: Array<{ phase?: string | null; text: string }> = []
    let taskCompleteMessage: string | null = null
    let turnCompleted = false
    let currentTurnId: string | null = null

    for (const line of lines) {
      if (!line.trim()) continue
      let event: Record<string, unknown>
      try {
        event = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      const p = (typeof event.payload === 'object' && event.payload !== null
        ? event.payload
        : {}) as Record<string, unknown>
      if (event.type === 'event_msg') {
        if (typeof p.turn_id === 'string') currentTurnId = p.turn_id
        if (p.type === 'task_started' && p.turn_id === turnId) {
          currentTurnId = turnId
          continue
        }
        if (p.type === 'agent_message' && (!p.turn_id || p.turn_id === turnId) && currentTurnId === turnId) {
          const txt = extractEventMsgText(p)
          const phase = typeof p.phase === 'string' ? p.phase : null
          if (txt.trim()) messages.push({ phase, text: txt })
        }
        if (p.type === 'task_complete' && p.turn_id === turnId) {
          turnCompleted = true
          if (typeof p.last_agent_message === 'string' && p.last_agent_message.trim()) {
            taskCompleteMessage = p.last_agent_message.trim()
          }
        }
      } else if (event.type === 'response_item') {
        const itemTurnId = typeof p.turn_id === 'string' ? p.turn_id : currentTurnId
        if (itemTurnId === turnId && p.role === 'assistant') {
          const text = extractMessageText(p.content)
          const phase = typeof p.phase === 'string' ? p.phase : null
          if (text) messages.push({ phase, text })
        }
      }
    }

    return classifyCodexMessages(messages, taskCompleteMessage, turnCompleted)
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

export function readCodexFinal(threadId: string, turnId: string, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  if (!turnId) return null
  const opened = openVerifiedRolloutTail(threadId, home)
  if (!opened) return null
  const { fd, size, read } = opened
  try {
    const first = JSON.parse(read(0, Math.min(size, 512 * 1024)).split('\n', 1)[0]!)
    if (first.type !== 'session_meta' || first.payload?.id !== threadId) return null
    const start = Math.max(0, size - 1024 * 1024)
    const lines = read(start, size - start).split('\n')
    if (start) lines.shift()
    if (fstatSync(fd).size !== size) return null
    for (const line of lines.reverse()) {
      if (!line.trim()) continue
      const event = JSON.parse(line)
      if (event.type !== 'event_msg') continue
      const p = event.payload
      if (p?.type === 'token_count') continue
      if (p?.type !== 'task_complete' || p.turn_id !== turnId || typeof p.last_agent_message !== 'string') return null
      const answer = readCodexAnswer(threadId, turnId, home)
      if (answer && !answer.complete) return null
      return (answer?.text || p.last_agent_message).trim() || null
    }
    return null
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

export function hasCodexInputInHistory(
  threadId: string,
  query: string | {
    readonly input: WorkerInput
    readonly handle?: Pick<WorkerHandle, 'assignmentId' | 'generation'>
  },
  home = process.env.CODEX_HOME || join(homedir(), '.codex'),
): 'found' | 'missing' | 'unknown' {
  const inputQuery = typeof query === 'string' ? null : query.input
  const handleQuery = typeof query === 'string' ? undefined : query.handle
  const needle = (typeof query === 'string' ? query : query.input.text).trim()
  if (!needle && !inputQuery) return 'unknown'
  const opened = openVerifiedRolloutTail(threadId, home)
  if (!opened) return 'unknown'
  const { fd, size, mtimeMs, read } = opened
  try {
    const start = Math.max(0, size - 1024 * 1024)
    const truncated = start > 0
    const raw = read(start, size - start)
    const lines = raw.split('\n')
    if (truncated) lines.shift()
    let corruptedLines = 0
    let sawUntaggedSameText = false
    let sawCorrupted = false
    let sawLegacyAmbiguous = false
    let matchedCount = 0
    for (const line of lines) {
      if (!line.trim()) continue
      let event: Record<string, unknown>
      try {
        event = JSON.parse(line) as Record<string, unknown>
      } catch {
        corruptedLines++
        continue
      }
      const p = (typeof event.payload === 'object' && event.payload !== null
        ? event.payload
        : {}) as Record<string, unknown>
      let texts: string[] = []
      if (event.type === 'response_item' && p.role === 'user' && (p.type === undefined || p.type === 'message')) {
        texts = extractRawUserMessageBlocks(p.content)
      } else if (event.type === 'event_msg' && p.type === 'user_message') {
        const raw = extractEventMsgText(p)
        if (raw) texts = [raw]
      }
      if (texts.length === 0) continue
      if (inputQuery) {
        let sawUntaggedCandidate = false
        for (const text of texts) {
          const detail = inspectWorkerInputIdentityDetail(text, inputQuery, handleQuery, { frameDelimiters: ['\n\n', '\n'] })
          if (detail === 'corrupted') sawCorrupted = true
          else if (detail === 'legacy_ambiguous') sawLegacyAmbiguous = true
          else if (detail === 'match') matchedCount++
          else if (extractWorkerInputTags(text).length === 0 && needle && text.includes(needle)) {
            sawUntaggedCandidate = true
          }
        }
        if (sawUntaggedCandidate) sawUntaggedSameText = true
      } else if (texts.some(text => text.includes(needle))) {
        return 'found'
      }
    }
    if (sawCorrupted) return 'unknown'
    if (matchedCount > 0) return 'found'
    if (sawLegacyAmbiguous) return 'unknown'
    if (truncated || corruptedLines > 0) return 'unknown'
    if (inputQuery?.sentAt) {
      const sentMs = Date.parse(inputQuery.sentAt)
      if (Number.isFinite(sentMs) && mtimeMs + 50 < sentMs) return 'unknown'
    }
    if (sawUntaggedSameText) return 'unknown'
    return 'missing'
  } catch {
    return 'unknown'
  } finally {
    closeSync(fd)
  }
}

export function collectCodexResult(domain: Domain, id: string, home?: string): ReportInput | null {
  const row = domain.store.getTicketIndex(id)
  if (!row || row.accessMode !== 'live_read' || row.gitDeliveryMode !== 'local_only') return null
  const handle = domain.store.getWorkerHandle(row.activeAssignmentId)
  if (handle?.adapter !== 'codex-app-server' || !handle.hostTurnId) return null
  const summary = readCodexFinal(handle.hostSessionId, handle.hostTurnId, home)
  if (!summary) return null
  const {assignmentId, generation, requirementsVersion, hostSessionId: threadId, hostTurnId: turnId} = handle
  return {assignmentId, generation, requirementsVersion, threadId, turnId, summary,
    accepted: true, evidence: [{source: 'codex.task_complete', threadId, turnId}]}
}

export function recoverReadOnlyTickets(domain: Domain, ids: string[], home?: string) {
  const candidates = ids.map(id => {
    const report = collectCodexResult(domain, id, home)
    if (!report) throw new Error('缺少对应 Codex 终态证据 ' + id)
    return {id, report}
  })
  const processes = execFileSync('/bin/ps', ['eww', '-axo', 'pid=,command='], {encoding:'utf8', maxBuffer:32*1024*1024})
  if (!processes.trim()) throw new Error('无法确认进程状态')
  return domain.store.atomic(() => candidates.map(({id, report}) => {
    if (processes.includes('SA_ASSIGNMENT_ID=' + report.assignmentId)) throw new Error('仍有子进程 ' + id)
    if (domain.store.getTicketIndex(id)?.status !== 'needs_reconcile') throw new Error('工单状态已变化 ' + id)
    return domain.recoverCodexAnswer(id, report)
  }))
}
