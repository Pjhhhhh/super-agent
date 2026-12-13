import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { Domain, ReportInput } from './domain.ts'
import { resolveCodexRolloutPath } from './adapters/codex-transcript.ts'

// Only a matching terminal event can recover a lost read-only callback.
export function readCodexFinal(threadId: string, turnId: string, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const path = resolveCodexRolloutPath({threadId, codexHomeDir: home})
  if (!path || !turnId) return null
  const sessionRoot = realpathSync(join(home, 'sessions'))
  if (!realpathSync(path).startsWith(sessionRoot + sep)) return null
  const fd = openSync(path, 'r')
  try {
    const {size} = fstatSync(fd)
    const read = (at: number, length: number) => {
      const bytes = Buffer.alloc(length)
      return bytes.toString('utf8', 0, readSync(fd, bytes, 0, length, at))
    }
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
      return p.last_agent_message.trim() || null
    }
    return null
  } catch {
    return null
  } finally { closeSync(fd) }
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
