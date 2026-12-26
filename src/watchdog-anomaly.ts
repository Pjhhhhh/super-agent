import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveAgyBrainDirCandidates, resolveAgyTranscriptPath } from './adapters/agy-result.ts'
import { inspectTranscriptExecutionHealth, parseCodexToolOutput, resolveCodexRolloutPath } from './adapters/codex-transcript.ts'
export { inspectTranscriptExecutionHealth }
import type { AdapterKind, HostWorkerAdapter } from './contracts.ts'
import type { Domain } from './domain.ts'
import type { SuperAgentPaths } from './paths.ts'
import { normalizeErrorSignature } from './receipt-format.ts'
import type { TicketIndexRow, WorkerHandleRow } from './store.ts'
import type { WatchdogAnomalyKind, WatchdogReconcileEntry } from './watchdog.ts'
import { countUserDirtyWorktreeFiles } from './workspace-manager.ts'

export { normalizeErrorSignature }

export interface TranscriptAnomalyInspection {
  readonly stepCount: number
  readonly writeToolCount: number
  readonly recentSteps: readonly string[]
  readonly repeatedErrors: readonly string[]
  readonly fatalEnvErrors: readonly string[]
  readonly maxRepeatedReadSig: number
  readonly topRepeatedReadSig: string | null
  readonly maxSingleFileReads: number
  readonly topRepeatedReadFile: string | null
  readonly tokenTotal: number
  readonly nonCachedTokenTotal: number
}

export interface WatchdogAnomalySuspect {
  readonly kind: WatchdogAnomalyKind
  readonly reason: string
  readonly autoStop: boolean
  readonly evidence?: readonly string[]
}

export interface AnomalyProbeOptions {
  readonly store: Domain['store']
  readonly paths: SuperAgentPaths
  readonly hardTimeoutMs: number
  readonly softNoCheckpointMs?: number
  readonly spinMinSteps?: number
  readonly spinRepeatedErrors?: number
  readonly spinTokenThreshold?: number
  readonly spinIdleMs?: number
  readonly brainDirs?: readonly string[]
  readonly codexHomeDir?: string
  readonly hasDiagnoseHook?: boolean
}

const MAX_PROGRESS_ITEMS = 5
const MAX_RECENT_STEPS = 8
const MAX_STEP_CHARS = 180
const WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'apply_patch',
])
const FATAL_ENV_ERROR_RE = /(?:Command failed to run:|Encountered error in step execution:|failed to create PTY|operation not permitted|\bEPERM\b|sandbox-exec:[^\n]*deny)/i
const READ_BODY_PREFIX_RE = /^(?:Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?)?(?:Showing lines |Partial read |Showing binary file )/i
const EMBEDDED_WRITE_RE = /\btools\.(?:apply_patch|write_file|edit_file)\s*\(/

interface StoredReportDoc {
  readonly assignmentId?: string
  readonly generation?: number
  readonly requirementsVersion?: number
  readonly state?: string
  readonly summary?: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function truncateText(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`
}

export function normalizeWatchdogErrorSignature(detail: string): string {
  return detail
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\/[^\s"'`():;]+/g, '<path>')
    .replace(/\b[0-9a-f]{7,40}\b/gi, '<hex>')
    .replace(/\b\d+(?:\.\d+)?(ms|s|m|h|k|tokens?|tok|%)?\b/gi, (_m, unit?: string) => (unit ? `<n>${unit}` : '<n>'))
    .replace(/\s+/g, ' ')
    .trim()
}

export function isSafeSessionId(sessionId: string): boolean {
  const trimmed = sessionId.trim()
  if (!trimmed) return false
  return !trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('\0') && !trimmed.includes('..')
}

function parseTimestampMs(raw?: string | null): number | null {
  if (!raw) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function stripQuoted(value: unknown): string {
  if (typeof value === 'string') {
    const t = value.trim()
    if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
      try {
        const parsed = JSON.parse(t)
        if (typeof parsed === 'string') return parsed.trim()
      } catch {}
    }
    return t
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function checkpointActivityMs(row: TicketIndexRow, handle: WorkerHandleRow | undefined): number | null {
  const candidates = [
    parseTimestampMs(row.checkpointAt),
    parseTimestampMs(handle?.startedAt ?? null),
  ].filter((value): value is number => value !== null)
  return candidates.length > 0 ? Math.max(...candidates) : null
}

function getTranscriptMtimeMs(transcriptPath: string | null): number | null {
  if (!transcriptPath || !existsSync(transcriptPath)) return null
  try {
    const ms = statSync(transcriptPath).mtimeMs
    return Number.isFinite(ms) ? ms : null
  } catch {
    return null
  }
}

export function readRecentProgressReports(
  store: Domain['store'],
  assignmentId: string,
  generation: number,
  requirementsVersion: number,
): Array<{ readonly summary: string; readonly evidenceJson: string }> {
  const ids = store.getDoc<string[]>(`reports:${assignmentId}`, assignmentId) ?? []
  const items: Array<{ readonly summary: string; readonly evidenceJson: string }> = []
  for (let i = ids.length - 1; i >= 0 && items.length < MAX_PROGRESS_ITEMS; i--) {
    const id = ids[i]
    if (!id) continue
    const report = store.getDoc<StoredReportDoc>('report', id)
    if (!report) continue
    if (report.assignmentId !== assignmentId) continue
    if (report.generation !== generation) continue
    if (report.requirementsVersion !== requirementsVersion) continue
    if (report.state !== 'progress') continue
    const ev = store.getDoc<unknown>('evidence', id)
    items.unshift({
      summary: typeof report.summary === 'string' ? report.summary.trim() : '',
      evidenceJson: JSON.stringify(ev ?? null),
    })
  }
  return items
}

export function resolveTranscriptPathForHandle(
  paths: SuperAgentPaths,
  handle: WorkerHandleRow,
  brainDirs?: readonly string[],
  codexHomeDir?: string,
): string | null {
  if (!isSafeSessionId(handle.hostSessionId)) return null
  if (handle.adapter === 'codex-app-server') {
    return resolveCodexRolloutPath({
      threadId: handle.hostSessionId,
      codexHomeDir,
      skipNegativeCache: true,
    })
  }
  if (handle.adapter === 'agy-cli' || handle.adapter === 'agy-app') {
    const candidates = brainDirs && brainDirs.length > 0
      ? brainDirs
      : resolveAgyBrainDirCandidates({
          homeDir: paths.homeDir,
          assignmentId: handle.assignmentId,
          generation: handle.generation,
          includeUserDefaults: true,
        })
    return resolveAgyTranscriptPath({
      brainDirs: candidates,
      hostSessionId: handle.hostSessionId,
      preferFull: true,
    })
  }
  return null
}

export function extractTranscriptStepInfo(row: Record<string, unknown>): {
  readonly isStep: boolean
  readonly summary: string | null
  readonly errorText: string | null
  readonly fatalEnv: boolean
  readonly writeToolCount: number
  readonly readTargets: readonly { readonly file: string; readonly sig: string }[]
  readonly tokens: number
  readonly nonCachedTokens: number
} {
  const rowType = typeof row.type === 'string' ? row.type : ''
  const upperType = rowType.toUpperCase()
  const rawInput = typeof row.input_tokens === 'number' && Number.isFinite(row.input_tokens) ? Math.max(0, row.input_tokens) : 0
  const cached = typeof row.cache_read_tokens === 'number' && Number.isFinite(row.cache_read_tokens) ? Math.max(0, row.cache_read_tokens) : 0
  const output = typeof row.output_tokens === 'number' && Number.isFinite(row.output_tokens) ? Math.max(0, row.output_tokens) : 0
  const agyTokens = rawInput + cached + output
  const agyNonCached = rawInput + output

  if (upperType === 'PLANNER_RESPONSE') {
    const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : []
    const names: string[] = []
    const readTargets: Array<{ file: string; sig: string }> = []
    let writeToolCount = 0
    for (const rawTc of toolCalls) {
      const tc = asRecord(rawTc)
      if (!tc) continue
      const name = typeof tc.name === 'string' ? tc.name.trim() : ''
      if (name) names.push(name)
      if (WRITE_TOOLS.has(name)) writeToolCount++
      if (name === 'read_file' || name === 'view_file') {
        const args = asRecord(tc.args)
        const file = stripQuoted(args?.Path ?? args?.path ?? args?.AbsolutePath ?? args?.file)
        if (file) {
          const start = stripQuoted(args?.StartLine ?? args?.startLine ?? '')
          const end = stripQuoted(args?.EndLine ?? args?.endLine ?? '')
          const offset = stripQuoted(args?.ByteOffset ?? args?.byteOffset ?? args?.offset ?? '')
          readTargets.push({ file, sig: offset ? `${file}:${start}-${end}@${offset}` : `${file}:${start}-${end}` })
        }
      }
    }
    const toolName = names.length > 0 ? names.slice(0, 3).join(',') : (typeof row.tool_name === 'string' ? row.tool_name : '')
    const content = typeof row.content === 'string' ? row.content : ''
    const label = toolName ? `planner:${toolName}` : `planner:${truncateText(content || 'step', 100)}`
    return { isStep: true, summary: truncateText(label, MAX_STEP_CHARS), errorText: null, fatalEnv: false, writeToolCount, readTargets, tokens: agyTokens, nonCachedTokens: agyNonCached }
  }

  if (upperType === 'TOOL_RESULT' || upperType === 'ERROR_MESSAGE' || upperType === 'GENERIC') {
    const content = typeof row.content === 'string' ? row.content : ''
    const status = typeof row.status === 'string' ? row.status : ''
    const toolName = typeof row.tool_name === 'string' ? row.tool_name : (typeof row.name === 'string' ? row.name : rowType)
    const lowerTool = toolName.toLowerCase()
    const isReadPrefix = READ_BODY_PREFIX_RE.test(content)
    const isHostStepError = /^(?:Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?)?(?:Command failed to run:|Encountered error in step execution:)/i.test(content)
    const hasZeroExit = row.exit_code === 0 || /\bCommand exited with code 0\b/i.test(content)
    const ignoreErrByZeroExit = hasZeroExit && !/^(?:ERROR|FAILED)$/i.test(status) && !isHostStepError
    const isFatalEnv = !isReadPrefix && !ignoreErrByZeroExit && FATAL_ENV_ERROR_RE.test(content)
    const isReadBody = isReadPrefix
      || ((lowerTool === 'read_file' || lowerTool === 'view_file' || lowerTool === 'grep_search' || lowerTool === 'find_by_name')
        && status.toUpperCase() !== 'ERROR' && status.toUpperCase() !== 'FAILED' && !isFatalEnv)
    const isSearchNoMatch = (lowerTool.includes('rg') || lowerTool.includes('grep') || /(?:^|\s)(?:rg|grep)\b/.test(content))
      && /Command exited with code 1\b/i.test(content)
      && !/stderr|error:|ENOENT|EACCES/i.test(content)
    const isErr = !ignoreErrByZeroExit && (isFatalEnv
      || upperType === 'ERROR_MESSAGE'
      || /error|failed|denied|rejected/i.test(status)
      || (!isReadBody && !isSearchNoMatch && /(?:^|\s)(?:Error:|ERR_|FAIL\b|ENOENT|EACCES|permission denied|rejected|Command exited with code [1-9])/i.test(content)))
    const label = isErr ? `error:${toolName}:${truncateText(content, 110)}` : `tool:${toolName}:${truncateText(content, 80)}`
    return {
      isStep: false,
      summary: content || isErr ? truncateText(label, MAX_STEP_CHARS) : null,
      errorText: isErr ? content : null,
      fatalEnv: isFatalEnv,
      writeToolCount: 0,
      readTargets: [],
      tokens: agyTokens,
      nonCachedTokens: agyNonCached,
    }
  }

  if (rowType === 'event_msg') {
    const payload = asRecord(row.payload)
    if (!payload) return { isStep: false, summary: null, errorText: null, fatalEnv: false, writeToolCount: 0, readTargets: [], tokens: 0, nonCachedTokens: 0 }
    if (payload.type === 'token_count') {
      const info = asRecord(payload.info)
      const total = asRecord(info?.total_token_usage)
      const totIn = typeof total?.input_tokens === 'number' && Number.isFinite(total.input_tokens) ? Math.max(0, total.input_tokens) : 0
      const totCached = typeof total?.cached_input_tokens === 'number' && Number.isFinite(total.cached_input_tokens) ? Math.max(0, total.cached_input_tokens) : 0
      const totOut = typeof total?.output_tokens === 'number' && Number.isFinite(total.output_tokens) ? Math.max(0, total.output_tokens) : 0
      return { isStep: false, summary: null, errorText: null, fatalEnv: false, writeToolCount: 0, readTargets: [], tokens: totIn + totOut, nonCachedTokens: Math.max(0, totIn - totCached) + totOut }
    }
    if (payload.type === 'agent_message') {
      const msg = typeof payload.message === 'string' ? payload.message : ''
      return { isStep: true, summary: truncateText(`agent:${msg}`, MAX_STEP_CHARS), errorText: null, fatalEnv: false, writeToolCount: 0, readTargets: [], tokens: 0, nonCachedTokens: 0 }
    }
  }

  if (rowType === 'response_item') {
    const payload = asRecord(row.payload)
    if (!payload) return { isStep: false, summary: null, errorText: null, fatalEnv: false, writeToolCount: 0, readTargets: [], tokens: 0, nonCachedTokens: 0 }
    const pType = typeof payload.type === 'string' ? payload.type : ''
    if (pType === 'function_call' || pType === 'custom_tool_call') {
      const name = typeof payload.name === 'string' ? payload.name : 'tool'
      const writeToolCount = WRITE_TOOLS.has(name) || (name === 'exec' && typeof payload.input === 'string' && EMBEDDED_WRITE_RE.test(payload.input)) ? 1 : 0
      return { isStep: true, summary: truncateText(`call:${name}`, MAX_STEP_CHARS), errorText: null, fatalEnv: false, writeToolCount, readTargets: [], tokens: 0, nonCachedTokens: 0 }
    }
    if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
      const { text: out, zeroExit } = parseCodexToolOutput(payload.output)
      const isFatalEnv = !zeroExit && FATAL_ENV_ERROR_RE.test(out)
      const isErr = !zeroExit && (isFatalEnv || /(?:Error:|exit code [1-9]|failed|denied|rejected|FAIL\b)/i.test(out))
      return { isStep: false, summary: truncateText(`${isErr ? 'error' : 'result'}:${out}`, MAX_STEP_CHARS), errorText: isErr ? out : null, fatalEnv: isFatalEnv, writeToolCount: 0, readTargets: [], tokens: 0, nonCachedTokens: 0 }
    }
  }

  return { isStep: false, summary: null, errorText: null, fatalEnv: false, writeToolCount: 0, readTargets: [], tokens: agyTokens, nonCachedTokens: agyNonCached }
}

export function inspectTranscriptForAnomalies(transcriptPath: string | null): TranscriptAnomalyInspection {
  const empty: TranscriptAnomalyInspection = {
    stepCount: 0, writeToolCount: 0, recentSteps: [], repeatedErrors: [], fatalEnvErrors: [],
    maxRepeatedReadSig: 0, topRepeatedReadSig: null, maxSingleFileReads: 0, topRepeatedReadFile: null, tokenTotal: 0, nonCachedTokenTotal: 0,
  }
  if (!transcriptPath || !existsSync(transcriptPath)) return empty
  let raw = ''
  try {
    raw = readFileSync(transcriptPath, 'utf8')
  } catch {
    return empty
  }
  let stepCount = 0
  let writeToolCount = 0
  let tokenTotal = 0
  let nonCachedTokenTotal = 0
  let maxCodexTotal = 0
  let maxCodexNonCached = 0
  const recentSteps: string[] = []
  const errorCounts = new Map<string, number>()
  const fatalEnvErrors: string[] = []
  const readSigCounts = new Map<string, number>()
  const readFileCounts = new Map<string, number>()

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const row = asRecord(parsed)
    if (!row) continue
    const item = extractTranscriptStepInfo(row)
    if (item.isStep) stepCount += 1
    writeToolCount += item.writeToolCount
    if (item.writeToolCount > 0) {
      readSigCounts.clear()
      readFileCounts.clear()
    }
    for (const rt of item.readTargets) {
      readSigCounts.set(rt.sig, (readSigCounts.get(rt.sig) ?? 0) + 1)
      readFileCounts.set(rt.file, (readFileCounts.get(rt.file) ?? 0) + 1)
    }
    if (row.type === 'event_msg') {
      if (item.tokens > maxCodexTotal) maxCodexTotal = item.tokens
      if (item.nonCachedTokens > maxCodexNonCached) maxCodexNonCached = item.nonCachedTokens
    } else {
      tokenTotal += item.tokens
      nonCachedTokenTotal += item.nonCachedTokens
    }
    if (item.summary) {
      recentSteps.push(item.summary)
      if (recentSteps.length > MAX_RECENT_STEPS) recentSteps.shift()
    }
    if (item.fatalEnv && item.errorText) {
      fatalEnvErrors.push(normalizeErrorSignature(item.errorText))
    }
    if (item.errorText) {
      const sig = normalizeErrorSignature(item.errorText)
      if (sig) errorCounts.set(sig, (errorCounts.get(sig) ?? 0) + 1)
    }
  }

  let maxRepeatedReadSig = 0
  let topRepeatedReadSig: string | null = null
  for (const [sig, count] of readSigCounts) {
    if (count > maxRepeatedReadSig) {
      maxRepeatedReadSig = count
      topRepeatedReadSig = sig
    }
  }
  let maxSingleFileReads = 0
  let topRepeatedReadFile: string | null = null
  for (const [file, count] of readFileCounts) {
    if (count > maxSingleFileReads) {
      maxSingleFileReads = count
      topRepeatedReadFile = file
    }
  }

  const repeatedErrors = [...errorCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([sig, count]) => `${count}x ${sig}`)

  return {
    stepCount,
    writeToolCount,
    recentSteps,
    repeatedErrors,
    fatalEnvErrors: fatalEnvErrors.slice(0, 5),
    maxRepeatedReadSig,
    topRepeatedReadSig,
    maxSingleFileReads,
    topRepeatedReadFile,
    tokenTotal: Math.max(tokenTotal, maxCodexTotal),
    nonCachedTokenTotal: Math.max(nonCachedTokenTotal, maxCodexNonCached),
  }
}

export function detectWatchdogAnomaly(
  options: AnomalyProbeOptions,
  row: TicketIndexRow,
  handle: WorkerHandleRow,
  wallMs: number,
): WatchdogAnomalySuspect | null {
  if (row.status !== 'running' || row.role === 'watchdog') return null
  const recent = readRecentProgressReports(options.store, handle.assignmentId, handle.generation, row.requirementsVersion)
  if (recent.length >= 3) {
    const tail = recent.slice(-3)
    const first = tail[0]!
    if (tail.every(item => item.summary === first.summary && item.evidenceJson === first.evidenceJson)) {
      const hardRepeat = recent.length >= 5 && recent.slice(-5).every(item => item.summary === first.summary && item.evidenceJson === first.evidenceJson)
      return {
        kind: 'semantic_repeated_progress',
        reason: `同一代次最近 ${hardRepeat ? 5 : 3} 份进展与证据完全相同（${truncateText(first.summary || '空摘要', 60)}）`,
        autoStop: hardRepeat || options.hasDiagnoseHook === false,
      }
    }
  }

  const transcriptPath = resolveTranscriptPathForHandle(options.paths, handle, options.brainDirs, options.codexHomeDir)
  const inspection = inspectTranscriptForAnomalies(transcriptPath)
  if (inspection.fatalEnvErrors.length >= 2) {
    return {
      kind: 'fatal_env_error',
      reason: `检测到 ${inspection.fatalEnvErrors.length} 次致命环境/沙箱阻断错误：${inspection.fatalEnvErrors[0]}`,
      autoStop: true,
      evidence: inspection.fatalEnvErrors,
    }
  }

  const spinMinSteps = options.spinMinSteps ?? 8
  const spinRepeatedErrors = options.spinRepeatedErrors ?? 3
  const spinTokenThreshold = options.spinTokenThreshold ?? 80_000
  const spinIdleMs = options.spinIdleMs ?? 5 * 60 * 1000
  const softNoCheckpointMs = Math.min(
    options.softNoCheckpointMs ?? 8 * 60 * 1000,
    Math.max(1_000, options.hardTimeoutMs - 1_000),
  )

  const transcriptMtimeMs = getTranscriptMtimeMs(transcriptPath)
  const checkpointLastMs = checkpointActivityMs(row, handle)
  const checkpointAgeMs = checkpointLastMs !== null && checkpointLastMs <= wallMs ? wallMs - checkpointLastMs : 0
  const maxRepeatedError = inspection.repeatedErrors.reduce((max, line) => {
    const match = /^(\d+)x\s/.exec(line)
    const n = match?.[1] ? Number(match[1]) : 0
    return Math.max(max, n)
  }, 0)

  if (inspection.stepCount >= 6 && maxRepeatedError >= 4) {
    return {
      kind: 'semantic_transcript_spin',
      reason: `活跃推理已达 ${inspection.stepCount} 步且同类错误/拒绝重复 ${maxRepeatedError} 次`,
      autoStop: true,
      evidence: inspection.repeatedErrors,
    }
  }

  if (inspection.maxRepeatedReadSig >= 4) {
    return {
      kind: 'read_loop_spin',
      reason: `同一读取范围重复 ${inspection.maxRepeatedReadSig} 次（${truncateText(inspection.topRepeatedReadSig ?? '', 120)}）`,
      autoStop: true,
    }
  }

  if (inspection.maxSingleFileReads >= 20 && inspection.writeToolCount === 0) {
    return {
      kind: 'read_loop_spin',
      reason: `单文件连续读取 ${inspection.maxSingleFileReads} 次且零写入操作（${truncateText(inspection.topRepeatedReadFile ?? '', 120)}）`,
      autoStop: false,
    }
  }

  const tokenObserved = Math.max(inspection.tokenTotal, handle.tokenUsage?.totalTokens ?? 0)
  const handleNonCached = handle.tokenUsage
    ? Math.max(0, handle.tokenUsage.inputTokens - handle.tokenUsage.cachedInputTokens) + handle.tokenUsage.outputTokens
    : 0
  const nonCachedObserved = Math.max(inspection.nonCachedTokenTotal, handleNonCached)
  if (
    row.accessMode === 'write'
    && inspection.stepCount >= 30
    && (nonCachedObserved >= 500_000 || tokenObserved >= 4_000_000)
    && inspection.writeToolCount === 0
    && checkpointAgeMs >= 300_000
    && countUserDirtyWorktreeFiles(handle.workspaceDir || row.workspaceDir) === 0
  ) {
    return {
      kind: 'read_loop_spin',
      reason: `写工单推理 ${inspection.stepCount} 步、非缓存消耗 ${nonCachedObserved} Token（总 ${tokenObserved}）且超过 ${Math.round(checkpointAgeMs / 1000)}s 零编辑零检查点`,
      autoStop: false,
    }
  }

  if (inspection.stepCount >= spinMinSteps && maxRepeatedError >= spinRepeatedErrors) {
    return {
      kind: 'semantic_transcript_spin',
      reason: `活跃推理已达 ${inspection.stepCount} 步且同类错误/拒绝重复 ${maxRepeatedError} 次`,
      autoStop: false,
      evidence: inspection.repeatedErrors,
    }
  }

  if (inspection.stepCount >= 10 && tokenObserved >= spinTokenThreshold && checkpointAgeMs >= spinIdleMs) {
    return {
      kind: 'semantic_transcript_spin',
      reason: `推理 ${inspection.stepCount} 步、消耗 ${tokenObserved} Token 且超过 ${Math.round(checkpointAgeMs / 1000)}s 无新进展`,
      autoStop: false,
    }
  }

  if (inspection.stepCount < 3 && transcriptMtimeMs !== null && transcriptMtimeMs <= wallMs && (wallMs - transcriptMtimeMs) >= 180_000 && checkpointAgeMs < options.hardTimeoutMs) {
    return {
      kind: 'semantic_long_no_checkpoint',
      reason: `启动后超过 ${Math.round((wallMs - transcriptMtimeMs) / 1000)}s 仍停留在早期静默状态（仅 ${inspection.stepCount} 步推理）`,
      autoStop: false,
    }
  }

  if (inspection.stepCount >= 3 && checkpointAgeMs >= softNoCheckpointMs && checkpointAgeMs < options.hardTimeoutMs) {
    return {
      kind: 'semantic_long_no_checkpoint',
      reason: `已连续活跃 ${Math.round(checkpointAgeMs / 1000)}s（${inspection.stepCount} 步推理）未记录阶段检查点`,
      autoStop: false,
    }
  }

  return null
}

export async function handleAutoStopSuspect(input: {
  readonly domain: Domain
  readonly adapters: Partial<Record<AdapterKind, HostWorkerAdapter>>
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly kind: WatchdogAnomalyKind
  readonly reason: string
  readonly fingerprint: string
  readonly evidence?: readonly string[]
}): Promise<WatchdogReconcileEntry> {
  let reason = input.reason
  const row = input.domain.store.getTicketIndex(input.ticketId)
  const handle = input.domain.store.getWorkerHandle(input.assignmentId)
  if (row?.accessMode === 'write') {
    const dir = handle?.workspaceDir || row.workspaceDir
    const count = countUserDirtyWorktreeFiles(dir)
    if (count > 0) reason = `${reason}（工作树已保留 ${count} 处未提交改动）`
  }
  const paused = input.domain.tripAnomalyPause(input.ticketId, input.assignmentId, input.generation, {
    kind: input.kind,
    reason,
    fingerprint: input.fingerprint,
    ...(input.evidence ? { evidence: input.evidence } : {}),
  })
  if (paused?.status === 'pause_requested') await input.domain.dispatchStops(input.adapters)
  return {
    ticketId: input.ticketId,
    assignmentId: input.assignmentId,
    generation: input.generation,
    anomaly: input.kind,
    reason,
    fingerprint: input.fingerprint,
    applied: true,
    statusAfter: input.domain.get(input.ticketId)?.status ?? null,
  }
}
