/** @author Pjh */
import type { ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import {
  isNoWorkspace,
  type AccessMode,
  type AttentionKind,
  type LaunchContext,
  type ModelEvidenceSource,
  type ResolvedOrchestratorSnapshot,
  type TokenUsageSummary,
  type WorkerAsyncEvent,
} from '../contracts.ts'
import type { AgyObservedModelConfig } from '../model-evidence.ts'
import type { SuperAgentPaths } from '../paths.ts'
import type { SeatbeltProfile } from './seatbelt.ts'

export const DEFAULT_AGY_CLI_ARGS = [
  'acp',
  '--stdio',
  '--dangerously-skip-permissions',
  '--gemini-dir',
  '.gemini',
  '--app-data-dir',
  'antigravity-cli',
] as const

export interface AgyCliAsyncError {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly isRateLimit429: boolean
  readonly message: string
  readonly kind?: WorkerAsyncEvent['kind']
}

export interface AgyCliAttentionBridgeRequest {
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
  readonly kind: AttentionKind
  readonly prompt: string
  readonly options?: readonly string[]
}

export interface AgyCliAttentionBridgeDecision {
  readonly allow: boolean
  readonly reply?: string
}

export type AgyCliAttentionBridge = (
  request: AgyCliAttentionBridgeRequest,
) => Promise<AgyCliAttentionBridgeDecision>

export interface AgyCliAdapterOptions {
  readonly paths: SuperAgentPaths
  readonly agyBin?: string
  readonly baseArgs?: readonly string[]
  readonly homeEnvDir?: string
  readonly transcriptBrainDir?: string
  readonly handshakeTimeoutMs?: number
  readonly cancelGraceMs?: number
  readonly stopGraceMs?: number
  readonly idleKeepAliveMs?: number
  readonly attentionBridge?: AgyCliAttentionBridge
  readonly onTokenUsage?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  readonly onAsyncError?: (info: AgyCliAsyncError) => void
  readonly onAsyncEvent?: (event: WorkerAsyncEvent) => void
  readonly useSeatbelt?: boolean
  readonly seatbeltFeatureEnabled?: boolean
  /** session/prompt 未设超时时使用。0 表示不限时。 */
  readonly promptTimeoutMs?: number
}

export interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer?: ReturnType<typeof setTimeout>
}

export interface ManagedAgyCliSession {
  readonly child: ChildProcess
  readonly pgid: number | null
  readonly ctx: LaunchContext
  sessionId: string
  turnSeq: number
  promptInFlight: boolean
  steerCancelRequested: boolean
  exited: boolean
  readonly exitPromise: Promise<void>
  readonly pendingRequests: Map<number, PendingRpc>
  nextRpcId: number
  stderrTail: string
  chunkTail: string
  protocolUsageReported: boolean
  quotaWarning: string | null
  quotaReported: boolean
  requestedModel: string | null
  resolvedModelId: string | null
  confirmedModel: string | null
  hostModelName: string | null
  modelApplied: boolean
  modelConfirmed: boolean
  modelMismatch: boolean
  modelUnconfirmed: boolean
  modelEvidenceSource: ModelEvidenceSource | null
  modelEvidenceAt: string | null
  acpVersion: string | null
  modelEvidenceLogPath: string | null
  isolatedGeminiDir: string | null
  seatbeltProfile: SeatbeltProfile | null
  orchestratorConfig: ResolvedOrchestratorSnapshot | null
  observedModelConfig: AgyObservedModelConfig | null
  archivedTurnUsage: TokenUsageSummary | null
  activeTurnUsage: TokenUsageSummary | null
  reasoningApplied: boolean
  expectedModelName: string | null
  modelsObj: Record<string, unknown>
  lastStopReason: string | null
  lastExitCode: number | null
  lastSignal: NodeJS.Signals | null
  lastPermissionDenial: string | null
  consecutivePermissionDenials: number
  recoveryNudgesUsed: number
  closingIntentionally: boolean
  idleTimer?: ReturnType<typeof setTimeout>
}

export const AGY_QUOTA_WARNING_PATTERN = /(?:⚠\s*.*(?:quota reached|rate[- ]?limit|resource_exhausted|too many requests|429)|(?:individual|third-party)\s+quota\s+reached\.)/i

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function isColdBootModelCatalogError(msg: string): boolean {
  return /(?:Unknown model ID|plan model not specified|model catalog unavailable|loadCodeAssist|failed to get model config)/i.test(msg)
}

export function stripInheritedHostEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIGRAVITY_')) {
      delete env[key]
    } else if (key.startsWith('CODEX_') && key !== 'CODEX_HOME' && key !== 'CODEX_API_KEY') {
      delete env[key]
    }
  }
  delete env.SA_WRAPPER_CLIENT_SESSION_ID
  delete env.SA_SURFACE
}

export function isRateLimitSignal(code: unknown, message: string): boolean {
  if (code === 429) return true
  const upper = message.toUpperCase()
  return upper.includes('429') || upper.includes('RATE_LIMIT') || upper.includes('RESOURCE_EXHAUSTED')
}

export function withStatus429(message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number }
  err.status = 429
  return err
}

export function validateRelativeDirFlags(args: readonly string[]): void {
  const flags = ['--gemini-dir', '--app-data-dir']
  for (let i = 0; i < args.length; i++) {
    const current = args[i]!
    for (const flag of flags) {
      let value: string | undefined
      if (current === flag) {
        value = args[i + 1]
      } else if (current.startsWith(`${flag}=`)) {
        value = current.slice(flag.length + 1)
      }
      if (value !== undefined) {
        const trimmed = value.trim()
        if (!trimmed || isAbsolute(trimmed) || trimmed.startsWith('~')) {
          throw new Error(`agy acp 参数 ${flag} 必须为非绝对相对目录名: ${value}`)
        }
      }
    }
  }
}

const UNSAFE_SESSION_ID_PATTERN = /[\s"'`$&|;<>\\\u0000-\u001f\u007f]/

export function buildAgyCliResumeCommand(hostSessionId: string): string {
  if (typeof hostSessionId !== 'string' || !hostSessionId || UNSAFE_SESSION_ID_PATTERN.test(hostSessionId)) {
    throw new Error('无效的 hostSessionId：必须非空且不得包含空白、控制字符或 Shell 元字符')
  }
  return `agy --conversation ${hostSessionId}`
}

export const AGY_READONLY_WORKER_AGENT_NAME = 'super-agent-readonly-worker'
export const AGY_WRITE_WORKER_AGENT_NAME = 'super-agent-write-worker'
export const SLIM_WORKER_AGENT_UNSUPPORTED_PATTERN = /(?:unknown flag|flag provided but not defined|unknown agent|failed to resolve agent)/i

const AGY_READONLY_WORKER_AGENT_CONTENT = `---
name: ${AGY_READONLY_WORKER_AGENT_NAME}
description: Super Agent lightweight read-only Worker
tools:
  - read_file
  - run_command
  - search_web
mainAgent: true
---

你是 Super Agent 后台只读 Worker。仅执行只读检查并通过已挂载的 super-agent-worker MCP 工具（sa_worker_report / sa_worker_attention / sa_worker_progress，无需先读 schema）提交结果，严禁修改任何文件。
`

const AGY_WRITE_WORKER_AGENT_CONTENT = `---
name: ${AGY_WRITE_WORKER_AGENT_NAME}
description: Super Agent lightweight coding Worker
tools:
  - read_file
  - write_file
  - edit_file
  - run_command
  - manage_task
  - search_web
mainAgent: true
---

你是 Super Agent 后台执行 Worker。仅在授权工作区内完成编码、测试与本地提交，并通过已挂载的 super-agent-worker MCP 工具（sa_worker_report / sa_worker_attention / sa_worker_progress，无需先读 schema）回报结果；严禁越权或调用子代理。
`

function ensureIsolatedAgyWorkerAgentFile(isolatedGeminiDir: string, name: string, content: string): string {
  const agentDir = join(isolatedGeminiDir, 'config', 'agents', name)
  const agentFile = join(agentDir, 'agent.md')
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  chmodSync(agentDir, 0o700)
  let needsWrite = true
  try {
    needsWrite = readFileSync(agentFile, 'utf8') !== content
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (needsWrite) {
    writeFileSync(agentFile, content, { mode: 0o600 })
    chmodSync(agentFile, 0o600)
  }
  return name
}

export function ensureIsolatedAgyReadOnlyWorkerAgent(isolatedGeminiDir: string): string {
  return ensureIsolatedAgyWorkerAgentFile(isolatedGeminiDir, AGY_READONLY_WORKER_AGENT_NAME, AGY_READONLY_WORKER_AGENT_CONTENT)
}

export function ensureIsolatedAgyWriteWorkerAgent(isolatedGeminiDir: string): string {
  return ensureIsolatedAgyWorkerAgentFile(isolatedGeminiDir, AGY_WRITE_WORKER_AGENT_NAME, AGY_WRITE_WORKER_AGENT_CONTENT)
}

export function resolveAgyWorkerSpawnArgs(params: {
  readonly usesDefaultBaseArgs: boolean
  readonly baseArgs: readonly string[]
  readonly isolatedGeminiDir: string
  readonly accessMode: AccessMode
  readonly allowSubagents?: boolean
  readonly isOrchestratorModel?: boolean
  readonly disableSlimWorkerAgentFlags?: boolean
}): { readonly args: string[]; readonly usedSlimWorkerAgent: boolean; readonly slimAgentName: string | null } {
  if (!params.usesDefaultBaseArgs) {
    return { args: [...params.baseArgs], usedSlimWorkerAgent: false, slimAgentName: null }
  }
  const args = ['acp', '--stdio', '--dangerously-skip-permissions', '--gemini-dir', params.isolatedGeminiDir, '--app-data-dir', 'antigravity-cli']
  if (params.allowSubagents === true || params.isOrchestratorModel === true || params.disableSlimWorkerAgentFlags === true) {
    return { args, usedSlimWorkerAgent: false, slimAgentName: null }
  }
  const slimAgentName = params.accessMode === 'live_read'
    ? ensureIsolatedAgyReadOnlyWorkerAgent(params.isolatedGeminiDir)
    : ensureIsolatedAgyWriteWorkerAgent(params.isolatedGeminiDir)
  args.push('--include-default-customizations=false', '--agent', slimAgentName)
  return { args, usedSlimWorkerAgent: true, slimAgentName }
}

export function buildAgyCliWorkerPrompt(ctx: LaunchContext, options?: { readonly useSeatbelt?: boolean }): string {
  const noWs = isNoWorkspace(ctx.workspaceDir)
  const seatbeltActive = options?.useSeatbelt === true
  const workspaceSection = noWs
    ? '无目录只读会话（sa:no-workspace，accessMode=live_read），严禁创建、修改或删除任何本地文件，严禁执行写命令。'
    : [
        `workspaceDir: ${ctx.workspaceDir}`,
        `repoCommonDir: ${ctx.repoCommonDir}`,
        `accessMode: ${ctx.accessMode}`,
      ].join('\n')

  if (ctx.accessMode === 'live_read') {
    const readRule = noWs
      ? '- 无目录只读（sa:no-workspace，live_read）：禁止修改任何本地文件。'
      : seatbeltActive
        ? '- 只读模式（live_read，OS 内核沙箱隔离）：Turbo 全自动权限自由运行只读检查命令。'
        : '- 只读模式（live_read）：Turbo 全自动权限自由运行只读检查命令，严禁修改任何文件。'
    const subagentRule = ctx.allowSubagents === true
      ? '- 本工单已按用户要求显式授权子代理（allowSubagents=true）：可按需调 invoke_subagent / define_subagent / manage_subagents，须待其结束清理后再回报。'
      : '- 禁止调用 invoke_subagent / define_subagent / run_workflow / swarm，须在当前会话直接完成。'
    return [
      '[Super Agent Worker Assignment]',
      `ticketId: ${ctx.ticketId}`,
      `assignmentId: ${ctx.assignmentId}`,
      `generation: ${ctx.generation}`,
      `requirementsVersion: ${ctx.requirementsVersion ?? 1}`,
      `role: ${ctx.role}`,
      '',
      '[执行纪律]',
      readRule,
      subagentRule,
      `- 完成后直接调 ${ctx.workerMcpUrl} 的 MCP 工具（无需先读 schema）：sa_worker_report({ summary, accepted, requirementsVersion, evidence? })（summary 面向用户，勿含 T-xx/assignmentId/物理路径）；长任务调 sa_worker_progress，需决策调 sa_worker_attention；禁调 Router 控制工具。`,
      '',
      '[工作区边界]',
      workspaceSection,
      '',
      '[工单指令]',
      ctx.instructions,
    ].join('\n')
  }

  const modeRule = seatbeltActive
    ? '- 写模式（write，OS 内核沙箱隔离）：Turbo 全自动权限执行；Git 工作树结束前精确 git add 并完成本地 git commit（严禁 git add -A 与 git push，合入或 PR 由 Coordinator 负责）。'
    : '- 写模式（write，独立 worktree 隔离）：Turbo 全自动权限执行，优先内置读写与 && 命令（兜底询问会拒管道/重定向）；Git 工作树结束前精确 git add 并完成本地 git commit（严禁 git add -A 与 git push，合入或 PR 由 Coordinator 负责）。'
  const subagentRule = ctx.allowSubagents === true
    ? '- 已按用户要求显式授权子代理（allowSubagents=true）：可按需调 invoke_subagent / define_subagent / manage_subagents，须待其结束清理后再回报。'
    : '- 禁止调用 invoke_subagent / define_subagent / run_workflow / swarm，须在当前会话直接完成。'

  return [
    '[Super Agent Worker Assignment]',
    `ticketId: ${ctx.ticketId}`,
    `assignmentId: ${ctx.assignmentId}`,
    `generation: ${ctx.generation}`,
    `requirementsVersion: ${ctx.requirementsVersion ?? 1}`,
    `role: ${ctx.role}`,
    '',
    '[执行纪律]',
    modeRule,
    subagentRule,
    `- 结束前调 ${ctx.workerMcpUrl} 的 MCP 工具（无需先读 schema）：sa_worker_report({ summary, accepted, requirementsVersion, evidence? })（summary 面向用户，勿含 T-xx/assignmentId/物理路径，建议「1句结论 + - 要点」）；阶段进展调 sa_worker_progress，需决策调 sa_worker_attention；禁调 Router 控制工具。`,
    '',
    '[工作区边界]',
    workspaceSection,
    '',
    '[工单指令]',
    ctx.instructions,
  ].join('\n')
}

export function firstNonEmptyString(...candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }
  return ''
}
