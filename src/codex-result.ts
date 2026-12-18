import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { Domain, ReportInput } from './domain.ts'
import type { WorkerHandle, WorkerInput } from './contracts.ts'
import { evaluateHostInputHistory } from './input-evidence.ts'
import { resolveCodexRolloutPath } from './adapters/codex-transcript.ts'

export type CodexAnswerPhase = 'final_answer' | 'partial_answer' | 'unphased'

export type CodexTurnCompletionEvidence =
  | { readonly kind: 'completed'; readonly eventType: 'task_complete' | 'turn_aborted'; readonly at: string | null }
  | { readonly kind: 'incomplete'; readonly reason: string }
  | { readonly kind: 'conflict'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly reason: string }

const MAX_OFFLINE_ROLLOUT_BYTES = 64 * 1024 * 1024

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
    if (!stat.isFile()) {
      closeSync(fd)
      return null
    }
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
    const blocks: string[] = []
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
        const rawMsg = extractEventMsgText(p)
        if (rawMsg) texts = [rawMsg]
      }
      if (texts.length === 0) continue
      if (inputQuery) {
        for (const text of texts) {
          if (text) blocks.push(text)
        }
      } else if (texts.some(text => text.includes(needle))) {
        return 'found'
      }
    }
    if (inputQuery) {
      return evaluateHostInputHistory(
        {
          blocks,
          frameDelimiters: ['\n\n', '\n'],
          truncated,
          corruptedLines,
          historyMtimeMs: mtimeMs,
        },
        inputQuery,
        handleQuery,
      )
    }
    if (truncated || corruptedLines > 0) return 'unknown'
    return 'missing'
  } catch {
    return 'unknown'
  } finally {
    closeSync(fd)
  }
}

export function readCodexTurnCompletionEvidence(
  threadId: string,
  turnId: string,
  home = process.env.CODEX_HOME || join(homedir(), '.codex'),
): CodexTurnCompletionEvidence {
  const cleanThreadId = threadId.trim()
  const cleanTurnId = turnId.trim()
  if (!cleanThreadId || !cleanTurnId) {
    return { kind: 'unknown', reason: '缺少 Codex 线程或轮次标识' }
  }
  const opened = openVerifiedRolloutTail(cleanThreadId, home)
  if (!opened) {
    return { kind: 'unknown', reason: '未找到可信 Codex rollout 文件' }
  }
  const { fd, size, mtimeMs } = opened
  try {
    if (size === 0) {
      return { kind: 'incomplete', reason: 'Codex rollout 文件为空' }
    }
    if (size > MAX_OFFLINE_ROLLOUT_BYTES) {
      return { kind: 'conflict', reason: 'Codex rollout 文件过大，无法完整核验离线完结证据' }
    }
    const buf = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const n = readSync(fd, buf, offset, size - offset, offset)
      if (n <= 0) break
      offset += n
    }
    if (offset !== size) {
      return { kind: 'conflict', reason: '读取 Codex rollout 文件不完整，无法确认静默' }
    }
    const raw = buf.toString('utf8')
    const afterStat = fstatSync(fd)
    if (afterStat.size !== size || afterStat.mtimeMs !== mtimeMs) {
      return { kind: 'conflict', reason: 'Codex rollout 仍在写入变化中，无法确认静默' }
    }
    const lines = raw.split('\n')
    let headerChecked = false
    const activeTurnIds = new Set<string>()
    let targetStarted = false
    let targetTerminal: { readonly eventType: 'task_complete' | 'turn_aborted'; readonly at: string | null } | null = null
    let duplicateTargetLifecycle = false
    let duplicateLifecycleReason = ''
    let laterTurnStarted = false
    let postTerminalUserInput = false
    let sawOtherTurn = false

    for (const line of lines) {
      if (!line.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return { kind: 'conflict', reason: 'Codex rollout 存在损坏或不完整记录，无法确认静默' }
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { kind: 'conflict', reason: 'Codex rollout 存在非法记录格式，无法确认静默' }
      }
      const event = parsed as Record<string, unknown>
      const p = typeof event.payload === 'object' && event.payload !== null && !Array.isArray(event.payload)
        ? (event.payload as Record<string, unknown>)
        : null
      if (!headerChecked) {
        headerChecked = true
        if (event.type !== 'session_meta' || p?.id !== cleanThreadId) {
          return { kind: 'conflict', reason: 'Codex rollout 头部会话标识不匹配' }
        }
        continue
      }
      if (event.type === 'event_msg' && p) {
        const evType = typeof p.type === 'string' ? p.type : ''
        const evTurnId = typeof p.turn_id === 'string' && p.turn_id.trim() ? p.turn_id.trim() : null
        const evAt = typeof event.timestamp === 'string' ? event.timestamp : null
        if (evTurnId && evTurnId !== cleanTurnId) sawOtherTurn = true
        if (evType === 'task_started') {
          if (!evTurnId) {
            return { kind: 'conflict', reason: 'Codex rollout 存在缺少 turn_id 的 task_started 记录' }
          }
          activeTurnIds.add(evTurnId)
          if (evTurnId === cleanTurnId) {
            if (targetStarted || targetTerminal !== null) {
              duplicateTargetLifecycle = true
              duplicateLifecycleReason = 'Codex rollout 存在目标轮次的异常重复 task_started 记录'
            }
            targetStarted = true
          } else if (targetTerminal !== null) {
            laterTurnStarted = true
          }
          continue
        }
        if (evType === 'task_complete' || evType === 'turn_aborted') {
          if (!evTurnId) {
            return { kind: 'conflict', reason: `Codex rollout 存在缺少 turn_id 的 ${evType} 记录` }
          }
          activeTurnIds.delete(evTurnId)
          if (evTurnId === cleanTurnId) {
            if (targetTerminal !== null) {
              duplicateTargetLifecycle = true
              duplicateLifecycleReason = `Codex rollout 存在目标轮次的重复终态记录 (${targetTerminal.eventType} / ${evType})`
            } else {
              targetTerminal = { eventType: evType, at: evAt }
            }
          } else if (targetTerminal !== null) {
            laterTurnStarted = true
          }
          continue
        }
        if (evType === 'user_message' && targetTerminal !== null) {
          postTerminalUserInput = true
        }
        if (evTurnId && evTurnId !== cleanTurnId && targetTerminal !== null) {
          laterTurnStarted = true
        }
      } else if (event.type === 'response_item' && p) {
        if (p.role === 'user' && (p.type === undefined || p.type === 'message') && targetTerminal !== null) {
          postTerminalUserInput = true
        }
      }
    }

    if (!headerChecked) {
      return { kind: 'incomplete', reason: 'Codex rollout 缺少头部会话标识' }
    }
    if (postTerminalUserInput) {
      return { kind: 'conflict', reason: 'Codex rollout 在目标轮次完结后出现新的用户输入' }
    }
    if (duplicateTargetLifecycle) {
      return { kind: 'conflict', reason: duplicateLifecycleReason }
    }
    if (laterTurnStarted) {
      return { kind: 'conflict', reason: 'Codex rollout 存在目标轮次之后的后续轮次，末轮归属不符' }
    }
    if (activeTurnIds.size > 0) {
      if (activeTurnIds.has(cleanTurnId)) {
        return { kind: 'incomplete', reason: 'Codex rollout 目标轮次已启动但尚未出现完结记录' }
      }
      return { kind: 'incomplete', reason: 'Codex rollout 存在未完结的活跃轮次' }
    }
    if (targetTerminal !== null) {
      return { kind: 'completed', eventType: targetTerminal.eventType, at: targetTerminal.at }
    }
    if (sawOtherTurn) {
      return { kind: 'conflict', reason: 'Codex rollout 仅包含其他轮次记录，目标轮次不匹配' }
    }
    if (targetStarted) {
      return { kind: 'incomplete', reason: 'Codex rollout 目标轮次尚未出现完结记录' }
    }
    return { kind: 'incomplete', reason: 'Codex rollout 未包含目标轮次的完结证据' }
  } catch {
    return { kind: 'conflict', reason: '读取 Codex rollout 离线完结证据失败' }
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
