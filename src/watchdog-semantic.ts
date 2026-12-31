import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { key } from '../vendor/deepseek/core/index.ts'
import { resolveAgyBrainDirCandidates } from './adapters/agy-result.ts'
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
import { extractEffortFromModelName } from './model-evidence.ts'
import { evaluateAgyRuntimeEvidence, evaluateCodexRuntimeEvidence } from './model-proof.ts'
import { ensureIsolatedAgyWatchdogHome } from './adapters/agy-host.ts'; import type { SuperAgentPaths } from './paths.ts'
import type { TicketIndexRow, WorkerHandleRow } from './store.ts'
import {
  detectWatchdogAnomaly,
  inspectTranscriptForAnomalies,
  isSafeSessionId,
  readRecentProgressReports,
  resolveTranscriptPathForHandle,
} from './watchdog-anomaly.ts'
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
  readonly kind: SemanticAnomalyKind | 'fatal_env_error' | 'read_loop_spin'
  readonly reason: string
  readonly autoStop?: boolean
  readonly evidence?: readonly string[]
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
  readonly hasDiagnoseHook?: boolean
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
const MAX_PROMPT_BYTES = 3_600
const VALID_VERDICTS = new Set<SemanticVerdict>(['on_track', 'looping', 'drifting', 'stalled'])
const VALID_CONFIDENCES = new Set<SemanticConfidence>(['low', 'medium', 'high'])
const VALID_ACTIONS = new Set<SemanticSuggestedAction>(['none', 'follow_up', 'pause', 'cancel'])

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

function parseTimestampMs(raw?: string | null): number | null {
  if (!raw) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function lastActivityMs(row: TicketIndexRow, handle: WorkerHandleRow | undefined): number | null {
  const candidates = [
    parseTimestampMs(row.checkpointAt),
    parseTimestampMs(handle?.startedAt ?? null),
  ].filter((value): value is number => value !== null)
  return candidates.length > 0 ? Math.max(...candidates) : null
}

export function inspectTranscriptForSpin(transcriptPath: string | null): SemanticTranscriptInspection {
  const res = inspectTranscriptForAnomalies(transcriptPath)
  return {
    stepCount: res.stepCount,
    recentSteps: res.recentSteps,
    repeatedErrors: res.repeatedErrors,
    tokenTotal: res.tokenTotal,
  }
}

export function detectSemanticSuspect(
  options: SemanticProbeOptions,
  row: TicketIndexRow,
  handle: WorkerHandleRow,
  wallMs: number,
): SemanticSuspectDetection | null {
  const suspect = detectWatchdogAnomaly(options, row, handle, wallMs)
  if (!suspect) return null
  return {
    kind: suspect.kind as SemanticSuspectDetection['kind'],
    reason: suspect.reason,
    autoStop: suspect.autoStop,
    ...(suspect.evidence ? { evidence: suspect.evidence } : {}),
  }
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
    '多文件仓库排查或审计阶段在 0 报错且持续阅读不同文件时属于正常推进（on_track），仅当存在重复错误、重复读取同一范围或长时间无新工具动作时才判 looping/stalled。',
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
  return resolveAgyBrainDirCandidates({ homeDir, includeUserDefaults: true })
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
      if (ev && ev.plannerStepCount > 0) {
        const verdict = evaluateAgyRuntimeEvidence({
          transcript: ev,
          requestedModel,
          requireRuntimeEffortProof: false,
        })
        confirmedModel = verdict.confirmedModel
        modelEvidenceSource = verdict.evidenceSource === 'agy_transcript' ? 'agy_transcript' : null
        runtimeModelConfirmed = requestedModel ? verdict.runtimeVerified : Boolean(ev.latestModel)
        modelMismatch = verdict.mismatch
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
  let runtimeModelConfirmed = false
  let modelMismatch = Boolean(eventModel && requestedModel && eventModel !== requestedModel)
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
      if (rolloutEv && rolloutEv.turnContextCount > 0) {
        const verdict = evaluateCodexRuntimeEvidence({
          rollout: rolloutEv,
          requestedModel,
          requestedReasoningEffort: null,
          turnModel: eventModel,
        })
        confirmedModel = verdict.confirmedModel
        modelEvidenceSource = verdict.evidenceSource === 'codex_rollout' ? 'codex_rollout' : modelEvidenceSource
        runtimeModelConfirmed = requestedModel ? verdict.runtimeVerified : Boolean(rolloutEv.latestModel)
        modelMismatch = verdict.mismatch
      }
      const rUsage = readCodexRolloutUsage({
        transcriptPath: rolloutPath,
        threadId: hostSessionId,
        codexHomeDir,
      })
      if (rUsage && rUsage.totalTokens > 0) usageFromRollout = rUsage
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
    const modelMismatch = raw.modelMismatch === true
    const shouldNotify = !modelMismatch && verdict.verdict !== 'on_track' && verdict.confidence !== 'low'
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
    const autoStopRecommended = !modelMismatch
      && verdict.confidence === 'high'
      && (verdict.verdict === 'looping' || verdict.verdict === 'stalled')
      && (verdict.suggestedAction === 'pause' || verdict.suggestedAction === 'cancel')
    if (shouldNotify && !autoStopRecommended) {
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
      evidence: [{ verdict: verdict.verdict, confidence: verdict.confidence, suggestedAction: verdict.suggestedAction, advisorySent: shouldNotify, autoStopRecommended }],
      ...(autoStopRecommended ? { autoStopRecommended: true } : {}),
    }
  }
}
