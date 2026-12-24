import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { key } from '../vendor/deepseek/core/index.ts'
import { readAgyTranscriptModelEvidence, readAgyTranscriptUsage } from './adapters/agy-transcript.ts'
import { readCodexRolloutModelEvidence, readCodexRolloutUsage, resolveCodexRolloutPath } from './adapters/codex-transcript.ts'
import {
  aggregateTokenUsage,
  parseTokenUsage,
  resolveEffectiveExecutionPool,
  type ExecutionPoolKey,
  type RoleModel,
  type TicketStatus,
  type TokenUsageSummary,
} from './contracts.ts'
import type { Domain } from './domain.ts'
import { agyModelsMatch, extractEffortFromModelName } from './model-evidence.ts'
import { ensureIsolatedAgyWatchdogHome, type SuperAgentPaths } from './paths.ts'
import type { TicketIndexRow, WorkerHandleRow } from './store.ts'
import type { WatchdogDiagnoseHook, WatchdogDiagnosisContext, WatchdogDiagnosisResult } from './watchdog.ts'

export type SemanticVerdict = 'on_track' | 'looping' | 'drifting' | 'stalled'
export type SemanticConfidence = 'low' | 'medium' | 'high'
export type SemanticSuggestedAction = 'none' | 'follow_up' | 'pause' | 'cancel'
export type SemanticSuspectKind = 'repeated_progress' | 'transcript_spin' | 'long_no_checkpoint'
export type SemanticAnomalyKind =
  | 'semantic_repeated_progress'
  | 'semantic_transcript_spin'
  | 'semantic_long_no_checkpoint'

export type SemanticModelEvidenceSource = 'agy_transcript' | 'codex_rollout' | 'codex_event'

export interface SemanticDiagnosisVerdict {
  readonly verdict: SemanticVerdict
  readonly confidence: SemanticConfidence
  readonly evidence: string
  readonly suggestedAction: SemanticSuggestedAction
  readonly userMessage: string
  readonly modelUsed?: string | null
}

export interface SemanticDiagnosisRecord extends SemanticDiagnosisVerdict {
  readonly id: string
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly fingerprint: string
  readonly suspectReason: string
  readonly diagnosedAt: string
  readonly advisorySent: boolean
  readonly requestedModel?: string | null
  readonly confirmedModel?: string | null
  readonly runtimeModelConfirmed?: boolean
  readonly modelMismatch?: boolean
  readonly modelEvidenceSource?: SemanticModelEvidenceSource | null
  readonly hostSessionId?: string | null
  readonly tokenUsage?: TokenUsageSummary | null
}

export interface SemanticEvidencePack {
  readonly ticketId: string
  readonly title: string
  readonly instructions: string
  readonly requirementsVersion: number
  readonly status: TicketStatus
  readonly ageMs: number | null
  readonly suspectKind: string
  readonly suspectReason: string
  readonly recentProgress: readonly string[]
  readonly recentTranscriptSteps: readonly string[]
  readonly repeatedToolErrors: readonly string[]
  readonly gitDiffStat: string
  readonly tokenTotal: number
}

export interface SemanticModelInvokeInput {
  readonly poolKey: ExecutionPoolKey
  readonly roleModel: RoleModel
  readonly prompt: string
  readonly emptyCwd: string
  readonly timeoutMs: number
}

export interface SemanticModelInvokeOutput {
  readonly text: string
  readonly modelUsed?: string | null
  readonly requestedModel?: string | null
  readonly confirmedModel?: string | null
  readonly runtimeModelConfirmed?: boolean
  readonly modelMismatch?: boolean
  readonly modelEvidenceSource?: SemanticModelEvidenceSource | null
  readonly hostSessionId?: string | null
  readonly tokenUsage?: TokenUsageSummary | null
}

export type SemanticModelInvoker = (input: SemanticModelInvokeInput) => Promise<SemanticModelInvokeOutput>

export interface SemanticSuspectDetection {
  readonly kind: SemanticAnomalyKind
  readonly reason: string
}

export interface SemanticProbeOptions {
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
}

export interface SemanticTranscriptInspection {
  readonly stepCount: number
  readonly recentSteps: readonly string[]
  readonly repeatedErrors: readonly string[]
  readonly tokenTotal: number
}

export const WATCHDOG_DIAGNOSIS_DOC_KIND = 'watchdog_diagnosis'
export const DEFAULT_SOFT_NO_CHECKPOINT_MS = 8 * 60 * 1000
export const DEFAULT_SPIN_MIN_STEPS = 8
export const DEFAULT_SPIN_REPEATED_ERRORS = 3
export const DEFAULT_SPIN_TOKEN_THRESHOLD = 80_000
export const DEFAULT_SPIN_IDLE_MS = 5 * 60 * 1000
export const DEFAULT_SEMANTIC_TIMEOUT_MS = 40_000

const MAX_INSTRUCTIONS_CHARS = 600
const MAX_DIFF_STAT_CHARS = 600
const MAX_PROGRESS_ITEMS = 5
const MAX_RECENT_STEPS = 8
const MAX_STEP_CHARS = 180
const MAX_PROMPT_BYTES = 3_600
const VALID_VERDICTS = new Set<SemanticVerdict>(['on_track', 'looping', 'drifting', 'stalled'])
const VALID_CONFIDENCES = new Set<SemanticConfidence>(['low', 'medium', 'high'])
const VALID_ACTIONS = new Set<SemanticSuggestedAction>(['none', 'follow_up', 'pause', 'cancel'])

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

function truncate(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`
}

function isSafeSessionId(sessionId: string): boolean {
  const trimmed = sessionId.trim()
  if (!trimmed) return false
  return !trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('\0') && !trimmed.includes('..')
}

function normalizeErrorSignature(raw: string): string {
  return raw
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\b\d+(?:\.\d+)?(ms|s|m|h|k|tokens?|tok|%)?\b/gi, (_m, unit?: string) => (unit ? `<n>${unit}` : '<n>'))
    .replace(/\/[^\s"')]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
}

function parseTimestampMs(raw?: string | null): number | null {
  if (!raw) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function lastActivityMs(
  row: TicketIndexRow,
  handle: WorkerHandleRow | undefined,
  transcriptMtimeMs?: number | null,
): number | null {
  const candidates = [
    parseTimestampMs(row.checkpointAt),
    parseTimestampMs(handle?.startedAt ?? null),
    parseTimestampMs(row.updatedAt),
    typeof transcriptMtimeMs === 'number' && Number.isFinite(transcriptMtimeMs) ? transcriptMtimeMs : null,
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

function readRecentProgressReports(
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

function resolveTranscriptPathForHandle(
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
      : [
          join(paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain'),
          join(homedir(), '.gemini', 'antigravity-cli', 'brain'),
          join(homedir(), '.gemini', 'antigravity', 'brain'),
        ]
    for (const dir of candidates) {
      const candidate = join(dir, handle.hostSessionId, '.system_generated', 'logs', 'transcript.jsonl')
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

function extractStepSummaryAndError(row: Record<string, unknown>): {
  readonly isStep: boolean
  readonly summary: string | null
  readonly errorText: string | null
  readonly tokens: number
} {
  const rowType = typeof row.type === 'string' ? row.type : ''
  const upperType = rowType.toUpperCase()
  const rawInput = typeof row.input_tokens === 'number' && Number.isFinite(row.input_tokens) ? Math.max(0, row.input_tokens) : 0
  const cached = typeof row.cache_read_tokens === 'number' && Number.isFinite(row.cache_read_tokens) ? Math.max(0, row.cache_read_tokens) : 0
  const output = typeof row.output_tokens === 'number' && Number.isFinite(row.output_tokens) ? Math.max(0, row.output_tokens) : 0
  const agyTokens = rawInput + cached + output

  if (upperType === 'PLANNER_RESPONSE') {
    const toolName = typeof row.tool_name === 'string' ? row.tool_name : ''
    const content = typeof row.content === 'string' ? row.content : ''
    const label = toolName ? `planner:${toolName}` : `planner:${truncate(content || 'step', 100)}`
    return { isStep: true, summary: truncate(label, MAX_STEP_CHARS), errorText: null, tokens: agyTokens }
  }

  if (upperType === 'TOOL_RESULT' || upperType === 'ERROR_MESSAGE' || upperType === 'GENERIC') {
    const content = typeof row.content === 'string' ? row.content : ''
    const status = typeof row.status === 'string' ? row.status : ''
    const toolName = typeof row.tool_name === 'string' ? row.tool_name : (typeof row.name === 'string' ? row.name : rowType)
    const lowerTool = toolName.toLowerCase()
    const isReadBody = upperType === 'GENERIC' && status.toUpperCase() === 'DONE'
      || ((lowerTool === 'read_file' || lowerTool === 'view_file' || lowerTool === 'grep_search' || lowerTool === 'find_by_name') && status.toUpperCase() !== 'ERROR' && status.toUpperCase() !== 'FAILED')
    const isSearchNoMatch = (lowerTool.includes('rg') || lowerTool.includes('grep') || /(?:^|\s)(?:rg|grep)\b/.test(content))
      && /Command exited with code 1\b/i.test(content)
      && !/stderr|error:|ENOENT|EACCES/i.test(content)
    const isErr = upperType === 'ERROR_MESSAGE'
      || /error|failed|denied|rejected/i.test(status)
      || (!isReadBody && !isSearchNoMatch && /(?:^|\s)(?:Error:|ERR_|FAIL\b|ENOENT|EACCES|permission denied|rejected|Command exited with code [1-9])/i.test(content))
    const label = isErr ? `error:${toolName}:${truncate(content, 110)}` : `tool:${toolName}:${truncate(content, 80)}`
    return {
      isStep: false,
      summary: content || isErr ? truncate(label, MAX_STEP_CHARS) : null,
      errorText: isErr ? content : null,
      tokens: agyTokens,
    }
  }

  if (rowType === 'event_msg') {
    const payload = asRecord(row.payload)
    if (!payload) return { isStep: false, summary: null, errorText: null, tokens: 0 }
    if (payload.type === 'token_count') {
      const info = asRecord(payload.info)
      const total = asRecord(info?.total_token_usage)
      const totIn = typeof total?.input_tokens === 'number' && Number.isFinite(total.input_tokens) ? Math.max(0, total.input_tokens) : 0
      const totOut = typeof total?.output_tokens === 'number' && Number.isFinite(total.output_tokens) ? Math.max(0, total.output_tokens) : 0
      return { isStep: false, summary: null, errorText: null, tokens: totIn + totOut }
    }
    if (payload.type === 'agent_message') {
      const msg = typeof payload.message === 'string' ? payload.message : ''
      return { isStep: true, summary: truncate(`agent:${msg}`, MAX_STEP_CHARS), errorText: null, tokens: 0 }
    }
  }

  if (rowType === 'response_item') {
    const payload = asRecord(row.payload)
    if (!payload) return { isStep: false, summary: null, errorText: null, tokens: 0 }
    const pType = typeof payload.type === 'string' ? payload.type : ''
    if (pType === 'function_call') {
      const name = typeof payload.name === 'string' ? payload.name : 'tool'
      return { isStep: true, summary: truncate(`call:${name}`, MAX_STEP_CHARS), errorText: null, tokens: 0 }
    }
    if (pType === 'function_call_output') {
      const out = typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? '')
      const isErr = /(?:Error:|exit code [1-9]|failed|denied|rejected|FAIL\b)/i.test(out)
      return {
        isStep: false,
        summary: truncate(`${isErr ? 'error' : 'result'}:${out}`, MAX_STEP_CHARS),
        errorText: isErr ? out : null,
        tokens: 0,
      }
    }
  }

  return { isStep: false, summary: null, errorText: null, tokens: agyTokens }
}

export function inspectTranscriptForSpin(transcriptPath: string | null): SemanticTranscriptInspection {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { stepCount: 0, recentSteps: [], repeatedErrors: [], tokenTotal: 0 }
  }
  let raw = ''
  try {
    raw = readFileSync(transcriptPath, 'utf8')
  } catch {
    return { stepCount: 0, recentSteps: [], repeatedErrors: [], tokenTotal: 0 }
  }
  let stepCount = 0
  let tokenTotal = 0
  let maxCodexTotal = 0
  const recentSteps: string[] = []
  const errorCounts = new Map<string, number>()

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
    const item = extractStepSummaryAndError(row)
    if (item.isStep) stepCount += 1
    if (row.type === 'event_msg') {
      if (item.tokens > maxCodexTotal) maxCodexTotal = item.tokens
    } else {
      tokenTotal += item.tokens
    }
    if (item.summary) {
      recentSteps.push(item.summary)
      if (recentSteps.length > MAX_RECENT_STEPS) recentSteps.shift()
    }
    if (item.errorText) {
      const sig = normalizeErrorSignature(item.errorText)
      if (sig) errorCounts.set(sig, (errorCounts.get(sig) ?? 0) + 1)
    }
  }

  const repeatedErrors = [...errorCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([sig, count]) => `${count}x ${sig}`)

  return {
    stepCount,
    recentSteps,
    repeatedErrors,
    tokenTotal: Math.max(tokenTotal, maxCodexTotal),
  }
}

export function detectSemanticSuspect(
  options: SemanticProbeOptions,
  row: TicketIndexRow,
  handle: WorkerHandleRow,
  wallMs: number,
): SemanticSuspectDetection | null {
  if (row.status !== 'running' || row.role === 'watchdog') return null
  const recent = readRecentProgressReports(options.store, handle.assignmentId, handle.generation, row.requirementsVersion)
  if (recent.length >= 3) {
    const tail = recent.slice(-3)
    const first = tail[0]!
    if (tail.every(item => item.summary === first.summary && item.evidenceJson === first.evidenceJson)) {
      return {
        kind: 'semantic_repeated_progress',
        reason: `同一代次最近 3 份进展与证据完全相同（${truncate(first.summary || '空摘要', 60)}）`,
      }
    }
  }

  const transcriptPath = resolveTranscriptPathForHandle(options.paths, handle, options.brainDirs, options.codexHomeDir)
  const inspection = inspectTranscriptForSpin(transcriptPath)
  const spinMinSteps = options.spinMinSteps ?? DEFAULT_SPIN_MIN_STEPS
  const spinRepeatedErrors = options.spinRepeatedErrors ?? DEFAULT_SPIN_REPEATED_ERRORS
  const spinTokenThreshold = options.spinTokenThreshold ?? DEFAULT_SPIN_TOKEN_THRESHOLD
  const spinIdleMs = options.spinIdleMs ?? DEFAULT_SPIN_IDLE_MS
  const softNoCheckpointMs = Math.min(
    options.softNoCheckpointMs ?? DEFAULT_SOFT_NO_CHECKPOINT_MS,
    Math.max(1_000, options.hardTimeoutMs - 1_000),
  )

  const transcriptMtimeMs = getTranscriptMtimeMs(transcriptPath)
  const checkpointLastMs = lastActivityMs(row, handle)
  const checkpointAgeMs = checkpointLastMs !== null && checkpointLastMs <= wallMs ? wallMs - checkpointLastMs : 0
  const maxRepeatedError = inspection.repeatedErrors.reduce((max, line) => {
    const match = /^(\d+)x\s/.exec(line)
    const n = match?.[1] ? Number(match[1]) : 0
    return Math.max(max, n)
  }, 0)

  if (inspection.stepCount >= spinMinSteps && maxRepeatedError >= spinRepeatedErrors) {
    return {
      kind: 'semantic_transcript_spin',
      reason: `活跃推理已达 ${inspection.stepCount} 步且同类错误/拒绝重复 ${maxRepeatedError} 次`,
    }
  }

  const tokenObserved = Math.max(inspection.tokenTotal, handle.tokenUsage?.totalTokens ?? 0)
  if (inspection.stepCount >= 10 && tokenObserved >= spinTokenThreshold && checkpointAgeMs >= spinIdleMs) {
    return {
      kind: 'semantic_transcript_spin',
      reason: `推理 ${inspection.stepCount} 步、消耗 ${tokenObserved} Token 且超过 ${Math.round(checkpointAgeMs / 1000)}s 无新进展`,
    }
  }

  if (inspection.stepCount < 3 && transcriptMtimeMs !== null && transcriptMtimeMs <= wallMs && (wallMs - transcriptMtimeMs) >= 180_000 && checkpointAgeMs < options.hardTimeoutMs) {
    return {
      kind: 'semantic_long_no_checkpoint',
      reason: `启动后超过 ${Math.round((wallMs - transcriptMtimeMs) / 1000)}s 仍停留在早期静默状态（仅 ${inspection.stepCount} 步推理）`,
    }
  }

  if (inspection.stepCount >= 3 && checkpointAgeMs >= softNoCheckpointMs && checkpointAgeMs < options.hardTimeoutMs) {
    return {
      kind: 'semantic_long_no_checkpoint',
      reason: `已连续活跃 ${Math.round(checkpointAgeMs / 1000)}s（${inspection.stepCount} 步推理）未记录阶段检查点`,
    }
  }

  return null
}

function readGitDiffStatSafe(workspaceDir: string): string {
  if (!workspaceDir || workspaceDir === 'sa:no-workspace' || !existsSync(workspaceDir)) return ''
  try {
    const out = execFileSync('git', ['diff', '--stat'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return truncate(out, MAX_DIFF_STAT_CHARS)
  } catch {
    return ''
  }
}

export function buildSemanticEvidencePack(options: {
  readonly domain: Domain
  readonly paths: SuperAgentPaths
  readonly ctx: WatchdogDiagnosisContext
  readonly brainDirs?: readonly string[]
  readonly codexHomeDir?: string
  readonly clockMs?: () => number
}): SemanticEvidencePack {
  const row = options.domain.store.getTicketIndex(options.ctx.ticketId)
  const handle = options.domain.store.getWorkerHandle(options.ctx.assignmentId)
  const nowMs = options.clockMs ? options.clockMs() : Date.now()
  const transcriptPath = handle
    ? resolveTranscriptPathForHandle(options.paths, handle, options.brainDirs, options.codexHomeDir)
    : null
  const lastMs = row ? lastActivityMs(row, handle) : null
  const ageMs = lastMs !== null && lastMs <= nowMs ? nowMs - lastMs : null
  const recentProgress = row
    ? readRecentProgressReports(options.domain.store, options.ctx.assignmentId, options.ctx.generation, row.requirementsVersion)
        .map(item => truncate(item.summary, 140))
        .filter(Boolean)
    : []
  const inspection = inspectTranscriptForSpin(transcriptPath)
  const ticketSummary = options.domain.get(options.ctx.ticketId)
  const rawInstructions = ticketSummary?.instructions ?? ticketSummary?.summary ?? ''
  const tokenTotal = Math.max(inspection.tokenTotal, handle?.tokenUsage?.totalTokens ?? 0)
  const suspectKind = options.ctx.reason.includes('重复')
    ? 'repeated_progress'
    : options.ctx.reason.includes('错误') || options.ctx.reason.includes('Token')
      ? 'transcript_spin'
      : 'long_no_checkpoint'

  return {
    ticketId: options.ctx.ticketId,
    title: truncate(row?.title ?? ticketSummary?.title ?? options.ctx.ticketId, 120),
    instructions: truncate(rawInstructions, MAX_INSTRUCTIONS_CHARS),
    requirementsVersion: row?.requirementsVersion ?? 1,
    status: row?.status ?? 'running',
    ageMs,
    suspectKind,
    suspectReason: truncate(options.ctx.reason, 220),
    recentProgress,
    recentTranscriptSteps: inspection.recentSteps,
    repeatedToolErrors: inspection.repeatedErrors,
    gitDiffStat: readGitDiffStatSafe(options.ctx.workspaceDir),
    tokenTotal,
  }
}

export function buildSemanticDiagnosisPrompt(pack: SemanticEvidencePack): string {
  const payload = JSON.stringify(pack)
  const boundedPayload = payload.length > MAX_PROMPT_BYTES - 700
    ? payload.slice(0, MAX_PROMPT_BYTES - 700)
    : payload
  return [
    '你是 Super Agent 独立只读 Watchdog 语义诊断器。',
    '不要调用任何工具，不要修改任何文件。',
    '请仅基于以下证据包判断工单是否在正常推进、原地打转、偏离目标或已停滞，并只输出一个合法 JSON 对象（不要输出多余解释）：',
    '{"verdict":"on_track|looping|drifting|stalled","confidence":"low|medium|high","evidence":"简洁中文依据","suggestedAction":"none|follow_up|pause|cancel","userMessage":"给用户的一句话中文建议"}',
    'userMessage 必须直接用任务概括指代，禁止输出内部工单编号（如 T-37）。',
    '证据包：',
    boundedPayload,
  ].join('\n')
}

function unwrapCandidateTexts(rawText: string): string[] {
  const trimmed = rawText.trim()
  if (!trimmed) return []
  const candidates: string[] = [trimmed]
  const fenced = /```(?:json)?\s*([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  while ((match = fenced.exec(trimmed)) !== null) {
    if (match[1]?.trim()) candidates.push(match[1].trim())
  }
  try {
    const outer = asRecord(JSON.parse(trimmed))
    if (outer) {
      for (const field of ['result', 'response', 'text', 'content', 'message', 'output']) {
        const val = outer[field]
        if (typeof val === 'string' && val.trim()) {
          candidates.push(val.trim())
        }
      }
    }
  } catch {}
  const lines = trimmed.split(/\r?\n/).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line.startsWith('{')) continue
    try {
      const obj = asRecord(JSON.parse(line))
      if (!obj) continue
      const item = asRecord(obj.item)
      if (item && typeof item.text === 'string' && item.text.trim()) {
        candidates.push(item.text.trim())
      }
      const payload = asRecord(obj.payload)
      if (payload && typeof payload.message === 'string' && payload.message.trim()) {
        candidates.push(payload.message.trim())
      }
    } catch {}
  }
  return candidates
}

function tryExtractVerdictObject(candidate: string): SemanticDiagnosisVerdict | null {
  const attempt = (snippet: string): SemanticDiagnosisVerdict | null => {
    let parsed: unknown
    try {
      parsed = JSON.parse(snippet)
    } catch {
      return null
    }
    const obj = asRecord(parsed)
    if (!obj) return null
    const verdict = typeof obj.verdict === 'string' ? obj.verdict.trim() : ''
    const confidence = typeof obj.confidence === 'string' ? obj.confidence.trim() : ''
    const suggestedAction = typeof obj.suggestedAction === 'string' ? obj.suggestedAction.trim() : ''
    const evidence = typeof obj.evidence === 'string' ? obj.evidence.trim() : ''
    const userMessage = typeof obj.userMessage === 'string' ? obj.userMessage.trim() : ''
    if (!VALID_VERDICTS.has(verdict as SemanticVerdict)) return null
    if (!VALID_CONFIDENCES.has(confidence as SemanticConfidence)) return null
    if (!VALID_ACTIONS.has(suggestedAction as SemanticSuggestedAction)) return null
    if (!evidence || !userMessage) return null
    return {
      verdict: verdict as SemanticVerdict,
      confidence: confidence as SemanticConfidence,
      evidence: truncate(evidence, 240),
      suggestedAction: suggestedAction as SemanticSuggestedAction,
      userMessage: truncate(userMessage, 240),
    }
  }

  const direct = attempt(candidate)
  if (direct) return direct
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(candidate)
  if (fenced?.[1]) {
    const inner = attempt(fenced[1].trim())
    if (inner) return inner
  }
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start >= 0 && end > start) {
    return attempt(candidate.slice(start, end + 1))
  }
  return null
}

export function parseSemanticVerdict(rawText: string, modelUsed?: string | null): SemanticDiagnosisVerdict {
  for (const candidate of unwrapCandidateTexts(rawText)) {
    const parsed = tryExtractVerdictObject(candidate)
    if (parsed) {
      return { ...parsed, ...(modelUsed !== undefined ? { modelUsed } : {}) }
    }
  }
  throw new Error(`Watchdog 语义诊断返回非法的 JSON 裁决: ${truncate(rawText, 180)}`)
}

function ensureReadOnlyEmptyCwd(homeDir: string): string {
  const dir = join(homeDir, 'router-empty-cwd')
  mkdirSync(dir, { recursive: true, mode: 0o555 })
  try { chmodSync(dir, 0o555) } catch {}
  return dir
}

function buildIsolatedDiagnosticEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const k of Object.keys(env)) {
    if (k.startsWith('ANTIGRAVITY_') || k.startsWith('SUPER_AGENT_') || k === 'SA_ASSIGNMENT_ID' || k === 'SA_TICKET_ID') {
      delete env[k]
    }
  }
  env.SA_RESIDENT_ROUTER_SELF = '1'
  return env
}

function verdictLabel(verdict: SemanticVerdict): string {
  if (verdict === 'looping') return '疑似打转'
  if (verdict === 'drifting') return '疑似偏离目标'
  if (verdict === 'stalled') return '疑似停滞'
  return '正常推进'
}

function runCommandAsync(
  bin: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = truncate(stderr || error.message || String(error), 220)
          reject(new Error(`Watchdog 诊断命令失败 (${bin}): ${detail}`))
          return
        }
        resolve(stdout)
      },
    )
    child.stdin?.end()
  })
}

function resolveAgyBrainCandidates(homeDir?: string, brainDirs?: readonly string[]): string[] {
  if (brainDirs && brainDirs.length > 0) return [...brainDirs]
  const list: string[] = []
  if (homeDir) list.push(join(homeDir, 'agy-gemini', 'antigravity-cli', 'brain'))
  list.push(join(homedir(), '.gemini', 'antigravity-cli', 'brain'))
  list.push(join(homedir(), '.gemini', 'antigravity', 'brain'))
  return [...new Set(list)]
}

function collectAgyInvokeProof(
  stdout: string,
  requestedModel: string | null,
  brainCandidates: readonly string[],
): Omit<SemanticModelInvokeOutput, 'text'> {
  let hostSessionId: string | null = null
  let usageFromOuter: TokenUsageSummary | null = null
  try {
    const outer = asRecord(JSON.parse(stdout.trim()))
    if (outer) {
      const cid = typeof outer.conversation_id === 'string' && outer.conversation_id.trim()
        ? outer.conversation_id.trim()
        : null
      if (cid && isSafeSessionId(cid)) hostSessionId = cid
      if (outer.usage) usageFromOuter = parseTokenUsage(outer.usage, 'agy-cli')
    }
  } catch {}

  let confirmedModel: string | null = null
  let runtimeModelConfirmed = false
  let modelMismatch = false
  let modelEvidenceSource: SemanticModelEvidenceSource | null = null
  let usageFromTranscript: TokenUsageSummary | null = null

  if (hostSessionId) {
    for (const brainDir of brainCandidates) {
      const ev = readAgyTranscriptModelEvidence({ brainDir, conversationId: hostSessionId })
      if (ev && ev.plannerStepCount > 0 && ev.latestModel) {
        confirmedModel = ev.latestModel
        modelEvidenceSource = 'agy_transcript'
        if (requestedModel) {
          const matched = agyModelsMatch(requestedModel, ev.latestModel)
          runtimeModelConfirmed = matched
          modelMismatch = !matched
        } else {
          runtimeModelConfirmed = true
        }
      }
      const trUsage = readAgyTranscriptUsage({ brainDir, conversationId: hostSessionId, source: 'agy-cli' })
      if (trUsage && trUsage.totalTokens > 0) {
        usageFromTranscript = trUsage
      }
      if (confirmedModel || usageFromTranscript) break
    }
  }

  return {
    requestedModel,
    confirmedModel,
    modelUsed: confirmedModel,
    runtimeModelConfirmed,
    modelMismatch,
    modelEvidenceSource,
    hostSessionId,
    tokenUsage: usageFromTranscript ?? usageFromOuter,
  }
}

function collectCodexInvokeProof(
  stdout: string,
  requestedModel: string | null,
  codexHomeDir?: string,
): Omit<SemanticModelInvokeOutput, 'text'> {
  let hostSessionId: string | null = null
  let eventModel: string | null = null
  let usageFromEvent: TokenUsageSummary | null = null
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const obj = asRecord(JSON.parse(trimmed))
      if (!obj) continue
      if (obj.type === 'thread.started' && typeof obj.thread_id === 'string' && isSafeSessionId(obj.thread_id)) {
        hostSessionId = obj.thread_id.trim()
      }
      if (typeof obj.model === 'string' && obj.model.trim()) {
        eventModel = obj.model.trim()
      }
      if (obj.type === 'turn.completed' && obj.usage) {
        const parsed = parseTokenUsage(obj.usage, 'codex-app-server')
        if (parsed && parsed.totalTokens > 0) usageFromEvent = parsed
      }
    } catch {}
  }

  let confirmedModel: string | null = eventModel
  let modelEvidenceSource: SemanticModelEvidenceSource | null = eventModel ? 'codex_event' : null
  let usageFromRollout: TokenUsageSummary | null = null
  if (hostSessionId) {
    const rolloutPath = resolveCodexRolloutPath({
      threadId: hostSessionId,
      codexHomeDir,
      skipNegativeCache: true,
    })
    if (rolloutPath) {
      const rolloutEv = readCodexRolloutModelEvidence({
        transcriptPath: rolloutPath,
        threadId: hostSessionId,
        codexHomeDir,
      })
      if (rolloutEv && rolloutEv.latestModel) {
        confirmedModel = rolloutEv.latestModel
        modelEvidenceSource = 'codex_rollout'
      }
      const rUsage = readCodexRolloutUsage({
        transcriptPath: rolloutPath,
        threadId: hostSessionId,
        codexHomeDir,
      })
      if (rUsage && rUsage.totalTokens > 0) usageFromRollout = rUsage
    }
  }

  const runtimeModelConfirmed = Boolean(confirmedModel && (!requestedModel || confirmedModel === requestedModel))
  const modelMismatch = Boolean(confirmedModel && requestedModel && confirmedModel !== requestedModel)
  return {
    requestedModel,
    confirmedModel,
    modelUsed: confirmedModel,
    runtimeModelConfirmed,
    modelMismatch,
    modelEvidenceSource,
    hostSessionId,
    tokenUsage: usageFromRollout ?? usageFromEvent,
  }
}

export function createDefaultSemanticModelInvoker(options?: {
  readonly agyBin?: string
  readonly codexBin?: string
  readonly homeDir?: string
  readonly brainDirs?: readonly string[]
  readonly codexHomeDir?: string
}): SemanticModelInvoker {
  const agyBin = options?.agyBin?.trim() || 'agy'
  const codexBin = options?.codexBin?.trim() || 'codex'
  const isolatedWatchdog = options?.homeDir ? ensureIsolatedAgyWatchdogHome(options.homeDir) : null
  const baseBrainCandidates = resolveAgyBrainCandidates(options?.homeDir, options?.brainDirs)
  const brainCandidates = isolatedWatchdog
    ? [...new Set([isolatedWatchdog.brainDir, ...baseBrainCandidates])]
    : baseBrainCandidates
  return async input => {
    const env = buildIsolatedDiagnosticEnv()
    const timeoutSec = Math.max(10, Math.min(35, Math.floor(input.timeoutMs / 1000)))
    const model = input.roleModel.model?.trim() || ''
    const requestedModel = model || null
    const explicitEffort = input.roleModel.reasoningEffort
    const embeddedEffort = extractEffortFromModelName(model)

    if (input.poolKey === 'codex-cli') {
      const args = [
        'exec',
        '--sandbox', 'read-only',
        '--ephemeral',
        '--skip-git-repo-check',
        '--json',
        '-c', 'project_doc_max_bytes=0',
        '-C', input.emptyCwd,
      ]
      if (model) args.push('-m', model)
      if (explicitEffort && !embeddedEffort) {
        args.push('-c', `model_reasoning_effort=${explicitEffort}`)
      }
      args.push(input.prompt)
      const stdout = await runCommandAsync(codexBin, args, {
        cwd: input.emptyCwd,
        env,
        timeoutMs: input.timeoutMs,
      })
      return {
        text: stdout,
        ...collectCodexInvokeProof(stdout, requestedModel, options?.codexHomeDir),
      }
    }

    if (isolatedWatchdog) {
      env.HOME = isolatedWatchdog.isolatedHome
    }
    const args = [
      '--no-server',
      '--output-format', 'json',
      '--disable-slash-commands',
      '--mode', 'plan',
      '--print-timeout', `${timeoutSec}s`,
    ]
    if (model) args.push('--model', model)
    if (explicitEffort && !embeddedEffort) {
      args.push('--effort', explicitEffort)
    }
    args.push('-p', input.prompt)
    const stdout = await runCommandAsync(agyBin, args, {
      cwd: input.emptyCwd,
      env,
      timeoutMs: input.timeoutMs,
    })
    return {
      text: stdout,
      ...collectAgyInvokeProof(stdout, requestedModel, brainCandidates),
    }
  }
}

export function aggregateWatchdogTokenUsage(store: Domain['store']): TokenUsageSummary | null {
  const seen = new Set<string>()
  const items: TokenUsageSummary[] = []
  for (const entry of store.listDocs<SemanticDiagnosisRecord>(WATCHDOG_DIAGNOSIS_DOC_KIND)) {
    const rec = entry.value
    if (!rec || seen.has(rec.id)) continue
    seen.add(rec.id)
    if (rec.tokenUsage && rec.tokenUsage.totalTokens > 0) {
      items.push(rec.tokenUsage)
    }
  }
  return aggregateTokenUsage(items)
}

export function listRecentWatchdogDiagnoses(
  store: Domain['store'],
  limit = 10,
): SemanticDiagnosisRecord[] {
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)))
  return store.listDocs<SemanticDiagnosisRecord>(WATCHDOG_DIAGNOSIS_DOC_KIND)
    .map(entry => entry.value)
    .filter(item => Boolean(item && typeof item.diagnosedAt === 'string'))
    .sort((a, b) => b.diagnosedAt.localeCompare(a.diagnosedAt))
    .slice(0, safeLimit)
}

export function createWatchdogSemanticDiagnoseHook(options: {
  readonly domain: Domain
  readonly paths: SuperAgentPaths
  readonly invoker?: SemanticModelInvoker
  readonly timeoutMs?: number
  readonly clock?: () => string
  readonly clockMs?: () => number
  readonly brainDirs?: readonly string[]
  readonly codexHomeDir?: string
}): WatchdogDiagnoseHook {
  const invoker = options.invoker ?? createDefaultSemanticModelInvoker({
    homeDir: options.paths.homeDir,
    brainDirs: options.brainDirs,
    codexHomeDir: options.codexHomeDir,
  })
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEMANTIC_TIMEOUT_MS
  const nowIso = options.clock ?? (() => new Date().toISOString())

  return async (ctx: WatchdogDiagnosisContext): Promise<WatchdogDiagnosisResult> => {
    const row = options.domain.store.getTicketIndex(ctx.ticketId)
    if (!row || row.role === 'watchdog') {
      return { summary: '诊断目标不存在或本身为诊断工单，跳过语义诊断' }
    }
    if (row.status === 'waiting' || options.domain.isRateLimited(row)) {
      return { summary: '工单处于等待人工或限流退避状态，跳过语义诊断' }
    }
    const pack = buildSemanticEvidencePack({
      domain: options.domain,
      paths: options.paths,
      ctx,
      brainDirs: options.brainDirs,
      codexHomeDir: options.codexHomeDir,
      clockMs: options.clockMs,
    })
    const prompt = buildSemanticDiagnosisPrompt(pack)
    const emptyCwd = ensureReadOnlyEmptyCwd(options.paths.homeDir)
    const raw = await invoker({
      poolKey: resolveEffectiveExecutionPool(ctx.poolKey),
      roleModel: ctx.roleModel,
      prompt,
      emptyCwd,
      timeoutMs,
    })
    const requestedModel = raw.requestedModel ?? ctx.roleModel.model ?? null
    const confirmedModel = raw.confirmedModel ?? raw.modelUsed ?? null
    const verdict = parseSemanticVerdict(raw.text, confirmedModel)
    const shouldNotify = verdict.verdict !== 'on_track' && verdict.confidence !== 'low'
    const diagnosedAt = nowIso()
    const advisoryId = key('watchdog-semantic', ctx.ticketId, ctx.assignmentId, String(ctx.generation), ctx.fingerprint)
    const invocationToken = raw.hostSessionId?.trim() || randomUUID()
    const recordId = key(
      'watchdog-semantic-run',
      ctx.ticketId,
      ctx.assignmentId,
      String(ctx.generation),
      ctx.fingerprint,
      diagnosedAt,
      invocationToken,
    )
    const record: SemanticDiagnosisRecord = {
      id: recordId,
      ticketId: ctx.ticketId,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
      fingerprint: ctx.fingerprint,
      suspectReason: ctx.reason,
      verdict: verdict.verdict,
      confidence: verdict.confidence,
      evidence: verdict.evidence,
      suggestedAction: verdict.suggestedAction,
      userMessage: verdict.userMessage,
      modelUsed: confirmedModel,
      requestedModel,
      confirmedModel,
      runtimeModelConfirmed: raw.runtimeModelConfirmed === true,
      modelMismatch: raw.modelMismatch === true,
      modelEvidenceSource: raw.modelEvidenceSource ?? null,
      hostSessionId: raw.hostSessionId ?? null,
      tokenUsage: raw.tokenUsage ?? null,
      diagnosedAt,
      advisorySent: shouldNotify,
    }
    options.domain.store.saveDoc(WATCHDOG_DIAGNOSIS_DOC_KIND, recordId, record)
    if (shouldNotify) {
      const taskLabel = row.title ? `「${row.title}」` : ctx.ticketId
      const actionHint = verdict.suggestedAction === 'cancel'
        ? '取消该任务'
        : verdict.suggestedAction === 'follow_up'
          ? '补充要求'
          : '暂停该任务'
      options.domain.store.enqueueOutbox({
        id: advisoryId,
        channel: {
          source: `local:${row.surface}`,
          thread: row.clientSessionId,
          address: {
            surface: row.surface,
            clientSessionId: row.clientSessionId,
            workspace: row.workspaceDir,
          },
        },
        kind: 'notice',
        ticketId: ctx.ticketId,
        text: `[Watchdog 偏离提醒] ${taskLabel}（${verdictLabel(verdict.verdict)}）：${verdict.userMessage.replace(/[。；;\s]+$/u, '')}。如需介入可直接回复「${actionHint}」（仅建议，未修改代码或自动停止）。`,
      }, true)
    }
    return {
      summary: `${verdictLabel(verdict.verdict)}（置信度=${verdict.confidence}）：${verdict.evidence}`,
      recommendation: verdict.userMessage,
      evidence: [{ verdict: verdict.verdict, confidence: verdict.confidence, suggestedAction: verdict.suggestedAction, advisorySent: shouldNotify }],
    }
  }
}
